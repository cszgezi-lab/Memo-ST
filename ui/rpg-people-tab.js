import { readViewState } from '../src/product-view-scheduling.js';
import { peopleGroups, isMinorPasserby, comparePeopleGroups } from './product-people-view.js';
import { createPersonAvatarStore } from './product-person-avatars.js';
import { factKey, factValue, attributeFieldGroups } from '../src/product-person-profiles.js';
import { personaCasting, characterMemoryWeight } from '../src/persona-casting.js';
import { consolidateEvolvingEvents, foldThreads, extractKnownBy, extractInfoGap, threadStateLabel } from '../src/memo2-schema.js';
import { narrativeText, recordTitle, sourceFloors } from '../src/product-narrative.js';
import { sha256 } from '../src/utils.js';
import {
  esc, SILHOUETTE_FEMALE, SILHOUETTE_MALE, ORBITAL_SVG,
  CAST_OPTIONS, REL_PRESETS, cleanText, clipText, cleanAttrValue,
  shortRelTag, relTone, castShortLabel,
} from './rpg-ui-helpers.js';

const JUNK_ATTR_FIELDS = new Set(['经历脉络', '说话习惯', '类别', '内容', 'kind', 'type', '']);

function keepsakeOrigins(row, cards = []) {
  const byId = new Map((cards || []).map(c => [c.id, c]));
  const hashFor = (id, rec) => {
    const target = rec || byId.get(id);
    return target ? sha256(target) : null;
  };
  if (Array.isArray(row?.origins) && row.origins.length) {
    return row.origins.map(o => ({
      recordId: o.recordId,
      index: o.index ?? null,
      expected: o.expected ?? hashFor(o.recordId, o.record),
    }));
  }
  if (row?.recordId) {
    return [{
      recordId: row.recordId,
      index: row.index ?? null,
      expected: row.expected ?? hashFor(row.recordId, row.record),
    }];
  }
  return [];
}

function pickFieldRecord(fg) {
  if (!fg) return null;
  return Array.isArray(fg.current) ? (fg.current[0] ?? null) : (fg.current ?? null);
}

function allFieldRecords(fg) {
  if (!fg) return [];
  const raw = [
    ...(Array.isArray(fg.current) ? fg.current : (fg.current ? [fg.current] : [])),
    ...(Array.isArray(fg.older) ? fg.older : []),
  ];
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    if (!r || (r.id && seen.has(r.id))) continue;
    if (r.id) seen.add(r.id);
    out.push(r);
  }
  return out;
}

function attrFloorLabel(rec) {
  if (!rec) return '';
  const fl = sourceFloors(rec).filter(Number.isInteger);
  if (fl.length) {
    const min = Math.min(...fl), max = Math.max(...fl);
    return min === max ? `第 ${max} 楼` : `第 ${min}–${max} 楼`;
  }
  if (rec.user_authored || rec.epistemicStatus === 'user_asserted') {
    return Number.isSafeInteger(rec.observed_tick) && rec.observed_tick > 0
      ? `手动补充（约 ${rec.observed_tick} 楼）`
      : '手动补充';
  }
  return '未注明楼层';
}

function latestFactByKey(group, key) {
  const fg = (group.attributeFields || []).find(f => String(f.field || '').trim() === key);
  const fromGroup = pickFieldRecord(fg);
  if (fromGroup) return fromGroup;
  const rows = (group.facts || []).filter(f => String(factKey(f) || '').trim() === key);
  return rows.length ? rows[rows.length - 1] : null;
}

