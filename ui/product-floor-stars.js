/**
 * TauriTavern 2.5 inline floor `★` marker controller.
 *
 * Designed specifically for TT 2.5 mobile & desktop (`#chat` + `@tanstack/virtual`):
 *  - Direct 1-tap `☆` / `★` button mounted to the LEFT of `...` (`.extraMesButtonsHint`)
 *    inside `.mes_buttons` — never hidden inside the three-dots dropdown.
 *  - Tail-window rendering only: mounts on the latest `starRenderTailCount` (default 12)
 *    visible non-hidden `.mes[mesid]` nodes (plus any older already-starred floor if
 *    scrolled into view), matching TT mobile users who hide >20 floors.
 *  - Zero row-height change (`0px` delta) so `@tanstack/virtual` never jumps scroll.
 *  - Lazy `#chat` container re-binding across SPA route switches, self-mutation filtering,
 *    `requestAnimationFrame` coalescing, `stopPropagation()`, and `0ms` optimistic toggle.
 */

import { mvuContext } from '../src/product-custom-modules.js';
import { extractStarFloorSnapshot, resolveStarredFloors } from '../src/product-starred-floors.js';

function isSelfStarNode(node) {
  if (!node || node.nodeType !== 1) return false;
  const cl = node.classList;
  return Boolean(
    cl?.contains?.('memo-floor-star')
    || cl?.contains?.('memo-floor-star-footer')
    || cl?.contains?.('memo-floor-star-bottom')
    || node.closest?.('.memo-floor-star-footer')
  );
}

function isPureSelfMutationList(mutations) {
  if (!Array.isArray(mutations) || !mutations.length) return true;
  for (const m of mutations) {
    if (m.type === 'attributes') {
      if (!isSelfStarNode(m.target)) return false;
      continue;
    }
    if (m.type === 'childList') {
      if (isSelfStarNode(m.target)) continue;
      const added = [...(m.addedNodes ?? [])];
      const removed = [...(m.removedNodes ?? [])];
      if (!added.length && !removed.length) continue;
      if (!added.every(isSelfStarNode) || !removed.every(isSelfStarNode)) return false;
      continue;
    }
    return false;
  }
  return true;
}

