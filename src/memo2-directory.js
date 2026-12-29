/**
 * Memo 3.0 Dual-Mode Event Quick-Reference Table (`事件速查表 / 大事记目录`).
 *
 * Zero extra API calls — projected directly from existing Memo 3.0 cards:
 *  1. Internal & Player UI Mode (`大事记速查` + Summary State Snapshot):
 *     Preserves exact floor mapping (`401–405 楼 ↔ 时间 ↔ 参与人 ↔ 一句话事由`).
 *  2. Chat LLM Injection Mode (`远期大事速查` in Recall YAML):
 *     Covers Cold history (`< warmCutoff`) only, deduplicates items already
 *     expanded in `近期事件` / `远期关联记忆` this turn, auto-folds oldest
 *     non-starred batches at 2,000–3,000 floors within `directoryBudgetUnits`
 *     (default 1,200 units / ≤ 45 lines), and strips ALL floor numbers.
 */

import { estimateUnits } from './utils.js';
import { sourceFloors, narrativeText, recordTitle } from './product-narrative.js';
import { visitEventSeries,consolidateEvolvingEvents, extractKnownBy, extractLatestPointTime, formatFloorSpans, toFloorSpans } from './memo2-schema.js';
import { clipNarrative, cleanClauseLine } from './memo2-render.js';
import { stripProvenanceFloors } from './memo2-yaml.js';
import { foldName } from './persona-identity.js';
import { resolveStarredFloors, isCardStarred } from './product-starred-floors.js';

export const DIRECTORY_OVERRIDES_STORE_KEY = 'directory-overrides-v1';

export function normalizeDirectoryOverrides(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [id, val] of Object.entries(raw)) {
    if (!id || !val || typeof val !== 'object') continue;
    const summary = typeof val.summary === 'string' ? clipNarrative(val.summary,140) : '';
    const pinned = Boolean(val.pinned);
    const hidden = Boolean(val.hidden);
    if (!summary && !pinned && !hidden) continue;
    out[id] = {
      ...(summary ? { summary } : {}),
      ...(pinned ? { pinned: true } : {}),
      ...(hidden ? { hidden: true } : {}),
      updatedAt: Number.isFinite(val.updatedAt) ? val.updatedAt : Date.now(),
    };
  }
  return out;
}

function cardFloorSpan(card) {
  const floors = sourceFloors(card).filter(Number.isInteger);
  let res = [-1, -1];
  if (floors.length) res = [Math.min(...floors), Math.max(...floors)];
  else if (Array.isArray(card?.floorRange) && card.floorRange.length >= 2) {
    const lo = Number(card.floorRange[0]), hi = Number(card.floorRange[1]);
    if (Number.isInteger(lo) && Number.isInteger(hi)) res = [Math.min(lo, hi), Math.max(lo, hi)];
  } else if (Number.isInteger(card?.floorIndex)) {
    res = [card.floorIndex, card.floorIndex];
  }
  return res;
}

function formatFloorLabel(lo, hi) {
  if (lo < 0 || hi < 0) return '未标楼层';
  return lo === hi ? `第 ${lo} 楼` : `第 ${lo}–${hi} 楼`;
}

function cardTime(card) {
  const t = card?.temporal ?? card?.time;
  if (!t) return '';
  const raw = typeof t === 'string' ? t : narrativeText(t.occurredAt ?? t.actualAt ?? t.plannedFor ?? t);
  const value=String(card.deltaId ? extractLatestPointTime(raw) : raw).replace(/\s+/gu,' ').trim();
  if (/^\u2026/u.test(value)) return '';
  if (value.length<=48) return value;
  const first=value.split(/[,;\u3002\uff0c\uff1b]|\s+(?:--|\u2014|\u81f3|\u5230|~)\s+/u)[0].trim();
  return first.length<=48 ? first : extractLatestPointTime(value);
}

function firstCleanSentence(text, maxLen = 72) {
  return cleanClauseLine(text, maxLen);
}

