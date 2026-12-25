// @ts-check

/**
 * @typedef {import('./types.js').I18nTextMap} I18nTextMap
 * @typedef {import('./types.js').TimelinePreferences} TimelinePreferences
 */

/** @type {TimelinePreferences} */
export const DEFAULT_PREFS = {
  disableAutoScrollOnSend: true,
  language: 'auto'
};

/** @type {Record<'zh' | 'en', I18nTextMap>} */
const DICTIONARIES = {
  zh: {
    title: '对话缩略导航',
    turnsCount: (count) => `共 ${count} 轮交互`,
    turnLabel: (num) => `第 ${num} 轮`,
    bookmarkAriaLabel: '收藏此轮对话',
    bookmarkAdd: '添加书签',
    bookmarkRemove: '取消书签',
    replyPendingFallback: '（等待回复或暂无文本摘要）',
    expandingTurn: (num) => `⏳ 正在展开并定位第 ${num} 轮...`,
    noTurnsFound: '等待对话生成中...'
  },
  en: {
    title: 'Conversation Minimap',
    turnsCount: (count) => `${count} turns total`,
    turnLabel: (num) => `Turn #${num}`,
    bookmarkAriaLabel: 'Bookmark this turn',
    bookmarkAdd: 'Add bookmark',
    bookmarkRemove: 'Remove bookmark',
    replyPendingFallback: '(Waiting for reply or no text summary)',
    expandingTurn: (num) => `⏳ Expanding and jumping to Turn #${num}...`,
    noTurnsFound: 'Waiting for conversation turns...'
  }
};

/**
 * Resolve current locale dictionary
 * @param {string} [lang]
 * @returns {I18nTextMap}
 */
export function getTexts(lang) {
  if (lang === 'zh') return DICTIONARIES.zh;
  if (lang === 'en') return DICTIONARIES.en;

  const navLang = (typeof navigator !== 'undefined' && navigator.language) || '';
  if (navLang.toLowerCase().startsWith('zh')) {
    return DICTIONARIES.zh;
  }
  return DICTIONARIES.en;
}
