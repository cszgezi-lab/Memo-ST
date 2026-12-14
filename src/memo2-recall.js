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

import { tokenizeChinese, retrieveMemories } from './retrieval.js';
import { estimateUnits } from './utils.js';
import { buildDictionary, dictionaryQuery } from './product-dictionary.js';
import { sourceFloors, narrativeText, recordTitle } from './product-narrative.js';
import { extractSceneSignals, classifyPersonIntent } from './product-recall-packing.js';
import { characterRecordSubjects, factValue } from './product-person-profiles.js';
import { foldName } from './persona-identity.js';
import { memoryHistoryIntent } from './memory-current-state.js';
import { parseModuleField, activeModules } from './product-custom-modules.js';
import { renderRecallYaml, stripProvenanceFloors } from './memo2-yaml.js';
import {
  cleanLegacyCharacterFacts,
  consolidateEvolvingEvents,
  extractKnownBy,
  extractInfoGap,
  isTerminalThreadState,
  synthesizeLegacyMacroWindows,
  threadStateLabel,
} from './memo2-schema.js';
import { stripNonStoryRpgBlocks } from './memo2-summary.js';
import { resolveStarredFloors, isCardStarred } from './product-starred-floors.js';
import { buildEventDirectory, selectColdDirectoryForRecall } from './memo2-directory.js';
import { snipeRawFloorDetails } from './memo2-raw-sniper.js';
import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';

/**
 * Cross-genre universal Chinese conceptual synonym clusters (Sci-Fi, Fantasy,
 * Modern Detective/Workplace, Martial/Historical, Romance/Drama) for offline
 * semantic expansion without any story-specific hardcoding.
 */
const CONCEPT_CLUSTERS = Object.freeze([
  ['功法', '心法', '秘籍', '剑法', '剑术', '武学', '术法', '口诀', '修行', '修炼', '内功', '招式', '法门', '魔法', '法术', '咒语', '禁术', '异能', '技能', '传授'],
  ['武器', '法器', '兵器', '短刀', '长剑', '佩剑', '名刀', '太刀', '枪械', '匕首', '符箓', '法宝', '装备', '护具', '圣遗物', '遗物', '信物', '钥匙', '物件'],
  ['丹药', '药剂', '魔药', '药水', '草药', '伤势', '疗伤', '治疗', '解毒', '中毒', '恢复', '补药', '手术', '诊断'],
  ['通讯', '短信', '电话', '手机', '电报', '联络', '联系', '消息', '传讯', '发信', '留言', '邮件', '号码', '暗号', '频道'],
  ['钱财', '资金', '账款', '欠款', '经费', '悬赏', '赏金', '赎金', '支票', '报酬', '酬劳', '财产', '赃款', '费用', '债务', '账本', '合同', '投资'],
  ['秘密', '真相', '隐瞒', '骗局', '伪装', '卧底', '身世', '真名', '来历', '暗线', '内情', '底细', '身份', '机密', '背叛', '阴谋'],
  ['约定', '承诺', '契约', '委托', '交易', '合作', '同盟', '条件', '要求', '誓言', '赌约', '计划', '安排', '协议', '谈判', '托付'],
  ['家族', '宗门', '家主', '族人', '家规', '门派', '世家', '继承', '家传', '执事', '组织', '势力', '公司', '集团', '阵营', '公会', '帮派'],
  ['学校', '学院', '教室', '班主任', '转学', '考试', '社团', '同学', '学姐', '学妹', '导师', '教授', '学生'],
  ['葬礼', '安葬', '墓地', '坟墓', '祭拜', '遗物', '父母', '遗体', '骨灰', '遗嘱', '逝世'],
  ['绑架', '刺杀', '袭击', '埋伏', '劫匪', '绑匪', '暗杀', '通缉', '围剿', '追杀', '冲突', '交手', '对峙', '案件', '凶手', '嫌疑'],
  ['情报', '档案', '资料', '调查', '密报', '线索', '探查', '监视', '追踪', '据点', '线人', '证据', '监控', '证词', '报告'],
  ['感情', '告白', '婚约', '亲密', '坦白', '吃醋', '约会', '同居', '关系', '信任', '依赖', '疏远', '分手', '求婚'],
  ['遗迹', '秘境', '禁地', '封印', '阵法', '结界', '异变', '觉醒', '实验室', '基地', '飞船', '芯片', '义体', '系统', '数据库', '黑客', '代码', '能源'],
]);

const TERM_TO_CLUSTERS = new Map();
for (const [idx, cluster] of CONCEPT_CLUSTERS.entries()) {
  for (const term of cluster) {
    if (!TERM_TO_CLUSTERS.has(term)) TERM_TO_CLUSTERS.set(term, []);
    TERM_TO_CLUSTERS.get(term).push(idx);
  }
}

const BOOK_TITLE_RE = /《([^《》]{2,24})》/gu;
const POSSESSIVE_CONCEPT_RE = /([\u4e00-\u9fff]{2,8})(?:家|氏|门|派|族)?(?:的|之|里|那边的?)([\u4e00-\u9fff]{2,8})/gu;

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

// Universal narrative transition verbs/nouns (origin, transfer, handover, reveal, conflict, agreement)
// Applicable across every genre: sci-fi, fantasy, detective, modern, historical, martial arts.
const FACTUAL_ANCHOR_RE = /(?:传授|亲授|交付|交出|移交|交还|赠予|赐下|托付|委托|接手|保管|转交|夺取|窃取|交换|交易|定约|立约|立下|约定|协议|签署|合作|挑明|揭露|坦白|查明|发现|拆穿|隐瞒|背叛|交锋|对峙|博弈|试探|谈判|密议|密谈|救下|制服|抓获|逮捕|审讯|逼迫|拒绝|答应|点破|指点|继承|遗留|真相|身世|秘密|来历|起源|出处|核查|调换|伪造|潜入|接头)/u;

function titleFamilyRoot(title) {
  return String(title ?? '').split(/[·・:：\-—]/u)[0].trim();
}

