import { readViewState } from '../src/product-view-scheduling.js';
import { summarySelection, pendingSummaryRows, numberedSummaryBatches } from '../src/product-batches.js';
import { taskMonitorText } from '../src/product-task-monitor.js';
import { esc, dialTileHTML, pagerHTML, clipText } from './rpg-ui-helpers.js';

const BATCH_PAGE_SIZE = 15;
const PHASE_LABELS = {
  preparing: '正在准备',
  queued: '正在等待接口',
  waiting: '等待模型答复',
  composing: '正在生成总结',
  validating: '正在检查与整理',
  saving: '正在保存',
  running: '正在整理',
};
const ATTENTION_REASONS = new Set([
  'plugin_paused', 'summary_hold', 'manual_plan', 'retry_wait',
  'retry_exhausted', 'history_unavailable', 'api_unconfigured', 'focus_required',
]);

function liveChatLastIndex(s, rawHost) {
  try {
    const ctx = rawHost?.SillyTavern?.getContext?.() ?? rawHost?.getContext?.();
    if (Array.isArray(ctx?.chat) && ctx.chat.length > 0) return ctx.chat.length - 1;
  } catch {}
  if (Number.isInteger(s.automatic?.lastIndex) && s.automatic.lastIndex >= 0) return s.automatic.lastIndex;
  if (Number.isInteger(s.autoLastIndex) && s.autoLastIndex >= 0) return s.autoLastIndex;
  const count = Number(s.core?.sourceCount ?? s.core?.messageCount ?? 0);
  if (Number.isInteger(count) && count > 0) return count - 1;
  return null;
}

