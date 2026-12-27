/**
 * Memo 2.0 Recall Stage 4: Cold & Focus Multi-Signal Hybrid Scoring, Facet Selection & Era Directory.
 */

import { reunionAnchors, epistemicBridges, sceneBridges } from './memo2-context.js';
import { tokenizeChinese, retrieveMemories } from './retrieval.js';
import { estimateUnits } from './utils.js';
import { sourceFloors, recordTitle } from './product-narrative.js';
import { foldName } from './persona-identity.js';
import { consolidateEvolvingEvents, extractKnownBy, extractInfoGap, isTerminalThreadState } from './memo2-schema.js';
import { isCardStarred } from './product-starred-floors.js';
import { selectColdDirectoryForRecall } from './memo2-directory.js';
import { clipNarrative, dialogueKey, distinctDialogues } from './memo2-render.js';
import { STOP_QUERY_WORDS, titleFamilyRoot, cardMaxFloor, cardMinFloor, cardTimeText, compactEvolutionSteps } from './memo2-recall-graph.js';

function threadOrigins(threads,events,expansion,canonical,compatible) {
  const out=[];
  const carried = expansion.carriedTerms;
  if (expansion.explicitTitleRoots.length || expansion.ownerConceptPairs.length || expansion.direct.some(t=>!expansion.commonTerms.has(t)) ||
      expansion.dictEntityTerms.some(t=>t!==expansion.player && !expansion.commonTerms.has(t) && !carried?.has(t))) return out;
  const used=new Set();
  for (const thread of threads) {
    if (thread.ambiguous || !thread.strong.length) continue;
    const nonPlayer=[...thread.strong,...thread.weak].filter(n=>n!==expansion.player);
    if (!nonPlayer.length || !thread.intersection) continue;
    const record=thread.record, key=record.thread_id||record.id;
    const origin=record.immutable_anchor?.origin_tick??record.origin_tick;
    const candidates=[];
    for (const card of events) {
      if (card.ambiguous || card.hidden || card.is_hidden) continue;
      for (const beat of card.beats?.length?card.beats:[card]) {
        const link=beat.provenance;
        if (!link?.threads?.includes(key) || !compatible(beat,record) || beat.ambiguous ||
            beat.hidden || beat.is_hidden || beat.salience<=2) continue;
        const participants=new Set((beat.participants??[]).map(n=>foldName(canonical(n))));
        const overlap=nonPlayer.filter(n=>participants.has(n)).length;
        const source=Number.isSafeInteger(origin) && (sourceFloors(beat).includes(origin) || beat.first<=origin && origin<=beat.last);
        if (!overlap && !(source && expansion.player && participants.has(expansion.player))) continue;
        candidates.push({card,beat,source,overlap,thread:key});
      }
    }
    candidates.sort((a,b)=>Number(b.source)-Number(a.source) || b.overlap-a.overlap ||
      a.beat.last-b.beat.last || (b.beat.salience??0)-(a.beat.salience??0));
    const originHit=candidates[0];
    if (!originHit || used.has(originHit.card.id)) continue;
    if (!originHit.source && (!originHit.beat.provenance.explicit ||
        !originHit.beat.keyDialogues?.length && !originHit.beat.provenance.asymmetric && !(originHit.beat.salience>=4))) continue;
    used.add(originHit.card.id);
    out.push({card:originHit.card,origin:originHit,score:0,facets:['thread_origin'],reasons:['thread_origin']});
  }
  return out;
}

