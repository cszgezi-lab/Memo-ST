

import { directTerms } from './memo2-context.js';
import { tokenizeChinese } from './retrieval.js';
import { addressStem, dictionaryQuery } from './product-dictionary.js';
import { sourceFloors, narrativeText } from './product-narrative.js';
import { extractSceneSignals, classifyPersonIntent, sceneBranches, SCENE_BRANCH } from './product-recall-packing.js';
import { characterRecordSubjects } from './product-person-profiles.js';
import { foldName } from './persona-identity.js';
import { memoryHistoryIntent } from './memory-current-state.js';
import { stripNonStoryRpgBlocks } from './memo2-summary.js';

export const BOOK_TITLE_RE = /《([^《》]{2,24})》/gu;
const POSSESSIVE_CONCEPT_RE = /([一-鿿]{2,8})(?:的|之|里|那边的?)([一-鿿]{2,8})/gu;

export const STOP_QUERY_WORDS = new Set([
  '什么', '怎么', '怎样', '如何', '为什么', '为何', '现在', '刚才', '刚刚', '一下', '这个', '那个', '这些', '那些',
  '我们', '你们', '他们', '她们', '自己', '这里', '那里', '那边', '这边', '事情', '问题', '情况', '东西', '地方', '时候',
  '继续', '然后', '接着', '已经', '还是', '就是', '不是', '可以', '应该', '知道', '觉得', '以为', '看到', '听到',
  '回来', '回去', '过来', '过去', '之后', '之前', '以后', '以前', '后来', '目前', '开始', '结束', '说话', '说道', '起来', '下来',
  '出来', '进去', '一起', '没有', '不要', '不能', '不用', '不会', '可能', '那么', '这么', '所以', '因为', '但是', '不过',
  '如果', '虽然', '而且', '或者', '还有', '只是', '一直', '原来', '其实', '真的', '确实', '终于', '对了', '别让', '千万',
  '到底', '究竟', '说起', '提到', '区别', '一回事', '怎么回事', '那件', '件事', '一点', '多少', '随便',
  '今天', '昨天', '明天', '早上', '中午', '晚上',
  '剧情', '时间', '时间线', '人物', '重心', '原作', '扭转', '随后', '设定', '主线', '发展',
]);


const GLUE_PARTICLE_RE = /[的了着过得是在有把被给对向从和与跟让叫替于之以而及或但也都被就还又再才只很太最更蛮这那我你他她它谁怎哪么呢吗吧啊呀哦嗯嘛哈别没不]/u;
const STOP_WORDS_BY_LEN = [...STOP_QUERY_WORDS].sort((a, b) => b.length - a.length);

export function titleFamilyRoot(title) {
  return String(title ?? '').split(/[·・:：\-—]/u)[0].trim();
}