export function mountRpgHomeTab({ root, app, run, toast, host, rawHost }) {
  const ui = {
    drawer: null, // 'manual' | 'auto' | 'batches' | null
    manualMode: 'recent',
    manualCount: 10,
    manualBatch: 10,
    manualFrom: 1,
    manualTo: 10,
    manualFocus: '',
    autoEvery: 10,
    autoKeep: 5,
    autoStart: 0,
    autoDirty: false,
    autoSavedNote: '',
    lastNotice: '',
    multiSelect: false,
    selectedIds: new Set(),
    openBatchId: null,
    batchRecordsCache: new Map(),
    batchPage: 1,
  };

  let lastSig = '';
  let lastScope = '';
  let lastInspectAt = 0;

  function refreshFloors(forceInspect = false) {
    if (typeof app.inspectAutomaticProgress !== 'function') return;
    const s = readViewState(app);
    if (!s.chatReady || s.busy || s.autoRunning) return;
    const now = Date.now();
    if (!forceInspect && now - lastInspectAt < 1800) return;
    lastInspectAt = now;
    void Promise.resolve(app.inspectAutomaticProgress()).then(() => {
      paint(readViewState(app), true);
    }).catch(() => {});
  }

  function syncDefaultsFromState(s) {
    const scopeKey = JSON.stringify(s.core?.scope ?? null);
    const st = s.settings ?? {};
    const lastIndex = liveChatLastIndex(s, rawHost ?? host);
    if (scopeKey !== lastScope) {
      lastScope = scopeKey;
      ui.autoDirty = false;
      ui.autoSavedNote = '';
      ui.lastNotice = '';
      ui.openBatchId = null;
      ui.selectedIds.clear();
      ui.batchRecordsCache.clear();
      ui.batchPage = 1;
      ui.manualCount = Number(st.messageCount) || Number(st.summaryBatchSize) || 10;
      ui.manualBatch = Number(st.summaryBatchSize) || 10;
      const maxFloor = lastIndex !== null ? lastIndex : Math.max(0, Number(s.savedThrough) || 10);
      ui.manualTo = maxFloor;
      ui.manualFrom = Math.max(0, Math.min(ui.manualTo, Number.isFinite(Number(s.savedThrough)) && Number(s.savedThrough) >= 0 ? Number(s.savedThrough) + 1 : 0));
    }
    if (!ui.autoDirty) {
      ui.autoEvery = Number(st.autoSummaryEvery) || 10;
      ui.autoKeep = Number(st.autoKeepRecent ?? 5);
      const startFloor = Number(s.automatic?.startFloor ?? st.autoStartFloor ?? 1);
      ui.autoStart = Number.isFinite(startFloor) && startFloor >= 0 ? startFloor : 1;
    }
  }

  function visibleBatches(s) {
    return numberedSummaryBatches(s.batches ?? [])
      .filter(b => b && b.status !== 'deleted')
      .sort((a, b) => (Number(b.endIndex) || Number(b.displayNumber) || 0) - (Number(a.endIndex) || Number(a.displayNumber) || 0));
  }

  function batchStatusMeta(b) {
    const isSaved = b.status === 'saved';
    const hasPartial = !isSaved && Boolean(b.status === 'partial' || b.partialSummary?.savedFloors?.length);
    if (hasPartial) return { cls: 'partial', badgeCls: 'partial', label: '待恢复' };
    if (!isSaved && ['failed', 'error', 'interrupted', 'canceled'].includes(b.status)) {
      return { cls: 'failed', badgeCls: 'err', label: b.status === 'canceled' ? '已停止' : '未完成' };
    }
    if (!isSaved && ['running', 'queued', 'pending'].includes(b.status)) {
      return { cls: 'partial', badgeCls: 'partial', label: b.status === 'running' ? '处理中' : '排队中' };
    }
    const cnt = b.recordCount ?? b.savedCount ?? b.recordIds?.length ?? '';
    return { cls: '', badgeCls: 'ok', label: cnt ? `${cnt} 条` : '已保存' };
  }

  function renderDrawer(s, batches) {
    if (ui.drawer === 'manual') {
      const hint = ui.manualMode === 'recent'
        ? `最近 ${ui.manualCount} 楼，每批 ${ui.manualBatch} 楼`
        : `第 ${ui.manualFrom}–${ui.manualTo} 楼，每批 ${ui.manualBatch} 楼`;
      return `
        <div class="wb-drawer">
          <div class="seg-3" style="grid-template-columns:repeat(2,1fr);margin-bottom:10px">
            <button type="button" class="seg-opt ${ui.manualMode === 'recent' ? 'active' : ''}" data-manual-mode="recent">最近 N 楼</button>
            <button type="button" class="seg-opt ${ui.manualMode === 'range' ? 'active' : ''}" data-manual-mode="range">指定起止楼层</button>
          </div>
          ${ui.manualMode === 'recent' ? `
            <div class="dial-grid-2">
              ${dialTileHTML({ label: '总结楼数', key: 'manualCount', value: ui.manualCount, min: 1, max: 100000, step: 5 })}
              ${dialTileHTML({ label: '每批楼数', key: 'manualBatch', value: ui.manualBatch, min: 1, max: 200, step: 5 })}
            </div>` : `
            <div class="dial-grid-3">
              ${dialTileHTML({ label: '起始楼层', key: 'manualFrom', value: ui.manualFrom, min: 0, max: 100000, step: 5 })}
              ${dialTileHTML({ label: '结束楼层', key: 'manualTo', value: ui.manualTo, min: 0, max: 100000, step: 5 })}
              ${dialTileHTML({ label: '每批楼数', key: 'manualBatch', value: ui.manualBatch, min: 1, max: 200, step: 5 })}
            </div>`}
          <div class="focus-bar">
            <span>侧重点</span>
            <input type="text" data-manual-focus value="${esc(ui.manualFocus)}" placeholder="选填（留空沿用长期记录偏好）" />
          </div>
          <div class="drawer-foot">
            <span class="drawer-hint">${esc(hint)}</span>
            <button type="button" class="rpg-btn primary" data-home-run-manual ${!s.chatReady ? 'disabled' : ''}>开始总结</button>
          </div>
        </div>`;
    }

    if (ui.drawer === 'auto') {
      return `
        <div class="wb-drawer">
          <div class="dial-grid-3">
            ${dialTileHTML({ label: '每批楼数', key: 'autoEvery', value: ui.autoEvery, min: 1, max: 200, step: 5 })}
            ${dialTileHTML({ label: '保留最近', key: 'autoKeep', value: ui.autoKeep, min: 0, max: 100, step: 1 })}
            ${dialTileHTML({ label: '起始楼层', key: 'autoStart', value: ui.autoStart, min: 0, max: 100000, step: 1 })}
          </div>
          <div class="drawer-foot">
            <span class="drawer-hint">${ui.autoSavedNote ? `<span class="inline-saved-tag">✓ ${esc(ui.autoSavedNote)}</span>` : `每 ${ui.autoEvery} 楼触发，留 ${ui.autoKeep} 楼原文`}</span>
            <button type="button" class="rpg-btn primary" data-home-save-auto>保存</button>
          </div>
        </div>`;
    }

    if (ui.drawer === 'batches') {
      const totalPages = Math.max(1, Math.ceil(batches.length / BATCH_PAGE_SIZE));
      ui.batchPage = Math.min(totalPages, Math.max(1, ui.batchPage));
      const slice = batches.slice((ui.batchPage - 1) * BATCH_PAGE_SIZE, ui.batchPage * BATCH_PAGE_SIZE);
      const running = Boolean(s.busy || s.autoRunning);

      return `
        <div class="wb-drawer">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:9px;flex-wrap:wrap">
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${running ? `<button type="button" class="rpg-btn sm danger" data-home-stop>停止队列</button>` : ''}
              ${ui.multiSelect && ui.selectedIds.size ? `
                <button type="button" class="rpg-btn sm primary" data-batch-bulk="retry">重试（${ui.selectedIds.size}）</button>
                <button type="button" class="rpg-btn sm" data-batch-bulk="regenerate">重新生成</button>
                <button type="button" class="rpg-btn sm danger" data-batch-bulk="delete">删除</button>` : ''}
            </div>
            <button type="button" class="tiny-btn ${ui.multiSelect ? 'accent' : ''}" data-batch-multi-toggle>${ui.multiSelect ? '完成多选' : '多选'}</button>
          </div>
          ${slice.length ? `
            <div class="batch-grid">
              ${slice.map((b, idx) => {
                const meta = batchStatusMeta(b);
                const epNum = Number.isInteger(b.displayNumber) ? b.displayNumber : (Number.isInteger(b.number) ? b.number : (batches.length - ((ui.batchPage - 1) * BATCH_PAGE_SIZE + idx)));
                const ep = `EP.${String(Math.max(1, epNum)).padStart(2, '0')}`;
                const range = Number.isInteger(b.startIndex) ? `${b.startIndex}–${b.endIndex ?? b.startIndex} 楼` : '批次记录';
                const isOpen = !ui.multiSelect && ui.openBatchId === b.id;
                const isSel = ui.multiSelect && ui.selectedIds.has(b.id);
                const cachedRecs = isOpen ? ui.batchRecordsCache.get(b.id) : null;
                const partialNote = b.status !== 'saved' && b.partialSummary?.missingFloors?.length
                  ? `已覆盖至 ${b.partialSummary.savedFloors?.at(-1) ?? ''} 楼，待补 ${b.partialSummary.missingFloors.length} 楼`
                  : (b.status !== 'saved' ? (b.error || b.message || '') : '');
                return `
                  <div class="batch-card ${meta.cls} ${isOpen ? 'open' : ''} ${isSel ? 'selected' : ''}" data-batch-card="${esc(b.id)}">
                    <div class="batch-card-top">
                      <span class="ep-badge ${meta.badgeCls}">${esc(ep)}</span>
                      ${ui.multiSelect
                        ? `<span class="batch-check">✓</span>`
                        : (meta.cls ? `<span class="clue-tag ${meta.cls === 'failed' ? 'rose' : 'amber'}">${esc(meta.label)}</span>` : `<span class="batch-sub">${esc(meta.label)}</span>`)}
                    </div>
                    <div class="batch-range">${esc(range)}</div>
                    ${isOpen ? `
                      <div class="batch-extra" data-stop-card>
                        ${partialNote ? `<div style="font-size:11px;color:#f3d796;margin-bottom:7px">${esc(clipText(partialNote, 120))}</div>` : ''}
                        <div class="action-strip" style="margin-top:0">
                          ${meta.cls ? `<button type="button" class="rpg-btn sm warn" data-batch-act="retry" data-batch-id="${esc(b.id)}">重试本批</button>` : ''}
                          <button type="button" class="rpg-btn sm" data-batch-act="inspect" data-batch-id="${esc(b.id)}">查看明细</button>
                          <button type="button" class="rpg-btn sm" data-batch-act="regenerate" data-batch-id="${esc(b.id)}">重新生成</button>
                          <button type="button" class="rpg-btn sm danger" data-batch-act="delete" data-batch-id="${esc(b.id)}">删除</button>
                        </div>
                        ${cachedRecs ? `
                          <div style="margin-top:8px;display:flex;flex-direction:column;gap:4px;max-height:160px;overflow-y:auto" class="rpg-scroll">
                            ${cachedRecs.length ? cachedRecs.slice(0, 30).map(r => `<div style="font-size:11px;color:#c2d6ec;padding:4px 7px;border-radius:6px;background:rgba(10,16,26,.46)">${esc(clipText(r.title || r.description || r.text || r.id, 90))}</div>`).join('') : '<div style="font-size:11px;color:#7e98b4">本批暂无独立展示记录</div>'}
                          </div>` : ''}
                      </div>` : ''}
                  </div>`;
              }).join('')}
            </div>
            ${pagerHTML({ page: ui.batchPage, totalPages, totalItems: batches.length, scope: 'batches' })}` : `
            <div style="padding:16px 8px;text-align:center;font-size:12px;color:#7e98b4">暂无已归档批次</div>`}
        </div>`;
    }

    return '';
  }

  function paint(s, force = false) {
    if (!root) return;
    syncDefaultsFromState(s);
    const lastIndex = liveChatLastIndex(s, rawHost ?? host);
    if (s.chatReady && lastIndex === null) refreshFloors(false);
    const batches = visibleBatches(s);
    const incomplete = pendingSummaryRows(s.batches ?? []);
    const monitor = s.taskMonitor ?? {};
    const summaryTask = monitor.current?.kind === 'summary' ? monitor.current : null;
    const running = Boolean(s.busy || s.autoRunning || summaryTask);
    const autoOn = Boolean(s.settings?.autoSummaryEnabled);
    const plan = s.automatic ?? null;
    const startFloor = Number.isInteger(plan?.startFloor) ? plan.startFloor : ui.autoStart;
    const coveredThrough = Number.isInteger(plan?.coveredThrough) && plan.coveredThrough >= startFloor
      ? plan.coveredThrough
      : (Number.isInteger(s.savedThrough) && s.savedThrough >= 0 ? s.savedThrough : -1);
    const nextStart = Number.isInteger(plan?.nextStart) ? plan.nextStart : (coveredThrough >= 0 ? coveredThrough + 1 : startFloor);
    const batchSize = Math.max(1, Number.isInteger(plan?.batchSize) ? plan.batchSize : ui.autoEvery);
    const nextEnd = Number.isInteger(plan?.nextEnd) ? plan.nextEnd : (nextStart + batchSize - 1);
    const keepRecent = Math.max(0, Number.isInteger(plan?.keepRecent) ? plan.keepRecent : ui.autoKeep);
    const nextSize = Math.max(1, nextEnd - nextStart + 1);
    const eligibleEnd = lastIndex !== null ? lastIndex - keepRecent : null;
    const accumulated = eligibleEnd !== null ? Math.max(0, Math.min(nextSize, eligibleEnd - nextStart + 1)) : 0;
    const triggerFloor = nextEnd + keepRecent;
    const floorsLeft = lastIndex !== null ? Math.max(0, triggerFloor - lastIndex) : null;
    const readyBatches = Number.isInteger(plan?.pendingBatches) && plan.pendingBatches > 0
      ? plan.pendingBatches
      : (floorsLeft === 0 ? 1 : 0);

    const taskDone = Number.isSafeInteger(summaryTask?.completedBatches) ? summaryTask.completedBatches : null;
    const taskTotal = Number.isSafeInteger(summaryTask?.totalBatches) && summaryTask.totalBatches > 0 ? summaryTask.totalBatches : null;
    const taskPct = taskDone !== null && taskTotal !== null ? Math.min(100, Math.round((taskDone / taskTotal) * 100)) : null;
    const accumPct = lastIndex !== null ? Math.min(100, Math.round((accumulated / nextSize) * 100)) : 0;
    const barPct = running ? (taskPct ?? 35) : accumPct;

    const phaseText = summaryTask ? (PHASE_LABELS[summaryTask.phase] || '正在整理') : '';
    const runningRange = Number.isInteger(summaryTask?.startIndex) && Number.isInteger(summaryTask?.endIndex)
      ? `${summaryTask.startIndex}–${summaryTask.endIndex} 楼` : '';
    const monitorStrings = taskMonitorText(monitor);
    const attentionMsg = !running && autoOn && ATTENTION_REASONS.has(monitor.automatic?.reason)
      ? monitorStrings.automatic : '';

    const sig = `${s.batchRevision ?? 0}|${s.cardRevision ?? 0}|${running}|${phaseText}|${runningRange}|${taskDone}|${taskTotal}|${attentionMsg}|${ui.lastNotice}|${autoOn}|${coveredThrough}|${lastIndex}|${nextStart}|${nextEnd}|${keepRecent}|${accumulated}|${readyBatches}|${batches.length}|${incomplete.length}|${ui.drawer}|${ui.manualMode}|${ui.manualCount}|${ui.manualBatch}|${ui.manualFrom}|${ui.manualTo}|${ui.autoEvery}|${ui.autoKeep}|${ui.autoStart}|${ui.autoSavedNote}|${ui.multiSelect}|${ui.selectedIds.size}|${ui.openBatchId}|${ui.batchPage}|${ui.batchRecordsCache.size}|${s.chatReady}`;
    if (!force && sig === lastSig) return;
    lastSig = sig;

    const statusBadge = running
      ? `<span class="clue-tag ice">${esc(phaseText || '运行中')}</span>`
      : incomplete.length
        ? `<span class="clue-tag amber">${incomplete.length} 批未完</span>`
        : !s.chatReady
          ? `<span class="clue-tag">未连接聊天</span>`
          : `<span class="clue-tag mint">已就绪</span>`;

    const primaryLabel = incomplete.length ? '继续整理' : '同步下一批';

    const metaLeft = running
      ? `正在处理 <b>${esc(runningRange || '当前批次')}</b>${phaseText ? ` / ${esc(phaseText)}` : ''}`
      : (coveredThrough >= startFloor
        ? `已处理 <b>${startFloor}–${coveredThrough} 楼</b>${lastIndex !== null ? ` / 共 ${lastIndex} 楼` : ''}`
        : `尚未整理${lastIndex !== null ? ` / 当前 ${lastIndex} 楼` : ''}`);

    const metaRight = running
      ? `<span style="color:#8ee6f8;font-weight:700">${taskDone !== null && taskTotal !== null ? `${taskDone}/${taskTotal} 批 (${taskPct}%)` : '进行中'}</span>`
      : lastIndex !== null
        ? (floorsLeft === 0
          ? `<span style="color:#8ee6f8;font-weight:700" data-home-accum>${nextSize}/${nextSize}</span> <span style="color:#98eec6;font-weight:600" data-home-countdown>已凑满（待总结 ${readyBatches} 批）</span>`
          : `<span style="color:#8ee6f8;font-weight:700" data-home-accum>${accumulated}/${nextSize}</span> <span style="color:#9eb6ce" data-home-countdown>还差 ${floorsLeft} 楼</span>`)
        : `<span style="color:#9eb6ce" data-home-countdown>下批 ${nextStart}–${nextEnd} 楼</span>`;

    root.innerHTML = `
      <div class="wb-card">
        <div class="wb-head">
          <div class="wb-head-l">
            <span class="wb-title">记忆整理</span>
            ${statusBadge}
          </div>
          <div class="wb-head-r">
            <span>自动</span>
            <button type="button" class="sw ${autoOn ? '' : 'off'}" data-home-auto-toggle aria-label="自动总结开关"></button>
          </div>
        </div>
        <div class="wb-meta">
          <span data-home-current-floor>${metaLeft}</span>
          <span>${metaRight}</span>
        </div>
        <div class="wb-bar"><i style="width:${barPct}%"></i></div>
        <div class="wb-sub-row">
          <span>下批 ${nextStart}–${nextEnd} 楼 / 每 ${batchSize} 楼一批 / 留最近 ${keepRecent} 楼${autoOn ? '' : '（自动已关）'}</span>
          ${s.chatReady && !running ? `<button type="button" class="head-act" data-home-inspect style="font-size:10.5px">刷新楼层</button>` : ''}
        </div>
        ${attentionMsg ? `<div class="wb-attention">${esc(attentionMsg)}</div>` : ''}
        ${!running && ui.lastNotice ? `<div class="wb-attention" style="color:#b8effc;background:rgba(142,230,248,.10);border-color:rgba(142,230,248,.32)" data-home-notice>${esc(ui.lastNotice)}</div>` : ''}
        <div class="action-strip" style="margin-top:0">
          <button type="button" class="rpg-btn primary" data-home-primary ${!s.chatReady || running ? 'disabled' : ''}>${primaryLabel}</button>
          <button type="button" class="rpg-btn ${ui.drawer === 'manual' ? 'active' : ''}" data-home-drawer="manual">手动总结</button>
          <button type="button" class="rpg-btn ${ui.drawer === 'auto' ? 'active' : ''}" data-home-drawer="auto">自动设置</button>
          <button type="button" class="rpg-btn ${ui.drawer === 'batches' ? 'active' : ''}" data-home-drawer="batches">批次管理（${batches.length}）</button>
          ${running ? `<button type="button" class="rpg-btn danger" data-home-stop>强制停止</button>` : ''}
        </div>
        ${renderDrawer(s, batches)}
      </div>`;
  }

  root.addEventListener('input', event => {
    const focusIn = event.target.closest?.('[data-manual-focus]');
    if (focusIn) { ui.manualFocus = focusIn.value; return; }
    const dialIn = event.target.closest?.('[data-dial-input]');
    if (dialIn) {
      const k = dialIn.dataset.dialInput;
      const n = parseInt(dialIn.value, 10);
      if (!Number.isNaN(n)) {
        const min = Number(dialIn.dataset.min ?? 0), max = Number(dialIn.dataset.max ?? 100000);
        ui[k] = Math.min(max, Math.max(min, n));
        if (k.startsWith('auto')) { ui.autoDirty = true; ui.autoSavedNote = ''; }
      }
    }
  });

  root.addEventListener('change', event => {
    if (event.target.closest?.('[data-dial-input]')) paint(readViewState(app), true);
  });

  root.addEventListener('click', event => {
    const btn = event.target.closest?.('button, [data-batch-card]');
    if (!btn) return;

    if (btn.hasAttribute('data-home-inspect')) {
      void run(async () => {
        if (typeof app.inspectAutomaticProgress === 'function') await app.inspectAutomaticProgress();
        const idx = liveChatLastIndex(readViewState(app), rawHost ?? host);
        paint(readViewState(app), true);
        toast(idx !== null ? `已刷新，当前第 ${idx} 楼` : '已刷新进度');
      }, { name: 'auto-inspect', button: btn });
      return;
    }

    if (btn.hasAttribute('data-home-auto-toggle')) {
      const cur = Boolean(readViewState(app).settings?.autoSummaryEnabled);
      void run(async () => {
        await app.setAutomatic(!cur);
        toast(!cur ? '已开启自动总结' : '已暂停自动总结');
      }, { name: 'auto-start', button: btn });
      return;
    }

    if (btn.hasAttribute('data-home-primary')) {
      const s = readViewState(app);
      const incomplete = pendingSummaryRows(s.batches ?? []).length > 0;
      ui.lastNotice = '';
      toast(incomplete ? '正在继续整理未完成批次…' : '正在检查并整理下一批…');
      void run(async () => {
        const res = await (incomplete ? app.retryIncompleteBatches() : app.catchUpAutomatic());
        const after = readViewState(app);
        const msg = res?.message || after.message || (incomplete ? '未完成批次处理完毕' : '本轮检查已完成');
        ui.lastNotice = msg;
        paint(after, true);
        toast(msg, res?.level === 'error');
        return res;
      }, { name: 'sequential-summary', button: btn, busyText: '处理中…' });
      return;
    }

    if (btn.hasAttribute('data-home-stop')) {
      toast('正在停止当前任务…');
      void run(async () => {
        await app.stop();
        ui.lastNotice = '已停止当前总结任务';
        paint(readViewState(app), true);
        toast('已停止当前任务');
      }, { name: 'stop', button: btn, busyText: '停止中…' });
      return;
    }

    if (btn.dataset.homeDrawer) {
      const next = btn.dataset.homeDrawer;
      ui.drawer = ui.drawer === next ? null : next;
      if (ui.drawer === 'manual') {
        const s = readViewState(app);
        const idx = liveChatLastIndex(s, rawHost ?? host);
        if (idx !== null) ui.manualTo = idx;
      }
      if (ui.drawer !== 'auto') ui.autoSavedNote = '';
      paint(readViewState(app), true);
      return;
    }

    if (btn.dataset.manualMode) {
      ui.manualMode = btn.dataset.manualMode;
      paint(readViewState(app), true);
      return;
    }

    if (btn.dataset.dialStep) {
      const k = btn.dataset.dialStep;
      const delta = Number(btn.dataset.delta || 0);
      const min = Number(btn.dataset.min ?? 0), max = Number(btn.dataset.max ?? 100000);
      ui[k] = Math.min(max, Math.max(min, (Number(ui[k]) || 0) + delta));
      if (k.startsWith('auto')) { ui.autoDirty = true; ui.autoSavedNote = ''; }
      paint(readViewState(app), true);
      return;
    }

    if (btn.hasAttribute('data-home-save-auto')) {
      void run(async () => {
        const s = readViewState(app);
        await app.saveSettings({ autoSummaryEvery: ui.autoEvery, autoKeepRecent: ui.autoKeep });
        if (typeof app.setAutoStartFloor === 'function') await app.setAutoStartFloor(ui.autoStart, s.core?.scope);
        ui.autoDirty = false;
        ui.autoSavedNote = `已保存（每 ${ui.autoEvery} 楼一批，留 ${ui.autoKeep} 楼）`;
        paint(readViewState(app), true);
        toast(`自动总结设置已保存（每 ${ui.autoEvery} 楼一批，留 ${ui.autoKeep} 楼）`);
      }, { name: 'save-settings', button: btn });
      return;
    }

    if (btn.hasAttribute('data-home-run-manual')) {
      ui.lastNotice = '';
      toast('正在准备手动总结…');
      void run(async () => {
        const options = summarySelection({
          mode: ui.manualMode,
          count: String(ui.manualCount),
          startIndex: String(ui.manualFrom),
          endIndex: String(ui.manualTo),
          batchSize: String(ui.manualBatch),
          focus: ui.manualFocus,
        });
        let res;
        if (typeof app.previewSummary === 'function') {
          const preview = await app.previewSummary(options);
          const extra = [...(preview.prefix || []), ...(preview.suffix || [])].map(r => `${r.startIndex}–${r.endIndex} 楼`).join('、');
          const needConfirm = Boolean(preview.waiting || preview.extraBatches || preview.discardedTail);
          if (needConfirm) {
            const msg = `${preview.waiting ? '当前任务运行中，确认后排队。' : ''}本次 ${preview.requested.startIndex}–${preview.requested.endIndex} 楼，共 ${preview.plannedBatches} 批。${extra ? `另需重算 ${extra}。` : ''}`;
            if (await host.confirm?.(msg) !== true) { toast('已取消本次总结'); return { status: 'canceled' }; }
          }
          toast(`已开始总结 ${preview.requested.startIndex}–${preview.requested.endIndex} 楼（共 ${preview.plannedBatches} 批）`);
          res = await app.summarize({ ...options, ...preview.requested, previewHash: preview.previewHash });
        } else {
          res = await app.summarize(options);
        }
        const after = readViewState(app);
        const doneMsg = res?.message || after.message || '手动总结已完成';
        ui.lastNotice = doneMsg;
        paint(after, true);
        toast(doneMsg, res?.level === 'error');
        return res;
      }, { name: 'sequential-summary', button: btn, busyText: '总结中…' });
      return;
    }

    if (btn.hasAttribute('data-batch-multi-toggle')) {
      ui.multiSelect = !ui.multiSelect;
      if (!ui.multiSelect) ui.selectedIds.clear();
      paint(readViewState(app), true);
      return;
    }

    if (btn.dataset.batchBulk) {
      const action = btn.dataset.batchBulk;
      const ids = [...ui.selectedIds];
      if (!ids.length) return;
      void run(async () => {
        if (action === 'delete' && await host.confirm?.(`删除选中的 ${ids.length} 个批次？可从回收站恢复。`) !== true) return;
        await app.manageBatches(ids, action);
        ui.selectedIds.clear();
        ui.multiSelect = false;
        toast('批量操作完成');
      }, { name: 'batch-management', button: btn });
      return;
    }

    if (btn.dataset.batchAct) {
      event.stopPropagation();
      const act = btn.dataset.batchAct, id = btn.dataset.batchId;
      if (act === 'inspect') {
        void run(async () => {
          const rawRecs = typeof app.readBatchRecords === 'function' ? await app.readBatchRecords(id) : [];
          const list = Array.isArray(rawRecs)
            ? rawRecs
            : (Array.isArray(rawRecs?.records)
              ? rawRecs.records
              : Object.values(rawRecs && typeof rawRecs === 'object' ? rawRecs : {}).flatMap(v => Array.isArray(v) ? v : []));
          ui.batchRecordsCache.set(id, list);
          paint(readViewState(app), true);
          toast(`本批共 ${list.length} 条记录`);
        }, { name: 'batch-inspect', button: btn, busyText: '读取中…' });
        return;
      }
      void run(async () => {
        if (act === 'retry') { await app.retryBatch(id); toast('已发起重试本批'); }
        else if (act === 'regenerate') {
          if (await host.confirm?.('重新生成这一批次？') !== true) return;
          await app.regenerateBatch(id);
          toast('已发起重新生成');
        } else if (act === 'delete') {
          if (await host.confirm?.('删除这一批次？可从回收站恢复。') !== true) return;
          await app.deleteBatch(id);
          if (ui.openBatchId === id) ui.openBatchId = null;
          toast('已移入回收站');
        }
      }, { name: 'batch-management', button: btn });
      return;
    }

    if (btn.dataset.pagerScope === 'batches') {
      ui.batchPage = Math.max(1, ui.batchPage + Number(btn.dataset.pagerDir || 0));
      paint(readViewState(app), true);
      return;
    }

    if (btn.dataset.batchCard && !event.target.closest?.('[data-stop-card]')) {
      const id = btn.dataset.batchCard;
      if (ui.multiSelect) {
        if (ui.selectedIds.has(id)) ui.selectedIds.delete(id);
        else ui.selectedIds.add(id);
      } else {
        ui.openBatchId = ui.openBatchId === id ? null : id;
      }
      paint(readViewState(app), true);
    }
  });

  return {
    paint,
    refreshFloors,
    openDrawer(name) { ui.drawer = name; paint(readViewState(app), true); },
    dispose() {},
  };
}
