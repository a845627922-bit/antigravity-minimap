/**
 * Antigravity Minimap Plugin Type Definitions
 */

export interface TimelinePreferences {
  disableAutoScrollOnSend: boolean;
  language: 'zh' | 'en' | 'auto';
}

export interface TimelineTurnNode {
  index: number;
  userText: string;
  fullText?: string;
  cleanText?: string;
  stepIndex?: number;
  responseText: string;
  timeStr: string;
  element: HTMLElement | null;
  topPercent: number;
  isActive: boolean;
  isFolded?: boolean;
}

export interface I18nTextMap {
  title: string;
  turnsCount: (count: number) => string;
  turnLabel: (num: number) => string;
  bookmarkAriaLabel: string;
  bookmarkAdd: string;
  bookmarkRemove: string;
  replyPendingFallback: string;
  expandingTurn: (num: number) => string;
  noTurnsFound: string;
}
