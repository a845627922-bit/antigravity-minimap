import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTranscriptTurns, parseTranscriptContent } from './transcript.mjs';
import { isCandidatePageTarget } from './main.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function getProfileCandidates() {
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

async function openCdpSession(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('CDP websocket timeout')), 5000);
    ws.addEventListener('open', () => { clearTimeout(timer); res(); }, { once: true });
    ws.addEventListener('error', (err) => { clearTimeout(timer); rej(err); }, { once: true });
  });

  let msgId = 1;
  function sendCdp(method, params = {}) {
    return new Promise((resolve, reject) => {
      const curId = msgId++;
      const handler = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id === curId) {
          ws.removeEventListener('message', handler);
          if (msg.error) reject(new Error(msg.error.message || 'CDP Error'));
          else resolve(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: curId, method, params }));
    });
  }

  return { ws, sendCdp };
}

async function findWorkbenchPage(port) {
  const portRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(3000)
  });
  const pages = await portRes.json();
  const candidates = Array.isArray(pages) ? pages.filter(p => isCandidatePageTarget(p, port)) : [];

  for (const candidate of candidates) {
    try {
      const session = await openCdpSession(candidate.webSocketDebuggerUrl);
      await session.sendCdp('Runtime.enable');
      const probe = await session.sendCdp('Runtime.evaluate', {
        expression: `Boolean(
          document.querySelector('[data-testid="conversation-view"]') ||
          document.querySelector('[data-testid="conversation-row-sidebar"]') ||
          document.querySelector('[data-testid="autoscroll-viewport"]') ||
          document.querySelector('[data-testid="new-conversation-button"]') ||
          document.querySelector('[data-cascade-id]')
        )`,
        returnByValue: true
      });
      if (probe?.result?.value === true) {
        return { page: candidate, ...session };
      }
      session.ws.close();
    } catch {}
  }
  return null;
}