export function mountRpgPeopleTab({ root, app, run, toast, host }) {
  const avatarStore = createPersonAvatarStore({ host });
  const ui = {
    search: '',
    showMobs: false,
    selectedKey: '',
    editing: null, // { scope, id, isNew, record, row, ... }
    expandSec: {}, // `${key}:${secKey}` -> boolean
    secFilter: {}, // `${key}:${secKey}` -> string
    openLinks: {}, // `${key}:${id}` -> boolean
    editLinkId: null,
    personAction: null, // 'merge' | 'delete' | null
    mergeTargetKey: '',
  };

  let lastDataSig = '';
  let lastRenderedSig = '';
  let lastScope = '';
  let cachedGroups = [];
  let cachedEvents = [];
  let cachedThreads = [];
  let cachedEventCodeById = new Map();
  let cachedEventByCode = new Map();
  let cachedThreadByCode = new Map();

  root.innerHTML = `
    <div class="roster-stage">
      <div class="roster-left rpg-scroll">
        <div class="roster-mini-bar">
          <input class="roster-search" type="text" data-rpg-char-search placeholder="搜索人物" />
          <button type="button" class="tiny-btn accent" data-rpg-new-char>新增人物</button>
        </div>
        <div class="char-grid-scroll rpg-scroll"><div class="char-grid" data-rpg-char-grid></div></div>
        <div class="mob-toggle" data-rpg-mob-toggle hidden>
          <span data-rpg-mob-label>路人（0）</span>
          <span data-rpg-mob-arrow>展开</span>
        </div>
        <div class="mob-chips rpg-scroll" data-rpg-mob-list hidden></div>
      </div>
      <div class="mist-surface rpg-scroll" data-rpg-dossier></div>
      <input type="file" accept="image/png,image/jpeg,image/webp" data-rpg-avatar-file hidden />
    </div>`;

  const $ = sel => root.querySelector(sel);

  function rebuildProjections(s) {
    const scopeStr = JSON.stringify(s.core?.scope ?? null);
    if (scopeStr !== lastScope) {
      lastScope = scopeStr;
      ui.selectedKey = '';
      ui.editing = null;
      ui.personAction = null;
      ui.editLinkId = null;
    }
    const cards = s.cards ?? [];
    const groups = [...peopleGroups({
      cards,
      roster: s.roster ?? s.dynamicPersona ?? { version: 1, people: [], castingOverrides: {}, directiveOverrides: {} },
      dictionary: s.dictionary ?? { entries: [] },
      settings: s.settings ?? {},
      starredFloors: Array.isArray(s.starredFloors) ? s.starredFloors : [],
    })].sort(comparePeopleGroups);

    const eventsRaw = consolidateEvolvingEvents(cards.filter(c => c.category === 'events'));
    const evFloor = ev => {
      const f = sourceFloors(ev).filter(Number.isInteger);
      return f.length ? Math.max(...f) : 0;
    };
    const eventsSorted = [...eventsRaw].sort((a, b) => evFloor(b) - evFloor(a));
    const codeById = new Map();
    const byCode = new Map();
    eventsSorted.forEach((ev, idx) => {
      const code = 'E' + String(eventsSorted.length - idx).padStart(2, '0');
      codeById.set(ev.id, code);
      if (ev.eventKey) codeById.set(ev.eventKey, code);
      for (const b of (ev.beats || [])) if (b?.id) codeById.set(b.id, code);
      byCode.set(code, { code, raw: ev });
    });

    const threadsRaw = foldThreads(cards.filter(c => c.category === 'commitmentChanges'));
    const thByCode = new Map();
    threadsRaw.forEach((t, idx) => {
      const code = 'T' + (idx + 1);
      thByCode.set(code, { code, raw: t });
    });

    cachedGroups = groups;
    cachedEvents = eventsSorted;
    cachedThreads = threadsRaw;
    cachedEventCodeById = codeById;
    cachedEventByCode = byCode;
    cachedThreadByCode = thByCode;

    if (!ui.selectedKey || !cachedGroups.some(g => g.key === ui.selectedKey)) {
      const firstMain = cachedGroups.find(g => !isMinorPasserby(g));
      ui.selectedKey = firstMain?.key || cachedGroups[0]?.key || '';
    }
  }

  function avatarHTML(scope, group, isHero = false) {
    let photo = '';
    try { photo = avatarStore.src(scope, group) || ''; } catch { photo = ''; }
    if (photo) {
      return isHero
        ? `<div class="dossier-ghost"><img class="dossier-photo" src="${esc(photo)}" alt="${esc(group.name)}" /></div>`
        : `<img class="char-photo-img" src="${esc(photo)}" alt="${esc(group.name)}" />`;
    }
    const g = personaCasting(group.casting).gender;
    const svg = g === 'female' ? SILHOUETTE_FEMALE : SILHOUETTE_MALE;
    return isHero ? `<div class="dossier-ghost">${svg}</div>` : `<div class="ghost-avatar">${svg}</div>`;
  }

  function renderRoster(s) {
    const scope = s.core?.scope;
    const savedThrough = Number(s.savedThrough ?? s.core?.sourceCount ?? 0);
    const q = ui.search.trim().toLocaleLowerCase();
    const mainAll = cachedGroups.filter(g => !isMinorPasserby(g));
    const mobAll = cachedGroups.filter(g => isMinorPasserby(g));

    const matchedMain = q
      ? cachedGroups.filter(g => `${g.name} ${(g.aliases || []).join(' ')}`.toLocaleLowerCase().includes(q)).slice(0, 60)
      : mainAll.slice(0, 60);

    const grid = $('[data-rpg-char-grid]');
    if (!matchedMain.length) {
      grid.innerHTML = `<div style="grid-column:1/-1;padding:18px 6px;text-align:center;font-size:11.5px;color:#7e98b4">${cachedGroups.length ? '没有匹配人物' : '整理记忆后将自动生成人物档案'}</div>`;
    } else {
      grid.innerHTML = matchedMain.map(g => {
        const cast = castShortLabel(g.casting);
        const w = Math.max(1, Math.min(5, Math.round(characterMemoryWeight(g.casting) || 2)));
        const away = savedThrough > 0 && Number.isFinite(g.latestFloor) && g.latestFloor >= 0 && (savedThrough - g.latestFloor) > 25;
        const bars = Array.from({ length: 5 }, (_, i) => `<i class="${i < w ? 'on' : ''}"></i>`).join('');
        const idAttr = (g.attributeFields || []).find(f => /身份|立场/.test(String(f.field || '')));
        const roleSub = idAttr ? clipText(cleanAttrValue(factValue(pickFieldRecord(idAttr) || {})), 10) : cast;
        return `
          <div class="char-card ${g.key === ui.selectedKey ? 'active' : ''}" data-select-char="${esc(g.key)}">
            <span class="card-cast-badge">${esc(cast)}</span>
            <span class="card-top-tag ${away ? 'away' : ''}">${away ? '离场' : '在场'}</span>
            ${avatarHTML(scope, g, false)}
            <div class="card-bottom">
              <div class="card-name">${esc(g.name)}</div>
              <div class="card-role">${esc(roleSub)}</div>
              <div class="lv5-row"><div class="lv5-bars">${bars}</div><span class="lv5-num">LV.${w}</span></div>
            </div>
          </div>`;
      }).join('');
    }

    const mobToggle = $('[data-rpg-mob-toggle]');
    const mobList = $('[data-rpg-mob-list]');
    mobToggle.hidden = !mobAll.length;
    $('[data-rpg-mob-label]').textContent = `路人（${mobAll.length}）`;
    $('[data-rpg-mob-arrow]').textContent = ui.showMobs ? '收起' : '展开';
    mobList.hidden = !ui.showMobs || !mobAll.length;
    if (!mobList.hidden) {
      mobList.innerHTML = mobAll.slice(0, 60).map(m =>
        `<span class="mob-chip" data-select-char="${esc(m.key)}">${esc(m.name)}</span>`
      ).join('');
    }
  }

  function footBarHTML(isNew, { withInject = false, inject = true } = {}) {
    return `
      <div class="inline-foot">
        <div class="inline-foot-l">
          ${withInject ? `<button type="button" class="inject-pill ${inject ? '' : 'off'}" data-ed-toggle-inject><i></i>${inject ? '注入中' : '已停用'}</button>` : ''}
          ${!isNew ? `<button type="button" class="inline-link-btn del" data-ed-delete>删除</button>` : ''}
        </div>
        <div class="inline-foot-r">
          <button type="button" class="inline-link-btn" data-ed-cancel>取消</button>
          <button type="button" class="inline-save-btn" data-ed-save>保存</button>
        </div>
      </div>`;
  }

  function buildSectionPart(group, secKey, isOpen) {
    const ed = ui.editing;
    const q = isOpen ? (ui.secFilter[`${group.key}:${secKey}`] || '').trim().toLocaleLowerCase() : '';
    const emptyTip = `<div style="padding:12px 4px;text-align:center;font-size:11.5px;color:#7e98b4">没有匹配记录</div>`;

    if (secKey === 'relations') {
      const threads = group.relationshipThreads || [];
      const items = threads.map((th, idx) => {
        const r = th.latest || {};
        const from = cleanText(r.from || r.subject || '');
        const to = cleanText(r.to || r.object || '');
        const target = from === group.name ? (to || from) : (from || to);
        const stage = cleanText(r.stage || '');
        const desc = cleanText(r.description || '').replace(/^[^：]+：[^\n]*\n?/, '');
        const full = stage && desc && !desc.includes(stage) ? `${stage}（${desc}）` : (stage || desc);
        return { idx, record: r, target: target || '相关人物', label: shortRelTag(stage + ' ' + desc), full };
      });
      const filtered = q ? items.filter(it => `${it.label} ${it.target} ${it.full}`.toLocaleLowerCase().includes(q)) : items;
      const vis = isOpen ? filtered : items.slice(0, 4);
      const countLabel = q ? `${filtered.length}/${items.length}` : `${items.length}`;
      const relEditor = (it, isNew) => `
        <div class="bubble-card is-editing">
          <div class="new-type-row">
            ${REL_PRESETS.map(tag => `<button type="button" class="new-type-pill ${ed.relLabel === tag ? 'active' : ''}" data-ed-rel-preset="${esc(tag)}">${esc(tag)}</button>`).join('')}
          </div>
          <div class="inline-meta-row">
            <div class="inline-chip-in"><span>对象</span><input data-ed-title value="${esc(it?.target || '')}" placeholder="对方姓名" /></div>
          </div>
          <textarea class="inline-body" data-ed-body rows="3" placeholder="输入关系阶段或演变说明">${esc(it?.full || '')}</textarea>
          ${footBarHTML(isNew)}
        </div>`;
      const bodyHTML = `
        <div class="rel-grid" style="margin-bottom:${isOpen ? '2px' : '10px'}">
          ${ed?.scope === 'relation' && ed.isNew ? relEditor(null, true) : ''}
          ${vis.length ? vis.map(it => ed?.scope === 'relation' && ed.id === it.record.id ? relEditor(it, false) : `
            <div class="bubble-card clickable rel-card" data-open-edit="relation" data-rec-id="${esc(it.record.id)}">
              <span class="rel-badge ${relTone(it.label)}">${esc(it.label)}</span>
              <strong class="rel-name">${esc(it.target)}</strong>
            </div>`).join('') : `<div style="grid-column:1/-1">${emptyTip}</div>`}
        </div>`;
      return { countLabel, bodyHTML };
    }

    if (secKey === 'quotes' || secKey === 'diaries') {
      const isDiary = secKey === 'diaries';
      const rows = (isDiary ? group.diaries : group.dialogues) || [];
      const items = rows.map(row => ({
        id: row.id,
        row,
        starred: Boolean(row.starred),
        disabled: Boolean(row.data?.disabled),
        text: cleanText(row.data?.text || row.text || row.record?.description || ''),
        badge: row.starred ? '★ 重点' : (row.record?.salience >= 5 ? '重点' : (row.data?.status === 'current' && isDiary ? '当前' : '')),
      })).filter(x => x.text);
      const filtered = q ? items.filter(it => `${it.text} ${it.badge}`.toLocaleLowerCase().includes(q)) : items;
      const vis = isOpen ? filtered.slice(0, 80) : items.slice(0, 1);
      const countLabel = q ? `${filtered.length}/${items.length}` : `${items.length}`;
      const ph = isDiary ? '输入角色心迹' : '输入角色原话';
      const scopeName = isDiary ? 'diary' : 'quote';
      const editor = (it, isNew) => `
        <div class="bubble-card is-editing" style="margin-bottom:8px">
          <textarea class="inline-body" data-ed-body rows="3" placeholder="${ph}">${esc(ed?.draftBody ?? it?.text ?? '')}</textarea>
          ${footBarHTML(isNew, { withInject: !isNew, inject: ed?.inject !== false })}
        </div>`;
      const bodyHTML = `
        ${ed?.scope === scopeName && ed.isNew ? editor(null, true) : ''}
        ${vis.length ? vis.map(it => ed?.scope === scopeName && ed.id === it.id ? editor(it, false) : `
          <div class="bubble-card clickable" data-open-edit="${scopeName}" data-rec-id="${esc(it.id)}" style="margin-bottom:8px;${it.disabled ? 'opacity:.58' : ''}">
            <p style="color:#d6e5f5">${it.disabled ? `<span class="clue-tag" style="margin-right:6px">已停用</span>` : ''}${it.badge ? `<span class="clue-tag ${it.badge.includes('★') ? 'amber' : 'ice'}" style="margin-right:6px">${esc(it.badge)}</span>` : ''}${esc(isDiary ? it.text : (it.text.startsWith('“') ? it.text : `“${it.text}”`))}</p>
          </div>`).join('') : emptyTip}`;
      return { countLabel, bodyHTML };
    }

    if (secKey === 'links') {
      const codeSet = new Set();
      for (const r of (group.records || [])) {
        if (r.category === 'events') {
          const code = cachedEventCodeById.get(r.id) || cachedEventCodeById.get(r.eventKey);
          if (code) codeSet.add(code);
        }
      }
      cachedThreadByCode.forEach((entry, code) => {
        const known = [...(entry.raw.knownBy || []), ...(entry.raw.participants || [])];
        if (known.includes(group.name)) codeSet.add(code);
      });
      const items = [...codeSet].map(code => {
        if (cachedEventByCode.has(code)) {
          const ev = cachedEventByCode.get(code).raw;
          const status = ev.eventStatus || '已完结';
          return {
            code, kind: 'ev', rawId: ev.id, title: cleanText(ev.title || recordTitle(ev)),
            status, done: status === '已完结' || status === '已取消',
            meta: cleanText([ev.floorSpanText, narrativeText(ev.temporal?.occurredAt ?? ev.temporal)].filter(Boolean).join(' ')),
            body: cleanText(ev.description || ev.recallSummary || ''),
            known: `知情：${(ev.knownBy?.length ? ev.knownBy : extractKnownBy(ev)).join('、') || '未注明'}${ev.infoGap || extractInfoGap(ev) ? `  信息差：${cleanText(ev.infoGap || extractInfoGap(ev))}` : ''}`,
          };
        }
        const th = cachedThreadByCode.get(code).raw;
        const st = threadStateLabel(th.state || th.mutable_progress?.status) || th.rawStatus || '进行中';
        return {
          code, kind: 'th', rawId: th.id, title: cleanText(th.threadTitle || th.title || recordTitle(th)),
          status: st, done: /完结|completed|done/i.test(st),
          meta: '长期伏笔',
          body: cleanText(th.mutable_progress?.delta || th.description || th.content || ''),
          known: '',
        };
      });
      const filtered = q ? items.filter(it => `${it.code} ${it.title} ${it.body}`.toLocaleLowerCase().includes(q)) : items;
      const vis = isOpen ? filtered.slice(0, 60) : items.slice(0, 1);
      const countLabel = q ? `${filtered.length}/${items.length}` : `${items.length}`;
      const bodyHTML = vis.length ? vis.map(it => {
        const lkKey = `${group.key}:${it.code}`;
        const open = !!ui.openLinks[lkKey];
        const editingHere = ui.editLinkId === lkKey;
        return `
          <div class="bubble-card clickable link-card ${open ? 'open' : ''}" data-toggle-link="${esc(lkKey)}" style="margin-bottom:8px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
              <div style="display:flex;align-items:center;gap:7px;min-width:0">
                <span class="code-id ${it.kind === 'th' ? 'amber' : ''}">${esc(it.code)}</span>
                <strong style="margin:0;color:#eaf2fb;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(it.title)}</strong>
              </div>
              <span class="clue-tag ${it.done ? 'mint' : 'ice'}">${esc(it.status)}</span>
            </div>
            ${open ? (editingHere ? `
              <div class="link-detail" data-stop-card>
                <textarea class="inline-body" data-link-ed-body rows="3" style="margin-bottom:6px">${esc(it.body)}</textarea>
                <div class="inline-foot" style="margin-top:4px">
                  <div class="inline-foot-l"></div>
                  <div class="inline-foot-r">
                    <button type="button" class="inline-link-btn" data-link-cancel>取消</button>
                    <button type="button" class="inline-save-btn" data-link-save="${esc(it.rawId)}">保存</button>
                  </div>
                </div>
              </div>` : `
              <div class="link-detail" data-stop-card>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
                  <span style="color:#86a4c2">${esc(clipText(it.meta, 46))}</span>
                  <button type="button" class="head-act" data-link-edit="${esc(lkKey)}">编辑</button>
                </div>
                ${it.body ? `<div style="color:#dce8f6;margin-bottom:4px">${esc(it.body)}</div>` : ''}
                ${it.known ? `<div style="color:#8ccbe0">${esc(it.known)}</div>` : ''}
              </div>`) : ''}
          </div>`;
      }).join('') : emptyTip;
      return { countLabel, bodyHTML };
    }

    // awareness
    const awRows = (group.records || []).filter(r => r.category === 'awarenessChanges').slice().reverse();
    const items = awRows.map(r => ({
      id: r.id,
      record: r,
      state: r.status === 'explicitly_unaware' ? '未知' : '已知',
      text: cleanText(r.knowledge || r.description || ''),
    })).filter(x => x.text);
    const filtered = q ? items.filter(it => `${it.state} ${it.text}`.toLocaleLowerCase().includes(q)) : items;
    const vis = isOpen ? filtered.slice(0, 60) : items.slice(0, 1);
    const countLabel = q ? `${filtered.length}/${items.length}` : `${items.length}`;
    const awEditor = (it, isNew) => `
      <div class="bubble-card is-editing" style="margin-bottom:8px">
        <textarea class="inline-body" data-ed-body rows="2" placeholder="输入此角色知情或未知事项">${esc(it?.text || '')}</textarea>
        ${footBarHTML(isNew)}
      </div>`;
    const bodyHTML = `
      ${ed?.scope === 'awareness' && ed.isNew ? awEditor(null, true) : ''}
      ${vis.length ? vis.map(it => ed?.scope === 'awareness' && ed.id === it.id ? awEditor(it, false) : `
        <div class="bubble-card clickable" data-open-edit="awareness" data-rec-id="${esc(it.id)}" style="margin-bottom:8px">
          <p style="color:#d6e5f5"><span class="clue-tag ${it.state === '未知' ? 'amber' : 'mint'}" style="margin-right:6px">${esc(it.state)}</span>${esc(it.text)}</p>
        </div>`).join('') : emptyTip}`;
    return { countLabel, bodyHTML };
  }

  function collapsibleSection({ group, secKey, title, countLabel, isOpen, actionBtn = '', searchable = false, searchPh = '筛选', bodyHTML }) {
    const fullKey = `${group.key}:${secKey}`;
    if (!isOpen) {
      return `
        <div class="line-head clickable" data-toggle-sec="${esc(fullKey)}">
          <span>${esc(title)}</span><div class="line-rule"></div>
          <span class="sec-count">${esc(countLabel)}</span>
        </div>
        ${bodyHTML}`;
    }
    const qVal = ui.secFilter[fullKey] || '';
    return `
      <div class="sec-box">
        <div class="sec-sticky-head" data-toggle-sec="${esc(fullKey)}">
          <div class="sec-sticky-l"><span>${esc(title)}</span><span class="sec-count" data-sec-count="${esc(secKey)}">${esc(countLabel)}</span></div>
          ${searchable ? `<input class="sec-filter" type="text" data-sec-filter="${esc(secKey)}" value="${esc(qVal)}" placeholder="${esc(searchPh)}" />` : ''}
          <div class="sec-sticky-r" data-stop-card>
            ${actionBtn}
            <button type="button" class="head-act" data-toggle-sec="${esc(fullKey)}">收起</button>
          </div>
        </div>
        <div class="sec-scroll rpg-scroll" data-sec-scroll="${esc(secKey)}">${bodyHTML}</div>
      </div>`;
  }

  function renderDossier(s) {
    const el = $('[data-rpg-dossier]');
    const prevScrollTop = el ? el.scrollTop : 0;
    const ed = ui.editing;
    const scope = s.core?.scope;

    const newCharCard = ed?.scope === 'newChar' ? `
      <div class="bubble-card is-editing" style="margin-bottom:11px">
        <input class="inline-title" data-ed-title placeholder="新人物姓名" />
        ${footBarHTML(true)}
      </div>` : '';

    const group = cachedGroups.find(g => g.key === ui.selectedKey) || cachedGroups[0];
    if (!group) {
      el.innerHTML = `${newCharCard}<div style="padding:36px 12px;text-align:center;font-size:12.5px;color:#8ba4be">暂无人物记录，可点击上方「新增人物」或先整理聊天记忆</div>`;
      return;
    }

    const castInfo = personaCasting(group.casting);
    const activeCastLabel = castInfo.playerControlled ? '玩家' : (castInfo.manual?.role ? castShortLabel(castInfo) : '自动');
    const weight = Math.max(1, Math.min(5, Math.round(characterMemoryWeight(group.casting) || 2)));
    const directive = (group.userDirectives || []).join('\n');

    const chRecord = latestFactByKey(group, '经历脉络');
    let chText = chRecord ? cleanAttrValue(factValue(chRecord)) : '';
    const chLines = chText
      ? (chText.includes('\n') ? chText.split('\n') : (chText.length > 120 ? chText.split(/[；;]+/) : [chText])).map(x => x.trim()).filter(Boolean)
      : [];
    const openChronicle = Boolean(ui.expandSec[`${group.key}:chronicle`] || ed?.scope === 'chronicle');
    const visChronicle = openChronicle ? chLines : chLines.slice(-1);

    const vcRecord = latestFactByKey(group, '说话习惯');
    const vcText = vcRecord ? cleanAttrValue(factValue(vcRecord)) : '';

    const attrs = (group.attributeFields || [])
      .map(fg => ({ field: cleanText(fg.field || ''), record: pickFieldRecord(fg), all: allFieldRecords(fg) }))
      .filter(a => a.record && !JUNK_ATTR_FIELDS.has(a.field))
      .map(a => ({ ...a, val: cleanAttrValue(factValue(a.record)) }))
      .filter(a => a.val);

    const idAttr = attrs.find(a => /身份|立场/.test(a.field));
    const roleSub = idAttr ? clipText(idAttr.val.split(/[，。；、]/)[0], 18) : castShortLabel(group.casting);
    const floorSub = Number.isFinite(group.latestFloor) && group.latestFloor >= 0 ? `最近 ${group.latestFloor} 楼` : '';

    const openRels = Boolean(ui.expandSec[`${group.key}:relations`] || (ed?.scope === 'relation' && ed.isNew));
    const openQuotes = Boolean(ui.expandSec[`${group.key}:quotes`] || (ed?.scope === 'quote' && ed.isNew));
    const openDiaries = Boolean(ui.expandSec[`${group.key}:diaries`] || (ed?.scope === 'diary' && ed.isNew));
    const openLinks = Boolean(ui.expandSec[`${group.key}:links`]);
    const openAwareness = Boolean(ui.expandSec[`${group.key}:awareness`] || (ed?.scope === 'awareness' && ed.isNew));

    const relsPart = buildSectionPart(group, 'relations', openRels);
    const quotesPart = buildSectionPart(group, 'quotes', openQuotes);
    const diariesPart = buildSectionPart(group, 'diaries', openDiaries);
    const linksPart = buildSectionPart(group, 'links', openLinks);
    const awPart = buildSectionPart(group, 'awareness', openAwareness);

    const heroCard = ed?.scope === 'hero' ? `
      <div class="bubble-card is-editing" style="margin-bottom:11px">
        <input class="inline-title" data-ed-title value="${esc(group.name)}" placeholder="人物姓名（全库同步改名）" />
        <div class="new-type-row">
          <button type="button" class="new-type-pill ${ed.gender === 'female' ? 'active' : ''}" data-ed-gender="female">女剪影</button>
          <button type="button" class="new-type-pill ${ed.gender === 'male' ? 'active' : ''}" data-ed-gender="male">男剪影</button>
          <button type="button" class="rpg-btn sm primary" data-rpg-avatar-upload>上传头像</button>
          <button type="button" class="rpg-btn sm" data-rpg-avatar-remove>移除头像</button>
        </div>
        ${footBarHTML(true)}
      </div>` : `
      <div class="dossier-card-wrap">
        <div class="dossier-hero">
          ${ORBITAL_SVG}
          <button type="button" class="upload-pill" data-open-edit="hero">头像 / 改名</button>
          ${avatarHTML(scope, group, true)}
          <div class="dossier-left">
            <h3 class="dossier-name" data-open-edit="hero">${esc(group.name)}</h3>
            <div class="dossier-role">${esc([roleSub, floorSub].filter(Boolean).join('　'))}</div>
            <div class="constel-wrap">
              <div class="constel-lv">权重 <b>LV.${weight}</b> / 5</div>
              <div class="stat-lv5" style="max-width:130px">${Array.from({ length: 5 }, (_, i) => `<span class="${i < weight ? 'on' : ''}"></span>`).join('')}</div>
            </div>
          </div>
        </div>
        <div class="cast-bar">
          ${CAST_OPTIONS.map(opt => `<span class="cast-pill ${activeCastLabel === opt.label ? 'active' : ''}" data-set-cast="${esc(opt.role)}">${esc(opt.label)}</span>`).join('')}
        </div>
      </div>`;

    const attrEditor = (a, isNew) => {
      const all = a?.all || [];
      const activeRec = isNew ? null : (all.find(r => r.id === ed?.id) || a?.record || ed?.record || null);
      const isLatest = isNew || !a?.record || activeRec?.id === a.record.id;
      const titleInit = ed?.draftTitle !== undefined ? ed.draftTitle : (isNew ? '' : (cleanText(factKey(activeRec || {})) || a?.field || ''));
      const bodyInit = ed?.draftBody !== undefined ? ed.draftBody : (isNew ? '' : cleanAttrValue(factValue(activeRec || {})));
      const activeEdited = Boolean(activeRec && (activeRec.epistemicStatus === 'user_asserted' || activeRec.user_authored));
      const metaBar = !isNew && activeRec ? `
        <div class="attr-ed-meta">
          <span>${isLatest ? '当前最新' : '历史记录'} · ${esc(attrFloorLabel(activeRec))}</span>
          ${activeEdited ? `<span class="clue-tag ice">已手改</span>` : ''}
          ${!isLatest && a?.record ? `<button type="button" class="head-act" data-ed-switch-attr="${esc(a.record.id)}">切回最新</button>` : ''}
        </div>` : '';
      const historyBox = !isNew && all.length > 1 ? `
        <div class="attr-hist-box">
          <button type="button" class="attr-hist-toggle" data-ed-toggle-attr-hist>
            <span>历史记录（共 ${all.length} 条，按楼层从新到旧）</span>
            <span>${ed?.showHistory ? '收起' : '展开'}</span>
          </button>
          ${ed?.showHistory ? `
            <div class="attr-hist-list rpg-scroll">
              ${all.map((rec, idx) => {
                const isCur = rec.id === activeRec?.id;
                const recEdited = rec.epistemicStatus === 'user_asserted' || rec.user_authored;
                const recVal = cleanAttrValue(factValue(rec));
                return `
                  <div class="attr-hist-row ${isCur ? 'active' : ''}">
                    <div class="attr-hist-meta">
                      <span class="attr-hist-floor">${esc(attrFloorLabel(rec))}</span>
                      ${idx === 0 ? `<span class="clue-tag mint">当前</span>` : ''}
                      ${recEdited ? `<span class="clue-tag ice">已手改</span>` : ''}
                      ${isCur ? `<span class="clue-tag amber">编辑中</span>` : ''}
                      <span class="attr-hist-acts">
                        ${isCur ? '' : `<button type="button" class="head-act" data-ed-switch-attr="${esc(rec.id)}">编辑</button>`}
                        <button type="button" class="inline-link-btn del" data-ed-del-hist-attr="${esc(rec.id)}">删除</button>
                      </span>
                    </div>
                    <p class="attr-hist-val">${esc(recVal)}</p>
                  </div>`;
              }).join('')}
            </div>` : ''}
        </div>` : '';
      return `
        <div class="bubble-card is-editing">
          ${metaBar}
          <input class="inline-title" data-ed-title value="${esc(titleInit)}" placeholder="属性名（如：重要持有物、能力、常驻地点）" />
          <textarea class="inline-body" data-ed-body rows="3" placeholder="输入内容">${esc(bodyInit)}</textarea>
          ${footBarHTML(isNew)}
          ${historyBox}
        </div>`;
    };

    const chronicleBody = ed?.scope === 'chronicle' ? `
      <div class="bubble-card is-editing" style="margin-bottom:6px">
        <textarea class="inline-body" data-ed-body rows="6" placeholder="每行以 [阶段/时间] 开头，后续总结会自动顺着往后接续">${esc(chText)}</textarea>
        ${footBarHTML(true)}
      </div>` : `
      <div class="bubble-card clickable" ${openChronicle ? 'data-open-edit="chronicle"' : `data-toggle-sec="${esc(group.key + ':chronicle')}"`} style="margin-bottom:8px">
        ${visChronicle.length ? `<div class="evo-list" style="margin:0">${visChronicle.map(line => {
          const m = /^(\[[^\]]+\])\s*(.*)$/.exec(line);
          return m ? `<div class="evo-step"><b>${esc(m[1])}</b>${esc(m[2])}</div>` : `<div class="evo-step">${esc(line)}</div>`;
        }).join('')}</div>` : `<p style="color:#748ea9">暂无经历脉络，点击补充</p>`}
      </div>`;

    const mergeCandidates = cachedGroups.filter(x => x.key !== group.key && !x.ambiguous).slice(0, 24);
    if (!ui.mergeTargetKey || !mergeCandidates.some(x => x.key === ui.mergeTargetKey)) {
      ui.mergeTargetKey = mergeCandidates[0]?.key || '';
    }

    el.innerHTML = `
      ${newCharCard}
      ${heroCard}

      <div class="line-head"><span>玩家强调</span><div class="line-rule"></div><button type="button" class="head-act" data-open-edit="directive">编辑</button></div>
      ${ed?.scope === 'directive' ? `
        <div class="bubble-card is-editing" style="margin-bottom:10px">
          <textarea class="inline-body" data-ed-body rows="3" placeholder="输入高权重强调指令（每行一条）">${esc(directive)}</textarea>
          ${footBarHTML(true)}
        </div>` : `
        <div class="bubble-card clickable accent-left" data-open-edit="directive" style="margin-bottom:10px">
          <p style="color:${directive ? '#d6e7f8' : '#748ea9'}">${esc(directive || '点击添加高权重强调指令（预算吃紧也不会被裁剪）')}</p>
        </div>`}

      ${collapsibleSection({
        group, secKey: 'chronicle', title: '经历脉络', countLabel: String(chLines.length), isOpen: openChronicle,
        actionBtn: `<button type="button" class="head-act" data-open-edit="chronicle">编辑</button>`,
        bodyHTML: chronicleBody,
      })}

      <div class="line-head"><span>说话习惯</span><div class="line-rule"></div><button type="button" class="head-act" data-open-edit="voice">编辑</button></div>
      ${ed?.scope === 'voice' ? `
        <div class="bubble-card is-editing" style="margin-bottom:10px">
          <textarea class="inline-body" data-ed-body rows="3" placeholder="两三句角色声口与表达习惯">${esc(vcText)}</textarea>
          ${footBarHTML(true)}
        </div>` : `
        <div class="bubble-card clickable" data-open-edit="voice" style="margin-bottom:10px">
          <p class="chronicle-text" style="color:${vcText ? '#cfe0f2' : '#748ea9'}">${esc(vcText || '暂无说话习惯记录，点击补充')}</p>
        </div>`}

      <div class="line-head"><span>属性</span><div class="line-rule"></div><button type="button" class="head-act" data-open-edit="attr" data-is-new="1">新增</button></div>
      <div class="bubble-pair">
        ${ed?.scope === 'attr' && ed.isNew ? attrEditor(null, true) : ''}
        ${attrs.length ? attrs.map(a => ed?.scope === 'attr' && !ed.isNew && a.all.some(r => r.id === ed.id) ? attrEditor(a, false) : `
          <div class="bubble-card clickable" data-open-edit="attr" data-rec-id="${esc(a.record.id)}" data-attr-field="${esc(a.field)}">
            <div class="attr-card-head">
              <strong>${esc(a.field)}</strong>
              ${a.all.length > 1 ? `<span class="attr-count-tag">${a.all.length} 条</span>` : ''}
            </div>
            <p class="attr-clamp">${esc(a.val)}</p>
          </div>`).join('') : `<div class="bubble-card" style="grid-column:1/-1"><p style="color:#748ea9">暂无属性记录</p></div>`}
      </div>

      ${collapsibleSection({
        group, secKey: 'relations', title: '关系', countLabel: relsPart.countLabel, isOpen: openRels,
        searchable: true, searchPh: '搜索关系或对象',
        actionBtn: `<button type="button" class="head-act" data-open-new-in-sec="relation:relations">新增</button>`,
        bodyHTML: relsPart.bodyHTML,
      })}

      ${collapsibleSection({
        group, secKey: 'quotes', title: '原话', countLabel: quotesPart.countLabel, isOpen: openQuotes,
        searchable: true, searchPh: '搜索原话',
        actionBtn: `<button type="button" class="head-act" data-open-new-in-sec="quote:quotes">新增</button>`,
        bodyHTML: quotesPart.bodyHTML,
      })}

      ${collapsibleSection({
        group, secKey: 'diaries', title: '心迹', countLabel: diariesPart.countLabel, isOpen: openDiaries,
        searchable: true, searchPh: '搜索心迹',
        actionBtn: `<button type="button" class="head-act" data-open-new-in-sec="diary:diaries">新增</button>`,
        bodyHTML: diariesPart.bodyHTML,
      })}

      ${collapsibleSection({
        group, secKey: 'links', title: '关联', countLabel: linksPart.countLabel, isOpen: openLinks,
        searchable: true, searchPh: '搜索事件',
        bodyHTML: linksPart.bodyHTML,
      })}

      ${collapsibleSection({
        group, secKey: 'awareness', title: '知情记录', countLabel: awPart.countLabel, isOpen: openAwareness,
        searchable: true, searchPh: '搜索知情',
        actionBtn: `<button type="button" class="head-act" data-open-new-in-sec="awareness:awareness">新增</button>`,
        bodyHTML: awPart.bodyHTML,
      })}

      <div class="action-strip" style="padding-top:9px;border-top:1px solid rgba(208,226,248,.12)">
        <button type="button" class="rpg-btn ${ui.personAction === 'merge' ? 'active' : ''}" data-person-act="merge">合并 / 归入</button>
        <button type="button" class="rpg-btn danger ${ui.personAction === 'delete' ? 'active' : ''}" data-person-act="delete">删除人物</button>
      </div>
      ${ui.personAction === 'merge' ? `
        <div class="bubble-card is-editing" style="margin-top:9px">
          <strong style="margin-bottom:7px">把 ${esc(group.name)} 合并 / 归入到</strong>
          <div class="new-type-row">
            ${mergeCandidates.map(x => `<button type="button" class="new-type-pill ${ui.mergeTargetKey === x.key ? 'active' : ''}" data-merge-target="${esc(x.key)}">${esc(x.name)}</button>`).join('')}
          </div>
          <div class="inline-foot" style="margin-top:6px">
            <div class="inline-foot-l"></div>
            <div class="inline-foot-r">
              <button type="button" class="inline-link-btn" data-person-act-cancel>取消</button>
              <button type="button" class="inline-save-btn" data-confirm-merge>确认归入</button>
            </div>
          </div>
        </div>` : ''}
      ${ui.personAction === 'delete' ? `
        <div class="bubble-card is-editing" style="margin-top:9px;border-color:rgba(242,156,168,.55)">
          <strong style="margin-bottom:4px;color:#ffd0d8">删除 ${esc(group.name)} 人物记录？</strong>
          <div class="inline-foot" style="margin-top:6px">
            <div class="inline-foot-l"></div>
            <div class="inline-foot-r">
              <button type="button" class="inline-link-btn" data-person-act-cancel>取消</button>
              <button type="button" class="rpg-btn sm danger" data-confirm-delete>确认删除</button>
            </div>
          </div>
        </div>` : ''}`;
    if (el) el.scrollTop = prevScrollTop;
  }

  function computeDataSig(s) {
    return `${JSON.stringify(s.core?.scope ?? null)}|${s.cardRevision ?? 0}|${s.peopleRevision ?? 0}|${s.dictRevision ?? 0}|${s.starRevision ?? 0}|${avatarStore.revision}`;
  }

  function patchSelectedGroupFacts(s, { updatedId = null, deletedId = null } = {}) {
    const group = cachedGroups.find(g => g.key === ui.selectedKey);
    if (!group) return false;
    if (updatedId) {
      const fresh = (s.cards || []).find(c => c.id === updatedId);
      if (!fresh) return false;
      const replaceIn = list => {
        if (!Array.isArray(list)) return;
        const idx = list.findIndex(r => r.id === updatedId);
        if (idx >= 0) list[idx] = fresh;
        else list.push(fresh);
      };
      replaceIn(group.facts);
      replaceIn(group.records);
    }
    if (deletedId) {
      if (Array.isArray(group.facts)) group.facts = group.facts.filter(r => r.id !== deletedId);
      if (Array.isArray(group.records)) group.records = group.records.filter(r => r.id !== deletedId);
    }
    group.attributeFields = attributeFieldGroups(group.facts, group.name);
    group.fieldCount = group.attributeFields.length;
    const sig = computeDataSig(s);
    lastDataSig = sig;
    lastRenderedSig = sig;
    return true;
  }

  function paint(s, force = false) {
    const dataSig = computeDataSig(s);
    if (force || dataSig !== lastDataSig) {
      lastDataSig = dataSig;
      rebuildProjections(s);
    } else if (lastRenderedSig === dataSig) {
      return;
    }
    lastRenderedSig = dataSig;
    renderRoster(s);
    renderDossier(s);
  }

  // Live search inputs (never destroy focused input!)
  root.addEventListener('input', event => {
    const charSearch = event.target.closest?.('[data-rpg-char-search]');
    if (charSearch) {
      ui.search = charSearch.value;
      renderRoster(readViewState(app));
      return;
    }
    const secFilter = event.target.closest?.('[data-sec-filter]');
    if (secFilter) {
      const secKey = secFilter.dataset.secFilter;
      const group = cachedGroups.find(g => g.key === ui.selectedKey);
      if (!group) return;
      ui.secFilter[`${group.key}:${secKey}`] = secFilter.value;
      const part = buildSectionPart(group, secKey, true);
      const sc = root.querySelector(`[data-sec-scroll="${secKey}"]`);
      if (sc) sc.innerHTML = part.bodyHTML;
      const cnt = root.querySelector(`[data-sec-count="${secKey}"]`);
      if (cnt) cnt.textContent = part.countLabel;
    }
  });

  // Avatar file upload
  $('[data-rpg-avatar-file]').addEventListener('change', event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    const s = readViewState(app);
    const group = cachedGroups.find(g => g.key === ui.selectedKey);
    if (!file || !group) return;
    void run(async () => {
      await avatarStore.save(s.core?.scope, group, file);
      toast('头像已更新');
      paint(readViewState(app), true);
    }, { name: 'save-person-avatar' });
  });

  root.addEventListener('click', event => {
    if (event.target.closest?.('[data-sec-filter]')) { event.stopPropagation(); return; }
    const target = event.target.closest?.('button, [data-select-char], [data-rpg-mob-toggle], [data-set-cast], [data-toggle-sec], [data-open-edit], [data-toggle-link]');
    if (!target) return;

    const s = readViewState(app);
    const group = cachedGroups.find(g => g.key === ui.selectedKey);

    if (target.hasAttribute('data-rpg-mob-toggle')) {
      ui.showMobs = !ui.showMobs;
      renderRoster(s);
      return;
    }

    if (target.hasAttribute('data-rpg-new-char')) {
      ui.editing = { scope: 'newChar', isNew: true };
      renderDossier(s);
      root.querySelector('[data-ed-title]')?.focus({ preventScroll: true });
      return;
    }

    if (target.dataset.selectChar) {
      ui.selectedKey = target.dataset.selectChar;
      ui.editing = null;
      ui.personAction = null;
      ui.editLinkId = null;
      renderRoster(s);
      renderDossier(s);
      return;
    }

    if (target.dataset.setCast && group) {
      const role = target.dataset.setCast;
      const cur = personaCasting(group.casting);
      const patch = role === 'player'
        ? { playerControlled: !cur.playerControlled }
        : role === 'unknown'
          ? { resetManualRole: true, autoRole: group.autoRole || 'unknown', playerControlled: false }
          : { role, playerControlled: false };
      void run(async () => {
        await app.setPersonCasting(group.name, patch);
        paint(readViewState(app), true);
        toast('定位已更新');
      }, { name: 'people', button: target });
      return;
    }

    if (target.dataset.toggleSec && !event.target.closest?.('[data-stop-card]')) {
      const key = target.dataset.toggleSec;
      ui.expandSec[key] = !ui.expandSec[key];
      if (!ui.expandSec[key]) ui.editing = null;
      renderDossier(s);
      return;
    }

    if (target.dataset.openNewInSec && group) {
      event.stopPropagation();
      const [scopeName, secKey] = target.dataset.openNewInSec.split(':');
      ui.expandSec[`${group.key}:${secKey}`] = true;
      ui.editing = { scope: scopeName, isNew: true, relLabel: '伙伴' };
      renderDossier(s);
      const sc = root.querySelector(`[data-sec-scroll="${secKey}"]`);
      if (sc) sc.scrollTop = 0;
      root.querySelector('.is-editing input, .is-editing textarea')?.focus({ preventScroll: true });
      return;
    }

    if (target.dataset.openEdit && group) {
      event.stopPropagation();
      const sc = target.dataset.openEdit;
      const isNew = target.dataset.isNew === '1';
      const id = target.dataset.recId || '';
      if (sc === 'hero') {
        ui.editing = { scope: 'hero', isNew: true, gender: personaCasting(group.casting).gender };
      } else if (sc === 'chronicle') {
        ui.expandSec[`${group.key}:chronicle`] = true;
        ui.editing = { scope: 'chronicle', isNew: true, record: latestFactByKey(group, '经历脉络') };
      } else if (sc === 'voice') {
        ui.editing = { scope: 'voice', isNew: true, record: latestFactByKey(group, '说话习惯') };
      } else if (sc === 'directive') {
        ui.editing = { scope: 'directive', isNew: true };
      } else if (sc === 'attr') {
        const rec = isNew ? null : (group.facts || []).find(r => r.id === id);
        ui.editing = { scope: 'attr', isNew: !rec, id, record: rec, field: target.dataset.attrField || '', showHistory: false };
      } else if (sc === 'relation') {
        const rec = isNew ? null : (group.relationships || []).find(r => r.id === id);
        ui.editing = { scope: 'relation', isNew: !rec, id, record: rec, relLabel: rec ? shortRelTag(rec.stage || rec.description) : '伙伴' };
      } else if (sc === 'quote') {
        const row = isNew ? null : (group.dialogues || []).find(r => r.id === id);
        ui.editing = { scope: 'quote', isNew: !row, id, row, inject: row ? !row.data?.disabled : true };
      } else if (sc === 'diary') {
        const row = isNew ? null : (group.diaries || []).find(r => r.id === id);
        ui.editing = { scope: 'diary', isNew: !row, id, row, inject: row ? !row.data?.disabled : true };
      } else if (sc === 'awareness') {
        const rec = isNew ? null : (group.records || []).find(r => r.id === id);
        ui.editing = { scope: 'awareness', isNew: !rec, id, record: rec };
      }
      renderDossier(s);
      root.querySelector('.is-editing input, .is-editing textarea')?.focus({ preventScroll: true });
      return;
    }

    if (target.dataset.edGender && ui.editing) {
      ui.editing.gender = target.dataset.edGender;
      renderDossier(s);
      return;
    }

    if (target.dataset.edRelPreset && ui.editing) {
      ui.editing.relLabel = target.dataset.edRelPreset;
      renderDossier(s);
      return;
    }

    if (target.hasAttribute('data-ed-toggle-inject') && ui.editing) {
      const bodyEl = root.querySelector('[data-ed-body]');
      if (bodyEl) ui.editing.draftBody = bodyEl.value;
      ui.editing.inject = ui.editing.inject === false;
      renderDossier(s);
      return;
    }

    if (target.hasAttribute('data-ed-toggle-attr-hist') && ui.editing?.scope === 'attr') {
      const titleEl = root.querySelector('[data-ed-title]');
      const bodyEl = root.querySelector('[data-ed-body]');
      if (titleEl) ui.editing.draftTitle = titleEl.value;
      if (bodyEl) ui.editing.draftBody = bodyEl.value;
      ui.editing.showHistory = !ui.editing.showHistory;
      renderDossier(s);
      return;
    }

    if (target.dataset.edSwitchAttr && ui.editing?.scope === 'attr' && group) {
      const nextId = target.dataset.edSwitchAttr;
      const rec = (group.facts || []).find(r => r.id === nextId);
      if (rec) {
        ui.editing = {
          ...ui.editing,
          isNew: false,
          id: rec.id,
          record: rec,
          draftTitle: undefined,
          draftBody: undefined,
        };
        renderDossier(s);
        root.querySelector('.is-editing textarea')?.focus({ preventScroll: true });
      }
      return;
    }

    if (target.dataset.edDelHistAttr && ui.editing?.scope === 'attr' && group) {
      const delId = target.dataset.edDelHistAttr;
      const fieldName = ui.editing.field || cleanText(factKey(ui.editing.record || {}));
      const editingDeleted = ui.editing.id === delId;
      const titleEl = root.querySelector('[data-ed-title]');
      const bodyEl = root.querySelector('[data-ed-body]');
      if (!editingDeleted) {
        if (titleEl) ui.editing.draftTitle = titleEl.value;
        if (bodyEl) ui.editing.draftBody = bodyEl.value;
      }
      void run(async () => {
        await app.deleteRecords([delId]);
        const nextState = readViewState(app);
        if (!patchSelectedGroupFacts(nextState, { deletedId: delId })) {
          const nextSig = computeDataSig(nextState);
          lastDataSig = nextSig;
          lastRenderedSig = nextSig;
          rebuildProjections(nextState);
        }
        const nextGroup = cachedGroups.find(g => g.key === ui.selectedKey);
        const nextFg = (nextGroup?.attributeFields || []).find(f => cleanText(f.field || '') === fieldName);
        const remaining = allFieldRecords(nextFg);
        if (!remaining.length) {
          ui.editing = null;
        } else if (editingDeleted) {
          const nextRec = remaining[0];
          ui.editing = { scope: 'attr', isNew: false, id: nextRec.id, record: nextRec, field: fieldName, showHistory: remaining.length > 1 };
        } else {
          const curRec = remaining.find(r => r.id === ui.editing.id) || remaining[0];
          ui.editing = { ...ui.editing, id: curRec.id, record: curRec, showHistory: remaining.length > 1 && Boolean(ui.editing.showHistory) };
        }
        renderRoster(nextState);
        renderDossier(nextState);
        toast('已删除该条记录');
      }, { name: 'deleteRecord', button: target });
      return;
    }

    if (target.hasAttribute('data-rpg-avatar-upload')) {
      $('[data-rpg-avatar-file]')?.click();
      return;
    }

    if (target.hasAttribute('data-rpg-avatar-remove') && group) {
      void run(async () => {
        avatarStore.remove(s.core?.scope, group);
        toast('已恢复默认剪影');
        paint(readViewState(app), true);
      }, { name: 'save-person-avatar', button: target });
      return;
    }

    if (target.hasAttribute('data-ed-cancel')) {
      ui.editing = null;
      renderDossier(s);
      return;
    }

    if (target.hasAttribute('data-ed-delete') && ui.editing && group) {
      const ed = ui.editing;
      void run(async () => {
        if ((ed.scope === 'quote' || ed.scope === 'diary') && ed.row) {
          await app.saveCharacterKeepsake({ kind: ed.scope === 'diary' ? 'diary' : 'dialogue', origins: keepsakeOrigins(ed.row, readViewState(app).cards), remove: true });
        } else if (ed.record?.id) {
          await app.deleteRecords([ed.record.id]);
        }
        ui.editing = null;
        const nextState = readViewState(app);
        if (ed.scope === 'attr' && ed.record?.id && patchSelectedGroupFacts(nextState, { deletedId: ed.record.id })) {
          renderRoster(nextState);
          renderDossier(nextState);
        } else {
          paint(nextState, true);
        }
        toast('已删除');
      }, { name: 'deleteRecord', button: target });
      return;
    }

    if (target.hasAttribute('data-ed-save') && ui.editing) {
      const ed = ui.editing;
      const titleVal = (root.querySelector('[data-ed-title]')?.value || '').trim();
      const bodyVal = (root.querySelector('[data-ed-body]')?.value || '').trim();
      void run(async () => {
        if (ed.scope === 'newChar') {
          if (!titleVal) throw new Error('请填写人物姓名');
          await app.addPerson(titleVal);
          const nextGroups = peopleGroups(readViewState(app));
          const created = nextGroups.find(g => g.name === titleVal);
          if (created) ui.selectedKey = created.key;
          ui.editing = null;
          toast('已新增人物');
          return;
        }
        if (!group) return;
        if (ed.scope === 'hero') {
          const curGender = personaCasting(group.casting).gender;
          if (ed.gender && ed.gender !== curGender) {
            await app.setPersonCasting(group.name, { gender: ed.gender });
          }
          if (titleVal && titleVal !== group.name) {
            await app.renamePerson(group.name, titleVal);
            try { avatarStore.rename(s.core?.scope, group, titleVal); } catch {}
          }
        } else if (ed.scope === 'directive') {
          await app.setPersonDirectives(group.name, bodyVal ? bodyVal.split(/\r?\n/u) : []);
        } else if (ed.scope === 'chronicle' || ed.scope === 'voice') {
          const field = ed.scope === 'chronicle' ? '经历脉络' : '说话习惯';
          let savedId = ed.record?.id || null;
          if (ed.record) {
            await app.editRecord(ed.record.id, bodyVal, { expected: sha256(ed.record), entity: group.name, field });
          } else if (bodyVal) {
            const res = await app.remember(bodyVal, group.name, { category: 'entityFactChanges', subject: group.name, field });
            savedId = res?.id || null;
          }
          ui.editing = null;
          const nextState = readViewState(app);
          if (savedId && patchSelectedGroupFacts(nextState, { updatedId: savedId })) {
            renderDossier(nextState);
          } else {
            paint(nextState, true);
          }
          toast('已保存');
          return;
        } else if (ed.scope === 'attr') {
          if (!titleVal || !bodyVal) throw new Error('请填写属性名称和内容');
          const fieldFg = (group.attributeFields || []).find(f => allFieldRecords(f).some(r => r.id === ed.record?.id));
          const latestRec = pickFieldRecord(fieldFg);
          const editingHistorical = Boolean(ed.record && latestRec && ed.record.id !== latestRec.id);
          let savedId = ed.record?.id || null;
          if (ed.record) {
            await app.editRecord(ed.record.id, bodyVal, { expected: sha256(ed.record), entity: group.name, field: titleVal });
          } else {
            const res = await app.remember(bodyVal, group.name, { category: 'entityFactChanges', subject: group.name, field: titleVal });
            savedId = res?.id || null;
          }
          ui.editing = null;
          const nextState = readViewState(app);
          if (savedId && patchSelectedGroupFacts(nextState, { updatedId: savedId })) {
            renderRoster(nextState);
            renderDossier(nextState);
          } else {
            paint(nextState, true);
          }
          toast(editingHistorical ? '已保存历史记录（卡片仍优先显示最新楼层）' : '已保存');
          return;
        } else if (ed.scope === 'relation') {
          if (!titleVal || !bodyVal) throw new Error('请填写对象和关系说明');
          const stageVal = ed.relLabel && !bodyVal.includes(ed.relLabel) ? `${ed.relLabel}：${bodyVal}` : bodyVal;
          if (ed.record) {
            await app.editRecord(ed.record.id, stageVal, { expected: sha256(ed.record) });
          } else {
            await app.remember(stageVal, group.name, { category: 'relationshipChanges', subject: group.name, target: titleVal });
          }
        } else if (ed.scope === 'quote' || ed.scope === 'diary') {
          if (!bodyVal) throw new Error('内容不能为空');
          const kind = ed.scope === 'diary' ? 'diary' : 'dialogue';
          if (ed.row) {
            await app.saveCharacterKeepsake({ kind, origins: keepsakeOrigins(ed.row, readViewState(app).cards), data: { ...ed.row.data, text: bodyVal, disabled: ed.inject === false } });
          } else if (kind === 'diary') {
            await app.remember(bodyVal, group.name, { category: 'performanceHints', subject: group.name, context: '当前心迹', innerLife: { subject: group.name, stage: '当前心迹', text: bodyVal, status: 'active' } });
          } else {
            const allCards = readViewState(app).cards || [];
            const eligible = c => ['events', 'relationshipChanges', 'personaChanges', 'performanceHints'].includes(c.category) && !c.mergedIds?.length;
            let anchor = (group.events || []).find(eligible) || allCards.find(c => eligible(c) && (c.subject === group.name || (c.participants || []).includes(group.name))) || allCards.find(eligible);
            if (!anchor) {
              await app.remember(`${group.name}的台词记录`, group.name, { category: 'performanceHints', subject: group.name });
              anchor = (readViewState(app).cards || []).find(eligible);
            }
            if (!anchor) throw new Error('请先至少生成或添加一条事件记录，再新增角色原话');
            await app.saveCharacterKeepsake({ recordId: anchor.id, expected: sha256(anchor), kind: 'dialogue', index: null, data: { speaker: group.name, text: bodyVal, status: 'active' } });
          }
        } else if (ed.scope === 'awareness') {
          if (!bodyVal) throw new Error('内容不能为空');
          if (ed.record) {
            await app.editRecord(ed.record.id, bodyVal, { expected: sha256(ed.record) });
          } else {
            await app.remember(bodyVal, group.name, { category: 'events', subject: group.name });
          }
        }
        ui.editing = null;
        paint(readViewState(app), true);
        toast('已保存');
      }, { name: 'journal-write', button: target });
      return;
    }

    if (target.dataset.toggleLink && !event.target.closest?.('[data-stop-card]')) {
      const k = target.dataset.toggleLink;
      ui.openLinks[k] = !ui.openLinks[k];
      if (!ui.openLinks[k] && ui.editLinkId === k) ui.editLinkId = null;
      renderDossier(s);
      return;
    }

    if (target.dataset.linkEdit) {
      ui.editLinkId = target.dataset.linkEdit;
      renderDossier(s);
      return;
    }

    if (target.hasAttribute('data-link-cancel')) {
      ui.editLinkId = null;
      renderDossier(s);
      return;
    }

    if (target.dataset.linkSave) {
      const id = target.dataset.linkSave;
      const val = (root.querySelector('[data-link-ed-body]')?.value || '').trim();
      if (!val) { toast('内容不能为空', true); return; }
      void run(async () => {
        const card = (readViewState(app).cards || []).find(c => c.id === id);
        await app.editRecord(id, val, card ? { expected: sha256(card) } : {});
        ui.editLinkId = null;
        toast('已保存');
      }, { name: 'journal-write', button: target });
      return;
    }

    if (target.dataset.personAct) {
      const act = target.dataset.personAct;
      ui.personAction = ui.personAction === act ? null : act;
      renderDossier(s);
      return;
    }

    if (target.hasAttribute('data-person-act-cancel')) {
      ui.personAction = null;
      renderDossier(s);
      return;
    }

    if (target.dataset.mergeTarget) {
      ui.mergeTargetKey = target.dataset.mergeTarget;
      renderDossier(s);
      return;
    }

    if (target.hasAttribute('data-confirm-merge') && group) {
      const targetGroup = cachedGroups.find(x => x.key === ui.mergeTargetKey);
      if (!targetGroup || targetGroup.key === group.key) { toast('请先选择要归入的目标人物', true); return; }
      void run(async () => {
        if (await host.confirm?.(`把“${group.name}”归入“${targetGroup.name}”？旧名将保留为别称。`) !== true) return;
        await app.mergePerson(group.name, targetGroup.name);
        try { avatarStore.merge(s.core?.scope, group, targetGroup); } catch {}
        ui.selectedKey = targetGroup.key;
        ui.personAction = null;
        toast(`已归入 ${targetGroup.name}`);
      }, { name: 'mergePerson', button: target });
      return;
    }

    if (target.hasAttribute('data-confirm-delete') && group) {
      void run(async () => {
        const sourceCards = readViewState(app).cards || [];
        const ids = [...new Set([...(group.facts || []), ...(group.relationships || []), ...(group.commitments || []), ...(group.personaChanges || [])].map(r => r.id))];
        const keepsakes = [...(group.diaries || []), ...(group.dialogues || [])]
          .flatMap(row => keepsakeOrigins(row, sourceCards).filter(o => !ids.includes(o.recordId)).map(o => ({ ...o, kind: row.kind })));
        const deletion = {
          name: group.name,
          scopeKey: JSON.stringify(s.core?.scope ?? null),
          records: ids.map(id => ({ id, expected: sha256(sourceCards.find(c => c.id === id)) })),
          keepsakes,
          profiles: (group.profileSources ?? group.profiles ?? []).map(p => ({ id: p.id, expected: sha256(p) })),
        };
        await app.deletePerson(deletion);
        try { avatarStore.remove(s.core?.scope, group); } catch {}
        ui.personAction = null;
        ui.selectedKey = '';
        toast(`已删除 ${group.name}`);
      }, { name: 'deletePerson', button: target });
    }
  });

  return { paint, dispose() {} };
}
