import { readViewState } from '../src/product-view-scheduling.js';
import { summarySelection, pendingSummaryRows, numberedSummaryBatches } from '../src/product-batches.js';
import { esc, dialTileHTML, pagerHTML, clipText } from './rpg-ui-helpers.js';

const BATCH_PAGE_SIZE = 15;

function liveChatLastIndex(s, host) {
  if (Number.isInteger(s.automatic?.lastIndex) && s.automatic.lastIndex >= 0) return s.automatic.lastIndex;
  const count = Number(s.core?.sourceCount ?? s.core?.messageCount ?? 0);
  if (Number.isInteger(count) && count > 0) return count - 1;
  try {
    const ctx = host?.SillyTavern?.getContext?.() ?? host?.getContext?.();
    if (Array.isArray(ctx?.chat) && ctx.chat.length > 0) return ctx.chat.length - 1;
  } catch {}
  return null;
}

export function mountRpgHomeTab({ root, app, run, toast, host }) {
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
    multiSelect: false,
    selectedIds: new Set(),
    openBatchId: null,
    batchRecordsCache: new Map(),
    batchPage: 1,
  };

  let lastSig = '';
  let lastScope = '';
  let inspectedScope = '';

  function syncDefaultsFromState(s) {
    const scopeKey = JSON.stringify(s.core?.scope ?? null);
    const st = s.settings ?? {};
    const lastIndex = liveChatLastIndex(s, host);
    if (scopeKey !== lastScope) {
      lastScope = scopeKey;
      ui.autoDirty = false;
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
            <span class="drawer-hint">每 ${ui.autoEvery} 楼触发，留 ${ui.autoKeep} 楼原文</span>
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
    const scopeKey = JSON.stringify(s.core?.scope ?? null);
    if (s.chatReady && s.automatic?.lastIndex == null && inspectedScope !== scopeKey && typeof app.inspectAutomaticProgress === 'function') {
      inspectedScope = scopeKey;
      void Promise.resolve(app.inspectAutomaticProgress()).catch(() => {});
    }
    const batches = visibleBatches(s);
    const incomplete = pendingSummaryRows(s.batches ?? []);
    const running = Boolean(s.busy || s.autoRunning);
    const autoOn = Boolean(s.settings?.autoSummaryEnabled);
    const plan = s.automatic ?? null;
    const lastIndex = liveChatLastIndex(s, host);
    const totalFloors = lastIndex !== null ? lastIndex + 1 : 0;
    const startFloor = Number.isInteger(plan?.startFloor) ? plan.startFloor : ui.autoStart;
    const coveredThrough = Number.isInteger(plan?.coveredThrough) && plan.coveredThrough >= startFloor
      ? plan.coveredThrough
      : (Number.isInteger(s.savedThrough) && s.savedThrough >= 0 ? s.savedThrough : -1);
    const nextStart = Number.isInteger(plan?.nextStart) ? plan.nextStart : (coveredThrough >= 0 ? coveredThrough + 1 : startFloor);
    const batchSize = Number.isInteger(plan?.batchSize) ? plan.batchSize : ui.autoEvery;
    const nextEnd = Number.isInteger(plan?.nextEnd) ? plan.nextEnd : (nextStart + batchSize - 1);
    const keepRecent = Number.isInteger(plan?.keepRecent) ? plan.keepRecent : ui.autoKeep;
    const triggerFloor = nextEnd + keepRecent;
    const floorsLeft = lastIndex !== null ? Math.max(0, triggerFloor - lastIndex) : null;
    const readyBatches = Number.isInteger(plan?.pendingBatches) && plan.pendingBatches > 0
      ? plan.pendingBatches
      : (floorsLeft === 0 ? 1 : 0);
    const pct = totalFloors > 0 && coveredThrough >= 0 ? Math.min(100, Math.round(((coveredThrough + 1) / totalFloors) * 100)) : 0;

    const sig = `${s.batchRevision ?? 0}|${s.cardRevision ?? 0}|${running}|${autoOn}|${coveredThrough}|${lastIndex}|${nextStart}|${nextEnd}|${keepRecent}|${readyBatches}|${batches.length}|${incomplete.length}|${ui.drawer}|${ui.manualMode}|${ui.manualCount}|${ui.manualBatch}|${ui.manualFrom}|${ui.manualTo}|${ui.autoEvery}|${ui.autoKeep}|${ui.autoStart}|${ui.multiSelect}|${ui.selectedIds.size}|${ui.openBatchId}|${ui.batchPage}|${ui.batchRecordsCache.size}|${s.chatReady}`;
    if (!force && sig === lastSig) return;
    lastSig = sig;

    const statusBadge = running
      ? `<span class="clue-tag ice">运行中</span>`
      : incomplete.length
        ? `<span class="clue-tag amber">${incomplete.length} 批未完</span>`
        : !s.chatReady
          ? `<span class="clue-tag">未连接聊天</span>`
          : `<span class="clue-tag mint">已就绪</span>`;

    const primaryLabel = incomplete.length ? '继续整理' : '同步下一批';
    let countdownHTML = '';
    if (floorsLeft !== null) {
      countdownHTML = floorsLeft === 0
        ? `<span style="color:#8ee6f8;font-weight:600">已够触发（待总结 ${readyBatches} 批）</span>`
        : `<span style="color:#8ee6f8;font-weight:600">距下次总结还差 ${floorsLeft} 楼</span>`;
    } else {
      countdownHTML = `<span>下批 ${nextStart}–${nextEnd} 楼</span>`;
    }
    const progressLeft = coveredThrough >= startFloor
      ? `已处理 <b>${startFloor}–${coveredThrough} 楼</b>${lastIndex !== null ? ` / 当前第 ${lastIndex} 楼` : ''}`
      : `尚未整理${lastIndex !== null ? ` / 当前第 ${lastIndex} 楼` : ''}`;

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
          <span>${progressLeft}</span>
          ${countdownHTML}
        </div>
        <div class="wb-bar"><i style="width:${pct}%"></i></div>
        <div class="wb-sub">下批 ${nextStart}–${nextEnd} 楼 / 每 ${ui.autoEvery} 楼一批 / 留最近 ${ui.autoKeep} 楼${autoOn ? '' : '（自动已关）'}</div>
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
        if (k.startsWith('auto')) ui.autoDirty = true;
      }
    }
  });

  root.addEventListener('change', event => {
    if (event.target.closest?.('[data-dial-input]')) paint(readViewState(app), true);
  });

  root.addEventListener('click', event => {
    const btn = event.target.closest?.('button, [data-batch-card]');
    if (!btn) return;

    if (btn.hasAttribute('data-home-auto-toggle')) {
      const cur = Boolean(readViewState(app).settings?.autoSummaryEnabled);
      void run(() => app.setAutomatic(!cur), { name: 'auto-start', button: btn });
      return;
    }

    if (btn.hasAttribute('data-home-primary')) {
      const s = readViewState(app);
      const incomplete = pendingSummaryRows(s.batches ?? []).length > 0;
      void run(() => incomplete ? app.retryIncompleteBatches() : app.catchUpAutomatic(), { name: 'sequential-summary', button: btn });
      return;
    }

    if (btn.hasAttribute('data-home-stop')) {
      void run(() => app.stop(), { name: 'stop', button: btn });
      return;
    }

    if (btn.dataset.homeDrawer) {
      const next = btn.dataset.homeDrawer;
      ui.drawer = ui.drawer === next ? null : next;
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
      if (k.startsWith('auto')) ui.autoDirty = true;
      paint(readViewState(app), true);
      return;
    }

    if (btn.hasAttribute('data-home-save-auto')) {
      void run(async () => {
        const s = readViewState(app);
        await app.saveSettings({ autoSummaryEvery: ui.autoEvery, autoKeepRecent: ui.autoKeep });
        if (typeof app.setAutoStartFloor === 'function') await app.setAutoStartFloor(ui.autoStart, s.core?.scope);
        ui.autoDirty = false;
        ui.drawer = null;
        toast('自动总结设置已保存');
      }, { name: 'save-settings', button: btn });
      return;
    }

    if (btn.hasAttribute('data-home-run-manual')) {
      void run(async () => {
        const s = readViewState(app);
        const options = summarySelection({
          mode: ui.manualMode,
          count: String(ui.manualCount),
          startIndex: String(ui.manualFrom),
          endIndex: String(ui.manualTo),
          batchSize: String(ui.manualBatch),
          focus: ui.manualFocus,
        });
        if (typeof app.previewSummary === 'function') {
          const preview = await app.previewSummary(options);
          const extra = [...(preview.prefix || []), ...(preview.suffix || [])].map(r => `${r.startIndex}–${r.endIndex} 楼`).join('、');
          const needConfirm = Boolean(preview.waiting || preview.extraBatches || preview.discardedTail);
          if (needConfirm) {
            const msg = `${preview.waiting ? '当前任务运行中，确认后排队。' : ''}本次 ${preview.requested.startIndex}–${preview.requested.endIndex} 楼，共 ${preview.plannedBatches} 批。${extra ? `另需重算 ${extra}。` : ''}`;
            if (await host.confirm?.(msg) !== true) return { status: 'canceled' };
          }
          return app.summarize({ ...options, ...preview.requested, previewHash: preview.previewHash });
        }
        return app.summarize(options);
      }, { name: 'sequential-summary', button: btn });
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
        }, { name: 'batch-inspect', button: btn });
        return;
      }
      void run(async () => {
        if (act === 'retry') await app.retryBatch(id);
        else if (act === 'regenerate') {
          if (await host.confirm?.('重新生成这一批次？') !== true) return;
          await app.regenerateBatch(id);
        } else if (act === 'delete') {
          if (await host.confirm?.('删除这一批次？可从回收站恢复。') !== true) return;
          await app.deleteBatch(id);
          if (ui.openBatchId === id) ui.openBatchId = null;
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
    openDrawer(name) { ui.drawer = name; paint(readViewState(app), true); },
    dispose() {},
  };
}
