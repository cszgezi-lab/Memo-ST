import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';
import { PERSONA_ROLES } from './persona-casting.js';
import {
  readLiveState,
  retainEvidence,
  relationshipWindow,
  verifiedLiveThread,
} from './memo2-context.js';
import { stableStringify } from './utils.js';
import { isScenePerson } from './product-dictionary.js';
import { narrativeText, recordTitle } from './product-narrative.js';
import { characterRecordSubjects, factValue } from './product-person-profiles.js';
import { foldName } from './persona-identity.js';
import { nameMentionAt } from './name-fold.js';
import { parseModuleField, activeModules } from './product-custom-modules.js';
import {
  projectCharacterFacts,
  foldThreads,
  renderThreadParts,
  extractInfoGap, extractKnownBy,
  extractLatestPointTime,
  isTerminalThreadState,
  threadStateLabel,
} from './memo2-schema.js';
import { novelEvolutionSteps } from './memo2-yaml.js';
import { eventExcerpt,cleanClauseLine } from './memo2-render.js';
import { cardMaxFloor, cardTimeText,compactEvolutionSteps } from './memo2-recall-graph.js';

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

export function relationshipVersions(item) {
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
function stripGluedBody(text) {
  return String(text ?? '').replace(/(?:^|\s)经过\s*[:：][\s\S]*$/u, '').trim();
}

function dedupChainSteps(parts) {
  const out = [];
  for (const part of parts) {
    const segs = stripGluedBody(part).split(/\s*(?:->|→)\s*/u).map(s => s.trim()).filter(Boolean);
    for (const seg of segs) {
      if (out.at(-1) !== seg) out.push(seg);
    }
  }
  return out;
}

function cleanRelMilestone(row) {
  const stage = stripGluedBody(relationshipStep(row,row.stage));
  if (stage) return stage;
  let body = relationshipStep(row,row.description);
  return cleanClauseLine(body,42) || body;
}

function cleanRelLatest(row) {
  const raw = relationshipStep(row,row.description);
  return cleanClauseLine(raw,260) || raw;
}

function buildRelationshipChains(cards, activePeopleSet, canonical, roleWeightOf = () => 3, retainedIds, warmCutoff) {
  const relCards = (cards ?? []).filter(c => c.category === 'relationshipChanges' && !c.disabled && !c.hidden && !c.is_hidden && !['retracted', 'superseded'].includes(c.lifecycleState));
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
    const rawParts = [];
    for (const row of milestones) {
      if (row === latestRow) continue;
      const label = durable(row) && row.description?.trim() ? relationshipStep(row,row.description) : cleanRelMilestone(row);
      if (label) rawParts.push(label);
    }
    const chainParts = dedupChainSteps(rawParts);
    const lastFloor = cardMaxFloor(latestRow);
    const latestStage = stripGluedBody(relationshipStep(latestRow, latestRow.stage));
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
      lastFloor,
      latestTime: extractLatestPointTime(cardTimeText(latestRow)),
      isPreWarm: Boolean(warmCutoff > 0 && lastFloor > 0 && lastFloor < warmCutoff),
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
    const blob = foldName(`${title} ${record.content ?? record.description ?? ''}`);
    const strong=pKeys.filter(n=>cast.has(n));
    const weak=mentions([blob,record.immutable_anchor?.origin_text,record.origin?.origin_text,record.origin_text,
      typeof record.origin==='string'?record.origin:'',record.description].map(foldName).join('\n'),new Set(pKeys));
    const focused=strong.length+weak.length>=2 && [...strong,...weak].some(n=>n!==playerKey);
    const intersection=focused && pKeys.length<=5 ? (strong.length>=2?2:1) : 0;
    const topicHits = queryTerms.filter(t => blob.includes(t)).length;
    const projected = current?.progress ? {
      ...record,
      mutable_progress: {...record.mutable_progress, delta: [current.trigger, current.progress].filter(Boolean).join('；')}
    } : record;
    const threadParts = renderThreadParts(projected, 260);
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
      targeted: !!current || topicHits>0 && focused,
      score: strong.length + weak.length + topicHits + Number(!!current),
      floor,
      record,
    });
  }

  return active.sort((a, b) => Number((b.topicHits ?? 0) > 0) - Number((a.topicHits ?? 0) > 0) || b.intersection - a.intersection || b.score - a.score || b.floor - a.floor);
}

