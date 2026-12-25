import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

const CONV_ID_PATTERN = /^[a-f0-9-]{1,128}$/i;
const MAX_CACHE_ENTRIES = 32;
const transcriptCache = new Map();

/**
 * 严格校验会话 ID，阻断路径穿越与非法字符
 * @param {unknown} convId
 * @returns {boolean}
 */
export function isValidConvId(convId) {
  return typeof convId === 'string' && CONV_ID_PATTERN.test(convId);
}

/**
 * 剥离用户提问中的包装标签与引用前缀
 * @param {unknown} rawContent
 * @returns {{ raw: string, clean: string }}
 */
export function sanitizeUserPrompt(rawContent) {
  if (typeof rawContent !== 'string') {
    return { raw: '', clean: '' };
  }
  let text = rawContent.trim();
  // 1. 剥离系统包装标签
  text = text.replace(/<\/?USER_REQUEST>/g, '')
             .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
             .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
             .trim();

  // 2. 剥离引用前缀标签 (如 @[Quote] 或 @[conversation:"..."] 或 @[file:"..."])
  const cleanPrompt = text.replace(/@\[(?:Quote|conversation:[^\]]+|file:[^\]]+|[^\]]+)\]/g, '').trim();

  return {
    raw: text,
    clean: cleanPrompt || text
  };
}

/**
 * 清理 AI 回复中的 Markdown 标记，提取纯净易读的摘要文本
 * @param {unknown} rawContent
 * @returns {string}
 */
export function sanitizeAssistantReply(rawContent) {
  if (typeof rawContent !== 'string') return '';
  let text = rawContent.trim();
  if (!text) return '';
  text = text
    .replace(/```[\s\S]*?```/g, ' [代码片段] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^[\s]*[-*+]\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

/**
 * 解析 transcript.jsonl 全量日志正文，智能识别撤回（Undo/Rewind）与分支回滚截断
 * 同时提取每轮对应的 AI 回复摘要（replyPreview）
 * @param {unknown} rawContent - transcript.jsonl 文件纯文本
 * @returns {Array<{ index: number, stepIndex: number, preview: string, replyPreview: string, fullText: string, cleanText: string, createdAt: string }>}
 */
export function parseTranscriptContent(rawContent) {
  if (typeof rawContent !== 'string' || !rawContent) return [];
  const lines = rawContent.split(/\r?\n/).filter(Boolean);
  const rawTurns = [];

  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      if (!item || typeof item !== 'object') continue;
      const si = item.step_index;
      const source = item.source;
      const type = item.type;

      // 关键防线：当底层产生非系统事件且 step_index 小于或等于栈尾轮次时，表明用户发起过撤回或重试
      // 必须将所有在被撤回时间线上的废弃轮次全部出栈剪枝，恢复会话真实单调性
      if (typeof si === 'number' && source !== 'SYSTEM') {
        while (rawTurns.length > 0 && rawTurns[rawTurns.length - 1].stepIndex >= si) {
          rawTurns.pop();
        }
      }

      if (type === 'USER_INPUT') {
        const { raw: rawText, clean: cleanText } = sanitizeUserPrompt(item.content);
        const lns = cleanText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        rawTurns.push({
          stepIndex: si,
          rawText,
          cleanText,
          lns,
          replyText: '',
          createdAt: typeof item.created_at === 'string' ? item.created_at : ''
        });
      } else if (type === 'PLANNER_RESPONSE' && typeof item.content === 'string' && item.content.trim() && rawTurns.length > 0) {
        const cleanedReply = sanitizeAssistantReply(item.content);
        if (cleanedReply) {
          rawTurns[rawTurns.length - 1].replyText = cleanedReply;
        }
      }
    } catch {}
  }

  // 重新映射为自增的 1-based 连续序号与标准契约对象
  return rawTurns.map((item, idx) => {
    const turnIdx = idx + 1;
    const preview = item.lns.slice(0, 2).join(' ') || (`Turn #${turnIdx}`);
    const replyRaw = item.replyText || '';
    const replyPreview = replyRaw.length > 180 ? replyRaw.slice(0, 178) + '...' : replyRaw;
    return {
      index: turnIdx,
      stepIndex: item.stepIndex,
      preview: preview.length > 120 ? preview.slice(0, 118) + '...' : preview,
      replyPreview,
      fullText: item.rawText,
      cleanText: item.cleanText,
      createdAt: item.createdAt
    };
  });
}

function setCachedTurns(filePath, cacheKey, turns) {
  if (transcriptCache.size >= MAX_CACHE_ENTRIES && !transcriptCache.has(filePath)) {
    const oldestKey = transcriptCache.keys().next().value;
    if (oldestKey !== undefined) transcriptCache.delete(oldestKey);
  }
  transcriptCache.set(filePath, { key: cacheKey, turns });
}

/**
 * 从本地磁盘读取指定会话的 transcript.jsonl 并解析为纯净会话轮次列表
 * 基于文件 stat (mtimeMs + size) 缓存，避免高频轮询重复读盘解析
 * @param {string} convId - 会话 UUID
 * @param {string | null} [customPath] - 可选的自定义日志文件路径
 * @returns {Promise<Array<{ index: number, stepIndex: number, preview: string, replyPreview: string, fullText: string, cleanText: string, createdAt: string }>>}
 */
export async function loadTranscriptTurns(convId, customPath = null) {
  let filePath = '';
  if (customPath) {
    if (typeof customPath !== 'string') return [];
    filePath = customPath;
  } else {
    if (!isValidConvId(convId)) return [];
    const brainRoot = resolve(join(homedir(), '.gemini', 'antigravity', 'brain'));
    const candidate = resolve(join(brainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl'));
    if (!candidate.startsWith(brainRoot + sep)) return [];
    filePath = candidate;
  }

  try {
    if (!existsSync(filePath)) {
      transcriptCache.delete(filePath);
      return [];
    }
    const st = await stat(filePath);
    const cacheKey = `${st.mtimeMs}:${st.size}`;
    const cached = transcriptCache.get(filePath);
    if (cached && cached.key === cacheKey) {
      return cached.turns;
    }

    const raw = await readFile(filePath, 'utf8');
    const turns = parseTranscriptContent(raw);
    setCachedTurns(filePath, cacheKey, turns);
    return turns;
  } catch {
    return [];
  }
}

export function clearTranscriptCache() {
  transcriptCache.clear();
}