export function mountFloorStarButtons({ documentRef = globalThis.document, host = globalThis, app } = {}) {
  let chatEl = null;
  let observer = null;
  let rafId = null;
  let timerId = null;
  let disposed = false;
  let lastPaintStamp = '';
  const optimisticMap = new Map(); // floorIndex -> boolean (short-lived 0ms optimistic state)

  const scheduleFrame = fn => {
    const win = documentRef?.defaultView ?? host;
    if (typeof win?.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        fn();
      });
    } else {
      timerId = setTimeout(() => {
        timerId = null;
        fn();
      }, 16);
    }
  };

  function cancelScheduled() {
    const win = documentRef?.defaultView ?? host;
    if (rafId !== null && typeof win?.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId);
    }
    rafId = null;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }

  function scheduleSync() {
    if (disposed || rafId !== null || timerId !== null) return;
    scheduleFrame(syncNow);
  }

  function disconnectObserver() {
    if (observer) {
      try { observer.disconnect(); } catch { /* ignore */ }
      observer = null;
    }
  }

  function clearMountedButtons(container) {
    if (!container?.querySelectorAll) return;
    for (const btn of [...container.querySelectorAll('.memo-floor-star, .memo-floor-star-footer')]) {
      btn.remove();
    }
  }

  function ensureChatContainer() {
    if (disposed || !documentRef?.getElementById) return null;
    const nextChat = documentRef.getElementById('chat');
    if (nextChat === chatEl) return chatEl;
    disconnectObserver();
    chatEl = nextChat;
    if (chatEl && typeof (host.MutationObserver ?? globalThis.MutationObserver) === 'function') {
      const Obs = host.MutationObserver ?? globalThis.MutationObserver;
      observer = new Obs(mutations => {
        if (disposed || isPureSelfMutationList(mutations)) return;
        scheduleSync();
      });
      observer.observe(chatEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['mesid', 'is_system'],
      });
    }
    return chatEl;
  }

  function applyButtonVisual(btn, floorIndex, isStarred) {
    const floorStr = String(floorIndex);
    const starStr = isStarred ? 'true' : 'false';
    const isBottom = Boolean(btn.classList?.contains?.('memo-floor-star-bottom'));
    const text = isBottom
      ? (isStarred ? '★ 已标记重点' : '☆ 标记重点')
      : (isStarred ? '★' : '☆');
    const label = isStarred
      ? `已标记第 ${floorIndex} 楼为重点（点击取消）`
      : `标记第 ${floorIndex} 楼为重点`;
    if (btn.dataset.floorIndex !== floorStr) btn.dataset.floorIndex = floorStr;
    if (btn.dataset.starred !== starStr) btn.dataset.starred = starStr;
    if (btn.getAttribute('aria-pressed') !== starStr) btn.setAttribute('aria-pressed', starStr);
    if (btn.getAttribute('aria-label') !== label) btn.setAttribute('aria-label', label);
    if (btn.title !== label) btn.title = label;
    if (btn.textContent !== text) btn.textContent = text;
  }

  function wireStarButton(btn) {
    btn.addEventListener('pointerdown', event => {
      event.stopPropagation();
    });
    btn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (disposed || !app?.toggleStarFloor) return;
      const mesNode = btn.closest?.('.mes[mesid]');
      const floorIndex = Number(mesNode?.getAttribute?.('mesid') ?? btn.dataset.floorIndex);
      if (!Number.isInteger(floorIndex) || floorIndex < 0) return;

      const currentlyStarred = btn.dataset.starred === 'true';
      const nextStarred = !currentlyStarred;

      // 0ms optimistic visual update across BOTH top and bottom buttons on this floor
      optimisticMap.set(floorIndex, nextStarred);
      if (mesNode?.querySelectorAll) {
        for (const peer of mesNode.querySelectorAll('.memo-floor-star, .memo-floor-star-bottom')) {
          applyButtonVisual(peer, floorIndex, nextStarred);
        }
      } else {
        applyButtonVisual(btn, floorIndex, nextStarred);
      }

      const s = app.readViewState?.() ?? app.state ?? {};
      const settings = s.settings ?? {};
      const snapshot = nextStarred
        ? extractStarFloorSnapshot({
          host,
          floorIndex,
          domMesNode: mesNode,
          stripRpg: settings.autoStripRpgBlocks !== false,
          extraExcludedTags: String(settings.excludedTags ?? '').split(/[,，\s]+/).filter(Boolean),
        })
        : { floorIndex };

      Promise.resolve(app.toggleStarFloor({
        ...snapshot,
        floorIndex,
        starred: nextStarred,
      })).catch(() => {
        /* Keep UI quiet and revert optimistic state cleanly in finally. */
      }).finally(() => {
        optimisticMap.delete(floorIndex);
        scheduleSync();
      });
    });
    return btn;
  }

  function createStarButton() {
    const btn = documentRef.createElement('button');
    btn.type = 'button';
    btn.className = 'memo-floor-star mes_button';
    return wireStarButton(btn);
  }

  function createBottomStarFooter() {
    const footer = documentRef.createElement('div');
    footer.className = 'memo-floor-star-footer';
    const btn = documentRef.createElement('button');
    btn.type = 'button';
    btn.className = 'memo-floor-star-bottom';
    wireStarButton(btn);
    footer.appendChild(btn);
    return footer;
  }

  function anchorStarButton(mesEl, btn) {
    const mesButtons = mesEl.querySelector?.('.mes_buttons');
    if (mesButtons) {
      // Primary target: immediately to the LEFT of `...` (.extraMesButtonsHint)
      const hint = [...(mesButtons.children ?? [])].find(n => n.classList?.contains?.('extraMesButtonsHint'))
        ?? mesButtons.querySelector?.('.extraMesButtonsHint');
      if (hint && hint.parentElement === mesButtons) {
        if (btn.parentElement !== mesButtons || btn.nextElementSibling !== hint) {
          mesButtons.insertBefore(btn, hint);
        }
        return;
      }
      // Secondary fallback: leftmost slot inside .mes_buttons (left of .mes_edit pencil)
      if (mesButtons.firstElementChild !== btn) {
        mesButtons.insertBefore(btn, mesButtons.firstElementChild);
      }
      return;
    }
    // Tertiary fallback: trailing end of .ch_name header if a theme replaced .mes_buttons
    const header = mesEl.querySelector?.('.ch_name') ?? mesEl;
    if (btn.parentElement !== header) {
      header.appendChild(btn);
    }
  }

  function anchorBottomStarFooter(mesEl, footer) {
    const target = mesEl.querySelector?.('.mes_block') ?? mesEl;
    const lastChild = target.lastElementChild ?? target.children?.[target.children.length - 1] ?? null;
    if (footer.parentElement !== target || lastChild !== footer) {
      target.appendChild(footer);
    }
  }

  function resolveLatestFloorIndex(liveChat, visibleNonSystem) {
    let liveLatest = -1;
    if (Array.isArray(liveChat) && liveChat.length > 0) {
      for (let i = liveChat.length - 1; i >= 0; i--) {
        const msg = liveChat[i];
        if (!msg) continue;
        const isSys = msg.is_system === true || msg.is_system === 'true' || msg.role === 'system';
        if (!isSys) {
          liveLatest = i;
          break;
        }
      }
    }
    let domLatest = -1;
    for (const el of visibleNonSystem) {
      const idx = Number(el.getAttribute?.('mesid'));
      if (Number.isInteger(idx) && idx > domLatest) domLatest = idx;
    }
    // Use Math.max so:
    // - when streaming renders a brand-new DOM floor ahead of liveChat, it still mounts immediately;
    // - when virtual scrolling unmounts the newest floor while scrolled up, older floors never falsely sprout the bar.
    return Math.max(liveLatest, domLatest);
  }

  function syncNow() {
    if (disposed) return;
    const container = ensureChatContainer();
    if (!container) return;

    const s = app?.readViewState?.() ?? app?.state ?? {};
    const settings = s.settings ?? {};
    if (settings.starButtonEnabled === false) {
      clearMountedButtons(container);
      return;
    }

    const tailCount = Math.max(5, Math.min(40, Number(settings.starRenderTailCount) || 12));
    const liveChat = mvuContext(host)?.chat;
    const { floorSet } = resolveStarredFloors(s.starredFloors ?? [], liveChat);
    for (const [f, val] of optimisticMap.entries()) {
      if (val) floorSet.add(f);
      else floorSet.delete(f);
    }

    const allMes = [...(container.querySelectorAll?.('.mes[mesid]') ?? [])];
    if (!allMes.length) return;

    // Exclude backend-hidden system floors (`is_system="true"`) from the ~12-floor tail window
    const visibleNonSystem = allMes.filter(el =>
      el.getAttribute?.('is_system') !== 'true' && el.dataset?.isSystem !== 'true'
    );
    const tailNodes = new Set(visibleNonSystem.slice(-tailCount));
    const latestFloorIndex = resolveLatestFloorIndex(liveChat, visibleNonSystem);

    for (const mesEl of allMes) {
      const floorIndex = Number(mesEl.getAttribute?.('mesid'));
      const validFloor = Number.isInteger(floorIndex) && floorIndex >= 0;
      const isHiddenSystem = mesEl.getAttribute?.('is_system') === 'true' || mesEl.dataset?.isSystem === 'true';
      const isStarred = validFloor && floorSet.has(floorIndex);
      const shouldMountTop = validFloor && !isHiddenSystem && (tailNodes.has(mesEl) || isStarred);
      const existingTop = mesEl.querySelector?.('.memo-floor-star');

      if (!shouldMountTop) {
        if (existingTop) existingTop.remove();
      } else {
        const btn = existingTop ?? createStarButton();
        applyButtonVisual(btn, floorIndex, isStarred);
        anchorStarButton(mesEl, btn);
      }

      // Mount bottom quick-star bar STRICTLY on the newest non-system floor (never on older floors)
      const shouldMountBottom = validFloor && !isHiddenSystem && floorIndex === latestFloorIndex;
      const existingFooter = mesEl.querySelector?.('.memo-floor-star-footer');
      if (!shouldMountBottom) {
        if (existingFooter) existingFooter.remove();
      } else {
        const footer = existingFooter ?? createBottomStarFooter();
        const bottomBtn = footer.querySelector?.('.memo-floor-star-bottom') ?? footer.firstElementChild;
        if (bottomBtn) applyButtonVisual(bottomBtn, floorIndex, isStarred);
        anchorBottomStarFooter(mesEl, footer);
      }
    }
  }

  function paint(s) {
    if (disposed) return;
    const prevChat = chatEl;
    const nextChat = ensureChatContainer();
    const containerChanged = nextChat !== prevChat;
    const chatLen = Array.isArray(mvuContext(host)?.chat) ? mvuContext(host).chat.length : 0;
    const stamp = `${s?.starRevision ?? 0}|${s?.settings?.starButtonEnabled}|${s?.settings?.starRenderTailCount}|${chatLen}|${JSON.stringify(s?.core?.scope ?? null)}`;
    if (containerChanged || stamp !== lastPaintStamp) {
      lastPaintStamp = stamp;
      scheduleSync();
    }
  }

  // Initial lazy bind attempt
  scheduleSync();

  return {
    paint,
    sync: syncNow,
    dispose() {
      disposed = true;
      cancelScheduled();
      disconnectObserver();
      if (chatEl) clearMountedButtons(chatEl);
      chatEl = null;
      optimisticMap.clear();
    },
  };
}
