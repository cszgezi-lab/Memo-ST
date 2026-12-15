/**
 * Event-Centric Story Timeline (with overwriting evolution chains & explicit KnownBy),
 * Event Quick-Reference Directory (`速查`), and Long Threads Pool (`长期伏笔`).
 * Zero "大总结/小总结" slicing, zero star-icon clutter, O(1) revision dirty checks.
 */

import { esc } from '../src/product-settings-ui.js';
import { foldThreads } from '../src/memo2-schema.js';
import { readViewState } from '../src/product-view-scheduling.js';
import { patchMemoryList, memoryActions, plainMemory } from './product-quick-memory.js';
import { sourceFloors, narrativeText, recordTitle } from '../src/product-narrative.js';
import {
  consolidateEvolvingEvents,
  extractKnownBy,
  extractInfoGap,
  isTerminalThreadState,
  threadStateLabel,
} from '../src/memo2-schema.js';
import { foldName } from '../src/persona-identity.js';
import { buildEventDirectory } from '../src/memo2-directory.js';

export function eventMemoryHTML(ev, open = false) {
  const time = narrativeText(ev.temporal?.occurredAt ?? ev.temporal) || '';
  const known = ev.knownBy?.length ? ev.knownBy : extractKnownBy(ev);
  const gap = ev.infoGap || extractInfoGap(ev);
  const cues = [...new Set([...(ev.searchCues ?? []), ...(ev.tags ?? [])].map(c => plainMemory(c)).filter(Boolean))].slice(0, 6);
  const quotes = [...new Set([...(ev.keyDialogues ?? []), ...(ev.focusDialogues ?? [])].map(q => typeof q === 'string' ? q : q?.text).map(q => plainMemory(q)).filter(Boolean))];
  const people = [...new Set(ev.participants ?? [])];
  const evidence = ev.floorSpanText || '';
  const evolutionSteps = Array.isArray(ev.evolutionSteps) ? ev.evolutionSteps.map(s => plainMemory(s)).filter(Boolean) : [];
  const evolution = evolutionSteps.length
    ? '<div class="memo-event-evolution"><strong>演变过程</strong><ul class="memo-evolution-list">' + evolutionSteps.map(step => '<li>' + esc(step) + '</li>').join('') + '</ul></div>'
    : '';
  const dialogues = quotes.length
    ? '<div class="memo-focus-quotes"><strong>关键原话</strong>' + quotes.map(d => '<p>「' + esc(d) + '」</p>').join('') + '</div>'
    : '';
  const metaParts = [
    time,
    ev.location ? plainMemory(ev.location) : '',
    evidence ? '依据：' + evidence : '',
    ev.revisionCount > 1 ? '演进 ' + ev.revisionCount + ' 次' : '',
  ].filter(Boolean);
  const beats = ev.beats?.length > 1 ? ev.beats : [ev];
  const body = beats.length > 1
    ? beats.map(row => '<div class="memo-memory-beat" data-memory-id="' + esc(row.id) + '"><div class="memo-narrative memo-macro-summary">' + esc(plainMemory(row.description || row.recallSummary)) + '</div>'
        + (row.isFocusArchive || row.readonly ? '' : memoryActions(row.id)) + '</div>').join('')
    : '<div class="memo-memory-beat" data-memory-id="' + esc(ev.id) + '"><div class="memo-narrative memo-macro-summary">' + esc(plainMemory(ev.description || ev.recallSummary)) + '</div>'
        + (ev.isFocusArchive || ev.readonly ? '' : memoryActions(ev.id)) + '</div>';
  return '<details class="memo-card memo-event-card memo-memory-card" data-memory-id="' + esc(ev.eventKey || ev.id) + '"'
    + (ev.isFocusEvent ? ' data-focus-event="true"' : '') + (ev.pinned ? ' data-pinned="true"' : '') + (open ? ' open' : '') + '>'
    + '<summary>'
    + '<div class="memo-event-head">'
    + (ev.user_authored ? '<span class="memo-tag">手记</span>' : '')
    + (ev.isFocusEvent ? '<span class="memo-tag">' + (ev.pinned ? '置顶重点' : '重点') + '</span>' : '')
    + '<span class="memo-tag">' + esc(ev.eventStatus || '进行中') + '</span>'
    + '<strong>' + esc(plainMemory(ev.title || recordTitle(ev))) + '</strong>'
    + '</div>'
    + '<div class="memo-event-known-line"><strong>知情人：</strong>' + esc(known.length ? known.join('、') : '未注明')
    + (gap ? ' · <strong>信息差：</strong>' + esc(plainMemory(gap)) : '') + '</div>'
    + (metaParts.length ? '<small>' + esc(metaParts.join(' · ')) + '</small>' : '')
    + '</summary>'
    + '<div class="memo-macro-body">'
    + (people.length ? '<p class="memo-help"><strong>参与人：</strong>' + esc(people.join('、')) + '</p>' : '')
    + evolution
    + body
    + dialogues
    + (ev.aftermath ? '<p class="memo-help"><strong>后续影响：</strong>' + esc(plainMemory(ev.aftermath)) + '</p>' : '')
    + (cues.length ? '<div class="memo-chip-row">' + cues.map(t => '<span class="memo-chip">' + esc(t) + '</span>').join('') + '</div>' : '')
    + '</div>'
    + '</details>';
}