export async function scoreColdAndFocusCandidates({
  coldCards,
  warmCutoff,
  focusCards,
  expansion,
  graph,
  lexicon,
  index,
  vectorAdapter,
  reranker,
  settings,
  historyIntent,
  casualPeople = new Set(),
  starredFloorSet = new Set(),
  roleWeightOf = () => 2,
  signal,
}) {
  const allSearchable = [...focusCards, ...coldCards];
  if (!allSearchable.length) return { focusHits: [], coldHits: [], trace: { vector: { status: 'disabled' }, rerank: { status: 'disabled' } } };

  // Build document frequency table across cold corpus for IDF & high-frequency person damping
  const corpusSize = Math.max(1, coldCards.length);
  const features = expansion.features ?? new WeakMap();
  function fields(card) {
    if (features.has(card)) return features.get(card);
    const cuesText = foldName([...(card.searchCues ?? []), ...(card.tags ?? [])].join(' '));
    const titleText = foldName(String(card.title ?? ''));
    const locText = foldName(String(card.location ?? ''));
    const raw = card.description || card.recallSummary || '';
    const bodyText = foldName(card.aftermath ? raw + ' ' + card.aftermath : raw);
    const plain = !card.aftermath && raw === card.description ? bodyText : foldName(card.description ?? '');
    const subjects = (card.subjects ?? []).map(foldName);
    const actorList = [...(card.participants ?? []).map(foldName), ...subjects];
    const blob = foldName([card.title, ...(card.searchCues ?? card.tags ?? []), ...subjects, card.location, card.description].join(' '));
    const fullText = [titleText,cuesText,locText,bodyText,...actorList].join(' ');
    const value = {cuesText,titleText,locText,bodyText,plain,actorList,subjects,blob,fullText};
    features.set(card,value);
    return value;
  }
  const personDf = new Map();
  const termDf = new Map();
  const titleCueTermDf = new Map();
  const personEntries = (lexicon?.entries ?? []).filter(e => !e.disabled && e.kind === '人物');
  const personNameSet = new Set(personEntries.flatMap(e => [e.name, ...(e.aliases ?? [])]).map(foldName).filter(n => n.length >= 2));
  const dictEntitySet = new Set(expansion.dictEntityTerms ?? []);
  const named = new Set((expansion.dictHit?.terms ?? []).map(t=>foldName(t.name)));
  const warmOnStageActors = new Set(coldCards.filter(c=>c.isWarmCandidate).flatMap(c=>(c.participants ?? []).map(foldName)));
  const conceptTermSet = new Set(expansion.conceptTerms ?? []);
  const casualTermSet = new Set();
  for (const e of personEntries) {
    if (casualPeople.has(foldName(e.name))) {
      casualTermSet.add(foldName(e.name));
      for (const a of e.aliases ?? []) if (a.length >= 2) casualTermSet.add(foldName(a));
    }
  }

  for (const card of coldCards) {
    const {actorList, blob, titleText, cuesText} = fields(card);
    const actors = new Set(actorList);
    for (const a of actors) personDf.set(a, (personDf.get(a) ?? 0) + 1);
    if (!expansion.rareQueryTerms.length) continue;
    const titleCueBlob = `${titleText} ${cuesText}`;
    for (const t of expansion.rareQueryTerms) {
      if (blob.includes(t)) termDf.set(t, (termDf.get(t) ?? 0) + 1);
      if (titleCueBlob.includes(t)) titleCueTermDf.set(t, (titleCueTermDf.get(t) ?? 0) + 1);
    }
  }

  const corpusText = expansion.grams.length ? coldCards.map(c => fields(c).plain) : [];
  const grams = expansion.grams.filter(t => {
    let df = 0;
    for (const body of corpusText) if (body.includes(t) && ++df / corpusSize > 0.05) return false;
    return df > 0;
  }).sort((a,b) => b.length - a.length).filter((t,i,a) => !a.slice(0,i).some(x => x.includes(t))).slice(0,2);
  const isHighFreqPerson = term => {
    if (term === expansion.player || casualTermSet.has(term)) return true;
    if (!personNameSet.has(term)) return false;
    const df = personDf.get(term) ?? 0;
    return df / corpusSize > 0.12 || df >= 15;
  };

  // Non-person substantive terms from query
  const carriedSet = expansion.carriedTerms ?? new Set();
  const topicTerms = expansion.rareQueryTerms.filter(t => !personNameSet.has(t));
  const rawTopicTerms = topicTerms.filter(t => !carriedSet.has(t));
  const queryHasExplicitTopic = topicTerms.length > 0 || expansion.ownerConceptPairs.length > 0 || expansion.conceptTerms.length > 0;
  const rawQueryHasExplicitTopic = rawTopicTerms.length > 0
    || expansion.ownerConceptPairs.length > 0
    || expansion.conceptTerms.some(t => !carriedSet.has(t));
  const hasStrongQueryIntent = expansion.dictEntityTerms.some(t => !personNameSet.has(t))
    || expansion.direct.some(t => !personNameSet.has(t))
    || expansion.explicitTitleRoots.length > 0
    || expansion.ownerConceptPairs.length > 0
    || expansion.conceptTerms.length > 0
    || expansion.associatedTitles.length > 0;
  const rawHasStrongQueryIntent = expansion.dictEntityTerms.some(t => !personNameSet.has(t) && !carriedSet.has(t))
    || expansion.direct.some(t => !personNameSet.has(t))
    || expansion.explicitTitleRoots.length > 0
    || expansion.ownerConceptPairs.length > 0
    || expansion.conceptTerms.some(t => !carriedSet.has(t))
    || expansion.associatedTitles.some(t => !carriedSet.has(t));
  const weakSegmentedOnly = expansion.cleanQuery.length <= 64
    && expansion.words.size > 0
    && !hasStrongQueryIntent;
  const rawWeakSegmentedOnly = expansion.cleanQuery.length <= 64
    && expansion.words.size > 0
    && !rawHasStrongQueryIntent;
  const coldDirectTarget = expansion.direct.some(t => !expansion.commonTerms?.has(t));
  expansion.weakCastOnly = weakSegmentedOnly;
  const originMap = graph?.entityOriginFloor ?? new Map();

  // Optional online vector / rerank fusion via existing retrieveMemories when available
  const vectorScores = new Map();
  const rerankScores = new Map();
  let vectorTrace = { status: vectorAdapter ? 'skipped' : 'disabled' };
  let rerankTrace = { status: reranker ? 'skipped' : 'disabled' };

  if ((vectorAdapter || reranker) && index) {
    try {
      const searchableIds = new Set(allSearchable.map(c => c.id));
      const onlineQuery = [
        expansion.cleanQuery,
        ...expansion.associatedTitles,
        ...expansion.conceptTerms.slice(0, 8),
      ].filter(Boolean).join(' ');
      const res = await retrieveMemories({
        index,
        query: onlineQuery,
        limit: Math.max(24, settings.retrievalCandidateLimit ?? 28),
        vectorAdapter,
        reranker,
        signal,
        filter: c => searchableIds.has(c.id),
        totalTimeoutMs: settings.retrievalTimeoutMs,
        vectorTimeoutMs: settings.vectorTimeoutMs,
        vectorOptions: {
          rankConstant: settings.fusionRankConstant ?? 60,
          localWeight: settings.fusionLocalWeight ?? 1,
          vectorWeight: settings.vectorWeight ?? 1,
        },
        rerankOptions: {
          timeoutMs: settings.rerankTimeoutMs ?? 4000,
          maxCandidates: settings.rerankMaxCandidates ?? 24,
        },
      });
      vectorTrace = res.trace?.vector ?? vectorTrace;
      rerankTrace = res.trace?.rerank ?? rerankTrace;
      for (const c of res.candidates ?? []) {
        if (Number.isFinite(c.vectorScore)) vectorScores.set(c.id, c.vectorScore);
        if (Number.isFinite(c.rerankScore)) rerankScores.set(c.id, c.rerankScore);
      }
    } catch {
      // Keep rich local multi-signal results if online stage degrades
    }
  }

  const scored = [];
  for (const card of allSearchable) {
    const isFocus = Boolean(card.isFocusArchive);
    const {cuesText,titleText,locText,bodyText,actorList,subjects,fullText} = fields(card);
    const cardFloor = cardMinFloor(card);

    let score = 0;
    let hasSubstantiveSignal = false;
    let isOriginEvent = false;
    const reasons = [];
    const facets = new Set();

    // Signal 1: Explicit Owner + Concept Co-occurrence ("X家的Y" -> associated factual events)
    for (const [pIdx, pair] of expansion.ownerConceptPairs.entries()) {
      const hitsOwner = pair.owners.some(o => fullText.includes(o));
      const hitsConcept = pair.conceptTerms.some(ct => fullText.includes(ct));
      const ownerTitles = expansion.associatedTitles.filter(t =>
        pair.owners.some(o=>t.includes(o) || graph?.ownerToTitles?.get(o)?.has(t))
      );
      const hitsOwnerTitle = ownerTitles.some(t => fullText.includes(t));
      if (hitsOwner && (hitsConcept || hitsOwnerTitle)) {
        score += hitsOwnerTitle ? 5.6 : 4.2;
        hasSubstantiveSignal = true;
        facets.add(`ownerPair:${pIdx}`);
        reasons.push(`归属概念共现:${pair.rawOwner}+${pair.rawConcept}`);
      } else if (hitsOwnerTitle && hitsConcept) {
        score += 4.2;
        hasSubstantiveSignal = true;
        facets.add(`ownerPair:${pIdx}`);
        reasons.push(`归属专名+概念:${pair.rawOwner}`);
      }
    }

    // Signal 2: Auto-discovered Archive Associated Proper Titles (DEDUPLICATED by title family root!)
    const bestTitleByRoot = new Map();
    for (const [tIdx, title] of expansion.associatedTitles.entries()) {
      const root = titleFamilyRoot(title);
      const rankBoost = tIdx === 0 ? 1.35 : tIdx === 1 ? 1.15 : 0.95;
      let pts = 0;
      let label = '';
      if (cuesText.includes(title) || titleText.includes(title)) {
        pts = 4.2 * rankBoost;
        label = `关联专名:${title}`;
      } else if (bodyText.includes(title)) {
        pts = 2.8 * rankBoost;
        label = `正文关联专名:${title}`;
      }
      if (pts > 0) {
        const originF = originMap.get(title) ?? originMap.get(root);
        if (originF !== undefined && cardFloor >= 0 && cardFloor === originF) isOriginEvent = true;
        const prev = bestTitleByRoot.get(root);
        if (!prev || pts > prev.pts) bestTitleByRoot.set(root, { pts, label, root });
      }
    }
    for (const hit of bestTitleByRoot.values()) {
      score += hit.pts;
      hasSubstantiveSignal = true;
      facets.add(`title:${hit.root}`);
      reasons.push(hit.label);
    }

    // Signal 3: Field-Tier Weighted Query Term Hits with IDF Rarity + High-Freq Person & Generic Bigram Guard
    let rareTermHits = 0;
    let strongTermHits = 0;
    let titleOrCueTermHits = 0;
    let anchoredTerm = false;
    for (const term of expansion.rareQueryTerms) {
      const localCue = cuesText.includes(term) && (card.beats ?? [card]).some(b =>
        (b.searchCues ?? []).some(cue => foldName(cue).includes(term)) &&
        foldName([b.title,b.description,b.location].join(' ')).includes(term));
      const inCue = localCue || subjects.includes(term);
      const inTitle = titleText.includes(term);
      const inLoc = locText.includes(term);
      const inBody = bodyText.includes(term);
      if (!inCue && !inTitle && !inLoc && !inBody) continue;

      if (isHighFreqPerson(term)) {
        // High-frequency protagonist/partner name alone CANNOT explode 300 floors of history!
        score += 0.25;

        continue;
      }

      if (!isFocus && expansion.commonTerms?.has(term) && !inTitle && !inCue) continue;
      const isTitleOnlyTwoChar = Boolean(expansion.titleOnlyTwoCharTerms?.has(term));
      if (isTitleOnlyTwoChar && !inTitle && !inCue) continue;
      const df = (isTitleOnlyTwoChar && (inTitle || inCue))
        ? (titleCueTermDf.get(term) ?? 1)
        : (termDf.get(term) ?? 1);
      if (!isFocus && !historyIntent && !expansion.explicitTitleRoots.length && !expansion.ownerConceptPairs.length &&
          !dictEntitySet.has(term) && !personNameSet.has(term) && df>Math.max(1,corpusSize*0.2)) continue;
      const isDictEntity = dictEntitySet.has(term);
      const isConcept = conceptTermSet.has(term);
      const isRarePerson = personNameSet.has(term);
      const charLen = [...term].length;
      if (!isFocus && df > corpusSize * 0.2 && !inTitle && !isRarePerson) continue;
      if (expansion.words.has(term) && !isDictEntity && !inTitle && !inCue && charLen === 2 && df > Math.max(3, corpusSize * 0.04)) continue;
      const isGenericBodyBigram = !isDictEntity && !isConcept && !isRarePerson && charLen <= 2 && !inTitle && !inCue && (df > Math.max(8, corpusSize * 0.04));
      if (isGenericBodyBigram) {
        // Common 2-char conversational bigram in body text only adds tiny tie-break, NEVER rescues unrelated cold cards!
        score += 0.25;
        continue;
      }

      const idf = Math.log(1 + (corpusSize - df + 0.5) / (df + 0.5));
      const idfFactor = Math.min(2.8, Math.max(0.5, idf * 0.65));
      let tierMult = 1.0;
      if (inCue) tierMult = 1.8;
      else if (inTitle) tierMult = 1.85;
      else if (inLoc) tierMult = 1.5;

      const personFactor = isRarePerson ? 0.9 : 1.0;
      const common = !isFocus && expansion.commonTerms?.has(term);
      const delta = tierMult * idfFactor * personFactor * (common ? 1-Math.min(1,df/corpusSize) : 1);
      score += delta;
      if (common) continue;
      rareTermHits++;
      anchoredTerm ||= expansion.direct.includes(term) || !!card.provenance?.anchors?.some(a=>a.includes(term));
      if (inTitle || inCue || inLoc) titleOrCueTermHits++;
      if (isDictEntity || isRarePerson || isConcept || charLen >= 3 || df <= Math.max(6, corpusSize * 0.03)) {
        strongTermHits++;
      }
      if (isDictEntity && actorList.includes(term) && !isHighFreqPerson(term)) score += 1.5;
      if (isDictEntity || isRarePerson) {
        facets.add(`entity:${term}`);
        const originF = originMap.get(term);
        if (originF !== undefined && cardFloor >= 0 && cardFloor === originF) isOriginEvent = true;
      }
      const isGroundedTitleTerm = (inTitle || inCue) && (titleCueTermDf.get(term) ?? df) <= Math.max(4, Math.floor(corpusSize * 0.04));
      if (isGroundedTitleTerm && !facets.size && actorList.some(n => (expansion.player && n === expansion.player) || expansion.present?.has(n))) {
        facets.add(`cue:${term}`);
        if (!reasons.includes('关键词匹配')) reasons.push('关键词匹配');
      }
      const weakBigramOnly = weakSegmentedOnly && expansion.words.has(term) && !isDictEntity && !isConcept && !isRarePerson && !expansion.direct.includes(term) && charLen <= 2 && !isGroundedTitleTerm;
      if (!weakBigramOnly && (isDictEntity || isConcept || isGroundedTitleTerm || (isRarePerson && (historyIntent || !queryHasExplicitTopic)) || (strongTermHits >= 2) || (strongTermHits >= 1 && (inTitle || inCue || charLen >= 3)))) {
        hasSubstantiveSignal = true;
      }
    }

    // Signal 4: General Concept Synonym Cluster hits (only additive when accompanied by anchor or cue hit)
    if (expansion.conceptTerms.length) {
      let conceptCueHits = 0;
      let conceptBodyHits = 0;
      for (const ct of expansion.conceptTerms) {
        if (cuesText.includes(ct) || titleText.includes(ct)) conceptCueHits++;
        else if (bodyText.includes(ct)) conceptBodyHits++;
      }
      if (conceptCueHits > 0) {
        score += Math.min(2.6, conceptCueHits * 0.9);
        if (expansion.ownerAnchors.some(o => fullText.includes(o))) hasSubstantiveSignal = true;
      } else if (conceptBodyHits > 0 && expansion.ownerAnchors.some(o => fullText.includes(o))) {
        score += Math.min(1.6, conceptBodyHits * 0.45);
        hasSubstantiveSignal = true;
      }
    }

    // Signal 5: Semantic Vector + Cross-Encoder Rerank Fusion
    const vec = vectorScores.get(card.id);
    const rr = rerankScores.get(card.id);
    if (Number.isFinite(vec) && vec >= 0.32) {
      score += vec * 5.0;
      if (vec >= 0.38) hasSubstantiveSignal = true;
    }
    if (Number.isFinite(rr) && rr >= 0.25) {
      score += rr * 6.5;
      if (rr >= 0.35) hasSubstantiveSignal = true;
    }

    if (!isFocus && score > 0 && card.category === 'events' && isOriginEvent) {
      score *= 1.45;
      reasons.push('origin');
    }

    // Signal 6b: Player `★` Starred Floor Weight Boost (1.55x — works both for
    // batch-time `card.starred` AND post-hoc starring of already-summarized floors!)
    const cardIsStarred = !isFocus && isCardStarred(card, starredFloorSet);
    if (cardIsStarred) {
      if (historyIntent && rareTermHits > 0) {
        hasSubstantiveSignal = true;
        score = Math.max(score, 2.8);
      }
      if (score > 0) {
        score *= 1.55;
        reasons.push('重点标记事件');
      }
    }

    // Signal 7: Focus Archive priority boost & pinned guarantee
    if (isFocus) {
      if (card.pinned) {
        score = Math.max(score * 2.2, 100);
        hasSubstantiveSignal = true;
      } else if (score > 0) {
        score *= 2.2;
      }
    }

    // Prefer rich micro summaries slightly over macro overviews in cold lookup
    if (!isFocus && card.summaryTier === 'micro') score *= 1.15;

    // Strict Zero-Noise Cold Gate: block OOC / chitchat / protagonist-only false positives!
    const hasHighValueSignal = expansion.ownerConceptPairs.length > 0 || expansion.associatedTitles.length > 0 || historyIntent;
    const minThreshold = isFocus ? 1.5 : (hasHighValueSignal ? 2.6 : 3.8);
    if (card.user_authored === true && card.category === 'events' && Array.isArray(card.sourceRefs) && card.sourceRefs.some(r=>String(r?.sourceId).startsWith('user-note_'))) {
      const requested = foldName(expansion.cleanQuery);
      if (requested.length >= 2 && (requested === titleText || requested === bodyText)) {
        score = Math.max(score, minThreshold);
        hasSubstantiveSignal = true;
        strongTermHits++;
        if (requested === titleText) titleOrCueTermHits++;
        reasons.push('user_authored_exact');
        facets.add('user_authored_exact');
      }
    }
    const bridge = expansion.bridges?.get(card.id);
    const coactor = actorList.some(n=>n!==expansion.player && expansion.present?.has(n));
    const warmSubject = Boolean(card.isWarmCandidate && (Number(card.salience)>=3 || Number(card.importance)>=7) &&
      (coactor || actorList.includes(expansion.player)));
    // An explicit question or recent warm revelation about an off-stage subject outranks passing mentions.
    const subjectIndex = subjects.findIndex(n => n !== expansion.player && !casualPeople.has(n) && (
      foldName(expansion.cleanQuery) === n ||
      named.has(n) && (historyIntent || !hasStrongQueryIntent || warmSubject) ||
      warmSubject && expansion.present?.has(n) && !warmOnStageActors.has(n)
    ));
    if (subjectIndex >= 0) {
      score = Math.max(score, minThreshold);
      hasSubstantiveSignal = true;
      strongTermHits++;
      facets.add('entity:' + subjects[subjectIndex]);
      reasons.push('涉及人物:' + card.subjects[subjectIndex]);
    }
    const hasColdTargetIntent = !rawWeakSegmentedOnly && (rawQueryHasExplicitTopic || expansion.words.size > 0 || expansion.explicitTitleRoots.length > 0);
    const targeted = hasColdTargetIntent && (!expansion.commonTerms?.size || coldDirectTarget);
    const queryHit=hasSubstantiveSignal;
    const belief = expansion.epistemic?.get(card.id);
    if (belief) {
      score = Math.max(score,minThreshold);
      reasons.push('epistemic_target');
      facets.add('epistemic_target');
      hasSubstantiveSignal = true;
      strongTermHits++;
    }
    if (bridge && !targeted) {
      const support = Number(bridge.quoted) + Number(bridge.blackout) + Number(bridge.explicit);
      const focus = (bridge.count || Number(bridge.priorOnly)) / Math.max(1, actorList.length);
      const priority = Math.max(Number(card.salience || 0) / 5, Number(card.importance || 0) / 10) + Number(cardIsStarred);
      score = Math.max(score, minThreshold + support + priority + focus);
      reasons.push('cast_link');
      facets.add('cast_link');
      hasSubstantiveSignal = true;
      strongTermHits++;
    }
    if (hasSubstantiveSignal && card.category === 'events') {
      const origin = card.provenance;
      const declared = Number(card.salience || 0) / 5;
      const importance = Number(card.importance || 0) / 10;
      const support = Number(!!origin?.linked) + Number(!!origin?.asymmetric);
      score += declared + importance + support / 2;
      if (origin?.linked) reasons.push('thread_ref');
    }
    if (!isFocus && !hasSubstantiveSignal) continue;
    if (!isFocus && card.category === 'events' && cardMaxFloor(card) >= warmCutoff) score *= 1.3;
    const corroborated = coactor || bridge || (titleOrCueTermHits && expansion.direct.some(t=>fullText.includes(t)));
    if (!isFocus && card.category==='events' && expansion.words.size && !coactor && !facets.size &&
        !Number.isFinite(vec) && !Number.isFinite(rr)) {
      const direct=expansion.direct.some(word=>(card.beats??[card]).some(b=>
        (b.searchCues??[]).some(cue=>foldName(cue)===word)));
      const linkedCue=card.provenance?.linked && card.provenance?.asymmetric && anchoredTerm && corroborated;
      if (!direct && !linkedCue && !expansion.explicitTitleRoots.some(word=>titleText.includes(word))) continue;
    }
    const incidental = expansion.words.size && !facets.size && !anchoredTerm && !(corroborated && (card.salience || card.provenance?.explicit));
    if (!isFocus && incidental && (rareTermHits < 2 || !titleOrCueTermHits || !coactor) && !Number.isFinite(vec) && !Number.isFinite(rr)) continue;
    if (!expansion.commonTerms?.size && hasSubstantiveSignal && score >= minThreshold) score += grams.filter(t => bodyText.includes(t)).length * 0.125;
    if (!isFocus && !hasHighValueSignal && strongTermHits === 0 && !Number.isFinite(vec) && !Number.isFinite(rr)) continue;
    if (!card.pinned && score < minThreshold) continue;

    scored.push({
      card,
      score,
      grounded: !!titleOrCueTermHits,
      queryHit,
      localScore: score,
      vectorScore: vec ?? null,
      rerankScore: rr ?? null,
      reasons,
      facets: [...facets],
      isFocus,
    });
  }

  scored.sort((a, b) => Number(Boolean(b.card.pinned)) - Number(Boolean(a.card.pinned)) || b.score - a.score || cardMaxFloor(b.card) - cardMaxFloor(a.card));

  const focusHits = scored.filter(s => s.isFocus);

  // Multi-Facet Balanced Selection + Per-Person Diversity Cap
  // Ensures multi-topic queries (e.g. Owner+Concept A & Explicit Title B, or Person A & Person B)
  // get balanced coverage across all facets instead of one facet hogging all 8 slots.
  const topLocal = scored.find(hit => !hit.isFocus)?.score ?? 0;
  const floorScore = expansion.words.size ? Math.min(5.5, topLocal * 0.4) : 0;
  const coldPoolScored = scored.filter(hit => !hit.isFocus && (hit.score >= floorScore || hit.facets.includes('epistemic_target') ||
    (hit.facets.length && hit.card.provenance?.linked && hit.card.provenance?.asymmetric && (hit.grounded || hit.card.starred))));
  const protectedHit = hit => hit.card.salience >= 4 || hit.card.provenance?.linked || hit.facets.includes('epistemic_target');
  const filler = hit => !protectedHit(hit) && hit.card.salience<=2;
  coldPoolScored.sort((a,b)=>Number(filler(a))-Number(filler(b)));
  const maxColdItems = settings.coldRecallLimit;
  const coldHits = [];
  const pickedIds = new Set();
  const personCounts = new Map();

  const facetBuckets=new Map();
  const facetRounds=3;
  const multiFacetEvidence=coldPoolScored.some(hit=>hit.facets.length>1);
  const canPick = item => {
    if (coldHits.length>=maxColdItems || pickedIds.has(item.card.id)) return false;
    const [facet]=item.facets;
    if (queryHasExplicitTopic && multiFacetEvidence && item.facets.length===1 &&
      facet.startsWith('entity:') && personNameSet.has(facet.slice(7)) &&
      coldHits.filter(hit=>hit.facets.includes(facet)).length>=facetRounds) return false;
    const primaryActor = foldName((item.card.participants ?? [])[0] ?? '');
    if (!historyIntent && !item.facets.includes('cast_link') && !(item.grounded && item.facets.length) && primaryActor && isHighFreqPerson(primaryActor)) {
      const used = personCounts.get(primaryActor) ?? 0;
      if (used >= 3 && item.score < 6.5) return false;
    }
    return true;
  };
  const commitPick = item => {
    pickedIds.add(item.card.id);
    const primaryActor = foldName((item.card.participants ?? [])[0] ?? '');
    if (primaryActor) personCounts.set(primaryActor, (personCounts.get(primaryActor) ?? 0) + 1);
    coldHits.push(item);
  };

  // Discover distinct facets present in candidates
  const priority = coldPoolScored.find(x => x.facets.includes('cast_link'));
  if (priority && canPick(priority)) commitPick(priority);
  const belief = coldPoolScored.find(x => x.facets.includes('epistemic_target'));
  if (belief && canPick(belief)) commitPick(belief);
  if (coldPoolScored.some(filler)) for (const row of coldPoolScored) {
    if (coldHits.length>=maxColdItems) break;
    if (protectedHit(row) && canPick(row)) commitPick(row);
  }
  for (const item of coldPoolScored) {
    for (const f of item.facets ?? []) {
      if (!facetBuckets.has(f)) facetBuckets.set(f, []);
      facetBuckets.get(f).push(item);
    }
  }
  if (facetBuckets.size >= 2) {
    const keys = [...facetBuckets.keys()];
    for (let round = 0; round < facetRounds && coldHits.length < maxColdItems; round++) {
      for (const k of keys) {
        if (coldHits.length >= maxColdItems) break;
        const cand = facetBuckets.get(k).find(canPick);
        if (cand) commitPick(cand);
      }
    }
  }
  for (const item of coldPoolScored) {
    if (coldHits.length >= maxColdItems) break;
    if (canPick(item)) commitPick(item);
  }
  coldHits.sort((a, b) => b.score - a.score || cardMaxFloor(b.card) - cardMaxFloor(a.card));

  return { focusHits, coldHits, trace: { vector: vectorTrace, rerank: rerankTrace } };
}

