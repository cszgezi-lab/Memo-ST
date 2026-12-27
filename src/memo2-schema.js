/**
 * Memo 2.0 fixed-field schema, lossless DraftBundle mapping,
 * and read-time projection for legacy Memo 1.x archives.
 */

import { sha256, clone } from './utils.js';
import { cleanMemo2Prose } from './memo2-prose-cleaner.js';
import { activeModules, moduleField, checkValue } from './product-custom-modules.js';
import { parseFloorSpan, parseInlineList, sanitizeKeyDialogues, threadIds, validThreadId, priorityValue } from './memo2-yaml.js';
import { scopedGap } from './memo2-context.js';
import { clipNarrative, clipItemList } from './memo2-render.js';
import { sourceFloors, narrativeText, recordTitle } from './product-narrative.js';
import { factKey, factValue } from './product-person-profiles.js';
import { nameMentionAt } from './name-fold.js';
import { isScenePerson } from './product-dictionary.js';
import { foldName } from './persona-identity.js';
import { hasSpeechEvidence } from './memory-evidence.js';

export const DIY_UPDATE_MODES = Object.freeze(['overwrite', 'evolve', 'append']);
export const DIY_SCOPES = Object.freeze(['character', 'global']);
export const DIY_RECALL_MODES = Object.freeze(['always', 'search']);

export const DIY_UPDATE_MODE_LABELS = Object.freeze({
  overwrite: '覆盖式',
  evolve: '演进式',
  append: '追加式',
});

const THREAD_STATE_MAP = new Map([
  ['新增', 'accepted'],
  ['建立', 'accepted'],
  ['进行中', 'accepted'],
  ['推进', 'accepted'],
  ['延续', 'accepted'],
  ['完结', 'completed'],
  ['完成', 'completed'],
  ['已兑现', 'completed'],
  ['已解决', 'completed'],
  ['取消', 'canceled'],
  ['作废', 'canceled'],
  ['放弃', 'canceled'],
  ['accepted', 'accepted'],
  ['in_progress', 'accepted'],
  ['completed', 'completed'],
  ['canceled', 'canceled'],
  ['declined', 'declined'],
]);

export function threadStateLabel(state) {
  return ({
    accepted: '新增/进行中',
    proposed: '待确认',
    in_progress: '推进中',
    completed: '已完结',
    canceled: '已取消',
    declined: '已拒绝',
  })[state] ?? '进行中';
}

export function isTerminalThreadState(state) {
  return ['completed', 'canceled', 'cancelled', 'resolved', 'declined'].includes(String(state ?? '').toLowerCase());
}

function stableRecordId(prefix, seed) {
  return `${prefix}-${sha256(seed).slice(0, 16)}`;
}

function scopeOf(row) {
  return JSON.stringify([row.scopeKey ?? row.scope ?? row.story, row.branch, row.visibility]);
}

function lastObserved(row) {
  return row.observed_tick ?? row.tick ?? sourceFloors(row).at(-1) ?? row.floorRange?.[1] ?? -1;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

export function eventSubjects(values, participants, names = new Map()) {
  const canonical = n => names.get(foldName(n)) ?? n;
  const seen = new Set(participants.map(n => foldName(canonical(n))));
  return values.map(canonical).filter(n => {
    const key = foldName(n);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Build once per projection. Null marks a spelling shared by multiple owners.
function subjectNames(lexicon) {
  const names = new Map();
  for (const e of (lexicon?.entries ?? []).filter(isScenePerson)) {
    const ambiguous = new Set((e.ambiguous ?? []).map(foldName));
    for (const form of [e.name, ...(e.aliases ?? [])]) {
      const word = foldName(form);
      if ([...word].length < 2) continue;
      for (const token of [word, ...word.split(/[\s.\u00b7\u30fb-]+/u)]) {
        if ([...token].length < 2) continue;
        const conflict = ambiguous.has(word) || ambiguous.has(token) || names.has(token) && names.get(token) !== e.name;
        names.set(token, conflict ? null : e.name);
      }
    }
  }
  return names;
}

function mentionedSubjects(beat, names) {
  const fields = [beat.title, ...(beat.searchCues ?? []), ...(beat.evolutionSteps ?? [])].filter(Boolean).map(foldName);
  const found = [];
  for (const [word, name] of names) {
    if (name && fields.some(s => {
      for (let i=s.indexOf(word); i>=0; i=s.indexOf(word,i+word.length)) {
        if (nameMentionAt(s,word,i)) return true;
      }
      return false;
    })) found.push(name);
  }
  return found;
}

const noDelta = value => !value || /^(?:null|undefined|unknown|none|n\/a|no[-_ ]?(?:op|change)|unchanged|same as before|未知|无|空|未变|无变化|无变动|不变|同上|维持原状|[|>][+-]?|\[\]|\{\})$/iu.test(value);

function deltaText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return noDelta(text) ? '' : text;
}

function proofMetadata(row) {
  const salience = priorityValue(row?.salience);
  const refs = row?.proof_refs ? threadIds(row.proof_refs) : [];
  return { ...(salience ? { salience } : {}), ...(refs.length ? { proof_refs: refs } : {}) };
}

export function foldThreads(rows = [], { asOf = Infinity } = {}) {
  const byTitle = new Map(), byId = new Map(), byRef = new Map(), chains = [];
  const skipped = new WeakMap();
  const ordered = rows.filter(r => r && !['retracted', 'superseded'].includes(r.lifecycleState))
    .map(row => ({ row, tick: lastObserved(row), scope: scopeOf(row) }))
    .filter(x => x.tick <= asOf)
    .sort((a, b) => a.tick - b.tick || (a.row.commit_seq ?? 0) - (b.row.commit_seq ?? 0));
  for (const { row, tick, scope } of ordered) {
    const title = String(row.threadTitle || row.title || recordTitle(row) || '').trim();
    const ref = row.id ?? stableRecordId('thread-row', [scope, tick, title, row.content]);
    const key = JSON.stringify([scope, foldName(title) || ref]);
    const refKey = JSON.stringify([scope, ref]);
    if (byRef.has(refKey)) continue;
    const group = byTitle.get(key) ?? [];
    const actors = unique(row.participants ?? []);
    const op = String(row.op ?? '').toUpperCase();
    const prev = row.prev_ref ? byRef.get(JSON.stringify([scope, row.prev_ref])) : null;
    if (row.prev_ref && (!prev || (prev.history.at(-1).ref !== row.prev_ref && skipped.get(prev) !== row.prev_ref))) continue;
    const id = row.thread_id || prev?.thread_id;
    if (prev && id !== prev.thread_id) continue;
    const epoch = Number(row.epoch) || (op === 'REOPEN' ? (prev?.epoch ?? 1) + 1 : prev?.epoch ?? 1);
    const idKey = JSON.stringify([scope, id, epoch]);
    let chain = id ? byId.get(idKey) : null;
    if (op === 'REOPEN' && (!prev || !isTerminalThreadState(prev.state) || epoch !== prev.epoch + 1)) continue;
    if (op !== 'REOPEN' && prev && chain !== prev) continue;
    const declared = typeof row.immutable_anchor === 'string' ? { origin_text: row.immutable_anchor } : row.immutable_anchor;
    const anchor = deltaText(declared?.origin_text);
    if (!id && op !== 'CREATE') {
      const matches = group.filter(g => !isTerminalThreadState(g.state)
        && (!actors.length || !g.participants.size || actors.some(p => g.participants.has(foldName(p))))
        && (!anchor || anchor === g.immutable_anchor.origin_text));
      if (matches.length === 1) chain = matches[0];
      if (!matches.length && group.length && group.every(g => isTerminalThreadState(g.state))) continue;
    }
    if (chain && isTerminalThreadState(chain.state)) continue;
    const delta = typeof row.mutable_progress === 'string' ? { delta: row.mutable_progress } : row.mutable_progress;
    const text = deltaText(delta?.delta ?? row.content ?? row.description ?? row.body);
    const body = op === 'NOOP' || op === 'UNCHANGED' || (chain && text === title) ? '' : text;
    const status = String(delta?.status || row.state || chain?.state || 'accepted').toLowerCase();
    const closing = isTerminalThreadState(status) || ['CANCEL', 'RESOLVE', 'REVOKE', 'CLEAR'].includes(op);
    const trigger = deltaText(delta?.next_trigger);
    if (!body && !closing && !trigger && (chain || !anchor)) {
      if (chain) {
        skipped.set(chain, ref);
        byRef.set(refKey, chain);
      }
      continue;
    }
    if (!chain) {
      const thread_id = id || stableRecordId('thread', [scope, ref]);
      const incomplete = !anchor && (row.threadStatus || op === 'UPDATE' || tick < 0);
      const immutable_anchor = {
        ...declared, origin_ref: incomplete ? null : ref, origin_tick: incomplete ? null : tick,
        origin_text: anchor || (incomplete ? '' : body),
      };
      chain = { thread_id, epoch, immutable_anchor, history: [], participants: new Map(), ambiguous: Boolean(!id && group.length) };
      if (chain.ambiguous) for (const peer of group) peer.ambiguous = true;
      group.push(chain);
      byTitle.set(key, group);
      byId.set(JSON.stringify([scope, thread_id, epoch]), chain);
      chains.push(chain);
    }
    for (const p of actors) chain.participants.set(foldName(p), p);
    skipped.delete(chain);
    chain.state = op === 'RESOLVE' || status === 'resolved' ? 'completed'
      : ['CANCEL', 'REVOKE', 'CLEAR'].includes(op) || status === 'cancelled' ? 'canceled' : status;
    chain.mutable_progress = {
      ...chain.mutable_progress, ...delta, ref, tick, status: chain.state,
      ...(trigger || chain.mutable_progress?.next_trigger ? { next_trigger: trigger || chain.mutable_progress.next_trigger } : {}),
      delta: body || chain.mutable_progress?.delta || chain.immutable_anchor.origin_text,
    };
    chain.history.push({ ref, tick, body, knownBy: extractKnownBy(row),
      ...proofMetadata(row), linked: Boolean(row.provenance?.linked || row.eventRef || row.quote_refs?.length || row.proof_refs?.length) });
    chain.latest = row;
    byRef.set(refKey, chain);
  }
  return chains.map(({ latest, participants, ...chain }) => {
    const { immutable_anchor: a, history } = chain;
    const pins = [a.naming_constraints, a.triggers, a.terms].flat().filter(x => typeof x === 'string');
    const content = unique([a.origin_text, ...pins, ...history.map(h => h.body)]).join('\n');
    return {
      ...latest, ...chain, content, participants: [...participants.values()],
      historyCount: history.length - 1, historyIds: history.slice(0, -1).map(h => h.ref),
    };
  });
}

export function renderThread(record, cap = 260) {
  return renderThreadParts(record, cap).content;
}

export function renderThreadParts(record, cap = 260) {
  const budget = Math.max(0, Math.floor(Number(cap) || 0));
  const a = record.immutable_anchor ?? {};
  const pins = [a.naming_constraints, a.triggers, a.terms].flat().filter(x => typeof x === 'string');
  const originTick = a.origin_tick;
  const latestTick = record.mutable_progress?.tick ?? lastObserved(record);
  const longEvolved = !pins.length && Number.isSafeInteger(originTick) && Number.isSafeInteger(latestTick)
    && latestTick - originTick >= 200 && (record.history?.length ?? 0) >= 3;
  const initial = longEvolved ? '' : unique([...pins, a.origin_text]).join('\n');
  const latest = String(record.mutable_progress?.delta || record.content || '');
  const seen = new Set([a.origin_text, latest]);
  const mids = [];
  for (const h of record.history ?? []) {
    if (!h.body || seen.has(h.body)) continue;
    seen.add(h.body);
    mids.push(h);
  }
  if (longEvolved) {
    const omitted = mids.map(h => h.ref);
    return { origin: '', progress: '', history: '', content: clipNarrative(latest, budget), omitted };
  }
  const pack = (origin, rows, progress, omitted = []) => {
    const history = rows.map(h => h.body).join('\n');
    const content = unique([origin, history, progress]).join('\n');
    const split = Boolean(origin && progress && origin !== progress);
    return { origin: split ? origin : '', progress: split ? progress : '', history: split ? history : '', content, omitted };
  };
  const full = pack(initial, mids, latest);
  if (full.content.length <= budget) return full;
  const omitted = mids.map(h => h.ref);
  if (!initial || !latest || initial === latest || budget < 5) {
    return pack('', [], clipNarrative(latest || initial, budget), omitted);
  }
  const room = budget - 1;
  const first = Math.min(initial.length, Math.max(room - latest.length, Math.floor(room / 2)));
  const origin = clipNarrative(initial, first, { pivot: pins[0] || '' });
  const progress = clipNarrative(latest, room - origin.length);
  let spare = budget - origin.length - progress.length - 1;
  const keep = new Set();
  const ranked = [...mids].sort((a, b) =>
    Number(Boolean(b.linked)) - Number(Boolean(a.linked))
    || (b.salience ?? 3) - (a.salience ?? 3) || b.tick - a.tick);
  for (const h of ranked) {
    if (h.body.length + 1 > spare) continue;
    keep.add(h);
    spare -= h.body.length + 1;
  }
  return pack(origin, mids.filter(h => keep.has(h)), progress, mids.filter(h => !keep.has(h)).map(h => h.ref));
}

function matchSourceRefs(floorSpec, sourceMessages) {
  const list = Array.isArray(sourceMessages) ? sourceMessages : [];
  if (!list.length) return [];
  const requested = parseFloorSpan(floorSpec);
  const byIndex = new Map(list.map(m => [m.index, m]));
  let matched = requested.map(n => byIndex.get(n)).filter(Boolean);
  if (!matched.length && requested.length) {
    const lo = requested[0], hi = requested.at(-1);
    matched = list.filter(m => m.index >= lo && m.index <= hi);
  }
  if (!matched.length) matched = list;
  return matched.map(m => ({
    sourceId: m.id,
    version: m.version,
    hash: m.hash,
    contentHash: m.contentHash,
    ...(m.fragmentId ? { fragmentId: m.fragmentId } : {}),
  }));
}

function matchDiyDefinition(item, definitions) {
  const summaryMods = activeModules(definitions ?? []).filter(m => m.mode === 'summary');
  if (!summaryMods.length) return null;
  const modHint = foldName(item.module ?? '');
  const fieldHint = foldName(item.field ?? '');
  for (const mod of summaryMods) {
    const modMatches = !modHint || foldName(mod.name) === modHint || foldName(mod.id) === modHint;
    if (!modMatches) continue;
    for (const f of mod.fields ?? []) {
      if (foldName(f.label) === fieldHint || foldName(f.id) === fieldHint || moduleField(mod.id, f.id) === item.field) {
        return { mod, field: f };
      }
    }
  }
  // Secondary pass: unique field label match across all enabled summary modules
  if (fieldHint) {
    const hits = [];
    for (const mod of summaryMods) {
      for (const f of mod.fields ?? []) {
        if (foldName(f.label) === fieldHint || foldName(f.id) === fieldHint) hits.push({ mod, field: f });
      }
    }
    if (hits.length === 1) return hits[0];
  }
  return null;
}

function coerceDiyValue(raw, type) {
  if (type === 'number') {
    const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/[,，\s]/g, ''));
    if (Number.isFinite(n)) return n;
    return null;
  }
  if (type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    const s = String(raw ?? '').trim().toLowerCase();
    if (['true', '是', '有', '开启', '已达成'].includes(s)) return true;
    if (['false', '否', '无', '关闭', '未达成'].includes(s)) return false;
    return null;
  }
  const text = String(raw ?? '').trim();
  return text || null;
}

function normalizeLocation(loc) {
  if (Array.isArray(loc)) return loc.map(s => String(s ?? '').trim()).filter(Boolean).join('、');
  return String(loc ?? '').trim();
}

function normalizeEventStatus(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '进行中';
  if (/^(?:完结|已完结|完成|已完成|结束|已结束|落幕|已落幕|completed)$/i.test(s)) return '已完结';
  if (/^(?:取消|已取消|作废|中止|canceled)$/i.test(s)) return '已取消';
  if (/^(?:推进|推进中|延续|进行中|持续|in_progress|active)$/i.test(s)) return '进行中';
  return s.slice(0, 24);
}

export function normalizeCharacterRole(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^(?:主角|男主|女主|男主角|女主角|核心主角|第一主角|lead)$/iu.test(s)) return 'lead';
  if (/^(?:主要角色|重要配角|核心配角|主要配角|重要角色|核心角色|主要人物|重要|核心|core)$/iu.test(s)) return 'core';
  if (/^(?:配角|常驻配角|常规配角|次要角色|次要配角|support)$/iu.test(s)) return 'support';
  if (/^(?:客串|次要客串|阶段角色|临时角色|guest)$/iu.test(s)) return 'guest';
  if (/^(?:龙套|路人|杂兵|背景角色|一次性角色|过场角色|边缘角色|mob)$/iu.test(s)) return 'mob';
  return '';
}