function followMemory(app, paint, listeners, category) {
  const off=app.subscribeMemoryPatch?.(patch=>{
    if (!patch?.categories?.length || patch.categories.includes(category)) paint(readViewState(app));
  });
  return { paint, dispose() { off?.(); for(const [el,type,fn] of listeners)el.removeEventListener(type,fn); } };
}

function listenMemory(listeners) {
  return (el,type,fn)=>{
    if (!el) return;
    el.addEventListener(type,fn);
    listeners.push([el,type,fn]);
  };
}

export function memo2TimelineHTML() {
  return `<section class="memo-timeline-panel" data-memo2-timeline>
    <div class="memo-top">
      <h4>事件时间线</h4>
      <span class="memo-help" data-timeline-stats>0 条事件</span>
    </div>
    <div class="memo-directory-toolbar">
      <input type="search" data-timeline-search placeholder="搜索事件、知情人、线索或人物…" aria-label="搜索事件时间线">
      <div class="memo-record-tabs" role="tablist" aria-label="事件筛选">
        <button type="button" data-timeline-filter="all" class="active" aria-selected="true">全部</button>
        <button type="button" data-timeline-filter="active" aria-selected="false">进行中</button>
        <button type="button" data-timeline-filter="completed" aria-selected="false">已完结</button>
      </div>
    </div>
    <div class="memo-timeline-list" data-timeline-list></div>
    <div class="memo-actions memo-batch-pagination" data-timeline-pager hidden>
      <button type="button" data-timeline-prev>上一页</button>
      <span data-timeline-page-info>1 / 1</span>
      <button type="button" data-timeline-next>下一页</button>
    </div>
  </section>`;
}