export function buildEntityConceptGraph(cards, lexicon) {
  const arr = Array.isArray(cards) ? cards : [];
  const ownerToTitles = new Map();
  const ownerToCues = new Map();
  const ownerAliases = new Map();
  const titleToClusters = new Map();
  const entityOriginFloor = new Map();

  let latestSummarizedFloor = 0;
  const events = [], macros = [], commitments = [], records = [];
  const nonPersonDictTerms = new Set();
  for (const entry of lexicon?.entries ?? []) {
    if (entry.disabled) continue;
    const canon = foldName(entry.name);
    if (entry.kind && entry.kind !== '人物' && canon.length >= 2) {
      nonPersonDictTerms.add(canon);
    }
    const roots = new Set([canon]);
    for (const a of entry.aliases ?? []) if (a.length >= 2) roots.add(foldName(a));
    for (const root of roots) {
      if (!ownerAliases.has(root)) ownerAliases.set(root, new Set());
      ownerAliases.get(root).add(canon);
      for (const a of entry.aliases ?? []) if (a.length >= 2) ownerAliases.get(root).add(foldName(a));
    }
  }

  const addToMap = (map, key, val) => {
    if (!key || !val) return;
    let bucket = map.get(key);
    if (!bucket) { bucket = new Map(); map.set(key, bucket); }
    bucket.set(val, (bucket.get(val) ?? 0) + 1);
  };
  const recordOrigin = (key, floor) => {
    if (!key || floor < 0) return;
    const prev = entityOriginFloor.get(key);
    if (prev === undefined || floor < prev) entityOriginFloor.set(key, floor);
  };

  const floorMemo = new WeakMap();
  const concepts = new Map();
  for (const term of nonPersonDictTerms) {
    const prefix = term.slice(0,2);
    if (!concepts.has(prefix)) concepts.set(prefix,[]);
    concepts.get(prefix).push(term);
  }
  for (const card of arr) {
    if (!card) continue;
    if (card.category === 'events') events.push(card);
    else if (card.category === 'commitmentChanges') commitments.push(card);
    else records.push(card);
    if (card.category === 'summaryView' && card.summaryTier === 'macro') macros.push(card);
    if (!['events','summaryView','commitmentChanges'].includes(card.category)) continue;
    const floors = sourceFloors(card);
    floorMemo.set(card,floors);
    if (card.category !== 'commitmentChanges') latestSummarizedFloor = Math.max(latestSummarizedFloor,floors.at(-1) ?? cardMaxFloor(card));
    const blob = `${card.title ?? ''} ${card.description ?? ''} ${(card.searchCues ?? card.tags ?? []).join(' ')}`;
    if (!blob.trim()) continue;
    const cardFloor = card.category === 'events' ? floors[0] ?? cardMinFloor(card) : -1;
    const titles = [];
    for (const m of blob.matchAll(BOOK_TITLE_RE)) {
      const t = foldName(m[1].trim());
      if (t.length >= 2) {
        titles.push(t);
        if (card.category === 'events') {
          recordOrigin(t, cardFloor);
          recordOrigin(titleFamilyRoot(t), cardFloor);
        }
      }
    }
    const cues = [...(card.searchCues ?? []), ...(card.tags ?? [])]
      .map(s => foldName(String(s ?? '').trim()))
      .filter(s => s.length >= 2 && s.length <= 20);
    if (card.category === 'events') {
      const titleFold = foldName(card.title ?? '');
      for (let offset=0;offset+1<titleFold.length;offset++) {
        const bucket = concepts.get(titleFold.slice(offset,offset+2));
        if (bucket) for (const term of bucket) if (titleFold.startsWith(term,offset)) recordOrigin(term,cardFloor);
      }
    }
    if (!titles.length && !cues.length) continue;

    for (const title of titles) {
      if (!titleToClusters.has(title)) titleToClusters.set(title,new Set());
      for (const cue of cues) titleToClusters.get(title).add(cue);
    }
    const actors = new Set([
      ...(card.participants ?? []),
      card.entity, card.subject, card.from, card.to,
    ].filter(Boolean).map(s => foldName(String(s).trim())));
    for (const actor of actors) {
      for (const title of titles) addToMap(ownerToTitles, actor, title);
      for (const cue of cues) {
        if (cue !== actor) addToMap(ownerToCues, actor, cue);
      }
    }
  }

  const graph = { floorMemo, events, macros, commitments, records, latestSummarizedFloor, ownerToTitles, ownerToCues, ownerAliases, titleToClusters, entityOriginFloor };
  return graph;
}


