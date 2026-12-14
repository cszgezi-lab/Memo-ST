/**
 * Minimalist `重点` (High-Weight Focus Event) launcher & full Batch Management
 * (modeled directly on memory batch management: search, status filter, multi-select,
 * select-page, clear, bulk regenerate/delete, row details, pagination).
 */

import { esc, field, button } from '../src/product-settings-ui.js';
import { formatFloorSpans } from '../src/memo2-schema.js';

const PAGE_SIZE = 10;

export function focusArchiveHTML() {
  return `<section class="memo-focus-panel" data-focus-panel>
    <div class="memo-card memo-focus-launcher">
      <div class="memo-grid memo-focus-grid">
        ${field('起始楼层', '<input type="number" min="0" data-focus-start>')}
        ${field('结束楼层', '<input type="number" min="0" data-focus-end>')}
      </div>
      ${field('侧重点', '<input data-focus-topic maxlength="240">')}
      <label class="memo-field memo-toggle"><span>生成后置顶</span><input type="checkbox" data-focus-pin></label>
      <div class="memo-actions">
        ${button('focus-run', '生成', true)}
      </div>
    </div>

    <details class="memo-compact-management memo-focus-batches" data-focus-batches open>
      <summary>批次管理 <small data-focus-count>0 批</small></summary>
      <div class="memo-batch-filters">
        ${field('查找批次', '<input data-focus-batch-search placeholder="标题、楼层或侧重点">')}
        ${field('状态', '<select data-focus-batch-status><option value="all">全部</option><option value="pinned">已置顶</option><option value="normal">普通</option></select>')}
      </div>
      <p class="memo-help" data-focus-batch-total role="status"></p>
      <div class="memo-batch-selection" data-focus-selection>
        <div class="memo-batch-selection-top">
          <button type="button" data-focus-select-toggle aria-pressed="false" aria-expanded="false">多选批次</button>
          <div class="memo-batch-selection-header" data-focus-selection-header hidden>
            <strong data-focus-selected-count role="status" aria-live="polite"></strong>
            <button type="button" data-focus-select-page>全选本页</button>
            <button type="button" data-focus-clear-selection>清空</button>
          </div>
        </div>
        <div class="memo-batch-selection-toolbar" data-focus-selection-toolbar role="group" aria-label="所选重点批次操作" hidden>
          <div class="memo-batch-selection-actions">
            <button type="button" class="memo-primary" data-focus-bulk="regenerate">重新生成</button>
            <button type="button" data-focus-bulk="delete">删除所选</button>
            <button type="button" data-focus-batch-details>查看详情</button>
          </div>
        </div>
      </div>
      <div class="memo-card" data-focus-selection-detail hidden></div>
      <div class="memo-focus-list" data-focus-list></div>
      <div class="memo-batch-pagination" data-focus-pager hidden>
        <button type="button" data-focus-prev>上一页</button>
        <span data-focus-page-info>1 / 1</span>
        <button type="button" data-focus-next>下一页</button>
      </div>
    </details>
  </section>`;
}

function itemRangeLabel(item) {
  if (Number.isInteger(item?.startIndex) && Number.isInteger(item?.endIndex)) {
    return item.startIndex === item.endIndex
      ? `第 ${item.startIndex} 楼`
      : `第 ${item.startIndex}–${item.endIndex} 楼`;
  }
  if (Array.isArray(item?.starredFloors) && item.starredFloors.length) {
    return formatFloorSpans(item.starredFloors);
  }
  return '手动';
}