// Content-fingerprinted LRU cache (size 4) so `.filter()` copies still hit cache!
const graphLru = new Map();

/**
 * Automatically build an archive-level Entity <-> Concept / Proper-Title graph
 * plus earliest origin floors for every proper title & entity (zero story hardcoding).
 */
export function buildEntityConceptGraph(cards, lexicon) {
  const arr = Array.isArray(cards) ? cards : [];
  const lexLen = lexicon?.entries?.length ?? 0;
  const cacheKey = `${arr.length}|${arr[0]?.id ?? ''}|${arr.at(-1)?.id ?? ''}|${lexLen}`;
  if (graphLru.has(cacheKey)) return graphLru.get(cacheKey);
  const ownerToTitles = new Map();
  const ownerToCues = new Map();
  const ownerAliases = new Map();
  const titleToClusters = new Map();
  const entityOriginFloor = new Map();

  // Map clan/surname roots & full names from dictionary
  const nonPersonDictTerms = [];
  for (const entry of lexicon?.entries ?? []) {
    if (entry.disabled) continue;
    const canon = foldName(entry.name);
    if (entry.kind && entry.kind !== '人物' && canon.length >= 2) {
      nonPersonDictTerms.push(canon);
    }
    const roots = new Set([canon]);
    for (const a of entry.aliases ?? []) if (a.length >= 2) roots.add(foldName(a));
    // Add 2-char family/clan prefix for 3-4 char East Asian names (e.g. 欧阳明月 -> 欧阳, 欧阳家)
    if (/^[\u4e00-\u9fff]{3,4}$/u.test(entry.name)) {
      const prefix2 = foldName(entry.name.slice(0, 2));
      roots.add(prefix2);
      roots.add(`${prefix2}家`);
    }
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
    if (!card || card.category === 'awarenessChanges') continue;
    const blob = `${card.title ?? ''} ${card.description ?? ''} ${(card.searchCues ?? card.tags ?? []).join(' ')}`;
    if (!blob.trim()) continue;
    const cardFloor = cardMinFloor(card);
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

    // Tag each discovered 《Title》 with the concept clusters present in its card context
    if (titles.length) {
      const cardFold = foldName(blob);
      const cardClusters = new Set();
      for (const [term, cids] of TERM_TO_CLUSTERS.entries()) {
        if (cardFold.includes(term)) for (const cid of cids) cardClusters.add(cid);
      }
      if (cardClusters.size) {
        for (const title of titles) {
          let set = titleToClusters.get(title);
          if (!set) { set = new Set(); titleToClusters.set(title, set); }
          for (const cid of cardClusters) set.add(cid);
        }
      }
    }

    // Associate discovered titles & cues with participants and 2-char clan prefixes in the card
    const actors = new Set([
      ...(card.participants ?? []),
      card.entity, card.subject, card.from, card.to,
    ].filter(Boolean).map(s => foldName(String(s).trim())));
    for (const actor of [...actors]) {
      if (/^[\u4e00-\u9fff]{3,4}$/u.test(actor)) actors.add(actor.slice(0, 2));
      if (actor.endsWith('家') && actor.length >= 3) actors.add(actor.slice(0, -1));
    }
    // Also detect explicit clan mentions "XX家" in text
    for (const m of blob.matchAll(/([\u4e00-\u9fff]{2,3})家/gu)) {
      const root = foldName(m[1]);
      actors.add(root);
      actors.add(`${root}家`);
    }

    for (const actor of actors) {
      for (const title of titles) addToMap(ownerToTitles, actor, title);
      for (const cue of cues) {
        if (cue !== actor) addToMap(ownerToCues, actor, cue);
      }
    }
  }

  const graph = { ownerToTitles, ownerToCues, ownerAliases, titleToClusters, entityOriginFloor };
  graphLru.set(cacheKey, graph);
  if (graphLru.size > 4) graphLru.delete(graphLru.keys().next().value);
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
export function expandConceptualQuery(query, lexicon, graph, { excludedOwners = new Set(), excludedTerms = new Set() } = {}) {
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

  // 1. Detect concept terms directly present in query
  for (const [term, clusterIds] of TERM_TO_CLUSTERS.entries()) {
    if (folded.includes(term)) {
      for (const cid of clusterIds) {
        conceptClusterIds.add(cid);
        for (const syn of CONCEPT_CLUSTERS[cid]) conceptTerms.add(syn);
      }
    }
  }

  // 2. Detect possessive / owner-concept phrases: "XX家的功法", "XX公司的协议", "XX留下的遗物"
  for (const m of cleanQuery.matchAll(POSSESSIVE_CONCEPT_RE)) {
    const rawOwner = foldName(m[1].replace(/家$/u, ''));
    const rawConcept = foldName(m[2].replace(/(?:是怎么.*|是什么.*|如何.*|怎样.*|在哪.*|有哪.*|到底.*|究竟.*|吗|呢|呀|啊)$/u, ''));
    if (rawOwner.length < 2 || !rawConcept || STOP_QUERY_WORDS.has(rawOwner) || isExcludedOwner(rawOwner)) continue;
    ownerAnchors.add(rawOwner);
    const expandedOwners = new Set([rawOwner, `${rawOwner}家`]);
    for (const canon of graph.ownerAliases.get(rawOwner) ?? []) expandedOwners.add(canon);

    const matchedCids = new Set();
    for (const [term, cids] of TERM_TO_CLUSTERS.entries()) {
      if (rawConcept.includes(term) || term.includes(rawConcept)) {
        for (const cid of cids) matchedCids.add(cid);
      }
    }
    const pairTerms = new Set([rawConcept]);
    for (const cid of matchedCids) {
      conceptClusterIds.add(cid);
      for (const syn of CONCEPT_CLUSTERS[cid]) {
        conceptTerms.add(syn);
        pairTerms.add(syn);
      }
    }
    ownerConceptPairs.push({
      rawOwner,
      owners: [...expandedOwners],
      rawConcept,
      conceptTerms: [...pairTerms],
    });
  }

  // 3. Also harvest dictionary-matched owners (SKIP casual off-stage people!)
  const dictHit = dictionaryQuery(cleanQuery, lexicon, { expandTopics: false });
  const dictEntityTerms = new Set();
  for (const term of dictHit.terms ?? []) {
    const root = foldName(term.name);
    if (isExcludedOwner(root)) continue;
    dictEntityTerms.add(root);
    ownerAnchors.add(root);
    if (/^[\u4e00-\u9fff]{3,4}$/u.test(root)) {
      const prefix2 = root.slice(0, 2);
      if (!isExcludedOwner(prefix2)) ownerAnchors.add(prefix2);
    }
  }
  for (const m of cleanQuery.matchAll(/([\u4e00-\u9fff]{2,3})家/gu)) {
    const root = foldName(m[1]);
    if (!isExcludedOwner(root)) ownerAnchors.add(root);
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
      const sharesRootChar = owner.length >= 2 && [...owner.slice(0, 2)].some(ch => title.includes(ch));
      const matchesConcept = [...conceptTerms].some(ct => title.includes(ct));
      const titleClusters = graph.titleToClusters?.get(title);
      const sharesCluster = titleClusters && [...conceptClusterIds].some(cid => titleClusters.has(cid));
      if (!sharesRootChar && !matchesConcept && !(sharesCluster && pairOwnerRoots.has(owner))) continue;
      const weight = (sharesRootChar ? 4.5 : 0) + (matchesConcept ? 3.5 : 0) + (sharesCluster ? 1.0 : 0) + Math.min(2, count * 0.4);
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
  const rareQueryTerms = [...new Set([
    ...dictEntityTerms,
    ...tokenizeChinese(maskedForNgrams).filter(keepToken),
  ])].filter(t => !isCasualOverlap(t) && !STOP_QUERY_WORDS.has(t));

  return {
    cleanQuery,
    ownerAnchors: [...ownerAnchors],
    dictEntityTerms: [...dictEntityTerms],
    conceptTerms: [...conceptTerms],
    associatedTitles: [...associatedTitles],
    explicitTitleRoots: [...explicitTitleRoots],
    ownerConceptPairs,
    rareQueryTerms,
    dictHit,
  };
}

function cardMaxFloor(card) {
  const floors = sourceFloors(card);
  if (floors.length) return Math.max(...floors);
  if (Array.isArray(card?.floorRange) && card.floorRange.length) return Math.max(...card.floorRange.filter(Number.isInteger));
  return Number.isInteger(card?.floorIndex) ? card.floorIndex : -1;
}

function cardMinFloor(card) {
  const floors = sourceFloors(card);
  if (floors.length) return Math.min(...floors);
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

function cleanRelMilestone(row) {
  const stage = String(row.stage ?? '').trim();
  if (stage) return stage;
  let body = String(row.description ?? '').replace(LEGACY_REL_PREFIX_RE, '').replace(/\s+/g, ' ').trim();
  if (body.length <= 42) return body;
  const cut = body.slice(0, 44);
  const punc = Math.max(cut.lastIndexOf('；'), cut.lastIndexOf('，'), cut.lastIndexOf('。'));
  return punc >= 16 ? cut.slice(0, punc).trim() : `${cut.slice(0, 40).trim()}…`;
}

function cleanRelLatest(row) {
  const raw = String(row.description ?? '').replace(LEGACY_REL_PREFIX_RE, '').replace(/\s+/g, ' ').trim();
  return raw.length > 260 ? `${raw.slice(0, 260).trimEnd()}…` : raw;
}

function buildRelationshipChains(cards, activePeopleSet, canonical, roleWeightOf = () => 3) {
  const relCards = (cards ?? []).filter(c => c.category === 'relationshipChanges' && !['retracted', 'superseded'].includes(c.lifecycleState));
  const groups = new Map();
  for (const r of relCards) {
    const aRaw = String(r.from ?? r.subject ?? '').trim();
    const bRaw = String(r.to ?? r.object ?? '').trim();
    if (!aRaw || !bRaw) continue;
    const a = canonical(aRaw), b = canonical(bRaw);
    const pairKey = [foldName(a), foldName(b)].sort().join('|');
    if (!groups.has(pairKey)) groups.set(pairKey, { pair: [a, b], pairKeys: [foldName(a), foldName(b)], rows: [] });
    groups.get(pairKey).rows.push(r);
  }

  const out = [];
  for (const g of groups.values()) {
    const relevance = g.pairKeys.filter(k => activePeopleSet.has(k)).length;
    if (relevance === 0) continue;
    const ordered = g.rows.sort((x, y) => cardMaxFloor(x) - cardMaxFloor(y));
    const latestRow = ordered.at(-1);
    // Compact milestone chain A -> B -> C (anti-bloat at 3,000 floors)
    const milestones = ordered.length > 5
      ? [ordered[0], ...ordered.slice(-4)]
      : ordered;
    const chainParts = [];
    for (const row of milestones) {
      const label = cleanRelMilestone(row);
      if (label && chainParts.at(-1) !== label) chainParts.push(label);
    }
    const latestDesc = cleanRelLatest(latestRow);
    const knownBy = [...new Set(ordered.slice(-2).flatMap(extractKnownBy))];
    const rolePriority = g.pairKeys.reduce((sum, k) => sum + roleWeightOf(k), 0);
    out.push({
      pair: g.pair,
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

function buildActiveThreads(cards, activePeopleSet, queryTerms, canonical, { warmCutoff = 0 } = {}) {
  const rows = (cards ?? []).filter(c => c.category === 'commitmentChanges' && !['retracted', 'superseded'].includes(c.lifecycleState));
  const byTitle = new Map();
  for (const c of rows) {
    const title = String(c.threadTitle || c.title || recordTitle(c) || String(c.content ?? '').slice(0, 28)).trim();
    const key = foldName(title);
    if (!key) continue;
    const floor = cardMaxFloor(c);
    const prev = byTitle.get(key);
    if (!prev || floor >= prev.floor) {
      byTitle.set(key, { record: c, title, floor });
    }
  }

  const active = [];
  for (const { record, title, floor } of byTitle.values()) {
    if (isTerminalThreadState(record.state)) continue;
    const participants = (record.participants ?? []).map(p => canonical(p));
    const personHits = participants.filter(p => activePeopleSet.has(foldName(p))).length;
    const blob = foldName(`${title} ${record.content ?? record.description ?? ''}`);
    const topicHits = queryTerms.filter(t => blob.includes(t)).length;
    const isNative = record.memo2Version === 2;
    const isRecent = warmCutoff <= 0 || floor >= warmCutoff;
    // Legacy 1.x commitments were never closed on completion; skip ancient unqueried legacy threads
    if (!isNative && !isRecent && topicHits === 0 && personHits === 0) continue;
    const recencyBonus = isNative ? 8 : (isRecent ? 5 : -3);
    active.push({
      id: record.id,
      title,
      status: threadStateLabel(record.state),
      participants,
      content: String(record.content ?? record.description ?? '').slice(0, 220),
      knownBy: extractKnownBy(record),
      score: personHits * 3 + topicHits * 4 + recencyBonus,
      floor,
      record,
    });
  }

  return active.sort((a, b) => b.score - a.score || b.floor - a.floor);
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
      const compact = values.length > 5 ? [values[0], ...values.slice(-4)] : values;
      renderedVal = compact.join(' → ');
    } else if (updateMode === 'append') {
      renderedVal = values.slice(-4).join('；');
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
      value: renderedVal.slice(0, 260),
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
  const personDf = new Map();
  const termDf = new Map();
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
    const actors = new Set((card.participants ?? []).map(foldName));
    for (const a of actors) personDf.set(a, (personDf.get(a) ?? 0) + 1);
    const blob = foldName(`${card.title ?? ''} ${(card.searchCues ?? card.tags ?? []).join(' ')} ${card.location ?? ''} ${card.description ?? ''}`);
    for (const t of expansion.rareQueryTerms) {
      if (blob.includes(t)) termDf.set(t, (termDf.get(t) ?? 0) + 1);
    }
  }

  const isHighFreqPerson = term => {
    if (casualTermSet.has(term)) return true;
    if (!personNameSet.has(term)) return false;
    const df = personDf.get(term) ?? 0;
    return df / corpusSize > 0.12 || df >= 15;
  };

  // Non-person substantive terms from query
  const topicTerms = expansion.rareQueryTerms.filter(t => !personNameSet.has(t));
  const queryHasExplicitTopic = topicTerms.length > 0 || expansion.ownerConceptPairs.length > 0 || expansion.conceptTerms.length > 0;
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
    const cuesText = foldName([...(card.searchCues ?? []), ...(card.tags ?? [])].join(' '));
    const rawTitle = String(card.title ?? '');
    const titleText = foldName(rawTitle);
    const locText = foldName(String(card.location ?? ''));
    const rawBody = `${card.description ?? ''} ${card.recallSummary ?? ''} ${card.aftermath ?? ''}`;
    const bodyText = foldName(rawBody);
    const actorList = (card.participants ?? []).map(foldName);
    const fullText = `${titleText} ${cuesText} ${locText} ${bodyText} ${actorList.join(' ')}`;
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
        [...pair.rawOwner.slice(0, 2)].some(ch => t.includes(ch)) || (graph?.ownerToTitles?.get(pair.rawOwner)?.has(t))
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
        if (originF !== undefined && cardFloor >= 0 && cardFloor <= originF + 5) isOriginEvent = true;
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
    let dampedPersonHits = 0;
    for (const term of expansion.rareQueryTerms) {
      const inCue = cuesText.includes(term);
      const inTitle = titleText.includes(term);
      const inLoc = locText.includes(term);
      const inBody = bodyText.includes(term);
      if (!inCue && !inTitle && !inLoc && !inBody) continue;

      if (isHighFreqPerson(term)) {
        // High-frequency protagonist/partner name alone CANNOT explode 300 floors of history!
        score += 0.25;
        dampedPersonHits++;
        continue;
      }

      const df = termDf.get(term) ?? 1;
      const isDictEntity = dictEntitySet.has(term);
      const isConcept = conceptTermSet.has(term);
      const isRarePerson = personNameSet.has(term);
      const charLen = [...term].length;
      const isGenericBodyBigram = !isDictEntity && !isConcept && !isRarePerson && charLen <= 2 && !inTitle && !inCue && (df > Math.max(8, corpusSize * 0.04));
      if (isGenericBodyBigram) {
        // Common 2-char conversational bigram in body text only adds tiny tie-break, NEVER rescues unrelated cold cards!
        score += 0.25;
        continue;
      }

      const idf = Math.log(1 + (corpusSize - df + 0.5) / (df + 0.5));
      const idfFactor = Math.min(2.8, Math.max(0.5, idf * 0.65));
      let tierMult = 1.0;
      if (inCue) tierMult = 2.4;
      else if (inTitle) tierMult = 1.85;
      else if (inLoc) tierMult = 1.5;

      const personFactor = isRarePerson ? 0.9 : 1.0;
      const delta = tierMult * idfFactor * personFactor;
      score += delta;
      rareTermHits++;
      if (inTitle || inCue || inLoc) titleOrCueTermHits++;
      if (isDictEntity || isRarePerson || isConcept || charLen >= 3 || df <= Math.max(6, corpusSize * 0.03)) {
        strongTermHits++;
      }
      if (isDictEntity || isRarePerson) {
        facets.add(`entity:${term}`);
        const originF = originMap.get(term);
        if (originF !== undefined && cardFloor >= 0 && cardFloor <= originF + 5) isOriginEvent = true;
      }
      if (isDictEntity || isConcept || (isRarePerson && (historyIntent || !queryHasExplicitTopic)) || (strongTermHits >= 2) || (strongTermHits >= 1 && (inTitle || inCue || charLen >= 3))) {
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

    // Signal 6: Structural Factual-Anchor Event Salience (100% Genre-Agnostic!)
    // Origin event (earliest appearance of queried item/title/entity) & multi-actor factual
    // transition events (who gave/received/revealed/agreed/conflicted) outrank solo routine logs
    // structurally — works identically across sci-fi, fantasy, detective, modern, and martial stories!
    if (!isFocus && score > 0 && card.category === 'events') {
      const multiActor = actorList.length >= 2;
      const titleHasAnchor = FACTUAL_ANCHOR_RE.test(rawTitle);
      const bodyHasAnchor = FACTUAL_ANCHOR_RE.test(rawBody.slice(0, 320));
      if (isOriginEvent) {
        score *= 1.45;
        reasons.push('起源锚点事件');
      } else if (multiActor && (titleHasAnchor || bodyHasAnchor)) {
        score *= 1.32;
        if (!reasons.length) reasons.push('多人事实锚点');
      } else if (!multiActor && !titleHasAnchor) {
        // Pure structural solo non-origin damping (no card/genre-specific word list!)
        score *= 0.55;
      }
      if (actorList.length) {
        const actorWeights = actorList.map(a => roleWeightOf(foldName(a))).sort((a, b) => b - a);
        const secondOrPrimaryWeight = actorWeights.length >= 2 ? actorWeights[1] : actorWeights[0];
        // Major cast events (+6%~+9%) outrank pure mob background noise (-6%) on close ties
        score *= 1 + Math.max(-0.06, Math.min(0.09, (secondOrPrimaryWeight - 2.5) * 0.036));
      }
    }

    // Signal 6b: Player `★` Starred Floor Weight Boost (1.55x — works both for
    // batch-time `card.starred` AND post-hoc starring of already-summarized floors!)
    const cardIsStarred = !isFocus && isCardStarred(card, starredFloorSet);
    if (cardIsStarred) {
      if (historyIntent && (rareTermHits > 0 || dampedPersonHits > 0)) {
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
    if (!isFocus && !hasSubstantiveSignal) continue;
    if (!isFocus && !hasHighValueSignal && strongTermHits === 0 && !Number.isFinite(vec) && !Number.isFinite(rr)) continue;
    if (!card.pinned && score < minThreshold) continue;

    scored.push({
      card,
      score,
      localScore: score,
      vectorScore: vec ?? null,
      rerankScore: rr ?? null,
      reasons,
      facets: [...facets],
      isFocus,
    });
  }

  scored.sort((a, b) => Number(Boolean(b.card.pinned)) - Number(Boolean(a.card.pinned)) || b.score - a.score || cardMaxFloor(b.card) - cardMaxFloor(a.card));

  const focusHits = scored.filter(s => s.isFocus).slice(0, 4);

  // Multi-Facet Balanced Selection + Per-Person Diversity Cap
  // Ensures multi-topic queries (e.g. Owner+Concept A & Explicit Title B, or Person A & Person B)
  // get balanced coverage across all facets instead of one facet hogging all 8 slots.
  const coldPoolScored = scored.filter(s => !s.isFocus);
  const maxColdItems = Math.max(4, Math.min(12, settings.coldRecallLimit ?? 8));
  const coldHits = [];
  const pickedIds = new Set();
  const personCounts = new Map();

  const canPick = item => {
    if (pickedIds.has(item.card.id)) return false;
    const primaryActor = foldName((item.card.participants ?? [])[0] ?? '');
    if (!historyIntent && primaryActor && isHighFreqPerson(primaryActor)) {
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
  const facetBuckets = new Map();
  for (const item of coldPoolScored) {
    for (const f of item.facets ?? []) {
      if (!facetBuckets.has(f)) facetBuckets.set(f, []);
      facetBuckets.get(f).push(item);
    }
  }
  if (facetBuckets.size >= 2) {
    const keys = [...facetBuckets.keys()];
    for (let round = 0; round < 3 && coldHits.length < maxColdItems; round++) {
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

/**
 * Full Memo 2.0 Three-Tier YAML Recall Entrypoint.
 * Returns the exact result contract expected by `application/recall.js` & UI.
 */
export async function recallMemoryMemo2(cards, query, settings, {
  vectorAdapter = null,
  reranker = null,
  signal,
  index = null,
  dictionary = null,
  focusQuery = query,
  sceneContext = '',
  dossierPeople = [],
  playerName = '',
  castingOverrides = {},
  customModules = [],
  starredFloors = [],
  directoryOverrides = {},
  excludeCardIds = null,
  includeDirectory = true,
  sceneTime = '',
  liveChat = null,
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
  const cleanedScene = stripNonStoryRpgBlocks(sceneContext, { stripBilingual: true });
  const cleanedFocusQuery = stripNonStoryRpgBlocks(focusQuery, { stripBilingual: true });
  const sceneSignals = extractSceneSignals(cleanedScene, lexicon, dossierPeople, cleanedFocusQuery);
  const historyIntent = memoryHistoryIntent(cleanedFocusQuery);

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
  const graph = buildEntityConceptGraph(activeCards, lexicon);
  const expansion = expandConceptualQuery(cleanedFocusQuery, lexicon, graph, {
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
  const allStoryFloors = storyCards.flatMap(sourceFloors).filter(Number.isInteger);
  const latestSummarizedFloor = allStoryFloors.length ? Math.max(...allStoryFloors) : 0;
  const hotSpan = Math.max(10, Number(settings.hotWindowFloors) || 50);   // ~25 rounds
  const warmSpan = Math.max(hotSpan + 20, Number(settings.warmWindowFloors) || 200); // ~100 rounds
  const hotCutoff = Math.max(0, latestSummarizedFloor - hotSpan + 1);
  const warmCutoff = Math.max(0, latestSummarizedFloor - warmSpan + 1);

  // Generous per-tier budgets (decoupled from old persisted 7500!)
  const focusBudget = Math.max(500, Number(settings.focusBudgetUnits) || 2500);
  const recentBudget = Math.max(2000, Number(settings.recentBudgetUnits) || 6000);
  const activeStateBudget = Math.max(1000, Number(settings.activeStateBudgetUnits) || 3000);
  const coldBudget = Math.max(1000, Number(settings.coldRecallBudgetUnits) || 3500);

  // Consolidate overwriting event updates so each real-world storyline exists ONCE across Hot/Warm/Cold
  const consolidatedEvents = consolidateEvolvingEvents(activeCards, { includeFocus: true });
  const focusCards = consolidatedEvents.filter(c => c.isFocusEvent || c.isFocusArchive || c.priorityTier === 'focus');
  const nativeMacros = activeCards.filter(c => c.category === 'summaryView' && c.summaryTier === 'macro');
  const microEvents = consolidatedEvents.filter(c => !(c.isFocusEvent || c.isFocusArchive || c.priorityTier === 'focus'));

  // --- TIER 1A: HOT (Recent evolving events) ---
  const hotCandidates = microEvents
    .filter(c => cardMaxFloor(c) >= hotCutoff)
    .sort((a, b) => cardMinFloor(a) - cardMinFloor(b));

  // --- TIER 1B: WARM (~25-100 rounds, full rich `大总结` or synthesized legacy batch arcs) ---
  let warmCandidates = nativeMacros
    .filter(c => {
      const maxF = cardMaxFloor(c);
      return maxF >= warmCutoff && maxF < hotCutoff;
    })
    .sort((a, b) => cardMinFloor(a) - cardMinFloor(b))
    .map(c => ({
      id: c.id,
      card: c,
      time: cardTimeText(c),
      location: String(c.location ?? '').trim(),
      participants: c.participants ?? [],
      summary: String(c.text ?? c.description ?? '').trim(),
    }));

  // Legacy archive seamless fallback: synthesize warm batch arcs if native macro summaries don't cover Warm window
  if (!warmCandidates.length && latestSummarizedFloor > 0 && hotCutoff > warmCutoff) {
    const legacyMacros = synthesizeLegacyMacroWindows(microEvents, {
      startFloor: warmCutoff,
      endFloor: hotCutoff - 1,
      windowSize: 20,
    });
    warmCandidates = legacyMacros.map(m => ({
      id: m.id,
      card: null,
      cardIds: m.cardIds,
      time: m.time,
      location: m.location,
      participants: m.participants,
      summary: m.summary,
    }));
  }

  // Pack Hot + Warm inside generous recentBudget (Hot takes priority, Warm fills remaining)
  const chosenHot = [];
  const chosenWarm = [];
  const hotIds = new Set();
  const warmIds = new Set();
  let recentUsed = 0;

  const compactEvolutionSteps = raw => {
    const list = Array.isArray(raw) ? raw.map(s => String(s ?? '').trim()).filter(Boolean) : [];
    if (list.length <= 5) return list;
    return [list[0], ...list.slice(-4)];
  };

  // Prefer newest Hot items first if Hot exceeds 65% of recentBudget, then restore chronological order
  const hotCap = Math.floor(recentBudget * 0.62);
  const hotPickedReversed = [];
  for (let i = hotCandidates.length - 1; i >= 0; i--) {
    const c = hotCandidates[i];
    const body = String(c.description || c.recallSummary || '').trim();
    const evo = compactEvolutionSteps(c.evolutionSteps);
    const dialogues = Array.isArray(c.focusDialogues) ? c.focusDialogues.slice(-3) : [];
    const item = {
      id: c.id,
      card: c,
      title: recordTitle(c),
      status: c.eventStatus || '',
      time: cardTimeText(c),
      location: String(c.location ?? '').trim(),
      participants: c.participants ?? [],
      evolutionSteps: evo,
      body: body.length > 650 ? `${body.slice(0, 650).trimEnd()}…` : body,
      keyDialogues: dialogues,
      knownBy: extractKnownBy(c),
      infoGap: extractInfoGap(c),
    };
    const u = estimateUnits(`${item.title}\n${item.body}\n${evo.join('\n')}\n${dialogues.join('\n')}\n${item.infoGap}`) + 30;
    if (recentUsed + u > hotCap && hotPickedReversed.length >= 2) break;
    hotPickedReversed.push(item);
    hotIds.add(c.id);
    recentUsed += u;
  }
  chosenHot.push(...hotPickedReversed.reverse());

  // Fill Warm from newest to oldest within remaining recentBudget, then restore chronological order
  const warmPickedReversed = [];
  for (let i = warmCandidates.length - 1; i >= 0; i--) {
    const w = warmCandidates[i];
    const u = estimateUnits(`${w.time}\n${w.summary}`) + 30;
    if (recentUsed + u > recentBudget && warmPickedReversed.length >= 1) break;
    warmPickedReversed.push(w);
    if (w.card) warmIds.add(w.card.id);
    for (const cid of w.cardIds ?? []) warmIds.add(cid);
    recentUsed += u;
  }
  chosenWarm.push(...warmPickedReversed.reverse());

  // --- TIER 2: ACTIVE RELATIONSHIPS (with knownBy!), THREADS, DIY & CLEAN CORE FACTS ---
  const roleAnalysis = analyzeCharacterAutoRoles(activeCards, {
    dictionary: lexicon,
    castingOverrides,
    playerName,
  });
  const roleWeightOf = keyOrName => roleAnalysis.get(foldName(canonical(keyOrName)))?.weight ?? 2;

  const allRelChains = buildRelationshipChains(activeCards, activePeople, canonical, roleWeightOf);
  const allActiveThreads = buildActiveThreads(activeCards, activePeople, expansion.rareQueryTerms, canonical, { warmCutoff });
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
      if (!activePeople.has(key)) {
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
  const allCharFacts = [];
  for (const [subject, fCards] of factCardsByPerson.entries()) {
    const key = foldName(subject);
    const rWeight = roleWeightOf(key);
    const explicitlyQueried = key.length >= 2 && queryFold.includes(key);
    // Mob (龙套, weight 1) never consumes standing core-fact budget unless explicitly queried
    if (rWeight <= 1 && !explicitlyQueried) continue;
    const factLimit = rWeight >= 4 ? 5 : rWeight === 3 ? 4 : 2;
    const cleaned = cleanLegacyCharacterFacts(fCards, { query: cleanedFocusQuery, limit: factLimit });
    if (cleaned.length) {
      allCharFacts.push({
        subject,
        facts: cleaned,
        isPresent: presentPeople.has(key),
        roleWeight: rWeight,
      });
    }
  }
  allCharFacts.sort((a, b) => Number(b.isPresent) - Number(a.isPresent) || b.roleWeight - a.roleWeight);

  const chosenRels = [];
  const chosenThreads = [];
  const chosenDiy = [];
  const chosenFacts = [];
  let activeUsed = 0;

  for (const rel of allRelChains.slice(0, 8)) {
    const u = estimateUnits(`${rel.pair.join(' ')} ${rel.chain} ${rel.latest}`) + 25;
    if (activeUsed + u > activeStateBudget * 0.45 && chosenRels.length >= 2) break;
    chosenRels.push(rel);
    activeUsed += u;
  }
  for (const diy of allDiyItems.slice(0, 10)) {
    const u = estimateUnits(`${diy.subject} ${diy.label} ${diy.value}`) + 20;
    if (activeUsed + u > activeStateBudget * 0.60 && chosenDiy.length >= 2) break;
    chosenDiy.push(diy);
    activeUsed += u;
  }
  // Reserve guaranteed budget for on-stage characters' core facts BEFORE active threads
  // so 人物核心事实 is never starved when multiple long plot threads are open!
  // Respect settings.personaEnabled === false so MVU-heavy cards can silence character-fact overlap cleanly.
  if (settings.personaEnabled !== false) {
    for (const cf of allCharFacts.slice(0, 5)) {
      const u = estimateUnits(cf.facts.map(f => `${f.label}:${f.value}`).join('\n')) + 20;
      if (activeUsed + u > activeStateBudget * 0.85 && chosenFacts.length >= 2) break;
      chosenFacts.push(cf);
      activeUsed += u;
    }
  }
  let threadUsed = 0;
  const threadCap = Math.max(Math.floor(activeStateBudget * 0.35), activeStateBudget - activeUsed);
  for (const th of allActiveThreads.slice(0, 10)) {
    const u = estimateUnits(`${th.title} ${th.content}`) + 25;
    if (threadUsed + u > threadCap && chosenThreads.length >= 2) break;
    chosenThreads.push(th);
    threadUsed += u;
    activeUsed += u;
  }

  // Collect standalone anti-spoiler epistemic redlines (explicitly_unaware / mistaken)
  // anchored to recent Warm/Hot window, explicitly queried topics, OR high-importance uncontradicted
  // long-standing limits for currently on-stage characters (never resurrecting resolved secrets!).
  const stripOwnName = (textFold, whoKey) => (whoKey && whoKey.length >= 2 ? textFold.split(whoKey).join(' ') : textFold);
  const laterKnownByPerson = new Map();
  for (const c of activeCards) {
    if (c.category !== 'awarenessChanges') continue;
    const st = String(c.status ?? c.knowledgeStatus ?? '').toLowerCase();
    if (st !== 'known') continue;
    const who = canonical(String(c.person ?? c.subject ?? '').trim());
    const fact = narrativeText(c.knowledge ?? c.fact ?? c.content ?? c.description).trim();
    if (!who || !fact) continue;
    const k = foldName(who);
    if (!laterKnownByPerson.has(k)) laterKnownByPerson.set(k, []);
    const isUserAsserted = c.via === 'user_confirmed' || c.epistemicStatus === 'user_asserted';
    laterKnownByPerson.get(k).push({
      floor: cardMaxFloor(c),
      isUserAsserted,
      tokens: new Set(tokenizeChinese(stripOwnName(foldName(fact), k)).filter(t => t.length >= 2)),
    });
  }
  const isContradictedLater = (whoKey, floor, factFold) => {
    const knowns = laterKnownByPerson.get(whoKey);
    if (!knowns?.length) return false;
    const factTokens = tokenizeChinese(stripOwnName(factFold, whoKey)).filter(t => t.length >= 2);
    if (!factTokens.length) return false;
    for (const row of knowns) {
      if (!row.isUserAsserted && row.floor <= floor) continue;
      let shared = 0;
      for (const t of factTokens) if (row.tokens.has(t)) shared++;
      if (shared >= 2 || (factTokens.length === 1 && shared === 1)) return true;
    }
    return false;
  };

  const epistemicGuards = [];
  const seenGuardKeys = new Set();
  for (const c of activeCards) {
    if (c.category !== 'awarenessChanges') continue;
    const status = String(c.status ?? c.knowledgeStatus ?? '').toLowerCase();
    const isUserConfirmedKnown = status === 'known' && (c.via === 'user_confirmed' || c.epistemicStatus === 'user_asserted');
    if (!['explicitly_unaware', 'mistaken'].includes(status) && !isUserConfirmedKnown) continue;
    const who = canonical(String(c.person ?? c.subject ?? '').trim());
    const whoKey = foldName(who);
    if (!who || !activePeople.has(whoKey)) continue;
    const fact = narrativeText(c.knowledge ?? c.fact ?? c.content ?? c.description).trim();
    if (!fact) continue;
    const floor = cardMaxFloor(c);
    const factFold = foldName(fact);
    if (!isUserConfirmedKnown && isContradictedLater(whoKey, floor, factFold)) continue;
    const queryMatchesGuard = expansion.rareQueryTerms.some(t => !activePeople.has(t) && factFold.includes(t))
      || expansion.associatedTitles.some(t => factFold.includes(t));
    const importance = c.importanceLevel ?? (isUserConfirmedKnown ? 4 : 3);
    const isOlderGuard = warmCutoff > 0 && floor >= 0 && floor < warmCutoff;
    const isHighImpOnStageLimit = !isUserConfirmedKnown && isOlderGuard && importance >= 4 && presentPeople.has(whoKey);
    // Skip stale ancient unawareness from hundreds of floors ago unless directly queried OR high-importance uncontradicted on-stage limit!
    if (!isUserConfirmedKnown && isOlderGuard && !queryMatchesGuard && !isHighImpOnStageLimit) continue;
    const dedupe = `${whoKey}|${status}|${factFold}`;
    if (seenGuardKeys.has(dedupe)) continue;
    seenGuardKeys.add(dedupe);
    const tag = status === 'mistaken' ? '误以为' : isUserConfirmedKnown ? '已知' : '明确不知情';
    epistemicGuards.push({
      id: c.id,
      card: c,
      text: `${who}（${tag}）：${fact.slice(0, 160)}`,
      floor,
      isOlderLimit: isHighImpOnStageLimit && !queryMatchesGuard,
      queryHit: (queryMatchesGuard ? 1 : 0) + (isUserConfirmedKnown ? 1 : 0),
      importance,
    });
  }
  epistemicGuards.sort((a, b) => b.queryHit - a.queryHit || Number(a.isOlderLimit) - Number(b.isOlderLimit) || b.floor - a.floor || b.importance - a.importance);
  const chosenGuards = [];
  let olderLimitUsed = 0;
  for (const g of epistemicGuards) {
    if (chosenGuards.length >= 6) break;
    if (g.isOlderLimit && olderLimitUsed >= 2) continue;
    chosenGuards.push(g);
    if (g.isOlderLimit) olderLimitUsed++;
  }

  // --- TIER 3 & PRIORITY 0: COLD MULTI-SIGNAL WEIGHTED RECALL + FOCUS ARCHIVES ---
  const coldPool = [
    ...microEvents.filter(c => cardMaxFloor(c) < warmCutoff && !hotIds.has(c.id) && !warmIds.has(c.id)),
    ...nativeMacros.filter(c => cardMaxFloor(c) < warmCutoff && !warmIds.has(c.id)),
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

  const { focusHits, coldHits, trace: onlineTrace } = await scoreColdAndFocusCandidates({
    coldCards: coldPool,
    focusCards,
    expansion,
    graph,
    lexicon,
    index,
    vectorAdapter,
    reranker,
    settings,
    historyIntent,
    casualPeople,
    starredFloorSet,
    roleWeightOf,
    signal,
  });

  const chosenFocus = [];
  let focusUsed = 0;
  for (const hit of focusHits) {
    const c = hit.card;
    const rawFocusBody = String(c.description ?? '').trim();
    const evo = compactEvolutionSteps(c.evolutionSteps);
    const dialogues = Array.isArray(c.focusDialogues) ? c.focusDialogues.slice(-4) : [];
    const item = {
      id: c.id,
      card: c,
      title: c.title,
      status: c.eventStatus || '',
      time: cardTimeText(c),
      location: String(c.location ?? '').trim(),
      participants: c.participants ?? [],
      evolutionSteps: evo,
      body: rawFocusBody.length > 900 ? `${rawFocusBody.slice(0, 900).trimEnd()}…` : rawFocusBody,
      keyDialogues: dialogues,
      knownBy: extractKnownBy(c),
      infoGap: extractInfoGap(c),
      aftermath: String(c.aftermath ?? '').slice(0, 320),
    };
    const u = estimateUnits(`${item.title}\n${item.body}\n${evo.join('\n')}\n${dialogues.join('\n')}\n${item.aftermath}`) + 40;
    if (focusUsed + u > focusBudget && chosenFocus.length >= 1) break;
    chosenFocus.push(item);
    focusUsed += u;
  }

  const chosenCold = [];
  let coldUsed = 0;
  for (const hit of coldHits) {
    const c = hit.card;
    const rawBody = String(c.description ?? c.text ?? c.content ?? c.recallSummary ?? '').trim();
    const evo = compactEvolutionSteps(c.evolutionSteps);
    const item = {
      id: c.id,
      card: c,
      title: recordTitle(c),
      status: c.eventStatus || '',
      time: cardTimeText(c),
      location: String(c.location ?? '').trim(),
      participants: c.participants ?? [],
      evolutionSteps: evo,
      body: rawBody.length > 620 ? `${rawBody.slice(0, 620).trimEnd()}…` : rawBody,
      knownBy: extractKnownBy(c),
      infoGap: extractInfoGap(c),
      score: hit.score,
      reasons: hit.reasons,
    };
    const u = estimateUnits(`${item.title}\n${item.body}\n${evo.join('\n')}\n${item.infoGap}`) + 30;
    if (coldUsed + u > coldBudget && chosenCold.length >= 2) break;
    chosenCold.push(item);
    coldUsed += u;
  }

  // --- TIER 3B: COLD EVENT QUICK-REFERENCE DIRECTORY (ZERO FLOOR NUMBERS, AUTO-FOLDING AT 3,000 FLOORS!) ---
  const directoryEnabled = includeDirectory !== false && settings.directoryInjectionEnabled !== false;
  const directoryBudget = directoryEnabled ? Math.max(300, Number(settings.directoryBudgetUnits) || 1200) : 0;
  let coldDirectory = { lines: [], usedUnits: 0, rowCount: 0, foldedEraCount: 0 };
  if (directoryEnabled && warmCutoff > 0) {
    const alreadyExpandedIds = new Set([
      ...chosenFocus.map(x => x.id),
      ...chosenCold.map(x => x.id),
      ...hotIds,
      ...warmIds,
    ]);
    const directoryRows = buildEventDirectory(activeCards, {
      starredFloors,
      overrides: directoryOverrides,
    });
    coldDirectory = selectColdDirectoryForRecall(directoryRows, {
      warmCutoff,
      excludedCardIds: alreadyExpandedIds,
      budgetUnits: directoryBudget,
      maxLines: 45,
    });
  }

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
  let yamlText = renderRecallYaml(baseRenderArgs);

  let chosenRawSnippets = [];
  if (settings.rawDetailSniperEnabled !== false && Array.isArray(liveChat) && liveChat.length > 12) {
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
      yamlText = renderRecallYaml({ ...baseRenderArgs, rawDetailSnippets: chosenRawSnippets });
    }
  }

  const usedUnits = estimateUnits(yamlText);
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
    cards: packedCards,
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
      activePeople: [...activePeople],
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
        totalBudgetUnits: focusBudget + recentBudget + activeStateBudget + coldBudget + directoryBudget,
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
