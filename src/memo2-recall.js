/**
 * Memo 2.0 Three-Tier Hot/Warm/Cold YAML Recall Engine
 * with Multi-Signal Weighted Hybrid Retrieval:
 *  - Anchor-safe Hot (~25 rounds) + Warm (~25-100 rounds) generous continuity
 *  - Active Relationships (with knownBy evolution chains), Active Long Threads & DIY
 *  - Cold (>100 rounds) Owner-Concept Co-occurrence Graph + Concept Clusters
 *    + Field-Tier Weights + IDF High-Freq Character Damping + Vector/Rerank Fusion
 *  - Top-priority `重点精记` (Focus Archive)
 *  - Zero floor/batch numbers in emitted YAML
 */

import { standingGuard, transientGuard, reunionAnchors, pairGuardClues, scopedGap, readLiveState, retainEvidence, relationshipWindow, claimContent, epistemicTargets, epistemicBridges, annotateProvenance, verifiedLiveThread, directTerms, eventGap, guardText, liveProjection, sceneBridges } from './memo2-context.js';
import { tokenizeChinese, retrieveMemories } from './retrieval.js';
import { estimateUnits, clone } from './utils.js';
import { buildDictionary, dictionaryQuery, isScenePerson } from './product-dictionary.js';
import { sourceFloors, narrativeText, recordTitle } from './product-narrative.js';
import { extractSceneSignals, classifyPersonIntent, SCENE_BRANCH } from './product-recall-packing.js';
import { characterRecordSubjects, factValue } from './product-person-profiles.js';
import { foldName } from './persona-identity.js';
import { nameMentionAt } from './name-fold.js';
import { memoryHistoryIntent } from './memory-current-state.js';
import { parseModuleField, activeModules } from './product-custom-modules.js';
import { renderRecallYaml, sanitizeKeyDialogues, stripProvenanceFloors, novelEvolutionSteps } from './memo2-yaml.js';
import {
  cleanLegacyCharacterFacts,
  foldThreads,
  renderThread,
  renderThreadParts,
  consolidateEvolvingEvents,
  extractKnownBy,
  extractInfoGap,
  isTerminalThreadState,
  extractLatestPointTime,
  threadStateLabel,
} from './memo2-schema.js';
import { stripNonStoryRpgBlocks } from './memo2-summary.js';
import { resolveStarredFloors, isCardStarred } from './product-starred-floors.js';
import { buildEventDirectory, projectEventDeltas, selectColdDirectoryForRecall } from './memo2-directory.js';
import { clipNarrative, cleanClauseLine, eventExcerpt, dialogueKey, distinctDialogues } from './memo2-render.js';
import { snipeRawFloorDetails } from './memo2-raw-sniper.js';
import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';

const BOOK_TITLE_RE = /《([^《》]{2,24})》/gu;
const POSSESSIVE_CONCEPT_RE = /([一-鿿]{2,8})(?:的|之|里|那边的?)([一-鿿]{2,8})/gu;