export function expandConceptualQuery(query, lexicon, graph, { excludedOwners = new Set(), excludedTerms = new Set(), dictResult = null, cleaned = false } = {}) {
  const cleanQuery = cleaned ? query : stripNonStoryRpgBlocks(String(query ?? ''));
  const folded = foldName(cleanQuery);
  const ownerAnchors = new Set();
  const conceptClusterIds = new Set();
  const conceptTerms = new Set();
  const ownerConceptPairs = [];
  const associatedTitles = new Set();

  const isExcludedOwner = name => {
    const k = foldName(name);
    return excludedOwners.has(k) || excludedTerms.has(k);
  };

  for (const entry of lexicon?.entries ?? []) {
    if (entry.disabled || entry.kind === '人物') continue;
    const terms = [entry.name,...(entry.aliases ?? [])].map(foldName).filter(t => t.length >= 2);
    if (terms.some(t => folded.includes(t))) for (const t of terms) {
      conceptClusterIds.add(t);
      conceptTerms.add(t);
    }
  }
  for (const m of cleanQuery.matchAll(POSSESSIVE_CONCEPT_RE)) {
    const rawOwner = foldName(m[1]);
    const rawConcept = foldName(m[2].replace(/(?:是怎么.*|是什么.*|如何.*|怎样.*|在哪.*|有哪.*|到底.*|究竟.*|吗|呢|呀|啊)$/u, ''));
    if ((!graph.ownerAliases.has(rawOwner) && (GLUE_PARTICLE_RE.test(rawOwner) || rawOwner.length > 5)) || rawOwner.length < 2 || !rawConcept || STOP_QUERY_WORDS.has(rawOwner) || isExcludedOwner(rawOwner)) continue;
    ownerAnchors.add(rawOwner);
    const expandedOwners = new Set([rawOwner]);
    for (const canon of graph.ownerAliases.get(rawOwner) ?? []) expandedOwners.add(canon);

    const pairTerms = new Set([rawConcept]);
    for (const term of conceptTerms) if (rawConcept.includes(term)) pairTerms.add(term);
    ownerConceptPairs.push({
      rawOwner,
      owners: [...expandedOwners],
      rawConcept,
      conceptTerms: [...pairTerms],
    });
  }

  const dictHit = dictResult ?? dictionaryQuery(cleanQuery, lexicon, { expandTopics: false });
  const dictEntityTerms = new Set();
  for (const term of dictHit.terms ?? []) {
    const root = foldName(term.name);
    if (isExcludedOwner(root)) continue;
    dictEntityTerms.add(root);
    ownerAnchors.add(root);
  }

  const pairOwnerRoots = new Set(ownerConceptPairs.flatMap(p => [p.rawOwner, ...p.owners]));
  const targetOwners = pairOwnerRoots.size ? [...pairOwnerRoots] : (conceptClusterIds.size ? [...ownerAnchors] : []);
  const scoredTitles = new Map();
  for (const owner of targetOwners) {
    if (isExcludedOwner(owner)) continue;
    const titleCounts = graph.ownerToTitles.get(owner);
    if (!titleCounts) continue;
    for (const [title, count] of titleCounts.entries()) {
      if (count < 1) continue;
      const sharesOwner = owner.length >= 2 && title.includes(owner);
      const matchesConcept = [...conceptTerms].some(ct => title.includes(ct));
      const titleClusters = graph.titleToClusters?.get(title);
      const sharesCluster = titleClusters && [...conceptClusterIds].some(cid => titleClusters.has(cid));
      if (!sharesOwner && !matchesConcept && !(sharesCluster && pairOwnerRoots.has(owner))) continue;
      const weight = (sharesOwner ? 4.5 : 0) + (matchesConcept ? 3.5 : 0) + (sharesCluster ? 1.0 : 0) + Math.min(2, count * 0.4);
      if (weight > (scoredTitles.get(title) ?? 0)) scoredTitles.set(title, weight);
    }
  }
  const rankedTitles = [...scoredTitles.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  for (const [title] of rankedTitles) associatedTitles.add(title);

  const explicitTitleRoots = new Set();
  for (const m of cleanQuery.matchAll(BOOK_TITLE_RE)) {
    const t = foldName(m[1].trim());
    if (t.length >= 2) {
      associatedTitles.add(t);
      explicitTitleRoots.add(titleFamilyRoot(t));
    }
  }

  for (const knownTitle of graph.entityOriginFloor.keys()) {
    if (knownTitle.length >= 3 && folded.includes(knownTitle) && !isExcludedOwner(knownTitle)) {
      associatedTitles.add(knownTitle);
      explicitTitleRoots.add(titleFamilyRoot(knownTitle));
    }
  }


  const isCasualOverlap = tok => {
    if (excludedTerms.has(tok)) return true;
    for (const ex of excludedTerms) {
      if (ex.length >= 2 && (tok.includes(ex) || ex.includes(tok))) return true;
    }
    return false;
  };
  let maskedForNgrams = cleanQuery;
  for (const ex of [...excludedTerms].sort((a, b) => b.length - a.length)) {
    if (ex.length >= 2) maskedForNgrams = maskedForNgrams.split(ex).join(' ');
  }
  for (const sw of STOP_WORDS_BY_LEN) {
    if (maskedForNgrams.includes(sw)) maskedForNgrams = maskedForNgrams.split(sw).join(' ');
  }
  const keepToken = t => {
    if ([...t].length < 2) return false;
    if (STOP_QUERY_WORDS.has(t)) return false;
    if (isCasualOverlap(t)) return false;
    if (dictEntityTerms.has(t) || conceptTerms.has(t) || associatedTitles.has(t)) return true;
    if (GLUE_PARTICLE_RE.test(t)) return false;
    return true;
  };
  const direct = directTerms(cleanQuery, graph.events ?? []);
  const words = new Set();
  const titleOnlyTwoCharTerms = new Set();
  if (cleanQuery.length >= 2 && typeof Intl.Segmenter === 'function') {
    const eventList = graph.events ?? [];
    const maxTwoCharDf = Math.max(4, Math.floor(eventList.length * 0.04));
    wordSegmenter ??= new Intl.Segmenter('zh', {granularity:'word'});
    const segments = wordSegmenter.segment(maskedForNgrams);
    for (const part of segments) {
      const word = foldName(part.segment);
      if (!part.isWordLike || !keepToken(word) || word.length > 12) continue;
      if (cleanQuery.length <= 64 && [...word].length === 2 && !dictEntityTerms.has(word) && !conceptTerms.has(word) && !direct.includes(word)) {
        let df = 0;
        let titleCueDf = 0;
        for (const ev of eventList) {
          const titleCueBlob = foldName(`${ev.title ?? ''} ${(ev.searchCues ?? []).join(' ')}`);
          if (titleCueBlob.includes(word)) titleCueDf++;
          const blob = `${titleCueBlob} ${foldName(ev.description ?? '')}`;
          if (blob.includes(word)) df++;
        }
        if (df > maxTwoCharDf) {
          if (titleCueDf === 0 || titleCueDf > maxTwoCharDf) continue;
          titleOnlyTwoCharTerms.add(word);
        }
      }
      words.add(word);
      if (words.size >= 64) break;
    }
  }
  const rareQueryTerms = [...new Set([...dictEntityTerms, ...direct, ...explicitTitleRoots, ...words])].filter(keepToken);
  const grams = [...new Set(tokenizeChinese(maskedForNgrams).filter(keepToken))]
    .filter(t => !rareQueryTerms.includes(t) && !conceptTerms.has(t) && t.length <= 3);
  return {
    cleanQuery,
    ownerAnchors: [...ownerAnchors],
    dictEntityTerms: [...dictEntityTerms],
    conceptTerms: [...conceptTerms],
    associatedTitles: [...associatedTitles],
    explicitTitleRoots: [...explicitTitleRoots],
    ownerConceptPairs,
    rareQueryTerms,
    direct,
    grams,
    words,
    titleOnlyTwoCharTerms,
    dictHit,
  };
}

let wordSegmenter;


export function cardMaxFloor(card) {
  const floors = sourceFloors(card);
  if (floors.length) return floors[floors.length-1];
  if (Array.isArray(card?.floorRange) && card.floorRange.length) return Math.max(...card.floorRange.filter(Number.isInteger));
  return Number.isInteger(card?.floorIndex) ? card.floorIndex : -1;
}

export function cardMinFloor(card) {
  const floors = sourceFloors(card);
  if (floors.length) return floors[0];
  if (Array.isArray(card?.floorRange) && card.floorRange.length) return Math.min(...card.floorRange.filter(Number.isInteger));
  return Number.isInteger(card?.floorIndex) ? card.floorIndex : -1;
}

export function cardTimeText(card) {
  const t = card?.temporal ?? card?.time;
  if (!t) return '';
  if (typeof t === 'string') return t.trim();
  return narrativeText(t.occurredAt ?? t.actualAt ?? t.plannedFor ?? t.assertedAt ?? t).trim();
}

export function compactEvolutionSteps(raw) {
  const list = Array.isArray(raw) ? raw.map(s => String(s ?? '').trim()).filter(Boolean) : [];
  return list.length > 3 ? [list[0], ...list.slice(-2)] : list;
}

export function prepareSceneAndQueryExpansion({
  activeCards,
  lexicon,
  sceneContext,
  dossierPeople,
  focusQuery,
  playerName,
  triggeredTopics,
  settings,
  view,
}) {

  const canonMap = new Map();
  for (const e of lexicon.entries ?? []) {
    if (e.disabled) continue;
    const amb = new Set((e.ambiguous ?? []).map(foldName));
    for (const n of [e.name, ...(e.aliases ?? [])]) {
      const k = foldName(n);
      if (!amb.has(k)) canonMap.set(k, e.name);
    }
  }
  const canonical = name => canonMap.get(foldName(name)) ?? canonMap.get(addressStem(name)) ?? name;

  const parts = sceneBranches(sceneContext).map(part=>stripNonStoryRpgBlocks(part, { stripBilingual: settings.stripBilingual, autoStripRpgBlocks: settings.autoStripRpgBlocks, extraExcludedTags: settings.excludedTags }));
  const cleanedFocusQuery = stripNonStoryRpgBlocks(focusQuery, { stripBilingual: settings.stripBilingual, autoStripRpgBlocks: settings.autoStripRpgBlocks, extraExcludedTags: settings.excludedTags });
  const cleanedScene = parts[0];
  const sceneSignals = extractSceneSignals(parts.join(SCENE_BRANCH), lexicon, dossierPeople, cleanedFocusQuery);
  const historyIntent = memoryHistoryIntent(cleanedFocusQuery) ||
    /\b(?:history of|back then|in the past|used to|what (?:was|were|happened)|previously|how did .+ change)\b/iu.test(cleanedFocusQuery);
  const pendingCast = new Set(sceneSignals.pendingPeople.map(n=>foldName(canonical(n))));

  const activePeople = new Set();
  const presentPeople = new Set();
  const casualPeople = new Set();
  for (const p of sceneSignals.presentPeople ?? []) {
    const c = foldName(canonical(p));
    activePeople.add(c);
    presentPeople.add(c);
  }
  for (const p of [...(sceneSignals.discussedPeople ?? []), ...dossierPeople]) {
    activePeople.add(foldName(canonical(p)));
  }
  const cleanPlayer = String(playerName ?? '').trim();
  if (cleanPlayer && cleanPlayer.length <= 48 && !/^(?:user|assistant|system|玩家|用户|我|主角|narrator|旁白)$/iu.test(cleanPlayer)) {
    const resolvedPlayer = canonical(cleanPlayer);
    const pk = foldName(resolvedPlayer);
    const knownPerson = (lexicon.entries ?? []).some(e => !e.disabled && e.kind === '人物' && foldName(e.name) === pk)
      || activeCards.some(c => c.category === 'entityFactChanges' && characterRecordSubjects(c).some(s => foldName(canonical(s)) === pk));
    if (knownPerson) {
      activePeople.add(pk);
      presentPeople.add(pk);
    }
  }
  const preDictHit = dictionaryQuery(cleanedFocusQuery, lexicon, { expandTopics: false });
  for (const term of preDictHit.terms ?? []) {
    const entry = (lexicon.entries ?? []).find(e => !e.disabled && e.name === term.name);
    if (entry?.kind === '人物') {
      const role = classifyPersonIntent(entry.name, entry.aliases ?? [], cleanedFocusQuery, presentPeople);
      if (role !== 'casual' || presentPeople.size === 0) activePeople.add(foldName(entry.name));
      else casualPeople.add(foldName(entry.name));
    }
  }

  const activeSubstrings = new Set();
  for (const ap of activePeople) {
    for (let i = 0; i <= ap.length - 2; i++) activeSubstrings.add(ap.slice(i, i + 2));
  }
  const excludedCasualTerms = new Set();
  for (const entry of lexicon.entries ?? []) {
    if (entry.disabled || entry.kind !== '人物') continue;
    const canon = foldName(entry.name);
    if (!casualPeople.has(canon)) continue;
    for (const alias of [canon, ...(entry.aliases ?? []).map(foldName)]) {
      if (alias.length < 2) continue;
      excludedCasualTerms.add(alias);
      for (let i = 0; i <= alias.length - 2; i++) {
        const bg = alias.slice(i, i + 2);
        if (!activeSubstrings.has(bg)) excludedCasualTerms.add(bg);
      }
    }
  }

  const graph = view.graph ??= buildEntityConceptGraph(activeCards, lexicon);
  const expansion = expandConceptualQuery(cleanedFocusQuery, lexicon, graph, {
    dictResult: preDictHit, cleaned: true,
    excludedOwners: casualPeople,
    excludedTerms: excludedCasualTerms,
  });


  const hasPronounRef = /[他她它那这]|刚才|当年|上次|之前|后来/u.test(cleanedFocusQuery);
  if (cleanedScene && (hasPronounRef || cleanedFocusQuery.length <= 8) && !(expansion.dictEntityTerms?.length) && !expansion.associatedTitles.length) {
    for (const p of sceneSignals.discussedPeople ?? []) {
      const k = foldName(canonical(p));
      if (k.length >= 2 && !casualPeople.has(k) && !expansion.rareQueryTerms.includes(k)) {
        expansion.rareQueryTerms.push(k);
        expansion.dictEntityTerms.push(k);
      }
    }
    for (const m of cleanedScene.matchAll(BOOK_TITLE_RE)) {
      const t = foldName(m[1].trim());
      if (t.length >= 2 && !expansion.associatedTitles.includes(t)) expansion.associatedTitles.push(t);
    }
  }

  const {latestSummarizedFloor} = graph;
  const hotSpan = Math.max(10, Number(settings.hotWindowFloors) || 50);   // ~25 rounds
  const warmSpan = Math.max(hotSpan + 20, Number(settings.warmWindowFloors) || 200); // ~100 rounds
  const hotCutoff = Math.max(0, latestSummarizedFloor - hotSpan + 1);
  const warmCutoff = Math.max(0, latestSummarizedFloor - warmSpan + 1);



  const knownPersonFoldSet = new Set(
    (lexicon.entries ?? [])
      .filter(e => !e.disabled && e.kind === '人物')
      .flatMap(e => [e.name, ...(e.aliases ?? [])])
      .map(foldName)
      .filter(s => s.length >= 2)
  );
  const queryHasOwnConcreteTopic = expansion.explicitTitleRoots.length > 0
    || expansion.ownerConceptPairs.length > 0
    || expansion.conceptTerms.length > 0
    || expansion.dictEntityTerms.some(t => !knownPersonFoldSet.has(t))
    || expansion.direct.some(t => !knownPersonFoldSet.has(t));
  const nonPersonEntries = (lexicon.entries ?? []).filter(e => !e.disabled && e.kind !== '人物' && e.name);
  const isCasualTopicOverlap = tok => {
    if (casualPeople.has(tok) || excludedCasualTerms.has(tok)) return true;
    for (const ex of excludedCasualTerms) {
      if (ex.length >= 2 && (tok.includes(ex) || ex.includes(tok))) return true;
    }
    return false;
  };
  const supplementalSources = [
    ...(Array.isArray(triggeredTopics) ? triggeredTopics.slice(0, queryHasOwnConcreteTopic ? 4 : 6).map(topic => ({ topic, source: 'prompt_delta' })) : []),
    ...(!queryHasOwnConcreteTopic ? (sceneSignals.sceneTopics ?? []).slice(0, 4).map(topic => ({ topic, source: 'scene' })) : []),
  ];
  const carriedTopics = [];
  const carriedTermSet = new Set();
  if (supplementalSources.length) {
    const eventMeta = view.eventMeta ??= (graph.events ?? []).map(c => ({
      maxFloor: cardMaxFloor(c),
      blob: foldName([c.title, c.location, c.description, ...(c.searchCues ?? [])].join(' ')),
    }));
    const coldEventBlobs = eventMeta.filter(m => m.maxFloor < warmCutoff).map(m => m.blob);
    const recentEventBlobs = eventMeta.filter(m => m.maxFloor >= warmCutoff).map(m => m.blob);
    const maxColdTopicDf = Math.max(4, Math.floor(coldEventBlobs.length * 0.2));
    const hasGroundedColdEvidence = (terms, sourceKind) => {
      if (!coldEventBlobs.length || !terms.length) return false;


      const maxRecentAllowed = sourceKind === 'prompt_delta' ? 2 : 0;
      let recentDf = 0;
      for (const blob of recentEventBlobs) {
        if (terms.some(t => blob.includes(t)) && ++recentDf > maxRecentAllowed) return false;
      }
      let coldDf = 0;
      for (const blob of coldEventBlobs) {
        if (terms.some(t => blob.includes(t)) && ++coldDf > maxColdTopicDf) return false;
      }
      return coldDf > 0;
    };
    for (const { topic: rawTopic, source: sourceKind } of supplementalSources) {
      const k = foldName(rawTopic);
      if ([...k].length < 2 || STOP_QUERY_WORDS.has(k) || knownPersonFoldSet.has(k) || isCasualTopicOverlap(k)) continue;
      const matchedEntry = nonPersonEntries.find(e => [e.name, ...(e.aliases ?? [])].some(a => foldName(a) === k));
      const checkTerms = matchedEntry
        ? [matchedEntry.name, ...(matchedEntry.aliases ?? [])].map(foldName).filter(s => [...s].length >= 2 && !isCasualTopicOverlap(s))
        : [k];
      if (!hasGroundedColdEvidence(checkTerms, sourceKind)) continue;
      if (matchedEntry) {
        const canonTopic = foldName(matchedEntry.name);
        if (isCasualTopicOverlap(canonTopic)) continue;
        if (!expansion.dictEntityTerms.includes(canonTopic)) {
          expansion.dictEntityTerms.push(canonTopic);
          carriedTermSet.add(canonTopic);
        }
        if (!expansion.rareQueryTerms.includes(canonTopic)) expansion.rareQueryTerms.push(canonTopic);
        for (const alias of checkTerms) {
          if (!expansion.conceptTerms.includes(alias)) {
            expansion.conceptTerms.push(alias);
            carriedTermSet.add(alias);
          }
        }
        if (!carriedTopics.includes(matchedEntry.name)) carriedTopics.push(matchedEntry.name);
      } else if (graph.entityOriginFloor.has(k)) {
        if (!expansion.associatedTitles.includes(k)) {
          expansion.associatedTitles.push(k);
          carriedTermSet.add(k);
        }
        if (!carriedTopics.includes(rawTopic)) carriedTopics.push(rawTopic);
      } else if (!expansion.rareQueryTerms.includes(k)) {
        expansion.rareQueryTerms.push(k);
        carriedTermSet.add(k);
        if (!expansion.dictEntityTerms.includes(k)) expansion.dictEntityTerms.push(k);
        if (!carriedTopics.includes(rawTopic)) carriedTopics.push(rawTopic);
      }
    }
  }
  expansion.carriedTerms = carriedTermSet;

  const commonTerms = new Set();
  if (!historyIntent && !expansion.explicitTitleRoots.length && !expansion.ownerConceptPairs.length && expansion.rareQueryTerms.length) {
    const corpus = view.corpus ??= graph.events.map(c=>foldName([c.title,c.location,c.description,...(c.searchCues??[]),...(c.participants??[])].join(' ')));
    const actors = new Set([...presentPeople,...pendingCast]);
    let concrete = false;
    for (const term of expansion.rareQueryTerms) {
      if (actors.has(term) || activePeople.has(foldName(canonical(term))) || expansion.titleOnlyTwoCharTerms?.has(term)) continue;
      let df=0;
      for (const body of corpus) if (body.includes(term) && ++df>corpus.length*0.05) break;
      if (df>Math.max(1,corpus.length*0.05)) commonTerms.add(term);
      else if (df && (expansion.dictEntityTerms.includes(term) || expansion.conceptTerms.includes(term))) concrete=true;
    }
    if (concrete) commonTerms.clear();
  }
  if (expansion.direct.some(t=>!activePeople.has(foldName(canonical(t))) && !commonTerms.has(t))) commonTerms.clear();
  expansion.commonTerms = commonTerms;

  return {
    canonical,
    cleanedScene,
    cleanedFocusQuery,
    sceneSignals,
    historyIntent,
    pendingCast,
    activePeople,
    presentPeople,
    casualPeople,
    excludedCasualTerms,
    cleanPlayer,
    graph,
    expansion,
    latestSummarizedFloor,
    hotSpan,
    warmSpan,
    hotCutoff,
    warmCutoff,
    carriedTopics,
    carriedTermSet,
    commonTerms,
  };
}