function eventOneLiner(card, overrideSummary = '') {
  if (overrideSummary) return overrideSummary;
  const title = String(recordTitle(card) ?? '').replace(/\s+/gu, ' ').trim();
  const last = Array.isArray(card.evolutionSteps) ? String(card.evolutionSteps.at(-1) ?? '').trim() : '';
  const body = String(card.description || card.recallSummary || '');
  const supported = card.provenance?.linked || card.pivot != null || card.salience >= 4;
  if (body && supported) return cleanClauseLine(body,76,card) || cleanClauseLine(title,76);
  if (card.updatesEventId && last) return cleanClauseLine(last,76);
  if (title && title.length >= 10 && title.length <= 72) return title;
  if (!title || body.startsWith(title)) return cleanClauseLine(body || last,76);
  if (title.length > 42 || !body) return cleanClauseLine(title,76);
  return title + '：' + cleanClauseLine(body,75-title.length);
}

function rowEvidence(card) {
  const linked = card.provenance?.linked === true;
  const asymmetric = card.provenance?.asymmetric === true;
  const weight = Number.isInteger(card.salience) && card.salience >= 1 && card.salience <= 5 ? card.salience : 0;
  const importance = Math.max(0,Math.min(10,Number(card.importance ?? card.importanceLevel) || 0));
  return {
    linked, asymmetric, salience:weight, importance,
    rank:Number(linked)*256 + Number(asymmetric)*128 + weight*16 + importance,
  };
}

function priorityScore(row) {
  return Number(!!(row.pinned))*512 + (row.rank ?? 0) + Number(!!row.starred)*12;
}

function localize(macros,emit,normalized=false){
  const batches = new Map();
  for (const macro of macros) {
    const span = cardFloorSpan(macro);
    for (const id of macro.eventRefs ?? []) {
      if (!batches.has(id)) batches.set(id, { id: macro.id, span });
    }
  }
  const seen=new Set();
  return (beats,ev=beats.at(-1) )=>{
    for(const beat of beats){
      if(seen.has(beat.id))continue;
      seen.add(beat.id);
      const batch = batches.get(beat.id);
      const dependencies = normalized ? beat.sourceFloors : sourceFloors(beat);
      let floors = dependencies;
      const [lo, hi] = batch?.span ?? [-1, -1];
      const local = lo < 0 ? [] : floors.filter(f => f >= lo && f <= hi);
      const mismatch = lo >= 0 && floors.length > 0 && !local.length;
      if (local.length) floors = local;
      let spans = toFloorSpans(floors);
      let coarse = false;
      if (!spans.length) {
        const [start, end] = cardFloorSpan(beat);
        if (start >= 0) spans = [[start, end]];
        else if (lo >= 0) {
          spans = [[lo, hi]];
          coarse = true;
        }
      }
      const first = spans[0]?.[0] ?? -1;
      const last = spans.at(-1)?.[1] ?? -1;
      const batchId = batch?.id ?? 'window-' + Math.floor(Math.max(0, last - 1) / 20);
      emit(Object.assign(beat,{
        deltaId: beat.beat_id ?? beat.id,
        timelineId: ev.id,
        batchId,
        dependencyFloors: dependencies,
        localSpans: spans,
        sourceFloors: floors,
        first, last, coarse, mismatch,
        memberIds: [beat.id],
      }));
    }
  };
}
export function indexLocalBeats(cards,emit,macros,floorMemo){
  const project=localize(macros ?? cards.filter(c=>c.category==='summaryView'&&c.summaryTier==='macro'),emit,true);
  const participation = [];
  visitEventSeries(cards, beats => {
    const latest = beats.at(-1);
    participation.push({
      id: latest.id, eventKey: latest.eventKey, title: latest.title,
      participants: beats.length === 1 ? latest.participants : [...new Set(beats.flatMap(row => row.participants ?? []).filter(Boolean))],
      sourceFloors: beats.length === 1 ? latest.sourceFloors : beats.flatMap(row => row.sourceFloors)
    });
    project(beats);
  },{floorMemo});
  return participation;
}
export function projectEventDeltas(events,macros=[]){
  const deltas=[];
  const project=localize(macros,b=>deltas.push(b));
  for(const ev of events)project((ev.beats?.length?ev.beats:[ev]).map(b=>({...b})),ev);
  return deltas;
}