function buildDiyRecallItems(cards, customModules, activePeopleSet, queryTerms, canonical) {
  const mods = activeModules(customModules ?? []).filter(m => m.enabled === true && !m.disabled && (m.inject || m.recallMode === 'always' || m.recallMode === 'search' || m.recallMode == null));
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
    const values = [];
    for (const row of ordered) {
      const value = factValue(row);
      if (value === null || row.op === 'CLEAR') values.length = 0;
      else {
        const text = narrativeText(value).trim();
        if (text) values.push(text);
      }
    }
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
      subject: g.subject, recallMode,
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

export function packActiveStateLanes({
  activeCards,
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
  live,
  liveChat,
  deliveredState,
}) {
  const roleAnalysis = view.roles ??= analyzeCharacterAutoRoles(activeCards, {
    preparedEvents: view.participation,
    dictionary: lexicon,
    castingOverrides,
    playerName,
  });
  const roleWeightOf = keyOrName => roleAnalysis.get(foldName(canonical(keyOrName)))?.weight ?? 2;
  const knownPersonKeys = new Set((lexicon.entries ?? [])
    .filter(e => !e.disabled && e.kind === '人物' && e.name)
    .flatMap(e => [e.name, ...(e.aliases ?? [])].map(foldName)));
  const retainedIds = retainEvidence(activeCards,openThreads);
  expansion.player = foldName(canonical(cleanPlayer));
  const sceneFold = foldName(cleanedScene);
  const mentioned = (text,k) => {
    if (k.length < 2) return false;
    for (let i=text.indexOf(k); i>=0; i=text.indexOf(k,i+1)) if (nameMentionAt(text,k,i)) return true;
    return false;
  };
  const relevant = k => k !== expansion.player && (eligible.has(k) || mentioned(sceneFold,k) || expansion.rareQueryTerms.includes(k));
  const relations = buildRelationshipChains(activeCards, eligible, canonical, roleWeightOf, retainedIds, warmCutoff);
  const completePair=relations.some(r=>r.relevance===2);
  const allRelChains = relations.filter(r=>{
    if(!r.pair.every(n=>eligible.has(foldName(canonical(n)))||mentioned(foldName(cleanedFocusQuery),foldName(n))))return false;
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
    if (c.category !== 'entityFactChanges' || c.customModuleId || parseModuleField(c.fieldKey ?? c.field ?? c.key)) continue;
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
  const delivered = live.tick !== null && deliveredState != null && stableStringify(deliveredState) === stableStringify(readLiveState(liveChat?.[live.tick]));
  for (const f of live.facts) {
    const name = canonical(f.entity);
    if (!factCardsByPerson.has(name)) factCardsByPerson.set(name, []);
  }
  for (const [subject, fCards] of factCardsByPerson.entries()) {
    const key = foldName(subject);
    const rWeight = roleWeightOf(key);
    const explicitlyQueried = expansion.queriedActors.has(key)||mentioned(queryFold,key);
    // Mob (龙套, weight 1) never consumes standing core-fact budget unless explicitly queried
    if (rWeight <= 1 && !remote.has(key) && !pendingCast.has(key) && !presentPeople.has(key) && !explicitlyQueried && !live.facts.some(f=>canonical(f.entity) === subject)) continue;
    const factLimit = Infinity;
    const liveFacts = live.facts.filter(f => foldName(canonical(f.entity)) === key);
    const cleaned = projectCharacterFacts(fCards, { projection: true, query: cleanedFocusQuery, limit: factLimit, asOf: liveChat?.length ? live.asOf : undefined, liveFacts, excludeLive: delivered, includeHistorical: explicitlyQueried && historyIntent, retainedIds });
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

  const factRows = [], pastRows=[];
  for (const row of allCharFacts) {
    const latest = new Map();
    const regularFacts = [];
    for (const fact of row.facts) {
      if (fact.key === 'K_VOICE' || fact.key === 'K_CHRONICLE') continue;
      regularFacts.push(fact);
      const previous = latest.get(fact.label);
      if (!previous || previous.floor < fact.floor) latest.set(fact.label,fact);
    }
    const ranked = regularFacts.map(f => {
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
  const past=pastRows.filter(r=>r.retrospective||r.topicMatched);
  const facts=new Map();
  for(const r of [...factRows,...past]){
    if(!facts.has(r.subject))facts.set(r.subject,{...r,facts:[]});
    facts.get(r.subject).facts.push(...r.facts);
  }
  const roleLabelOf = keyOrName => {
    const info = roleAnalysis.get(foldName(canonical(keyOrName)));
    return info?.role && info.role !== 'unknown' ? (PERSONA_ROLES[info.role] ?? '') : '';
  };
  return {roleWeightOf,roleLabelOf,retainedIds,loops,delivered,casualDeferredDecisions,
    threads:allActiveThreads,relations:allRelChains,diy:allDiyItems,facts:settings.personaEnabled===false?[]:[...facts.values()]};
}

export function beatInfoGap(c) {
  const gap = c.gap?.resolved ? '' : extractInfoGap(c);
  return /^(?:无|没有|暂无|none|null|n\/a)[。.]?$/iu.test(gap) ? '' : gap;
}

export function projectBeat(c,cap,{expansion,matchedTerms}){
    const excerptTerms = matchedTerms?.length ? matchedTerms : expansion.rareQueryTerms;
    const excerpt = eventExcerpt(c, cap, excerptTerms, Math.floor(cap/2), Infinity);
    const rawSteps = Array.isArray(c.evolutionSteps) ? c.evolutionSteps : compactEvolutionSteps(c.evolutionSteps);
    return {
      id:c.id, card:c, title:recordTitle(c),
      status:c.eventStatus || '', time:c.updatesEventId ? extractLatestPointTime(cardTimeText(c)) : cardTimeText(c),
      location:String(c.location ?? '').trim(), participants:c.participants ?? [], subjects:c.subjects,
      evolutionSteps:novelEvolutionSteps(rawSteps, excerpt.body),
      ...excerpt,
      infoGap:beatInfoGap(c),
      knownBy: Array.isArray(c.knownBy) ? c.knownBy : extractKnownBy(c),
    };
}
