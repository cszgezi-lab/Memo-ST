/**
 * Memo 2.0 Three-Tier Hot/Warm/Cold YAML Recall Orchestrator.
 *
 * Sub-modules:
 *  - memo2-recall-graph.js  : Entity-concept graph, query expansion & scene signal isolation
 *  - memo2-recall-active.js : Epistemic guards, truth resolution & 5-lane active state packing
 *  - memo2-recall-recent.js : Hot/Warm window protection & progressive degradation
 *  - memo2-recall-cold.js   : Cold/Focus multi-signal scoring, anchors & era directory
 */

import { annotateProvenance, verifiedLiveThread, liveProjection, readLiveState } from './memo2-context.js';
import { estimateUnits, clone } from './utils.js';
import { buildDictionary, isScenePerson } from './product-dictionary.js';
import { sourceFloors } from './product-narrative.js';
import { foldName } from './persona-identity.js';
import { renderRecallYaml, stripProvenanceFloors } from './memo2-yaml.js';
import { foldThreads, consolidateEvolvingEvents, isTerminalThreadState } from './memo2-schema.js';
import { resolveStarredFloors, isCardStarred } from './product-starred-floors.js';
import { buildEventDirectory, projectEventDeltas } from './memo2-directory.js';
import { snipeRawFloorDetails } from './memo2-raw-sniper.js';
import { buildEntityConceptGraph, expandConceptualQuery, prepareSceneAndQueryExpansion } from './memo2-recall-graph.js';
import { buildActiveThreads, packActiveStateLanes, applyFocusLoanAndPastFacts } from './memo2-recall-active.js';
import { packRecentHotAndWarm } from './memo2-recall-recent.js';
import { scoreColdAndFocusCandidates, scoreAndPackFocus, packColdAndDirectory } from './memo2-recall-cold.js';

export { buildEntityConceptGraph, expandConceptualQuery, buildActiveThreads, scoreColdAndFocusCandidates };

const projections = new WeakMap();

function archiveProjection(cache, scope, revision, cards, dictionary, player, overrides) {
  if (!cache || typeof cache !== 'object' || !scope || !['number','string'].includes(typeof revision)) return {};
  const generation = cache.generation;
  const cast = JSON.stringify(overrides);
  const prior = projections.get(cache);
  if (prior && prior.scope === scope && prior.revision === revision && prior.generation === generation
    && prior.dictionary === dictionary && prior.player === player && prior.cast === cast
    && prior.cards.length === cards.length && cards.every((card,i) => card === prior.cards[i])) return prior;
  const projection = { scope, revision, generation, cards, dictionary, player, cast };
  projections.set(cache,projection);
  return projection;
}

/**
 * Full Memo 2.0 Three-Tier YAML Recall Entrypoint.
 * Returns the exact result contract expected by `application/recall.js` & UI.
 */
export function memo2Budgets(settings={},includeDirectory=true) {
  const units=v=>v==null||v===''||!Number.isFinite(+v)?null:Math.max(0,Math.min(60000,Math.floor(+v)));
  const total=units(settings.retrievalBudgetUnits)??20000;
  const keys=['recentBudgetUnits','activeStateBudgetUnits','coldRecallBudgetUnits','focusBudgetUnits','directoryBudgetUnits'];
  const weights=[32,26,24,10,8];
  const tiers=keys.map(k=>total?units(settings[k]):0);
  const explicit=tiers.every(v=>v!==null);
  if (!includeDirectory || settings.directoryInjectionEnabled===false) {
    tiers[4]=0;
    weights[0]+=weights[4];
  }
  const sum=()=>tiers.reduce((n,v)=>n+(v??0),0);
  const assigned=sum();
  const pool=Math.max(0,total-assigned);
  const auto=tiers.flatMap((v,i)=>v===null?[i]:[]);
  if (auto.length && assigned>total) {
    const first=tiers.findIndex(v=>v>0);
    for (const [i,v] of tiers.entries()) tiers[i]=Math.floor(total*(v??0)/assigned);
    tiers[first]+=total-sum();
  } else if (auto.length) {
    const weight=auto.reduce((n,i)=>n+weights[i],0);
    for (const i of auto) tiers[i]=Math.floor(pool*weights[i]/weight);
    tiers[auto[0]]+=total-sum();
  }
  const [recentBudget,activeStateBudget,coldBudget,focusBudget,directoryBudget]=tiers;
  const totalBudgetUnits=explicit ? sum() : total;
  const envelope=Math.min(totalBudgetUnits,settings.retrievalBudgetUnits==null&&explicit?60000:total);
  const limit=units(settings.coldRecallLimit)??Math.max(4,Math.min(16,Math.round(coldBudget/450)));
  return {recentBudget,activeStateBudget,coldBudget,focusBudget,directoryBudget,totalBudgetUnits,envelope,
    coldRecallLimit:coldBudget?limit:0};
}