/**
 * Extract the current point-in-time endpoint when an event's temporal text is a multi-day
 * evolution span (e.g. "2010-05-18 晚间 至 2010-06-21 晚间 19:55" -> "2010-06-21 晚间 19:55"),
 * while keeping same-day hour ranges ("2010-06-21 19:00 至 19:55") intact so the date isn't lost.
 */
export function extractLatestPointTime(rawTime) {
  const s = String(rawTime ?? '').trim();
  if (!s) return '';
  const parts = s.split(/\s+(?:至|到|~|～|—|--)\s+/u).map(p => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const tail = parts.at(-1);
    if (/(?:\d{4}[-年/.]\d{1,2}|\d{1,2}月\d{1,2}[日号]|第\s*\d+\s*[天日章回周])/u.test(tail)) {
      return tail;
    }
  }
  return s;
}

function normalizeEvolutionSteps(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map(s => String(s ?? '').trim()).filter(Boolean).slice(0, 12);
  }
  const text = String(raw).trim();
  if (!text) return [];
  return text.split(/\n+/).map(line => line.replace(/^[-•*]\s*/, '').trim()).filter(Boolean).slice(0, 12);
}

export function toFloorSpans(floors = []) {
  const sorted = [...new Set((Array.isArray(floors) ? floors : []).filter(n => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b);
  if (!sorted.length) return [];
  const spans = [];
  let lo = sorted[0], hi = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] <= hi + 1) hi = sorted[i];
    else { spans.push([lo, hi]); lo = sorted[i]; hi = sorted[i]; }
  }
  spans.push([lo, hi]);
  return spans;
}

/**
 * Format sorted floor integers into compact disjoint span labels, e.g.:
 * [401,402,403,588,589,590] -> "第 401–403、588–590 楼"
 */
export function formatFloorSpans(floors = []) {
  const spans = toFloorSpans(floors);
  if (!spans.length) return '';
  const shown = spans.slice(0, 5).map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join('、');
  return `第 ${shown}${spans.length > 5 ? ' 等' : ''} 楼`;
}

function resolveTargetEvent(targetSpec, existingEventIndex) {
  if (!targetSpec || !existingEventIndex) return null;
  const raw = String(targetSpec).trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (existingEventIndex.byCode?.has(upper)) return existingEventIndex.byCode.get(upper);
  const codeHit = /\b(E\d+)\b/i.exec(raw);
  if (codeHit && existingEventIndex.byCode?.has(codeHit[1].toUpperCase())) {
    return existingEventIndex.byCode.get(codeHit[1].toUpperCase());
  }
  const folded = foldName(raw);
  if (existingEventIndex.byTitle?.has(folded)) return existingEventIndex.byTitle.get(folded);
  for (const [titleKey, meta] of existingEventIndex.byTitle?.entries() ?? []) {
    if (titleKey.length >= 4 && (titleKey.includes(folded) || folded.includes(titleKey))) return meta;
  }
  return null;
}