export function buildEventDirectory(cards = [], {
  starredFloors = [],
  overrides = {},
  liveChat = null,
  deltaEvents,
} = {}) {
  const arr = (Array.isArray(cards) ? cards : []).filter(c => c && !['retracted', 'superseded'].includes(c.lifecycleState));
  const normOverrides = normalizeDirectoryOverrides(overrides);
  const { floorSet: starredFloorSet, list: resolvedStars } = resolveStarredFloors(starredFloors, liveChat);

  const consolidatedEvents = deltaEvents ?? consolidateEvolvingEvents(arr, {  });
  const rows = [];

  // Event-Centric Quick-Reference: ONE clean row per consolidated event (floors shown as internal evidence)
  for (const ev of consolidatedEvents) {
    const fl = ev.sourceFloors ?? [];
    const [lo, hi] = ev.localSpans?.length ? [ev.first, ev.last] : fl.length ? [fl[0], fl.at(-1)] : cardFloorSpan(ev);
    const ov = normOverrides[ev.id] ?? {};
    const hitStars = fl.filter(f => starredFloorSet.has(f));
    const isStarred = hitStars.length > 0 || isCardStarred(ev, starredFloorSet);
    let oneLine;
    rows.push({
      id: ev.id,
      kind: isStarred ? 'starred' : 'event',
      startFloor: lo,
      endFloor: hi,
      floorLabel: ev.floorSpanText || formatFloorSpans(fl) || formatFloorLabel(lo, hi),
      time: cardTime(ev),
      ...rowEvidence(ev),
      spans: ev.localSpans ?? toFloorSpans(fl),
      eventStatus: ev.eventStatus || '进行中',
      participants: (ev.participants ?? []).slice(0, 6),
      knownBy: (ev.knownBy?.length ? ev.knownBy : extractKnownBy(ev)).slice(0, 6),
      get summary() { return oneLine ??= eventOneLiner(ev, ov.summary); },
      starred: isStarred,
      pinned: Boolean(ev.pinned || ov.pinned),
      hidden: Boolean(ov.hidden || normOverrides[ev.timelineId]?.hidden),
      redundantWithStarRow: false,
      coveredCardIds: ev.memberIds?.length ? ev.memberIds : [ev.id],
      starredFloorsInRow: hitStars,
    });
  }

  {
    const members = new Set(rows.flatMap(row => row.coveredCardIds));
    const nativeMacros = arr.filter(c => c.category === 'summaryView' && c.summaryTier === 'macro' &&
      (!members.size || (c.eventRefs?.length && !c.eventRefs.some(id => members.has(id)))));
    for (const macro of nativeMacros) {
      const [lo, hi] = cardFloorSpan(macro);
      const ov = normOverrides[macro.id] ?? {};
      const hitStars = resolvedStars.filter(s => lo >= 0 && s.floorIndex >= lo && s.floorIndex <= hi).map(s => s.floorIndex);
      rows.push({
        id: macro.id,
        kind: 'event',
        orphan: true,
        startFloor: lo,
        endFloor: hi,
        floorLabel: formatFloorLabel(lo, hi),
        time: cardTime(macro),
        eventStatus: '进行中',
        participants: (macro.participants ?? []).slice(0, 5),
        knownBy: (macro.participants ?? []).slice(0, 5),
        summary: ov.summary || firstCleanSentence(macro.text ?? macro.description ?? '', 72) || '剧情记录',
        starred: hitStars.length > 0,
        pinned: Boolean(ov.pinned),
        hidden: Boolean(ov.hidden),
        redundantWithStarRow: false,
        coveredCardIds: [macro.id],
        starredFloorsInRow: hitStars,
      });
    }
  }

  const kindRank = { starred: 1, event: 2 };
  rows.sort((a, b) =>
    (a.startFloor - b.startFloor) ||
    (a.endFloor - b.endFloor) ||
    ((kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9))
  );

  return rows;
}

function formatColdDirectoryLine(row) {
  const prefix = (row.pinned) ? '[重点] ' : '';
  const cleanTime = stripProvenanceFloors(row.time || '');
  const actors = (row.participants ?? [])
    .map(p => stripProvenanceFloors(String(p ?? '').trim()))
    .filter(Boolean)
    .slice(0, 4);
  const cleanSummary = stripProvenanceFloors(row.summary || '');
  if (!cleanSummary) return '';
  const timePart = cleanTime ? `[${cleanTime}] ` : '';
  const actorPart = actors.length ? `${actors.join('、')}：` : '';
  const body = cleanSummary.startsWith(actors[0] ?? '\0') ? cleanSummary : `${actorPart}${cleanSummary}`;
  return stripProvenanceFloors(`${prefix}${timePart}${body}`).trim();
}