export async function scoreAndPackFocus({
  view,
  recent,
  older,
  activeCards,
  focusCards,
  hotIds,
  warmIds,
  warmCutoff,
  expansion,
  commonTerms,
  carriedTermSet,
  presentPeople,
  pendingCast,
  remote,
  triggeredPairs,
  loops,
  canonical,
  cleanPlayer,
  live,
  targets,
  chosenGuards,
  isContradictedLater,
  starredFloorSet,
  graph,
  lexicon,
  index,
  vectorAdapter,
  reranker,
  settings,
  budgets,
  historyIntent,
  casualPeople,
  roleWeightOf,
  signal,
  focusBudget,
  dialoguesOf,
  visibleGap,
  sectionUnits,
}) {
  if (!view.cold || view.cutoff !== warmCutoff) {
    view.cold = consolidateEvolvingEvents(older, { includeFocus: false, lazySummary:true, lexicon });
    view.cutoff = warmCutoff;
  }
  // Hot membership varies with the turn's budget and guards, even on a cache hit.
  const warm = consolidateEvolvingEvents(recent.filter(c => !hotIds.has(c.id)), { includeFocus: false, lazySummary: true, lexicon });
  for (const card of warm) card.isWarmCandidate = true;
  const coldPool = [
    ...view.cold,
    ...warm,
    // Also allow searching archived/completed threads if queried directly
    ...activeCards.filter(c => c.category === 'commitmentChanges' && isTerminalThreadState(c.state) && cardMaxFloor(c) < warmCutoff),
    // Also allow searching legacy standalone awareness records ONLY when explicitly topic-matched and not already covered by Hot/Warm events.
    // Memo 2.0 event-derived awareness rows (`memo2Version === 2`) never recall detached from their parent event's knownBy/infoGap!
    ...activeCards.filter(c =>
      c.category === 'awarenessChanges' &&
      c.memo2Version !== 2 &&
      c.standaloneRecall !== false &&
      (!c.eventRef || (!hotIds.has(c.eventRef) && !warmIds.has(c.eventRef))) &&
      !['explicitly_unaware', 'mistaken'].includes(String(c.status ?? c.knowledgeStatus ?? '').toLowerCase())
    ),
  ];

  const coldEvents = coldPool.filter(c => c.category === 'events');
  for (const c of coldEvents) {
    const refs = c.beats.map(b=>b.provenance).filter(Boolean);
    c.provenance = {
      explicit: refs.some(p=>p.explicit), linked: refs.some(p=>p.linked), asymmetric: refs.some(p=>p.asymmetric),
      anchors: [...new Set(refs.flatMap(p=>p.anchors ?? []))],
      threads: [...new Set(refs.flatMap(p=>p.threads ?? []))]
    };
  }
  expansion.features = view.features ??= new WeakMap();
  expansion.present = presentPeople;
  const bridgeQuery = (commonTerms.size || carriedTermSet.size)
    ? {...expansion,dictEntityTerms:expansion.dictEntityTerms.filter(t=>!commonTerms.has(t) && !carriedTermSet.has(t))}
    : expansion;
  const context = sceneBridges(bridgeQuery, coldEvents, presentPeople, loops, canonical, cleanPlayer, live.recentActors);
  expansion.epistemic = epistemicBridges(coldEvents,targets,chosenGuards,presentPeople,isContradictedLater,cardMaxFloor);
  expansion.bridges = context.bridges;
  expansion.reunion = reunionAnchors(coldEvents,recent.filter(c=>hotIds.has(c.id)),{present:presentPeople,pending:pendingCast,remote,
    pairs:triggeredPairs,player:expansion.player,canonical,starred:c=>isCardStarred(c,starredFloorSet),warmCutoff});
  const { focusHits, coldHits, trace: onlineTrace } = await scoreColdAndFocusCandidates({
    coldCards: coldPool,
    warmCutoff,
    focusCards,
    expansion,
    graph,
    lexicon,
    index,
    vectorAdapter,
    reranker,
    settings:{...settings,coldRecallLimit:budgets.coldRecallLimit},
    historyIntent,
    casualPeople,
    starredFloorSet,
    roleWeightOf,
    signal,
  });

  const chosenFocus = [];
  let focusUsed = 0;
  for (const hit of focusHits) {
    if (focusUsed>=focusBudget) break;
    const c = hit.card;
    const rawFocusBody = String(c.description ?? '').trim();
    const evo = c.evolutionSteps ?? [];
    const dialogues = dialoguesOf(c);
    const item = {
      id: c.id,
      card: c,
      title: c.title,
      status: c.eventStatus || '',
      time: cardTimeText(c),
      location: String(c.location ?? '').trim(),
      participants: c.participants ?? [],
      subjects: c.subjects,
      evolutionSteps: evo,
      body: clipNarrative(rawFocusBody, 900, { beats: c.beats }),
      keyDialogues: dialogues,
      knownBy: extractKnownBy(c),
      infoGap: extractInfoGap(c),
      aftermath: String(c.aftermath ?? ''),
    };
    item.infoGap=visibleGap(c);
    const fit=()=>sectionUnits({focusArchives:[...chosenFocus,item]});
    let cost=fit();
    if (cost>focusBudget) {
      item.body=clipNarrative(rawFocusBody,Math.max(0,item.body.length-(cost-focusBudget)),{beats:c.beats,provenance:c.provenance});
      item.aftermath=clipNarrative(item.aftermath,320);
      item.evolutionSteps=compactEvolutionSteps(item.evolutionSteps);
      cost=fit();
      if (cost>focusBudget && dialogues.length) {
        let lower=0, upper=dialogues.length;
        while (lower<upper) {
          const count=Math.ceil((lower+upper)/2);
          item.keyDialogues=dialogues.slice(0,count);
          if (fit()>focusBudget) upper=count-1;
          else lower=count;
        }
        item.keyDialogues=dialogues.slice(0,lower);
        cost=fit();
      }
    }
    if (cost>focusBudget) continue;
    chosenFocus.push(item);
    focusUsed=cost;
  }
  return {
    coldPool,
    coldEvents,
    coldHits,
    onlineTrace,
    context,
    chosenFocus,
    focusUsed,
  };
}