export function mountMemo2Timeline({ panel, app, run, host } = {}) {
  const root = panel.querySelector?.('[data-memo2-timeline]');
  if (!root) return { paint() {} };
  const $ = s => root.querySelector?.(s);
  let lastRev = null, lastQuery = '', filter = 'all', page = 1, cachedEvents = [];
  const listeners=[], listen=listenMemory(listeners);
  const PAGE_SIZE = 12;

  function render() {
    const q = ($('[data-timeline-search]')?.value ?? '').trim().toLocaleLowerCase();
    const filtered = cachedEvents
      .filter(ev => {
        if (filter === 'focus') return Boolean(ev.isFocusEvent || ev.isFocusArchive || ev.pinned);
        if (filter === 'completed') return ev.eventStatus === '已完结' || ev.eventStatus === '已取消';
        if (filter === 'active') return ev.eventStatus !== '已完结' && ev.eventStatus !== '已取消';
        return true;
      })
      .filter(ev => {
        if (!q) return true;
        const hay = `${ev.title ?? ''} ${ev.description ?? ''} ${(ev.evolutionSteps ?? []).join(' ')} ${(ev.participants ?? []).join(' ')} ${(ev.knownBy ?? []).join(' ')} ${ev.infoGap ?? ''} ${(ev.searchCues ?? []).join(' ')} ${ev.floorSpanText ?? ''}`.toLocaleLowerCase();
        return hay.includes(q);
      });

    const stats = $('[data-timeline-stats]');
    if (stats) stats.textContent = `${filtered.length} 条事件`;

    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    page = Math.max(1, Math.min(pages, page));
    const slice = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

    const list = $('[data-timeline-list]');
    if (list) {
      patchMemoryList(list, slice.map((ev,idx)=>eventMemoryHTML(ev,idx===0 && page===1)).join('') || '<p class="memo-empty">暂无事件记录</p>');
    }

    const pager = $('[data-timeline-pager]');
    if (pager) {
      pager.hidden = pages <= 1;
      $('[data-timeline-page-info]').textContent = `${page} / ${pages}`;
      $('[data-timeline-prev]').disabled = page <= 1;
      $('[data-timeline-next]').disabled = page >= pages;
    }
  }

  listen($('[data-timeline-search]'),'input', () => { page = 1; render(); });
  listen($('[data-timeline-prev]'),'click', () => { page--; render(); });
  listen($('[data-timeline-next]'),'click', () => { page++; render(); });

  listen(root,'click', event => {
    const fBtn = event.target.closest?.('[data-timeline-filter]');
    if (fBtn) {
      filter = fBtn.dataset.timelineFilter;
      page = 1;
      for (const b of root.querySelectorAll('[data-timeline-filter]')) {
        const on = b.dataset.timelineFilter === filter;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      }
      render();
      return;
    }
  });

  function paint(s) {
    const rev = `${s.cardRevision ?? (s.cards?.length ?? 0)}|${s.focusRevision ?? 0}`;
    const q = ($('[data-timeline-search]')?.value ?? '').trim();
    if (rev === lastRev && q === lastQuery) return;
    if (rev !== lastRev) {
      lastRev = rev;
      cachedEvents = consolidateEvolvingEvents(s.cards ?? [], { includeFocus: true })
        .sort((a, b) => {
          const fa = a.sourceFloors?.length ? Math.max(...a.sourceFloors) : -1;
          const fb = b.sourceFloors?.length ? Math.max(...b.sourceFloors) : -1;
          return Number(!!b.user_authored)-Number(!!a.user_authored) || (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) || (fb - fa) || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        });
    }
    lastQuery = q;
    render();
  }

  return followMemory(app,paint,listeners,'events');
}

export function eventDirectoryHTML() {
  return `<section class="memo-directory-panel" data-event-directory>
    <div class="memo-top">
      <h4>速查</h4>
      <span class="memo-help" data-directory-stats>0 条</span>
    </div>
    <div class="memo-directory-toolbar">
      <input type="search" data-directory-search placeholder="搜索事件、人物、知情人或楼层…" aria-label="搜索速查">
      <div class="memo-record-tabs" role="tablist" aria-label="速查筛选">
        <button type="button" data-directory-filter="all" class="active" aria-selected="true">全部</button>
        <button type="button" data-directory-filter="pinned" aria-selected="false">置顶</button>
        <button type="button" data-directory-filter="hidden" aria-selected="false">已隐藏</button>
      </div>
    </div>
    <div class="memo-directory-list" data-directory-list></div>
    <div class="memo-actions memo-batch-pagination" data-directory-pager hidden>
      <button type="button" data-directory-prev>上一页</button>
      <span data-directory-page-info>1 / 1</span>
      <button type="button" data-directory-next>下一页</button>
    </div>
  </section>`;
}

