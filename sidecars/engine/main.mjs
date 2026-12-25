import { readFile, stat } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidConvId, loadTranscriptTurns } from './transcript.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DATA_DIR = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(__dirname, 'data');
const PREFS_FILE = join(DATA_DIR, 'preferences.json');
const CLIENT_DIR = join(__dirname, 'client');
const MAX_CLIENT_TEXT_CHARS = 240;
const REJECTED_TARGET_TTL_MS = 10000;

export const DEFAULT_PREFS = Object.freeze({
  disableAutoScrollOnSend: true,
  language: 'auto'
});

export function getProfileCandidates() {
  const platform = process.platform;
  const home = homedir();
  if (platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', 'Antigravity')];
  } else if (platform === 'win32') {
    const roaming = process.env.APPDATA || join(home, 'AppData', 'Roaming');
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return [...new Set([join(roaming, 'Antigravity'), join(local, 'Antigravity')])];
  } else {
    return [join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity')];
  }
}

/**
 * 严格白名单校验持久化偏好配置
 * @param {unknown} raw
 */
export function sanitizePrefs(raw) {
  const safe = { ...DEFAULT_PREFS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return safe;
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (typeof obj.disableAutoScrollOnSend === 'boolean') {
    safe.disableAutoScrollOnSend = obj.disableAutoScrollOnSend;
  }
  if (obj.language === 'zh' || obj.language === 'en' || obj.language === 'auto') {
    safe.language = obj.language;
  }
  return safe;
}

/**
 * 仅允许标准本机回环 HTTP(S) 页面 URL，严禁匹配带 localhost 参数的外部域名
 * @param {unknown} rawUrl
 */
export function isLoopbackWorkbenchUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * 校验 CDP target 元数据（协议、回环主机、WebSocket 调试地址）
 * @param {any} target
 * @param {number | null} [expectedPort]
 */
export function isCandidatePageTarget(target, expectedPort = null) {
  if (!target || target.type !== 'page') return false;
  if (!isLoopbackWorkbenchUrl(target.url)) return false;
  if (typeof target.webSocketDebuggerUrl !== 'string' || !target.webSocketDebuggerUrl) return false;
  try {
    const wsUrl = new URL(target.webSocketDebuggerUrl);
    if (wsUrl.protocol !== 'ws:' && wsUrl.protocol !== 'wss:') return false;
    const wsHost = wsUrl.hostname.toLowerCase();
    if (wsHost !== '127.0.0.1' && wsHost !== 'localhost' && wsHost !== '[::1]') return false;
    if (expectedPort && wsUrl.port && Number(wsUrl.port) !== Number(expectedPort)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 精简推送给渲染端的轮次载荷，截断超长正文以降低 CDP 序列化开销
 * @param {Array<any>} turns
 */
export function trimTurnsForClient(turns) {
  if (!Array.isArray(turns)) return [];
  return turns.map((item) => {
    const cleanText = typeof item.cleanText === 'string' ? item.cleanText.slice(0, MAX_CLIENT_TEXT_CHARS) : '';
    const fullText = typeof item.fullText === 'string' ? item.fullText.slice(0, MAX_CLIENT_TEXT_CHARS) : '';
    return {
      index: item.index,
      stepIndex: item.stepIndex,
      preview: typeof item.preview === 'string' ? item.preview : '',
      replyPreview: typeof item.replyPreview === 'string' ? item.replyPreview : '',
      fullText,
      cleanText,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : ''
    };
  });
}

/**
 * 计算会话全量轮次内容指纹，确保流式回复中后段更新与末段补齐均能触发刷新
 * @param {string} convId
 * @param {Array<any>} turns
 */
export function buildTurnsSignature(convId, turns) {
  if (!convId || !Array.isArray(turns) || turns.length === 0) {
    return `${convId || ''}::empty`;
  }
  const digest = createHash('sha1').update(JSON.stringify(turns)).digest('hex');
  return `${convId}::${turns.length}::${digest}`;
}

let cachedPrefsKey = '';
let cachedPrefsValue = { ...DEFAULT_PREFS };

async function loadPrefs() {
  try {
    if (!existsSync(PREFS_FILE)) {
      cachedPrefsKey = '';
      cachedPrefsValue = { ...DEFAULT_PREFS };
      return cachedPrefsValue;
    }
    const st = await stat(PREFS_FILE);
    const key = `${st.mtimeMs}:${st.size}`;
    if (key === cachedPrefsKey) return cachedPrefsValue;

    const data = await readFile(PREFS_FILE, 'utf8');
    cachedPrefsValue = sanitizePrefs(JSON.parse(data));
    cachedPrefsKey = key;
    return cachedPrefsValue;
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function buildWrappedScript(injectScript, savedPrefs) {
  return `
    try {
      localStorage.setItem('antigravity_timeline_settings_v1', ${JSON.stringify(JSON.stringify(savedPrefs))});
    } catch {}
    ${injectScript}
  `;
}

async function pushTurnsToPage(client, convId, force = false) {
  if (!client || client.closed) return;
  if (!convId) {
    if (!force && client.lastSentConvId === '') return;
    client.lastSentConvId = '';
    client.lastSentTurnsSignature = 'empty';
    try {
      await client.send('Runtime.evaluate', {
        expression: `if (typeof window.__agyReceiveFullTurns === 'function') {
          window.__agyReceiveFullTurns('', []);
        }`
      });
    } catch {}
    return;
  }

  if (!isValidConvId(convId)) {
    if (force) {
      try {
        await client.send('Runtime.evaluate', {
          expression: `if (typeof window.__agyReceiveFullTurns === 'function') {
            window.__agyReceiveFullTurns('', []);
          }`
        });
      } catch {}
    }
    return;
  }

  client.lastSentConvId = convId;
  const rawTurns = await loadTranscriptTurns(convId);
  const turns = trimTurnsForClient(rawTurns);
  const signature = buildTurnsSignature(convId, turns);
  if (!force && client.lastSentTurnsSignature === signature) return;
  client.lastSentTurnsSignature = signature;

  try {
    await client.send('Runtime.evaluate', {
      expression: `if (typeof window.__agyReceiveFullTurns === 'function') {
        window.__agyReceiveFullTurns(${JSON.stringify(convId)}, ${JSON.stringify(turns)});
      }`
    });
  } catch {}
}

class CdpClient {
  constructor(wsUrl, onBinding, onNavigated) {
    this.wsUrl = wsUrl;
    this.onBinding = onBinding;
    this.onNavigated = onNavigated;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
    this.closed = false;
    this.lastSentTurnsSignature = '';
    this.lastSentConvId = undefined;
    this.documentScriptId = null;
    this.lastWrappedScript = '';
    this.reloading = false;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    this.ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || 'CDP Error'));
          else resolve(msg.result);
        } else if (msg.method === 'Runtime.bindingCalled') {
          if (msg.params?.name) {
            this.onBinding?.(msg.params.name, msg.params.payload);
          }
        } else if (msg.method === 'Page.frameNavigated') {
          // 仅响应主文档导航，屏蔽 iframe 子帧反复触发
          if (!msg.params?.frame?.parentId) {
            this.onNavigated?.(msg.params.frame.url || '');
          }
        }
      } catch {}
    });

    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) {
        reject(new Error('CDP socket closed'));
      }
      this.pending.clear();
    });

    await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error('CDP connection timeout')), 5000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolvePromise();
      }, { once: true });
      this.ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      }, { once: true });
    });
  }

  send(method, params = {}) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('CDP disconnected'));
    }
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        rejectPromise(err);
      }
    });
  }

  close() {
    this.closed = true;
    if (this.ws) {
      try { this.ws.close(); } catch {}
    }
  }
}