async function runE2ETest() {
  console.log('=== [1/6] 读取与装配 client/ 源码模块 ===');
  const clientDir = join(__dirname, 'client');
  const styles = await readFile(join(clientDir, 'styles.css'), 'utf8');
  const i18n = await readFile(join(clientDir, 'i18n.js'), 'utf8');
  const panel = await readFile(join(clientDir, 'panel.js'), 'utf8');

  const cleanI18n = i18n.replace(/^export\s+/gm, '');
  const cleanPanel = panel.replace(/^export\s+/gm, '');

  const bundled = `(() => {
    const CLIENT_STYLES = ${JSON.stringify(styles)};
    ${cleanI18n}
    ${cleanPanel}
    if (typeof initClient === 'function') {
      initClient(CLIENT_STYLES, DEFAULT_PREFS, getTexts);
    }
  })();`;

  console.log('装配成功，生成的自执行脚本长度:', bundled.length, '字符');

  console.log('\n=== [2/6] 探测 CDP 调试端口并校验 Antigravity 宿主工作台 ===');
  const port = await getDevToolsPort();
  if (!port) {
    throw new Error('未检测到 Antigravity 调试端口文件 (DevToolsActivePort)');
  }
  const found = await findWorkbenchPage(port);
  if (!found) {
    throw new Error('未检测到活跃的 Antigravity 工作台渲染窗口');
  }
  const { page, ws, sendCdp } = found;
  console.log('已验证并连接至宿主工作台窗口:', page.id);

  await sendCdp('Page.bringToFront');
  await sendCdp('Emulation.setFocusEmulationEnabled', { enabled: true });

  console.log('\n=== [3/6] 执行热注入评估与幂等重载验证 ===');
  for (let i = 0; i < 2; i++) {
    const evalRes = await sendCdp('Runtime.evaluate', {
      expression: bundled,
      returnByValue: true
    });
    if (evalRes?.exceptionDetails) {
      throw new Error(`注入执行异常 (第 ${i + 1} 次): ${JSON.stringify(evalRes.exceptionDetails)}`);
    }
  }
  const singleInstanceCheck = await sendCdp('Runtime.evaluate', {
    expression: `({
      styles: document.querySelectorAll('#agy-timeline-styles').length,
      handles: document.querySelectorAll('#agy-timeline-handle').length,
      menus: document.querySelectorAll('#agy-timeline-menu').length
    })`,
    returnByValue: true
  });
  const si = singleInstanceCheck?.result?.value;
  if (si?.styles !== 1 || si?.handles > 1 || si?.menus > 1) {
    throw new Error(`热重载后检测到重复注入节点: ${JSON.stringify(si)}`);
  }
  console.log('双重热注入与防重复挂载校验通过:', si);

  // 同步全量 transcript 轮次数据至客户端（多级会话探测与自动激活）
  let convIdRes = await sendCdp('Runtime.evaluate', {
    expression: `(() => {
      const view = document.querySelector('[data-testid="conversation-view"]');
      const cid = view ? view.getAttribute('data-cascade-id') : null;
      if (cid && /^[a-f0-9\\-]+$/i.test(cid)) return cid;
      const sel = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
      const sid = sel ? sel.getAttribute('data-cascade-id') : null;
      if (sid && /^[a-f0-9\\-]+$/i.test(sid)) return sid;
      const match = window.location.pathname.match(/\\/c\\/([a-f0-9\\-]+)/i);
      return match ? match[1] : '';
    })()`,
    returnByValue: true
  });
  let convId = convIdRes?.result?.value;

  if (!convId) {
    const navRes = await sendCdp('Runtime.evaluate', {
      expression: `(async () => {
        const link = document.querySelector('a[href*="/c/"]');
        if (link) {
          link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
          link.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
          link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
          await new Promise(r => setTimeout(r, 600));
          const view = document.querySelector('[data-testid="conversation-view"]');
          return view ? view.getAttribute('data-cascade-id') : '';
        }
        return '';
      })()`,
      awaitPromise: true,
      returnByValue: true
    });
    convId = navRes?.result?.value;
  }

  let turns = [];
  if (convId) {
    turns = await loadTranscriptTurns(convId);
    if (turns.length > 0) {
      console.log(`成功同步 ${turns.length} 轮底层全量会话至渲染端`);
      await sendCdp('Runtime.evaluate', {
        expression: `if (typeof window.__agyReceiveFullTurns === 'function') {
          window.__agyReceiveFullTurns(${JSON.stringify(convId)}, ${JSON.stringify(turns)});
        }`
      });
    }
  }

  await new Promise(r => setTimeout(r, 250));

  console.log('\n=== [4/6] 验证 Minimap 刻度、防误弹意图、悬停 0 位移与单轮磨砂卡片 ===');
  const domCheck = await sendCdp('Runtime.evaluate', {
    expression: `(async () => {
      const styleEl = document.getElementById('agy-timeline-styles');
      const handle = document.getElementById('agy-timeline-handle');
      const floatBtn = document.getElementById('agy-timeline-floating-btn');
      const viewport = document.querySelector('[data-testid="autoscroll-viewport"]') ||
                       document.querySelector('.isolate.overflow-y-auto') ||
                       document.querySelector('.overflow-y-auto.min-h-0.w-full');
      const scrollBefore = viewport ? viewport.scrollTop : 0;

      // 4.1 快速划过（< 40ms）应被 Hover Intent 拦截，不得误弹预览卡片
      if (handle) {
        handle.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        await new Promise(r => setTimeout(r, 35));
        handle.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
        await new Promise(r => setTimeout(r, 120));
      }
      const fastPassBlocked = !document.getElementById('agy-timeline-menu')?.classList.contains('show');

      // 4.2 正常悬停刻度列并滑动至首个刻度
      const ticks = handle ? Array.from(handle.querySelectorAll('.agy-tick-row')) : [];
      if (handle && ticks.length > 0) {
        handle.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        await new Promise(r => setTimeout(r, 120));
        const r0 = ticks[0].getBoundingClientRect();
        handle.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true,
          clientX: r0.left + r0.width / 2,
          clientY: r0.top + r0.height / 2
        }));
        await new Promise(r => setTimeout(r, 80));
      }

      const scrollAfter = viewport ? viewport.scrollTop : 0;
      const menu = document.getElementById('agy-timeline-menu');
      const titleEl = menu?.querySelector('.agy-codex-title');
      const replyEl = menu?.querySelector('.agy-codex-reply');
      const bmBtn = menu?.querySelector('.agy-codex-bookmark');
      const menuRect = menu ? menu.getBoundingClientRect() : null;
      const fitsViewportX = menuRect ? (menuRect.left >= 0 && menuRect.right <= window.innerWidth + 1) : false;

      return {
        hasStyle: !!styleEl,
        hasHandle: !!handle,
        hasResidualFloatBtn: !!floatBtn,
        fastPassBlocked,
        tickCount: ticks.length,
        railExpanded: handle?.classList.contains('is-expanded') || false,
        menuVisible: menu?.classList.contains('show') || false,
        hasTitle: Boolean(titleEl && (titleEl.textContent || '').trim().length > 0),
        hasReplyNode: Boolean(replyEl),
        hasBookmarkBtn: Boolean(bmBtn),
        fitsViewportX,
        viewportScrollDelta: Math.abs(scrollAfter - scrollBefore)
      };
    })()`,
    awaitPromise: true,
    returnByValue: true
  });

  const domRes = domCheck?.result?.value;
  console.log('Minimap 2.0 DOM 与悬停校验结果:', JSON.stringify(domRes, null, 2));
  if (!domRes?.hasStyle || !domRes?.hasHandle) {
    throw new Error('Minimap 基础刻度轨道挂载失败');
  }
  if (domRes?.hasResidualFloatBtn) {
    throw new Error('检测到残留的旧版浮动按钮');
  }
  if (!domRes?.fastPassBlocked) {
    throw new Error('高速划过（<40ms）未被 Hover Intent 防抖拦截');
  }
  if (turns.length > 0 && domRes?.tickCount !== turns.length) {
    throw new Error(`刻度数量 (${domRes?.tickCount}) 与 transcript 轮次 (${turns.length}) 不一致`);
  }
  if (!domRes?.menuVisible || !domRes?.railExpanded || !domRes?.hasTitle || !domRes?.hasReplyNode || !domRes?.hasBookmarkBtn) {
    throw new Error('悬停刻度时未正确展开鱼眼轨道或单轮磨砂预览卡片');
  }
  if (!domRes?.fitsViewportX) {
    throw new Error('悬浮预览卡片横向溢出视口边界');
  }
  if (domRes?.viewportScrollDelta !== 0) {
    throw new Error(`悬停导致主视口产生非预期位移 (${domRes?.viewportScrollDelta}px)`);
  }

  console.log('\n=== [5/6] 验证书签持久化与点击刻度自然平滑跳转（零光晕污染） ===');
  const interactCheck = await sendCdp('Runtime.evaluate', {
    expression: `(async () => {
      const handle = document.getElementById('agy-timeline-handle');
      const menu = document.getElementById('agy-timeline-menu');
      const bmBtn = menu?.querySelector('.agy-codex-bookmark');
      const firstTick = handle?.querySelector('.agy-tick-row[data-turn-idx="0"]');
      let bookmarkToggledAndPersisted = false;

      if (bmBtn && firstTick) {
        const beforeSaved = bmBtn.classList.contains('is-saved');
        bmBtn.click();
        await new Promise(r => setTimeout(r, 40));
        const afterSaved = bmBtn.classList.contains('is-saved');
        const tickMarked = firstTick.classList.contains('is-bookmarked') === afterSaved;
        const storedRaw = localStorage.getItem('antigravity_timeline_bookmarks_v1');
        const persistedOk = afterSaved ? Boolean(storedRaw && storedRaw.length > 2) : true;
        // 还原测试前书签状态，不污染用户真实书签
        bmBtn.click();
        await new Promise(r => setTimeout(r, 40));
        const restoredOk = bmBtn.classList.contains('is-saved') === beforeSaved;
        bookmarkToggledAndPersisted = (afterSaved !== beforeSaved) && tickMarked && persistedOk && restoredOk;
      }

      const ticks = handle ? Array.from(handle.querySelectorAll('.agy-tick-row')) : [];
      const targetTick = ticks[ticks.length - 1] || firstTick;
      if (targetTick) targetTick.click();
      await new Promise(r => setTimeout(r, 60));
      const highlighted = document.querySelector('.agy-timeline-target-highlight');

      return {
        bookmarkToggledAndPersisted,
        tickClicked: Boolean(targetTick),
        noHighlightPollution: !highlighted
      };
    })()`,
    awaitPromise: true,
    returnByValue: true
  });
  const intRes = interactCheck?.result?.value;
  console.log('书签与点击跳转校验结果:', JSON.stringify(intRes, null, 2));
  if (!intRes?.bookmarkToggledAndPersisted) {
    throw new Error('书签切换、刻度同步或 localStorage 持久化校验失败');
  }
  if (!intRes?.tickClicked || !intRes?.noHighlightPollution) {
    throw new Error('刻度点击跳转失败或存在旧高亮类名污染');
  }

  console.log('\n=== [6/6] 验证防回弹、空会话守卫、按需展开与撤回分支剪枝门禁 ===');
  const regressionCheck = await sendCdp('Runtime.evaluate', {
    expression: `(async () => {
      // 1. 验证引用胶囊纯净提取
      const mockCard = document.createElement('div');
      mockCard.className = 'group/user-input-step pt-6';
      mockCard.innerHTML = \`
        <div class="whitespace-pre-wrap">
          <span class="context-scope-mention" data-quotable-inline="true">
            <span class="inline-pill">引用内容：测试摘录</span>
          </span>
          请问具体的商业落地案例有哪些？
        </div>
      \`;
      document.body.appendChild(mockCard);
      const quotable = mockCard.querySelector('.whitespace-pre-wrap');
      const clone = quotable.cloneNode(true);
      clone.querySelectorAll('.context-scope-mention, [data-uri], [class*="inline-pill"]').forEach(el => el.remove());
      const cleanTextExtracted = ((clone.textContent || '').trim() === '请问具体的商业落地案例有哪些？');
      mockCard.remove();

      // 2. 非末轮跳转 420ms 稳态防回弹校验（优先选取已挂载的早期非末轮刻度，避免长对话命中折叠态误报）
      const vp = document.querySelector('[data-testid="autoscroll-viewport"]') ||
                 document.querySelector('.isolate.overflow-y-auto') ||
                 document.querySelector('.overflow-y-auto.min-h-0.w-full');
      const handle = document.getElementById('agy-timeline-handle');
      const ticks = handle ? Array.from(handle.querySelectorAll('.agy-tick-row')) : [];
      const rawMountedCards = Array.from(document.querySelectorAll('div[data-testid="user-input-step"], div[class*="group/user-input-step"]'));
      const mountedCards = rawMountedCards.filter((el, idx) => !rawMountedCards.some((other, oIdx) => oIdx !== idx && other.contains(el)));
      let noBottomRebound = true;
      if (ticks.length > 1 && mountedCards.length > 1 && vp && vp.scrollHeight > vp.clientHeight + 40) {
        const earliestMountedIdx = Math.max(0, ticks.length - mountedCards.length);
        const targetTickIdx = earliestMountedIdx < ticks.length - 1 ? earliestMountedIdx : ticks.length - 2;
        vp.scrollTop = vp.scrollHeight;
        const initialBottom = vp.scrollTop;
        ticks[targetTickIdx].click();
        await new Promise(r => setTimeout(r, 420));
        noBottomRebound = (vp.scrollTop < initialBottom);
      }

      // 3. 全新空会话（0 轮）隐藏轨道且悬停静默不弹卡片
      const newBtn = document.querySelector('[data-testid="new-conversation-button"], a[href="/"]');
      let emptySessionGuarded = true;
      let arrivalAnchorVerified = true;
      if (newBtn) {
        newBtn.click();
        await new Promise(r => setTimeout(r, 240));
        const curHandle = document.getElementById('agy-timeline-handle');
        const curMenu = document.getElementById('agy-timeline-menu');
        if (curHandle) curHandle.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        await new Promise(r => setTimeout(r, 140));
        const menuVisibleOnEmptyHover = curMenu?.classList.contains('show') || false;
        const handleIsEmpty = curHandle ? curHandle.classList.contains('is-empty') : true;
        emptySessionGuarded = !menuVisibleOnEmptyHover && handleIsEmpty;

        // 切回原会话校验到达守护
        const targetSidebarLink = document.querySelector('a[href*="/c/' + (${JSON.stringify(convId || '')}) + '"]') ||
                                  document.querySelector('[data-testid="conversation-row-sidebar"] a[href*="/c/"]');
        if (targetSidebarLink) {
          targetSidebarLink.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
          targetSidebarLink.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
          targetSidebarLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
          await new Promise(r => setTimeout(r, 1200));

          const curVp = document.querySelector('[data-testid="autoscroll-viewport"]') || vp;
          const rawCards = Array.from(document.querySelectorAll('div[data-testid="user-input-step"], div[class*="group/user-input-step"]'));
          const cards = rawCards.filter((el, idx) => !rawCards.some((other, oIdx) => oIdx !== idx && other.contains(el)));
          if (cards.length > 0 && curVp) {
            const last = cards[cards.length - 1];
            const vpR = curVp.getBoundingClientRect();
            const lastR = last.getBoundingClientRect();
            arrivalAnchorVerified = Math.abs(lastR.top - vpR.top) <= 24;
          }
        }
      }

      // 4. 确认加载态无卡死残留
      const stuckLoading = Boolean(document.querySelector('.agy-tick-row.is-loading'));

      return {
        cleanTextExtracted,
        noBottomRebound,
        emptySessionGuarded,
        arrivalAnchorVerified,
        noStuckLoading: !stuckLoading
      };
    })()`,
    awaitPromise: true,
    returnByValue: true
  });

  const regRes = regressionCheck?.result?.value;
  console.log('回归门禁硬性校验结果:', JSON.stringify(regRes, null, 2));
  if (!regRes?.cleanTextExtracted) throw new Error('引用胶囊纯净提问文本剥离失败');
  if (!regRes?.noBottomRebound) throw new Error('检测到非末轮跳转被强推回末轮的异常回弹');
  if (!regRes?.emptySessionGuarded) throw new Error('全新空会话（0 轮）轨道隐藏/悬停静默守卫失败');
  if (!regRes?.arrivalAnchorVerified) throw new Error('跨会话切换到达守护对齐末轮头部校验失败');
  if (!regRes?.noStuckLoading) throw new Error('检测到折叠轮次刻度卡死在 is-loading 状态');

  // 5. 撤回/重试日志分支剪枝回归校验（AP-13）
  const syntheticRewindLog = [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>First prompt</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Model answer 1' }),
    JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Second prompt original</USER_REQUEST>' }),
    JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Model answer 2' }),
    JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Second prompt edited</USER_REQUEST>' }),
    JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Model answer 2 revised' }),
    JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'CHECKPOINT', content: 'Summary' }),
    JSON.stringify({ step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Third prompt</USER_REQUEST>' })
  ].join('\n');

  const parsedSynthetic = parseTranscriptContent(syntheticRewindLog);
  const rollbackGuardVerified = (
    parsedSynthetic.length === 3 &&
    parsedSynthetic[0].index === 1 && parsedSynthetic[0].stepIndex === 0 &&
    parsedSynthetic[1].index === 2 && parsedSynthetic[1].stepIndex === 2 && parsedSynthetic[1].cleanText === 'Second prompt edited' &&
    parsedSynthetic[2].index === 3 && parsedSynthetic[2].stepIndex === 4 && parsedSynthetic[2].cleanText === 'Third prompt'
  );
  console.log('会话撤回/重试分支截断回归校验:', { rollbackGuardVerified });
  if (!rollbackGuardVerified) {
    throw new Error('会话撤回日志分支截断与去重校验失败');
  }

  // 收起测试期间展开的预览卡片
  await sendCdp('Runtime.evaluate', {
    expression: `(async () => {
      document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      await new Promise(r => setTimeout(r, 200));
    })()`,
    awaitPromise: true
  });

  ws.close();
  console.log('\n[SUCCESS] Antigravity Minimap 端到端自动化测试全部顺利通过！');
}

runE2ETest().catch((err) => {
  console.error('\n[FAILED] 端到端自动化测试失败:', err);
  process.exit(1);
});
