// @ts-check

/**
 * @typedef {import('./types.js').TimelinePreferences} TimelinePreferences
 * @typedef {import('./types.js').TimelineTurnNode} TimelineTurnNode
 * @typedef {import('./types.js').I18nTextMap} I18nTextMap
 */

/**
 * Initialize Antigravity Minimap client injector inside Antigravity workbench
 * @param {string} clientStyles - Raw CSS stylesheet
 * @param {TimelinePreferences} defaultPrefs - Default preference options
 * @param {(lang?: string) => I18nTextMap} getTexts - Function returning i18n text map
 */
export function initClient(clientStyles, defaultPrefs, getTexts) {
  if (typeof window.__agyTimelineCleanup === 'function') {
    try { window.__agyTimelineCleanup(); } catch {}
  }

  // 1. Remove stale injected elements
  const staleSelectors = [
    '#agy-timeline-styles',
    '#agy-timeline-track',
    '#agy-timeline-popover',
    '#agy-timeline-floating-btn',
    '#agy-timeline-drawer',
    '#agy-timeline-settings-tab',
    '#agy-timeline-settings-panel',
    '#agy-timeline-handle',
    '#agy-timeline-menu'
  ];
  staleSelectors.forEach(sel => {
    document.querySelectorAll(sel).forEach(el => el.remove());
  });

  const STORAGE_KEY = 'antigravity_timeline_settings_v1';
  const BOOKMARKS_KEY = 'antigravity_timeline_bookmarks_v1';
  const CLIENT_TEXT_MATCH_CAP = 240;

  /** @type {Set<number>} */
  const trackedTimers = new Set();

  /**
   * Schedule a timer that is automatically cancelled on cleanup
   * @param {() => void} fn
   * @param {number} delay
   */
  function scheduleTrackedTimeout(fn, delay) {
    const id = window.setTimeout(() => {
      trackedTimers.delete(id);
      fn();
    }, delay);
    trackedTimers.add(id);
    return id;
  }

  function clearAllTrackedTimers() {
    trackedTimers.forEach(id => clearTimeout(id));
    trackedTimers.clear();
  }

  /**
   * @returns {TimelinePreferences}
   */
  function loadPrefs() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') {
          return {
            disableAutoScrollOnSend: typeof parsed.disableAutoScrollOnSend === 'boolean'
              ? parsed.disableAutoScrollOnSend
              : defaultPrefs.disableAutoScrollOnSend,
            language: (parsed.language === 'zh' || parsed.language === 'en' || parsed.language === 'auto')
              ? parsed.language
              : defaultPrefs.language
          };
        }
      }
    } catch {}
    return Object.assign({}, defaultPrefs);
  }

  let currentPrefs = loadPrefs();

  function t() {
    return getTexts(currentPrefs.language);
  }

  // 2. Inject Stylesheet
  const styleEl = document.createElement('style');
  styleEl.id = 'agy-timeline-styles';
  styleEl.textContent = clientStyles;
  (document.head || document.documentElement).appendChild(styleEl);

  /** @type {any[]} */
  let fullTranscriptTurns = [];
  /** @type {TimelineTurnNode[]} */
  let currentNodes = [];
  /** @type {number | null} */
  let hideTimer = null;
  /** @type {number | null} */
  let hoverIntentTimer = null;
  let isHoveringHandle = false;
  let isHoveringMenu = false;
  let handleEnterTime = 0;

  function isHovering() {
    return isHoveringHandle || isHoveringMenu;
  }

  // 3. Robust Multi-Source Conversation ID Detector
  function getConversationId() {
    const selectedRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
    const hasPathConv = window.location.pathname.match(/\/c\/([a-f0-9\-]+)/i);

    // 1. Primary: Active conversation-view container cascade-id
    const viewEl = document.querySelector('[data-testid="conversation-view"]');
    const viewCascadeId = viewEl?.getAttribute('data-cascade-id');
    if (viewCascadeId && /^[a-f0-9\-]+$/i.test(viewCascadeId)) {
      if (selectedRow) {
        const rowCascadeId = selectedRow.getAttribute('data-cascade-id');
        if (rowCascadeId && /^[a-f0-9\-]+$/i.test(rowCascadeId)) {
          return rowCascadeId;
        }
      }
      return viewCascadeId;
    }

    // 2. Secondary: Currently selected sidebar row
    if (selectedRow) {
      const rowCascadeId = selectedRow.getAttribute('data-cascade-id');
      if (rowCascadeId && /^[a-f0-9\-]+$/i.test(rowCascadeId)) {
        return rowCascadeId;
      }
    }

    const selectedLink = document.querySelector('[class*="bg-sidebar-secondary"] a[href*="/c/"], [class*="bg-sidebar-accent"] a[href*="/c/"]');
    const selectedHref = selectedLink?.getAttribute('href') || '';
    const hrefMatch = selectedHref.match(/\/c\/([a-f0-9\-]+)/i);
    if (hrefMatch) {
      return hrefMatch[1];
    }

    // 3. Tertiary: Fallback to pathname / search / href
    if (hasPathConv) return hasPathConv[1];

    const searchMatch = window.location.search.match(/conversationId=([a-f0-9\-]+)/i);
    if (searchMatch) return searchMatch[1];

    const fullHrefMatch = window.location.href.match(/\/c\/([a-f0-9\-]+)/i);
    if (fullHrefMatch) return fullHrefMatch[1];

    return '';
  }

  let currentConvId = getConversationId();

  /**
   * Robust user card element locator
   * Matches data-testid="user-input-step" and group/user-input-step across varying paddings (pt-4, pt-6, etc.)
   * Filters out any nested descendant elements to ensure 1-to-1 card correspondence.
   * @returns {HTMLElement[]}
   */
  function getUserCards() {
    const rawElements = Array.from(document.querySelectorAll('div[data-testid="user-input-step"], div[class*="group/user-input-step"]'));
    return /** @type {HTMLElement[]} */ (
      rawElements.filter((el, idx) => {
        return el instanceof HTMLElement && !rawElements.some((other, oIdx) => oIdx !== idx && other.contains(el));
      })
    );
  }

  // Smart Turn Anchoring Controller state
  let userInteractedWithScroll = false;
  let sessionArrivalPending = true; // True on initial load or conversation switch
  let sessionArrivalStartTime = performance.now();
  let firstAlignedTime = 0;
  let lastKnownBottomPrompt = '';
  let isNavigatingTurn = false;
  let streamLockActive = false;
  /** @type {number | null} */
  let arrivalAnchorRaf = null;
  let targetArrivalConvId = '';
  let activeJumpSeq = 0;

  function triggerSessionArrivalAnchor(reason = 'session_switch', targetConvId = '') {
    if (isNavigatingTurn) return;
    sessionArrivalPending = true;
    userInteractedWithScroll = false;
    sessionArrivalStartTime = performance.now();
    firstAlignedTime = 0;
    streamLockActive = false;
    targetArrivalConvId = targetConvId || '';

    if (arrivalAnchorRaf) {
      cancelAnimationFrame(arrivalAnchorRaf);
      arrivalAnchorRaf = null;
    }
    runArrivalAnchorLoop();
  }

  function checkAndApplyArrivalAnchor(viewport) {
    if (!sessionArrivalPending || userInteractedWithScroll || isNavigatingTurn || !viewport) {
      sessionArrivalPending = false;
      return;
    }

    // 若指定了目标会话 ID，必须等待活跃会话容器切换到目标会话才启动卡片对齐守护
    const activeConvId = getConversationId();
    if (targetArrivalConvId && activeConvId && activeConvId !== targetArrivalConvId) {
      if (performance.now() - sessionArrivalStartTime > 4500) {
        sessionArrivalPending = false;
      }
      return;
    }

    setupScrollController(viewport);
    const now = performance.now();
    const userCards = getUserCards();

    if (userCards.length > 0) {
      const lastCard = userCards[userCards.length - 1];
      const finalTop = computeTargetScrollTopForElement(viewport, lastCard);
      const diff = Math.abs(viewport.scrollTop - finalTop);

      // 如果视口偏离最后一轮提问头部（例如被宿主强推到底部），立即纠正对齐
      if (diff > 5) {
        viewport.scrollTop = finalTop;
      }

      if (firstAlignedTime === 0) {
        firstAlignedTime = now;
      } else if (now - firstAlignedTime > 1800) {
        // 宿主 autoscroll 均已收敛平息且视口稳定在目标位置超过 1.8 秒，平稳退出到达守护
        sessionArrivalPending = false;
      }
    } else {
      // 卡片尚未挂载完全时，设置 4500ms 超时上限
      if (now - sessionArrivalStartTime > 4500) {
        sessionArrivalPending = false;
      }
    }
  }

  function runArrivalAnchorLoop() {
    if (!sessionArrivalPending || userInteractedWithScroll) {
      sessionArrivalPending = false;
      arrivalAnchorRaf = null;
      return;
    }

    const viewport = getViewport();
    if (viewport) {
      checkAndApplyArrivalAnchor(viewport);
    }

    if (sessionArrivalPending) {
      arrivalAnchorRaf = requestAnimationFrame(runArrivalAnchorLoop);
    } else {
      arrivalAnchorRaf = null;
    }
  }

  function requestFullTurns(convId) {
    if (!convId) convId = getConversationId();
    if (typeof window.__agyTimelineRequestTurns === 'function' && convId) {
      window.__agyTimelineRequestTurns(convId);
    }
  }

  // Global receiver exposed to Sidecar CDP engine
  window.__agyReceiveFullTurns = (convId, turns) => {
    const activeConvId = getConversationId();
    if (convId && activeConvId && convId !== activeConvId) return;
    if (Array.isArray(turns)) {
      fullTranscriptTurns = turns;
      currentConvId = convId || '';
      renderUI();
    }
  };

  /**
   * Check and reconcile conversation ID change
   * @returns {boolean} true if conversation actually changed
   */
  function syncSessionState() {
    const activeConvId = getConversationId();
    if (activeConvId !== currentConvId) {
      const isInitialBinding = (currentConvId === null || currentConvId === undefined || currentConvId === '');
      currentConvId = activeConvId;
      fullTranscriptTurns = [];
      currentNodes = [];
      lastKnownBottomPrompt = '';
      lastActiveTurnIdx = -1;
      activeJumpSeq++;

      if (activeConvId) {
        if (!isHovering() && !isInitialBinding && !isNavigatingTurn) {
          triggerSessionArrivalAnchor('session_switch', activeConvId);
        }
        requestFullTurns(activeConvId);
      } else {
        // Switched to empty / new conversation
        sessionArrivalPending = false;
        streamLockActive = false;
        targetArrivalConvId = '';
        if (arrivalAnchorRaf) {
          cancelAnimationFrame(arrivalAnchorRaf);
          arrivalAnchorRaf = null;
        }
        const handle = document.getElementById('agy-timeline-handle');
        if (handle) updateHandleState(handle, 0);
        hideMenu();
      }
      return true;
    }
    return false;
  }

  /**
   * Clean and normalize text for reliable cross-DOM matching
   * @param {string} str
   */
  function normalizeTextForMatch(str) {
    return (str || '')
      .replace(/@\[(?:Quote|conversation:[^\]]+|file:[^\]]+|[^\]]+)\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // 4. Find Viewport
  function getViewport() {
    return /** @type {HTMLElement | null} */ (
      document.querySelector('[data-testid="autoscroll-viewport"]') ||
      document.querySelector('.isolate.overflow-y-auto') ||
      document.querySelector('.overflow-y-auto.min-h-0.w-full')
    );
  }

  // 5. Locate Host "Load Older Messages" button (Scoped to viewport to avoid auxiliary side panel buttons)
  function findLoadOlderBtn(viewport = null) {
    const root = viewport || getViewport() || document;
    return Array.from(root.querySelectorAll('button')).find(b => {
      const text = (b.textContent || '').trim().toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      const testId = (b.getAttribute('data-testid') || '').trim().toLowerCase();
      if (text.includes('no more') || aria.includes('no more')) return false;
      const matchesText = text.includes('load older') || text.includes('加载更早') || text.includes('更多历史') || text.includes('加载历史');
      const matchesAria = aria.includes('load older') || aria.includes('加载更早') || aria.includes('更多历史');
      const matchesTestId = testId.includes('load-older') || testId.includes('load-more');
      return matchesText || matchesAria || matchesTestId;
    }) || null;
  }

  /**
   * Extract clean text from a user card element, removing pills, quotes, and attachments
   * @param {Element} card
   */
  function extractCardText(card) {
    const quotable = card.querySelector('[data-quotable]') || card.querySelector('.whitespace-pre-wrap') || card;
    const rawText = (quotable.textContent || '').trim();

    let cleanText = rawText;
    try {
      const clone = quotable.cloneNode(true);
      if (clone instanceof HTMLElement) {
        clone.querySelectorAll('.context-scope-mention, [data-uri], [class*="inline-pill"]').forEach(el => el.remove());
        cleanText = (clone.textContent || '').trim();
      }
    } catch {}

    return {
      raw: rawText,
      clean: cleanText || rawText
    };
  }

  /**
   * Compare DOM card text against possibly truncated transcript fingerprint
   * @param {string} cardNorm
   * @param {string} nodeNorm
   */
  function isExactOrFingerprintMatch(cardNorm, nodeNorm) {
    if (!cardNorm || !nodeNorm) return false;
    if (cardNorm === nodeNorm) return true;
    // When sidecar trims cleanText/fullText at 240 chars, allow exact prefix equality against trimmed cap
    if (nodeNorm.length >= CLIENT_TEXT_MATCH_CAP - 16 && cardNorm.startsWith(nodeNorm)) {
      return true;
    }
    return false;
  }

  // 6. Scan and Reconcile Turns (Canonical Full Transcript + DOM Element Binding)
  /**
   * @returns {TimelineTurnNode[]}
   */
  function scanTurns() {
    const viewport = getViewport();
    if (!viewport) return [];

    const userCards = getUserCards();
    const scrollHeight = Math.max(viewport.scrollHeight, 1);

    // Primary: Canonical Full Turns from Engine Transcript
    if (fullTranscriptTurns && fullTranscriptTurns.length > 0) {
      /** @type {TimelineTurnNode[]} */
      const nodes = fullTranscriptTurns.map((item, idx) => ({
        index: item.index || (idx + 1),
        userText: item.preview || t().turnLabel(idx + 1),
        fullText: item.fullText || item.cleanText || item.preview || '',
        cleanText: item.cleanText || '',
        stepIndex: item.stepIndex,
        responseText: item.replyPreview || '',
        timeStr: '',
        element: /** @type {HTMLElement | null} */ (null),
        topPercent: 50,
        isActive: false,
        isFolded: true
      }));

      const nodeNorms = nodes.map(n => ({
        clean: normalizeTextForMatch(n.cleanText || n.fullText || n.userText),
        user: normalizeTextForMatch(n.userText),
        full: normalizeTextForMatch(n.fullText || '')
      }));

      const cardInfos = userCards.map(card => {
        const { raw, clean } = extractCardText(card);
        return {
          card,
          normClean: normalizeTextForMatch(clean),
          normRaw: normalizeTextForMatch(raw),
          matchedNodeIdx: -1
        };
      });

      const bindCardToNode = (cIdx, nIdx) => {
        const card = cardInfos[cIdx].card;
        const node = nodes[nIdx];
        cardInfos[cIdx].matchedNodeIdx = nIdx;
        node.element = card;
        node.isFolded = false;
        const elTop = card.offsetTop || 0;
        node.topPercent = Math.min(98, Math.max(2, (elTop / scrollHeight) * 100));
      };

      // Pass 1 (Tier 1.1): Backward monotonic exact match priority.
      // Because Antigravity virtualizes from the bottom (newest turns mounted), matching backward
      // ensures repeated short prompts (e.g. multiple "继续") bind to recent mounted turns instead of old folded turns.
      let upperBound = nodes.length - 1;
      for (let c = cardInfos.length - 1; c >= 0; c--) {
        const info = cardInfos[c];
        if (!info.normClean && !info.normRaw) continue;
        for (let n = upperBound; n >= 0; n--) {
          if (nodes[n].element) continue;
          const nn = nodeNorms[n];
          if (
            isExactOrFingerprintMatch(info.normClean, nn.clean) ||
            isExactOrFingerprintMatch(info.normRaw, nn.full)
          ) {
            bindCardToNode(c, n);
            upperBound = n - 1;
            break;
          }
        }
      }

      // Pass 1 (Tier 1.2): Backward monotonic prefix & substring matching fallback
      for (let c = cardInfos.length - 1; c >= 0; c--) {
        const info = cardInfos[c];
        if (info.matchedNodeIdx >= 0) continue;
        if (!info.normClean && !info.normRaw) continue;

        // Constrain search window strictly between adjacent already-matched neighbors
        let hi = nodes.length - 1;
        for (let k = c + 1; k < cardInfos.length; k++) {
          if (cardInfos[k].matchedNodeIdx >= 0) {
            hi = cardInfos[k].matchedNodeIdx - 1;
            break;
          }
        }
        let lo = 0;
        for (let k = c - 1; k >= 0; k--) {
          if (cardInfos[k].matchedNodeIdx >= 0) {
            lo = cardInfos[k].matchedNodeIdx + 1;
            break;
          }
        }

        for (let n = hi; n >= lo; n--) {
          if (nodes[n].element) continue;
          const nn = nodeNorms[n];
          let matched = false;

          if (info.normClean && nn.clean) {
            if (info.normClean.startsWith(nn.clean) || nn.clean.startsWith(info.normClean)) {
              matched = true;
            } else {
              const prefixClean = nn.clean.slice(0, 20);
              const prefixCard = info.normClean.slice(0, 20);
              if (
                prefixClean.length >= 4 &&
                (info.normClean.startsWith(prefixClean) || nn.clean.startsWith(prefixCard) || info.normClean.includes(prefixClean))
              ) {
                matched = true;
              }
            }
          }

          if (!matched && info.normClean && nn.user) {
            const prefixUser = nn.user.slice(0, 20);
            if (
              prefixUser.length >= 4 &&
              (info.normClean.startsWith(prefixUser) || nn.user.startsWith(info.normClean.slice(0, 20)) || info.normClean.includes(prefixUser))
            ) {
              matched = true;
            }
          }

          if (!matched && info.normRaw && (nn.clean || nn.full)) {
            const prefix = (nn.clean || nn.full).slice(0, 20);
            if (prefix.length >= 4 && info.normRaw.includes(prefix)) {
              matched = true;
            }
          }

          if (matched) {
            bindCardToNode(c, n);
            break;
          }
        }
      }

      // Pass 2: Positional sequence alignment fallback
      // In Antigravity's virtualized list, mounted cards are a contiguous chronological suffix of turns
      const mountedIndices = nodes.map((n, i) => n.element ? i : -1).filter(i => i >= 0);
      if (mountedIndices.length > 0 && mountedIndices.length < userCards.length) {
        const lastMatchedNodeIdx = mountedIndices[mountedIndices.length - 1];
        const lastMatchedCardIdx = userCards.indexOf(/** @type {HTMLElement} */ (nodes[lastMatchedNodeIdx].element));
        if (lastMatchedCardIdx >= 0) {
          userCards.forEach((card, cIdx) => {
            if (cardInfos[cIdx].matchedNodeIdx >= 0) return;
            const offsetFromAnchor = cIdx - lastMatchedCardIdx;
            const targetNodeIdx = lastMatchedNodeIdx + offsetFromAnchor;
            if (targetNodeIdx >= 0 && targetNodeIdx < nodes.length && !nodes[targetNodeIdx].element) {
              bindCardToNode(cIdx, targetNodeIdx);
            }
          });
        }
      } else if (mountedIndices.length === 0 && userCards.length > 0) {
        const numToBind = Math.min(userCards.length, nodes.length);
        for (let i = 0; i < numToBind; i++) {
          const cIdx = userCards.length - 1 - i;
          const nIdx = nodes.length - 1 - i;
          if (cardInfos[cIdx] && nodes[nIdx] && !nodes[nIdx].element) {
            bindCardToNode(cIdx, nIdx);
          }
        }
      }

      return nodes;
    }

    // If current conversation is empty/new and no user cards are mounted in DOM, return empty nodes
    if (!currentConvId && userCards.length === 0) {
      return [];
    }

    // Fallback: When transcript is not yet available, parse mounted DOM cards
    /** @type {TimelineTurnNode[]} */
    const domNodes = [];
    userCards.forEach((card, idx) => {
      const { raw: fullText, clean: normText } = extractCardText(card);
      const cleanNorm = normalizeTextForMatch(normText);
      const firstLines = cleanNorm.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 2).join(' ') || t().turnLabel(idx + 1);
      const cleanPrompt = firstLines.length > 120 ? firstLines.slice(0, 118) + '...' : firstLines;

      let timeStr = '';
      const match = (card.textContent || '').match(/\b\d{1,2}:\d{2}\b/);
      if (match) timeStr = match[0];

      const elTop = /** @type {HTMLElement} */ (card).offsetTop || 0;
      const topPercent = Math.min(98, Math.max(2, (elTop / scrollHeight) * 100));

      domNodes.push({
        index: idx + 1,
        userText: cleanPrompt,
        fullText: fullText.slice(0, CLIENT_TEXT_MATCH_CAP),
        cleanText: cleanNorm.slice(0, CLIENT_TEXT_MATCH_CAP),
        stepIndex: idx,
        responseText: '',
        timeStr,
        element: /** @type {HTMLElement} */ (card),
        topPercent,
        isActive: false,
        isFolded: false
      });
    });

    return domNodes;
  }

  // 7. Viewport Active Node Computation
  /**
   * @param {TimelineTurnNode[]} nodes
   * @param {HTMLElement | null} viewport
   */
  function updateActiveNode(nodes, viewport) {
    if (!nodes || nodes.length === 0) return;
    if (!viewport) {
      nodes.forEach((n, idx) => {
        n.isActive = (idx === nodes.length - 1);
      });
      return;
    }

    const isAtBottom = (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight) <= 80;
    if (isAtBottom) {
      nodes.forEach((n, idx) => {
        n.isActive = (idx === nodes.length - 1);
      });
      return;
    }

    const vpRect = viewport.getBoundingClientRect();
    const viewAnchor = vpRect.top + 60;
    let closestNode = null;
    let minDiff = Infinity;

    nodes.forEach(node => {
      if (!node.element) return;
      const turnContainer = node.element.closest('[class*="scroll-mt"]') || node.element;
      const rect = turnContainer.getBoundingClientRect();
      const diff = Math.abs(rect.top - viewAnchor);
      if (diff < minDiff) {
        minDiff = diff;
        closestNode = node;
      }
    });

    if (closestNode) {
      nodes.forEach(n => {
        n.isActive = (n === closestNode);
      });
    } else {
      nodes.forEach((n, idx) => {
        n.isActive = (idx === nodes.length - 1);
      });
    }
  }

  // 8. Theme Detection (CSS Color 4 + Host Hint + Reactive Observer) & Bookmark Memory Cache
  let hoveredTickIdx = -1;
  let activePreviewIdx = -1;
  let lastActiveTurnIdx = -1;
  let cachedCardHalfH = 0;
  let renderedRailSignature = '';
  /** @type {number | null} */
  let railGlideRaf = null;
  /** @type {number | null} */
  let scrollRafId = null;
  /** @type {number | null} */
  let lastPointerY = null;
  let lastRailPointerX = 0;
  let lastRailPointerY = 0;
  let lastRailMoveTime = 0;
  let diagonalLockUntil = 0;
  /** @type {ResizeObserver | null} */
  let viewportResizeObserver = null;
  /** @type {HTMLElement | null} */
  let observedViewportEl = null;
  /** @type {HTMLElement | null} */
  let observedViewportParentEl = null;
  /** @type {CanvasRenderingContext2D | null} */
  let colorProbeCtx = null;

  /**
   * Parse modern/legacy CSS color strings (rgb/rgba comma & space syntax, oklch, color(srgb ...))
   * @param {string} colorStr
   * @returns {{ r: number, g: number, b: number, a: number } | null}
   */
  function parseCssColorToRgba(colorStr) {
    if (!colorStr || colorStr === 'transparent' || colorStr === 'none') return null;

    // 1. Legacy & modern CSS Color 4 rgb()/rgba():
    //    rgb(255, 255, 255) | rgba(255, 255, 255, 0.9) | rgb(255 255 255 / 90%)
    const rgbMatch = colorStr.match(
      /^rgba?\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i
    );
    if (rgbMatch) {
      const parseChannel = (v) => v.endsWith('%') ? (parseFloat(v) / 100) * 255 : parseFloat(v);
      const parseAlpha = (v) => {
        if (v === undefined) return 1;
        return v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v);
      };
      return {
        r: parseChannel(rgbMatch[1]),
        g: parseChannel(rgbMatch[2]),
        b: parseChannel(rgbMatch[3]),
        a: parseAlpha(rgbMatch[4])
      };
    }

    // 2. Direct OKLCH lightness parse fallback (oklch(0.98 0 0 / 0.95) or oklch(98% 0 0))
    const oklchMatch = colorStr.match(/^oklch\(\s*([\d.]+%?)\s+[\d.]+%?\s+[\d.a-z-]+(?:\s*\/\s*([\d.]+%?))?\s*\)$/i);
    if (oklchMatch) {
      const lRaw = oklchMatch[1];
      const l = lRaw.endsWith('%') ? parseFloat(lRaw) / 100 : parseFloat(lRaw);
      const aRaw = oklchMatch[2];
      const a = aRaw === undefined ? 1 : (aRaw.endsWith('%') ? parseFloat(aRaw) / 100 : parseFloat(aRaw));
      const v = Math.max(0, Math.min(255, Math.round(l * 255)));
      return { r: v, g: v, b: v, a };
    }

    // 3. Universal Chromium CSS Color 4 probe via 1x1 canvas (handles oklch/oklab/color(srgb)/hsl/color-mix)
    try {
      if (!colorProbeCtx) {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        colorProbeCtx = canvas.getContext('2d', { willReadFrequently: true });
      }
      if (colorProbeCtx) {
        colorProbeCtx.clearRect(0, 0, 1, 1);
        colorProbeCtx.fillStyle = 'rgba(0, 0, 0, 0)';
        colorProbeCtx.fillStyle = colorStr;
        colorProbeCtx.fillRect(0, 0, 1, 1);
        const data = colorProbeCtx.getImageData(0, 0, 1, 1).data;
        return { r: data[0], g: data[1], b: data[2], a: data[3] / 255 };
      }
    } catch {}

    return null;
  }

  function detectThemeFromHostHints() {
    const candidates = [document.documentElement, document.body];
    for (const el of candidates) {
      if (!el) continue;
      const attrs = [
        el.getAttribute('data-theme'),
        el.getAttribute('data-color-mode'),
        el.getAttribute('data-color-scheme')
      ];
      for (const attr of attrs) {
        if (!attr) continue;
        const lower = attr.toLowerCase();
        if (lower === 'light' || lower.includes('light')) return 'light';
        if (lower === 'dark' || lower.includes('dark') || lower.includes('hc')) return 'dark';
      }
      const cl = el.classList;
      if (cl) {
        if (cl.contains('vscode-light') || cl.contains('theme-light') || cl.contains('light')) return 'light';
        if (cl.contains('vscode-dark') || cl.contains('vscode-high-contrast') || cl.contains('theme-dark') || cl.contains('dark')) return 'dark';
      }
    }
    return null;
  }

  function detectThemeMode() {
    try {
      // 1. Prioritize explicit host theme markers (html.dark / data-theme / vscode-light / color-scheme)
      const hint = detectThemeFromHostHints();
      if (hint) return hint;

      const scheme = (getComputedStyle(document.documentElement).colorScheme || '').trim().toLowerCase();
      if (scheme === 'light') return 'light';
      if (scheme === 'dark') return 'dark';

      // 2. Fallback to authoritative opaque computed background color walking up from viewport
      const startEl = getViewport() || document.body || document.documentElement;
      let el = startEl;
      while (el) {
        const bg = getComputedStyle(el).backgroundColor || '';
        const rgba = parseCssColorToRgba(bg);
        // High opacity threshold (>= 0.85) prevents translucent white/black overlays from flipping mode
        if (rgba && rgba.a >= 0.85) {
          const lum = (0.2126 * rgba.r + 0.7152 * rgba.g + 0.0722 * rgba.b) / 255;
          return lum > 0.55 ? 'light' : 'dark';
        }
        el = el.parentElement;
      }
    } catch {}

    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  let cachedThemeMode = detectThemeMode();

  function refreshThemeMode(forceApply = false) {
    const nextTheme = detectThemeMode();
    if (!forceApply && nextTheme === cachedThemeMode) return;
    cachedThemeMode = nextTheme;
    const handle = document.getElementById('agy-timeline-handle');
    const menu = document.getElementById('agy-timeline-menu');
    if (handle) handle.setAttribute('data-agy-theme', cachedThemeMode);
    if (menu) menu.setAttribute('data-agy-theme', cachedThemeMode);
    if (handle && currentNodes.length > 0) {
      const expanded = hoveredTickIdx >= 0 && hoveredTickIdx < currentNodes.length && isHovering();
      applyFisheyeGeometry(handle, expanded ? hoveredTickIdx : -1, expanded, expanded ? lastPointerY : null);
    }
  }

  /** @type {Record<string, Record<string, boolean>> | null} */
  let bookmarksCache = null;

  function loadBookmarksMap() {
    if (bookmarksCache) return bookmarksCache;
    try {
      const raw = localStorage.getItem(BOOKMARKS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          bookmarksCache = parsed;
          return bookmarksCache;
        }
      }
    } catch {}
    bookmarksCache = {};
    return bookmarksCache;
  }

  function saveBookmarksMap(map) {
    bookmarksCache = map;
    try {
      if (Object.keys(map).length === 0) {
        localStorage.removeItem(BOOKMARKS_KEY);
      } else {
        localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(map));
      }
    } catch {}
  }

  function getTurnBookmarkKey(node) {
    return String(node.stepIndex !== undefined && node.stepIndex !== null ? node.stepIndex : node.index);
  }

  function getConvBookmarksMap() {
    const convKey = currentConvId || '_default';
    const map = loadBookmarksMap();
    const convEntry = map[convKey];
    return (convEntry && typeof convEntry === 'object') ? convEntry : null;
  }

  function isTurnBookmarked(node) {
    const convEntry = getConvBookmarksMap();
    return Boolean(convEntry && convEntry[getTurnBookmarkKey(node)]);
  }

  function toggleTurnBookmark(node) {
    const convKey = currentConvId || '_default';
    const key = getTurnBookmarkKey(node);
    const map = loadBookmarksMap();
    if (!map[convKey] || typeof map[convKey] !== 'object') {
      map[convKey] = {};
    }
    const next = !map[convKey][key];
    if (next) {
      map[convKey][key] = true;
    } else {
      delete map[convKey][key];
      if (Object.keys(map[convKey]).length === 0) {
        delete map[convKey];
      }
    }
    saveBookmarksMap(map);
    return next;
  }

  function getActiveTurnIndex(nodes) {
    const idx = nodes.findIndex(n => n.isActive);
    if (idx >= 0) return idx;
    return nodes.length > 0 ? nodes.length - 1 : -1;
  }

  function ensureViewportResizeObserver(vp) {
    if (!vp || typeof ResizeObserver === 'undefined') return;
    const parentEl = vp.parentElement;
    if (vp === observedViewportEl && parentEl === observedViewportParentEl) return;
    if (viewportResizeObserver) viewportResizeObserver.disconnect();
    observedViewportEl = vp;
    observedViewportParentEl = parentEl;
    viewportResizeObserver = new ResizeObserver(() => {
      syncRailAnchorPosition(
        document.getElementById('agy-timeline-handle'),
        document.getElementById('agy-timeline-menu')
      );
    });
    viewportResizeObserver.observe(vp);
    if (parentEl && parentEl !== document.body) {
      viewportResizeObserver.observe(parentEl);
    }
    if (document.body) {
      viewportResizeObserver.observe(document.body);
    }
  }

  function syncRailAnchorPosition(handle, menu) {
    const vp = getViewport();
    ensureViewportResizeObserver(vp);
    const vpRect = vp ? vp.getBoundingClientRect() : null;

    // Hide rail & card completely when chat viewport is hidden/collapsed
    if (!vp || !vpRect || vpRect.width <= 0 || vpRect.height <= 0) {
      if (handle) handle.classList.add('is-hidden');
      if (menu && menu.classList.contains('show')) hideMenu();
      return;
    }

    if (handle) handle.classList.remove('is-hidden');

    const isNarrow = vpRect.width < 560;
    const gutterOffset = isNarrow ? 3 : 10;
    const baseLeft = Math.max(4, Math.min(window.innerWidth - 24, Math.round(vpRect.left) + gutterOffset));

    // Align rail center vertically to visible chat viewport area
    const visibleTop = Math.max(0, vpRect.top);
    const visibleBottom = Math.min(window.innerHeight, vpRect.bottom);
    const visibleHeight = Math.max(80, visibleBottom - visibleTop);
    const railCenterY = Math.round(visibleTop + visibleHeight / 2);
    const railMaxH = Math.max(80, Math.min(Math.round(visibleHeight * 0.74), Math.round(window.innerHeight * 0.68)));

    if (handle) {
      handle.style.setProperty('--rail-left', `${baseLeft}px`);
      handle.style.setProperty('--rail-top', `${railCenterY}px`);
      handle.style.setProperty('--rail-max-h', `${railMaxH}px`);
    }

    if (menu) {
      // Expanded handle spans [baseLeft, baseLeft + 44]
      const expandedRailRight = baseLeft + 44;
      const rightSpace = window.innerWidth - expandedRailRight - 12;
      const leftSpace = baseLeft - 12;
      const desiredW = 344;
      const minComfortW = 200;

      let cardLeft = expandedRailRight;
      let cardW = desiredW;
      let isFlippedLeft = false;

      if (rightSpace >= minComfortW || rightSpace >= leftSpace) {
        isFlippedLeft = false;
        cardW = Math.max(140, Math.min(desiredW, Math.max(0, rightSpace)));
        if (cardLeft + cardW > window.innerWidth - 12) {
          cardW = Math.max(120, Math.min(cardW, window.innerWidth - 24));
          cardLeft = Math.max(12, window.innerWidth - 12 - cardW);
        }
      } else {
        // Right split-pane has insufficient right space: flip card cleanly to the left of the rail
        isFlippedLeft = true;
        cardW = Math.max(140, Math.min(desiredW, Math.max(0, leftSpace)));
        cardLeft = Math.max(12, baseLeft - cardW);
      }

      menu.classList.toggle('is-flipped-left', isFlippedLeft);
      menu.style.setProperty('--card-left', `${Math.round(cardLeft)}px`);
      menu.style.setProperty('--card-w', `${Math.round(cardW)}px`);
      cachedCardHalfH = 0;
    }
  }

  /**
   * Gently keep the active tick visible inside scrollable rail for 70-300+ turn conversations.
   * Directly adjusts handle.scrollTop (never calls scrollIntoView) to preserve 0px main-viewport displacement.
   * @param {HTMLElement} handle
   * @param {number} idx
   */
  function scrollTickIntoRailView(handle, idx) {
    if (!handle || idx < 0 || isHovering()) return;
    if (handle.scrollHeight <= handle.clientHeight + 2) return;
    const row = /** @type {HTMLElement | null} */ (handle.querySelector(`.agy-tick-row[data-turn-idx="${idx}"]`));
    if (!row) return;

    const rowTop = row.offsetTop;
    const rowBottom = rowTop + row.offsetHeight;
    const pad = 24;
    if (rowTop < handle.scrollTop + pad) {
      handle.scrollTop = Math.max(0, rowTop - pad);
    } else if (rowBottom > handle.scrollTop + handle.clientHeight - pad) {
      handle.scrollTop = Math.min(handle.scrollHeight - handle.clientHeight, rowBottom - handle.clientHeight + pad);
    }
  }

  /**
   * Apply continuous Gaussian fisheye geometry using strict read-then-write separation (zero layout thrash)
   * @param {HTMLElement} handle
   * @param {number} focalIdx
   * @param {boolean} [expanded]
   * @param {number | null} [pointerY]
   * @param {Array<{ centerY: number, height: number }> | null} [preMeasured]
   */
  function applyFisheyeGeometry(handle, focalIdx, expanded = false, pointerY = null, preMeasured = null) {
    if (!handle) return;
    const rows = Array.from(handle.querySelectorAll('.agy-tick-row'));
    const currentIdx = getActiveTurnIndex(currentNodes);
    const isLight = cachedThemeMode === 'light';
    const minW = 6;
    const maxW = 28;
    const sigma = 1.9;

    // READ PASS: measure all tick geometries upfront before any DOM mutation
    let metrics = preMeasured;
    if (expanded && pointerY !== null && !metrics) {
      metrics = rows.map(row => {
        const rect = row.getBoundingClientRect();
        return { centerY: rect.top + rect.height / 2, height: Math.max(rect.height, 1) };
      });
    }

    // WRITE PASS: mutate classes and CSS variables without triggering interleaved reflow
    handle.classList.toggle('is-expanded', Boolean(expanded));

    if (!expanded) {
      handle.classList.remove('is-gliding');
      for (let idx = 0; idx < rows.length; idx++) {
        const row = rows[idx];
        const bar = /** @type {HTMLElement | null} */ (row.firstElementChild);
        row.classList.toggle('is-current', idx === currentIdx);
        row.classList.remove('is-focal');
        if (bar) {
          bar.style.setProperty('--tick-w', `${minW}px`);
          bar.style.removeProperty('background-color');
        }
      }
      return;
    }

    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const bar = /** @type {HTMLElement | null} */ (row.firstElementChild);
      const isCurrent = idx === currentIdx;
      const isFocal = idx === focalIdx;
      row.classList.toggle('is-current', isCurrent);
      row.classList.toggle('is-focal', isFocal);

      let dist = Math.abs(idx - focalIdx);
      if (pointerY !== null && metrics && metrics[idx]) {
        dist = Math.abs(metrics[idx].centerY - pointerY) / metrics[idx].height;
      }

      const weight = Math.exp(-(dist * dist) / (2 * sigma * sigma));
      const widthPx = minW + (maxW - minW) * weight;
      if (bar) {
        bar.style.setProperty('--tick-w', `${widthPx.toFixed(1)}px`);
        // Preserve CSS styling for focal, current reading turn, bookmarked, and loading states
        if (isFocal || isCurrent || row.classList.contains('is-bookmarked') || row.classList.contains('is-loading')) {
          bar.style.removeProperty('background-color');
        } else {
          const alpha = (isLight ? 0.28 : 0.24) + (isLight ? 0.34 : 0.30) * weight;
          bar.style.backgroundColor = isLight
            ? `rgba(24, 24, 27, ${alpha.toFixed(2)})`
            : `rgba(255, 255, 255, ${alpha.toFixed(2)})`;
        }
      }
    }
  }

  function handleRailPointerMove(handle, clientY) {
    lastPointerY = clientY;
    if (railGlideRaf) return;
    railGlideRaf = requestAnimationFrame(() => {
      railGlideRaf = null;
      if (!isHoveringHandle || currentNodes.length === 0) return;
      const rows = Array.from(handle.querySelectorAll('.agy-tick-row'));
      if (rows.length === 0) return;

      // Single READ pass for both hit-testing and fisheye geometry
      const metrics = new Array(rows.length);
      let bestIdx = 0;
      let bestDist = Infinity;
      let bestCenterY = window.innerHeight / 2;
      for (let idx = 0; idx < rows.length; idx++) {
        const rect = rows[idx].getBoundingClientRect();
        const centerY = rect.top + rect.height / 2;
        metrics[idx] = { centerY, height: Math.max(rect.height, 1) };
        const d = Math.abs(centerY - lastPointerY);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = idx;
          bestCenterY = centerY;
        }
      }

      handle.classList.add('is-gliding');
      hoveredTickIdx = bestIdx;
      applyFisheyeGeometry(handle, bestIdx, true, lastPointerY, metrics);
      showPreviewCardForTurn(bestIdx, rows[bestIdx], bestCenterY);
    });
  }

  function syncRailBookmarks(handle, nodes) {
    if (!handle) return;
    const convEntry = getConvBookmarksMap();
    const rows = handle.querySelectorAll('.agy-tick-row');
    for (let idx = 0; idx < rows.length; idx++) {
      const node = nodes[idx];
      if (node) {
        const saved = Boolean(convEntry && convEntry[getTurnBookmarkKey(node)]);
        rows[idx].classList.toggle('is-bookmarked', saved);
      }
    }
  }

  function ensureHandle() {
    let handle = document.getElementById('agy-timeline-handle');
    if (!handle) {
      handle = document.createElement('div');
      handle.id = 'agy-timeline-handle';
      handle.setAttribute('data-agy-theme', cachedThemeMode);
      document.body.appendChild(handle);

      const onHandleEnter = () => {
        if (currentNodes.length === 0) return;
        isHoveringHandle = true;
        handleEnterTime = performance.now();
        diagonalLockUntil = 0;
        cancelScrollAnimation();
        sessionArrivalPending = false;
        streamLockActive = false;
        userInteractedWithScroll = true;
        if (arrivalAnchorRaf) {
          cancelAnimationFrame(arrivalAnchorRaf);
          arrivalAnchorRaf = null;
        }
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
        if (hoverIntentTimer) clearTimeout(hoverIntentTimer);
        hoverIntentTimer = window.setTimeout(() => {
          hoverIntentTimer = null;
          if (isHoveringHandle && currentNodes.length > 0 && activePreviewIdx < 0) {
            if (lastPointerY !== null) {
              handleRailPointerMove(handle, lastPointerY);
              return;
            }
            const idx = hoveredTickIdx >= 0 ? hoveredTickIdx : getActiveTurnIndex(currentNodes);
            const row = handle.querySelector(`.agy-tick-row[data-turn-idx="${idx}"]`);
            if (idx >= 0) {
              hoveredTickIdx = idx;
              applyFisheyeGeometry(handle, idx, true);
              showPreviewCardForTurn(idx, row);
            }
          }
        }, 90);
      };

      const onHandleLeave = (e) => {
        isHoveringHandle = false;
        handleEnterTime = 0;
        diagonalLockUntil = 0;
        if (hoverIntentTimer) {
          clearTimeout(hoverIntentTimer);
          hoverIntentTimer = null;
        }
        const related = /** @type {Node | null} */ (e.relatedTarget);
        const menu = document.getElementById('agy-timeline-menu');
        if (related && menu && (menu === related || menu.contains(related))) {
          isHoveringMenu = true;
          return;
        }
        hoveredTickIdx = -1;
        applyFisheyeGeometry(handle, -1, false);
        scheduleHideMenu(160);
      };

      handle.addEventListener('mouseenter', onHandleEnter);
      handle.addEventListener('mouseleave', onHandleLeave);
      handle.addEventListener('pointermove', (e) => {
        if (currentNodes.length === 0) return;
        isHoveringHandle = true;
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
        const now = performance.now();
        const dt = now - lastRailMoveTime;
        const dx = e.clientX - lastRailPointerX;
        const dy = e.clientY - lastRailPointerY;
        lastRailPointerX = e.clientX;
        lastRailPointerY = e.clientY;
        lastRailMoveTime = now;

        const menu = document.getElementById('agy-timeline-menu');
        const menuVisible = Boolean(menu && menu.classList.contains('show'));

        // Honor initial hover intent window after mouseenter so fast pass-through never pops card
        if (!menuVisible && handleEnterTime > 0 && (now - handleEnterTime) < 85) {
          lastPointerY = e.clientY;
          return;
        }

        // Safe diagonal travel tolerance: when user slides horizontally from a tick toward
        // the preview card / bookmark button, keep current turn locked to avoid accidental turn switch.
        const isFlippedLeft = Boolean(menu && menu.classList.contains('is-flipped-left'));
        const movingTowardCard = isFlippedLeft ? dx < -1.5 : dx > 1.5;

        if (menuVisible && activePreviewIdx >= 0 && dt < 120) {
          if (movingTowardCard && Math.abs(dx) >= Math.abs(dy) * 0.9) {
            diagonalLockUntil = now + 180;
            return;
          }
          if (now < diagonalLockUntil) {
            if (Math.abs(dy) > Math.abs(dx) * 1.4 && Math.abs(dy) >= 4) {
              diagonalLockUntil = 0;
            } else {
              return;
            }
          }
        }

        handleRailPointerMove(handle, e.clientY);
      }, { passive: true });

      // Single delegated click handler for all ticks (avoids per-row listener churn)
      handle.addEventListener('click', async (e) => {
        const target = /** @type {HTMLElement | null} */ (e.target);
        const row = target?.closest('.agy-tick-row');
        if (!row) return;
        e.stopPropagation();
        const idx = Number(row.getAttribute('data-turn-idx'));
        const targetNode = Number.isInteger(idx) ? currentNodes[idx] : null;
        if (!targetNode) return;
        await jumpToTurn(targetNode, idx);
        if (isHovering()) {
          applyFisheyeGeometry(handle, idx, true);
          scheduleHideMenu(260);
        } else {
          applyFisheyeGeometry(handle, -1, false);
        }
      });
    }
    return handle;
  }

  function renderTickRail(handle, nodes) {
    if (!handle) return;
    handle.setAttribute('data-agy-theme', cachedThemeMode);
    syncRailAnchorPosition(handle, document.getElementById('agy-timeline-menu'));
    if (nodes.length === 0) {
      handle.classList.add('is-empty');
      if (renderedRailSignature !== 'empty') {
        renderedRailSignature = 'empty';
        handle.innerHTML = '';
      }
      return;
    }

    handle.classList.remove('is-empty');
    handle.classList.toggle('is-dense', nodes.length > 36 && nodes.length <= 70);
    handle.classList.toggle('is-ultra-dense', nodes.length > 70);
    const sig = `${currentConvId}::${nodes.length}::${nodes.map(n => n.stepIndex ?? n.index).join(',')}`;
    if (renderedRailSignature !== sig) {
      renderedRailSignature = sig;
      const frag = document.createDocumentFragment();
      for (let idx = 0; idx < nodes.length; idx++) {
        const row = document.createElement('div');
        row.className = 'agy-tick-row';
        row.setAttribute('data-turn-idx', String(idx));
        const bar = document.createElement('div');
        bar.className = 'agy-tick-bar';
        row.appendChild(bar);
        frag.appendChild(row);
      }
      handle.innerHTML = '';
      handle.appendChild(frag);
    }

    syncRailBookmarks(handle, nodes);
    const expanded = hoveredTickIdx >= 0 && hoveredTickIdx < nodes.length && isHovering();
    applyFisheyeGeometry(handle, expanded ? hoveredTickIdx : -1, expanded, expanded ? lastPointerY : null);
    const currentIdx = getActiveTurnIndex(nodes);
    if (!expanded && currentIdx !== lastActiveTurnIdx) {
      lastActiveTurnIdx = currentIdx;
      scrollTickIntoRailView(handle, currentIdx);
    }
  }

  function updateHandleState(handle, turnsCount) {
    if (!handle) return;
    renderTickRail(handle, turnsCount > 0 ? currentNodes : []);
  }

  // 9. Codex-Style Floating Single-Turn Preview Card
  function ensureMenu() {
    let menu = document.getElementById('agy-timeline-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'agy-timeline-menu';
      menu.setAttribute('data-agy-theme', cachedThemeMode);
      document.body.appendChild(menu);

      const onMenuEnter = () => {
        isHoveringMenu = true;
        diagonalLockUntil = 0;
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
      };

      const onMenuLeave = (e) => {
        isHoveringMenu = false;
        const related = /** @type {Node | null} */ (e.relatedTarget);
        const handle = document.getElementById('agy-timeline-handle');
        if (related && handle && (handle === related || handle.contains(related))) {
          isHoveringHandle = true;
          return;
        }
        hoveredTickIdx = -1;
        if (handle) applyFisheyeGeometry(handle, -1, false);
        scheduleHideMenu(160);
      };

      menu.addEventListener('mouseenter', onMenuEnter);
      menu.addEventListener('mouseleave', onMenuLeave);
    }
    return menu;
  }

  function ensureCardSkeleton(menu) {
    if (menu.querySelector('.agy-codex-head')) return;
    const texts = t();
    menu.innerHTML = `
      <div class="agy-codex-head">
        <div class="agy-codex-title"></div>
        <button class="agy-codex-bookmark" type="button" aria-label="${escapeHtml(texts.bookmarkAriaLabel)}">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
          </svg>
        </button>
      </div>
      <div class="agy-codex-reply"></div>
    `;

    const bmBtn = menu.querySelector('.agy-codex-bookmark');
    if (bmBtn) {
      bmBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const node = currentNodes[activePreviewIdx];
        if (!node) return;
        const nowSaved = toggleTurnBookmark(node);
        const curTexts = t();
        bmBtn.classList.toggle('is-saved', nowSaved);
        bmBtn.title = nowSaved ? curTexts.bookmarkRemove : curTexts.bookmarkAdd;
        const svg = bmBtn.querySelector('svg');
        if (svg) svg.setAttribute('fill', nowSaved ? 'currentColor' : 'none');
        const handle = document.getElementById('agy-timeline-handle');
        if (handle) {
          syncRailBookmarks(handle, currentNodes);
          const expanded = hoveredTickIdx >= 0 && isHovering();
          applyFisheyeGeometry(handle, expanded ? hoveredTickIdx : -1, expanded);
        }
      });
    }

    menu.onclick = async (e) => {
      if (e.target && /** @type {HTMLElement} */ (e.target).closest('.agy-codex-bookmark')) return;
      e.stopPropagation();
      const targetIdx = activePreviewIdx;
      const targetNode = currentNodes[targetIdx];
      if (targetNode) {
        await jumpToTurn(targetNode, targetIdx);
        if (isHovering()) {
          scheduleHideMenu(260);
        } else {
          hideMenu();
        }
      }
    };
  }

  /**
   * @param {number} idx
   * @param {Element | null} rowEl
   * @param {number | null} [preMeasuredCenterY]
   */
  function showPreviewCardForTurn(idx, rowEl, preMeasuredCenterY = null) {
    if (idx < 0 || idx >= currentNodes.length) return;
    const node = currentNodes[idx];
    const menu = ensureMenu();
    ensureCardSkeleton(menu);
    const wasVisible = menu.classList.contains('show');
    if (menu.getAttribute('data-agy-theme') !== cachedThemeMode) {
      menu.setAttribute('data-agy-theme', cachedThemeMode);
    }
    // Only sync anchor position on initial card reveal; resize/layout observers keep it updated
    if (!wasVisible) {
      syncRailAnchorPosition(document.getElementById('agy-timeline-handle'), menu);
    }

    const texts = t();
    const saved = isTurnBookmarked(node);
    const replyText = (node.responseText || '').trim();
    const fallbackBody = node.cleanText || node.fullText || '';
    const bodyText = replyText || (fallbackBody.length > 24 ? fallbackBody : texts.replyPendingFallback);
    const nextCardKey = `${currentConvId}::${idx}::${node.userText}::${bodyText}::${saved}`;
    const replyEl = menu.querySelector('.agy-codex-reply');
    const isCardLoading = Boolean(replyEl && replyEl.classList.contains('is-loading') && activePreviewIdx === idx);

    const contentChanged = activePreviewIdx !== idx || !wasVisible || (!isCardLoading && menu.dataset.previewKey !== nextCardKey);
    if (contentChanged) {
      activePreviewIdx = idx;
      menu.dataset.previewKey = nextCardKey;

      const titleEl = menu.querySelector('.agy-codex-title');
      const bmBtn = menu.querySelector('.agy-codex-bookmark');
      if (titleEl) titleEl.textContent = node.userText;
      if (replyEl) {
        replyEl.textContent = bodyText;
        replyEl.classList.toggle('is-empty', !replyText);
        replyEl.classList.remove('is-loading');
      }
      if (bmBtn) {
        bmBtn.setAttribute('aria-label', texts.bookmarkAriaLabel);
        bmBtn.classList.toggle('is-saved', saved);
        bmBtn.title = saved ? texts.bookmarkRemove : texts.bookmarkAdd;
        const svg = bmBtn.querySelector('svg');
        if (svg) svg.setAttribute('fill', saved ? 'currentColor' : 'none');
      }
    }

    // GPU-composited Y position aligned with hovered tick; only re-measure offsetHeight on first show or content change
    let centerY = preMeasuredCenterY;
    if (centerY === null) {
      const rect = rowEl ? rowEl.getBoundingClientRect() : null;
      centerY = rect ? (rect.top + rect.height / 2) : (window.innerHeight / 2);
    }
    if (!wasVisible || contentChanged || cachedCardHalfH <= 0) {
      cachedCardHalfH = Math.max(42, Math.ceil((menu.offsetHeight || 104) / 2) + 12);
    }
    const minY = Math.min(cachedCardHalfH, Math.floor(window.innerHeight / 2));
    const maxY = Math.max(minY, window.innerHeight - cachedCardHalfH);
    const clampedY = Math.max(minY, Math.min(maxY, centerY));
    menu.style.setProperty('--card-y', `${Math.round(clampedY)}px`);

    if (!wasVisible) {
      menu.classList.add('show');
    }
  }

  function showMenu() {
    if (currentNodes.length === 0) return;
    const idx = hoveredTickIdx >= 0 ? hoveredTickIdx : getActiveTurnIndex(currentNodes);
    const handle = ensureHandle();
    const row = handle.querySelector(`.agy-tick-row[data-turn-idx="${idx}"]`);
    if (idx >= 0) {
      hoveredTickIdx = idx;
      applyFisheyeGeometry(handle, idx, true);
      showPreviewCardForTurn(idx, row);
    }
  }

  function hideMenu() {
    if (hoverIntentTimer) {
      clearTimeout(hoverIntentTimer);
      hoverIntentTimer = null;
    }
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (railGlideRaf) {
      cancelAnimationFrame(railGlideRaf);
      railGlideRaf = null;
    }
    lastPointerY = null;
    diagonalLockUntil = 0;
    cachedCardHalfH = 0;
    isHoveringHandle = false;
    isHoveringMenu = false;
    hoveredTickIdx = -1;
    activePreviewIdx = -1;

    const menu = document.getElementById('agy-timeline-menu');
    const handle = document.getElementById('agy-timeline-handle');
    if (menu) menu.classList.remove('show');
    if (handle) {
      handle.classList.remove('is-active');
      applyFisheyeGeometry(handle, -1, false);
    }
  }

  function scheduleHideMenu(delay = 180) {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => {
      hideTimer = null;
      if (!isHovering()) {
        hideMenu();
      }
    }, delay);
  }

  function renderMenuList(menu, nodes) {
    if (!menu || !menu.classList.contains('show')) return;
    if (activePreviewIdx >= 0 && activePreviewIdx < nodes.length) {
      const handle = document.getElementById('agy-timeline-handle');
      const row = handle ? handle.querySelector(`.agy-tick-row[data-turn-idx="${activePreviewIdx}"]`) : null;
      showPreviewCardForTurn(activePreviewIdx, row);
    } else {
      hideMenu();
    }
  }

  function updateActiveCardClasses(menu, nodes) {
    const handle = document.getElementById('agy-timeline-handle');
    if (!handle) return;
    const currentIdx = getActiveTurnIndex(nodes);
    if (hoveredTickIdx < 0) {
      applyFisheyeGeometry(handle, -1, false);
      if (currentIdx !== lastActiveTurnIdx) {
        lastActiveTurnIdx = currentIdx;
        scrollTickIntoRailView(handle, currentIdx);
      }
    }
  }

  // 10. Precision Jump (Instant on mounted, on-demand auto-expansion on folded)
  /** @type {number | null} */
  let activeScrollTimer = null;

  function cancelScrollAnimation() {
    if (activeScrollTimer) {
      clearInterval(activeScrollTimer);
      activeScrollTimer = null;
    }
  }

  function smoothScrollTo(viewport, targetTop, duration = 220) {
    cancelScrollAnimation();

    const startTop = viewport.scrollTop;
    const distance = targetTop - startTop;
    if (Math.abs(distance) < 2) {
      viewport.scrollTop = targetTop;
      return;
    }

    const startTime = performance.now();
    activeScrollTimer = window.setInterval(() => {
      const elapsed = performance.now() - startTime;
      const progress = Math.min(elapsed / duration, 1);
      // easeOutCubic
      const ease = 1 - Math.pow(1 - progress, 3);
      viewport.scrollTop = startTop + distance * ease;

      if (progress >= 1) {
        cancelScrollAnimation();
        viewport.scrollTop = targetTop;
      }
    }, 16);
  }

  function computeTargetScrollTopForElement(viewport, element) {
    const turnContainer = element.closest('[class*="scroll-mt"]') || element;
    const vpRect = viewport.getBoundingClientRect();
    const elRect = turnContainer.getBoundingClientRect();
    const currentScrollTop = viewport.scrollTop;

    const relativeOffset = elRect.top - vpRect.top;
    const targetScrollTop = currentScrollTop + relativeOffset;

    const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    return Math.max(0, Math.min(maxScroll, targetScrollTop));
  }

  function scrollToElement(viewport, element) {
    const finalTop = computeTargetScrollTopForElement(viewport, element);
    smoothScrollTo(viewport, finalTop, 220);
  }

  /**
   * Jump to Turn Node with concurrency sequence guard & real loading feedback
   * @param {TimelineTurnNode} node
   * @param {number} [rowIdx]
   */
  async function jumpToTurn(node, rowIdx = -1) {
    const viewport = getViewport();
    if (!viewport) return;

    const myJumpSeq = ++activeJumpSeq;

    // 1. 立即解除任何被动滚动守护与流式锁定，标记用户已发起明确的主动定位
    isNavigatingTurn = true;
    userInteractedWithScroll = true;
    sessionArrivalPending = false;
    streamLockActive = false;
    if (arrivalAnchorRaf) {
      cancelAnimationFrame(arrivalAnchorRaf);
      arrivalAnchorRaf = null;
    }
    cancelScrollAnimation();

    // 重新扫描最新 DOM 节点，校准元素引用
    currentNodes = scanTurns();
    let targetNode = currentNodes.find(n => n.index === node.index) || node;

    // Case 1: Already mounted in DOM
    if (targetNode.element && targetNode.element.isConnected) {
      scrollToElement(viewport, targetNode.element);
      scheduleTrackedTimeout(() => {
        if (myJumpSeq === activeJumpSeq) isNavigatingTurn = false;
      }, 300);
      return;
    }

    // Case 2: Folded earlier turn -> User explicitly clicked, expand history on-demand
    const handle = document.getElementById('agy-timeline-handle');
    const resolvedIdx = rowIdx >= 0 ? rowIdx : currentNodes.findIndex(n => n.index === targetNode.index);
    const tickEl = (handle && resolvedIdx >= 0)
      ? handle.querySelector(`.agy-tick-row[data-turn-idx="${resolvedIdx}"]`)
      : null;
    const menu = document.getElementById('agy-timeline-menu');
    const replyEl = menu?.querySelector('.agy-codex-reply');
    const hadEmptyClass = replyEl ? replyEl.classList.contains('is-empty') : false;
    const prevReplyText = replyEl ? (replyEl.textContent || '') : '';
    const updatedCardLoading = Boolean(replyEl && menu?.classList.contains('show') && activePreviewIdx === resolvedIdx);

    if (handle) {
      handle.querySelectorAll('.agy-tick-row.is-loading').forEach(el => el.classList.remove('is-loading'));
    }
    if (tickEl) tickEl.classList.add('is-loading');
    if (updatedCardLoading && replyEl) {
      replyEl.classList.add('is-loading');
      replyEl.classList.remove('is-empty');
      replyEl.textContent = t().expandingTurn(targetNode.index);
    }

    try {
      let attempts = 0;
      const maxAttempts = 25;
      while (attempts < maxAttempts) {
        if (myJumpSeq !== activeJumpSeq) return;
        attempts++;
        currentNodes = scanTurns();
        const found = currentNodes.find(n => n.index === targetNode.index);
        if (found && found.element && found.element.isConnected) {
          targetNode = found;
          break;
        }

        let loadBtn = findLoadOlderBtn(viewport);
        if (!loadBtn) {
          break;
        }

        // 若按钮当前正处于繁忙禁用状态，最多等待 1200ms 直至解除禁用
        if (loadBtn.disabled) {
          const waitStart = performance.now();
          let becameEnabled = false;
          while (performance.now() - waitStart < 1200) {
            await new Promise(r => scheduleTrackedTimeout(r, 60));
            if (myJumpSeq !== activeJumpSeq) return;
            loadBtn = findLoadOlderBtn(viewport);
            if (!loadBtn) break;
            if (!loadBtn.disabled) {
              becameEnabled = true;
              break;
            }
          }
          if (!becameEnabled || !loadBtn) break;
        }

        const prevAria = loadBtn.getAttribute('aria-label') || '';
        const prevCardsCount = getUserCards().length;
        loadBtn.click();

        // 轮询等待目标卡片挂载、按钮 aria 变更、卡片总数增加或按钮自然销毁
        const clickStart = performance.now();
        while (performance.now() - clickStart < 1600) {
          await new Promise(r => scheduleTrackedTimeout(r, 50));
          if (myJumpSeq !== activeJumpSeq) return;
          currentNodes = scanTurns();
          const curFound = currentNodes.find(n => n.index === targetNode.index);
          if (curFound && curFound.element && curFound.element.isConnected) {
            targetNode = curFound;
            break;
          }
          const curBtn = findLoadOlderBtn(viewport);
          if (!curBtn) {
            break;
          }
          if (curBtn.getAttribute('aria-label') !== prevAria || getUserCards().length > prevCardsCount) {
            break;
          }
        }

        if (targetNode.element && targetNode.element.isConnected) {
          break;
        }
      }

      if (myJumpSeq !== activeJumpSeq) return;
      currentNodes = scanTurns();
      const finalNode = currentNodes.find(n => n.index === targetNode.index) || targetNode;
      if (finalNode && finalNode.element && finalNode.element.isConnected) {
        scrollToElement(viewport, finalNode.element);
      }
    } finally {
      if (tickEl) tickEl.classList.remove('is-loading');
      if (updatedCardLoading && replyEl && myJumpSeq === activeJumpSeq && activePreviewIdx === resolvedIdx) {
        replyEl.classList.remove('is-loading');
        replyEl.classList.toggle('is-empty', hadEmptyClass);
        replyEl.textContent = prevReplyText;
      }
      scheduleTrackedTimeout(() => {
        if (myJumpSeq === activeJumpSeq) isNavigatingTurn = false;
      }, 300);
    }
  }

  // 11. Smart Turn Anchoring Controller (Session Switch Arrival & New Turn Lock)
  function checkAndApplyViewAnchoring(viewport) {
    if (!viewport || isNavigatingTurn) return;
    const userCards = getUserCards();
    if (userCards.length === 0) return;

    const lastCard = userCards[userCards.length - 1];
    const { clean: currentLastText } = extractCardText(lastCard);
    const currentBottomPromptSig = normalizeTextForMatch(currentLastText);

    // 场景 1：切换/进入新对话时，自动定位至最后一轮对话的刚开始
    if (sessionArrivalPending && !userInteractedWithScroll && !isNavigatingTurn) {
      checkAndApplyArrivalAnchor(viewport);
    }

    // 场景 2：在当前会话中产生新一轮对话（用户发送了新提问）
    // 必须判定末尾卡片提问内容发生实质改变，严禁仅凭 userCards.length 增大判定
    const isNewUserPromptSent = !isNavigatingTurn &&
      lastKnownBottomPrompt &&
      currentBottomPromptSig &&
      lastKnownBottomPrompt !== currentBottomPromptSig;

    if (isNewUserPromptSent) {
      if (currentPrefs.disableAutoScrollOnSend) {
        userInteractedWithScroll = false;
        streamLockActive = true;
        scrollToElement(viewport, lastCard);
      }
    }

    // 场景 2 伴随：模型在流式输出期间，维持视口在这一轮提问头部，防止被宿主强制滚底
    if (!isNavigatingTurn && streamLockActive && !userInteractedWithScroll && currentPrefs.disableAutoScrollOnSend) {
      const finalTop = computeTargetScrollTopForElement(viewport, lastCard);
      const isNearBottom = (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight) <= 80;
      if (isNearBottom) {
        viewport.scrollTop = finalTop;
      }
    }

    if (currentBottomPromptSig) {
      lastKnownBottomPrompt = currentBottomPromptSig;
    }
  }

  // 12. Passive Viewport Tracking & Scroll Controller (Leak-Free Listener Lifecycle)
  /** @type {HTMLElement | null} */
  let trackedViewport = null;

  // 仅在真实的手动滚动动作（滚轮、触摸手势、方向键）时解除自动锚定与锁定
  const onManualScrollInteraction = () => {
    cancelScrollAnimation();
    userInteractedWithScroll = true;
    sessionArrivalPending = false;
    streamLockActive = false;
    if (arrivalAnchorRaf) {
      cancelAnimationFrame(arrivalAnchorRaf);
      arrivalAnchorRaf = null;
    }
  };

  // 单一具名键盘导航监听（顶层仅绑定一次，绝不随 viewport 切换重复泄漏）
  const onManualScrollKeyDown = (e) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
      onManualScrollInteraction();
    }
  };
  window.addEventListener('keydown', onManualScrollKeyDown, { passive: true });

  const onViewportScroll = () => {
    const viewport = trackedViewport;
    if (!viewport) return;

    // 在会话切换到达守护期间，若检测到宿主强行滚底或偏离卡片，立即同步纠正
    if (sessionArrivalPending && !userInteractedWithScroll && !isNavigatingTurn) {
      checkAndApplyArrivalAnchor(viewport);
    }

    if (currentNodes.length === 0) return;
    if (scrollRafId) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null;
      const vp = trackedViewport;
      if (!vp || !vp.isConnected || currentNodes.length === 0) return;
      const prevActiveIdx = getActiveTurnIndex(currentNodes);
      updateActiveNode(currentNodes, vp);
      const nextActiveIdx = getActiveTurnIndex(currentNodes);
      if (nextActiveIdx !== prevActiveIdx || nextActiveIdx !== lastActiveTurnIdx) {
        const menu = document.getElementById('agy-timeline-menu');
        updateActiveCardClasses(menu, currentNodes);
      }
    });
  };

  function detachScrollController() {
    if (trackedViewport) {
      trackedViewport.removeEventListener('wheel', onManualScrollInteraction);
      trackedViewport.removeEventListener('touchstart', onManualScrollInteraction);
      trackedViewport.removeEventListener('scroll', onViewportScroll);
      trackedViewport = null;
    }
  }

  function setupScrollController(viewport) {
    if (!viewport || (trackedViewport === viewport && viewport.isConnected)) return;
    detachScrollController();
    trackedViewport = viewport;
    viewport.addEventListener('wheel', onManualScrollInteraction, { passive: true });
    viewport.addEventListener('touchstart', onManualScrollInteraction, { passive: true });
    viewport.addEventListener('scroll', onViewportScroll, { passive: true });
  }

  // 13. Main Update Loop
  function renderUI() {
    const viewport = getViewport();
    if (!viewport) {
      const handle = document.getElementById('agy-timeline-handle');
      if (handle) handle.classList.add('is-hidden');
      hideMenu();
      return;
    }

    setupScrollController(viewport);
    refreshThemeMode(false);

    // Sync session state without discarding transcript cache
    syncSessionState();

    currentNodes = scanTurns();
    updateActiveNode(currentNodes, viewport);
    const handle = ensureHandle();
    updateHandleState(handle, currentNodes.length);

    // Check and anchor viewport to latest turn header (Session Arrival & Stream Guard)
    checkAndApplyViewAnchoring(viewport);

    const menu = document.getElementById('agy-timeline-menu');
    if (menu && menu.classList.contains('show')) {
      if (isHovering() && currentNodes.length > 0) {
        renderMenuList(menu, currentNodes);
      } else {
        hideMenu();
      }
    }
  }

  // 14. Global MutationObservers (DOM Lifecycle & Reactive Theme Changes)
  /** @type {number | null} */
  let updateDebounceTimer = null;

  const domObserver = new MutationObserver(() => {
    const vp = getViewport();
    if (vp && vp !== trackedViewport) {
      setupScrollController(vp);
    }
    syncSessionState();
    if (vp && sessionArrivalPending && !userInteractedWithScroll && !isNavigatingTurn) {
      checkAndApplyArrivalAnchor(vp);
    }
    if (updateDebounceTimer) clearTimeout(updateDebounceTimer);
    updateDebounceTimer = window.setTimeout(() => {
      updateDebounceTimer = null;
      renderUI();
    }, 400);
  });

  if (document.body) {
    domObserver.observe(document.body, { childList: true, subtree: true });
  }

  const themeMutationObserver = new MutationObserver(() => {
    refreshThemeMode(false);
  });
  const themeAttrFilter = ['class', 'data-theme', 'data-color-mode', 'data-color-scheme', 'style'];
  if (document.documentElement) {
    themeMutationObserver.observe(document.documentElement, { attributes: true, attributeFilter: themeAttrFilter });
  }
  if (document.body) {
    themeMutationObserver.observe(document.body, { attributes: true, attributeFilter: themeAttrFilter });
  }

  const colorSchemeMql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  const onColorSchemeChange = () => refreshThemeMode(false);
  if (colorSchemeMql) {
    if (typeof colorSchemeMql.addEventListener === 'function') {
      colorSchemeMql.addEventListener('change', onColorSchemeChange);
    } else if (typeof colorSchemeMql.addListener === 'function') {
      colorSchemeMql.addListener(onColorSchemeChange);
    }
  }

  const onStorageSync = (e) => {
    if (e.key === BOOKMARKS_KEY) {
      bookmarksCache = null;
      const handle = document.getElementById('agy-timeline-handle');
      if (handle) syncRailBookmarks(handle, currentNodes);
    }
  };
  window.addEventListener('storage', onStorageSync);

  // 15. Global Safety Watchdog & Auto-Dismiss System
  // 15.1 Click Outside to instantly dismiss
  const onGlobalPointerDown = (e) => {
    const menu = document.getElementById('agy-timeline-menu');
    const handle = document.getElementById('agy-timeline-handle');
    if (menu && menu.classList.contains('show')) {
      const target = /** @type {Node | null} */ (e.target);
      if (target && !menu.contains(target) && !handle?.contains(target)) {
        hideMenu();
      }
    }
  };
  document.addEventListener('pointerdown', onGlobalPointerDown, { capture: true, passive: true });

  // 15.2 ESC key to instantly dismiss
  const onGlobalKeyDown = (e) => {
    if (e.key === 'Escape') {
      const menu = document.getElementById('agy-timeline-menu');
      if (menu && menu.classList.contains('show')) {
        hideMenu();
      }
    }
  };
  window.addEventListener('keydown', onGlobalKeyDown, { passive: true });

  // 15.3 Window blur & resize
  const onWindowBlur = () => {
    hideMenu();
  };
  const onWindowResize = () => {
    syncRailAnchorPosition(
      document.getElementById('agy-timeline-handle'),
      document.getElementById('agy-timeline-menu')
    );
  };
  window.addEventListener('resize', onWindowResize, { passive: true });
  window.addEventListener('blur', onWindowBlur);

  // 15.4 Pointer coordinate watchdog: guarantees auto-hide when pointer is physically outside
  const onGlobalPointerMove = (e) => {
    const menu = document.getElementById('agy-timeline-menu');
    if (!menu || !menu.classList.contains('show')) return;

    const handle = document.getElementById('agy-timeline-handle');
    const mRect = menu.getBoundingClientRect();
    const hRect = handle ? handle.getBoundingClientRect() : null;
    const { clientX: x, clientY: y } = e;

    const margin = 20;
    const inMenu = x >= mRect.left - margin && x <= mRect.right + margin &&
                   y >= mRect.top - margin && y <= mRect.bottom + margin;
    const inHandle = hRect ? (x >= hRect.left - margin && x <= hRect.right + margin &&
                              y >= hRect.top - margin && y <= hRect.bottom + margin) : false;

    if (!inMenu && !inHandle) {
      if (isHoveringHandle || isHoveringMenu) {
        isHoveringHandle = false;
        isHoveringMenu = false;
        scheduleHideMenu(140);
      }
    }
  };
  document.addEventListener('pointermove', onGlobalPointerMove, { passive: true });

  // 15.5 SPA Route Switching Interception
  const originalPushState = history.pushState;
  history.pushState = function(...args) {
    originalPushState.apply(this, args);
    scheduleTrackedTimeout(() => {
      if (syncSessionState()) {
        renderUI();
      }
    }, 60);
  };

  const originalReplaceState = history.replaceState;
  history.replaceState = function(...args) {
    originalReplaceState.apply(this, args);
    scheduleTrackedTimeout(() => {
      if (syncSessionState()) {
        renderUI();
      }
    }, 60);
  };

  // 15.6 Sidebar Row Click Instant Arrival Trigger
  const onSidebarRowClick = (e) => {
    const target = /** @type {HTMLElement | null} */ (e.target);
    const newConvBtn = target?.closest('[data-testid="new-conversation-button"], a[href="/"]');
    if (newConvBtn) {
      sessionArrivalPending = false;
      streamLockActive = false;
      targetArrivalConvId = '';
      if (arrivalAnchorRaf) {
        cancelAnimationFrame(arrivalAnchorRaf);
        arrivalAnchorRaf = null;
      }
      currentConvId = '';
      fullTranscriptTurns = [];
      currentNodes = [];
      lastKnownBottomPrompt = '';
      lastActiveTurnIdx = -1;
      const handle = document.getElementById('agy-timeline-handle');
      if (handle) updateHandleState(handle, 0);
      hideMenu();
      scheduleTrackedTimeout(() => {
        syncSessionState();
        renderUI();
      }, 80);
      return;
    }
    const row = target?.closest('[data-testid="conversation-row-sidebar"], a[href*="/c/"]');
    if (row) {
      const link = row.querySelector('a[href*="/c/"]') || (row.tagName === 'A' ? row : null);
      const rowHref = link?.getAttribute('href') || '';
      const match = rowHref.match(/\/c\/([a-f0-9\-]+)/i);
      const targetCascadeId = row.getAttribute('data-cascade-id') || (match ? match[1] : '');
      triggerSessionArrivalAnchor('sidebar_click', targetCascadeId);
    }
  };
  document.addEventListener('click', onSidebarRowClick, { capture: true, passive: true });

  const onPopState = () => {
    if (syncSessionState()) {
      renderUI();
    }
  };
  window.addEventListener('popstate', onPopState);
  window.addEventListener('hashchange', onPopState);

  renderUI();
  requestFullTurns();

  // 16. Complete Leak-Free Global Cleanup Handler
  window.__agyTimelineCleanup = () => {
    activeJumpSeq++;
    cancelScrollAnimation();
    clearAllTrackedTimers();
    if (arrivalAnchorRaf) {
      cancelAnimationFrame(arrivalAnchorRaf);
      arrivalAnchorRaf = null;
    }
    if (railGlideRaf) {
      cancelAnimationFrame(railGlideRaf);
      railGlideRaf = null;
    }
    if (scrollRafId) {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = null;
    }
    if (hoverIntentTimer) {
      clearTimeout(hoverIntentTimer);
      hoverIntentTimer = null;
    }
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (updateDebounceTimer) {
      clearTimeout(updateDebounceTimer);
      updateDebounceTimer = null;
    }
    if (viewportResizeObserver) {
      viewportResizeObserver.disconnect();
      viewportResizeObserver = null;
    }
    observedViewportEl = null;
    observedViewportParentEl = null;
    detachScrollController();

    domObserver.disconnect();
    themeMutationObserver.disconnect();
    if (colorSchemeMql) {
      if (typeof colorSchemeMql.removeEventListener === 'function') {
        colorSchemeMql.removeEventListener('change', onColorSchemeChange);
      } else if (typeof colorSchemeMql.removeListener === 'function') {
        colorSchemeMql.removeListener(onColorSchemeChange);
      }
    }

    window.removeEventListener('keydown', onManualScrollKeyDown);
    window.removeEventListener('storage', onStorageSync);
    document.removeEventListener('pointerdown', onGlobalPointerDown, { capture: true });
    window.removeEventListener('keydown', onGlobalKeyDown);
    window.removeEventListener('resize', onWindowResize);
    window.removeEventListener('blur', onWindowBlur);
    document.removeEventListener('pointermove', onGlobalPointerMove);
    document.removeEventListener('click', onSidebarRowClick, { capture: true });
    window.removeEventListener('popstate', onPopState);
    window.removeEventListener('hashchange', onPopState);
    history.pushState = originalPushState;
    history.replaceState = originalReplaceState;

    try { delete window.__agyReceiveFullTurns; } catch { window.__agyReceiveFullTurns = undefined; }
    colorProbeCtx = null;
    bookmarksCache = null;

    staleSelectors.forEach(sel => {
      document.querySelectorAll(sel).forEach(el => el.remove());
    });
  };
}

/**
 * Utility to escape HTML entities
 * @param {string} str
 */
function escapeHtml(str) {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
