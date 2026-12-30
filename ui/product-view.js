import { EDITION } from '../edition.js';
import { createProductApplication } from '../src/product-application.js';
import { frameScheduler, readViewState } from '../src/product-view-scheduling.js';
import { exportProductJson, createProductConfirmation } from '../src/product-host-ui.js';
import { PRODUCT_VERSION } from '../src/product-release.js';
import { mountFloatingProduct } from '../src/product-floating.js';
import { failureText } from '../src/product-feedback.js';
import { DIAGNOSTIC_ACTIONS } from '../src/diagnostics.js';
import { taskMonitorText } from '../src/product-task-monitor.js';
import { mountFloorStarButtons } from './product-floor-stars.js';
import { esc, formatUnits } from './rpg-ui-helpers.js';
import { mountRpgPeopleTab } from './rpg-people-tab.js';
import { mountRpgHomeTab } from './rpg-home-tab.js';
import { mountRpgMemoryTab } from './rpg-memory-tab.js';
import { mountRpgRecallTab, mountRpgLogTab } from './rpg-recall-log-tab.js';
import { mountRpgSettingsTab } from './rpg-settings-tab.js';

const ID = 'memo-product-shell';
const DISPLAY_NAME = 'Memo';
const VALID_PAGES = ['people', 'home', 'memory', 'recall', 'log', 'modules'];

export function productShellHTML() {
  return `
    <div class="codex-bg" aria-hidden="true"></div>
    <div class="codex-scrim" aria-hidden="true"></div>
    <header class="c-head">
      <div class="c-brand">
        <div class="star-crest"><span>M</span></div>
        <div style="min-width:0">
          <div class="c-title-row">
            <span class="c-title">${esc(DISPLAY_NAME)}</span>
            <span class="c-ver">${esc(PRODUCT_VERSION)}</span>
          </div>
          <div class="c-sub" data-rpg-scope>尚未打开聊天</div>
        </div>
      </div>
      <div class="energy-box" data-rpg-jump="recall" title="召回预算">
        <div class="energy-track"><div class="energy-fill" data-rpg-budget-fill></div></div>
        <span class="energy-text" data-rpg-budget-text>0 / 10k</span>
      </div>
    </header>
    <nav class="c-nav" aria-label="主导航">
      <button type="button" class="c-tab active" data-rpg-page="people">人物</button>
      <button type="button" class="c-tab" data-rpg-page="home">总结</button>
      <button type="button" class="c-tab" data-rpg-page="memory">记忆</button>
      <button type="button" class="c-tab" data-rpg-page="recall">召回</button>
      <button type="button" class="c-tab" data-rpg-page="log">日志</button>
      <button type="button" class="c-tab" data-rpg-page="modules">设置</button>
    </nav>
    <main class="c-body">
      <section class="page" data-rpg-view="people"></section>
      <section class="page" data-rpg-view="home" hidden><div class="mist-surface rpg-scroll" data-rpg-home-root></div></section>
      <section class="page" data-rpg-view="memory" hidden></section>
      <section class="page" data-rpg-view="recall" hidden><div class="mist-surface rpg-scroll" data-rpg-recall-root></div></section>
      <section class="page" data-rpg-view="log" hidden><div class="mist-surface rpg-scroll" data-rpg-log-root></div></section>
      <section class="page" data-rpg-view="modules" hidden><div class="mist-surface rpg-scroll" data-rpg-settings-root></div></section>
    </main>
    <footer class="c-foot" data-rpg-live-foot hidden>
      <div class="foot-status">
        <span class="foot-dot"></span>
        <span data-rpg-live-text>处理中…</span>
      </div>
      <button type="button" class="foot-cta" data-rpg-live-stop>停止</button>
    </footer>
    <div class="rpg-toast" data-rpg-toast role="status" aria-live="polite"></div>`;
}