export function mountEventDirectory({ panel, app, run }) {
  const root = panel.querySelector?.('[data-event-directory]');
  if (!root) return { paint() {} };
  const $ = s => root.querySelector?.(s);
  const listeners=[],listen=listenMemory(listeners);
  let lastRev = null, filter = 'all', page = 1, editingId = null, cachedRows = [];
  const PAGE_SIZE = 18;

  function render() {
    const q = ($('[data-directory-search]')?.value ?? '').trim().toLocaleLowerCase();
    const nonRedundant = cachedRows.filter(r => !r.redundantWithStarRow);
    const activeCount = nonRedundant.filter(r => !r.hidden).length;
    const stats = $('[data-directory-stats]');
    if (stats) stats.textContent = `${activeCount} 条`;

    const filtered = nonRedundant
      .filter(r => {
        if (filter === 'hidden') return r.hidden;
        if (r.hidden) return false;
        if (filter === 'focus') return r.kind === 'focus' || r.starred;
        if (filter === 'pinned') return r.pinned;
        return true;
      })
      .filter(r => {
        if (!q) return true;
        const numQuery = /^\d+$/.test(q) ? Number(q) : null;
        if (numQuery !== null && r.startFloor >= 0 && numQuery >= r.startFloor && numQuery <= r.endFloor) return true;
        const hay = `${r.floorLabel} ${r.time} ${(r.participants ?? []).join(' ')} ${(r.knownBy ?? []).join(' ')} ${r.summary}`.toLocaleLowerCase();
        return hay.includes(q);
      })
      .slice()
      .reverse();

    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    page = Math.max(1, Math.min(pages, page));
    const slice = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

    const list = $('[data-directory-list]');
    if (list) {
      patchMemoryList(list, slice.map(row => {
        const actorText = row.participants?.length ? `${row.participants.join('、')}：` : '';
        const displayLine = row.summary.startsWith(row.participants?.[0] ?? '\0')
          ? row.summary
          : `${actorText}${row.summary}`;
        const knownText = row.knownBy?.length ? row.knownBy.join('、') : (row.participants?.length ? row.participants.join('、') : '');
        const isEditing = editingId === row.id;
        return `<article class="memo-card memo-dir-row" data-memory-id="${esc(row.id)}" data-dir-kind="${esc(row.kind)}" ${row.pinned ? 'data-pinned="true"' : ''}>
          <div class="memo-dir-head">
            ${row.kind === 'focus' ? '<span class="memo-tag">重点</span>' : ''}
            ${row.pinned ? '<span class="memo-tag">置顶</span>' : ''}
            ${row.eventStatus ? `<span class="memo-tag">${esc(row.eventStatus)}</span>` : ''}
            ${row.time ? `<small>${esc(row.time)}</small>` : ''}
          </div>
          <p class="memo-dir-summary">${esc(displayLine)}</p>
          <p class="memo-help memo-dir-meta">
            ${knownText ? `知情人：${esc(knownText)} · ` : ''}依据：${esc(row.floorLabel)}
          </p>
          ${row.kind==='focus' ? '' : isEditing ? `<div class="memo-dir-edit-box">
            <input type="text" maxlength="140" data-dir-edit-input="${esc(row.id)}" value="${esc(row.summary)}" aria-label="编辑速查">
            <div class="memo-actions">
              <button type="button" class="memo-primary" data-dir-save-id="${esc(row.id)}">保存</button>
              <button type="button" data-dir-reset-id="${esc(row.id)}">恢复默认</button>
              <button type="button" data-dir-cancel-edit>取消</button>
            </div>
          </div>` : `<div class="memo-actions">
            <button type="button" data-dir-pin-id="${esc(row.id)}" data-dir-pin-next="${row.pinned ? 'false' : 'true'}">${row.pinned ? '取消置顶' : '置顶'}</button>
            <button type="button" data-dir-edit-id="${esc(row.id)}">编辑</button>
            <button type="button" data-dir-hide-id="${esc(row.id)}" data-dir-hide-next="${row.hidden ? 'false' : 'true'}">${row.hidden ? '取消隐藏' : '隐藏'}</button>
          </div>`}
        </article>`;
      }).join('') || `<p class="memo-empty">${filter === 'hidden' ? '暂无已隐藏条目' : '暂无事件速查'}</p>`);
    }

    const pager = $('[data-directory-pager]');
    if (pager) {
      pager.hidden = pages <= 1;
      $('[data-directory-page-info]').textContent = `${page} / ${pages}`;
      $('[data-directory-prev]').disabled = page <= 1;
      $('[data-directory-next]').disabled = page >= pages;
    }
  }

  listen($('[data-directory-search]'),'input', () => { page = 1; render(); });
  listen($('[data-directory-prev]'),'click', () => { page--; render(); });
  listen($('[data-directory-next]'),'click', () => { page++; render(); });

  listen(root,'click', event => {
    const filterBtn = event.target.closest?.('[data-directory-filter]');
    if (filterBtn) {
      filter = filterBtn.dataset.directoryFilter;
      page = 1;
      for (const b of root.querySelectorAll('[data-directory-filter]')) {
        const on = b.dataset.directoryFilter === filter;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      }
      render();
      return;
    }

    const pinBtn = event.target.closest?.('[data-dir-pin-id]');
    if (pinBtn) {
      const id = pinBtn.dataset.dirPinId;
      const pinned = pinBtn.dataset.dirPinNext === 'true';
      void run(() => app.saveDirectoryOverride(id, { pinned }), { name: 'directory-save', button: pinBtn });
      return;
    }

    const hideBtn = event.target.closest?.('[data-dir-hide-id]');
    if (hideBtn) {
      const id = hideBtn.dataset.dirHideId;
      const hidden = hideBtn.dataset.dirHideNext === 'true';
      void run(() => app.saveDirectoryOverride(id, { hidden }), { name: 'directory-save', button: hideBtn });
      return;
    }

    const editBtn = event.target.closest?.('[data-dir-edit-id]');
    if (editBtn) {
      editingId = editBtn.dataset.dirEditId;
      render();
      return;
    }

    if (event.target.closest?.('[data-dir-cancel-edit]')) {
      editingId = null;
      render();
      return;
    }

    const saveBtn = event.target.closest?.('[data-dir-save-id]');
    if (saveBtn) {
      const id = saveBtn.dataset.dirSaveId;
      const input = root.querySelector(`[data-dir-edit-input="${CSS?.escape ? CSS.escape(id) : id}"]`)
        ?? [...root.querySelectorAll('[data-dir-edit-input]')].find(el => el.dataset.dirEditInput === id);
      const summary = String(input?.value ?? '').trim();
      editingId = null;
      void run(() => app.saveDirectoryOverride(id, { summary }), { name: 'directory-save', button: saveBtn });
      return;
    }

    const resetBtn = event.target.closest?.('[data-dir-reset-id]');
    if (resetBtn) {
      const id = resetBtn.dataset.dirResetId;
      editingId = null;
      void run(() => app.saveDirectoryOverride(id, { reset: true }), { name: 'directory-save', button: resetBtn });
    }
  });

  function paint(s) {
    const rev = `${s.cardRevision ?? (s.cards?.length ?? 0)}|${s.starRevision ?? 0}|${s.directoryRevision ?? 0}|${s.focusRevision ?? 0}`;
    if (rev === lastRev) return;
    lastRev = rev;
    cachedRows = buildEventDirectory(s.cards ?? [], {
      starredFloors: s.starredFloors ?? [],
      overrides: s.directoryOverrides ?? {},
    });
    render();
  }

  return followMemory(app,paint,listeners,'events');
}

