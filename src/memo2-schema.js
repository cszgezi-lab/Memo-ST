/**
 * Memo 2.0 fixed-field schema, lossless DraftBundle mapping,
 * and read-time projection for legacy Memo 1.x archives.
 */

import { sha256, clone } from './utils.js';
import { cleanMemo2Prose } from './memo2-prose-cleaner.js';
import { activeModules, moduleField, checkValue } from './product-custom-modules.js';
import { parseFloorSpan, parseInlineList } from './memo2-yaml.js';
import { sourceFloors, narrativeText, recordTitle } from './product-narrative.js';
import { factKey, factValue } from './product-person-profiles.js';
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
  return ['completed', 'canceled', 'declined'].includes(String(state ?? '').toLowerCase());
}

function stableRecordId(prefix, seed) {
  return `${prefix}-${sha256(seed).slice(0, 16)}`;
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
  const items = Array.isArray(rawList) ? rawList : (rawList ? [rawList] : []);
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
      displayStrings.push(`${speaker ? `${speaker}${to ? `对${to}` : ''}：` : ''}${text}`);
      if (speaker) parsed.push({ speaker, to, text, context, meaning, floors: item.floors });
      continue;
    }
    const rawStr = String(item).trim();
    if (!rawStr || /^(?:无|空|null|none|\[\])$/i.test(rawStr)) continue;
    displayStrings.push(stripOuterQuotes(rawStr));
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
    const { parsed: dialogueCands, displayStrings: focusDialogues } = parseDialogueCandidates(rawEv.keyDialogues, '');
    const { verified: verifiedEventDialogues, extraRefs: dialogueRefs } = resolveVerifiedDialogues(dialogueCands, sourceMessages);
    const fullRefs = mergeUniqueRefs(baseRefs, dialogueRefs);
    const eventStatus = normalizeEventStatus(rawEv.status);
    const effectiveParticipants = participants.length ? participants : (targetMeta?.participants ?? []);
    const effectiveKnownBy = knownBy.length ? knownBy : (effectiveParticipants.length ? [...effectiveParticipants] : (targetMeta?.knownBy ?? []));
    const { refs, refFloors, floorSpans } = compactAnchorRefs(fullRefs, sourceMessages, {
      mustKeepRefs: dialogueRefs,
      mustMatchTerms: [...effectiveParticipants, location].filter(Boolean),
      starredFloorSet,
      maxRefs: 4,
    });
    const eventKey = targetMeta?.eventKey || stableRecordId('evk', [foldName(title) || idx, minFloor]);
    const id = stableRecordId(isUpdate ? 'm2-ev-upd' : 'm2-micro', [minFloor, maxFloor, idx, eventKey, title, fullRefs.map(r => r.sourceId)]);
    const hasStar = refFloors.some(f => starredFloorSet.has(f));
    const recallSummaryText = (body || evolutionSteps.at(-1) || title).length > 180
      ? `${(body || evolutionSteps.at(-1) || title).slice(0, 180).trimEnd()}…`
      : (body || evolutionSteps.at(-1) || title);
    events.push({
      id,
      memo2Version: 2,
      summaryTier: 'micro',
      eventKey,
      ...(targetMeta?.id ? { updatesEventId: targetMeta.id } : {}),
      eventStatus,
      ...(evolutionSteps.length ? { evolutionSteps } : {}),
      ...(focusDialogues.length ? { focusDialogues } : {}),
      ...(verifiedEventDialogues.length ? { keyDialogues: verifiedEventDialogues } : {}),
      ...(hasStar ? { starred: true } : {}),
      title,
      description: body || evolutionSteps.join('\n') || title,
      recallSummary: recallSummaryText,
      participants: effectiveParticipants,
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
      importance: hasStar ? 10 : 7,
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
        const gapRefs = compactAnchorRefs(fullRefs, sourceMessages, {
          mustMatchTerms: [actor],
          maxRefs: 3,
        });
        awarenessChanges.push({
          id: stableRecordId('m2-aware-gap', [id, actor, infoGap.slice(0, 40)]),
          memo2Version: 2,
          eventRef: id,
          person: actor,
          knowledge: `${title}（信息差）：${infoGap}`,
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
    events.map(e => `${e.title}：${e.recallSummary}`).join('\n').trim();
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
    const change = String(rel.change ?? '').trim();
    const stage = String(rel.stage ?? '').trim();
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
    const content = String(thread.content ?? '').trim();
    if (!title && !content) continue;
    const rawThreadStatus = String(thread.status ?? '新增').trim();
    const state = THREAD_STATE_MAP.get(rawThreadStatus) ?? 'accepted';
    const isProgressing = /^(?:推进|推进中|延续|in_progress)$/i.test(rawThreadStatus);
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
      const val = String(rawVal ?? '').replace(RPG_PAREN_GAUGE_RE, '').trim();
      if (!field || !val || /^(?:无|空|未知|未变|null|none|\||\|-|\|\+|>|>-|>\+)$/i.test(val)) continue;
      if (LEGACY_NOISY_FACT_RE.test(field) || LEGACY_NOISY_FACT_RE.test(val)) continue;
      if (confirmedFactKeys.has(`${foldName(name)}\0${foldName(field)}`)) continue;
      entityFactChanges.push({
        id: stableRecordId('m2-char-fact', [minFloor, maxFloor, cIdx, name, field, val.slice(0, 60)]),
        memo2Version: 2,
        entity: name,
        field,
        to: val,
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
  if (Array.isArray(record?.knownBy) && record.knownBy.length) {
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

// Universal RPG/MVU numeric counter & inventory laundry-list fields in archives that bloat recall unless explicitly queried
const LEGACY_NOISY_FACT_RE = /(?:当日销量|单日销量|当日收入|单日收入|收支明细|现金流水|零花钱|情绪值|好感度数值|经验值|\bxp\b|生命值|\bhp\b|\bmp\b|灵力值|法力值|内力值|体力值|精力值|饱食度|理智值|\bsan\b|进度条|当前点数|剩余点数|积分余额|金币余额|账户余额明细|余额明细|资金余额|持有金额|战利品清单|背包明细|背包|随身物品|持有物品|携带物品|道具清单|物品栏|储物空间|装备栏|资产清单|技能栏|属性面板|数值面板|骰点|检定值)/iu;

const LEGACY_FIELD_SYNONYMS = [
  [/^(?:当前)?(?:修炼|修行|修为|境界)?(?:境界|等级|修为|实力|段位|状态)(?:修为|状态)?$/u, '当前境界'],
  [/^(?:身份|职业|社会身份|当前身份|所属势力|明面学籍身份)$/u, '身份与归属'],
  [/^(?:技能|技艺|专长|能力与技能|语言|掌握语言|通晓语言|技能与技艺|技能与语言|语言与技能)$/u, '技能与语言'],
  [/^(?:功法|核心功法|主修功法|修炼功法|武学)$/u, '核心功法'],
  [/^(?:居所|住址|当前住处|常驻地点|所在地)$/u, '常驻地点'],
  [/^(?:身体状况|伤势|健康状态)$/u, '身体状态'],
];

const RPG_PAREN_GAUGE_RE = /[（(][^（）()]{0,120}(?:经验\s*\d+|生命\s*\d+\/\d+|灵力\s*\d+\/\d+|\bHP\s*\d+|\bMP\s*\d+|\bxp\s*\d+)[^（）()]*[）)]/giu;

export function canonicalLegacyFieldLabel(label) {
  const clean = String(label ?? '').trim();
  for (const [re, canon] of LEGACY_FIELD_SYNONYMS) {
    if (re.test(clean)) return canon;
  }
  return clean;
}

const SKILL_SUBKEY_RE = /^(?:技能|技艺|专长|能力与技能|技能与技艺)$/u;
const LANG_SUBKEY_RE = /^(?:语言|掌握语言|通晓语言)$/u;

/**
 * Clean & fold legacy 1.x entityFactChanges so 249 chaotic fields compress cleanly
 * into stable core facts without dropping user-queried details.
 */
export function cleanLegacyCharacterFacts(factCards, { query = '', limit = 6 } = {}) {
  const byCanonical = new Map();
  const qLower = String(query ?? '').toLocaleLowerCase();
  for (const card of factCards ?? []) {
    if (card.customModuleId) continue;
    let rawLabel = String(card.fieldLabel ?? factKey(card) ?? '').trim();
    if (!rawLabel) continue;
    let rawVal = narrativeText(factValue(card)).replace(RPG_PAREN_GAUGE_RE, '').trim();
    if (!rawVal || /^(?:null|undefined|unknown|未知|无|\||\|-|\|\+|>|>-|>\+)$/i.test(rawVal)) continue;
    // Heal legacy timestamp-colon false splits (e.g. "...12:55..." split at "12" / "55...")
    if ((rawLabel.length > 18 || /(?:^|[^\d])\d{1,2}$/u.test(rawLabel)) && /^\d{2}(?:\D|$)/u.test(rawVal)) {
      rawVal = `${rawLabel}:${rawVal}`.trim();
      rawLabel = '阶段状态';
    }
    // Skip RPG numeric counters unless explicitly asked
    const queried = rawLabel.length >= 2 && qLower.includes(rawLabel.toLocaleLowerCase());
    if (!queried && (LEGACY_NOISY_FACT_RE.test(rawLabel) || LEGACY_NOISY_FACT_RE.test(rawVal))) continue;
    const canon = canonicalLegacyFieldLabel(rawLabel);
    const subKind = canon === '技能与语言'
      ? (SKILL_SUBKEY_RE.test(rawLabel) ? 'skill' : LANG_SUBKEY_RE.test(rawLabel) ? 'lang' : 'unified')
      : '';
    const floor = Math.max(-1, ...sourceFloors(card));
    const prev = byCanonical.get(canon);
    // If a legacy save stored separate `技能` and `语言` rows, merge both cleanly into `技能与语言` instead of letting one erase the other!
    if (prev && canon === '技能与语言' && ((prev.subKind === 'skill' && subKind === 'lang') || (prev.subKind === 'lang' && subKind === 'skill'))) {
      const mergedVal = prev.value.includes(rawVal)
        ? prev.value
        : rawVal.includes(prev.value)
          ? rawVal
          : `${prev.value}；${rawVal}`;
      byCanonical.set(canon, {
        label: canon,
        subKind: 'merged',
        value: mergedVal.length > 220 ? `${mergedVal.slice(0, 220).trimEnd()}…` : mergedVal,
        floor: Math.max(prev.floor, floor),
        queried: prev.queried || queried,
        importance: Math.max(prev.importance, card.importanceLevel ?? 3),
      });
      continue;
    }
    if (!prev || floor >= prev.floor) {
      byCanonical.set(canon, {
        label: canon,
        subKind,
        value: rawVal.length > 180 ? `${rawVal.slice(0, 180).trimEnd()}…` : rawVal,
        floor,
        queried,
        importance: card.importanceLevel ?? 3,
      });
    }
  }
  return [...byCanonical.values()]
    .sort((a, b) => Number(b.queried) - Number(a.queried) || b.importance - a.importance || b.floor - a.floor)
    .slice(0, limit);
}

/**
 * Consolidate event-centric overwriting updates (plus Focus high-weight events)
 * into ONE clean evolving Event record per real-world storyline, while keeping
 * immutable per-batch records intact for lossless batch rollback/deletion.
 * 100% backward-compatible with legacy Memo 1.x / 2.0 event archives.
 */
export function consolidateEvolvingEvents(cards = [], { includeFocus = true } = {}) {
  const rawEvents = (Array.isArray(cards) ? cards : []).filter(c =>
    c &&
    c.category === 'events' &&
    !['retracted', 'superseded'].includes(c.lifecycleState) &&
    (includeFocus || !c.isFocusArchive)
  );
  if (!rawEvents.length) return [];

  const floorMemo = new WeakMap();
  const floorsOf = c => {
    let fl = floorMemo.get(c);
    if (!fl) {
      fl = sourceFloors(c).filter(Number.isInteger);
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

  const byIdToBucket = new Map();
  const byKeyToBucket = new Map();
  const byTitleToBucket = new Map();
  const buckets = [];

  for (const card of ordered) {
    let bucket = null;
    if (card.updatesEventId && byIdToBucket.has(card.updatesEventId)) {
      bucket = byIdToBucket.get(card.updatesEventId);
    } else if (card.eventKey && byKeyToBucket.has(card.eventKey)) {
      bucket = byKeyToBucket.get(card.eventKey);
    } else if (card.targetEventTitle) {
      const tf = foldName(card.targetEventTitle);
      if (tf && byTitleToBucket.has(tf)) bucket = byTitleToBucket.get(tf);
    }

    if (!bucket) {
      bucket = { members: [] };
      buckets.push(bucket);
    }
    bucket.members.push(card);
    if (card.id) byIdToBucket.set(card.id, bucket);
    if (card.eventKey) byKeyToBucket.set(card.eventKey, bucket);
    const titleKey = foldName(recordTitle(card));
    if (titleKey && titleKey.length >= 3) byTitleToBucket.set(titleKey, bucket);
  }

  return buckets.map(bucket => {
    if (bucket.members.length === 1) {
      const only = bucket.members[0];
      const fl = floorsOf(only);
      return {
        ...only,
        sourceFloors: fl,
        floorSpanText: formatFloorSpans(fl),
        knownBy: extractKnownBy(only),
        infoGap: extractInfoGap(only),
        eventStatus: only.eventStatus || (only.state === 'completed' ? '已完结' : only.state === 'canceled' ? '已取消' : '进行中'),
        evolutionSteps: Array.isArray(only.evolutionSteps) ? only.evolutionSteps : [],
        isFocusEvent: Boolean(only.isFocusArchive || only.priorityTier === 'focus'),
        revisionCount: 1,
        memberIds: [only.id],
      };
    }

    const sorted = [...bucket.members].sort((a, b) =>
      (maxFloorOf(a) - maxFloorOf(b)) ||
      (Number(Boolean(a.isFocusArchive)) - Number(Boolean(b.isFocusArchive))) ||
      ((a.updatedAt ?? a.createdAt ?? 0) - (b.updatedAt ?? b.createdAt ?? 0))
    );
    const latest = sorted.at(-1);
    const focusMember = [...sorted].reverse().find(m => m.isFocusArchive || m.priorityTier === 'focus');
    const allFloors = [...new Set(sorted.flatMap(floorsOf))].sort((a, b) => a - b);
    const participants = [...new Set(sorted.flatMap(m => m.participants ?? []).filter(Boolean))];
    const searchCues = [...new Set(sorted.flatMap(m => [...(m.searchCues ?? []), ...(m.tags ?? [])]).filter(Boolean))];
    const focusDialogues = [...new Set(sorted.flatMap(m => m.focusDialogues ?? []).filter(Boolean))];
    const knownByLatest = extractKnownBy(latest);
    const knownBy = knownByLatest.length
      ? knownByLatest
      : [...new Set(sorted.flatMap(extractKnownBy))];
    const infoGap = extractInfoGap(latest) || sorted.map(extractInfoGap).filter(Boolean).at(-1) || '';

    // Merge evolution steps: if latest provides a full multi-step evolution, keep it;
    // otherwise synthesize chronological milestones from each member.
    let evolutionSteps = [];
    if (Array.isArray(latest.evolutionSteps) && latest.evolutionSteps.length >= 2) {
      evolutionSteps = latest.evolutionSteps;
    } else {
      const seenStep = new Set();
      for (const m of sorted) {
        const steps = Array.isArray(m.evolutionSteps) && m.evolutionSteps.length
          ? m.evolutionSteps
          : [String(m.recallSummary || m.description || '').trim().slice(0, 140)];
        for (const st of steps) {
          const clean = String(st ?? '').trim();
          if (!clean || seenStep.has(clean)) continue;
          seenStep.add(clean);
          evolutionSteps.push(clean);
        }
      }
    }

    const chosenBody = String(latest.description || focusMember?.description || latest.recallSummary || '').trim();
    const chosenTitle = String(latest.title || focusMember?.title || recordTitle(latest)).trim();
    return {
      ...latest,
      id: latest.id,
      eventKey: latest.eventKey || sorted[0].eventKey || sorted[0].id,
      title: chosenTitle,
      description: chosenBody,
      recallSummary: chosenBody.length > 180 ? `${chosenBody.slice(0, 180).trimEnd()}…` : chosenBody,
      participants,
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
      importance: Math.max(...sorted.map(m => Number(m.importance) || 7)),
      importanceLevel: Math.max(...sorted.map(m => Number(m.importanceLevel) || 3)),
      sourceFloors: allFloors,
      floorRange: allFloors.length ? [allFloors[0], allFloors.at(-1)] : latest.floorRange,
      floorSpanText: formatFloorSpans(allFloors),
      revisionCount: sorted.length,
      memberIds: sorted.map(m => m.id),
    };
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
  const eligible = (cards ?? []).filter(c => {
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
          .sort((a, b) => (b.importanceLevel ?? 3) - (a.importanceLevel ?? 3) || (b.description?.length ?? 0) - (a.description?.length ?? 0))
          .slice(0, 5)
          .sort((a, b) => Math.min(...floorsOf(a)) - Math.min(...floorsOf(b)));
      const participants = [...new Set(picked.flatMap(e => e.participants ?? []))].slice(0, 10);
      const locations = [...new Set(picked.map(e => String(e.location ?? '').trim()).filter(Boolean))].slice(0, 4);
      const times = [...new Set(picked.map(e => narrativeText(e.temporal?.occurredAt ?? e.temporal)).filter(Boolean))];
      const timeRange = times.length >= 2 ? `${times[0]} 至 ${times.at(-1)}` : (times[0] || '');
      const summary = picked.map(e => {
        const title = recordTitle(e);
        const body = String(e.recallSummary || e.description || '').trim();
        const clipped = body.length > 170 ? `${body.slice(0, 170).trimEnd()}…` : body;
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