/**
 * Select & auto-fold Cold (`< warmCutoff`) quick-reference lines for Chat Recall YAML.
 *  - Zero floor numbers!
 *  - Skips any entry already expanded in `近期事件` or `远期关联记忆` this turn!
 *  - Auto-folds oldest ordinary batches when archive grows to 2,000–3,000+ floors!
 */
export function selectColdDirectoryForRecall(directoryRows = [], {
  warmCutoff = 0,
  excludedCardIds = new Set(),
  demotedCardIds = new Set(),
  priorityActors = null,
  budgetUnits = 1200,
  maxLines = 45,
} = {}) {
  if (!Array.isArray(directoryRows) || !directoryRows.length || budgetUnits <= 0 || maxLines <= 0) {
    return { lines: [], usedUnits: 0, rowCount: 0, foldedEraCount: 0 };
  }

  const eligible = directoryRows.filter(row => {
    if (!row || row.hidden || row.redundantWithStarRow) return false;
    if (!row.orphan && !demotedCardIds.has(row.id) && (row.endFloor < 0 || row.endFloor >= warmCutoff)) return false;
    // Skip if already expanded in full in `近期事件` or `远期关联记忆` this turn!
    if (excludedCardIds.has(row.id)) return false;
    if (Array.isArray(row.coveredCardIds) && row.coveredCardIds.length > 0 &&
        row.coveredCardIds.every(id => excludedCardIds.has(id))) {
      return false;
    }
    return true;
  });

  if (!eligible.length) return { lines: [], usedUnits: 0, rowCount: 0, foldedEraCount: 0 };

  const actorBoost = r => {
    if (!priorityActors?.size || !Array.isArray(r.participants) || !r.participants.length) return 0;
    return r.participants.some(p => priorityActors.has(foldName(p))) ? 1.5 : 0;
  };
  const priority = r => demotedCardIds.has(r.id) || r.orphan || r.pinned || r.starred ||
    r.linked || r.salience >= 4 || actorBoost(r) > 0;
  const hardPriority = r => demotedCardIds.has(r.id) || r.pinned;
  const rank = (a,b) => Number(demotedCardIds.has(b.id)) - Number(demotedCardIds.has(a.id)) ||
    (priorityScore(b) + actorBoost(b)) - (priorityScore(a) + actorBoost(a)) || b.endFloor - a.endFloor || String(a.id).localeCompare(String(b.id));

  const headerUnits = 16;
  let usedUnits = headerUnits;

  const priorityRows = eligible.filter(priority).sort(rank);
  const reserved = priorityRows.filter(r => hardPriority(r) || r.linked).length;
  const candidatePriority = priorityRows.slice(0, Math.min(maxLines, Math.max(24, reserved)));
  const candidatePrioritySet = new Set(candidatePriority);
  const hasOrdinaryPool = eligible.some(r => !candidatePrioritySet.has(r));
  // Reserve at least 40% of budgetUnits for timeline coverage when ordinary history exists,
  // unless hard-pinned / focus / warm-overflow rows themselves need more.
  const softPriorityCap = hasOrdinaryPool ? Math.max(headerUnits, Math.floor(budgetUnits * 0.6)) : budgetUnits;

  const keptPriorityItems = [];
  const chosenIds = new Set();
  for (const row of candidatePriority) {
    if (keptPriorityItems.length >= maxLines) break;
    const line = formatColdDirectoryLine(row);
    if (!line) continue;
    const u = estimateUnits(line) + 3;
    const limit = hardPriority(row) ? budgetUnits : softPriorityCap;
    if (usedUnits + u > limit) continue;
    keptPriorityItems.push({ row, line, u, isPriority: true });
    chosenIds.add(row.id);
    usedUnits += u;
  }

  // Any soft-priority rows skipped due to softPriorityCap rejoin ordinaryRows in chronological order
  // so they still participate in era folding rather than vanishing from the timeline.
  const ordinaryItems = [];
  let totalOrdinaryUnits = 0;
  for (const row of eligible) {
    if (chosenIds.has(row.id)) continue;
    const line = formatColdDirectoryLine(row);
    if (!line) continue;
    const u = estimateUnits(line) + 3;
    ordinaryItems.push({ row, line, u, isPriority: false });
    totalOrdinaryUnits += u;
  }

  const remainingSlots = Math.max(0, maxLines - keptPriorityItems.length);
  const remainingBudget = Math.max(0, budgetUnits - usedUnits);
  let selectedOrdinary = [];
  let foldedEraCount = 0;

  const buildFoldedEras = (olderRows, eraSlots) => {
    if (!olderRows.length) return { eras: [], count: 0 };
    const groupSize = Math.max(2, Math.ceil(olderRows.length / Math.max(1, eraSlots)));
    const eras = [];
    let count = 0;
    for (let i = 0; i < olderRows.length; i += groupSize) {
      const chunk = olderRows.slice(i, i + groupSize);
      if (chunk.length === 1) {
        eras.push(chunk[0]);
        continue;
      }
      count++;
      const firstT = chunk.find(c => c.time)?.time ?? '';
      const lastT = [...chunk].reverse().find(c => c.time)?.time ?? '';
      const timeSpan = firstT && lastT && firstT !== lastT ? `${firstT}–${lastT}` : (firstT || lastT);
      const actors = [...new Set(chunk.flatMap(c => c.participants ?? []))].slice(0, 4);
      // Pick 2 representatives that span both halves of the folded era (preferring higher priorityScore within each half)
      const mid = Math.max(1, Math.floor(chunk.length / 2));
      const firstHalfBest = [...chunk.slice(0, mid)].sort((a, b) => priorityScore(b) - priorityScore(a) || a.startFloor - b.startFloor)[0];
      const secondHalfBest = [...chunk.slice(mid)].sort((a, b) => priorityScore(b) - priorityScore(a) || b.endFloor - a.endFloor)[0];
      const representatives = [firstHalfBest, secondHalfBest].filter(Boolean).sort((a, b) => a.startFloor - b.startFloor);
      const keyPoints = representatives.map(row => row.summary)
        .filter(Boolean)
        .filter((v, idx, a) => a.indexOf(v) === idx)
        .map(s => firstCleanSentence(s, 34))
        .join('；');
      const eraRow = {
        id: `era-${chunk[0].id}-${chunk.at(-1).id}`,
        kind: 'era',
        startFloor: chunk[0].startFloor,
        endFloor: chunk.at(-1).endFloor,
        time: timeSpan,
        participants: actors,
        summary: keyPoints,
        starred: false,
        pinned: false,
      };
      const line = formatColdDirectoryLine(eraRow);
      if (line) eras.push({ row: eraRow, line, u: estimateUnits(line) + 3, isPriority: false });
    }
    return { eras, count };
  };

  if (remainingSlots > 0 && remainingBudget > 0 && ordinaryItems.length > 0) {
    if (ordinaryItems.length <= remainingSlots && totalOrdinaryUnits <= remainingBudget) {
      selectedOrdinary = ordinaryItems;
    } else {
      // Budget-aware folding: estimate how many lines actually fit in remainingBudget
      // so long archives fold older history into continuous era rows instead of tail-truncating!
      const avgUnits = totalOrdinaryUnits / ordinaryItems.length;
      let fitSlots = Math.min(
        remainingSlots,
        ordinaryItems.length - 1,
        Math.max(2, Math.floor(remainingBudget / Math.max(28, avgUnits * 1.08)))
      );
      if (fitSlots < 2 && ordinaryItems.length >= 2) fitSlots = 2;

      const tryBuild = slots => {
        const recentDirectCount = slots <= 1 ? slots : Math.min(16, Math.max(1, Math.floor(slots * 0.45)));
        const recentDirect = recentDirectCount ? ordinaryItems.slice(-recentDirectCount) : [];
        const olderRows = ordinaryItems.slice(0, ordinaryItems.length - recentDirectCount).map(x => x.row);
        if (!olderRows.length) return { items: recentDirect, count: 0, units: recentDirect.reduce((s, x) => s + x.u, 0) };
        const eraSlots = Math.max(1, slots - recentDirect.length);
        const { eras, count } = buildFoldedEras(olderRows, eraSlots);
        // Normalize any single-element chunk in `eras` that is still a raw row
        const normEras = eras.map(e => e.line ? e : (() => {
          const line = formatColdDirectoryLine(e);
          return { row: e, line, u: estimateUnits(line) + 3, isPriority: false };
        })()).filter(e => e.line);
        const items = [...normEras, ...recentDirect];
        const units = items.reduce((s, x) => s + x.u, 0);
        return { items, count, units, eras: normEras, recentDirect };
      };

      let built = tryBuild(fitSlots);
      // If folded lines are slightly longer than avgUnits, step down fitSlots once or twice so the whole timeline fits without holes!
      while (built.units > remainingBudget && fitSlots > 2) {
        const ratio = remainingBudget / Math.max(1, built.units);
        const nextSlots = Math.max(2, Math.min(fitSlots - 1, Math.floor(fitSlots * ratio)));
        fitSlots = nextSlots;
        built = tryBuild(fitSlots);
        if (fitSlots === 2) break;
      }

      if (built.units <= remainingBudget) {
        selectedOrdinary = built.items;
      } else {
        // Ultra-tight budget fallback: interleave newest boundary & era spine so neither side is 100% starved
        const picked = new Set();
        let ordUsed = 0;
        const eras = built.eras ?? [];
        const recents = [...(built.recentDirect ?? [])].reverse();
        const maxLen = Math.max(eras.length, recents.length);
        for (let idx = 0; idx < maxLen; idx++) {
          for (const candidate of [eras[idx], recents[idx]]) {
            if (!candidate || picked.has(candidate)) continue;
            if (keptPriorityItems.length + picked.size >= maxLines) break;
            if (ordUsed + candidate.u > remainingBudget) continue;
            picked.add(candidate);
            ordUsed += candidate.u;
          }
        }
        selectedOrdinary = built.items.filter(x => picked.has(x));
      }
      foldedEraCount = selectedOrdinary.filter(x => x.row.kind === 'era').length;
    }
  }

  const acceptedItems = [...keptPriorityItems, ...selectedOrdinary]
    .sort((a, b) => a.row.startFloor - b.row.startFloor || a.row.endFloor - b.row.endFloor);
  usedUnits = acceptedItems.length
    ? headerUnits + acceptedItems.reduce((s, x) => s + x.u, 0)
    : 0;

  // Restore chronological order & deduplicate identical lines
  const seenLines = new Set();
  const finalLines = [];
  const renderedIds = [];
  for (const item of acceptedItems) {
    if (seenLines.has(item.line)) continue;
    seenLines.add(item.line);
    finalLines.push(item.line);
    if (item.row.kind !== 'era') renderedIds.push(item.row.id);
  }

  return {
    lines: finalLines,
    renderedIds,
    usedUnits: finalLines.length ? usedUnits : 0,
    rowCount: finalLines.length,
    foldedEraCount,
  };
}

