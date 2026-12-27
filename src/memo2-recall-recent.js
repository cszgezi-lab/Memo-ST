/**
 * Memo 2.0 Recall Stage 3: Recent Hot/Warm Window Protection & Progressive Degradation Packing.
 */

import { eventGap } from './memo2-context.js';
import { estimateUnits } from './utils.js';
import { recordTitle } from './product-narrative.js';
import { sanitizeKeyDialogues, stripProvenanceFloors, novelEvolutionSteps } from './memo2-yaml.js';
import { extractKnownBy, extractInfoGap, extractLatestPointTime } from './memo2-schema.js';
import { isCardStarred } from './product-starred-floors.js';
import { clipNarrative, cleanClauseLine, eventExcerpt, dialogueKey, distinctDialogues } from './memo2-render.js';
import { cardMaxFloor, cardTimeText, compactEvolutionSteps } from './memo2-recall-graph.js';

export function packRecentHotAndWarm({
  deltas,
  warmCutoff,
  hotCutoff,
  recentBudget,
  starredFloorSet,
  chosenGuards,
  eligible,
  canonical,
  isContradictedLater,
  retainsGuard,
  expansion,
  sectionUnits,
}) {
  const priority = c => Number(c.salience || 0) + Number(c.importance || 0) / 10 + Number(!!c.provenance?.linked) + Number(isCardStarred(c,starredFloorSet));
  const newest = (a, b) => b.last - a.last || priority(b) - priority(a) || String(a.id).localeCompare(String(b.id));
  const recent = deltas.filter(c => !c.isFocusEvent && c.last >= warmCutoff).sort(newest);
  const older = deltas.filter(c => !c.isFocusEvent && c.last < warmCutoff);
  const hotCandidates = recent.filter(c => c.last >= hotCutoff);
  const guardEvents = new Set(chosenGuards.filter(g=>g.target&&g.event).map(g=>g.event.id));
  const protect = c => c.salience >= 4 || c.provenance?.linked || guardEvents.has(c.id);
  const protectedFirst = (a,b) => Number(!!protect(b))-Number(!!protect(a)) || newest(a,b);
  const hotPriority = c => Number(!!protect(c) || c.salience == null && isCardStarred(c,starredFloorSet));
  hotCandidates.sort((a,b)=>hotPriority(b)-hotPriority(a)||newest(a,b));
  const gapCache = new Map();
  const visibleGap = c => {
    if (!gapCache.has(c)) gapCache.set(c,eventGap({card:c,infoGap:extractInfoGap(c),participants:c.participants,
      knownBy:extractKnownBy(c)},eligible,canonical,warmCutoff,cardMaxFloor,isContradictedLater,retainsGuard));
    return gapCache.get(c).split('\uff1b').filter(part=>part &&
      !chosenGuards.some(g=>g.text.includes(part) && (!g.event || g.event.id===c.id || g.floor===cardMaxFloor(c)))).join('\uff1b');
  };
  const eventItem = (c, cap, keep=protect(c)) => {
    const excerpt = eventExcerpt(c, cap, expansion.rareQueryTerms, Math.floor(cap/2), keep ? Infinity : 3);
    const rawSteps = keep && Array.isArray(c.evolutionSteps) ? c.evolutionSteps : compactEvolutionSteps(c.evolutionSteps);
    return {
      id:c.id, card:c, title:recordTitle(c),
      status:c.eventStatus || '', time:c.updatesEventId ? extractLatestPointTime(cardTimeText(c)) : cardTimeText(c),
      location:String(c.location ?? '').trim(), participants:c.participants ?? [], subjects:c.subjects,
      evolutionSteps:novelEvolutionSteps(rawSteps, excerpt.body),
      ...excerpt,
      knownBy:extractKnownBy(c), infoGap:visibleGap(c),
    };
  };
  const chosenHot = [],hotQuotes=new Set();
  const hotIds = new Set();
  const hotCap = Math.floor(recentBudget * 0.62);
  const recentCost = (hotMicros, warmMacros) => sectionUnits({hotMicros,warmMacros});
  let hotUsed = 0;
  for (const c of hotCandidates) {
    if (hotCap-hotUsed<4) break;
    const item = eventItem(c,650);
    item.keyDialogues=distinctDialogues(item.keyDialogues,new Set(hotQuotes));
    if (!item.body && !item.title) continue;
    const cost = recentCost([item],[]);
    if (hotUsed + cost > hotCap) {
      const room = hotCap-hotUsed;
      if (protect(c) && item.body && cost>room) {
        const small = clipNarrative(item.body,Math.max(0,item.body.length-(cost-room)),{provenance:c.provenance});
        if (small || item.keyDialogues.length || item.evolutionSteps.length) item.body=small;
      }
      if (recentCost([...chosenHot,item],[])>hotCap) {
        if (!item.evolutionSteps.length || protect(c)) continue;
        item.evolutionSteps = [];
      }
      const amount = recentCost([...chosenHot,item],[]);
      if (amount>hotCap) continue;
      hotUsed=amount;
    } else hotUsed+=cost;
    for (const q of item.keyDialogues) hotQuotes.add(dialogueKey(q));
    chosenHot.push(item);
    hotIds.add(c.id);
  }
  chosenHot.sort((a,b)=>newest(b.card,a.card));
  const cueCache = new Map();
  const cue = (c, cap) => {
    const key = c.id + ':' + cap;
    if (!cueCache.has(key)) {
      const title = stripProvenanceFloors(recordTitle(c) || '').replace(/^平行线[：:]\s*/u, '').trim();
      const step = Array.isArray(c.evolutionSteps) && c.evolutionSteps.length
        ? stripProvenanceFloors(String(c.evolutionSteps.at(-1) ?? '')).trim()
        : '';
      const rawDesc = stripProvenanceFloors(c.description || c.recallSummary || '').trim();
      let line = '';
      if (cap <= 48) {
        line = cleanClauseLine(c.updatesEventId && step ? step : (title || step || rawDesc), Math.max(36, cap));
      } else if (c.updatesEventId && step) {
        line = cleanClauseLine(step, cap);
      } else if (title && title.length >= 10) {
        const tailRoom = cap - title.length - 1;
        if (tailRoom >= 36 && step && !title.includes(step.slice(0, 8))) {
          line = `${title}：${cleanClauseLine(step, tailRoom)}`;
        } else {
          line = cleanClauseLine(title, cap);
        }
      } else {
        line = cleanClauseLine(step || rawDesc, cap);
      }
      const actor = c.participants?.[0];
      if (c.provenance?.anchors?.length && cap >= 72 && !c.provenance.anchors.some(a => line.includes(a))) {
        const excerpt = clipNarrative(rawDesc,cap,{provenance:c.provenance,beats:c.beats});
        if (excerpt) line = excerpt;
      }
      if (!line) line=cleanClauseLine(title,cap) || cleanClauseLine(rawDesc,cap) || title;
      const prefix = actor && line && !line.includes(actor) ? `${actor}：` : '';
      cueCache.set(key, line ? `${prefix}${line}` : '');
    }
    return cueCache.get(key);
  };
  const upgraded = new Set(), warmExtra = new Map();
  const dialoguesOf = c => distinctDialogues(sanitizeKeyDialogues([...(c.keyDialogues??[]),...(c.focusDialogues??[])]));
  const renderWarm = (members, promotedIds) => {
    const groups = [];
    for (const c of [...members].sort((a, b) => a.first - b.first || a.last - b.last)) {
      let g = groups.at(-1);
      if (!g || g.batchId !== c.batchId || g.end + 1 < c.first) {
        g = { batchId: c.batchId, end: c.last, beats: [] };
        groups.push(g);
      }
      g.end = Math.max(g.end, c.last);
      // A promoted beat still connects its batch, without contributing text or coverage.
      if (!promotedIds?.has(c.id)) g.beats.push(c);
    }
    const seen=new Set();
    return groups.filter(g=>g.beats.length).map(({ batchId, beats }) => {
      const last = [...beats].sort(newest)[0];
      const time = extractLatestPointTime(cardTimeText(last));
      const summary = beats.map(c => [cue(c, upgraded.has(c.id)?96:32),warmExtra.get(c.id)?.body].filter(Boolean).join('\n')).join('\n');
      const id = 'warm-' + batchId + '-' + beats[0].id;
      const cardIds = beats.map(c => c.id);
      const card = { id, category: 'summaryView', summaryTier: 'macro', eventRefs: cardIds, text: summary,
        floorSpans: beats.flatMap(c => c.localSpans), temporal: { occurredAt: time } };
      const keyDialogues = distinctDialogues(beats.flatMap(c=>warmExtra.get(c.id)?.quotes??[]),seen);
      return { id, card, cardIds, time, summary, keyDialogues };
    });
  };
  const residual = () => recent.filter(c=>!hotIds.has(c.id) && cue(c,32)).sort(protectedFirst);
  const warmCandidates = residual();
  const warmMembers = [...warmCandidates];
  const needsWarmProof = c => Boolean(c.provenance?.linked || guardEvents.has(c.id));
  const proofLines = new Map();
  let proofReserve = 0;
  for (const c of warmMembers) {
    if (!needsWarmProof(c)) continue;
    const lines = distinctDialogues(dialoguesOf(c), new Set(hotQuotes)).slice(0, 2).map(quote=>{
      const text = typeof quote==='string' ? quote : [quote.speaker,quote.text].filter(Boolean).join('：');
      return {quote,cost:estimateUnits(JSON.stringify(text))+3};
    });
    for (const step of novelEvolutionSteps(c.evolutionSteps ?? [], cue(c, 96)).slice(-2)) {
      if (step && !cue(c,32).includes(step)) lines.push({step,cost:estimateUnits(step)+1});
    }
    if (lines.length) proofLines.set(c.id,lines);
    for (const line of lines) proofReserve+=line.cost;
  }
  const fillerRoom = warmMembers.reduce((n,c)=>n+(!protect(c)&&c.salience<=2?estimateUnits(cue(c,32)):0),0);
  const cueLimit = recentBudget-Math.min(proofReserve,fillerRoom);
  let chosenWarm = renderWarm(warmMembers);
  let recentUsed = recentCost(chosenHot,chosenWarm);
  while (recentUsed>recentBudget || recentUsed>cueLimit && warmMembers.at(-1)?.salience<=2 && !protect(warmMembers.at(-1))) {
    const routine = chosenHot.find(x=>!protect(x.card));
    if (routine) {
      if (routine.evolutionSteps.length) routine.evolutionSteps=[];
      else {
        hotIds.delete(routine.id);
        chosenHot.splice(chosenHot.indexOf(routine),1);
        if (cue(routine.card,32)) warmMembers.push(routine.card);
        warmMembers.sort(protectedFirst);
      }
    } else if (warmMembers.length) {
      const excess = recentUsed-cueLimit;
      let removed = 0;
      while (warmMembers.length && removed<excess) {
        if (removed>=recentUsed-recentBudget && protect(warmMembers.at(-1))) break;
        const last = warmMembers.pop();
        removed+=estimateUnits(cue(last,32));
        if (protect(last)) break;
      }
    } else break;
    chosenWarm=renderWarm(warmMembers);
    recentUsed=recentCost(chosenHot,chosenWarm);
  }
  let detailRoom = Math.max(0,recentBudget-recentUsed);
  let warmQuoteCount = 0;
  for (const c of warmMembers) {
    if (!needsWarmProof(c) || detailRoom<1) continue;
    const quotes=[], steps=[];
    for (const {quote,step,cost} of proofLines.get(c.id)??[]) {
      if (cost>detailRoom) continue;
      if (quote) {
        if (warmQuoteCount >= 4) continue;
        quotes.push(quote);
        warmQuoteCount++;
      }
      else steps.push(step);
      detailRoom-=cost;
    }
    if (quotes.length || steps.length) warmExtra.set(c.id,{quotes,body:steps.join('\n')});
  }
  if (warmExtra.size) {
    chosenWarm=renderWarm(warmMembers);
    recentUsed=recentCost(chosenHot,chosenWarm);
    while (recentUsed>recentBudget && warmExtra.size) {
      warmExtra.delete([...warmExtra.keys()].at(-1));
      chosenWarm=renderWarm(warmMembers);
      recentUsed=recentCost(chosenHot,chosenWarm);
    }
  }
  const upgrades = [];
  for (const c of warmMembers) {
    const room = recentBudget-recentUsed;
    if (room<8) break;
    const floor = estimateUnits(cue(c,32));
    const extra = estimateUnits(cue(c,96))-floor;
    if (extra>room) continue;
    upgrades.push(c.id);
    upgraded.add(c.id);
    recentUsed += extra;
  }
  if (upgrades.length) {
    do {
      chosenWarm=renderWarm(warmMembers);
      recentUsed=recentCost(chosenHot,chosenWarm);
      if (recentUsed>recentBudget) upgraded.delete(upgrades.pop());
      else break;
    } while (upgrades.length);
    if (!upgrades.length) {
      chosenWarm=renderWarm(warmMembers);
      recentUsed=recentCost(chosenHot,chosenWarm);
    }
  }
  const warmIds = new Set(warmMembers.map(c=>c.id));
  const toCold = recent.filter(c=>!hotIds.has(c.id) && !warmIds.has(c.id)).sort(protectedFirst);
  const pruneWarmMembers = promotedIds => {
    for (const id of promotedIds) warmIds.delete(id);
    if (warmIds.size === warmMembers.length) return recentUsed;
    chosenWarm.splice(0,chosenWarm.length,...renderWarm(warmMembers,promotedIds));
    warmMembers.splice(0,warmMembers.length,...warmMembers.filter(c=>warmIds.has(c.id)));
    recentUsed=recentCost(chosenHot,chosenWarm);
    // Removing a batch's last beat can reveal a longer story time.
    while (recentUsed>recentBudget && warmMembers.length) {
      const removed=warmMembers.pop();
      warmIds.delete(removed.id);
      toCold.push(removed);
      chosenWarm.splice(0,chosenWarm.length,...renderWarm(warmMembers));
      recentUsed=recentCost(chosenHot,chosenWarm);
    }
    return recentUsed;
  };
  return {
    recent,
    older,
    hotCandidates,
    warmCandidates,
    warmMembers,
    pruneWarmMembers,
    chosenHot,
    chosenWarm,
    hotIds,
    warmIds,
    toCold,
    get recentUsed() { return recentUsed; },
    protect,
    visibleGap,
    eventItem,
    cue,
    dialoguesOf,
  };
}