export async function recallMemoryMemo2(cards, query, settings, {
  vectorAdapter = null,
  reranker = null,
  signal,
  index = null,
  indexCache = null,
  revision,
  dictionary = null,
  focusQuery = query,
  sceneContext = '',
  dossierPeople = [],
  triggeredCast = [],
  triggeredPairs = [],
  triggeredTopics = [],
  playerName = '',
  castingOverrides = {},
  customModules = [],
  starredFloors = [],
  directoryOverrides = {},
  excludeCardIds = null,
  includeDirectory = true,
  sceneTime = '',
  liveChat = null,
  deliveredState = null,
  scopeKey = 'default',
} = {}) {
  const startedAt = globalThis.performance?.now?.() ?? Date.now();
  const excludedSet = excludeCardIds instanceof Set
    ? excludeCardIds
    : (Array.isArray(excludeCardIds) && excludeCardIds.length ? new Set(excludeCardIds) : null);
  const activeCards = (cards ?? []).filter(c =>
    c &&
    !['retracted', 'superseded'].includes(c.lifecycleState) &&
    (!excludedSet || !excludedSet.has(c.id))
  );
  const { floorSet: starredFloorSet } = resolveStarredFloors(starredFloors);
  const lexicon = dictionary ?? buildDictionary(activeCards, { aliases: settings.aliases, automatic: settings.dictionaryEnabled !== false });

  const view = archiveProjection(vectorAdapter || reranker ? null : indexCache, scopeKey, revision, activeCards, lexicon, playerName, castingOverrides);
  const {
    canonical,
    cleanedScene,
    cleanedFocusQuery,
    sceneSignals,
    historyIntent,
    pendingCast,
    activePeople,
    presentPeople,
    casualPeople,
    cleanPlayer,
    graph,
    expansion,
    latestSummarizedFloor,
    warmSpan,
    hotCutoff,
    warmCutoff,
    carriedTopics,
    carriedTermSet,
    commonTerms,
  } = prepareSceneAndQueryExpansion({
    activeCards,
    lexicon,
    sceneContext,
    dossierPeople,
    focusQuery,
    playerName,
    triggeredTopics,
    settings,
    view,
  });

  const budgets=memo2Budgets(settings,includeDirectory);
  const {focusBudget,recentBudget,activeStateBudget,coldBudget,directoryBudget,envelope}=budgets;
  const remote = new Set();
  if (triggeredCast.length) {
    const known = new Set((lexicon.entries ?? []).filter(isScenePerson).map(e=>e.name));
    for (const actor of triggeredCast) {
      const key = foldName(actor);
      if (known.has(actor) && !presentPeople.has(key) && canonical(actor)===actor) remote.add(key);
      if (remote.size===4) break;
    }
  }
  const eligible = remote.size ? new Set([...activePeople,...remote]) : activePeople;
  const paired = actors => {
    const keys = actors.map(foldName);
    return keys.some(k=>remote.has(k)) && (keys.some(k=>presentPeople.has(k))
      || triggeredPairs.some(pair=>pair.length===2 && pair.every(n=>remote.has(foldName(n)) && keys.includes(foldName(n)))));
  };
  const render = args => {
    if (!args.epistemicGuards?.length) return renderRecallYaml(args);
    const separate = g=>remote.has(g.whoKey);
    const outside = args.epistemicGuards.filter(separate);
    let core = renderRecallYaml(outside.length ? {...args,epistemicGuards:args.epistemicGuards.filter(g=>!separate(g))} : args);
    if (outside.length) {
      const guards = outside.map(g=>({actor:canonical(g.whoKey),epistemicGuard:stripProvenanceFloors(g.text)}));
      core+='\n\ntriggeredCast: '+JSON.stringify(guards);
    }
    const clues = new Map();
    for (const {whoKey,clue} of args.epistemicGuards) {
      if (!clue) continue;
      if (clue.kind==='fact' && args.characterFacts.some(p=>p.facts.some(f=>f.source_ref===clue.id))) continue;
      const evidence=stripProvenanceFloors(clue.proof);
      if (!evidence || core.includes(evidence)) continue;
      clues.set(JSON.stringify([whoKey,evidence]),{actor:canonical(whoKey),evidence});
    }
    return clues.size ? core+'\n\npartialClues: '+JSON.stringify([...clues.values()]) : core;
  };
  const sectionUnits = args => {
    const yaml = render({ ...args, proseCleanEnabled: settings.proseCleanEnabled !== false });
    const pos = yaml.indexOf('\n\n');
    return pos < 0 ? 0 : estimateUnits(yaml.slice(pos));
  };
  const live = liveProjection(liveChat, latestSummarizedFloor, cleanPlayer);
  const folded = view.folded ??= foldThreads(activeCards.filter(c => c.category === 'commitmentChanges'));
  const openThreads = folded.filter(t => !isTerminalThreadState(t.state) && !verifiedLiveThread(t,live).closed);
  const consolidatedEvents = view.events ??= consolidateEvolvingEvents(activeCards, { includeFocus: true, lazySummary:true });
  const focusCards = consolidatedEvents.filter(c => c.isFocusEvent || c.isFocusArchive || c.priorityTier === 'focus');
  const nativeMacros = activeCards.filter(c => c.category === 'summaryView' && c.summaryTier === 'macro');
  const reusable = view.open?.length === openThreads.length && openThreads.every((t,i)=>t===view.open[i]);
  const deltas = reusable ? view.deltas : projectEventDeltas(consolidatedEvents, nativeMacros);
  if (!reusable) {
    annotateProvenance(deltas,openThreads);
    view.open = openThreads;
    view.deltas = deltas;
    view.cold = null;
  }
  const directoryRows = buildEventDirectory(activeCards, { starredFloors, overrides: directoryOverrides, deltaEvents: deltas });
  const priority = c => Number(c.salience || 0) + Number(c.importance || 0) / 10 + Number(!!c.provenance?.linked) + Number(isCardStarred(c,starredFloorSet));
  const newest = (a, b) => b.last - a.last || priority(b) - priority(a) || String(a.id).localeCompare(String(b.id));
  const recent = deltas.filter(c => !c.isFocusEvent && c.last >= warmCutoff).sort(newest);
  const older = deltas.filter(c => !c.isFocusEvent && c.last < warmCutoff);

  const {
    roleWeightOf,
    targets,
    isContradictedLater,
    retainsGuard,
    expiredGuards,
    retainedIds,
    loops,
    delivered,
    casualDeferredDecisions,
    chosenRels,
    chosenThreads,
    chosenDiy,
    chosenFacts,
    chosenGuards,
    pending,
    pastRows,
    pairedFacts,
    activeCost,
    activeUsed: initialActiveUsed,
    linked,
  } = packActiveStateLanes({
    activeCards,
    consolidatedEvents,
    deltas,
    recent,
    openThreads,
    folded,
    lexicon,
    view,
    settings,
    customModules,
    castingOverrides,
    playerName,
    cleanPlayer,
    cleanedScene,
    cleanedFocusQuery,
    historyIntent,
    canonical,
    eligible,
    activePeople,
    presentPeople,
    casualPeople,
    pendingCast,
    remote,
    paired,
    expansion,
    commonTerms,
    latestSummarizedFloor,
    warmSpan,
    warmCutoff,
    hotCutoff,
    activeStateBudget,
    live,
    liveChat,
    deliveredState,
    sectionUnits,
  });

  const {
    hotCandidates,
    warmCandidates,
    warmMembers,
    chosenHot,
    chosenWarm,
    hotIds,
    warmIds,
    toCold,
    recentUsed,
    protect,
    visibleGap,
    eventItem,
    cue,
    dialoguesOf,
  } = packRecentHotAndWarm({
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
  });

  const {
    coldPool,
    coldEvents,
    coldHits,
    onlineTrace,
    context,
    chosenFocus,
    focusUsed,
  } = await scoreAndPackFocus({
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
  });

  const {
    activeUsed,
    focusLoan,
    historyBudget,
    historyUsed,
    historyCount,
    activeRejected,
  } = applyFocusLoanAndPastFacts({
    pending,
    focusBudget,
    focusUsed,
    activeStateBudget,
    activeUsed: initialActiveUsed,
    activeCost,
    chosenRels,
    chosenDiy,
    chosenFacts,
    chosenGuards,
    chosenThreads,
    pastRows,
    pairedFacts,
    paired,
    presentPeople,
    pendingCast,
    settings,
    sectionUnits,
  });

  const {
    chosenCold,
    coldUsed,
    originBudget,
    originUsed,
    directoryLoan,
    coldDirectory,
    coverage,
  } = packColdAndDirectory({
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
    recentUsed,
    activeUsed,
    settings,
    sectionUnits,
  });

  // --- RENDER CORE YAML FIRST, THEN RUN 0-API RAW-FLOOR SNIPER ONLY FOR MISSED RARE DETAILS ---
  const baseRenderArgs = {
    sceneTime,
    ambiguities: expansion.dictHit.ambiguities ?? [],
    focusArchives: chosenFocus,
    hotMicros: chosenHot,
    warmMacros: chosenWarm,
    relationships: chosenRels,
    diyItems: chosenDiy,
    characterFacts: chosenFacts,
    epistemicGuards: chosenGuards,
    activeThreads: chosenThreads,
    coldItems: chosenCold,
    coldDirectoryLines: coldDirectory.lines,
    proseCleanEnabled: settings.proseCleanEnabled !== false,
  };
  let yamlText = envelope ? render(baseRenderArgs) : '';

  let chosenRawSnippets = [];
  if (envelope && settings.rawDetailSniperEnabled !== false && Array.isArray(liveChat) && liveChat.length > 12) {
    const focusCoveredFloors = new Set(chosenFocus.flatMap(x => sourceFloors(x.card)));
    const extraExcludedTags = String(settings.excludedTags ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
    chosenRawSnippets = snipeRawFloorDetails({
      liveChat,
      focusQuery: cleanedFocusQuery,
      recalledYamlText: yamlText,
      lexicon,
      activePeople,
      casualPeople,
      excludedFloors: focusCoveredFloors,
      scopeKey,
      narrativeExtraction: settings.narrativeExtraction ?? '',
      autoStripRpgBlocks: settings.autoStripRpgBlocks !== false,
      excludedTags: extraExcludedTags,
    });
    if (chosenRawSnippets.length) {
      yamlText = render({ ...baseRenderArgs, rawDetailSnippets: chosenRawSnippets });
    }
  }

  const finalCost = () => yamlText ? estimateUnits(yamlText) : 0;
  while (chosenRawSnippets.length && finalCost() > envelope) {
    chosenRawSnippets.pop();
    yamlText = render({...baseRenderArgs,rawDetailSnippets:chosenRawSnippets});
  }
  if (finalCost() > envelope) {
    const drop = [coldDirectory.lines, chosenDiy, chosenRels, chosenThreads, chosenFacts, chosenGuards, chosenCold, chosenWarm, chosenHot, chosenFocus];
    for (const list of drop) {
      while (list.length && finalCost() > envelope) {
        const index=list===chosenThreads || list===chosenFacts ? list.findLastIndex(item=>!linked(item)) : list.length-1;
        if(index<0)break;
        list.splice(index,1);
        yamlText = render(baseRenderArgs);
      }
    }
    if (finalCost() > envelope) yamlText = '';
    const expanded = new Set([...chosenHot.map(x=>x.id),...chosenWarm.flatMap(x=>x.cardIds),...chosenCold.flatMap(x=>x.card.memberIds??[x.id])]);
    for (const key of ['hot','warm','cold']) {
      coverage.deficit.push(...coverage[key].filter(x=>!expanded.has(x.id)));
      coverage[key] = coverage[key].filter(x=>expanded.has(x.id));
    }
    coverage.directoryInjected = [];
  }
  const usedUnits = finalCost();
  const packedCards = [
    ...chosenFocus.map(x => x.card),
    ...chosenHot.map(x => x.card),
    ...chosenWarm.map(x => x.card).filter(Boolean),
    ...chosenRels.map(x => x.latestCard).filter(Boolean),
    ...chosenDiy.map(x => x.record).filter(Boolean),
    ...chosenThreads.map(x => x.record).filter(Boolean),
    ...chosenCold.map(x => x.card).filter(Boolean),
  ];

  const decisions = [
    ...chosenFocus.map(x => ({ id: x.id, title: x.title, category: 'focusArchive', reason: x.card.pinned ? '重点事件(置顶)' : '重点事件命中', status: 'selected' })),
    ...chosenHot.map(x => ({ id: x.id, title: x.title, category: 'events', reason: '近期事件', status: 'selected' })),
    ...chosenWarm.map(x => ({ id: x.id, title: x.time || '阶段脉络', category: 'summaryView', reason: '阶段脉络', status: 'selected' })),
    ...chosenRels.map(x => ({ id: x.latestCard?.id ?? x.pair.join('-'), title: `${x.pair.join(' ↔ ')} 关系演变`, category: 'relationshipChanges', reason: '在场人物关系演变', status: 'selected' })),
    ...chosenThreads.map(x => ({ id: x.id, title: x.title, category: 'commitmentChanges', reason: '进行中长期伏笔', status: 'selected' })),
    ...chosenCold.map(x => ({ id: x.id, title: x.title, category: x.card.category, reason: x.reasons.length ? x.reasons.join('、') : '远期关联事件', scores: { final: Number(x.score.toFixed(2)) }, status: 'selected' })),
    ...chosenRawSnippets.map((x, idx) => ({ id: `raw-snip-${x.floor}-${idx}`, title: `原文细节·${x.term}`, category: 'rawSnippet', reason: `原文细节补漏:${x.term}`, status: 'selected' })),
    ...casualDeferredDecisions,
  ];

  const elapsedMs = Math.max(0, (globalThis.performance?.now?.() ?? Date.now()) - startedAt);

  return {
    mode: 'memo2_yaml',
    query: cleanedFocusQuery,
    text: yamlText,
    timeFocusText: '',
    cards: view.cards ? clone(packedCards) : packedCards,
    usedUnits,
    candidateCount: coldPool.length + focusCards.length + hotCandidates.length + warmCandidates.length,
    degraded: onlineTrace.vector?.status === 'fallback' || onlineTrace.rerank?.status === 'fallback',
    decisions,
    trace: {
      mode: 'memo2_yaml',
      decisions,
      packing: {
        decisions,
        memorySelected: packedCards.length,
        duplicates: 0,
      },
      dictionary: { matched: expansion.dictHit.terms ?? [] },
      vector: onlineTrace.vector,
      rerank: onlineTrace.rerank,
      anchorFloor: latestSummarizedFloor,
      windows: { hotCutoff, warmCutoff, latestSummarizedFloor },
      coverage,
      activePeople: [...activePeople],
      presentPeople: [...presentPeople],
      pendingCast: [...pendingCast],
      secondaryPeople: sceneSignals.secondaryPeople.map(n=>foldName(canonical(n))),
      commonTermCount: commonTerms.size,
      triggeredCast: [...remote].map(canonical),
      triggeredTopics: [...(triggeredTopics ?? [])],
      carriedTopics,
      live: { delivered, tick: live.tick, asOf: live.asOf, pending: live.pending.size, closed: live.closed.size,
        overrides: live.facts.map(f => f.field), keepsakes: live.keepsakes?.length ?? 0 },
      activeRejected,
      factSources: chosenFacts.flatMap(row => row.facts.filter(f=>!f.historical).map(f => ({key:f.key, floor:f.floor, subKind:f.subKind, live:f.live, kind:f.kind}))),
      historicalFacts: chosenFacts.flatMap(row=>row.facts.filter(f=>f.historical).map(f=>({key:f.key,floor:f.floor}))),
      overflowRefs: [...chosenHot,...chosenCold].flatMap(i=>i.overflowRefs ?? []),
      retainedIds:[...retainedIds],
      partialClues: chosenGuards.filter(g=>g.clue).map(g=>({guard:g.id,who:g.whoKey,kind:g.clue.kind,id:g.clue.id})),
      expiredGuards,
      guardFloors: chosenGuards.map(g => g.floor),
      guardSources: chosenGuards.map(g => ({id:g.id, status:g.card.status, floor:g.floor, length:g.text.length, queryHit:g.queryHit, target:g.target})),
      cast: context.cast,
      bridges: [...context.bridges.keys()],
      threadSources: chosenCold.filter(c=>c.originBeat).map(c=>({id:c.id,beat:c.originBeat,thread:c.thread})),
      reunionEligible: [...expansion.reunion.keys()],
      reunionAnchors: chosenCold.filter(x=>expansion.reunion.has(x.id)).map(x=>{
        const r=expansion.reunion.get(x.id);
        return {id:x.id,beat:r.beat.id,actors:r.actors,quoted:r.quotes.some(q=>yamlText.includes(JSON.stringify(q.text).slice(1,-1))),
          promoted:x.facets?.includes('reunion_anchor')===true};
      }),
      epistemicBridges: [...expansion.epistemic].map(([id,p])=>({ id, beat:p.beat.id, who:p.who, target:p.target, guard:p.guard })),
      directTerms: expansion.direct,
      casualPeople: [...casualPeople],
      counts: {
        focus: chosenFocus.length,
        hot: chosenHot.length,
        warm: chosenWarm.length,
        relationships: chosenRels.length,
        diy: chosenDiy.length,
        threads: chosenThreads.length,
        facts: chosenFacts.length,
        guards: chosenGuards.length,
        cold: chosenCold.length,
        rawSnippets: chosenRawSnippets.length,
        directory: coldDirectory.rowCount,
        directoryFoldedEras: coldDirectory.foldedEraCount,
      },
      conceptualExpansion: {
        owners: expansion.ownerAnchors,
        associatedTitles: expansion.associatedTitles,
        ownerConceptPairs: expansion.ownerConceptPairs.map(p => `${p.rawOwner}+${p.rawConcept}`),
      },
      budget: {
        focusLoan,directoryLoan,originBudget,originUsed,historyBudget,historyUsed,historyCount,
        ...budgets,
        usedUnits,
        focusUsed,
        recentUsed,
        activeUsed,
        coldUsed,
        directoryUsed: coldDirectory.usedUnits,
      },
      timings: {
        recallMs: elapsedMs,
        localMs: elapsedMs,
        vectorMs: 0,
        rerankMs: 0,
      },
    },
  };
}