export function longThreadsHTML() {
  return `<section class="memo-threads-panel" data-long-threads>
    <div class="memo-top">
      <h4>长期伏笔</h4>
      <span class="memo-help" data-threads-stats>0 条进行中 · 0 条已归档</span>
    </div>
    <div class="memo-record-tabs" role="tablist" aria-label="伏笔状态筛选">
      <button type="button" data-threads-filter="active" class="active" aria-selected="true">进行中</button>
      <button type="button" data-threads-filter="archived" aria-selected="false">已完结 / 取消</button>
      <button type="button" data-threads-filter="all" aria-selected="false">全部</button>
    </div>
    <div class="memo-threads-list" data-threads-list></div>
  </section>`;
}

export function mountLongThreads({ panel, app, run }) {
  const root = panel.querySelector?.('[data-long-threads]');
  if (!root) return { paint() {} };
  const $ = s => root.querySelector?.(s);
  let filter = 'active', lastRev = null, lastFilter = '', cachedThreads = [];

  const listeners=[], listen=listenMemory(listeners);
  function extractThreads(cards) {
    return foldThreads((cards ?? []).filter(c=>c.category==='commitmentChanges')).map(card=>({
      card, title:card.threadTitle || card.title || recordTitle(card), floor:Math.max(-1,...sourceFloors(card)),
    })).sort((a,b)=>Number(!!b.card.user_authored)-Number(!!a.card.user_authored)||b.floor-a.floor);
  }

  function render() {
    const active = cachedThreads.filter(t => !isTerminalThreadState(t.card.state));
    const archived = cachedThreads.filter(t => isTerminalThreadState(t.card.state));
    const stats = $('[data-threads-stats]');
    if (stats) stats.textContent = `${active.length} 条进行中 · ${archived.length} 条已归档`;

    const shown = filter === 'active' ? active : filter === 'archived' ? archived : cachedThreads;
    const list = $('[data-threads-list]');
    if (!list) return;
    patchMemoryList(list, shown.map(({ card, title, floor }) => {
      const terminal = isTerminalThreadState(card.state);
      const known = extractKnownBy(card);
      const participants = card.participants ?? [];
      return `<article data-memory-id="${esc(card.thread_id + ':' + card.epoch)}" class="memo-card memo-thread-row memo-memory-card" data-thread-state="${terminal ? 'archived' : 'active'}">
        <div class="memo-top">
          <strong>${esc(plainMemory(title))}</strong>
          <span class="memo-tag">${esc(threadStateLabel(card.state))}</span>
        </div>
        <p>${esc(plainMemory(card.content ?? card.description ?? ''))}</p>
        <p class="memo-help">
          ${participants.length ? `相关人：${esc(participants.join('、'))} · ` : ''}
          ${known.length ? `知情人：${esc(known.join('、'))}` : ''}
          ${floor >= 0 ? ` · 依据：第 ${floor} 楼` : ''}
        </p>
        ${memoryActions(card.id)}
        <div class="memo-actions">
          ${!terminal ? `<button type="button" data-thread-id="${esc(card.id)}" data-thread-next="completed">标记完结</button><button type="button" data-thread-id="${esc(card.id)}" data-thread-next="canceled">标记取消</button>` : `<button type="button" data-thread-id="${esc(card.id)}" data-thread-next="in_progress">恢复进行中</button>`}
        </div>
      </article>`;
    }).join('') || `<p class="memo-empty">${filter === 'active' ? '当前没有进行中的长期伏笔' : '暂无伏笔记录'}</p>`);
  }

  listen(root,'click', event => {
    const tab = event.target.closest('[data-threads-filter]');
    if (tab) {
      filter = tab.dataset.threadsFilter;
      for (const b of root.querySelectorAll('[data-threads-filter]')) {
        const on = b.dataset.threadsFilter === filter;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      }
      render();
      return;
    }
    const actionBtn = event.target.closest('[data-thread-id][data-thread-next]');
    if (actionBtn) {
      void run(() => app.updateThreadStatus(actionBtn.dataset.threadId, actionBtn.dataset.threadNext), {
        name: 'thread-status',
        button: actionBtn,
      });
    }
  });

  function paint(s) {
    const rev = s.cardRevision ?? (s.cards?.length ?? 0);
    if (rev === lastRev && filter === lastFilter) return;
    if (rev !== lastRev) {
      lastRev = rev;
      cachedThreads = extractThreads(s.cards);
    }
    lastFilter = filter;
    render();
  }

  return followMemory(app,paint,listeners,'commitmentChanges');
}