/**
 * Select top ≤ 15 relevant historical directory rows (WITH internal floor labels)
 * for `buildSummaryStateSnapshot` so routine summary recognizes callbacks to old events.
 */
export function selectDirectoryForSummarySnapshot(directoryRows = [], mentionedPeopleSet = new Set(), {
  maxFloorExclusive = Infinity,
  limit = 14,
} = {}) {
  if (!Array.isArray(directoryRows) || !directoryRows.length) return [];
  const candidates = directoryRows
    .filter(r => r && !r.hidden && !r.redundantWithStarRow && r.endFloor >= 0 && r.endFloor < maxFloorExclusive)
    .map(row => {
      const actorHits = (row.participants ?? []).filter(p => mentionedPeopleSet.has(foldName(p))).length;
      const score = priorityScore(row) + Math.min(3,actorHits) * 32;
      return { row, actorHits, score };
    })
    .filter(x => !mentionedPeopleSet.size || x.actorHits || x.row.linked || x.row.pinned || x.row.starred)
    .sort((a, b) => b.score - a.score || b.row.endFloor - a.row.endFloor)
    .slice(0, limit)
    .sort((a, b) => a.row.startFloor - b.row.startFloor);

  return candidates.map(({ row }) => {
    const floorTag = row.startFloor === row.endFloor
      ? `${row.startFloor}楼`
      : `${row.startFloor}-${row.endFloor}楼`;
    const starTag = (row.pinned || row.starred) ? '★' : '';
    const timeTag = row.time ? `${row.time}｜` : '';
    const actorTag = row.participants?.length ? `${row.participants.slice(0, 3).join('、')}：` : '';
    const body = row.summary.startsWith(row.participants?.[0] ?? '\0') ? row.summary : `${actorTag}${row.summary}`;
    return `[${starTag}${floorTag}] ${timeTag}${body}`;
  });
}