function focusDetailBodyHTML(item) {
  const known = Array.isArray(item.knownBy) && item.knownBy.length
    ? item.knownBy.join('、')
    : (Array.isArray(item.participants) && item.participants.length ? item.participants.join('、') : '未注明');
  const evolution = Array.isArray(item.evolutionSteps) && item.evolutionSteps.length
    ? `<ul class="memo-evolution-list">${item.evolutionSteps.map(step => `<li>${esc(step)}</li>`).join('')}</ul>`
    : '';
  const dialogues = (item.keyDialogues ?? []).length
    ? `<div class="memo-focus-quotes"><strong>关键原话</strong>${item.keyDialogues.map(q => `<p>「${esc(q)}」</p>`).join('')}</div>`
    : '';
  const cues = (item.searchCues ?? []).length
    ? `<div class="memo-chip-row">${item.searchCues.map(c => `<span class="memo-chip">${esc(c)}</span>`).join('')}</div>`
    : '';
  return `<div class="memo-focus-body">
    <p class="memo-help"><strong>依据：</strong>${esc(itemRangeLabel(item))}${item.time ? ` · ${esc(item.time)}` : ''}${item.location ? ` · ${esc(item.location)}` : ''}</p>
    <p class="memo-help"><strong>知情人：</strong>${esc(known)}</p>
    ${item.infoGap ? `<p class="memo-help"><strong>信息差：</strong>${esc(item.infoGap)}</p>` : ''}
    ${item.topic ? `<p class="memo-help"><strong>侧重点：</strong>${esc(item.topic)}</p>` : ''}
    ${evolution}
    <div class="memo-narrative">${esc(item.body || '')}</div>
    ${dialogues}
    ${item.aftermath ? `<p class="memo-help"><strong>后续影响：</strong>${esc(item.aftermath)}</p>` : ''}
    ${cues}
    <div class="memo-actions">
      <button type="button" data-focus-pin-id="${esc(item.id)}">${item.pinned ? '取消置顶' : '置顶'}</button>
      ${Number.isInteger(item.startIndex) && Number.isInteger(item.endIndex) ? `<button type="button" data-focus-regen-id="${esc(item.id)}">重新生成</button>` : ''}
      <button type="button" data-focus-delete-id="${esc(item.id)}">删除</button>
    </div>
  </div>`;
}