function stripOuterQuotes(s) {
  let text = String(s ?? '').trim();
  while (
    text.length >= 2 &&
    ((text.startsWith('「') && text.endsWith('」')) ||
      (text.startsWith('“') && text.endsWith('”')) ||
      (text.startsWith('『') && text.endsWith('』')) ||
      (text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function parseDialogueCandidates(rawList, defaultSpeaker = '') {
  const items = sanitizeKeyDialogues(rawList);
  const parsed = [];
  const displayStrings = [];
  for (const item of items) {
    if (!item) continue;
    if (typeof item === 'object') {
      const speaker = String(item.speaker || defaultSpeaker || '').trim();
      const to = String(item.to || '').trim();
      const text = stripOuterQuotes(item.text);
      const context = String(item.context || '').trim();
      const meaning = String(item.meaning || '').trim();
      if (!text) continue;
      const payload = /[\r\n]/u.test(item.text) ? item.text : text;
      displayStrings.push((speaker ? speaker + (to ? '对' + to : '') + '：' : '') + payload);
      if (speaker) parsed.push({ speaker, to, text, context, meaning, floors: item.floors });
      continue;
    }
    const rawStr = String(item).trim();
    if (!rawStr || /^(?:无|空|null|none|\[\])$/i.test(rawStr)) continue;
    displayStrings.push(/[\r\n]/u.test(item) ? item : stripOuterQuotes(rawStr));
    let body = rawStr;
    let context = '';
    const ctxMatch = /^(.*[”」』"])\s*[（(]([^）)]{1,120})[）)]\s*$/u.exec(body);
    if (ctxMatch) {
      body = ctxMatch[1].trim();
      context = ctxMatch[2].trim();
    }
    let speaker = defaultSpeaker;
    let to = '';
    let quotePart = body;
    const prefixMatch = /^(?:([^：:「“"（(\s]{1,24}?)\s*(?:对|向)\s*([^：:「“"（(\s]{1,24}?)|(?:对|向)\s*([^：:「“"（(\s]{1,24}?)|([^：:「“"（(\s]{1,24}?))\s*[：:]\s*([\s\S]+)$/u.exec(body);
    if (prefixMatch) {
      if (prefixMatch[1]) { speaker = prefixMatch[1].trim(); to = prefixMatch[2].trim(); }
      else if (prefixMatch[3]) { to = prefixMatch[3].trim(); }
      else if (prefixMatch[4]) { speaker = prefixMatch[4].trim(); }
      quotePart = prefixMatch[5].trim();
    }
    const quotedInner = /[“「『"]([^”」』"]+)[”」』"]/u.exec(quotePart);
    const text = stripOuterQuotes(quotedInner ? quotedInner[1] : quotePart);
    if (speaker && text) parsed.push({ speaker, to, text, context, meaning: '' });
  }
  return { parsed, displayStrings: [...new Set(displayStrings.filter(Boolean))] };
}

function resolveVerifiedDialogues(candidates, sourceMessages = []) {
  const verified = [];
  const extraRefs = [];
  for (const cand of candidates ?? []) {
    if (!cand?.speaker || !cand?.text) continue;
    let matchedText = cand.text;
    let hits = (sourceMessages ?? []).filter(m => hasSpeechEvidence(m.text, matchedText, cand.speaker));
    if (!hits.length) {
      for (const seg of cand.text.split(/[。！？；\n]+/u).map(s => stripOuterQuotes(s)).filter(s => s.length >= 4)) {
        const subHits = (sourceMessages ?? []).filter(m => hasSpeechEvidence(m.text, seg, cand.speaker));
        if (subHits.length) {
          matchedText = seg;
          hits = subHits;
          break;
        }
      }
    }
    if (!hits.length) continue;
    const refs = hits.map(m => ({
      sourceId: m.id,
      version: m.version,
      hash: m.hash,
      contentHash: m.contentHash,
      ...(m.fragmentId ? { fragmentId: m.fragmentId } : {}),
    }));
    extraRefs.push(...refs);
    verified.push({
      speaker: cand.speaker,
      ...(cand.to ? { to: cand.to } : {}),
      text: matchedText,
      ...(cand.context ? { context: cand.context } : {}),
      ...(cand.meaning ? { meaning: cand.meaning } : {}),
      sourceRefs: refs,
    });
  }
  return { verified, extraRefs };
}

function mergeUniqueRefs(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const r of list ?? []) {
      if (!r?.sourceId) continue;
      const k = `${r.sourceId}\0${r.fragmentId ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(r);
    }
  }
  return out;
}

const GENERIC_AUDIENCE_RE = /^(?:公开|全员|众人|在场众人|所有人|大家|未知|无|未注明|旁人|路人)$/u;

/**
 * Slim wide-span sourceRefs (e.g. 50 SHA-256 objects per attribute/awareness row on a 50-floor batch)
 * down to anchor refs (start, end, dialogue/starred floors, and entity-evidence hits) while preserving
 * exact floorSpans for lossless floor display, starring, and timeline sorting.
 */
function compactAnchorRefs(refs, sourceMessages, {
  mustKeepRefs = [],
  mustMatchTerms = [],
  starredFloorSet = null,
  maxRefs = 4,
} = {}) {
  const byId = new Map((sourceMessages ?? []).map(m => [`${m.id}\0${m.fragmentId ?? ''}`, m]));
  const msgOf = r => byId.get(`${r?.sourceId ?? ''}\0${r?.fragmentId ?? ''}`) || (sourceMessages ?? []).find(s => s.id === r?.sourceId);
  const refFloors = [...new Set((refs ?? []).map(r => msgOf(r)?.index).filter(Number.isInteger))].sort((a, b) => a - b);
  if (!Array.isArray(refs) || refs.length <= maxRefs) {
    return { refs: Array.isArray(refs) ? refs : [], refFloors, floorSpans: null };
  }
  const refKey = r => `${r.sourceId}\0${r.fragmentId ?? ''}`;
  const keepKeys = new Set([refKey(refs[0]), refKey(refs.at(-1))]);
  for (const r of mustKeepRefs ?? []) {
    if (r?.sourceId) keepKeys.add(refKey(r));
  }
  if (starredFloorSet && starredFloorSet.size) {
    let starCount = 0;
    for (const r of refs) {
      const idx = msgOf(r)?.index;
      if (Number.isInteger(idx) && starredFloorSet.has(idx)) {
        keepKeys.add(refKey(r));
        if (++starCount >= 4) break;
      }
    }
  }
  const cleanTerms = [...new Set((mustMatchTerms ?? []).map(t => String(t ?? '').trim()).filter(t => t.length >= 2))].slice(0, 8);
  if (cleanTerms.length) {
    const coveredText = () => refs
      .filter(r => keepKeys.has(refKey(r)))
      .map(r => String(msgOf(r)?.text ?? ''))
      .join('\n');
    let textBlob = coveredText();
    for (const term of cleanTerms) {
      if (textBlob.includes(term)) continue;
      const hit = refs.find(r => String(msgOf(r)?.text ?? '').includes(term));
      if (hit) {
        keepKeys.add(refKey(hit));
        textBlob += `\n${String(msgOf(hit)?.text ?? '')}`;
      }
    }
  }
  const slimmed = refs.filter(r => r?.sourceId && keepKeys.has(refKey(r)));
  return {
    refs: slimmed.length ? slimmed : [refs[0], refs.at(-1)],
    refFloors,
    floorSpans: toFloorSpans(refFloors),
  };
}

/**
 * Convert parsed Memo 2.0/2.2 Event-Centric YAML into a valid standard DraftBundle
 * compatible with MemoryRepository, validateDraftBundle, batch management & archives.
 */
export function memo2ToDraftBundle(parsed, { sourceMessages = [], bridgeMessages = [], customModules = [], starredFloors = [], existingEventIndex = null, existingFacts = [], proseCleanEnabled = true } = {}) {
  if (parsed?._format === 'legacy_json' && parsed.rawBundle) {
    return clone(parsed.rawBundle);
  }

  const starredFloorSet = new Set();
  const starredIdSet = new Set();
  for (const s of Array.isArray(starredFloors) ? starredFloors : []) {
    if (Number.isInteger(s?.floorIndex) && s.floorIndex >= 0) starredFloorSet.add(s.floorIndex);
    if (typeof s?.sourceId === 'string' && s.sourceId.trim()) starredIdSet.add(s.sourceId.trim());
  }
  for (const m of sourceMessages ?? []) {
    if (m?.id && starredIdSet.has(String(m.id)) && Number.isInteger(m.index)) starredFloorSet.add(m.index);
  }

  const allSourceRefs = matchSourceRefs([], sourceMessages);
  const bridgeRefs = (bridgeMessages ?? []).map(m => ({
    sourceId: m.id,
    version: m.version,
    hash: m.hash,
    contentHash: m.contentHash,
    ...(m.fragmentId ? { fragmentId: m.fragmentId } : {}),
  }));
  const floors = sourceMessages.map(m => m.index).filter(Number.isInteger);
  const minFloor = floors.length ? Math.min(...floors) : 0;
  const maxFloor = floors.length ? Math.max(...floors) : 0;

  const events = [];
  const summaryView = [];
  const relationshipChanges = [];
  const commitmentChanges = [];
  const entityFactChanges = [];
  const awarenessChanges = [];
  const personaChanges = [];
  const performanceHints = [];
  const confirmedFactKeys = new Set(
    (Array.isArray(existingFacts) ? existingFacts : [])
      .filter(f => f && f.confirmed === true)
      .map(f => `${foldName(f.entity ?? f.entityId ?? '')}\0${foldName(f.field ?? f.key ?? '')}`)
  );

  const pushEventRecord = (rawEv, idx, isUpdate = false) => {
    const body = String(rawEv.body ?? rawEv.summary ?? '').trim();
    const targetMeta = resolveTargetEvent(rawEv.targetEvent, existingEventIndex);
    const title = String(rawEv.title ?? '').trim() || targetMeta?.title || body.slice(0, 28);
    if (!body && !title) return;
    const baseRefs = matchSourceRefs(rawEv.floors, sourceMessages);
    const participants = parseInlineList(rawEv.participants);
    const searchCues = parseInlineList(rawEv.searchCues);
    const knownBy = parseInlineList(rawEv.knownBy);
    const infoGap = String(rawEv.infoGap ?? '').trim();
    const location = normalizeLocation(rawEv.location);
    const time = String(rawEv.time ?? '').trim();
    const evolutionSteps = normalizeEvolutionSteps(rawEv.evolution);
    const { parsed: dialogueCands, displayStrings: focusDialogues } = parseDialogueCandidates(rawEv.keyDialogues ?? rawEv.QUOTES, '');
    const { verified: verifiedEventDialogues, extraRefs: dialogueRefs } = resolveVerifiedDialogues(dialogueCands, sourceMessages);
    const fullRefs = mergeUniqueRefs(baseRefs, dialogueRefs);
    const eventStatus = normalizeEventStatus(rawEv.status);
    const effectiveParticipants = participants.length ? participants : (targetMeta?.participants ?? []);
    const effectiveKnownBy = knownBy.length || Array.isArray(rawEv.knownBy) ? knownBy : [...(targetMeta?.knownBy ?? effectiveParticipants)];
    const { refs, refFloors, floorSpans } = compactAnchorRefs(fullRefs, sourceMessages, {
      mustKeepRefs: dialogueRefs,
      mustMatchTerms: [...effectiveParticipants, location].filter(Boolean),
      starredFloorSet,
      maxRefs: 4,
    });
    const eventKey = targetMeta?.eventKey || stableRecordId('evk', [foldName(title) || idx, minFloor]);
    const id = stableRecordId(isUpdate ? 'm2-ev-upd' : 'm2-micro', [minFloor, maxFloor, idx, eventKey, title, fullRefs.map(r => r.sourceId)]);
    const hasStar = refFloors.some(f => starredFloorSet.has(f));
    const salience = priorityValue(rawEv.salience);
    const importance = priorityValue(rawEv.importance, 10);
    const level = priorityValue(rawEv.importanceLevel);
    const links = threadIds(rawEv.thread_ids);
    const sourceSpans = [...new Set([rawEv.source_spans].flat().flatMap(parseFloorSpan).filter(n => refFloors.includes(n)))];
    const quoteRefs = threadIds(rawEv.quote_refs).filter(id => dialogueRefs.some(r => r.sourceId === id));
    const sourceIds = threadIds(rawEv.source_refs).filter(id => refs.some(r => r.sourceId === id));
    const recallSummaryText = clipNarrative(body || evolutionSteps.at(-1) || title, 180,
      { beats: [{ description: body, starred: hasStar, salience }] });
    events.push({
      id,
      memo2Version: 2,
      summaryTier: 'micro',
      eventKey,
      ...(targetMeta?.id ? { updatesEventId: targetMeta.id } : {}),
      eventStatus,
      ...(salience ? { salience } : {}),
      ...(level ? { importanceLevel: level } : {}),
      ...(links.length ? { thread_ids: links } : {}),
      ...(sourceSpans.length ? { source_spans: sourceSpans } : {}),
      ...(sourceIds.length ? { source_refs: sourceIds } : {}),
      ...(quoteRefs.length ? { quote_refs: quoteRefs } : {}),
      ...(evolutionSteps.length ? { evolutionSteps } : {}),
      ...(focusDialogues.length ? { focusDialogues } : {}),
      ...(verifiedEventDialogues.length ? { keyDialogues: verifiedEventDialogues } : {}),
      ...(hasStar ? { starred: true } : {}),
      title,
      description: body || evolutionSteps.join('\n') || title,
      recallSummary: recallSummaryText,
      participants: effectiveParticipants,
      ...(rawEv.subjects != null ? { subjects: eventSubjects(parseInlineList(rawEv.subjects), effectiveParticipants) } : {}),
      location: location || undefined,
      temporal: time ? { occurredAt: time } : undefined,
      tags: searchCues,
      searchCues,
      knownBy: effectiveKnownBy,
      ...(infoGap ? { infoGap } : {}),
      floorRange: refFloors.length ? [Math.min(...refFloors), Math.max(...refFloors)] : [minFloor, maxFloor],
      ...(floorSpans ? { floorSpans } : {}),
      state: eventStatus === '已完结' ? 'completed' : eventStatus === '已取消' ? 'canceled' : 'accepted',
      epistemicStatus: 'observed',
      perspective: 'third_person',
      importance: hasStar ? 10 : importance ?? (salience ? salience * 2 : 7),
      sourceRefs: refs,
    });

    const knownFolded = new Set();
    for (const person of effectiveKnownBy) {
      const cleanPerson = String(person ?? '').trim();
      if (!cleanPerson || GENERIC_AUDIENCE_RE.test(cleanPerson)) continue;
      const pk = foldName(cleanPerson);
      if (!pk || knownFolded.has(pk)) continue;
      knownFolded.add(pk);
      const awareRefs = compactAnchorRefs(fullRefs, sourceMessages, {
        mustMatchTerms: [cleanPerson],
        maxRefs: 3,
      });
      awarenessChanges.push({
        id: stableRecordId('m2-aware', [id, cleanPerson, 'known']),
        memo2Version: 2,
        standaloneRecall: false,
        eventRef: id,
        person: cleanPerson,
        knowledge: `${title}：${recallSummaryText}`,
        ...(infoGap ? { infoGap } : {}),
        status: 'known',
        via: 'witnessed',
        learnedAt: time || { kind: 'unknown' },
        ...(awareRefs.floorSpans ? { floorSpans: awareRefs.floorSpans } : {}),
        epistemicStatus: 'observed',
        sourceRefs: awareRefs.refs,
      });
    }
    if (infoGap) {
      const candidateActors = [...new Set([
        ...effectiveParticipants,
        ...(parsed?.characterUpdates ?? []).map(c => String(c?.name ?? '').trim()),
      ].filter(n => n && !GENERIC_AUDIENCE_RE.test(n)))];
      for (const actor of candidateActors) {
        const ak = foldName(actor);
        if (!ak || knownFolded.has(ak) || !infoGap.includes(actor)) continue;
        const gapClause = scopedGap(infoGap, actor);
        if (!gapClause) continue;
        const gapRefs = compactAnchorRefs(fullRefs, sourceMessages, {
          mustMatchTerms: [actor],
          maxRefs: 3,
        });
        awarenessChanges.push({
          id: stableRecordId('m2-aware-gap', [id, actor, infoGap.slice(0, 40)]),
          memo2Version: 2,
          eventRef: id,
          person: actor,
          knowledge: `${title}（信息差）：${gapClause}`,
          status: 'explicitly_unaware',
          via: 'unknown',
          learnedAt: { kind: 'unknown' },
          ...(gapRefs.floorSpans ? { floorSpans: gapRefs.floorSpans } : {}),
          epistemicStatus: 'observed',
          sourceRefs: gapRefs.refs,
        });
      }
    }
  };

  // 1A. 事件更新（覆盖式演进更新已有事件）
  for (const [idx, upd] of (parsed?.eventUpdates ?? []).entries()) {
    pushEventRecord(upd, idx, true);
  }
  // 1B. 新增事件（同时兼容旧版小总结）
  for (const [idx, micro] of (parsed?.microSummaries ?? []).entries()) {
    pushEventRecord(micro, idx, Boolean(micro.targetEvent));
  }

  // 2. 批次锚点（仅供旧存档兼容与覆盖校验；不向用户展示“大总结”）
  const macro = parsed?.macroSummary;
  const macroText = String(macro?.summary ?? '').trim() ||
    [...new Set(events.map(e => e.title).filter(Boolean))].join('、');
  const macroParticipants = parseInlineList(macro?.participants).length
    ? parseInlineList(macro?.participants)
    : [...new Set(events.flatMap(e => e.participants ?? []))];
  const macroLocation = normalizeLocation(macro?.location) ||
    [...new Set(events.map(e => e.location).filter(Boolean))].slice(0, 4).join('、');
  const macroTime = String(macro?.time ?? '').trim() ||
    events.map(e => e.temporal?.occurredAt).find(Boolean) || '';
  const newAliases = parsed?.newAliases && typeof parsed.newAliases === 'object' ? parsed.newAliases : {};

  if (macroText) {
    const macroCompact = compactAnchorRefs(allSourceRefs, sourceMessages, {
      mustMatchTerms: macroParticipants,
      starredFloorSet,
      maxRefs: 4,
    });
    summaryView.push({
      id: stableRecordId('m2-macro', [minFloor, maxFloor, macroText.slice(0, 80)]),
      memo2Version: 2,
      summaryTier: 'macro',
      floorIndex: maxFloor,
      floorRange: [minFloor, maxFloor],
      ...(macroCompact.floorSpans ? { floorSpans: macroCompact.floorSpans } : {}),
      title: macroTime ? `阶段脉络 · ${macroTime}` : '阶段脉络',
      text: macroText,
      description: macroText,
      participants: macroParticipants,
      location: macroLocation || undefined,
      temporal: macroTime ? { occurredAt: macroTime } : undefined,
      eventRefs: events.map(e => e.id),
      searchCues: parseInlineList(macro?.searchCues),
      ...(Object.keys(newAliases).length ? { newAliases } : {}),
      importance: 8,
      sourceRefs: macroCompact.refs,
    });
  }

  // 3. 关系演变 -> relationshipChanges (append-only evolution milestones with knownBy)
  for (const [idx, rel] of (parsed?.relationshipShifts ?? []).entries()) {
    const pair = parseInlineList(rel.pair);
    const change = deltaText(rel.change);
    const stage = deltaText(rel.stage);
    if (pair.length < 2 || (!change && !stage)) continue;
    const rawRefs = matchSourceRefs(rel.floors, sourceMessages);
    const relCompact = compactAnchorRefs(rawRefs, sourceMessages, {
      mustMatchTerms: pair,
      starredFloorSet,
      maxRefs: 4,
    });
    const knownBy = parseInlineList(rel.knownBy);
    const time = String(rel.time ?? '').trim();
    relationshipChanges.push({
      id: stableRecordId('m2-rel', [minFloor, maxFloor, idx, pair, stage, change.slice(0, 60)]),
      memo2Version: 2,
      evolutionChain: true,
      ...proofMetadata(rel),
      from: pair[0],
      to: pair[1],
      stage: stage || '关系阶段推进',
      description: change || stage,
      knownBy: knownBy.length ? knownBy : [...pair],
      temporal: time ? { occurredAt: time } : undefined,
      ...(relCompact.floorSpans ? { floorSpans: relCompact.floorSpans } : {}),
      evidenceKind: 'shared_experience',
      epistemicStatus: 'observed',
      importance: 8,
      sourceRefs: relCompact.refs,
    });
  }

  // 4. 长期伏笔 -> commitmentChanges
  for (const [idx, thread] of (parsed?.longThreads ?? []).entries()) {
    const title = String(thread.title ?? '').trim();
    const initial = typeof thread.immutable_anchor === 'string'
      ? { origin_text: thread.immutable_anchor } : thread.immutable_anchor;
    const progress = typeof thread.mutable_progress === 'string'
      ? { delta: thread.mutable_progress } : thread.mutable_progress;
    const rawThreadStatus = String(thread.status ?? '新增').trim();
    const op = String(thread.op ?? '').toUpperCase();
    const state = op === 'RESOLVE' ? 'completed' : ['CANCEL', 'REVOKE', 'CLEAR'].includes(op)
      ? 'canceled' : THREAD_STATE_MAP.get(rawThreadStatus) ?? 'accepted';
    const isProgressing = /^(?:推进|推进中|延续|in_progress)$/i.test(rawThreadStatus) || op === 'UPDATE' || validThreadId(thread.prev_ref);
    const origin = deltaText(initial?.origin_text);
    const text = deltaText(progress?.delta ?? thread.content);
    const content = (isProgressing && text === title) || op === 'NOOP' || op === 'UNCHANGED' ? ''
      : text || (!isProgressing ? origin : '');
    if (!content && (!title || !isTerminalThreadState(state))) continue;
    const participants = parseInlineList(thread.participants);
    const knownBy = parseInlineList(thread.knownBy);
    const rawRefs = matchSourceRefs(thread.floors, sourceMessages);
    const threadCompact = compactAnchorRefs(rawRefs, sourceMessages, {
      mustMatchTerms: participants,
      starredFloorSet,
      maxRefs: 4,
    });
    const time = String(thread.time ?? '').trim();
    commitmentChanges.push({
      id: stableRecordId('m2-thread', [minFloor, maxFloor, idx, title, state, rawThreadStatus]),
      memo2Version: 2,
      title: title || content.slice(0, 28),
      threadTitle: title || content.slice(0, 28),
      ...proofMetadata(thread),
      ...(validThreadId(thread.thread_id) ? { thread_id: thread.thread_id } : {}),
      ...(validThreadId(thread.prev_ref) ? { prev_ref: thread.prev_ref } : {}),
      ...(Number.isSafeInteger(Number(thread.epoch)) && Number(thread.epoch) > 0 ? { epoch: Number(thread.epoch) } : {}),
      ...(thread.op ? { op: String(thread.op).toUpperCase() } : {}),
      ...(!isProgressing && !isTerminalThreadState(state)
        ? { immutable_anchor: { ...initial, origin_text: origin || content } } : {}),
      mutable_progress: { ...progress, delta: content, status: state },
      ...(isProgressing ? { threadStatus: '推进中' } : {}),
      content: content || title,
      participants,
      state,
      knownBy: knownBy.length ? knownBy : [...participants],
      temporal: time ? { occurredAt: time } : undefined,
      ...(threadCompact.floorSpans ? { floorSpans: threadCompact.floorSpans } : {}),
      epistemicStatus: 'observed',
      importance: isTerminalThreadState(state) ? 6 : 8,
      sourceRefs: threadCompact.refs,
    });
  }

  // 5. 人物更新 -> entityFactChanges + personaChanges / performanceHints (innerLife + keyDialogues)
  const msgById = new Map((sourceMessages ?? []).map(m => [m.id, m]));
  for (const [cIdx, cu] of (parsed?.characterUpdates ?? []).entries()) {
    const name = String(cu?.name ?? '').trim();
    if (!name || /^(?:无|空|未知|null|none)$/i.test(name)) continue;
    const inferredRole = normalizeCharacterRole(cu.role);
    const baseRefs = matchSourceRefs(cu.floors, sourceMessages);
    const charCompact = compactAnchorRefs(baseRefs, sourceMessages, {
      mustMatchTerms: [name],
      starredFloorSet,
      maxRefs: 3,
    });
    const { parsed: dialogueCands } = parseDialogueCandidates(cu.keyDialogues, name);
    const { verified: verifiedDialogues, extraRefs: dialogueRefs } = resolveVerifiedDialogues(dialogueCands, sourceMessages);
    const mergedRefs = mergeUniqueRefs(baseRefs, dialogueRefs);
    let charFloorTime = '';
    for (let i = mergedRefs.length - 1; i >= 0; i--) {
      const m = msgById.get(mergedRefs[i]?.sourceId);
      if (m && String(m.text ?? '').includes(name) && typeof m.sceneTime === 'string' && m.sceneTime.trim()) {
        charFloorTime = m.sceneTime.trim();
        break;
      }
    }
    const personFold = foldName(name);
    const personEventTime = [...events]
      .reverse()
      .find(e => (e.participants ?? []).some(p => foldName(p) === personFold))
      ?.temporal?.occurredAt || '';
    const time = extractLatestPointTime(String(cu.time ?? '').trim() || charFloorTime || personEventTime || macroTime);

    const attrEntries = cu.attributes && typeof cu.attributes === 'object' && !Array.isArray(cu.attributes)
      ? Object.entries(cu.attributes)
      : [];
    for (const [rawField, rawVal] of attrEntries) {
      const field = canonicalLegacyFieldLabel(String(rawField ?? '').trim());
      const object = rawVal && typeof rawVal === 'object' ? rawVal : null;
      const source = object ?? (attrEntries.length === 1 ? cu : null);
      const meta = { ...factMetadata(source), ...(facetKey(field) === 'K_ITEMS' ? itemMetadata(source) : {}),
        ...proofMetadata(cu), ...proofMetadata(object) };
      const val = String(object ? object.name ?? object.value ?? object.to ?? '' : rawVal ?? '').trim();
      if (source && ['NOOP', 'UNCHANGED'].includes(itemOp(source))) continue;
      if (!field || (noDelta(val) && !CUSTODY_END.has(meta.op) && meta.op !== 'SCENE_EXIT')) continue;
      if (confirmedFactKeys.has(`${foldName(name)}\0${foldName(field)}`)) continue;
      entityFactChanges.push({
        id: stableRecordId('m2-char-fact', [minFloor, maxFloor, cIdx, name, field, val.slice(0, 60),
          ...(meta.item_id ? [meta.item_id, meta.rev, meta.op, meta.epoch] : Object.keys(meta).length ? [meta] : [])]),
        memo2Version: 2,
        entity: name,
        field,
        ...(rawField !== field ? { raw_field: rawField } : {}),
        ...meta,
        to: noDelta(val) ? null : val,
        ...(inferredRole ? { inferredRole } : {}),
        ...(time ? { temporal: { occurredAt: time } } : {}),
        ...(charCompact.floorSpans ? { floorSpans: charCompact.floorSpans } : {}),
        epistemicStatus: 'observed',
        importance: 7,
        sourceRefs: charCompact.refs,
      });
    }

    const personaShift = String(cu.personaShift ?? '').trim();
    const cleanPersona = /^(?:无|空|未变|null|none|\[\])$/i.test(personaShift) ? '' : personaShift;
    const innerLifeRaw = String(cu.innerLife ?? '').trim();
    const cleanInner = /^(?:无|空|未知|null|none|\[\])$/i.test(innerLifeRaw) ? '' : innerLifeRaw;
    const personaCompact = compactAnchorRefs(mergedRefs, sourceMessages, {
      mustKeepRefs: dialogueRefs,
      mustMatchTerms: [name],
      starredFloorSet,
      maxRefs: 4,
    });
    const singleQuoteContext = verifiedDialogues.length === 1 && verifiedDialogues[0]?.context
      ? String(verifiedDialogues[0].context).trim()
      : '';
    const innerLifeObj = cleanInner
      ? {
          stage: '本阶段心声',
          text: cleanInner,
          cause: cleanPersona || '',
          basis: 'observed',
          status: 'current',
          origin: 'source_monologue',
        }
      : null;

    if (cleanPersona) {
      personaChanges.push({
        id: stableRecordId('m2-char-persona', [minFloor, maxFloor, cIdx, name, cleanPersona.slice(0, 60)]),
        ...proofMetadata(cu),
        memo2Version: 2,
        subject: name,
        ...(inferredRole ? { inferredRole } : {}),
        aspect: '阶段变化',
        object: '当前处境',
        context: singleQuoteContext || '本阶段剧情',
        scope: '剧情阶段',
        expiresAt: null,
        description: cleanPersona,
        ...(time ? { temporal: { occurredAt: time } } : {}),
        ...(innerLifeObj ? { innerLife: innerLifeObj } : {}),
        ...(verifiedDialogues.length ? { keyDialogues: verifiedDialogues } : {}),
        ...(personaCompact.floorSpans ? { floorSpans: personaCompact.floorSpans } : {}),
        epistemicStatus: 'observed',
        importance: 7,
        sourceRefs: personaCompact.refs,
      });
    } else if (innerLifeObj || verifiedDialogues.length) {
      performanceHints.push({
        id: stableRecordId('m2-char-hint', [minFloor, maxFloor, cIdx, name, (cleanInner || verifiedDialogues[0]?.text || '').slice(0, 60)]),
        ...proofMetadata(cu),
        memo2Version: 2,
        subject: name,
        ...(inferredRole ? { inferredRole } : {}),
        description: cleanInner || `${name}的关键台词记录`,
        ...(singleQuoteContext ? { context: singleQuoteContext } : {}),
        ...(time ? { temporal: { occurredAt: time } } : {}),
        ...(innerLifeObj ? { innerLife: innerLifeObj } : {}),
        ...(verifiedDialogues.length ? { keyDialogues: verifiedDialogues } : {}),
        ...(personaCompact.floorSpans ? { floorSpans: personaCompact.floorSpans } : {}),
        epistemicStatus: 'observed',
        sourceRefs: personaCompact.refs,
      });
    }
  }

  // 6. DIY 固定字段 -> entityFactChanges (only authorized active summary modules)
  for (const [idx, diy] of (parsed?.diyUpdates ?? []).entries()) {
    const matched = matchDiyDefinition(diy, customModules);
    if (!matched) continue;
    const { mod, field } = matched;
    const coerced = coerceDiyValue(diy.value, field.type);
    if (coerced === null) continue;
    try { checkValue(coerced, field.type); } catch { continue; }
    const rawRefs = matchSourceRefs(diy.floors, sourceMessages);
    const updateMode = field.updateMode ?? mod.updateMode ?? 'overwrite';
    const diyScope = mod.scope ?? 'character';
    const diyRecallMode = mod.recallMode ?? (mod.inject ? 'always' : 'search');
    const entity = diyScope === 'global' ? '全局' : (String(diy.subject ?? '').trim() || mod.subject || '全局');
    const diyCompact = compactAnchorRefs(rawRefs, sourceMessages, {
      mustMatchTerms: entity !== '全局' ? [entity] : [],
      starredFloorSet,
      maxRefs: 3,
    });
    const knownBy = parseInlineList(diy.knownBy);
    entityFactChanges.push({
      id: stableRecordId('m2-diy', [minFloor, maxFloor, idx, mod.id, field.id, entity, String(coerced).slice(0, 40)]),
      memo2Version: 2,
      entity,
      field: moduleField(mod.id, field.id),
      fieldLabel: field.label,
      to: coerced,
      updateMode,
      diyScope,
      diyRecallMode,
      ...(knownBy.length ? { knownBy } : {}),
      ...(diyCompact.floorSpans ? { floorSpans: diyCompact.floorSpans } : {}),
      epistemicStatus: 'observed',
      importance: 7,
      sourceRefs: diyCompact.refs,
    });
  }

  if (proseCleanEnabled !== false) {
    const cleanField = (obj, keys) => {
      if (!obj || typeof obj !== 'object') return;
      for (const k of keys) {
        if (typeof obj[k] === 'string' && obj[k]) obj[k] = cleanMemo2Prose(obj[k], { enabled: true, preserveQuotes: true });
        else if (Array.isArray(obj[k])) obj[k] = obj[k].map(v => (typeof v === 'string' ? cleanMemo2Prose(v, { enabled: true, preserveQuotes: true }) : v));
      }
    };
    for (const ev of events) cleanField(ev, ['title', 'summary', 'description', 'evolutionSteps', 'infoGap', 'aftermath']);
    for (const aw of awarenessChanges) cleanField(aw, ['knowledge', 'fact', 'content', 'summary']);
    for (const f of entityFactChanges) cleanField(f, ['to', 'value', 'fact', 'summary']);
    for (const r of relationshipChanges) cleanField(r, ['stage', 'change', 'summary', 'description']);
    for (const p of personaChanges) cleanField(p, ['change', 'summary', 'description', 'thought', 'content']);
    for (const c of commitmentChanges) cleanField(c, ['title', 'content', 'summary', 'description']);
    for (const h of performanceHints) cleanField(h, ['hint', 'content', 'summary', 'context']);
    for (const s of summaryView) cleanField(s, ['summary', 'description', 'text']);
  }

  return {
    events,
    awarenessChanges,
    entityFactChanges,
    relationshipChanges,
    personaChanges,
    commitmentChanges,
    performanceHints,
    summaryView,
    conflicts: [],
    coverage: {
      sourceRefs: allSourceRefs,
      bridgeRefs,
      processed: sourceMessages.map(m => m.id),
      excluded: [],
      unprocessed: [],
    },
  };
}

/**
 * Extract concise knownBy actor list for any Memo 2.0 OR legacy 1.x record.
 */
export function extractKnownBy(record) {
  if (Array.isArray(record?.knownBy) && (record.knownBy.length || (record.memo2Version === 2 && record.eventKey))) {
    return [...new Set(record.knownBy.map(s => String(s ?? '').trim()).filter(Boolean))];
  }
  const fromAwareness = (record?.awareness ?? [])
    .filter(a => !['explicitly_unaware', 'mistaken'].includes(a?.status ?? a?.knowledgeStatus))
    .map(a => a?.person ?? a?.subject)
    .filter(Boolean);
  if (fromAwareness.length) return [...new Set(fromAwareness.map(s => String(s).trim()))];
  if (record?.category === 'relationshipChanges') {
    return [...new Set([record.from ?? record.subject, record.to ?? record.object].filter(Boolean))];
  }
  return [...new Set((record?.participants ?? []).map(s => String(s ?? '').trim()).filter(Boolean))];
}

/**
 * Extract explicit infoGap / unawareness notes from Memo 2.0 or legacy awareness.
 */
export function extractInfoGap(record) {
  if (typeof record?.infoGap === 'string' && record.infoGap.trim()) return record.infoGap.trim();
  const gaps = (record?.awareness ?? [])
    .filter(a => ['explicitly_unaware', 'mistaken'].includes(a?.status ?? a?.knowledgeStatus))
    .map(a => {
      const who = a.person ?? a.subject ?? '他人';
      const detail = narrativeText(a.knowledge ?? a.fact ?? a.content);
      const tag = (a.status ?? a.knowledgeStatus) === 'mistaken' ? '误以为' : '不知情';
      return detail ? `${who}（${tag}）：${detail}` : `${who}不知情`;
    });
  return gaps.slice(0, 2).join('；');
}

const FACETS = [
  ['K_LOC', '常驻地点', /^(?:kloc|loc|location|currentlocation|whereabouts|positionplace|居所|住所|住址|当前住处|当前地点|当前位置|常驻地点|常驻地|所在地|所在位置|位置|地点)$/u],
  ['K_TIER', '当前境界', /^(?:ktier|tier|realm|rankpower|powerlevel|cultivationlevel|资质与修行|资质与修为|资质与境界|(?:当前)?(?:修炼|修行|修为|境界)?(?:境界|等级|修为|实力|段位)(?:修为|状态)?)$/u],
  ['K_SKILL', '技能与语言', /^(?:kskill|skills?|ability|abilities|techniques|技能|技艺|专长|能力|能力与专长|特征与专长|能力与技能|语言|掌握语言|通晓语言|技能与技艺|技能与语言|语言与技能)$/u],
  ['K_SKILL', '核心功法', /^(?:功法|核心功法|主修功法|修炼功法|武学)$/u],
  ['K_STATE', '阶段状态', /^(?:kstate|state|condition|status|状态|阶段状态|当前状态|修炼状态|修行状态)$/u],
  ['K_STATE', '身体状态', /^(?:身体状况|伤势|健康状态|身体状态)$/u],
  ['K_ID', '身份与归属', /^(?:kid|identity|role|disguise|身份|身份与归属|职业|社会身份|当前身份|所属势力|明面学籍身份)$/u],
  ['K_ITEMS', '重要持有物', /^(?:kitems|items|inventory|keepsakes?|possessions|重要持有物|物品|信物|纪念品|叙事信物|随身物品|持有物品|携带物品)$/u],
];

const CUSTODY_START = new Set(['GIFT', 'TRANSFER', 'TRANSFER_IN', 'CUSTODY', 'ENTRUST']);
const CUSTODY_END = new Set(['CLEAR', 'REMOVE', 'LOSS', 'LOST', 'CONSUME', 'RETURN', 'TRANSFER_OUT', 'REVOKE']);
const itemOp = c => String(c.op ?? c.action ?? 'SET').toUpperCase();

function factMetadata(row) {
  const fields = {};
  if (!row) return fields;
  if (['stable', 'stationary', 'durable', 'milestone'].includes(row.kind)) fields.kind = row.kind;
  if (CUSTODY_END.has(itemOp(row)) || itemOp(row) === 'SCENE_EXIT') fields.op = itemOp(row);
  if (/^\d+$/.test(String(row.expires_at)) && Number.isSafeInteger(Number(row.expires_at))) fields.expires_at = Number(row.expires_at);
  return fields;
}

function itemMetadata(row) {
  if (!validThreadId(row?.item_id)) return {};
  const result = { item_id: row.item_id };
  for (const k of ['holder', 'from', 'recipient', 'thread_ref', 'kind']) {
    if (validThreadId(row[k])) result[k] = row[k];
  }
  for (const k of ['rev', 'epoch']) {
    if (Number.isSafeInteger(Number(row[k])) && Number(row[k]) >= 0) result[k] = Number(row[k]);
  }
  const op = itemOp(row);
  if (CUSTODY_START.has(op) || CUSTODY_END.has(op)) result.op = op;
  if (row.tracked === true || row.tracked === 'true') result.tracked = true;
  return result;
}

export function resolveItemCustody(item, changes, person, asOf) {
  const id = item.item_id ?? item.id;
  if (!id || !person || !Number.isFinite(asOf)) return null;
  const scope = scopeOf(item);
  const rows = changes.filter(c => c && c.item_id === id && scopeOf(c) === scope
    && (c.epoch ?? 1) === (item.epoch ?? 1) && c.source_ref && Number.isSafeInteger(c.tick)
    && c.tick >= 0 && c.tick <= asOf).sort((a, b) => a.tick - b.tick || (a.rev ?? 0) - (b.rev ?? 0));
  let holder = item.owner, active = item.tracked === true, prior;
  for (const c of rows) {
    if (prior && prior.tick === c.tick && (prior.rev ?? 0) === (c.rev ?? 0)) {
      if (prior.source_ref !== c.source_ref || prior.from !== c.from || prior.to !== c.to || itemOp(prior) !== itemOp(c)) return null;
      continue;
    }
    if (c.from !== holder || !holder) return null;
    const op = itemOp(c);
    if (CUSTODY_START.has(op)) {
      if (!c.to) return null;
      holder = c.to;
      active = true;
    } else if (CUSTODY_END.has(op)) {
      holder = c.to ?? null;
      active = false;
    } else return null;
    prior = c;
  }
  return active && holder === person ? id : null;
}

function facetSpec(label) {
  const key = String(label ?? '').normalize('NFKC').toLowerCase().replace(/[\s._-]/gu, '');
  return FACETS.find(([, , re]) => re.test(key));
}

const RECENT_LABEL = '\u8fd1\u51b5';
const LOOK_LABEL = '\u5916\u8c8c\u4e0e\u88c5\u675f';
const APTITUDE_LABEL = '\u4f53\u8d28\u4e0e\u8d44\u8d28';
const RECENT_HORIZON = 250;

function projectionFacet(label) {
  const normalized = label.normalize('NFKC').replace(/\s+/gu,'');
  if (/(?:\u8fd1\u51b5|\u5b89\u6392|\u884c\u7a0b)/u.test(normalized)) return ['K_STATE',RECENT_LABEL,'recent'];
  if (/^\u5916\u8c8c(?:\u4e0e|\u53ca|[&+/])/u.test(normalized)) return ['OTHER',LOOK_LABEL,'appearance'];
  if (normalized === APTITUDE_LABEL) return ['OTHER',APTITUDE_LABEL,'aptitude'];
  const exact = facetSpec(label);
  if (exact) return exact;
  const parts = label.split(/(?:\s+and\s+|[&+/,\u4e0e\u53ca\u3001])/iu).filter(Boolean);
  if (parts.length < 2) return;
  const known = parts.map(facetSpec).filter(Boolean);
  if (!known.length || known.some(([key])=>key!==known[0][0])) return;
  if (known.length === parts.length && known.every(([,name])=>name===known[0][1])) return known[0];
  if (known[0][0] === 'K_SKILL') return ['K_SKILL',label,'compound'];
}

export function canonicalLegacyFieldLabel(label) {
  return facetSpec(label)?.[1] ?? String(label ?? '').trim();
}

export function facetKey(label) {
  return facetSpec(label)?.[0] ?? 'OTHER';
}

function ttl(key, kind) {
  if (kind === 'stable' || kind === 'stationary') return Infinity;
  switch (key) {
    case 'K_LOC': return 40;
    case 'K_STATE': return 60;
    case 'K_ID': return kind === 'stable' ? Infinity : 80;
    case 'K_TIER': return 400;
    case 'K_SKILL': return kind === 'learned' ? 800 : 30;
    case 'K_ITEMS': return kind === 'keepsake' ? Infinity : 200;
    default: return Infinity;
  }
}

const RETAINED_CLAIM=/(?:\u79c1\u5b58|\u7559\u5b58|\u73cd\u85cf|\u7559\u5ff5|^(?:\u6536\u56de|\u9886\u56de))|\b(?:kept|retained|reclaimed|saved privately)\b/iu;
const RELEASED_CLAIM=/(?:\u5c1a\u672a|\u4e0d\u518d|\u4e22\u5931|\u9057\u5931|\u7528\u5c3d|\u5df2\u5c06|\u8f6c\u4ea4|\u5f03\u7f6e|\u9001\u51fa|\u9500\u6bc1|\u70e7\u6bc1|\u5f52\u8fd8|\u6e05\u9664)|\b(?:removed|returned|gave away|lost|destroyed|consumed|revoked|discarded|no longer)\b/iu;

function custodyProofs(history,latest,now) {
  const notes=[];
  if (!latest || latest.item_id || latest.remove || latest.conflict || latest.hardExpiry<=now) return notes;
  const seen=new Set(), retired=[];
  for (const f of [...new Set([...history.values(),latest])].reverse()) {
    if (f.item_id || f.hardExpiry<=now || f.live) continue;
    for (const part of f.value.split(/[;\u3002\uff1b\n]/u)) {
      const line=part.trim();
      if (RELEASED_CLAIM.test(line)) { retired.push(line); continue; }
      const verb=line.match(RETAINED_CLAIM)?.[0];
      if (!verb || f===latest || latest.value.includes(line) || seen.has(verb)) continue;
      const claim=line.replace(RETAINED_CLAIM,'').trim();
      const overlap=retired.some(s=>claim.split(/[\p{P}\s]+/u).some(token=>{
        if (!token) return false;
        const removed=s.replace(RELEASED_CLAIM,'').trim();
        if (removed===token || removed===claim) return true;
        const span=Math.min(token.length,4);
        if (span<3) return false;
        for(let i=0;i+span<=token.length;i++) if (s.includes(token.slice(i,i+span))) return true;
        return false;
      }));
      if (overlap) continue;
      seen.add(verb);
      notes.push({...f,value:line,value_exact:line,active:false,historical:true,evidenceOnly:true});
    }
  }
  return notes;
}

export function cleanLegacyCharacterFacts(factCards, { query = '', limit = 6, asOf, liveFacts = [], excludeLive = false,
  includeHistorical = false, itemChanges = [], retainedIds, projection = false } = {}) {
  const qLower = String(query ?? '').toLowerCase();
  const rows = [factCards, liveFacts].flatMap((list, source) => (list ?? [])
    .filter(card => card && !card.customModuleId && !['retracted', 'superseded'].includes(card.lifecycleState))
    .map(card => ({ card, floor: lastObserved(card), live: Boolean(source) })));
  const now = Number.isFinite(asOf) ? asOf : rows.reduce((t, r) => Math.max(t, r.floor), 0);
  const winners = new Map();
  const milestones = new Map();
  const ordered = rows.filter(r => Number.isSafeInteger(r.floor) && r.floor >= 0 && r.floor <= now).sort((a, b) =>
    Number(Boolean(a.live && a.card.active_lock)) - Number(Boolean(b.live && b.card.active_lock))
    || a.floor - b.floor || Number(a.live) - Number(b.live) || (a.card.rev ?? 0) - (b.card.rev ?? 0));
  for (const { card, floor, live } of ordered) {
    let rawLabel = String(card.raw_field ?? card.fieldLabel ?? factKey(card) ?? '').trim();
    if (!rawLabel) continue;
    const op = itemOp(card);
    const transfer = Boolean(card.item_id && CUSTODY_START.has(op));
    const entity = card.entity ?? card.subject ?? card.entityId;
    const holder = card.recipient ?? card.holder ?? card.custodian ?? (transfer ? card.to : entity);
    const changes = card.custody_changes ?? itemChanges;
    const custody = card.item_id && Array.isArray(changes) && changes.some(c => c?.item_id === card.item_id)
      ? resolveItemCustody({ ...card, owner: card.owner ?? holder }, changes, entity, now) : undefined;
    const remove = CUSTODY_END.has(op) || op === 'SCENE_EXIT' || card.revoked === true || card.scene_exit === true
      || custody === null || (transfer && (!holder || !card.from || (!card.source_ref && !card.id)
        || (entity && holder !== entity)));
    const rawValue = narrativeText(transfer ? card.item_name ?? card.value ?? card.name ?? card.item_id : factValue(card));
    let value = rawValue.trim();
    if (!remove && (noDelta(value) || op === 'NOOP' || op === 'UNCHANGED')) continue;
    if ((rawLabel.length > 18 || /(?:^|[^\d])\d{1,2}$/u.test(rawLabel)) && /^\d{2}(?:\D|$)/u.test(value)) {
      value = rawLabel + ':' + value;
      rawLabel = '阶段状态';
    }
    const [key = 'OTHER', label = rawLabel, family] = (projection ? projectionFacet(rawLabel) : facetSpec(rawLabel)) ?? [];
    const queried = [rawLabel, label].some(k => k.length >= 2 && qLower.includes(k.toLowerCase()));
    const source_ref = card.id ?? card.source_ref;
    const referenced = Boolean(source_ref && retainedIds?.has(source_ref));
    const proof = proofMetadata(card);
    const milestone = Boolean(source_ref && !live && (referenced || card.milestone === true || card.durable === true
      || card.kind === 'milestone' || card.kind === 'durable' || card.starred === true || card.pinned === true
      || proof.salience >= 4 || proof.proof_refs?.length || card.importance >= 9));
    const subKind = key === 'K_SKILL'
      ? (/^(?:语言|掌握语言|通晓语言)$/u.test(rawLabel) ? 'lang' : 'skill') : '';
    const item = family === 'recent' || family === 'appearance' ? '' : card.item_id ?? card.skill_id ?? card.subkey ?? subKind;
    const owner = JSON.stringify([scopeOf(card), card.epoch ?? 1, foldName(entity || '')]);
    const bucket = JSON.stringify([owner,label]);
    const slot = JSON.stringify([bucket, item]);
    if ((remove && !item) || op === 'REPLACE_COMPLETE') {
      for (const [s, prev] of winners) if (prev.bucket === bucket) {
        winners.delete(s);
        milestones.delete(s);
      }
    }
    const prev = winners.get(slot);
    const carried = prev && !prev.remove && !prev.conflict && prev.expires > floor && prev.tracked && prev.holder === holder;
    const tracked = Boolean(source_ref && card.item_id && (card.tracked === true || card.thread_ref || custody || transfer
      || (carried && card.tracked !== false)));
    const keepsake = key === 'K_ITEMS' && (card.kind === 'keepsake' || tracked);
    const kind = keepsake ? 'keepsake' : card.stationary === true || card.stable === true ? 'stable' : card.kind || '';
    const hardExpiry = card.expires_at ?? (carried && tracked ? prev.hardExpiry : Infinity);
    const durable = projection && (kind === 'durable' || card.durable === true)
      && ['K_ID','K_SKILL','K_ITEMS','K_TIER'].includes(key);
    const lifetime = family === 'recent' ? (['stable','stationary','durable'].includes(kind) || card.durable ? Infinity : RECENT_HORIZON + 1)
      : durable ? Infinity : ttl(family === 'compound' ? 'OTHER' : key, kind);
    const expires = Math.min(floor + lifetime, hardExpiry);
    const conflict = prev && prev.floor === floor && prev.live === live && prev.rev === card.rev
      && (prev.conflict || ((card.rev != null || tracked) && (prev.value !== value || prev.remove !== remove
        || (tracked && (prev.source_ref !== source_ref || prev.holder !== holder)))));
    const candidate = {
      bucket, owner, family, label, subKind, key, value, floor, live, queried, keepsake, rev: card.rev, remove, expires,
      hardExpiry, referenced, milestone, ...proof, ...(milestone ? { value_exact: rawValue } : {}),
      source_ref, item_id: card.item_id, kind, entity, holder: custody ? entity : holder, tracked, custody, thread_ref: card.thread_ref,
      importance: card.importanceLevel ?? 3, active: live && card.active_lock && now < hardExpiry, conflict,
      historical: now >= expires && !(live && card.active_lock && now < hardExpiry),
    };
    winners.set(slot, candidate);
    if (remove || conflict || hardExpiry <= now) milestones.delete(slot);
    else if (milestone || projection && key==='K_ITEMS' && !item && !live && source_ref && (RETAINED_CLAIM.test(value) || RELEASED_CLAIM.test(value))) {
      if (!milestones.has(slot)) milestones.set(slot, new Map());
      milestones.get(slot).set(source_ref, candidate);
    }
  }
  const result = [...winners.values()];
  const tiers = new Map();
  if (projection) for (const f of result) {
    if (f.key === 'K_TIER' && !f.remove && !f.conflict && now < f.hardExpiry) {
      tiers.set(f.owner, Math.max(tiers.get(f.owner) ?? -1, f.floor));
    }
  }
  for (const [slot, history] of milestones) {
    const latest = winners.get(slot);
    if (projection && latest.key === 'K_ITEMS') {
      result.push(...custodyProofs(history,latest,now));
      continue;
    }
    if (projection && (latest.family === 'recent' || latest.family === 'appearance')) continue;
    for (const prior of history.values()) {
      if (prior.source_ref === latest.source_ref || (!prior.referenced && latest.value === prior.value)) continue;
      result.push({ ...prior, historical: true, active: false });
    }
  }
  const ranked = result
    .filter(f => !f.conflict && !f.remove && now < f.hardExpiry && (!f.historical || f.evidenceOnly || f.milestone || includeHistorical || f.queried))
    .filter(f => !(f.family === 'recent' && f.historical))
    .filter(f => !(f.family === 'aptitude' && tiers.get(f.owner) > f.floor))
    .filter(f => !excludeLive || !f.live)
    .filter(f => !(projection && f.historical && f.key === 'K_ITEMS' && !f.evidenceOnly))
    .sort((a, b) => Number(b.referenced) - Number(a.referenced) || Number(b.queried) - Number(a.queried)
      || Number(b.live) - Number(a.live) || Number(b.keepsake) - Number(a.keepsake)
      || Number(b.milestone) - Number(a.milestone) || (b.salience ?? 0) - (a.salience ?? 0)
      || b.importance - a.importance || b.floor - a.floor);
  const current = ranked.findIndex(f=>!f.historical);
  if (current >= limit && limit>0) ranked.splice(limit-1,0,...ranked.splice(current,1));
  return ranked.slice(0,limit)
    .map(({ bucket, owner, family, conflict, remove, hardExpiry, ...f }) => ({
      ...f,
      value: f.value_exact ?? (f.key === 'K_ITEMS' ? clipItemList(f.value, 220, f.item_id ? [f] : []) : clipNarrative(f.value, 180) || f.value),
    }));
}

/**
 * Consolidate event-centric overwriting updates (plus Focus high-weight events)
 * into ONE clean evolving Event record per real-world storyline, while keeping
 * immutable per-batch records intact for lossless batch rollback/deletion.
 * 100% backward-compatible with legacy Memo 1.x / 2.0 event archives.
 */
export function consolidateEvolvingEvents(cards = [], { includeFocus = true, lazySummary = false, lexicon } = {}) {
  const rawEvents = (Array.isArray(cards) ? cards : []).filter(c =>
    c &&
    c.category === 'events' &&
    c.summaryTier !== 'macro' &&
    !['retracted', 'superseded'].includes(c.lifecycleState) &&
    (includeFocus || !c.isFocusArchive)
  ).flatMap(c => c.beats?.length ? c.beats : [c]);
  if (!rawEvents.length) return [];

  const names = subjectNames(lexicon);
  const floorMemo = new WeakMap();
  const floorsOf = c => {
    let fl = floorMemo.get(c);
    if (!fl) {
      fl = sourceFloors(c);
      if (!fl.length && Array.isArray(c.floorRange) && c.floorRange.length >= 2) {
        const lo = Number(c.floorRange[0]), hi = Number(c.floorRange[1]);
        if (Number.isInteger(lo) && Number.isInteger(hi) && hi >= lo) {
          const cap = Math.min(hi, lo + 200);
          fl = [];
          for (let i = lo; i <= cap; i++) fl.push(i);
        }
      }
      floorMemo.set(c, fl);
    }
    return fl;
  };
  const maxFloorOf = c => {
    const fl = floorsOf(c);
    return fl.length ? Math.max(...fl) : -1;
  };
  const minFloorOf = c => {
    const fl = floorsOf(c);
    return fl.length ? Math.min(...fl) : -1;
  };

  // Sort chronologically so parent events are registered before overwriting updates
  const ordered = [...rawEvents].sort((a, b) =>
    (minFloorOf(a) - minFloorOf(b)) ||
    (maxFloorOf(a) - maxFloorOf(b)) ||
    ((a.updatedAt ?? a.createdAt ?? 0) - (b.updatedAt ?? b.createdAt ?? 0))
  );

  const byId = new Map(), byKey = new Map(), byTitle = new Map();
  const parent = new Map();
  function root(card) {
    const next = parent.get(card);
    if (!next) return card;
    const top = root(next);
    parent.set(card, top);
    return top;
  }
  const key = (r, id) => JSON.stringify([scopeOf(r), id]);
  const uniqueRows = [];
  for (const card of ordered) {
    if (card.id && byId.has(key(card, card.id))) continue;
    if (card.id) byId.set(key(card, card.id), card);
    uniqueRows.push(card);
  }
  for (const card of uniqueRows) {
    const target = card.updatesEventId && byId.get(key(card, card.updatesEventId));
    const eventKey = card.eventKey && key(card, card.eventKey);
    const prior = target || (eventKey && byKey.get(eventKey)) ||
      (card.targetEventTitle && byTitle.get(key(card, foldName(card.targetEventTitle))));
    if (prior && root(prior) !== root(card)) parent.set(root(card), root(prior));
    if (eventKey && !byKey.has(eventKey)) byKey.set(eventKey, card);
    const title = foldName(recordTitle(card));
    if (title.length >= 3) {
      const tk = key(card, title);
      const other = byTitle.get(tk);
      byTitle.set(tk, other === null || (other && root(other) !== root(card)) ? null : card);
    }
  }
  const groups = new Map();
  for (const card of uniqueRows) {
    const group = root(card);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(card);
  }

  return [...groups.values()].map(members => {
    let chosenBody = '';
    const sorted = members.sort((a, b) =>
      (maxFloorOf(a) - maxFloorOf(b)) ||
      (Number(Boolean(a.isFocusArchive)) - Number(Boolean(b.isFocusArchive))) ||
      ((a.updatedAt ?? a.createdAt ?? 0) - (b.updatedAt ?? b.createdAt ?? 0))
    ).map(m => {
      const text = String(m.rawDescription || m.description || m.text || m.recallSummary || '').trim();
      const cumulative = Boolean(chosenBody && text.startsWith(chosenBody));
      const description = cumulative ? text.slice(chosenBody.length).trimStart() : text;
      chosenBody = cumulative ? text : [chosenBody, text].filter(Boolean).join('\n');
      return {
        ...m, sourceFloors: floorsOf(m), beat_id: m.beat_id ?? m.id, description,
        ...(m.subjects != null || names.size ? {
          subjects: eventSubjects(m.subjects ?? mentionedSubjects(m, names), m.participants ?? [], names),
        } : {}),
        ...(cumulative ? { rawDescription: text } : {}),
        focusDialogues: sanitizeKeyDialogues(m.focusDialogues),
        keyDialogues: sanitizeKeyDialogues(m.keyDialogues),
        ...(priorityValue(m.salience) ? { salience: priorityValue(m.salience) } : {}),
      };
    });
    const latest = sorted.at(-1);
    const focusMember = sorted.findLast(m => m.isFocusArchive || m.priorityTier === 'focus');
    const allFloors = sorted.length === 1 ? latest.sourceFloors.slice() : [...new Set(sorted.flatMap(m => m.sourceFloors))].sort((a, b) => a - b);
    const participants = [...new Set(sorted.flatMap(m => m.participants ?? []).filter(Boolean))];
    const searchCues = [...new Set(sorted.flatMap(m => [...(m.searchCues ?? []), ...(m.tags ?? [])]).filter(Boolean))];
    const focusDialogues = [...new Set(sorted.flatMap(m => m.focusDialogues ?? []).filter(Boolean))];
    const knownByLatest = extractKnownBy(latest);
    const knownBy = knownByLatest.length || (latest.memo2Version === 2 && latest.eventKey && Array.isArray(latest.knownBy))
      ? knownByLatest
      : [...new Set(sorted.flatMap(extractKnownBy))];
    const infoGap = extractInfoGap(latest);

    const evolutionSteps = unique(sorted.flatMap(m => m.evolutionSteps?.length
      ? m.evolutionSteps : [m.description]));

    const chosenTitle = String(latest.title || focusMember?.title || recordTitle(latest)).trim();
    const summary = () => clipNarrative(chosenBody, 180, { beats: sorted, provenance: latest.provenance });
    const result = {
      ...latest,
      id: latest.id,
      eventKey: latest.eventKey || sorted[0].eventKey || sorted[0].id,
      title: chosenTitle,
      description: chosenBody,
      beats: sorted,
      thread_ids: unique(sorted.flatMap(m => threadIds(m.thread_ids))),
      salience: Math.max(0, ...sorted.map(m => priorityValue(m.salience) || 0)) || undefined,
      keyDialogues: sanitizeKeyDialogues(sorted.flatMap(m => m.keyDialogues)),
      recallSummary: lazySummary ? undefined : summary(),
      participants,
      subjects: eventSubjects(sorted.flatMap(m => m.subjects ?? []), participants, names),
      searchCues,
      tags: searchCues,
      knownBy,
      infoGap,
      focusDialogues,
      evolutionSteps,
      eventStatus: latest.eventStatus || (latest.state === 'completed' ? '已完结' : latest.state === 'canceled' ? '已取消' : '进行中'),
      isFocusArchive: Boolean(focusMember),
      isFocusEvent: Boolean(focusMember),
      priorityTier: focusMember ? 'focus' : latest.priorityTier,
      pinned: sorted.some(m => Boolean(m.pinned)),
      starred: sorted.some(m => Boolean(m.starred)),
      importance: sorted.length === 1 ? latest.importance : Math.max(...sorted.map(m => Number(m.importance) || 7)),
      importanceLevel: sorted.length === 1 ? latest.importanceLevel : Math.max(...sorted.map(m => Number(m.importanceLevel) || 3)),
      sourceFloors: allFloors,
      floorRange: allFloors.length ? [allFloors[0], allFloors.at(-1)] : latest.floorRange,
      floorSpanText: formatFloorSpans(allFloors),
      revisionCount: sorted.length,
      memberIds: sorted.map(m => m.id),
    };
    if (lazySummary) {
      let cached;
      Object.defineProperty(result, 'recallSummary', {
        enumerable: true, configurable: true,
        get() { return cached ??= summary(); },
        set(value) { cached = value; },
      });
    }
    return result;
  });
}

/**
 * Group legacy 1.x events into synthetic warm-tier macro summaries when a
 * floor window lacks native Memo 2.0 macro cards.
 */
export function synthesizeLegacyMacroWindows(cards, { startFloor, endFloor, windowSize = 20 } = {}) {
  const floorCache = new WeakMap();
  const floorsOf = c => {
    let fl = floorCache.get(c);
    if (!fl) {
      fl = sourceFloors(c);
      floorCache.set(c, fl);
    }
    return fl;
  };
  const eligible = (cards ?? []).flatMap(c => c.beats?.length ? c.beats : [c]).filter(c => {
    if (c.category !== 'events' || c.isFocusArchive) return false;
    const floors = floorsOf(c);
    if (!floors.length) return false;
    const maxF = Math.max(...floors);
    return maxF >= startFloor && maxF <= endFloor;
  });
  if (!eligible.length) return [];

  const buckets = new Map();
  for (const card of eligible) {
    const maxF = Math.max(...floorsOf(card));
    const bucketKey = Math.floor(maxF / Math.max(5, windowSize));
    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push(card);
  }

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, group]) => {
      const sorted = [...group].sort((a, b) => {
        const fa = Math.min(...floorsOf(a)), fb = Math.min(...floorsOf(b));
        return fa - fb;
      });
      // Keep top-importance or chronological key events to form a rich, lossless batch arc
      const picked = sorted.length <= 5
        ? sorted
        : [...sorted]
          .sort((a, b) => Number(Boolean(b.provenance?.linked)) - Number(Boolean(a.provenance?.linked))
            || (b.salience ?? 3) - (a.salience ?? 3)
            || (b.importanceLevel ?? 3) - (a.importanceLevel ?? 3)
            || (b.importance ?? 7) - (a.importance ?? 7))
          .slice(0, 5)
          .sort((a, b) => Math.min(...floorsOf(a)) - Math.min(...floorsOf(b)));
      const participants = [...new Set(picked.flatMap(e => e.participants ?? []))].slice(0, 10);
      const locations = [...new Set(picked.map(e => String(e.location ?? '').trim()).filter(Boolean))].slice(0, 4);
      const times = [...new Set(picked.map(e => narrativeText(e.temporal?.occurredAt ?? e.temporal)).filter(Boolean))];
      const timeRange = times.length >= 2 ? `${times[0]} 至 ${times.at(-1)}` : (times[0] || '');
      const summary = picked.map(e => {
        const title = recordTitle(e);
        const clipped = clipNarrative(e.description || e.recallSummary || '', 100);
        return title && !clipped.startsWith(title) ? `【${title}】${clipped}` : clipped;
      }).join('\n');
      const allFloors = picked.flatMap(floorsOf);
      return {
        id: `legacy-macro-${Math.min(...allFloors)}-${Math.max(...allFloors)}`,
        synthetic: true,
        floorRange: [Math.min(...allFloors), Math.max(...allFloors)],
        time: timeRange,
        location: locations.join('、'),
        participants,
        summary,
        cardIds: picked.map(e => e.id),
      };
    });
}