let activeSessions = new Map();
let rejectedTargets = new Map();
let latestInjectScript = '';
let latestSavedPrefs = { ...DEFAULT_PREFS };
let cachedClientBuildKey = '';
let cachedClientBuildScript = '';
let lastScriptContent = '';
let lastPrefsSignature = '';
let isTickRunning = false;

async function getDevToolsPort() {
  for (const dir of getProfileCandidates()) {
    const portFile = join(dir, 'DevToolsActivePort');
    if (!existsSync(portFile)) continue;
    const content = await readFile(portFile, 'utf8');
    const firstLine = content.trim().split(/\r?\n/)[0].trim();
    if (!/^\d+$/.test(firstLine)) continue;
    const port = parseInt(firstLine, 10);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  }
  return null;
}

async function discoverPages(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(3000)
    });
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list.filter(t => isCandidatePageTarget(t, port));
  } catch {
    return [];
  }
}

/**
 * 注入任何 CDP 绑定或脚本前，以只读探针校验目标页确为 Antigravity 宿主工作台
 * 防止将本地开发预览页（如 localhost:3000）误当成工作台暴露对话数据
 * @param {CdpClient} client
 */
async function verifyWorkbenchHost(client) {
  try {
    const res = await client.send('Runtime.evaluate', {
      expression: `(() => {
        try {
          const loc = window.location;
          const host = (loc.hostname || '').toLowerCase();
          if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return false;
          if (loc.protocol !== 'http:' && loc.protocol !== 'https:') return false;
          return Boolean(
            document.querySelector('[data-testid="conversation-view"]') ||
            document.querySelector('[data-testid="conversation-row-sidebar"]') ||
            document.querySelector('[data-testid="autoscroll-viewport"]') ||
            document.querySelector('[data-testid="new-conversation-button"]') ||
            document.querySelector('[data-cascade-id]')
          );
        } catch {
          return false;
        }
      })()`,
      returnByValue: true
    });
    return res?.result?.value === true;
  } catch {
    return false;
  }
}

