import { readViewState } from '../src/product-view-scheduling.js';
import { consolidateEvolvingEvents, foldThreads, extractKnownBy, extractInfoGap, threadStateLabel } from '../src/memo2-schema.js';
import { buildEventDirectory } from '../src/memo2-directory.js';
import { narrativeText, recordTitle, sourceFloors } from '../src/product-narrative.js';
import { sha256 } from '../src/utils.js';
import { esc, cleanText, clipText, pagerHTML } from './rpg-ui-helpers.js';

export function mountRpgMemoryTab({ root, app, run, toast, host }) {
  const ui = {
    mode: 'timeline', // 'timeline' | 'directory' | 'threads'
    search: '',
    timelineFilter: 'all',
    dirFilter: 'all',
    threadFilter: 'all',
    page: { timeline: 1, directory: 1, threads: 1 },
    editing: null, // { scope, id, isNew, done, status, memType }
    openDirId: null,
    openThreadId: null,
  };

  let lastDataSig = '';
  let cachedEvents = [];
  let cachedDirectory = [];
  let cachedThreads = [];

  root.innerHTML = `
    <div class="sub-pills" style="justify-content:space-between">
      <div class="sub-pills" data-rpg-mem-subtabs>
        <button type="button" class="s-pill active" data-mm="timeline">时间线</button>
        <button type="button" class="s-pill" data-mm="directory">速查</button>
        <button type="button" class="s-pill" data-mm="threads">伏笔</button>
      </div>
      <button type="button" class="tiny-btn accent" data-rpg-mem-add>新增</button>
    </div>
    <div class="mist-surface rpg-scroll">
      <div style="margin-bottom:9px">
        <input class="glass-search" type="text" data-rpg-mem-search placeholder="搜索事件、人物或标签" />
      </div>
      <div class="sub-pills" data-rpg-mem-filters style="margin-bottom:10px"></div>
      <div data-rpg-mem-list></div>
    </div>`;

  const $ = sel => root.querySelector(sel);

  function normThreadStatus(t) {
    const raw = t.state || t.mutable_progress?.status || t.rawStatus || '';
    const s = raw ? threadStateLabel(raw) : '进行中';
    if (/完结|completed|done|已解决|落幕/i.test(`${raw} ${s}`)) return '已完结';
    if (/取消|cancel|作废|declined/i.test(`${raw} ${s}`)) return '已取消';
    return '进行中';
  }

  function rebuildProjections(s) {
    const cards = s.cards ?? [];
    const evRaw = consolidateEvolvingEvents(cards.filter(c => c.category === 'events'));
    const evFloor = ev => {
      const f = sourceFloors(ev).filter(Number.isInteger);
      return f.length ? Math.max(...f) : 0;
    };
    const evSorted = [...evRaw].sort((a, b) => evFloor(b) - evFloor(a));
    const codeById = new Map();

    cachedEvents = evSorted.map((ev, idx) => {
      const code = 'E' + String(evSorted.length - idx).padStart(2, '0');
      codeById.set(ev.id, code);
      if (ev.eventKey) codeById.set(ev.eventKey, code);
      for (const b of (ev.beats || [])) if (b?.id) codeById.set(b.id, code);

      const status = ev.eventStatus || '已完结';
      const done = status === '已完结' || status === '已取消';
      const time = cleanText([narrativeText(ev.temporal?.occurredAt ?? ev.temporal), ev.location].filter(Boolean).join(' '));
      const floor = cleanText(ev.floorSpanText || (evFloor(ev) ? `${evFloor(ev)} 楼` : ''));
      const body = cleanText(ev.description || ev.recallSummary || '');
      const rawSteps = Array.isArray(ev.evolutionSteps) ? ev.evolutionSteps.map(cleanText).filter(Boolean) : [];
      const steps = (rawSteps.length === 1 && body && (rawSteps[0] === body || rawSteps[0].includes(body.slice(0, 36)) || body.includes(rawSteps[0].slice(0, 36)))) ? [] : rawSteps;
      const knownBy = (ev.knownBy?.length ? ev.knownBy : extractKnownBy(ev)).map(cleanText).filter(Boolean);
      const participants = [...new Set((ev.participants || []).map(cleanText).filter(Boolean))];
      const infoGap = cleanText(ev.infoGap || extractInfoGap(ev) || '');
      const quotes = [...new Set([...(ev.keyDialogues || []), ...(ev.focusDialogues || [])].map(q => typeof q === 'string' ? q : q?.text).map(cleanText).filter(Boolean))];
      const tags = [...new Set([...(ev.searchCues || []), ...(ev.tags || [])].map(cleanText).filter(Boolean))].slice(0, 6);
      return {
        code, id: ev.id, raw: ev, maxFloor: evFloor(ev), status, done,
        title: cleanText(ev.title || recordTitle(ev) || '未命名事件'),
        time: time || floor, floor, body, steps, knownBy, participants,
        infoGap, quote: quotes[0] || '', aftermath: cleanText(ev.aftermath || ''), tags,
      };
    });

    const overrides = s.directoryOverrides ?? {};
    const starred = Array.isArray(s.starredFloors) ? s.starredFloors : [];
    const dirRaw = buildEventDirectory(cards, { overrides, starredFloors: starred });
    cachedDirectory = [...dirRaw]
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.endFloor || 0) - (a.endFloor || 0))
      .map(r => ({
        id: r.id,
        floor: cleanText(r.floorLabel || (r.endFloor ? `${r.endFloor} 楼` : '未标楼层')).replace(/^第\s*/, ''),
        pinned: Boolean(r.pinned),
        hidden: Boolean(r.hidden),
        text: cleanText(r.summary || r.oneLiner || r.title || ''),
      }))
      .filter(r => r.text);

    const thRaw = foldThreads(cards.filter(c => c.category === 'commitmentChanges'));
    const thFloor = t => {
      const f = sourceFloors(t).filter(Number.isInteger);
      return f.length ? Math.max(...f) : (t.mutable_progress?.tick || 0);
    };
    const thSorted = [...thRaw].sort((a, b) => {
      const sa = normThreadStatus(a) === '进行中' ? 0 : 1;
      const sb = normThreadStatus(b) === '进行中' ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return thFloor(b) - thFloor(a);
    });
    cachedThreads = thSorted.map((t, idx) => {
      const code = 'T' + (idx + 1);
      const status = normThreadStatus(t);
      const title = cleanText(t.threadTitle || t.title || recordTitle(t) || '长期伏笔');
      const origin = cleanText(t.immutable_anchor?.origin_text || t.content || t.description || title);
      const latest = cleanText(t.mutable_progress?.delta || t.description || origin);
      const knownBy = [...new Set([...(t.knownBy || []), ...(t.participants || [])].map(cleanText).filter(Boolean))];
      const tFloors = sourceFloors(t).filter(Number.isInteger);
      const tMin = tFloors.length ? Math.min(...tFloors) : 0;
      const tMax = tFloors.length ? Math.max(...tFloors) : 0;
      const linkedSet = new Set();
      for (const ref of [t.eventRef, t.sourceEventId, ...(t.eventRefs || [])].filter(Boolean)) {
        if (codeById.has(ref)) linkedSet.add(codeById.get(ref));
      }
      if (linkedSet.size < 3 && tMax > 0) {
        const scored = cachedEvents.map(ev => {
          const dist = Math.min(Math.abs(ev.maxFloor - tMax), Math.abs(ev.maxFloor - tMin));
          const overlap = knownBy.filter(k => ev.participants.includes(k) || ev.knownBy.includes(k)).length;
          const titleHit = title.slice(0, 4) && (ev.title.includes(title.slice(0, 4)) || ev.body.includes(title.slice(0, 4))) ? 1 : 0;
          return { ev, score: titleHit * 100 + (dist <= 30 ? (35 - dist) : 0) + overlap * 6 };
        }).filter(x => x.score >= 16).sort((a, b) => b.score - a.score);
        for (const sItem of scored) {
          if (linkedSet.size >= 3) break;
          linkedSet.add(sItem.ev.code);
        }
      }
      const linkedEvents = [...linkedSet].map(c => cachedEvents.find(ev => ev.code === c)).filter(Boolean);
      return { code, id: t.id, raw: t, status, title, origin, latest, knownBy, linkedEvents };
    });
  }

  function memFootHTML(isNew) {
    return `
      <div class="inline-foot">
        <div class="inline-foot-l">${!isNew ? `<button type="button" class="inline-link-btn del" data-mem-ed-del>删除</button>` : ''}</div>
        <div class="inline-foot-r">
          <button type="button" class="inline-link-btn" data-mem-ed-cancel>取消</button>
          <button type="button" class="inline-save-btn" data-mem-ed-save>保存</button>
        </div>
      </div>`;
  }

  function renderList() {
    const filterBar = $('[data-rpg-mem-filters]');
    const hostEl = $('[data-rpg-mem-list]');
    const ed = ui.editing;
    const q = ui.search.trim().toLocaleLowerCase();
    const emptyTip = `<div style="padding:26px 8px;text-align:center;font-size:12px;color:#7e98b4">暂无匹配记录</div>`;

    const paginate = (list, key, size) => {
      const totalPages = Math.max(1, Math.ceil(list.length / size));
      const cur = Math.min(totalPages, Math.max(1, ui.page[key] || 1));
      ui.page[key] = cur;
      return {
        slice: list.slice((cur - 1) * size, cur * size),
        bar: pagerHTML({ page: cur, totalPages, totalItems: list.length, scope: key }),
      };
    };

    if (ui.mode === 'timeline') {
      filterBar.innerHTML = [['all', '全部'], ['active', '进行中'], ['completed', '已完结']].map(([k, l]) =>
        `<button type="button" class="s-pill ${ui.timelineFilter === k ? 'active' : ''}" data-mem-filter="${k}">${l}</button>`
      ).join('');
      const rows = cachedEvents.filter(ev =>
        (ui.timelineFilter === 'all' || (ui.timelineFilter === 'active' ? !ev.done : ev.done)) &&
        (!q || `${ev.code} ${ev.title} ${ev.body} ${ev.participants.join(' ')} ${ev.knownBy.join(' ')} ${ev.tags.join(' ')}`.toLocaleLowerCase().includes(q))
      );
      const { slice, bar } = paginate(rows, 'timeline', 8);

      const evEditor = (ev, isNew) => `
        <div class="clue-card is-editing">
          ${isNew ? `<div class="new-type-row">${[['event', '事件'], ['thread', '伏笔'], ['fact', '属性'], ['relationship', '关系']].map(([k, t]) => `<button type="button" class="new-type-pill ${(ed.memType || 'event') === k ? 'active' : ''}" data-mem-new-type="${k}">${t}</button>`).join('')}</div>` : ''}
          <input class="inline-title" data-mem-title value="${esc(ev?.title || '')}" placeholder="标题" />
          <textarea class="inline-body" data-mem-body rows="4" placeholder="输入记忆经过或详情" style="margin-bottom:7px">${esc(ev?.body || '')}</textarea>
          <div class="inline-meta-row">
            <div class="inline-chip-in"><span>人物</span><input data-mem-people value="${esc(ev ? ev.participants.join('、') : '')}" placeholder="涉及人物（顿号分隔）" /></div>
            <div class="inline-chip-in"><span>标签</span><input data-mem-tags value="${esc(ev ? ev.tags.join('、') : '')}" placeholder="线索标签（选填）" /></div>
          </div>
          ${memFootHTML(isNew)}
        </div>`;

      hostEl.innerHTML = `
        <div class="entry-list">
          ${ed?.scope === 'event' && ed.isNew ? evEditor(null, true) : ''}
          ${slice.length ? slice.map(ev => ed?.scope === 'event' && ed.id === ev.id ? evEditor(ev, false) : `
            <div class="clue-card ${ev.done ? 'done' : ''}" data-open-ev-edit="${esc(ev.id)}">
              <div class="clue-meta">
                <div style="display:flex;align-items:center;gap:7px;min-width:0">
                  <span class="code-id">${esc(ev.code)}</span>
                  <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(ev.time)}</span>
                </div>
                <span class="clue-tag ${ev.done ? 'mint' : 'ice'}">${esc(ev.status)}</span>
              </div>
              <strong>${esc(ev.title)}</strong>
              ${ev.steps.length ? `<div class="evo-list">${ev.steps.map(st => {
                const idx = st.indexOf('：');
                return idx > 0 && idx < 16
                  ? `<div class="evo-step"><b>${esc(st.slice(0, idx))}</b>${esc(st.slice(idx + 1))}</div>`
                  : `<div class="evo-step">${esc(st)}</div>`;
              }).join('')}</div>` : ''}
              ${ev.body ? `<p>${esc(ev.body)}</p>` : ''}
              ${(ev.knownBy.length || ev.infoGap) ? `<div style="font-size:11px;color:#8ccbe0;margin-bottom:5px">知情：${esc(ev.knownBy.join('、') || '未注明')}${ev.infoGap ? `　信息差：${esc(ev.infoGap)}` : ''}</div>` : ''}
              ${ev.quote ? `<div style="font-size:11px;color:#c2d4e8;margin-bottom:5px;padding-left:8px;border-left:2px solid rgba(142,230,248,.30)">${esc(ev.quote)}</div>` : ''}
              ${ev.aftermath ? `<div class="aftermath-line"><b>后续：</b>${esc(ev.aftermath)}</div>` : ''}
              ${ev.tags.length ? `<div class="clue-tags">${ev.tags.map(t => `<span class="clue-tag">${esc(t)}</span>`).join('')}</div>` : ''}
            </div>`).join('') : emptyTip}
        </div>${bar}`;
      return;
    }

    if (ui.mode === 'directory') {
      filterBar.innerHTML = [['all', '全部'], ['pinned', '置顶'], ['hidden', '已隐藏']].map(([k, l]) =>
        `<button type="button" class="s-pill ${ui.dirFilter === k ? 'active' : ''}" data-mem-filter="${k}">${l}</button>`
      ).join('');
      const rows = cachedDirectory.filter(r =>
        (ui.dirFilter === 'all' ? !r.hidden : ui.dirFilter === 'pinned' ? r.pinned : r.hidden) &&
        (!q || `${r.floor} ${r.text}`.toLocaleLowerCase().includes(q))
      );
      const { slice, bar } = paginate(rows, 'directory', 12);
      const dirEditor = r => `
        <div class="clue-card is-editing">
          <textarea class="inline-body" data-mem-body rows="2" placeholder="输入给 AI 速查的一句话摘要" style="margin-bottom:7px">${esc(r?.text || '')}</textarea>
          ${memFootHTML(true)}
        </div>`;

      hostEl.innerHTML = `
        <div class="dir-grid">
          ${slice.length ? slice.map(r => {
            if (ed?.scope === 'dir' && ed.id === r.id) return dirEditor(r);
            const isOpen = ui.openDirId === r.id;
            return `
              <div class="dir-card ${r.pinned ? 'pinned' : ''} ${r.hidden ? 'muted' : ''} ${isOpen ? 'open' : ''}" data-toggle-dir="${esc(r.id)}">
                <div class="dir-top">
                  <span class="dir-floor">${esc(r.floor)}</span>
                  <button type="button" class="dir-star ${r.pinned ? 'on' : ''}" data-dir-pin="${esc(r.id)}" data-cur-pin="${r.pinned ? '1' : '0'}" title="${r.pinned ? '取消置顶' : '置顶'}">${r.pinned ? '★' : '☆'}</button>
                </div>
                <div class="dir-text">${esc(r.text)}</div>
                ${isOpen ? `
                  <div class="action-strip" style="margin-top:4px" data-stop-card>
                    <button type="button" class="rpg-btn sm primary" data-dir-edit="${esc(r.id)}">编辑</button>
                    <button type="button" class="rpg-btn sm" data-dir-pin="${esc(r.id)}" data-cur-pin="${r.pinned ? '1' : '0'}">${r.pinned ? '取消置顶' : '置顶'}</button>
                    <button type="button" class="rpg-btn sm" data-dir-hide="${esc(r.id)}" data-cur-hide="${r.hidden ? '1' : '0'}">${r.hidden ? '恢复' : '隐藏'}</button>
                    <button type="button" class="rpg-btn sm" data-dir-reset="${esc(r.id)}">重置</button>
                  </div>` : ''}
              </div>`;
          }).join('') : `<div style="grid-column:1/-1">${emptyTip}</div>`}
        </div>${bar}`;
      return;
    }

    // threads
    filterBar.innerHTML = [['all', '全部'], ['active', '进行中'], ['done', '完结 / 取消']].map(([k, l]) =>
      `<button type="button" class="s-pill ${ui.threadFilter === k ? 'active' : ''}" data-mem-filter="${k}">${l}</button>`
    ).join('');
    const rows = cachedThreads.filter(t =>
      (ui.threadFilter === 'all' ? true : ui.threadFilter === 'active' ? t.status === '进行中' : t.status !== '进行中') &&
      (!q || `${t.code} ${t.title} ${t.origin} ${t.latest} ${t.knownBy.join(' ')}`.toLocaleLowerCase().includes(q))
    );
    const { slice, bar } = paginate(rows, 'threads', 10);
    const thEditor = (t, isNew) => `
      <div class="clue-card is-editing">
        <input class="inline-title" data-mem-title value="${esc(t?.title || '')}" placeholder="伏笔或约定标题" />
        <textarea class="inline-body" data-mem-body rows="3" placeholder="最新动向或详情" style="margin-bottom:7px">${esc(t?.latest || '')}</textarea>
        <div class="inline-meta-row">
          <div class="inline-chip-in"><span>知情人</span><input data-mem-people value="${esc(t ? t.knownBy.join('、') : '')}" placeholder="主角、相关人物" /></div>
        </div>
        ${memFootHTML(isNew)}
      </div>`;

    hostEl.innerHTML = `
      <div class="quest-grid">
        ${ed?.scope === 'thread' && ed.isNew ? thEditor(null, true) : ''}
        ${slice.length ? slice.map(t => {
          if (ed?.scope === 'thread' && ed.id === t.id) return thEditor(t, false);
          const isOpen = ui.openThreadId === t.id;
          const cardCls = t.status === '已完结' ? 'done' : t.status === '已取消' ? 'muted' : '';
          return `
            <div class="quest-card ${cardCls} ${isOpen ? 'open' : ''}" data-toggle-thread="${esc(t.id)}">
              <div class="quest-head">
                <span class="code-id ${t.status === '已完结' ? '' : 'amber'}">${esc(t.code)}</span>
                <span class="clue-tag ${t.status === '进行中' ? 'amber' : t.status === '已完结' ? 'mint' : ''}">${esc(t.status)}</span>
              </div>
              <div class="quest-title">${esc(t.title)}</div>
              ${!isOpen ? `
                <div class="quest-teaser">${esc(t.latest)}</div>
                <div class="quest-foot">
                  <div class="quest-actors">${t.knownBy.slice(0, 2).map(n => `<span class="quest-actor">${esc(n)}</span>`).join('')}</div>
                  ${t.linkedEvents.length ? `<span class="quest-links-badge">${t.linkedEvents.length} 关联</span>` : ''}
                </div>` : `
                <div class="quest-dossier" data-stop-card>
                  <div class="quest-kv"><b>最初起因</b>${esc(t.origin)}</div>
                  <div class="quest-kv"><b>最新动向</b>${esc(t.latest)}</div>
                  ${t.knownBy.length ? `<div class="quest-kv"><b>知情人物</b><div class="quest-actors" style="margin-top:4px">${t.knownBy.map(n => `<span class="quest-actor">${esc(n)}</span>`).join('')}</div></div>` : ''}
                  ${t.linkedEvents.length ? `
                    <div class="quest-linked-list">
                      <div style="font-size:10px;font-weight:700;color:#86c8e0;letter-spacing:.04em">关联事件</div>
                      ${t.linkedEvents.map(ev => `
                        <div class="quest-linked-ev">
                          <span class="code-id">${esc(ev.code)}</span>
                          <div style="min-width:0">
                            <strong>${esc(ev.title)}</strong>
                            <div>${esc(clipText(`${ev.time}  ${ev.body}`, 110))}</div>
                          </div>
                        </div>`).join('')}
                    </div>` : ''}
                  <div class="action-strip" style="margin-top:2px">
                    <button type="button" class="rpg-btn sm primary" data-thread-edit="${esc(t.id)}">编辑</button>
                    ${t.status === '进行中'
                      ? `<button type="button" class="rpg-btn sm" data-thread-status="${esc(t.id)}" data-next-status="completed">标记完结</button><button type="button" class="rpg-btn sm" data-thread-status="${esc(t.id)}" data-next-status="canceled">标记取消</button>`
                      : `<button type="button" class="rpg-btn sm" data-thread-status="${esc(t.id)}" data-next-status="in_progress">恢复进行中</button>`}
                  </div>
                </div>`}
            </div>`;
        }).join('') : `<div style="grid-column:1/-1">${emptyTip}</div>`}
      </div>${bar}`;
  }

  function paint(s, force = false) {
    const sig = `${JSON.stringify(s.core?.scope ?? null)}|${s.cardRevision ?? 0}|${s.directoryRevision ?? 0}|${s.starRevision ?? 0}`;
    if (force || sig !== lastDataSig) {
      lastDataSig = sig;
      rebuildProjections(s);
    }
    renderList();
  }

  root.addEventListener('input', event => {
    const inp = event.target.closest?.('[data-rpg-mem-search]');
    if (inp) {
      ui.search = inp.value;
      ui.page[ui.mode] = 1;
      renderList();
    }
  });

  root.addEventListener('click', event => {
    const target = event.target.closest?.('button, [data-open-ev-edit], [data-toggle-dir], [data-toggle-thread]');
    if (!target) return;

    if (target.dataset.mm) {
      ui.mode = target.dataset.mm;
      ui.editing = null;
      ui.openDirId = null;
      ui.openThreadId = null;
      ui.search = '';
      const searchEl = $('[data-rpg-mem-search]');
      if (searchEl) {
        searchEl.value = '';
        searchEl.placeholder = ({ timeline: '搜索事件、人物或标签', directory: '搜索速查摘要', threads: '搜索伏笔、线索或知情人' })[ui.mode];
      }
      for (const b of root.querySelectorAll('[data-mm]')) b.classList.toggle('active', b.dataset.mm === ui.mode);
      renderList();
      return;
    }

    if (target.hasAttribute('data-rpg-mem-add')) {
      if (ui.mode === 'threads') ui.editing = { scope: 'thread', id: 'new', isNew: true };
      else {
        if (ui.mode !== 'timeline') {
          ui.mode = 'timeline';
          for (const b of root.querySelectorAll('[data-mm]')) b.classList.toggle('active', b.dataset.mm === 'timeline');
        }
        ui.editing = { scope: 'event', id: 'new', isNew: true, memType: 'event' };
      }
      renderList();
      root.querySelector('.is-editing input, .is-editing textarea')?.focus({ preventScroll: true });
      return;
    }

    if (target.dataset.memFilter) {
      if (ui.mode === 'timeline') ui.timelineFilter = target.dataset.memFilter;
      else if (ui.mode === 'directory') ui.dirFilter = target.dataset.memFilter;
      else ui.threadFilter = target.dataset.memFilter;
      ui.page[ui.mode] = 1;
      renderList();
      return;
    }

    if (target.dataset.pagerScope) {
      const k = target.dataset.pagerScope;
      ui.page[k] = Math.max(1, (ui.page[k] || 1) + Number(target.dataset.pagerDir || 0));
      renderList();
      return;
    }

    if (target.dataset.memNewType && ui.editing) {
      ui.editing.memType = target.dataset.memNewType;
      renderList();
      return;
    }

    if (target.dataset.openEvEdit && !event.target.closest?.('.is-editing')) {
      ui.editing = { scope: 'event', id: target.dataset.openEvEdit, isNew: false };
      renderList();
      root.querySelector('.is-editing input, .is-editing textarea')?.focus({ preventScroll: true });
      return;
    }

    if (target.dataset.dirPin) {
      event.stopPropagation();
      const id = target.dataset.dirPin;
      const next = target.dataset.curPin !== '1';
      void run(async () => { await app.saveDirectoryOverride(id, { pinned: next }); toast(next ? '已置顶' : '已取消置顶'); }, { name: 'directory-save', button: target });
      return;
    }

    if (target.dataset.dirHide) {
      event.stopPropagation();
      const id = target.dataset.dirHide;
      const next = target.dataset.curHide !== '1';
      void run(async () => { await app.saveDirectoryOverride(id, { hidden: next }); toast(next ? '已隐藏速查条目' : '已恢复速查条目'); }, { name: 'directory-save', button: target });
      return;
    }

    if (target.dataset.dirReset) {
      event.stopPropagation();
      void run(async () => { await app.saveDirectoryOverride(target.dataset.dirReset, { reset: true }); toast('已恢复默认摘要'); }, { name: 'directory-save', button: target });
      return;
    }

    if (target.dataset.dirEdit) {
      event.stopPropagation();
      ui.openDirId = null;
      ui.editing = { scope: 'dir', id: target.dataset.dirEdit, isNew: false };
      renderList();
      root.querySelector('.is-editing textarea')?.focus({ preventScroll: true });
      return;
    }

    if (target.dataset.toggleDir && !event.target.closest?.('[data-stop-card]')) {
      const id = target.dataset.toggleDir;
      ui.openDirId = ui.openDirId === id ? null : id;
      renderList();
      return;
    }

    if (target.dataset.threadStatus) {
      event.stopPropagation();
      const id = target.dataset.threadStatus, nextStatus = target.dataset.nextStatus;
      void run(async () => {
        await app.updateThreadStatus(id, nextStatus);
        paint(readViewState(app), true);
        toast('伏笔状态已更新');
      }, { name: 'thread-status', button: target });
      return;
    }

    if (target.dataset.threadEdit) {
      event.stopPropagation();
      ui.editing = { scope: 'thread', id: target.dataset.threadEdit, isNew: false };
      renderList();
      root.querySelector('.is-editing input, .is-editing textarea')?.focus({ preventScroll: true });
      return;
    }

    if (target.dataset.toggleThread && !event.target.closest?.('[data-stop-card]')) {
      const id = target.dataset.toggleThread;
      ui.openThreadId = ui.openThreadId === id ? null : id;
      renderList();
      return;
    }

    if (target.hasAttribute('data-mem-ed-cancel')) {
      ui.editing = null;
      renderList();
      return;
    }

    if (target.hasAttribute('data-mem-ed-del') && ui.editing && !ui.editing.isNew) {
      const id = ui.editing.id;
      void run(async () => {
        if (await host.confirm?.('删除这条记忆？可从回收站恢复。') !== true) return;
        await app.deleteRecord(id);
        ui.editing = null;
        paint(readViewState(app), true);
        toast('已删除');
      }, { name: 'deleteRecord', button: target });
      return;
    }

    if (target.hasAttribute('data-mem-ed-save') && ui.editing) {
      const ed = ui.editing;
      const title = (root.querySelector('[data-mem-title]')?.value || '').trim();
      const body = (root.querySelector('[data-mem-body]')?.value || '').trim();
      const people = (root.querySelector('[data-mem-people]')?.value || '').trim();
      const tagsRaw = (root.querySelector('[data-mem-tags]')?.value || '').trim();
      void run(async () => {
        if (ed.scope === 'dir') {
          if (!body) throw new Error('摘要不能为空');
          await app.saveDirectoryOverride(ed.id, { summary: body });
        } else if (ed.isNew) {
          if (!body && !title) throw new Error('请填写记忆内容');
          const kind = (ed.scope === 'thread' || ed.memType === 'thread') ? 'thread' : 'event';
          if (typeof app.quickAddMemory === 'function') {
            await app.quickAddMemory({ kind, title, text: body || title, people, subject: people.split(/[、,，\s]+/)[0] || '', tags: tagsRaw });
          } else {
            await app.remember(body || title, people, { category: kind === 'thread' ? 'commitmentChanges' : 'events', title });
          }
        } else {
          if (!body) throw new Error('内容不能为空');
          const card = (readViewState(app).cards || []).find(c => c.id === ed.id);
          await app.editRecord(ed.id, body, {
            ...(card ? { expected: sha256(card) } : {}),
            ...(title ? { title } : {}),
            ...(tagsRaw ? { tags: tagsRaw.split(/[、,，\s]+/).filter(Boolean) } : {}),
          });
        }
        ui.editing = null;
        paint(readViewState(app), true);
        toast('已保存');
      }, { name: 'remember', button: target });
    }
  });

  return {
    paint,
    editRecord(id) {
      ui.mode = 'timeline';
      ui.editing = { scope: 'event', id, isNew: false };
      for (const b of root.querySelectorAll('[data-mm]')) b.classList.toggle('active', b.dataset.mm === 'timeline');
      renderList();
    },
    focusSearch() { $('[data-rpg-mem-search]')?.focus(); },
    dispose() {},
  };
}