export function initProductShell({ documentRef = globalThis.document, host = globalThis, application = null, controller = null, controllerOptions = {} } = {}) {
  if (!documentRef || documentRef.getElementById?.(ID)) return null;
  const confirmation = createProductConfirmation({ host, documentRef });
  const uiHost = confirmation.host;
  const panel = documentRef.createElement('section');
  panel.id = ID;
  panel.className = 'memo-root';
  panel.innerHTML = productShellHTML();

  const $ = sel => panel.querySelector(sel);
  const $$ = sel => [...panel.querySelectorAll(sel)];

  let app = application;
  let floating = null;
  let floorStars = null;
  let currentPage = 'people';
  let destroyed = false;
  let toastTimer = null;
  let toastSeq = 0;

  function toast(msg, isError = false) {
    const el = $('[data-rpg-toast]');
    if (!el || !msg) return;
    toastSeq++;
    const raw = String(msg).trim();
    const prefix = isError ? (/^[!！⚠]/.test(raw) ? '' : '! ') : (/^[✓✔]/.test(raw) ? '' : '✓ ');
    el.textContent = prefix + raw;
    el.classList.toggle('err', Boolean(isError));
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), isError ? 3800 : 2600);
  }

  async function download(data, name, { preferBrowser = EDITION === 'tt' ? 'picker' : 'browser' } = {}) {
    try {
      const result = await exportProductJson(data, name, { host, documentRef, preferBrowser });
      if (result?.saved === true) {
        toast(`已保存：${name}`);
      } else if (result?.status === 'dispatched') {
        toast('已发起导出，请确认文件保存完成');
      }
      return result;
    } catch (error) {
      toast(`导出失败：${failureText(error)}`, true);
      try { void Promise.resolve(app?.reportError?.(error, { stage: 'ui', action: 'exportFile' })).catch(() => {}); } catch {}
      throw error;
    }
  }

  async function run(fn, { name = '', action = name, button: control, busyText = '' } = {}) {
    const isBtn = Boolean(control && !control.classList?.contains('sw'));
    const origText = isBtn && busyText ? control.textContent : null;
    if (control) {
      control.setAttribute?.('aria-busy', 'true');
      control.disabled = true;
      if (origText !== null) control.textContent = busyText;
    }
    const beforeToast = toastSeq;
    const beforeMsg = readViewState(app)?.message;
    try {
      const res = await fn();
      painting.request();
      if (toastSeq === beforeToast) {
        const afterMsg = readViewState(app)?.message;
        if (res?.message) toast(res.message, res.level === 'error');
        else if (afterMsg && afterMsg !== beforeMsg) toast(afterMsg, false);
      }
      return res;
    } catch (error) {
      void app?.reportError?.(error, { stage: 'ui', ...(Object.hasOwn(DIAGNOSTIC_ACTIONS, action) ? { action } : {}) });
      const ignored = ['CANCELED', 'CHAT_CHANGED', 'SOURCE_INVALIDATED'].includes(error?.code);
      toast(failureText(error), !ignored);
      floating?.setNotice?.(failureText(error), ignored ? 'info' : 'error');
    } finally {
      if (control) {
        control.removeAttribute?.('aria-busy');
        control.disabled = false;
        if (origText !== null && control.isConnected) control.textContent = origText;
      }
      syncTasks();
    }
  }

  const visible = () => !destroyed && floating && !floating.window.hidden;
  const frames = frameScheduler(documentRef.defaultView ?? host, () => {
    if (destroyed) return;
    paint(readViewState(app));
  });
  const painting = {
    request() { if (!destroyed) frames.request(); },
    flush() { if (!destroyed) frames.flush(); },
    dispose() { frames.dispose(); },
  };

  function syncTasks() {
    if (destroyed || !app) return;
    const s = readViewState(app);
    floating?.setBusy?.(Boolean(s.busy || s.autoRunning));
    floating?.setTaskMonitor?.(s.taskMonitor);
    floorStars?.paint?.(s);
    if (visible()) painting.request();
  }

  app ??= createProductApplication({ host, controller, ...controllerOptions, onInvalidate: syncTasks });

  const peopleView = mountRpgPeopleTab({ root: $('[data-rpg-view="people"]'), app, run, toast, host: uiHost });
  const homeView = mountRpgHomeTab({ root: $('[data-rpg-home-root]'), app, run, toast, host: uiHost, rawHost: host });
  const memoryView = mountRpgMemoryTab({ root: $('[data-rpg-view="memory"]'), app, run, toast, host: uiHost });
  const recallView = mountRpgRecallTab({ root: $('[data-rpg-recall-root]'), app, run, toast, download, host: uiHost });
  const logView = mountRpgLogTab({ root: $('[data-rpg-log-root]'), app, run, toast, download, host: uiHost });
  const settingsView = mountRpgSettingsTab({ root: $('[data-rpg-settings-root]'), app, run, toast, download, host: uiHost });

  function paintHeaderAndFooter(s) {
    const scopeEl = $('[data-rpg-scope]');
    if (scopeEl) {
      let liveIdx = null;
      try {
        const ctx = host?.SillyTavern?.getContext?.() ?? host?.getContext?.();
        if (Array.isArray(ctx?.chat) && ctx.chat.length > 0) liveIdx = ctx.chat.length - 1;
      } catch {}
      let lastIdx = liveIdx;
      if (lastIdx === null && Number.isInteger(s.automatic?.lastIndex) && s.automatic.lastIndex >= 0) lastIdx = s.automatic.lastIndex;
      if (lastIdx === null) {
        const srcCnt = Number(s.core?.sourceCount ?? s.core?.messageCount ?? 0);
        if (Number.isInteger(srcCnt) && srcCnt > 0) lastIdx = srcCnt - 1;
      }
      const title = s.core?.chatName || s.core?.characterName || (s.chatReady ? '当前对话' : '尚未打开聊天');
      scopeEl.textContent = s.chatReady && lastIdx !== null ? `${title} 第 ${lastIdx} 楼` : title;
    }
    const budget = Number(s.settings?.retrievalBudgetUnits) || 10000;
    const used = Number(s.actual?.usedUnits ?? 0);
    const burst = Math.max(0, used - budget);
    const pct = Math.min(100, Math.round((used / Math.max(1000, budget)) * 100));
    const fill = $('[data-rpg-budget-fill]');
    const txt = $('[data-rpg-budget-text]');
    if (fill) fill.style.width = `${pct}%`;
    if (txt) txt.textContent = burst > 0 ? `${formatUnits(used)} / ${formatUnits(budget)} (+${burst})` : `${formatUnits(used)} / ${formatUnits(budget)}`;

    const running = Boolean(s.busy || s.autoRunning);
    const foot = $('[data-rpg-live-foot]');
    if (foot) {
      foot.hidden = !running;
      if (running) {
        const liveTxt = $('[data-rpg-live-text]');
        const monTxt = taskMonitorText(s.taskMonitor ?? {}).current;
        if (liveTxt) liveTxt.textContent = monTxt || s.message || '正在处理记忆…';
      }
    }
  }

  function paint(s) {
    floorStars?.paint?.(s);
    if (!visible()) return;
    paintHeaderAndFooter(s);
    if (currentPage === 'people') peopleView.paint(s);
    else if (currentPage === 'home') homeView.paint(s);
    else if (currentPage === 'memory') memoryView.paint(s);
    else if (currentPage === 'recall') recallView.paint(s);
    else if (currentPage === 'log') logView.paint(s);
    else if (currentPage === 'modules') settingsView.paint(s);
  }

  function normalizePage(page) {
    if (VALID_PAGES.includes(page)) return page;
    if (['dialogue', 'diary'].includes(page)) return 'people';
    if (['current', 'dictionary', 'retrieval', 'injection'].includes(page)) return 'recall';
    if (['recording', 'summary', 'batches', 'tasks', 'manual'].includes(page)) return 'home';
    if (['api', 'rerank-api', 'extraction', 'settings', 'world', 'compatibility', 'presets', 'automatic'].includes(page)) return 'modules';
    return 'people';
  }

  function setPage(page) {
    if (destroyed) return false;
    const raw = page;
    const next = normalizePage(page);
    currentPage = next;
    for (const tab of $$('[data-rpg-page]')) {
      const active = tab.dataset.rpgPage === next;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-current', active ? 'page' : 'false');
    }
    for (const view of $$('[data-rpg-view]')) {
      view.hidden = view.dataset.rpgView !== next;
    }
    if (raw === 'api') settingsView.openApi('summary');
    if (raw === 'rerank-api') settingsView.openApi('rerank');
    if (raw === 'manual') homeView.openDrawer('manual');
    if (raw === 'batches') homeView.openDrawer('batches');
    if (next === 'home') homeView.refreshFloors?.();
    if (next === 'log') logView.refresh();
    paint(readViewState(app));
    return next;
  }

  panel.addEventListener('click', event => {
    const navBtn = event.target.closest?.('[data-rpg-page]');
    if (navBtn) { setPage(navBtn.dataset.rpgPage); return; }
    const jump = event.target.closest?.('[data-rpg-jump]');
    if (jump) { setPage(jump.dataset.rpgJump); return; }
    if (event.target.closest?.('[data-rpg-live-stop]')) {
      toast('正在停止当前任务…');
      void run(async () => { await app.stop(); toast('已停止当前任务'); }, { name: 'stop', busyText: '停止中…', button: event.target.closest('[data-rpg-live-stop]') });
    }
  });

  const openMemoryRecord = id => {
    if (destroyed) return false;
    floating?.show?.();
    setPage('memory');
    memoryView.editRecord(id);
    return true;
  };

  floorStars = mountFloorStarButtons({ documentRef, host, app });
  floating = mountFloatingProduct({
    panel,
    documentRef,
    host,
    version: PRODUCT_VERSION,
    displayName: DISPLAY_NAME,
    presentation: 'theatre',
    onSettings: () => setPage('modules'),
    onSearch: () => { setPage('memory'); memoryView.focusSearch(); },
    onHome: () => setPage('home'),
    onBack: () => setPage('home'),
    onTaskDetails: () => { setPage('home'); homeView.openDrawer('batches'); },
    onOpen: () => {
      paint(readViewState(app));
      homeView.refreshFloors?.();
      void app.followCurrentChat?.({ returnState: false }).catch(e => toast(`读取记忆失败：${failureText(e)}`, true));
    },
    onClose: () => { frames.cancel(); syncTasks(); },
    onStop: () => run(() => app.stop(), { name: 'stop' }),
    onLogs: () => setPage('log'),
  });

  setPage('people');

  Promise.resolve(app.loadApiSettings?.())
    .then(() => {
      if (!destroyed) {
        if (visible()) painting.request();
        return app.startChatTracking?.();
      }
    })
    .catch(e => { if (!destroyed) toast(`读取配置失败：${failureText(e)}`, true); });

  return {
    panel,
    application: app,
    controller: controller ?? app.core,
    setPage,
    floating,
    openMemoryRecord,
    async destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(toastTimer);
      for (const v of [peopleView, homeView, memoryView, recallView, logView, settingsView, floorStars, confirmation]) {
        v?.dispose?.();
      }
      painting.dispose();
      floating?.destroy?.();
      await app?.dispose?.();
    },
  };
}