async function syncDocumentBootstrapScript(client, wrappedScript) {
  if (!client || client.closed) return;
  if (client.lastWrappedScript === wrappedScript && client.documentScriptId) return;
  if (client.documentScriptId) {
    try {
      await client.send('Page.removeScriptToEvaluateOnNewDocument', {
        identifier: client.documentScriptId
      });
    } catch {}
    client.documentScriptId = null;
  }
  const added = await client.send('Page.addScriptToEvaluateOnNewDocument', {
    source: wrappedScript
  });
  client.documentScriptId = added?.identifier || null;
  client.lastWrappedScript = wrappedScript;
}

async function attachToPage(target, injectScript, savedPrefs) {
  let client;
  const onReload = async (frameUrl) => {
    if (!client || client.closed || client.reloading) return;
    if (frameUrl && !isLoopbackWorkbenchUrl(frameUrl)) {
      client.close();
      return;
    }
    client.reloading = true;
    try {
      const ok = await verifyWorkbenchHost(client);
      if (!ok) return;
      const wrapped = buildWrappedScript(latestInjectScript || injectScript, latestSavedPrefs || savedPrefs);
      await client.send('Runtime.addBinding', { name: '__agyTimelineRequestTurns' });
      await syncDocumentBootstrapScript(client, wrapped);
      await client.send('Runtime.evaluate', { expression: wrapped });
    } catch {
    } finally {
      if (client) client.reloading = false;
    }
  };

  client = new CdpClient(target.webSocketDebuggerUrl, async (name, payload) => {
    if (name === '__agyTimelineRequestTurns') {
      try {
        const convId = typeof payload === 'string' ? payload : '';
        if (convId && !isValidConvId(convId)) {
          await pushTurnsToPage(client, '', true);
          return;
        }
        await pushTurnsToPage(client, convId, true);
      } catch {}
    }
  }, onReload);

  await client.connect();
  await client.send('Runtime.enable');

  const isWorkbench = await verifyWorkbenchHost(client);
  if (!isWorkbench) {
    client.close();
    return null;
  }

  await client.send('Page.enable');
  await client.send('Runtime.addBinding', { name: '__agyTimelineRequestTurns' });

  const wrappedScript = buildWrappedScript(injectScript, savedPrefs);
  await syncDocumentBootstrapScript(client, wrappedScript);
  await client.send('Runtime.evaluate', { expression: wrappedScript });
  return client;
}

async function buildInjectScript() {
  const stylesPath = join(CLIENT_DIR, 'styles.css');
  const i18nPath = join(CLIENT_DIR, 'i18n.js');
  const panelPath = join(CLIENT_DIR, 'panel.js');

  if (existsSync(stylesPath) && existsSync(i18nPath) && existsSync(panelPath)) {
    const [stStyles, stI18n, stPanel] = await Promise.all([
      stat(stylesPath),
      stat(i18nPath),
      stat(panelPath)
    ]);
    const buildKey = `${stStyles.mtimeMs}:${stStyles.size}|${stI18n.mtimeMs}:${stI18n.size}|${stPanel.mtimeMs}:${stPanel.size}`;
    if (buildKey === cachedClientBuildKey && cachedClientBuildScript) {
      return cachedClientBuildScript;
    }

    const [styles, i18n, panel] = await Promise.all([
      readFile(stylesPath, 'utf8'),
      readFile(i18nPath, 'utf8'),
      readFile(panelPath, 'utf8')
    ]);

    const cleanI18n = i18n.replace(/^export\s+/gm, '');
    const cleanPanel = panel.replace(/^export\s+/gm, '');

    cachedClientBuildScript = `(() => {
  // 1. Client Stylesheet
  const CLIENT_STYLES = ${JSON.stringify(styles)};

  // 2. Client I18N Module
  ${cleanI18n}

  // 3. Client Panel & Controller
  ${cleanPanel}

  // 4. Client Entry Execution
  function __agyRunTimelineClient() {
    if (typeof initClient === 'function') {
      initClient(CLIENT_STYLES, DEFAULT_PREFS, getTexts);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', __agyRunTimelineClient, { once: true });
  } else {
    __agyRunTimelineClient();
  }
})();\n`;
    cachedClientBuildKey = buildKey;
    return cachedClientBuildScript;
  }

  return '';
}