export function mountFocusArchive({ panel, app, run, host }) {
  const root = panel.querySelector?.('[data-focus-panel]');
  if (!root) return { paint() {}, prefillRange() {} };
  const $ = s => root.querySelector?.(s);

  let lastSig = '';
  let latestList = [];
  let selecting = false;
  let currentPage = 1;
  const selected = new Set();

  function prefillRange(startIndex, endIndex, topic = '') {
    if ($('[data-focus-start]') && Number.isInteger(startIndex) && startIndex >= 0) {
      $('[data-focus-start]').value = String(startIndex);
    }
    if ($('[data-focus-end]') && Number.isInteger(endIndex) && endIndex >= 0) {
      $('[data-focus-end]').value = String(endIndex);
    }
    if (topic && $('[data-focus-topic]') && !$('[data-focus-topic]').value.trim()) {
      $('[data-focus-topic]').value = String(topic).slice(0, 240);
    }
  }

  function filteredItems() {
    const q = ($('[data-focus-batch-search]')?.value ?? '').trim().toLocaleLowerCase();
    const status = $('[data-focus-batch-status]')?.value ?? 'all';
    return [...latestList]
      .filter(item => {
        if (status === 'pinned') return Boolean(item.pinned);
        if (status === 'normal') return !item.pinned;
        return true;
      })
      .filter(item => {
        if (!q) return true;
        const hay = `${item.title ?? ''} ${item.topic ?? ''} ${itemRangeLabel(item)} ${(item.participants ?? []).join(' ')} ${(item.knownBy ?? []).join(' ')}`.toLocaleLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  function syncSelectionUI() {
    for (const id of [...selected]) {
      if (!latestList.some(x => x.id === id)) selected.delete(id);
    }
    const toggle = $('[data-focus-select-toggle]');
    if (toggle) {
      toggle.textContent = selecting ? '退出多选' : '多选批次';
      toggle.setAttribute('aria-pressed', String(selecting));
      toggle.setAttribute('aria-expanded', String(selecting));
    }
    const header = $('[data-focus-selection-header]');
    if (header) header.hidden = !selecting;
    const countEl = $('[data-focus-selected-count]');
    if (countEl) countEl.textContent = `已选 ${selected.size} 批`;
    const toolbar = $('[data-focus-selection-toolbar]');
    if (toolbar) toolbar.hidden = !selecting || selected.size === 0;
    const clearBtn = $('[data-focus-clear-selection]');
    if (clearBtn) clearBtn.disabled = selected.size === 0;
    const detailsBtn = $('[data-focus-batch-details]');
    if (detailsBtn) detailsBtn.disabled = selected.size !== 1;
    const detailBox = $('[data-focus-selection-detail]');
    if (detailBox && selected.size !== 1) detailBox.hidden = true;
    const regenBtn = $('[data-focus-bulk="regenerate"]');
    if (regenBtn) {
      const rows = latestList.filter(x => selected.has(x.id));
      regenBtn.disabled = !rows.length || rows.some(r => !Number.isInteger(r.startIndex) || !Number.isInteger(r.endIndex));
    }
    const delBtn = $('[data-focus-bulk="delete"]');
    if (delBtn) {
      delBtn.disabled = selected.size === 0;
      delBtn.textContent = selected.size ? `删除所选 ${selected.size} 批` : '删除所选';
    }
    for (const lbl of root.querySelectorAll('[data-focus-batch-check]')) lbl.hidden = !selecting;
    for (const cb of root.querySelectorAll('[data-focus-select-batch]')) cb.checked = selected.has(cb.dataset.focusSelectBatch);
  }

  function renderList() {
    const items = filteredItems();
    const totalEl = $('[data-focus-batch-total]');
    if (totalEl) totalEl.textContent = `共 ${latestList.length} 批 · 筛选 ${items.length} 批`;
    const countEl = $('[data-focus-count]');
    if (countEl) countEl.textContent = `${latestList.length} 批`;

    const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    currentPage = Math.max(1, Math.min(pages, currentPage));
    const slice = items.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

    const container = $('[data-focus-list]');
    if (container) {
      const opened = new Set([...container.querySelectorAll('details[data-focus-batch-id][open]')].map(n => n.dataset.focusBatchId));
      if (!slice.length) {
        container.innerHTML = '<p class="memo-empty">暂无重点批次</p>';
      } else {
        container.innerHTML = slice.map((item, idx) => {
          const num = String((currentPage - 1) * PAGE_SIZE + idx + 1).padStart(2, '0');
          const rangeText = itemRangeLabel(item);
          return `<details class="memo-card memo-batch-row memo-focus-row" data-focus-batch-id="${esc(item.id)}" ${item.pinned ? 'data-pinned="true"' : ''} ${opened.has(item.id) ? 'open' : ''}>
            <summary>
              <label class="memo-batch-check" data-focus-batch-check ${selecting ? '' : 'hidden'}><input type="checkbox" data-focus-select-batch="${esc(item.id)}" aria-label="选择重点批次 ${esc(item.title)}" ${selected.has(item.id) ? 'checked' : ''}></label>
              <span class="memo-batch-title">${num}</span>
              <span class="memo-tag">${item.pinned ? '置顶' : '重点'}</span>
              <strong>${esc(item.title)}</strong>
              <small class="memo-batch-range">${esc(rangeText)}</small>
            </summary>
            ${focusDetailBodyHTML(item)}
          </details>`;
        }).join('');
      }
      for (const lbl of container.querySelectorAll('[data-focus-batch-check]')) {
        lbl.addEventListener('click', e => e.stopPropagation());
      }
      for (const cb of container.querySelectorAll('[data-focus-select-batch]')) {
        cb.addEventListener('click', e => e.stopPropagation());
        cb.addEventListener('change', () => {
          if (cb.checked) selected.add(cb.dataset.focusSelectBatch);
          else selected.delete(cb.dataset.focusSelectBatch);
          syncSelectionUI();
        });
      }
    }

    const pager = $('[data-focus-pager]');
    if (pager) {
      pager.hidden = pages <= 1;
      $('[data-focus-page-info]').textContent = `${currentPage} / ${pages}`;
      $('[data-focus-prev]').disabled = currentPage <= 1;
      $('[data-focus-next]').disabled = currentPage >= pages;
    }
    syncSelectionUI();
  }

  $('[data-action="focus-run"]')?.addEventListener('click', event => void run(async () => {
    const startRaw = $('[data-focus-start]').value.trim();
    const endRaw = $('[data-focus-end]').value.trim();
    const topic = $('[data-focus-topic]').value.trim();
    const pinned = $('[data-focus-pin]').checked;
    await app.runFocusSummary({
      ...(startRaw !== '' ? { startIndex: Number(startRaw) } : {}),
      ...(endRaw !== '' ? { endIndex: Number(endRaw) } : {}),
      topic,
      pinned,
    });
    $('[data-focus-topic]').value = '';
  }, { name: 'focus-run', button: event.currentTarget }));

  $('[data-focus-batch-search]')?.addEventListener('input', () => { currentPage = 1; renderList(); });
  $('[data-focus-batch-status]')?.addEventListener('change', () => { currentPage = 1; selected.clear(); renderList(); });
  $('[data-focus-prev]')?.addEventListener('click', () => { currentPage--; renderList(); });
  $('[data-focus-next]')?.addEventListener('click', () => { currentPage++; renderList(); });

  $('[data-focus-select-toggle]')?.addEventListener('click', () => {
    selecting = !selecting;
    if (selecting) {
      for (const row of root.querySelectorAll('details[data-focus-batch-id][open]')) row.open = false;
    } else {
      selected.clear();
    }
    syncSelectionUI();
  });

  $('[data-focus-select-page]')?.addEventListener('click', () => {
    for (const row of root.querySelectorAll('[data-focus-batch-id]')) {
      selected.add(row.dataset.focusBatchId);
    }
    syncSelectionUI();
  });

  $('[data-focus-clear-selection]')?.addEventListener('click', () => {
    selected.clear();
    syncSelectionUI();
  });

  $('[data-focus-batch-details]')?.addEventListener('click', () => {
    const id = [...selected][0];
    const item = latestList.find(x => x.id === id);
    const detailBox = $('[data-focus-selection-detail]');
    if (!item || !detailBox) return;
    detailBox.innerHTML = `<strong>${esc(item.title)}</strong>${focusDetailBodyHTML(item)}`;
    detailBox.hidden = false;
    detailBox.scrollIntoView?.({ block: 'nearest' });
  });

  $('[data-focus-bulk="regenerate"]')?.addEventListener('click', event => void run(async () => {
    const rows = latestList.filter(x => selected.has(x.id) && Number.isInteger(x.startIndex) && Number.isInteger(x.endIndex));
    if (!rows.length) return;
    if (await host.confirm?.(`重新生成所选 ${rows.length} 批重点事件？`) !== true) return;
    for (const item of rows) {
      await app.runFocusSummary({
        startIndex: item.startIndex,
        endIndex: item.endIndex,
        topic: item.topic ?? '',
        pinned: Boolean(item.pinned),
        replaceId: item.id,
      });
    }
    selected.clear();
    syncSelectionUI();
  }, { name: 'focus-run', button: event.currentTarget }));

  $('[data-focus-bulk="delete"]')?.addEventListener('click', event => void run(async () => {
    const ids = [...selected];
    if (!ids.length) return;
    if (await host.confirm?.(`删除所选 ${ids.length} 批重点事件？`) !== true) return;
    for (const id of ids) await app.deleteFocusArchive(id);
    selected.clear();
    syncSelectionUI();
  }, { name: 'focus-delete', button: event.currentTarget }));

  root.addEventListener('click', event => {
    const btn = event.target.closest?.('button');
    if (!btn) return;
    if (btn.dataset.focusPinId) {
      void run(() => app.togglePinFocusArchive(btn.dataset.focusPinId), { name: 'focus-pin', button: btn });
      return;
    }
    if (btn.dataset.focusRegenId) {
      const item = latestList.find(x => x.id === btn.dataset.focusRegenId);
      if (!item) return;
      void run(() => app.runFocusSummary({
        startIndex: item.startIndex,
        endIndex: item.endIndex,
        topic: item.topic ?? '',
        pinned: Boolean(item.pinned),
        replaceId: item.id,
      }), { name: 'focus-run', button: btn });
      return;
    }
    if (btn.dataset.focusDeleteId) {
      void run(async () => {
        if (await host.confirm?.('确认删除这条重点事件？')) await app.deleteFocusArchive(btn.dataset.focusDeleteId);
      }, { name: 'focus-delete', button: btn });
    }
  });

  function paint(s) {
    const list = Array.isArray(s.focusArchives) ? s.focusArchives : [];
    const sig = `${s.focusRevision ?? list.length}|${list.map(x => `${x.id}:${x.updatedAt}:${x.pinned ? 1 : 0}`).join(',')}`;
    if (sig === lastSig) return;
    lastSig = sig;
    latestList = list;
    renderList();
  }

  return { paint, prefillRange };
}