export function packColdAndDirectory({
  coldHits,
  coldEvents,
  chosenThreads,
  chosenFocus,
  toCold,
  hotIds,
  warmIds,
  recent,
  warmMembers,
  hotCandidates,
  deltas,
  directoryRows,
  warmCutoff,
  expansion,
  commonTerms,
  canonical,
  targets,
  protect,
  eventItem,
  cue,
  visibleGap,
  budgets,
  coldBudget,
  directoryBudget,
  envelope,
  focusUsed,
  pruneWarmMembers,
  activeUsed,
  settings,
  sectionUnits,
}) {
  const chosenCold = [],coldQuotes=new Set();
  let coldUsed = 0;
  let coldAllowance=coldBudget;
  const tryCold = item => {
    if (item.keyDialogues?.length) item={...item,keyDialogues:distinctDialogues(item.keyDialogues,new Set(coldQuotes))};
    if (item.card?.category==='events' && cardMaxFloor(item.card)<warmCutoff &&
        /(?:\u8fdb\u884c\u4e2d|ongoing|in[_ -]?progress)/iu.test(item.status??'')) item={...item,status:''};
    const amount = sectionUnits({coldItems:[item]});
    if (coldUsed+amount>coldAllowance) {
      if (coldUsed+amount>coldAllowance+chosenCold.length*10) return false;
      const full=sectionUnits({coldItems:[...chosenCold,item]});
      if (full>coldAllowance) return false;
      coldUsed=full-amount;
    }
    for (const q of item.keyDialogues??[]) coldQuotes.add(dialogueKey(q));
    chosenCold.push(item);
    for (const id of item.card.memberIds ?? [item.id]) covered.add(id);
    coldUsed+=amount;
    return true;
  };
  const important = hit => !!protect(hit.card) || hit.facets.includes('epistemic_target') || hit.facets.includes('cast_link');
  const hits=coldHits.filter(hit=>hit.card.category!=='summaryView');
  const priorityCold=hit=>hit.queryHit && !commonTerms.size || hit.facets.includes('epistemic_target') || hit.facets.includes('cast_link');
  const anchors=[...expansion.reunion.values()].map(reunion=>({
    card:reunion.card,reunion,score:0,reasons:['reunion_anchor'],facets:['reunion_anchor'],
  }));
  const origins=threadOrigins(chosenThreads,coldEvents,expansion,canonical,targets.compatible);
  const hasTopicColdHits = hits.some(h => h.queryHit && !commonTerms.size);
  const originBudget=Math.floor(coldBudget*(hasTopicColdHits ? 0.35 : 0.5));
  let originUsed=0;
  const firstClaim=[...anchors,...origins.filter(h=>!expansion.reunion.has(h.card.id))];
  const planned=firstClaim.length?[...hits.filter(priorityCold),...firstClaim,...hits.filter(h=>!priorityCold(h))]:hits;
  const multiTopic = !expansion.weakCastOnly && expansion.words.size>0 && hits.length>=4;
  const overflow = toCold.map(card=>({card,score:0,reasons:['RECENT_OVERFLOW'],facets:[],overflow:true}));
  const queue = firstClaim.length ? [...planned,...overflow] :
    [...planned.filter(important),...overflow.filter(important),...overflow.filter(h=>!important(h)),...planned.filter(h=>!important(h))];
  const slotBudget=Math.floor(coldBudget/Math.max(1,budgets.coldRecallLimit));
  const covered=new Set();
  const fitSteps = (item, units) => {
    const steps = item.evolutionSteps;
    if (!steps.length || estimateUnits(steps.join('\n'))+steps.length*2<=units) return;
    const compact = compactEvolutionSteps(steps);
    const ranked = compact.slice().reverse();
    const kept = [];
    for (const row of ranked) {
      const cost = estimateUnits(row)+2;
      if (cost>units) continue;
      kept.push(row);
      units-=cost;
    }
    item.evolutionSteps=kept.length ? kept.reverse()
      : [clipNarrative(steps.at(-1),units-2,{provenance:item.card.provenance})].filter(Boolean);
  };
  for (const [index,hit] of queue.entries()) {
    const c = hit.card, keep = important(hit);
    if ((c.memberIds ?? [c.id]).some(id=>covered.has(id))) continue;
    if (chosenCold.length>=budgets.coldRecallLimit) break;
    const isAnchor = Boolean(hit.origin || hit.facets.includes('reunion_anchor'));
    const castOnly=hit.facets.includes('cast_link') && !hit.queryHit && !hit.facets.includes('epistemic_target');
    const missing=castOnly ? firstClaim.filter(a=>a.card.id!==c.id&&!covered.has(a.card.id)).length : 0;
    const reserve=Math.min(missing,Math.max(0,budgets.coldRecallLimit-chosenCold.length-1));
    coldAllowance=coldBudget-Math.min(slotBudget*reserve,Math.max(0,originBudget-originUsed));
    if (isAnchor) coldAllowance=Math.min(coldAllowance,coldUsed+Math.max(0,originBudget-originUsed));
    const remaining = coldAllowance-coldUsed;
    if (remaining<8) continue;
    const share = Math.floor(remaining/Math.max(1,planned.length-index));
    const base = {score:hit.score,reasons:hit.reasons,facets:hit.facets};
    if (hit.origin) {
      const before=coldUsed,beat=hit.origin.beat;
      const slot=Math.min(remaining,slotBudget);
      const item={...eventItem(beat,slot,true),...base,id:c.id,card:c,evolutionSteps:[],originBeat:beat.id,thread:hit.origin.thread};
      const quote=item.keyDialogues.slice(0,1);
      if (!tryCold(item) && !tryCold({...item,body:cue(beat,48),keyDialogues:quote})) {
        tryCold({...item,body:cue(beat,32),keyDialogues:[]});
      }
      originUsed+=coldUsed-before;
      continue;
    }
    if (hit.facets.includes('reunion_anchor')) {
      const before=coldUsed;
      const {beat,quotes}=hit.reunion;
      const proof=quotes.find(q=>hit.reunion.actors.includes(foldName(canonical(q.speaker))))??quotes[0];
      const warmBeat=beat.last>=warmCutoff;
      const slot=Math.min(remaining,warmBeat?Math.max(share,slotBudget,560):Math.max(share,slotBudget));
      const item={...eventItem(beat,slot,true),...base,id:c.id,card:c,...(warmBeat?{}:{evolutionSteps:[]})};
      if (warmBeat && item.evolutionSteps.length) fitSteps(item,Math.max(96,Math.floor(slot/3)));
      if (proof) {
        item.keyDialogues=[proof];
        if (item.body.includes(proof.text)) item.body=item.body.replace(proof.text,'').trim();
      }
      if (!tryCold(item)) {
        if (proof && tryCold({...item,body:''})) { /* packed quote proof */ }
        else if (!proof) tryCold({...item,body:cue(beat,32)});
      }
      originUsed+=coldUsed-before;
      continue;
    }
    if (hit.overflow && !keep) {
      const body = cue(c,32);
      if (body) tryCold({...base,id:c.id,card:c,title:clipNarrative(recordTitle(c),28),body,
        participants:c.participants,subjects:c.subjects,knownBy:extractKnownBy(c),infoGap:visibleGap(c)});
      continue;
    }
    const room = Math.min(remaining,multiTopic?share:Math.max(950,share));
    const steps = keep ? Math.min(Math.floor(room/3),estimateUnits((c.evolutionSteps??[]).join('\n'))+12) : 0;
    const cap = Math.min(multiTopic && !keep?380:620,Math.max(keep?260:72,room-steps-(keep?80:120)));
    const item = {...eventItem(c,cap,keep),...base};
    const reunion=expansion.reunion.get(c.id);
    const proof=reunion?.quotes[0];
    if (proof && !item.body.includes(proof.text) && !item.keyDialogues.some(q=>String(q?.text??q).includes(proof.text))) {
      item.keyDialogues.unshift(proof);
    }
    if (keep) fitSteps(item,steps);
    else if (multiTopic) item.evolutionSteps=[];
    if (tryCold(item)) continue;
    if (keep && (item.keyDialogues.length || item.evolutionSteps.length)) {
      if (tryCold({...item,body:''})) continue;
      if (item.keyDialogues.length && tryCold({...item,body:'',evolutionSteps:[]})) continue;
    }
    if (item.evolutionSteps.length) tryCold({...item,evolutionSteps:[]});
  }
  const rankCold=item=>item.facets?.some(f=>f==='thread_origin'||f==='reunion_anchor')?1:
    item.facets?.some(f=>f==='cast_link'||f==='epistemic_target')||item.score>0&&!commonTerms.size?2:0;
  chosenCold.sort((a,b)=>rankCold(b)-rankCold(a)||b.score-a.score);
  if (chosenCold.length) coldUsed=sectionUnits({coldItems:chosenCold});
  const coldIds = new Set(chosenCold.flatMap(x => x.card.memberIds ?? [x.id]));
  const recentUsed = pruneWarmMembers(coldIds);
  const alreadyExpandedIds = new Set([
    ...chosenFocus.flatMap(x => x.card.memberIds ?? [x.id]),
    ...coldIds, ...hotIds, ...warmIds,
  ]);
  const demotedCardIds = new Set(toCold.filter(c => !coldIds.has(c.id)).map(c => c.id));
  const preDirectoryUsed = focusUsed + recentUsed + activeUsed + coldUsed;
  const directorySlack = Math.max(0, envelope - preDirectoryUsed - directoryBudget);
  const directoryLoan = (directoryBudget > 0 && settings.directoryBudgetUnits == null && directorySlack > 64)
    ? Math.min(directoryBudget, Math.floor(directorySlack * 0.65))
    : 0;
  const coldDirectory = selectColdDirectoryForRecall(directoryRows, {
    warmCutoff, excludedCardIds: alreadyExpandedIds, demotedCardIds, budgetUnits: directoryBudget + directoryLoan, maxLines: 45,
  });
  const injected = new Set(coldDirectory.renderedIds ?? []);
  const spanInfo = c => ({
    id: c.id, spans: c.localSpans,
    ...(c.coarse ? { coarse: true } : {}),
    ...(c.mismatch ? { mismatch: true } : {}),
  });
  const coverage = {
    hot: recent.filter(c => hotIds.has(c.id)).map(spanInfo),
    warm: warmMembers.map(spanInfo),
    cold: deltas.filter(c => coldIds.has(c.id)).map(spanInfo),
    demoted: hotCandidates.filter(c => !hotIds.has(c.id)).map(spanInfo),
    toCold: toCold.map(spanInfo),
    directory: directoryRows.map(row => ({ id: row.id, spans: row.spans ?? [], orphan: Boolean(row.orphan) })),
    directoryInjected: deltas.filter(c => injected.has(c.id)).map(spanInfo),
    deficit: toCold.filter(c => !coldIds.has(c.id) && !injected.has(c.id)).map(spanInfo),
  };
  return {
    chosenCold,
    recentUsed,
    coldUsed,
    originBudget,
    originUsed,
    directoryLoan,
    coldDirectory,
    coverage,
  };
}