async function tick() {
  if (isTickRunning) return;
  isTickRunning = true;
  try {
    const port = await getDevToolsPort();
    if (!port) return;

    const pages = await discoverPages(port);
    const activeUrls = new Set(pages.map(p => p.webSocketDebuggerUrl));

    // Cleanup disconnected sessions & stale rejection cache
    for (const [url, client] of activeSessions.entries()) {
      if (!activeUrls.has(url) || client.closed) {
        client.close();
        activeSessions.delete(url);
      }
    }
    const now = Date.now();
    for (const [key, expiresAt] of rejectedTargets.entries()) {
      if (expiresAt <= now) rejectedTargets.delete(key);
    }

    if (pages.length === 0) return;

    const injectScript = await buildInjectScript();
    if (!injectScript) return;

    const savedPrefs = await loadPrefs();
    latestInjectScript = injectScript;
    latestSavedPrefs = savedPrefs;

    const prefsSig = JSON.stringify(savedPrefs);
    const hasScriptChanged = injectScript !== lastScriptContent || prefsSig !== lastPrefsSignature;

    for (const page of pages) {
      const url = page.webSocketDebuggerUrl;
      let client = activeSessions.get(url);

      if (!client) {
        const rejectKey = `${url}::${page.url}`;
        const rejectedUntil = rejectedTargets.get(rejectKey) || 0;
        if (rejectedUntil > now) continue;

        try {
          client = await attachToPage(page, injectScript, savedPrefs);
          if (!client) {
            rejectedTargets.set(rejectKey, now + REJECTED_TARGET_TTL_MS);
            continue;
          }
          activeSessions.set(url, client);
          console.log(`[Minimap Engine] Attached and injected to workbench page: ${page.id}`);
        } catch (err) {
          console.error(`[Minimap Engine] Attach error for ${page.id}:`, err.message);
        }
      } else if (hasScriptChanged) {
        try {
          const wrapped = buildWrappedScript(injectScript, savedPrefs);
          await syncDocumentBootstrapScript(client, wrapped);
          await client.send('Runtime.evaluate', { expression: wrapped });
          console.log(`[Minimap Engine] Hot reloaded script on page: ${page.id}`);
        } catch (err) {
          console.error(`[Minimap Engine] Hot reload error:`, err.message);
        }
      }

      // Sync active conversation turns with robust multi-source detection
      if (client && !client.closed) {
        try {
          const res = await client.send('Runtime.evaluate', {
            expression: `(() => {
              const sel = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
              const sid = sel ? sel.getAttribute('data-cascade-id') : null;
              if (sid && /^[a-f0-9\\-]+$/i.test(sid)) return sid;
              const view = document.querySelector('[data-testid="conversation-view"]');
              const cid = view ? view.getAttribute('data-cascade-id') : null;
              if (cid && /^[a-f0-9\\-]+$/i.test(cid)) return cid;
              const match = window.location.pathname.match(/\\/c\\/([a-f0-9\\-]+)/i);
              return match ? match[1] : '';
            })()`,
            returnByValue: true
          });
          const convId = res?.result?.value || '';
          if (convId && isValidConvId(convId)) {
            await pushTurnsToPage(client, convId);
          } else {
            await pushTurnsToPage(client, '');
          }
        } catch {}
      }
    }

    if (hasScriptChanged) {
      lastScriptContent = injectScript;
      lastPrefsSignature = prefsSig;
    }
  } catch (err) {
    console.error('[Minimap Engine] Tick error:', err.message);
  } finally {
    isTickRunning = false;
  }
}

function isRunningAsMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(__filename);
  } catch {
    return resolve(process.argv[1]) === resolve(__filename);
  }
}

if (isRunningAsMain()) {
  console.log('[Minimap Engine] Starting Antigravity Minimap Engine Sidecar...');
  setInterval(tick, 1200);
  tick();
}