// Standard Chinese grammar stop-words + universal RP OOC meta-words (zero story-specific terms!)
const STOP_QUERY_WORDS = new Set([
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

// Pure Chinese grammatical glue particles: filters sliding n-gram artifacts
// like "的时间", "作的时", "把自己" without touching dictionary entities or concept nouns.
const GLUE_PARTICLE_RE = /[的了着过得是在有把被给对向从和与跟让叫替于之以而及或但也都被就还又再才只很太最更蛮这那我你他她它谁怎哪么呢吗吧啊呀哦嗯嘛哈别没不]/u;
const STOP_WORDS_BY_LEN = [...STOP_QUERY_WORDS].sort((a, b) => b.length - a.length);

function titleFamilyRoot(title) {
  return String(title ?? '').split(/[·・:：\-—]/u)[0].trim();
}

/**
 * Automatically build an archive-level Entity <-> Concept / Proper-Title graph
 * plus earliest origin floors for every proper title & entity (zero story hardcoding).
 */
export function buildEntityConceptGraph(cards, lexicon) {
  const arr = Array.isArray(cards) ? cards : [];
  const ownerToTitles = new Map();
  const ownerToCues = new Map();
  const ownerAliases = new Map();
  const titleToClusters = new Map();
  const entityOriginFloor = new Map();

  // Map clan/surname roots & full names from dictionary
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

  for (const card of arr) {
    if (!card || !['events','summaryView','commitmentChanges'].includes(card.category)) continue;
    const blob = `${card.title ?? ''} ${card.description ?? ''} ${(card.searchCues ?? card.tags ?? []).join(' ')}`;
    if (!blob.trim()) continue;
    const cardFloor = card.category === 'events' ? cardMinFloor(card) : -1;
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
      for (const np of nonPersonDictTerms) {
        if (titleFold.includes(np)) recordOrigin(np, cardFloor);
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

  const graph = { events: arr.filter(c => c.category === 'events'), ownerToTitles, ownerToCues, ownerAliases, titleToClusters, entityOriginFloor };
  return graph;
}

/**
 * Expand a user query into structured multi-signal facets:
 * - ownerAnchors: specific people/clans/factions mentioned (excluding casual off-stage mentions!)
 * - conceptTerms: expanded concept cluster terms
 * - associatedTitles: proper titles (《...》) linked in the archive to owner + concept
 * - ownerConceptPairs: explicit (owner, conceptCluster) pairs like (家族/组织/人物, 概念簇)
 * - rareQueryTerms: substantive 2+ char terms from the query
 */
export function expandConceptualQuery(query, lexicon, graph, { excludedOwners = new Set(), excludedTerms = new Set(), dictResult = null } = {}) {
  const cleanQuery = stripNonStoryRpgBlocks(String(query ?? ''), { stripBilingual: true });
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

  // 3. Also harvest dictionary-matched owners (SKIP casual off-stage people!)
  const dictHit = dictResult ?? dictionaryQuery(cleanQuery, lexicon, { expandTopics: false });
  const dictEntityTerms = new Set();
  for (const term of dictHit.terms ?? []) {
    const root = foldName(term.name);
    if (isExcludedOwner(root)) continue;
    dictEntityTerms.add(root);
    ownerAnchors.add(root);
  }
  // Link owner anchors to archive-discovered proper titles (ONLY when concept/possessive query is active!)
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

  // Also capture explicit 《titles》 or known archive titles mentioned directly in the query
  const explicitTitleRoots = new Set();
  for (const m of cleanQuery.matchAll(BOOK_TITLE_RE)) {
    const t = foldName(m[1].trim());
    if (t.length >= 2) {
      associatedTitles.add(t);
      explicitTitleRoots.add(titleFamilyRoot(t));
    }
  }
  // Check if query text directly names any known archive title root (even without 《》)
  for (const knownTitle of graph.entityOriginFloor.keys()) {
    if (knownTitle.length >= 3 && folded.includes(knownTitle) && !isExcludedOwner(knownTitle)) {
      associatedTitles.add(knownTitle);
      explicitTitleRoots.add(titleFamilyRoot(knownTitle));
    }
  }

  // 4. Substantive query tokens: mask stop-words & casual mentions to whitespace BEFORE sliding n-grams
  // so cross-boundary junk like "后继续", "转回", "作的时" is never generated!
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

function cardMaxFloor(card) {
  const floors = sourceFloors(card);
  if (floors.length) return floors[floors.length-1];
  if (Array.isArray(card?.floorRange) && card.floorRange.length) return Math.max(...card.floorRange.filter(Number.isInteger));
  return Number.isInteger(card?.floorIndex) ? card.floorIndex : -1;
}

function cardMinFloor(card) {
  const floors = sourceFloors(card);
  if (floors.length) return floors[0];
  if (Array.isArray(card?.floorRange) && card.floorRange.length) return Math.min(...card.floorRange.filter(Number.isInteger));
  return Number.isInteger(card?.floorIndex) ? card.floorIndex : -1;
}

function cardTimeText(card) {
  const t = card?.temporal ?? card?.time;
  if (!t) return '';
  if (typeof t === 'string') return t.trim();
  return narrativeText(t.occurredAt ?? t.actualAt ?? t.plannedFor ?? t.assertedAt ?? t).trim();
}

const LEGACY_REL_PREFIX_RE = /^(?:[^：:\n]{1,40}[：:]\s*)?(?:相处边界|双方确认|单方表达|对方回应|共同经历|关系变化|单向试探|已确认|待确认)\s*(?:[\n：:]\s*)?/u;

function relationshipStep(row,value) {
  const ends = [row.from ?? row.subject, row.to ?? row.object].map(foldName).sort();
  const edge = /^([^:\uff1a\n]+?)\s*(?:->|\u2192)\s*([^:\uff1a\n]+?)\s*[:\uff1a]\s*/u;
  let body = String(value ?? '').trim();
  for (;;) {
    const match = body.match(edge);
    if (!match || match.slice(1).map(foldName).sort().some((n,i)=>n!==ends[i])) break;
    body = body.slice(match[0].length).trimStart();
  }
  return body.replace(LEGACY_REL_PREFIX_RE,'').replace(/\s+/gu,' ').trim();
}

function relationshipVersions(item) {
  const history=item.steps.slice(0,-1);
  const firstLast=[...new Set([history[0],...history.slice(-2)])].filter(Boolean);
  const variants=[item];
  const add=(chain,latest)=>{
    if (latest && !variants.some(v=>v.chain===chain && v.latest===latest)) variants.push({...item,chain,latest,compact:true});
  };
  const terse=(s,n)=>cleanClauseLine(s,n);
  add(firstLast.map(s=>terse(s,42)).filter(Boolean).join(' \u2192 '),item.latest);
  add(firstLast.filter((_,i)=>!i || i===firstLast.length-1).map(s=>terse(s,24)).filter(Boolean).join(' \u2192 '),terse(item.latest,72));
  add('',item.latest);
  add('',terse(item.latest,40));
  return variants;
}

function cleanRelMilestone(row) {
  const stage = relationshipStep(row,row.stage);
  if (stage) return stage;
  let body = relationshipStep(row,row.description);
  return cleanClauseLine(body,42) || body;
}

function cleanRelLatest(row) {
  const raw = relationshipStep(row,row.description);
  return cleanClauseLine(raw,260) || raw;
}

function buildRelationshipChains(cards, activePeopleSet, canonical, roleWeightOf = () => 3, retainedIds) {
  const relCards = (cards ?? []).filter(c => c.category === 'relationshipChanges' && !['retracted', 'superseded'].includes(c.lifecycleState));
  const groups = new Map();
  for (const r of relCards) {
    const aRaw = String(r.from ?? r.subject ?? '').trim();
    const bRaw = String(r.to ?? r.object ?? '').trim();
    if (!aRaw || !bRaw) continue;
    const a = canonical(aRaw), b = canonical(bRaw);
    const pairKey = JSON.stringify([r.scopeKey ?? r.scope,r.branch,r.visibility,r.epoch,r.relation_id ?? r.relationKey,[foldName(a),foldName(b)].sort()]);
    if (!groups.has(pairKey)) groups.set(pairKey, { pair: [a, b], pairKeys: [foldName(a), foldName(b)], rows: [] });
    groups.get(pairKey).rows.push(r);
  }

  const out = [];
  for (const g of groups.values()) {
    const relevance = g.pairKeys.filter(k => activePeopleSet.has(k)).length;
    if (relevance === 0) continue;
    const ordered = g.rows.sort((x, y) => cardMaxFloor(x) - cardMaxFloor(y));
    const { last:latestRow, rows:milestones, durable } = relationshipWindow(ordered,5,retainedIds);
    if (!latestRow) continue;
    const chainParts = [];
    for (const row of milestones) {
      if (row === latestRow) continue;
      const label = durable(row) && row.description?.trim() ? relationshipStep(row,row.description) : cleanRelMilestone(row);
      if (label && chainParts.at(-1) !== label) chainParts.push(label);
    }
    const latestStage = relationshipStep(latestRow, latestRow.stage);
    const latestBody = cleanRelLatest(latestRow);
    const latestDesc = latestStage && latestBody && !latestBody.includes(latestStage)
      ? `【${latestStage}】${latestBody}`
      : (latestBody || latestStage || cleanRelMilestone(latestRow));
    const knownBy = [...new Set(milestones.slice(-2).flatMap(extractKnownBy))];
    const rolePriority = g.pairKeys.reduce((sum, k) => sum + roleWeightOf(k), 0);
    out.push({
      pair: g.pair,
      steps: chainParts,
      chain: chainParts.length > 1 ? chainParts.join(' → ') : '',
      latest: latestDesc,
      knownBy: knownBy.length ? knownBy : [...g.pair],
      relevance,
      rolePriority,
      lastFloor: cardMaxFloor(latestRow),
      cardIds: ordered.map(r => r.id),
      latestCard: latestRow,
    });
  }

  return out.sort((a, b) => b.relevance - a.relevance || b.rolePriority - a.rolePriority || b.lastFloor - a.lastFloor);
}

function threadMentions(cast,lexicon) {
  const owners=new Map();
  for (const key of cast) if ([...key].length>=2) owners.set(key,key);
  for (const entry of lexicon?.entries??[]) {
    if (entry.disabled || !isScenePerson(entry)) continue;
    const id=foldName(entry.name),ambiguous=new Set((entry.ambiguous??[]).map(foldName));
    for (const value of [entry.name,...(entry.aliases??[])]) {
      const name=foldName(value);
      if ([...name].length<2) continue;
      owners.set(name,ambiguous.has(name) || owners.has(name) && owners.get(name)!==id ? null : id);
    }
  }
  const terms=[...owners].filter(([,id])=>cast.has(id)).map(([word,id])=>({
    word,id,longer:[...owners.keys()].filter(n=>owners.get(n)!==id && n.length>word.length && n.includes(word))
  }));
  return (text,participants)=>{
    const hits=new Set();
    for (const {word,id,longer} of terms) {
      if (participants.has(id) || hits.has(id)) continue;
      for (let i=text.indexOf(word);i>=0;i=text.indexOf(word,i+1)) {
        if (!nameMentionAt(text,word,i)) continue;
        const inside=longer.some(other=>{
          const k=other.indexOf(word);
          return k>=0 && i>=k && text.startsWith(other,i-k);
        });
        if (!inside) { hits.add(id); break; }
      }
    }
    return [...hits];
  };
}

export function buildActiveThreads(cards, activePeopleSet, queryTerms, canonical, { warmCutoff = 0, hotCutoff = 0, live, playerKey = '', presentPeople = null, folded = null, cast = activePeopleSet, lexicon } = {}) {
  const mentions=threadMentions(cast,lexicon);
  const rows = (cards ?? []).filter(c => c.category === 'commitmentChanges' && !['retracted', 'superseded'].includes(c.lifecycleState));
  const active = [];
  for (const record of folded ?? foldThreads(rows)) {
    const title = record.threadTitle || record.title || recordTitle(record);
    const floor = cardMaxFloor(record);
    const { closed, current } = live ? verifiedLiveThread(record, live) : {};
    if (isTerminalThreadState(record.state) || closed) continue;
    const participants = (record.participants ?? []).map(p => canonical(p));
    const pKeys = [...new Set(participants.map(foldName))];
    const personHits = pKeys.filter(pk => activePeopleSet.has(pk)).length;
    const nonPlayerHits = pKeys.filter(pk => pk !== playerKey && activePeopleSet.has(pk)).length;
    const presentNonPlayerHits = presentPeople ? pKeys.filter(pk => pk !== playerKey && presentPeople.has(pk)).length : 0;
    const focusedCastBonus = participants.length <= 5 && (presentNonPlayerHits >= 2 || nonPlayerHits >= 2) ? 4
      : (participants.length <= 5 && presentNonPlayerHits >= 1 ? 2 : 0);
    const blob = foldName(`${title} ${record.content ?? record.description ?? ''}`);
    const strong=pKeys.filter(n=>cast.has(n));
    const weak=mentions([blob,record.immutable_anchor?.origin_text,record.origin?.origin_text,record.origin_text,
      typeof record.origin==='string'?record.origin:'',record.description].map(foldName).join('\n'),new Set(pKeys));
    const focused=strong.length+weak.length>=2 && [...strong,...weak].some(n=>n!==playerKey);
    const intersection=focused && pKeys.length<=5 ? (strong.length>=2?2:1) : 0;
    const topicHits = queryTerms.filter(t => blob.includes(t)).length;
    const isNative = record.memo2Version === 2;
    const isHot = hotCutoff > 0 && floor >= hotCutoff;
    const isRecent = warmCutoff <= 0 || floor >= warmCutoff;
    const dormantSpan = warmCutoff > 0 && floor >= 0 ? warmCutoff - floor : 0;
    // Legacy 1.x commitments were never closed on completion; skip ancient unqueried legacy threads
    if (!isNative && !isRecent && topicHits === 0 && personHits === 0 && !weak.length) continue;
    if (dormantSpan > 200 && topicHits === 0 && presentNonPlayerHits === 0 && !current) continue;
    if (dormantSpan > 400 && topicHits === 0 && !current) continue;
    const recencyBonus = isHot ? 8 : isRecent ? 5 : dormantSpan <= 200 ? 1 : -4;
    const projected = current?.progress ? {
      ...record,
      mutable_progress: {...record.mutable_progress, delta: [current.trigger, current.progress].filter(Boolean).join('；')}
    } : record;
    const threadParts = renderThreadParts(projected, 260);
    const actorScore = playerKey
      ? nonPlayerHits * 4 + presentNonPlayerHits * 2 + (personHits > nonPlayerHits ? 1 : 0) + focusedCastBonus
      : personHits * 3;
    active.push({
      id: record.id,
      title,
      status: threadStateLabel(record.state),
      participants,
      origin: threadParts.origin,
      progress: threadParts.progress,
      history: threadParts.history,
      content: threadParts.content,
      ambiguous: record.ambiguous,
      knownBy: extractKnownBy(record),
      strong, weak, intersection, topicHits,
      targeted: !!current || topicHits>0 || nonPlayerHits>0 || focused && weak.some(n=>n!==playerKey),
      score: actorScore + weak.length + topicHits * 4 + recencyBonus + (current ? 4 : 0),
      floor,
      record,
    });
  }

  return active.sort((a, b) => Number((b.topicHits ?? 0) > 0) - Number((a.topicHits ?? 0) > 0) || b.intersection - a.intersection || b.score - a.score || b.floor - a.floor);
}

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

function buildDiyRecallItems(cards, customModules, activePeopleSet, queryTerms, canonical) {
  const mods = activeModules(customModules ?? []).filter(m => m.inject || m.recallMode === 'always' || m.recallMode === 'search');
  if (!mods.length) return [];
  const modMap = new Map(mods.map(m => [m.id, m]));
  const grouped = new Map();

  for (const card of cards ?? []) {
    const parsed = parseModuleField(card.fieldKey ?? card.field ?? card.key ?? '');
    if (!parsed) continue;
    const mod = modMap.get(parsed.moduleId);
    const fieldDef = mod?.fields?.find(f => f.id === parsed.fieldId);
    if (!mod || !fieldDef) continue;
    const subject = mod.scope === 'global' ? '全局' : canonical(String(card.entity ?? mod.subject ?? '全局').trim());
    const key = `${mod.id}|${fieldDef.id}|${foldName(subject)}`;
    if (!grouped.has(key)) grouped.set(key, { mod, fieldDef, subject, rows: [] });
    grouped.get(key).rows.push(card);
  }

  const out = [];
  for (const g of grouped.values()) {
    const recallMode = g.mod.recallMode ?? (g.mod.inject ? 'always' : 'search');
    const isGlobal = g.mod.scope === 'global' || g.subject === '全局';
    const personActive = isGlobal || activePeopleSet.has(foldName(g.subject));
    const ordered = g.rows.sort((a, b) => cardMaxFloor(a) - cardMaxFloor(b));
    const updateMode = g.fieldDef.updateMode ?? g.mod.updateMode ?? 'overwrite';
    const values = ordered.map(r => narrativeText(factValue(r)).trim()).filter(Boolean);
    if (!values.length) continue;

    let renderedVal;
    if (updateMode === 'evolve') {
      renderedVal = values.join(' \u2192 ');
    } else if (updateMode === 'append') {
      renderedVal = values.join('；');
    } else {
      renderedVal = values.at(-1);
    }

    const blob = foldName(`${g.mod.name} ${g.fieldDef.label} ${g.subject} ${renderedVal}`);
    const queryHit = queryTerms.some(t => blob.includes(t));
    if (recallMode === 'always' && !personActive && !queryHit) continue;
    if (recallMode === 'search' && !queryHit) continue;

    out.push({
      id: ordered.at(-1).id,
      subject: g.subject,
      label: `${g.mod.name}·${g.fieldDef.label}`,
      value: renderedVal,
      latestValue: values.at(-1),
      knownBy: extractKnownBy(ordered.at(-1)),
      priority: (queryHit ? 4 : 0) + (personActive ? 2 : 0),
      record: ordered.at(-1),
    });
  }

  return out.sort((a, b) => b.priority - a.priority);
}

/**
 * Multi-signal weighted scoring for Cold (>100 rounds) and Focus Archive cards.
 * Combines:
 *  1. Owner+Concept Co-occurrence & Auto-discovered Associated Titles (e.g. owner+concept -> archive proper noun)
 *  2. Field-Tier Weights (searchCues 2.4x > title 1.8x > location/entities 1.5x > body 1.0x)
 *  3. IDF High-Frequency Character Damping (prevents 300-floor protagonist explosion)
 *  4. Focus Archive Priority Boost (2.2x)
 *  5. Optional Semantic Vector + Rerank Hybrid Fusion
 */
async function scoreColdAndFocusCandidates({
  coldCards,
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
    const actorList = (card.participants ?? []).map(foldName);
    const blob = foldName([card.title, ...(card.searchCues ?? card.tags ?? []), card.location, card.description].join(' '));
    const fullText = [titleText,cuesText,locText,bodyText,...actorList].join(' ');
    const value = {cuesText,titleText,locText,bodyText,plain,actorList,blob,fullText};
    features.set(card,value);
    return value;
  }
  const personDf = new Map();
  const termDf = new Map();
  const titleCueTermDf = new Map();
  const personEntries = (lexicon?.entries ?? []).filter(e => !e.disabled && e.kind === '人物');
  const personNameSet = new Set(personEntries.flatMap(e => [e.name, ...(e.aliases ?? [])]).map(foldName).filter(n => n.length >= 2));
  const dictEntitySet = new Set(expansion.dictEntityTerms ?? []);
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
    const {cuesText,titleText,locText,bodyText,actorList,fullText} = fields(card);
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
      const inCue = localCue;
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

  // Build canonical name resolver
  const canonMap = new Map();
  for (const e of lexicon.entries ?? []) {
    if (e.disabled) continue;
    const amb = new Set((e.ambiguous ?? []).map(foldName));
    for (const n of [e.name, ...(e.aliases ?? [])]) {
      const k = foldName(n);
      if (!amb.has(k)) canonMap.set(k, e.name);
    }
  }
  const canonical = name => canonMap.get(foldName(name)) ?? name;

  // Clean RPG noise from sceneContext & query before extracting on-stage actors
  const cleanedScene = String(sceneContext??'').split(SCENE_BRANCH).map(part=>stripNonStoryRpgBlocks(part, { stripBilingual: true })).join(SCENE_BRANCH);
  const cleanedFocusQuery = stripNonStoryRpgBlocks(focusQuery, { stripBilingual: true });
  const sceneSignals = extractSceneSignals(cleanedScene, lexicon, dossierPeople, cleanedFocusQuery);
  const historyIntent = memoryHistoryIntent(cleanedFocusQuery) ||
    /\b(?:history of|back then|in the past|used to|what (?:was|were|happened)|previously|how did .+ change)\b/iu.test(cleanedFocusQuery);
  const pendingCast = new Set(sceneSignals.pendingPeople.map(n=>foldName(canonical(n))));

  // Determine on-stage / active people & quarantine casual off-stage mentions BEFORE conceptual expansion!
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
  // Collect all substrings of casual off-stage people (not shared by any active person!) so 2-char bigrams cannot leak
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

  // Build Entity-Concept Graph & Conceptual Query Expansion (casual off-stage mentions quarantined!)
  const view = archiveProjection(vectorAdapter || reranker ? null : indexCache, scopeKey, revision, activeCards, lexicon, playerName, castingOverrides);
  const graph = view.graph ??= buildEntityConceptGraph(activeCards, lexicon);
  const expansion = expandConceptualQuery(cleanedFocusQuery, lexicon, graph, {
    dictResult: preDictHit,
    excludedOwners: casualPeople,
    excludedTerms: excludedCasualTerms,
  });

  // Pronoun / short follow-up carry-over: if the user's message has no explicit entity/title
  // ("他当年是怎么参透的？"), carry over explicitly discussed people & 《titles》 from prior scene.
  const hasPronounRef = /[他她它那这]|刚才|当年|上次|之前|后来/u.test(cleanedFocusQuery);
  if (cleanedScene && hasPronounRef && !(expansion.dictEntityTerms?.length) && !expansion.associatedTitles.length) {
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

  // Anchor Hot/Warm/Cold boundaries to latestSummarizedFloor (fixes F942 vs F860 gap!)
  const storyCards = activeCards.filter(c => !c.isFocusArchive && ['events', 'summaryView'].includes(c.category));
  const latestSummarizedFloor = storyCards.reduce((f, c) => Math.max(f, cardMaxFloor(c)), 0);
  const hotSpan = Math.max(10, Number(settings.hotWindowFloors) || 50);   // ~25 rounds
  const warmSpan = Math.max(hotSpan + 20, Number(settings.warmWindowFloors) || 200); // ~100 rounds
  const hotCutoff = Math.max(0, latestSummarizedFloor - hotSpan + 1);
  const warmCutoff = Math.max(0, latestSummarizedFloor - warmSpan + 1);

  // Carry over newly triggered external/Worldbook non-person topics (`triggeredTopics`, zero 1-turn lag!)
  // and active prior-scene non-person topics (`sceneSignals.sceneTopics`, ONLY when the player's own turn
  // does not specify a concrete non-person topic, preserving anti-echo-chamber isolation on topic pivots!).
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
      isFocus: Boolean(c.isFocusArchive || c.isFocusEvent),
      blob: foldName([c.title, c.location, c.description, ...(c.searchCues ?? [])].join(' ')),
    }));
    const coldEventBlobs = eventMeta.filter(m => m.isFocus || m.maxFloor < warmCutoff).map(m => m.blob);
    const recentEventBlobs = eventMeta.filter(m => !m.isFocus && m.maxFloor >= warmCutoff).map(m => m.blob);
    const maxColdTopicDf = Math.max(4, Math.floor(coldEventBlobs.length * 0.2));
    const hasGroundedColdEvidence = (terms, sourceKind) => {
      if (!coldEventBlobs.length || !terms.length) return false;
      // Filter out ambient current-setting fixtures already covered in Hot/Warm recent events
      // so routine daily turns in the current city/house never spam old cold events!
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
  const hotCandidates = recent.filter(c => c.last >= hotCutoff);
  const compactEvolutionSteps = raw => {
    const list = Array.isArray(raw) ? raw.map(s => String(s ?? '').trim()).filter(Boolean) : [];
    return list.length > 3 ? [list[0], ...list.slice(-2)] : list;
  };
  // --- TIER 2: ACTIVE RELATIONSHIPS (with knownBy!), THREADS, DIY & CLEAN CORE FACTS ---
  const roleAnalysis = view.roles ??= analyzeCharacterAutoRoles(activeCards, {
    dictionary: lexicon,
    castingOverrides,
    preparedEvents: consolidatedEvents,
    playerName,
  });
  const roleWeightOf = keyOrName => roleAnalysis.get(foldName(canonical(keyOrName)))?.weight ?? 2;

  const targets = epistemicTargets(cleanedFocusQuery, lexicon.entries ?? [], canonical, presentPeople, casualPeople);
  const eventById = new Map();
  const eventByClaim = new Map();
  for (const e of deltas) {
    eventById.set(e.id, e);
    if (e.claim_id) eventByClaim.set(e.claim_id, eventByClaim.has(e.claim_id) ? null : e);
  }
  const parentOf = c => c.category === 'events' ? c : c.eventRef ? eventById.get(c.eventRef)
    : c.eventRefs?.length === 1 ? eventById.get(c.eventRefs[0]) : eventByClaim.get(c.claim_id);
  const laterKnownByPerson = new Map();
  for (const c of activeCards) {
    if (c.hidden || c.is_hidden || c.category !== 'awarenessChanges' || String(c.status ?? c.knowledgeStatus).toLowerCase() !== 'known') continue;
    const k = foldName(canonical(c.person ?? c.subject ?? ''));
    if (!k || !eligible.has(k)) continue;
    if (!laterKnownByPerson.has(k)) laterKnownByPerson.set(k, []);
    laterKnownByPerson.get(k).push({card:c,floor:cardMaxFloor(c)});
  }
  const personLexicon = (lexicon.entries ?? []).filter(e => !e.disabled && e.kind === '人物' && e.name);
  const knownPersonKeys = new Set();
  const activePersonForms = new Set([...activePeople]);
  const personFormsList = personLexicon.map(e => {
    const key = foldName(e.name);
    const forms = [e.name, ...(e.aliases ?? [])].map(foldName).filter(s => s.length >= 2);
    for (const f of forms) {
      knownPersonKeys.add(f);
      if (activePeople.has(key) || eligible.has(key)) activePersonForms.add(f);
    }
    return { key, forms };
  }).filter(p => p.key.length >= 2);
  const nonPersonEntityTerms = (lexicon.entries ?? [])
    .filter(e => !e.disabled && e.kind !== '人物' && e.name)
    .flatMap(e => [e.name, ...(e.aliases ?? [])].map(foldName))
    .filter(s => s.length >= 3);
  const laterRelsByPerson = new Map();
  for (const c of activeCards) {
    if (c.hidden || c.is_hidden || c.category !== 'relationshipChanges') continue;
    const aKey = foldName(canonical(String(c.from ?? c.subject ?? '').trim()));
    const bKey = foldName(canonical(String(c.to ?? c.object ?? '').trim()));
    if (!aKey || !bKey) continue;
    const f = cardMaxFloor(c);
    const blob = foldName([c.stage, c.description].filter(Boolean).join(' '));
    for (const [self, peer] of [[aKey, bKey], [bKey, aKey]]) {
      if (!eligible.has(self)) continue;
      if (!laterRelsByPerson.has(self)) laterRelsByPerson.set(self, []);
      laterRelsByPerson.get(self).push({ floor: f, peer, blob, card: c });
    }
  }
  const laterCoPresenceByPerson = new Map();
  for (const ev of deltas) {
    if (ev.hidden || ev.is_hidden || ev.ambiguous || ev.last < 0) continue;
    const pSet = new Set((ev.participants ?? []).map(p => foldName(canonical(p))).filter(Boolean));
    const kSet = new Set(extractKnownBy(ev).map(p => foldName(canonical(p))).filter(Boolean));
    for (const who of eligible) {
      if (!pSet.has(who) || (kSet.size && !kSet.has(who))) continue;
      if (!laterCoPresenceByPerson.has(who)) laterCoPresenceByPerson.set(who, []);
      laterCoPresenceByPerson.get(who).push({ floor: ev.last, participants: pSet, knownBy: kSet, event: ev });
    }
  }
  const peopleInText = (textFold, excludeKey = '') => personFormsList
    .filter(p => p.key !== excludeKey && p.forms.some(f => textFold.includes(f)))
    .map(p => p.key);
  const isContradictedLater = (whoKey, floor, factFold, ref) => {
    const fFold = foldName(factFold);
    const claimId = typeof ref === 'object' ? ref?.claim_id ?? ref?.gap?.claim : ref;
    const knowns = laterKnownByPerson.get(whoKey) ?? [];
    const rels = laterRelsByPerson.get(whoKey) ?? [];
    const coEvents = laterCoPresenceByPerson.get(whoKey) ?? [];
    const claim = claimContent(fFold,whoKey);
    const exactMatch = knowns.some(row => {
      const c = row.card;
      if (row.floor <= floor && c.via !== 'user_confirmed' && c.epistemicStatus !== 'user_asserted') return false;
      if (!targets.compatible(c,ref)) return false;
      if (claimId && c.claim_id) return claimId === c.claim_id;
      const event = parentOf(ref);
      if (event && (c.eventRef === event.id || c.eventRefs?.includes(event.id))) return true;
      row.claim ??= claimContent(narrativeText(c.knowledge ?? c.fact ?? c.content ?? c.description),whoKey);
      row.blob ??= foldName(narrativeText(c.knowledge ?? c.fact ?? c.content ?? c.description));
      return !!claim && !!row.claim && claim === row.claim;
    });
    if (exactMatch) return true;
    if (floor < 0) return false;
    const laterKnownBlobs = () => knowns
      .filter(r => r.floor > floor && targets.compatible(r.card, ref))
      .map(r => (r.blob ??= foldName(narrativeText(r.card.knowledge ?? r.card.fact ?? r.card.content ?? r.card.description))));
    const laterRels = rels.filter(r => r.floor > floor && targets.compatible(r.card, ref));
    const laterCo = coEvents.filter(e => e.floor > floor && targets.compatible(e.event, ref));

    // 1. Fake-death / survival contradiction: resolved once whoKey meets Y alive later
    if (/(?:以为|误以为|认定|深信|确信|坚信|相信).*?(?:已死|身亡|殉职|死于|丧生|遇难)|(?:不知|未知|并不清楚).*?(?:活着|未死|生还|没死|并未死|尚在人世|假死)/u.test(fFold)) {
      const mentionedPeople = peopleInText(fFold, whoKey);
      if (mentionedPeople.some(y =>
        laterCo.some(e => e.participants.has(y) && (!e.knownBy.size || e.knownBy.has(y))) ||
        laterRels.some(r => r.peer === y && !/(?:遗物|死讯|悼念|祭奠|墓)/u.test(r.blob))
      )) return true;
    }
    // 1b. Basic name / girlfriend / adoptive-parent identity superseded by later shared history
    if (/(?:不知|未知)(?:道)?.{1,16}?的(?:姓名|名字|真名)/u.test(fFold)) {
      const mentionedPeople = peopleInText(fFold, whoKey);
      if (mentionedPeople.some(y => laterRels.some(r => r.peer === y) || laterCo.some(e => e.participants.has(y)))) return true;
    }
    if (/(?:女友|女朋友|未婚妻|恋人)(?:正是|是|系)/u.test(fFold)) {
      const others = peopleInText(fFold, whoKey);
      if (others.length >= 2 && others.every(y =>
        laterRels.some(r => r.peer === y || (personFormsList.find(p => p.key === y)?.forms ?? [y]).some(f => r.blob.includes(f)))
      )) return true;
    }
    if (/(?:养父|养母|师父|师门|保守派高层)/u.test(fFold)) {
      const others = peopleInText(fFold, whoKey);
      if (others.length >= 2) {
        const blobs = laterKnownBlobs();
        const allSeenTogether = blobs.some(b => others.every(y =>
          (personFormsList.find(p => p.key === y)?.forms ?? [y]).some(f => b.includes(f)))) ||
          laterCo.some(e => others.every(y => e.participants.has(y)));
        if (allSeenTogether) return true;
      }
    }
    // 2. Existence / acquaintance contradiction ("不知X的存在")
    const existMatch = fFold.match(/(?:不知|未知)(?:道)?(.{2,24}?)的存在/u);
    if (existMatch) {
      const seg = existMatch[1];
      const segPeople = peopleInText(seg, whoKey);
      const segOrgs = nonPersonEntityTerms.filter(t => seg.includes(t));
      if (segPeople.length && segPeople.every(y =>
        laterRels.some(r => r.peer === y) || laterCo.some(e => e.participants.has(y)) ||
        laterKnownBlobs().some(b => personFormsList.find(p => p.key === y)?.forms.some(f => b.includes(f)))
      )) return true;
      if (!segPeople.length && segOrgs.length && segOrgs.every(org =>
        laterRels.some(r => r.blob.includes(org)) || laterKnownBlobs().some(b => b.includes(org))
      )) return true;
    }
    // 3. Disguise / alias / true-identity / ace-card reveal ("不知桐原洋介实为吕树易容顶替", "不知B级空间系王牌正是星野源")
    if (/(?:不知|未知|未识破|未认出|以为|误以为).*?(?:实为|易容|顶替|假扮|伪装|化名|真名|真实身份|王牌正是)/u.test(fFold)) {
      const mentionedPeople = peopleInText(fFold, whoKey);
      const revealRe = /(?:真名|真实身份|识破|坦白|亮明|暴露易容|揭开伪装|获准直呼|破b|b级|空间折跃|瞬移|中枢报备)/u;
      if (mentionedPeople.some(y => {
        const forms = personFormsList.find(p => p.key === y)?.forms ?? [y];
        return laterRels.some(r => r.peer === y && revealRe.test(r.blob)) ||
          laterKnownBlobs().some(b => forms.some(f => b.includes(f)) && revealRe.test(b));
      })) return true;
    }
    // 4. Third-party mutual relationship disclosure ("还不知道星野源已把她的存在告诉了月见里葵")
    if (/(?:把.{1,12}?(?:的存在|的事|关系)?告诉了?|向.{1,12}?坦白了?)/u.test(fFold)) {
      const others = peopleInText(fFold, whoKey);
      if (others.length >= 2) {
        const mutualRe = /(?:情敌|未婚妻|女友|亲密|同床|恋情|过往|共侍|坦白)/u;
        for (const z of others) {
          const rest = others.filter(x => x !== z);
          if (laterRels.some(r => r.peer === z && mutualRe.test(r.blob) &&
            rest.some(x => (personFormsList.find(p => p.key === x)?.forms ?? [x]).some(f => r.blob.includes(f))))) return true;
        }
      }
    }
    // 5. Undercover identity / whereabouts disclosure ("不知X实际潜伏洛城...", "不知实为天罗地网潜伏卧底")
    if (/(?:不知|未知).*?(?:潜伏|卧底)/u.test(fFold)) {
      const others = peopleInText(fFold, whoKey);
      const undercoverRe = /(?:亮明.{0,12}潜伏|坦白.{0,12}潜伏|天罗地网中枢报备)/u;
      if (others.some(y => laterRels.some(r => r.peer === y && undercoverRe.test(r.blob)) ||
        laterKnownBlobs().some(b => undercoverRe.test(b)))) return true;
    }
    return false;
  };

  const epistemicGuards = [];
  const seenGuardKeys = new Set();
  const guardCandidates = activeCards.filter(c => c.category === 'awarenessChanges'
    && ((c.status ?? c.knowledgeStatus) !== 'known' || c.via === 'user_confirmed' || c.epistemicStatus === 'user_asserted'));
  if (targets.terms.size || remote.size) {
    const observers = new Set([...presentPeople,...remote]);
    const typed = new Set();
    for (const g of guardCandidates) {
      const parent = parentOf(g);
      if (parent) typed.add(parent.id+'|'+targets.keyOf(g.person ?? g.subject));
    }
    for (const event of deltas) {
      if (!event.infoGap || event.gap?.resolved || event.hidden || event.is_hidden || event.ambiguous) continue;
      const gap = foldName(event.infoGap);
      for (const who of observers) {
        if (!gap.includes(who) || typed.has(event.id+'|'+who)) continue;
        const person = canonical(who);
        const fact = scopedGap(event.infoGap,person);
        if (!fact || (!remote.has(who) && !targets.match(who,fact,event)?.direct)) continue;
        guardCandidates.push({ ...event, category:'awarenessChanges', eventRef:event.id, id:'gap:'+event.id+'|'+who,
          person, knowledge:fact, status:'explicitly_unaware', derived:true });
      }
    }
  }
  const retainsGuard=(who,clause,card,event=card)=>{
    const isTransient = transientGuard(clause,card,event);
    const matched = targets.match(who,clause,event,card);
    if (matched && !isTransient) return true;
    const ids=card.category==='awarenessChanges' && !card.derived ? [card.thread_id,...(card.thread_ids??[])].filter(Boolean) : [];
    if (ids.length && openThreads.some(t=>ids.includes(t.thread_id??t.id) && targets.compatible(t,card))) return true;
    const text=foldName(clause);
    if (event?.provenance?.linked && openThreads.some(t=>event.provenance.threads.includes(t.thread_id??t.id) &&
        targets.compatible(t,card) && (t.claim_id && t.claim_id===card.claim_id || foldName(t.content).includes(text)))) return true;
    if (isTransient) return false;
    return [...expansion.direct,...expansion.explicitTitleRoots].some(t=>t!==who && !activePeople.has(t) && !knownPersonKeys.has(t) && !commonTerms.has(t) && text.includes(t));
  };
  let expiredGuards=0;
  const positiveGuardQuery = foldName(expansion.cleanQuery).replace(/(?:\b(?:do\s+not|don't|never)\s+mention\b|\b(?:ignore|exclude|except|not|without)\b|别提|不提|不要提|不是|无关)/giu, ' ');
  const positiveGuardTerms = expansion.rareQueryTerms.filter(t => !activePersonForms.has(t) && !commonTerms.has(t)
    && (!/(?:^|\b)(?:do|not|don't|don|never|mention|ignore|exclude|except|without)(?:\b|$)|^(?:别提|不提|不要提|不是|无关)$/iu.test(t) || positiveGuardQuery.includes(t)));
  const guardFloors = new Map(guardCandidates.map(c=>[c,cardMaxFloor(c)]));
  for (const c of guardCandidates.sort((a,b)=>guardFloors.get(b)-guardFloors.get(a))) {
    const status = String(c.status ?? c.knowledgeStatus ?? '').toLowerCase();
    if (c.hidden || c.is_hidden || c.ambiguous) continue;
    const isUserConfirmedKnown = status === 'known' && (c.via === 'user_confirmed' || c.epistemicStatus === 'user_asserted');
    if (!['explicitly_unaware', 'mistaken'].includes(status) && !isUserConfirmedKnown) continue;
    const who = canonical(String(c.person ?? c.subject ?? '').trim());
    const whoKey = foldName(who);
    if (!who || !eligible.has(whoKey)) continue;
    const rawFact = narrativeText(c.knowledge ?? c.fact ?? c.content ?? c.description).trim();
    const event = parentOf(c);
    const floor = cardMaxFloor(c);
    const fact = (c.derived ? rawFact : guardText(c, c.person || c.subject || who, rawFact)).split('\uff1b')
      .map(part => {
        if (isUserConfirmedKnown) return part;
        if (isContradictedLater(whoKey,floor,part,c)) return '';
        if (floor>=warmCutoff || !transientGuard(part,c,event) || retainsGuard(whoKey,part,c,event)) return part;
        expiredGuards++;
        const stable=standingGuard(part);
        return stable && !isContradictedLater(whoKey,floor,stable,c) ? stable : '';
      }).filter(Boolean).join('\uff1b');
    if (!fact || c.resolved) continue;
    const factFold = foldName(fact);
    if (!isUserConfirmedKnown && event && (event.gap?.resolved || !targets.compatible(event,c))) continue;
    const proof = !isUserConfirmedKnown && targets.match(whoKey,fact,event,c);
    const contentHit = positiveGuardTerms.some(t => factFold.includes(t)
      && (!expansion.words.has(t) || [...t].length >= 3 || floor >= warmCutoff || expansion.direct.includes(t) || expansion.dictEntityTerms.includes(t)))
      || expansion.associatedTitles.some(t => factFold.includes(t));
    const topicHit = proof && event?.searchCues?.some(cue=>expansion.rareQueryTerms.some(t=>
      !targets.terms.has(t) && !targets.terms.get(proof.target).some(n=>n.includes(t)) && foldName(cue).includes(t)));
    const importance = c.importanceLevel ?? (isUserConfirmedKnown ? 4 : 3);
    if (!isUserConfirmedKnown && (floor < 0 || (!presentPeople.has(whoKey) && !remote.has(whoKey) && !contentHit))) continue;
    const dedupe = `${whoKey}|${status}|${factFold}`;
    if (seenGuardKeys.has(dedupe)) continue;
    seenGuardKeys.add(dedupe);
    const tag = c.derived ? '信息差' : status === 'mistaken' ? '误以为' : isUserConfirmedKnown ? '已知' : '明确不知情';
    epistemicGuards.push({
      id: c.id,
      card: c,
      text: `${who}（${tag}）：${fact}`,
      floor,
      isUserConfirmed: isUserConfirmedKnown,
      whoKey, event, target:proof?.target, direct:!!proof?.direct, topicHit:!!topicHit, contentHit:!!contentHit,
      queryHit: Number(!!proof || contentHit) + Number(isUserConfirmedKnown),
      importance,
    });
  }
  epistemicGuards.sort((a, b) => Number(b.isUserConfirmed) - Number(a.isUserConfirmed) || Number(b.direct) - Number(a.direct)
    || Number(!!b.target) - Number(!!a.target) || Number(b.topicHit) - Number(a.topicHit)
    || b.queryHit - a.queryHit || Number(remote.has(b.whoKey) && !!b.event?.provenance?.linked)-Number(remote.has(a.whoKey) && !!a.event?.provenance?.linked) || b.floor - a.floor || b.importance - a.importance);
  const retainedIds = retainEvidence(activeCards,[...openThreads,...epistemicGuards.map(g=>g.card)]);
  expansion.player = foldName(canonical(cleanPlayer));
  const sceneFold = foldName(cleanedScene);
  const mentioned = (text,k) => {
    if (k.length < 2) return false;
    for (let i=text.indexOf(k); i>=0; i=text.indexOf(k,i+1)) if (nameMentionAt(text,k,i)) return true;
    return false;
  };
  const relevant = k => k !== expansion.player && (eligible.has(k) || mentioned(sceneFold,k) || expansion.rareQueryTerms.includes(k));
  const relations = buildRelationshipChains(activeCards, eligible, canonical, roleWeightOf, retainedIds);
  const completePair=relations.some(r=>r.relevance===2);
  const allRelChains = relations.filter(r=>{
    if (r.cardIds.some(id=>retainedIds.has(id))) return true;
    if (completePair && r.relevance<2 && !r.pair.some(n=>remote.has(foldName(n))) && !r.pair.some(n=>!eligible.has(foldName(n)) && (mentioned(foldName(cleanedFocusQuery),foldName(n)) || mentioned(sceneFold,foldName(n))))) return false;
    return !expansion.player || r.pair.some(n=>relevant(foldName(n)));
  });
  if (!allRelChains.length && !remote.size && !pendingCast.size) {
    const fallback=relations.find(r=>r.lastFloor>=hotCutoff);
    if (fallback) allRelChains.push(fallback);
  }
  const threadCast=new Set([...presentPeople,...pendingCast,...remote]);
  const allActiveThreads = buildActiveThreads(activeCards, eligible, expansion.rareQueryTerms.filter(t=>t!==expansion.player&&!commonTerms.has(t)), canonical, { warmCutoff, hotCutoff, live, playerKey: expansion.player, presentPeople, folded, cast:threadCast, lexicon });
  if (remote.size || pendingCast.size) {
    const activeTier=r=>r.pair.every(n=>presentPeople.has(foldName(n)))?3:paired(r.pair)?2:r.relevance===2?1:0;
    allRelChains.sort((a,b)=>activeTier(b)-activeTier(a));
    const tier = t => {
      const actors = t.knownBy.map(n=>canonical(n));
      if (paired(actors)) return 2;
      return Number(actors.some(n=>remote.has(foldName(n)) || pendingCast.has(foldName(n))));
    };
    allActiveThreads.sort((a,b)=>Number((b.topicHits ?? 0) > 0) - Number((a.topicHits ?? 0) > 0) || b.intersection-a.intersection || tier(b)-tier(a));
  }
  const pairSupport=t=>allRelChains.filter(r=>r.relevance>=2 && r.pair.every(n=>t.strong.includes(foldName(n)) || t.weak.includes(foldName(n))))
    .reduce((n,r)=>Math.max(n,r.cardIds.length),0);
  for (const t of allActiveThreads) t.support=pairSupport(t);
  allActiveThreads.sort((a,b)=>Number((b.topicHits ?? 0) > 0) - Number((a.topicHits ?? 0) > 0) || b.intersection-a.intersection || (a.intersection?b.support-a.support || (b.record.salience??0)-(a.record.salience??0):0));
  const loops = [...live.pending.values(), ...allActiveThreads];
  const allDiyItems = buildDiyRecallItems(activeCards, customModules, activePeople, expansion.rareQueryTerms, canonical);

  // Clean legacy core facts for active people (scaled & sorted by 5-tier role weight!)
  const queryFold = foldName(cleanedFocusQuery);
  const factCardsByPerson = new Map();
  const casualDeferredDecisions = [];
  for (const c of activeCards) {
    if (c.category !== 'entityFactChanges' || c.customModuleId) continue;
    for (const subj of characterRecordSubjects(c)) {
      const canon = canonical(subj);
      const key = foldName(canon);
      if (!eligible.has(key)) {
        if (casualPeople.has(key) && casualDeferredDecisions.length < 8) {
          casualDeferredDecisions.push({
            id: c.id,
            title: recordTitle(c),
            category: 'entityFactChanges',
            reason: '人物预算暂缓',
            status: 'budget',
            detail: 'casual_mention_cap',
          });
        }
        continue;
      }
      if (!factCardsByPerson.has(canon)) factCardsByPerson.set(canon, []);
      factCardsByPerson.get(canon).push(c);
    }
  }
  const recentLocByPerson = new Map();
  for (const e of recent) {
    const loc = foldName(String(e.location ?? '').trim());
    if (loc.length < 2) continue;
    for (const p of e.participants ?? []) {
      const pk = foldName(canonical(p));
      if (!pk) continue;
      if (!recentLocByPerson.has(pk)) recentLocByPerson.set(pk, []);
      recentLocByPerson.get(pk).push(loc);
    }
  }
  const GENERIC_LOC_BIGRAMS = new Set(['学校','高中','中学','大学','木屋','本宅','宅邸','公寓','单间','平房','别墅','一楼','二楼','三楼','客厅','卧室','书房','厨房','浴室','房间','教室','医院','车站','街头','巷口','走廊','院子','半年','租约','日间','晚间','就读','旁听','居住','常驻','斜对','对门','校外','原有','附近','一带','外围','地下','基地','仓库']);
  const allCharFacts = [];
  const delivered = live.tick !== null && deliveredState === readLiveState(liveChat?.[live.tick]);
  for (const f of live.facts) {
    const name = canonical(f.entity);
    if (!factCardsByPerson.has(name)) factCardsByPerson.set(name, []);
  }
  for (const [subject, fCards] of factCardsByPerson.entries()) {
    const key = foldName(subject);
    const rWeight = roleWeightOf(key);
    const explicitlyQueried = mentioned(queryFold,key);
    // Mob (龙套, weight 1) never consumes standing core-fact budget unless explicitly queried
    if (rWeight <= 1 && !remote.has(key) && !pendingCast.has(key) && !presentPeople.has(key) && !explicitlyQueried && !live.facts.some(f=>canonical(f.entity) === subject)) continue;
    const factLimit = Infinity;
    const liveFacts = live.facts.filter(f => foldName(canonical(f.entity)) === key);
    const cleaned = cleanLegacyCharacterFacts(fCards, { projection: true, query: cleanedFocusQuery, limit: factLimit, asOf: live.asOf, liveFacts, excludeLive: delivered, includeHistorical: explicitlyQueried && historyIntent, retainedIds });
    const recentLocs = recentLocByPerson.get(key) ?? [];
    if (recentLocs.length >= 3) {
      const stateBlob = cleaned.filter(f => !f.historical && f.key === 'K_STATE').map(f => foldName(f.value)).join(' ');
      const activeLocBlob = recentLocs.join(' ') + ' ' + stateBlob;
      for (const f of cleaned) {
        if (f.historical || f.live || f.key !== 'K_LOC' || latestSummarizedFloor - f.floor <= Math.max(250, warmSpan)) continue;
        const primaryClause = foldName(String(f.value ?? '').split(/[；;。！？\n]/u)[0] ?? '').replace(/[^\p{Script=Han}a-z0-9]/gu, '');
        const placeBigrams = [];
        for (let i = 0; i <= primaryClause.length - 2; i++) {
          const bg = primaryClause.slice(i, i + 2);
          if (!GENERIC_LOC_BIGRAMS.has(bg)) placeBigrams.push(bg);
        }
        if (placeBigrams.length >= 2 && !placeBigrams.some(bg => activeLocBlob.includes(bg))) {
          f.historical = true;
        }
      }
    }
    if (cleaned.length) {
      allCharFacts.push({
        subject,
        facts: cleaned,
        retrospective: explicitlyQueried && historyIntent,
        explicitlyQueried,
        isPresent: presentPeople.has(key),
        triggered: remote.has(key) || pendingCast.has(key),
        focused: explicitlyQueried || key === expansion.player,
        roleWeight: rWeight,
      });
    }
  }
  allCharFacts.sort((a, b) => Number(b.isPresent) - Number(a.isPresent) || Number(b.focused) - Number(a.focused) || b.roleWeight - a.roleWeight);

  const chosenRels = [], chosenThreads = [], chosenDiy = [], chosenFacts = [], chosenGuards = [];
  const activeRejected = [];
  const crowd = Math.max(1, presentPeople.size + remote.size);
  const factor = Math.max(1, allCharFacts.filter(r=>r.isPresent || r.triggered).length);
  const factRows = [], pastRows=[];
  for (const row of allCharFacts) {
    const latest = new Map();
    for (const fact of row.facts) {
      const previous = latest.get(fact.label);
      if (!previous || previous.floor < fact.floor) latest.set(fact.label,fact);
    }
    const ranked = row.facts.map(f => {
      const dated = f.historical && f.key === 'K_ID' && latest.get(f.label) === f;
      const primary = (row.isPresent || row.triggered) && (!f.historical || dated);
      const rank = f.historical ? (dated ? 1 : 3) : row.isPresent || row.triggered ? 0 : 2;
      return {subject:row.subject, facts:[f], primary, rank, focused:row.focused, triggered:row.triggered};
    });
    ranked.sort((a,b)=>a.rank-b.rank);
    ranked.forEach((r,index)=>{
      const f=r.facts[0];
      if (!f.historical) factRows.push({...r,index});
      else if (row.retrospective || f.queried || f.evidenceOnly && row.focused || r.rank===1 && row.focused) {
        const valFold = foldName(f.value ?? '');
        const topicMatched = Boolean(f.queried || expansion.rareQueryTerms.some(t =>
          t.length >= 2 && !activePeople.has(t) && !knownPersonKeys.has(t) && !commonTerms.has(t) && valFold.includes(t)));
        pastRows.push({...r,index,retrospective:row.retrospective,topicMatched,priority:topicMatched?5:row.retrospective && !f.evidenceOnly?(f.queried?4:3):r.rank===1?2:f.evidenceOnly?1:0});
      }
    });
  }
  factRows.sort((a,b)=>a.rank-b.rank || a.index-b.index || Number(b.triggered)-Number(a.triggered));
  const coldCoactorOnly = g => g.floor < warmCutoff && !g.contentHit && !g.topicHit && !g.isUserConfirmed && (!g.target || presentPeople.has(g.target));
  const coldOffstagePairCounts = new Map();
  const coldActorCounts = new Map();
  const guardCountByActor = new Map();
  const prioritizedGuards = [], passiveFirst = [], passiveSecond = [];
  for (const g of epistemicGuards) {
    const count = guardCountByActor.get(g.whoKey) ?? 0;
    let allowPriority = (!coldCoactorOnly(g) && (g.target || g.queryHit)) || g.isUserConfirmed || (!count && remote.has(g.whoKey));
    if (allowPriority && g.floor < warmCutoff && !g.isUserConfirmed) {
      const actorColdUsed = coldActorCounts.get(g.whoKey) ?? 0;
      if (actorColdUsed >= 3) allowPriority = false;
      else if (!g.contentHit && !g.topicHit && g.target && !presentPeople.has(g.target)) {
        const pairKey = `${g.whoKey}|${g.target}`;
        const used = coldOffstagePairCounts.get(pairKey) ?? 0;
        if (used >= 2) allowPriority = false;
        else coldOffstagePairCounts.set(pairKey, used + 1);
      }
      if (allowPriority) coldActorCounts.set(g.whoKey, actorColdUsed + 1);
    }
    if (allowPriority) {
      prioritizedGuards.push(g);
      guardCountByActor.set(g.whoKey, count + 1);
    } else if (count === 0) {
      passiveFirst.push(g);
      guardCountByActor.set(g.whoKey, 1);
    } else if (count === 1) {
      passiveSecond.push(g);
      guardCountByActor.set(g.whoKey, 2);
    }
  }
  const passiveGuardCap = Math.max(4, Math.min(6, crowd + 2));
  const passiveOrdered = [...passiveFirst, ...passiveSecond];
  const guardRows = [...prioritizedGuards, ...passiveOrdered.slice(0, Math.max(0, passiveGuardCap - prioritizedGuards.length))];
  const guardTier=g=>g.target || g.queryHit || g.isUserConfirmed ? 3 :
    presentPeople.has(g.whoKey) && g.floor>=hotCutoff ? 2 : remote.has(g.whoKey) ? 1 : 0;
  if (remote.size) guardRows.sort((a,b)=>guardTier(b)-guardTier(a));
  pairGuardClues(guardRows,allActiveThreads,settings.personaEnabled===false?[]:allCharFacts,deltas,activeCards,canonical,lexicon,view,r=>renderThreadParts(r,260));
  const pairedFacts = new Set(guardRows.filter(g=>g.clue?.kind==='fact').map(g=>g.clue.id));
  if (pairedFacts.size) factRows.sort((a,b)=>Number(pairedFacts.has(b.facts[0].source_ref))-Number(pairedFacts.has(a.facts[0].source_ref)));
  const pairedThreads=new Set(guardRows.filter(g=>g.clue?.kind==='thread').map(g=>g.clue.id));
  const threadRows=allActiveThreads.filter(t=>t.targeted || pairedThreads.has(t.id) ||
    t.knownBy.some(n=>relevant(foldName(canonical(n)))));
  if (!threadRows.length) threadRows.push(...allActiveThreads.filter(t=>t.floor>=hotCutoff));
  const passive = g=>(coldCoactorOnly(g) || !g.target && !g.queryHit) && !g.isUserConfirmed && !remote.has(g.whoKey);
  const guardPassiveBudget = Math.max(280, Math.floor(activeStateBudget * 0.25));
  const lanes = [
    ['guards',guardRows,chosenGuards,1,g=>g.text],
    ['threads',threadRows.length?threadRows:allActiveThreads,chosenThreads,1,t=>[t.title,t.content,...t.participants,...t.knownBy].join(' ')],
    ['relationships',allRelChains,chosenRels,1,r=>[...r.pair,r.chain,r.latest,...r.knownBy].join(' ')],
    ['facts',settings.personaEnabled===false?[]:factRows,chosenFacts,factor,row=>row.subject+' '+row.facts[0].label+' '+row.facts[0].value],
    ['diy',allDiyItems,chosenDiy,1,d=>[d.subject,d.label,d.value].join(' ')]
  ];
  const pending = lanes.map(([kind,rows,picked,weight,format])=>{
    const overhead = kind==='guards'?2:kind==='facts'?7:16;
    const queue = rows.map(item=>{
      if (kind==='relationships') {
        const versions=relationshipVersions(item).map(v=>({item:v,cost:estimateUnits(format(v))+overhead}));
        return {item,cost:Math.min(...versions.map(v=>v.cost)),versions};
      }
      const fullCost = estimateUnits(format(item))+overhead;
      if (kind!=='diy' || item.latestValue===item.value) return {item,cost:fullCost};
      const latest = {...item,value:item.latestValue};
      return {item:latest,cost:estimateUnits(format(latest))+overhead,full:item,fullCost};
    });
    return {kind,queue,picked,weight,accepted:[],minimum:queue.reduce((m,x)=>Math.min(m,x.cost),Infinity)};
  }).filter(l=>l.queue.length);
  const packFacts = () => {
    const bucket = pending.find(l=>l.kind==='facts');
    if (!bucket) return;
    chosenFacts.length = 0;
    const groups = new Map();
    for (const {item} of bucket.accepted) {
      if (!groups.has(item.subject)) {
        const row = {subject:item.subject,facts:[]};
        groups.set(item.subject,row);
        chosenFacts.push(row);
      }
      groups.get(item.subject).facts.push(item.facts[0]);
    }
  };
  const activeCost = () => {
    packFacts();
    return sectionUnits({relationships:chosenRels,diyItems:chosenDiy,characterFacts:chosenFacts,
      epistemicGuards:chosenGuards,activeThreads:chosenThreads});
  };
  let activeUsed = 0;
  let passiveGuardUsed = 0;
  let threadsUsed = 0;
  const threadSoftCap = Math.max(850, Math.floor(activeStateBudget * 0.45));
  const buddy = clue => {
    if (!clue || clue.kind==='event') return;
    const lane=pending.find(l=>l.kind===(clue.kind==='thread'?'threads':'facts'));
    const index=lane?.queue.findIndex(e=>(e.item.id??e.item.facts?.[0].source_ref)===clue.id);
    if (index>=0) return {lane,index,cost:lane.queue[index].cost};
  };
  const linked = item=>chosenGuards.some(g=>g.clue &&
    (g.clue.kind==='thread' && g.clue.id===item.id ||
      g.clue.kind==='fact' && item.facts?.some(f=>f.source_ref===g.clue.id)));
  const accept = (lane,available) => {
    if (available<lane.minimum) return false;
    if (lane.kind==='relationships' && lane.queue[0]?.cost>available) return false;
    const i = lane.queue.findIndex(e=>{
      if (e.cost>available) return false;
      if (lane.kind==='guards' && e.cost+(buddy(e.item.clue)?.cost??0)>available) return false;
      if (lane.kind==='guards' && passive(e.item)) {
        return lane.accepted.length===0 || remote.size && guardTier(e.item)===2 || passiveGuardUsed + e.cost <= guardPassiveBudget;
      }
      if (lane.kind==='threads') {
        const urgent = (e.item.topicHits ?? 0) > 0 || pairedThreads.has(e.item.id);
        if (!urgent && (lane.accepted.length >= 6 || threadsUsed + e.cost > threadSoftCap)) return false;
        if (lane.accepted.length >= 8) return false;
      }
      return true;
    });
    if (i<0) return false;
    const [next] = lane.queue.splice(i,1);
    const entry = next.versions ? {...next.versions.find(v=>v.cost<=available),original:next} : next.fullCost<=available ? {item:next.full,cost:next.fullCost} : next;
    const companion=lane.kind==='guards' && buddy(entry.item.clue);
    if (companion) {
      const {lane:other,index}=companion;
      const [peer]=other.queue.splice(index,1);
      other.accepted.push(peer);
      if (other.kind==='threads') { other.picked.push(peer.item); threadsUsed+=peer.cost; }
      activeUsed+=peer.cost;
    }
    lane.accepted.push(entry);
    if (lane.kind==='guards' && passive(entry.item)) passiveGuardUsed += entry.cost;
    if (lane.kind==='threads') threadsUsed += entry.cost;
    if (lane.kind!=='facts') lane.picked.push(entry.item);
    activeUsed += entry.cost;
    return true;
  };
  for (const [i,lane] of pending.entries()) {
    const reserve = pending.slice(i+1).reduce((n,v)=>n+v.minimum,0);
    accept(lane,activeStateBudget-activeUsed-reserve);
  }
  const fill = () => {
    let any = false, added;
    do {
      added = false;
      for (const lane of pending) {
        for (let i=0;i<lane.weight;i++) {
          if (!accept(lane,activeStateBudget-activeUsed)) break;
          any = added = true;
        }
      }
    } while (added);
    return any;
  };
  fill();
  activeUsed = activeCost();
  if (activeUsed<activeStateBudget && fill()) activeUsed = activeCost();
  while (activeUsed>activeStateBudget) {
    const candidates = pending.filter(l=>l.accepted.length && !linked(l.accepted.at(-1).item));
    const lane = candidates.sort((a,b)=>Number(b.accepted.length>1)-Number(a.accepted.length>1) ||
      b.accepted.length/b.weight-a.accepted.length/a.weight)[0];
    if (!lane) break;
    const removed=lane.accepted.pop();
    lane.queue.unshift(removed.original??removed);
    if (lane.kind!=='facts') lane.picked.pop();
    activeUsed = activeCost();
  }
  chosenThreads.sort((a,b)=>allActiveThreads.indexOf(a)-allActiveThreads.indexOf(b));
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
      location:String(c.location ?? '').trim(), participants:c.participants ?? [],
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
  const renderWarm = members => {
    const groups = [];
    for (const c of [...members].sort((a, b) => a.first - b.first || a.last - b.last)) {
      let g = groups.at(-1);
      if (!g || g.batchId !== c.batchId || g.end + 1 < c.first) {
        g = { batchId: c.batchId, end: c.last, beats: [] };
        groups.push(g);
      }
      g.end = Math.max(g.end, c.last);
      g.beats.push(c);
    }
    const seen=new Set();
    return groups.map(({ batchId, beats }) => {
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

  // --- TIER 3 & PRIORITY 0: COLD MULTI-SIGNAL WEIGHTED RECALL + FOCUS ARCHIVES ---
  if (!view.cold || view.cutoff !== warmCutoff) {
    view.cold = consolidateEvolvingEvents(older, { includeFocus: false, lazySummary:true });
    view.cutoff = warmCutoff;
  }
  const coldPool = [
    ...view.cold,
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
  expansion.reunion = reunionAnchors(coldEvents,recent,{present:presentPeople,pending:pendingCast,remote,
    pairs:triggeredPairs,player:expansion.player,canonical,starred:c=>isCardStarred(c,starredFloorSet)});
  const { focusHits, coldHits, trace: onlineTrace } = await scoreColdAndFocusCandidates({
    coldCards: coldPool,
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

  const factLane = pending.find(l=>l.kind==='facts');
  const freeFocus = Math.max(0,focusBudget-focusUsed);
  const ceiling=activeStateBudget+Math.min(freeFocus,activeStateBudget);
  if (factLane && freeFocus && activeStateBudget) {
    const before = factLane.accepted.length;
    const candidates = factLane.queue.slice()
      .sort((a,b)=>Number(b.item.primary)-Number(a.item.primary)||Number(b.item.focused)-Number(a.item.focused));
    for (const entry of candidates) {
      if (activeUsed + entry.cost > ceiling) continue;
      activeUsed += entry.cost;
      factLane.accepted.push(entry);
    }
    if (factLane.accepted.length > before) {
      activeUsed = activeCost();
      while (activeUsed > ceiling && factLane.accepted.length > before) {
        factLane.accepted.pop();
        activeUsed = activeCost();
      }
      const added = new Set(factLane.accepted.slice(before));
      factLane.queue = factLane.queue.filter(e=>!added.has(e));
    }
  }
  const relLane = pending.find(l=>l.kind==='relationships');
  if (relLane && freeFocus && activeStateBudget) {
    for (const entry of relLane.queue.slice()) {
      const pair=entry.item.pair;
      if (!paired(pair) && !pair.every(n=>presentPeople.has(foldName(n)) || pendingCast.has(foldName(n)))) break;
      let packed=false;
      for (const version of entry.versions) {
        if (activeUsed+version.cost>ceiling) continue;
        chosenRels.push(version.item);
        const used=activeCost();
        if (used<=ceiling) { activeUsed=used; packed=true; break; }
        chosenRels.pop();
      }
      if (!packed) break;
      relLane.queue.splice(relLane.queue.indexOf(entry),1);
    }
  }
  const historyBudget=Math.floor(activeStateBudget/10);
  const currentCost=activeUsed;
  let historyCount=0;
  if (historyBudget && settings.personaEnabled!==false) {
    const ceilingPast=Math.min(ceiling,currentCost+historyBudget);
    const eligiblePast=pastRows.filter(item => item.retrospective || item.topicMatched || pairedFacts.has(item.facts[0].source_ref));
    for (const item of eligiblePast.sort((a,b)=>b.priority-a.priority||a.index-b.index)) {
      if (historyCount>=4) break;
      const prior=chosenFacts.find(p=>p.subject===item.subject);
      if (!prior && !item.focused) continue;
      const row=prior??{subject:item.subject,facts:[]};
      if (!prior) chosenFacts.push(row);
      row.facts.push(item.facts[0]);
      const used=sectionUnits({relationships:chosenRels,diyItems:chosenDiy,characterFacts:chosenFacts,
        epistemicGuards:chosenGuards,activeThreads:chosenThreads});
      if (used>ceilingPast) {
        row.facts.pop();
        if (!prior) chosenFacts.pop();
      } else {
        activeUsed=used;
        historyCount++;
      }
    }
  }
  const historyUsed=activeUsed-currentCost;
  const focusLoan = Math.max(0,activeUsed-activeStateBudget);
  for (const lane of pending) {
    if (lane.queue.length) activeRejected.push({lane:lane.kind,count:lane.queue.length,reason:'budget'});
  }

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
    covered.add(item.id);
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
    if (covered.has(c.id)) continue;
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
      const slot=Math.min(remaining,Math.max(share,slotBudget));
      const item={...eventItem(beat,slot,true),...base,id:c.id,card:c,evolutionSteps:[]};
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
        knownBy:extractKnownBy(c),infoGap:visibleGap(c)});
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
