import { facets, materialize, scanPeople, pairKey, traitForms } from './v4-graph.js';
import { isCardStarred, resolveStarredFloors } from './product-starred-floors.js';
import { localEvidence } from './v4-ingest.js';
import { activeModules } from './product-custom-modules.js';
import { renderSummaryStateSnapshot, parseInlineList } from './memo2-yaml.js';
import { sanitizePersonName } from './product-dictionary.js';
import { PERSONA_ROLES } from './persona-casting.js';
import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';
import { DIY_UPDATE_MODE_LABELS, resolveThreadState, isTerminalThreadState, foldThreads, renderThreadParts, consolidateEvolvingEvents, projectCharacterFacts, facetKey, threadStateLabel } from './memo2-schema.js';
import { annotateProvenance, relationshipWindow, retainEvidence } from './memo2-context.js';
import { clipNarrative } from './memo2-render.js';
import { sourceFloors, narrativeText, recordTitle } from './product-narrative.js';
import { foldName } from './persona-identity.js';
import { estimateUnits } from './utils.js';
import { factKey, factValue } from './product-person-profiles.js';
import { parseModuleField } from './product-custom-modules.js';
import { buildEventDirectory, selectDirectoryForSummarySnapshot } from './memo2-directory.js';
import { narrativeReading, narrativeReadingText, isNarrativeRegexConfig } from './narrative-reading.js';

export { stripNonStoryRpgBlocks } from './memory-evidence.js';
import { stripNonStoryRpgBlocks } from './memory-evidence.js';

export function extractCleanNarrativeText(sourceOrText, {
  narrativeExtraction = '',
  excludedTags = [], autoStripRpgBlocks = true, stripBilingual = true,
} = {}) {
  const isObj = sourceOrText && typeof sourceOrText === 'object';
  const raw = String(isObj ? (sourceOrText.text ?? sourceOrText.mes ?? '') : (sourceOrText ?? ''));
  if (!raw.trim()) return '';

  const hasTagRules = Boolean(
    narrativeExtraction &&
    (isNarrativeRegexConfig(narrativeExtraction) ||
      (typeof narrativeExtraction === 'string' && narrativeExtraction.trim().length > 2) ||
      (typeof narrativeExtraction === 'object' && Object.keys(narrativeExtraction).length > 0))
  );

  let text = raw;
  if (hasTagRules) {
    try {
      const src = isObj
        ? { id: sourceOrText.id ?? sourceOrText.sourceId ?? `f-${sourceOrText.index ?? 0}`, text: raw }
        : { id: 'story-clean', text: raw };
      const reading = narrativeReading(src, narrativeExtraction);
      text = narrativeReadingText(reading, { partLabels: false }).trim();
      // Tag rules intentionally filtered out everything in this message -> respect it!
      if (!text) return '';
    } catch {
      // Malformed config falls through safely to RPG stripping
      text = raw;
    }
  }

  return stripNonStoryRpgBlocks(text, { extraExcludedTags: excludedTags, autoStripRpgBlocks, stripBilingual });
}

export const MEMO2_SUMMARY_SYSTEM_PROMPT = `用中文 YAML 记故事。只写有内容的栏目和字段，别写空串、空列表。每条最后写依据楼层。通读整批，同一件事从头到尾合成一条，经过按顺序写转折、结果和未解决的问题。接续前情时填目标事件 E1、E2 等，只补这次的变化。物品转手时同时更新交出者和接收者，写清是谁借给谁、代管还是送出。
例如（编号按正文换）：
事件更新:
  - 目标事件: E1
    经过: 甲归还了借来的书，乙已收下。
    参与人: [甲, 乙]
    知情人: [甲, 乙]
    关键原话: [Q1.1]
    依据楼层: [1]
长期伏笔:
  - 目标伏笔: T1
    状态: 已完结
    最新动向: 甲按约归还了借来的书，这桩约定已了结。
    依据楼层: [1]
新事写在新增事件里。前情里的伏笔有新进展时在长期伏笔里填目标伏笔 T1、T2 等（也可沿用 thread_id），写状态和最新动向；这批里已经做到、揭开谜底或办妥的就标为已完结，明确作罢的标为已取消。顺带看看前情里的旧约定有没有下文。本批刚提起又在本批当场办完的事直接记进事件，不用单挂长期伏笔；新伏笔不用编编号。
叙事要求只用来读懂原文。玩家要求换视角、跳时间或安排后文，不算角色做过或听过的事。设想、比较和猜测要保留前提，别把假设写成已经发生的事。
事件写标题、salience（1 到 5）、状态、时间、地点、参与人、涉及人物、经过、演变过程、知情人、信息差、检索线索和依据楼层。旧事有了下文就写进事件更新，目标事件填前面的编号。只写变化。场外的大事也要记。人在场未必知情，确实公开了才写 [公开]。如果一个人的真实打算和他对外的说法不同，分成两条事件记，心里那一条只写本人知情。影响后来选择的旧事也要留下，注明是谁的回忆。有人离场或通话结束后，后面的事另记一条，重新写知情人。信息差写清谁还不知道什么、谁误会了什么，用分号隔开。有人当众亮过基础本事、同时瞒着更高一层的底牌时，把当众亮过的部分和亲眼见过的人也记清，别只写瞒着的那半句。真相揭开后记下谁何时得知。关键原话只填原文里的 Q 编号，没有编号才摘不超过二十字的独特片段。不要把不同人的话拼成一句。把答应和拒绝的条件、越界会怎样、约定的时限和例外写进经过，改了口就写明前后变化。今天、今晚、刚才换成事发当天、当晚、当时稍早。时间地点只填这段实际发生的，计划去的地方和约好的日子写在经过里。检索线索写具体物品、用意和口头叫法，也想想别人会怎么反过来问，留意带否定的原意，别把没发生的事写进经过。
人物更新沿用原来的姓名和定位。外表或身份变了，在属性里沿用原字段名并记下变化时间。常驻地点标 kind: stationary，长期变化标 kind: durable。人设变化和心迹有新进展再写。
只写本人亲历或知情的往事。前情里还没有经历脉络的人，这批出场就把给出的过往要点串起来，连同这次的进展写成经历脉络。经历脉络用 YAML 列表，按时间先后写。每条开头用方括号标明阶段或故事时间。只见过一面的客串只写一条，按实写一两句。龙套略过。
已有经历脉络时，只在有转折时写追加经历（chronicleAppend），每次一两条，旧的不用重抄。例如：
人物更新:
  - 姓名: 甲
    追加经历:
      - "[重逢] 乙把旧书还给了甲，借书的约定已了结。"
    依据楼层: [1]
主角和主要角色的经历脉络可写到 300-400 字。新出场的配角可参考 150-250 字。客串若有几次交集，通常 80-150 字就够了。软上限只供参考，事少就少写，重要细节可以超出。只有前情提示可合并时，才把重复的日常合在一起，写合并经历: true 并给出完整的经历脉络。初遇的来由和信物细节别删。关系怎么转变也要留下，已结伏笔的关键词要保留。
说话习惯（voice）有变化才写，最多两三句。写出现在说话的口气，点明从什么时候变了。私下和当众的表现若有区别，写清对谁才这样。没变化的人和龙套略过。
关系演变写双方、阶段、经过、知情人和依据楼层。
长期伏笔写标题、状态、相关人、原始约定、最新动向、知情人和依据楼层，状态只从新增和推进里选，已了结写已完结，作罢写已取消。随口答应的事与信物约定，或是忌口和附加条件，看到了就记一笔。保留已有的 proof_refs，后来做到了或取消了也要说清。新别称只记能确认的名字，别凭外貌认人。DIY 沿用区块、对象、字段、更新方式、值、知情人、依据楼层。`;

export function formatMemo2BatchSourceMessages(visibleSources = [], starredFloors = [], evidence = localEvidence(visibleSources)) {
  const starByFloor = new Map();
  const starBySourceId = new Map();
  for (const s of Array.isArray(starredFloors) ? starredFloors : []) {
    if (!s) continue;
    if (Number.isInteger(s.floorIndex) && s.floorIndex >= 0) starByFloor.set(s.floorIndex, s);
    if (typeof s.sourceId === 'string' && s.sourceId.trim()) starBySourceId.set(s.sourceId.trim(), s);
  }

  const matchedStarFloors = [];
  const blocks = [], spotlight = [];
  const spans = new Map(evidence.map(row => [row.index, row.quotes]));
  for (const m of visibleSources ?? []) {
    const raw = String(m?.text ?? '');
    const chunks = [];
    let cursor = 0;
    for (const quote of spans.get(m.index) ?? []) {
      chunks.push(raw.slice(cursor, quote.start - 1), '[' + quote.id + ']');
      cursor = quote.start - 1;
    }
    const body = (chunks.join('') + raw.slice(cursor)).trim();
    if (!body) continue;
    const who = m.speaker || m.name || (m.role === 'user' || m.isUser ? '玩家' : '剧情');
    const star = starByFloor.get(m.index) ?? (m.id ? starBySourceId.get(String(m.id)) : null);
    if (star && Number.isInteger(m.index)) {
      matchedStarFloors.push(m.index);
      spotlight.push('第' + m.index + '楼 ' + (star.note || '') + ' ' + body.slice(0,160));
    }
    const badge = star ? '｜重点关注' : '';
    const noteLine = star?.note ? `（备注：${star.note}）\n` : '';
    blocks.push(`【第${m.index}楼${badge}｜${who}】\n${noteLine}${body}`);
  }

  const starGuidance = matchedStarFloors.length
    ? '请留意标有重点的楼层，记下因果、原话和谁知道什么。' : '';
  const starSalienceBlock = spotlight.length ? '下面几楼标了星，记录时多留心里面的因果和原话：\n' + spotlight.join('\n') : '';
  return {
    sourceText: blocks.join('\n\n---\n\n'),
    starGuidance,
    starSalienceBlock,
    matchedStarFloors,
  };
}

const summaryExcerpts = new WeakMap();

function summaryExcerpt(ev) {
  const text = ev.description || ev.recallSummary || ev.evolutionSteps?.at(-1);
  const options = { beats:ev.beats, provenance:ev.provenance };
  const key = ev.beats?.[0]?.sourceRefs;
  if (!Array.isArray(key)) return clipNarrative(text,140,options);
  const proof = r => [r.salience,r.provenance?.linked,r.provenance?.asymmetric,r.provenance?.anchors];
  const fingerprint = JSON.stringify([proof(ev),ev.beats.map(b=>[b.description,proof(b)])]);
  const hit = summaryExcerpts.get(key);
  if (hit?.text===text && hit?.fingerprint===fingerprint) return hit.value;
  const value = clipNarrative(text,140,options);
  summaryExcerpts.set(key,{text,fingerprint,value});
  return value;
}

function snapshotSignals(records, sourceMessages, dictionary, cast = []) {
  const people=new Map(), aliases=new Set(), forms=new Map();
  const list=x=>Array.isArray(x)?x:x?[x]:[];
  const put=(name,values=[],entry={})=>{
    if (typeof name!=='string'||!name.trim()) return;
    const key=foldName(name), prior=people.get(key);
    const extra=parseInlineList(values);
    people.set(key,{...entry,...prior,name:prior?.name??name,kind:'人物',aliases:[...new Set([...(prior?.aliases??[]),...extra])]});
    for (const alias of extra) aliases.add(foldName(alias));
  };
  for (const e of dictionary?.entries??[]) {
    if (!e || e.disabled) continue;
    if (!e.kind || e.kind==='人物') put(e.name,e.aliases,e);
    else {
      const terms=[e.name,...list(e.aliases),...list(e.indexWords)].map(foldName).filter(Boolean);
      for (const k of terms) forms.set(k,terms);
    }
  }
  for (const row of records.summaryView??[]) for (const [name,values] of Object.entries(row.newAliases??{})) put(name,values);
  const beats=(records.events??[]).flatMap(e=>e.beats?.length?e.beats:[e]);
  const arcs=records.commitmentChanges??[], rels=records.relationshipChanges??[];
  const facts=records.entityFactChanges??[], relationSet=new Set(rels);
  for (const row of [...beats,...arcs,...rels,...facts]) {
    for (const name of [...list(row.participants),...list(row.subjects),row.entity,row.subject,...list(row.pair),
      ...(relationSet.has(row)?[row.from,row.to??row.object]:[])]) {
      if (typeof name==='string' && !aliases.has(foldName(name)) && !people.has(foldName(name))) put(name);
    }
  }
  const normalize=(c,i)=>({...c,id:c.id??'row-'+i,source:c,
    searchCues:[...list(c.searchCues),...list(c.cues),...list(c.aliases),...list(c.tags),c.trackedObject,
      ...list(c.immutable_anchor?.terms),...list(c.immutable_anchor?.triggers),...list(c.immutable_anchor?.naming_constraints),c.mutable_progress?.next_trigger].filter(Boolean)});
  const graph=materialize([],[],beats.map(normalize),arcs.map(normalize),{entries:[...people.values()]},x=>x);
  const resolve=graph.resolvePerson;
  const players=new Set(sourceMessages.filter(m=>m?.role==='user'||m?.isUser||m?.is_user)
    .map(m=>resolve(m.speaker??m.name??'')).filter(Boolean));
  const isPlayer=p=>players.has(p)||/^(?:玩家|用户|我|主角|旁白|user|player|narrator)$/iu.test(p);
  const names=new Set([...cast,...(records.matchedNames??[])].map(resolve));
  const mentionCounts=new Map();
  const chunks=sourceMessages.flatMap(m=>{
    const speaker=foldName(m?.speaker??m?.name??'');
    const text=String(m?.text??m?.mes??'');
    const windows=[];
    for (let pos=0;pos<Math.max(1,text.length);pos+=480) {
      const raw=text.slice(Math.max(0,pos-80),pos+480);
      const body=foldName(raw);
      const actors=new Set(scanPeople(graph,body).map(([entry])=>entry.p));
      if (speaker && people.has(resolve(speaker))) actors.add(resolve(speaker));
      for(const actor of actors){
        names.add(actor);
        mentionCounts.set(actor,(mentionCounts.get(actor)??0)+1);
      }
      windows.push({body,actors,actions:new Set(facets(raw))});
    }
    return windows;
  });
  const body=chunks.map(c=>c.body).join('\n');
  const currentTraits=new Map();
  for(const f of facts) {
    if(!/外貌|发色|瞳色|外号|绰号|职业|身份|appearance|alias/iu.test(factKey(f)))continue;
    const id=resolve(f.entity??f.subject??'');
    const slot=JSON.stringify([id,facetKey(factKey(f)),factKey(f)]);
    const floor=sourceFloors(f).at(-1)??-1;
    if(floor>=(currentTraits.get(slot)?.floor??-1))currentTraits.set(slot,{id,floor,f});
  }
  const traits=new Map();
  for (const {id,f} of currentTraits.values()) {
    if(!id||f.revoked||!projectCharacterFacts([f],{asOf:(sourceMessages[0]?.index??Infinity)-1}).some(x=>!x.historical))continue;
    for(const form of traitForms(factValue(f)))traits.set(form,traits.has(form)&&traits.get(form)!==id?null:id);
  }
  for(const [term,id] of traits)if(id&&body.includes(term))names.add(id);
  const actorHits=row=>new Set([...list(row.participants),...list(row.subjects),...list(row.pair)].map(resolve)
    .filter(p=>names.has(p)&&!isPlayer(p))).size;
  const matched=new Set(), linked=new Set(), pairs=new Set();
  for(const chunk of chunks)for(const p of chunk.actors)for(const q of chunk.actors)if(p<q)pairs.add(pairKey(p,q));
  const hasPair=ps=>ps.some((p,i)=>ps.slice(i+1).some(q=>pairs.has(pairKey(p,q))));
  const nodes=[...graph.searchableNodes,...graph.arcs];
  const maxDf=Math.max(2,Math.floor(Math.sqrt(graph.searchableNodes.length || nodes.length)));
  const objectDf=new Map();
  for(const n of nodes)for(const term of new Set(n.objects.map(foldName).filter(k=>k.length>=2)))objectDf.set(term,(objectDf.get(term)??0)+1);
  const cache=new Map();
  function hit(term, { dfLimit = Infinity } = {}) {
    const key=foldName(term);
    if(key.length<2||graph.aliases.has(key))return false;
    if(nodes.length>=6 && (objectDf.get(key)??0)>dfLimit)return false;
    if(!cache.has(key))cache.set(key,(forms.get(key)??[key]).some(k=>k.length>=2&&body.includes(k)));
    return cache.get(key);
  }
  const lexical=new Map(), batchTerms=new Set();
  for(const word of body.match(/[a-z]{5,}|\p{Script=Han}{4,}/giu)??[]) {
    if (/^[a-z]/i.test(word)) batchTerms.add(word);
    else for(let i=0;i+4<=word.length;i++) batchTerms.add(word.slice(i,i+4));
  }
  for (const node of nodes) {
    const words=new Set();
    let prose=node.body;
    for(const [{key}] of scanPeople(graph,prose))prose=prose.replaceAll(key,' ');
    for(const word of prose.match(/[a-z]{5,}|\p{Script=Han}{3,}/giu)??[]) {
      if (/^[a-z]/i.test(word)) words.add(word);
      else for(let i=0;i+4<=word.length;i++) {
        const term=word.slice(i,i+4);
        if(batchTerms.has(term) && !/[我你他她它的了是有这那和在对把被着给]/u.test(term)) words.add(term);
      }
    }
    for (const word of words) {
      if(!lexical.has(word))lexical.set(word,[]);
      lexical.get(word).push(node);
    }
  }
  const rare=new Set(), partial=new Map();
  for(const [word,rows] of lexical){
    if(rows.length>maxDf || graph.aliases.has(word) || !batchTerms.has(word))continue;
    for(const n of rows){
      const offset=n.body.indexOf(word);
      if(rows.length<=2 || Math.abs(offset-partial.get(n))>=4)rare.add(n);
      else if(!partial.has(n))partial.set(n,offset);
    }
  }
  const scores=new Map(), pairFrequency=new Map(), actionFrequency=new Map();
  for(const {people:ps} of nodes)for(const p of ps)for(const q of ps)if(p<q){
    const key=pairKey(p,q);
    pairFrequency.set(key,(pairFrequency.get(key)??0)+1);
  }
  for(const {people:ps,actions} of nodes)for(const p of ps)for(const a of actions){
    const key=JSON.stringify([p,a]);
    actionFrequency.set(key,(actionFrequency.get(key)??0)+1);
  }
  for (const n of nodes) {
    const c=n.c.source;
    const actor=actorHits(c)>0;
    const object=n.objects.some(term=>hit(term,{dfLimit:maxDf}));
    const location=list(c.location).some(hit);
    const semantic=actor && n.actions.length && n.people.some(p=>!isPlayer(p) && n.actions.some(a=>
      (actionFrequency.get(JSON.stringify([p,a]))<=maxDf || partial.has(n)) &&
      chunks.some(chunk=>chunk.actors.has(p) && chunk.actions.has(a))));
    const pair=n.people.some((p,i)=>n.people.slice(i+1).some(q=>{
      const key=pairKey(p,q);
      return pairs.has(key) && (pairFrequency.get(key)<=maxDf || partial.has(n) && !isPlayer(p) && !isPlayer(q));
    }));
    const score=Number(hit(c.threadTitle||c.title||''))*8+Number(object)*(actor?7:4)+Number(location)*(actor?5:3)
      +Number(pair)*4+Number(semantic)*3+Number(rare.has(n))*3;
    if(!score)continue;
    scores.set(c.id??c,score);
    matched.add(c);
    for(const id of list(c.thread_ids))linked.add(id);
  }
  const cue=r=>matched.has(r)||(r.id&&scores.has(r.id))||linked.has(r.thread_id)||r.history?.some(h=>linked.has(h.ref)||scores.has(h.ref))||false;
  const rowScore=r=>{
    let best=scores.get(r.id??r)??0;
    if(r.history?.length)for(const h of r.history){const s=scores.get(h.ref)??0;if(s>best)best=s;}
    if(r.historyIds?.length)for(const id of r.historyIds){const s=scores.get(id)??0;if(s>best)best=s;}
    return best;
  };
  return {names,resolve,actorHits,mentions:p=>mentionCounts.get(resolve(p))??0,cue,lexicon:{entries:[...people.values(),...(dictionary?.entries??[]).filter(e=>e.kind && e.kind!=='人物')]},score:rowScore,
    relation:(pair,rows)=>hasPair(pair.map(resolve)) || rows.some(({record:r})=>hit(r.stage??'') || list(r.searchCues).some(hit))
      || pair.some(p=>names.has(resolve(p)) && !isPlayer(resolve(p)))};
}

function snapshotVisible(r, before, keepRevocations = false) {
  return r && !r.disabled && (!r.revoked || keepRevocations) && !r.hidden && !r.is_hidden && !['retracted','superseded'].includes(r.lifecycleState)
    && (!Number.isFinite(before) || !(r.observed_tick >= before || r.tick >= before || r.floorRange?.[1] >= before ||
      r.floorSpans?.some(span => span?.[1] >= before) || r.sourceRefs?.some(ref => ref?.index >= before) ||
      sourceFloors(r).some(f => f >= before)));
}

function snapshotIndex(items) {
  const byCode = new Map(), byTitle = new Map();
  for (const entry of items) {
    byCode.set(entry.code, entry);
    const key = foldName(entry.title);
    if (key) byTitle.set(key, byTitle.has(key) ? null : entry);
  }
  return { items, byCode, byTitle };
}

function snapshotThreadIndex(items) {
  const byCode = new Map(), byId = new Map(), byTitle = new Map();
  for (const entry of items) {
    if (entry.code) byCode.set(entry.code.toUpperCase(), entry);
    if (entry.thread_id) byId.set(entry.thread_id, entry);
    if (entry.prev_ref) byId.set(entry.prev_ref, entry);
    for (const ref of entry.record?.historyIds ?? []) if (ref) byId.set(ref, entry);
    const key = foldName(entry.title);
    if (key) byTitle.set(key, byTitle.has(key) ? null : entry);
  }
  return { items, byCode, byId, byTitle };
}

function snapshotEvents(records, before, lexicon) {
  return consolidateEvolvingEvents((records.events ?? []).filter(e => snapshotVisible(e, before))
    .map(e => e.category === 'events' ? e : { ...e, category: 'events' }), { lazySummary: true, lexicon });
}

export function buildExistingEventIndex(records = {}, sourceMessages = [], dictionary = null, { limit = Infinity, maxFloorExclusive = Infinity, preparedEvents, cast, signals } = {}) {
  const { actorHits, cue, score:strength } = signals ?? snapshotSignals(records, sourceMessages, dictionary, cast);
  const consolidated = preparedEvents ?? snapshotEvents(records, maxFloorExclusive, dictionary);
  const scored = [];
  for (const ev of consolidated) {
    const maxF = Math.max(-1, ...(ev.sourceFloors ?? []));
    if (maxF >= maxFloorExclusive) continue;
    const active = !isTerminalThreadState(resolveThreadState(ev.eventStatus)) && !isTerminalThreadState(resolveThreadState(ev.state));
    const overlap = Math.max(0,...(ev.beats??[ev]).map(b=>strength?.(b)??Number(cue(b))));
    const required = overlap>0 || active && actorHits(ev)>0;
    if (!required && !active) continue;
    const score=overlap*4+Number(active)*2+(ev.salience??0);
    scored.push({ev,maxF,score,required});
  }
  scored.sort((a,b)=>Number(b.required)-Number(a.required)||(a.required?b.score-a.score:0)||b.maxF-a.maxF);
  const maxRequired = Number.isFinite(limit) ? limit : 24;
  let anchors=0, reqCount=0;
  const items = [];
  for (const { ev, required, maxF } of scored) {
    if (required) {
      if (reqCount++ >= maxRequired) continue;
    } else if (items.length >= limit || anchors++ >= 8) break;
    let summary;
    items.push({
      code: 'E' + (items.length + 1),
      id: ev.id,
      eventKey: ev.eventKey || ev.id,
      title: String(ev.title || recordTitle(ev)).trim(),
      status: ev.eventStatus || '进行中',
      time: narrativeText(ev.temporal?.occurredAt ?? ev.temporal) || '',
      participants: ev.participants ?? [],
      subjects: ev.subjects,
      knownBy: ev.knownBy ?? [],
      get summary() { return summary ??= summaryExcerpt(ev); },
      required, maxF,
    });
  }
  return snapshotIndex(items);
}

function milestoneSeed(events,limit,isStarred) {
  if(events.length<=limit)return events;
  const first=events[0], latest=events.at(-1);
  const floor=e=>(e.sourceFloors ?? []).at(-1) ?? -1;
  const chosen=new Set([first,latest]);
  const ranked=events.slice(1,-1).map(ev=>{
    const story=[ev.title,ev.description].join(' ');
    const turn=ev.turningPoint || ev.milestone || ev.provenance?.linked || ev.revisionCount>1 ||
      /初遇|初识|重逢|决裂|和解|定情|结盟|反目|告白|诀别|转折|成婚|重归|reunion|reconcil|breakup/iu.test(story) ||
      facets(story).some(a=>['breach','reveal','rescue','keepsake','betrayal'].includes(a));
    return {ev,star:Boolean(isStarred(ev)),turn:Boolean(turn),salience:Number(ev.salience??0)};
  });
  const best=ranked.slice().sort((a,b)=>b.salience-a.salience||b.turn-a.turn)[0];
  if(best)chosen.add(best.ev);
  const turns=ranked.filter(x=>x.turn).sort((a,b)=>b.salience-a.salience);
  if(turns.length && chosen.size<limit)chosen.add(turns[0].ev);
  while(chosen.size<limit) {
    let winner,score=-Infinity;
    for(const item of ranked) {
      if(chosen.has(item.ev))continue;
      const gap=Math.min(...[...chosen].map(p=>Math.abs(floor(p)-floor(item.ev))))/Math.max(1,floor(latest)-floor(first));
      const priority=Number(item.star)*100+Number(item.turn)*4+item.salience+gap*40;
      if(priority>score){score=priority;winner=item.ev;}
    }
    if(!winner)break;
    chosen.add(winner);
  }
  return events.filter(ev=>chosen.has(ev));
}

const snapshotCache = new WeakMap();

export function buildSummaryStateSnapshot(records = {}, sourceMessages = [], customModules = [], dictionary = null, { starredFloors = [], existingEventIndex = null, castingOverrides = {}, returnPlan = false, snapshotBudgetUnits = Math.max(18000, Math.min(40000, 12000 + sourceMessages.length * 520)) } = {}) {
  const batchFloors = sourceMessages.map(m => m?.index).filter(Number.isInteger);
  const minBatchFloor = batchFloors.length ? Math.min(...batchFloors) : Infinity;
  const cacheable = !returnPlan && !existingEventIndex && sourceMessages.length && Array.isArray(starredFloors);
  const signature = [];
  if (cacheable) {
    signature.push(JSON.stringify([sourceMessages.map(m=>[m?.index,m?.speaker??m?.name,m?.role,m?.isUser,m?.is_user,m?.text??m?.mes]),customModules,dictionary,starredFloors,castingOverrides,snapshotBudgetUnits]));
    for (const rows of [records.events,records.summaryView,records.commitmentChanges,records.entityFactChanges,records.relationshipChanges,records.personaChanges,records.performanceHints]) {
      if (!Array.isArray(rows)) {
        signature.push(JSON.stringify(rows));
        continue;
      }
      signature.push(rows.length);
      for (const row of rows) signature.push(JSON.stringify(row));
    }
    const cached = snapshotCache.get(sourceMessages);
    if (cached?.signature.length === signature.length && signature.every((part,i)=>part===cached.signature[i])) return cached.text;
  }
  records = { ...records };
  for (const key of ['events', 'summaryView', 'commitmentChanges', 'entityFactChanges', 'relationshipChanges', 'performanceHints', 'personaChanges']) {
    if (Array.isArray(records[key])) records[key] = records[key].filter(r => snapshotVisible(r, minBatchFloor, key === 'entityFactChanges'));
  }
  const signals = snapshotSignals(records, sourceMessages, dictionary);
  const mentionedPeople = signals.names;

  // 1. Last 2 macro summaries (or latest 2 events fallback) as brief continuity anchors
  const summaryViews = Array.isArray(records.summaryView) ? records.summaryView : [];
  const macros = summaryViews
    .filter(r => r?.summaryTier === 'macro')
    .sort((a, b) => Math.max(-1, ...sourceFloors(b)) - Math.max(-1, ...sourceFloors(a)))
    .slice(0, 2)
    .reverse()
    .map(m => ({
      time: narrativeText(m.temporal?.occurredAt ?? m.temporal) || '',
      summary: clipNarrative(m.text ?? m.description ?? '', 220),
    }));

  // 2. Active (non-terminal) long threads only — completed/canceled exit snapshot!
  const commitments = records.commitmentChanges ?? [];
  const folded = foldThreads(commitments, { asOf: minBatchFloor - 1 });
  const cueRefs = new Set(commitments.filter(signals.cue).map(r => r.id).filter(Boolean));
  const activeThreads = folded
    .filter(record => !isTerminalThreadState(record.state))
    .map(record => {
      const title = record.threadTitle || record.title || recordTitle(record);
      const actors = signals.actorHits(record);
      const cueHit = signals.cue(record) || record.history.some(h => cueRefs.has(h.ref));
      const matched = records.matchedThreadIds?.has(record.thread_id) === true
        || records.matchedThreadIds?.has(foldName(title)) === true
        || record.history?.some(h => records.matchedThreadIds?.has(h.ref)) === true;
      const cueMatch = cueHit || matched;
      const actorMatch = actors > 0;
      const cueStrength = signals.score?.(record) ?? 0;
      return {
        record,
        cueMatch,
        actorMatch,
        required: false,
        knownBy: record.knownBy ?? [],
        score: Number(cueMatch) * 12 + cueStrength * 2 + actors * 2 + (record.salience ?? 0),
        thread_id: record.thread_id,
        epoch: record.epoch,
        prev_ref: record.mutable_progress.ref,
        title,
        status: record.state === 'in_progress' || record.threadStatus === '推进中' ? '推进中' : '进行中',
        participants: record.participants ?? [],
      };
    })
    .sort((a, b) => Number(b.cueMatch) - Number(a.cueMatch) || Number(b.actorMatch) - Number(a.actorMatch) || b.score - a.score || b.record.mutable_progress.tick - a.record.mutable_progress.tick);
  let richThreadCount = 0;
  for (const t of activeThreads) {
    if (t.cueMatch ? richThreadCount < 16 : (t.actorMatch && richThreadCount < 12)) {
      t.required = true;
      richThreadCount++;
    }
  }
  activeThreads.forEach((t, i) => { t.code = 'T' + (i + 1); });

  // 3. Involved characters' compact relationship evolution chains (anti-bloat at 3,000 floors)
  const rels = Array.isArray(records.relationshipChanges) ? records.relationshipChanges : [];
  const roots = folded.filter(t => !isTerminalThreadState(t.state) && !t.ambiguous);
  const proofs = roots.some(t => t.proof_refs?.length || t.history?.some(h=>h.proof_refs?.length))
    ? retainEvidence([...commitments,...rels,...(records.entityFactChanges ?? []),...(records.events ?? [])],roots) : null;
  const relGroups = new Map();
  for (const r of rels) {
    if (!r || r.revoked || r.hidden || r.is_hidden || ['retracted','superseded'].includes(r.lifecycleState)) continue;
    if (!String(r.stage ?? '').trim() && !String(r.description ?? '').trim()) continue;
    const a = String(r.from ?? r.subject ?? '').trim();
    const b = String(r.to ?? r.object ?? '').trim();
    if (!a || !b) continue;
    const pairKey = JSON.stringify([r.scopeKey ?? r.scope,r.branch,r.visibility,r.epoch,r.relation_id ?? r.relationKey,[foldName(a),foldName(b)].sort()]);
    if (!relGroups.has(pairKey)) relGroups.set(pairKey, { pair: [a, b], rows: [] });
    relGroups.get(pairKey).rows.push({
      floor: Math.max(-1, ...sourceFloors(r)),
      stage: String(r.stage ?? '').trim(),
      record:r,
    });
  }
  const relationships = [...relGroups.values()]
    .filter(g => signals.relation(g.pair,g.rows))
    .map(g => {
      const ordered = g.rows.sort((x, y) => x.floor - y.floor);
      const compact = relationshipWindow(ordered.map(r=>r.record),4,proofs);
      const rawSteps = compact.rows
        .map(row => compact.durable(row) && row.description?.trim() ? row.description
          : String(row.stage ?? '').replace(/(?:^|\s)经过\s*[:：][\s\S]*$/u, '').trim() || String(row.description ?? '').trim().slice(0,40))
        .filter(Boolean);
      const dedupSteps = [];
      for (const st of rawSteps) {
        for (const seg of st.split(/\s*(?:->|→)\s*/u).map(s => s.trim()).filter(Boolean)) {
          if (dedupSteps.at(-1) !== seg) dedupSteps.push(seg);
        }
      }
      const chain = dedupSteps.join(' → ');
      return { pair: g.pair, chain, lastFloor: ordered.at(-1)?.floor ?? -1 };
    })
    .sort((a, b) => b.lastFloor - a.lastFloor)
    .slice(0, Math.min(18, Math.max(12, Math.round(sourceMessages.length * 0.4))))
    .map(({ pair, chain }) => ({ pair, chain }));

  // 4. Active summary-mode DIY definitions & their latest/evolved states
  const summaryMods = activeModules(customModules ?? []).filter(m => m.mode === 'summary');
  const diyDefinitions = summaryMods.map(m => ({
    moduleName: m.name,
    scope: m.scope ?? 'character',
    subject: m.subject ?? '',
    description: m.description ?? '',
    updateModeLabel: DIY_UPDATE_MODE_LABELS[m.updateMode ?? 'overwrite'] ?? '覆盖式',
    fields: m.fields ?? [],
  }));

  const diyStates = [];
  if (summaryMods.length) {
    const facts = Array.isArray(records.entityFactChanges) ? records.entityFactChanges : [];
    const grouped = new Map();
    for (const f of facts) {
      const parsed = parseModuleField(f?.field ?? f?.key ?? '');
      if (!parsed) continue;
      const mod = summaryMods.find(m => m.id === parsed.moduleId);
      const fieldDef = mod?.fields?.find(x => x.id === parsed.fieldId);
      if (!mod || !fieldDef) continue;
      const subject = String(f.entity ?? mod.subject ?? '全局').trim();
      const key = `${mod.id}|${fieldDef.id}|${foldName(subject)}`;
      if (!grouped.has(key)) grouped.set(key, { mod, fieldDef, subject, rows: [] });
      grouped.get(key).rows.push({ floor: Math.max(-1, ...sourceFloors(f)), val: narrativeText(factValue(f)) });
    }
    for (const g of grouped.values()) {
      const ordered = g.rows.sort((a, b) => a.floor - b.floor);
      const mode = g.fieldDef.updateMode ?? g.mod.updateMode ?? 'overwrite';
      const val = mode === 'evolve'
        ? ordered.slice(-4).map(r => r.val).join(' → ')
        : mode === 'append'
          ? ordered.slice(-3).map(r => r.val).join('；')
          : ordered.at(-1)?.val ?? '';
      if (!val) continue;
      diyStates.push({
        module: g.mod.name,
        subject: g.subject,
        field: g.fieldDef.label,
        updateModeLabel: DIY_UPDATE_MODE_LABELS[mode] ?? '覆盖式',
        value: val.slice(0, 180),
      });
    }
  }

  // 5. Existing character core attributes for mentioned actors (prioritized by 5-tier role weight!)
  const preparedEvents = snapshotEvents(records, Infinity, dictionary);
  annotateProvenance(preparedEvents, folded.filter(t => !isTerminalThreadState(t.state)));
  const roleAnalysis = analyzeCharacterAutoRoles(records, { dictionary:signals.lexicon, castingOverrides, preparedEvents });
  const rawCharFacts = Array.isArray(records.entityFactChanges) ? records.entityFactChanges : [];
  const charFactBuckets = new Map();
  for (const f of rawCharFacts) {
    if (!f || f.customModuleId || ['retracted', 'superseded'].includes(f.lifecycleState)) continue;
    const rawSubj = String(f.entity ?? f.subject ?? '').trim();
    const subj = sanitizePersonName(rawSubj) || rawSubj.split('\n')[0].trim();
    if (!subj || subj === '全局') continue;
    const key = signals.resolve(subj);
    if (!key || !mentionedPeople.has(key)) continue;
    if (!charFactBuckets.has(key)) {
      const rInfo = roleAnalysis.get(key);
      charFactBuckets.set(key, {
        subject: rInfo?.name ?? subj,
        rows: [],
        lastFloor: -1,
        weight: rInfo?.weight ?? 2,
        roleLabel: rInfo?.role && PERSONA_ROLES[rInfo.role] && rInfo.role !== 'unknown'
          ? `${PERSONA_ROLES[rInfo.role]}${rInfo.manualLocked ? '（用户锁定）' : ''}`
          : '',
      });
    }
    const bucket = charFactBuckets.get(key);
    bucket.rows.push({...f,entity:bucket.subject});
    bucket.lastFloor = Math.max(bucket.lastFloor, ...sourceFloors(f));
  }
  const maxCast = Math.min(12, Math.max(8, Math.round(sourceMessages.length / 4)));
  const castRank = b => b.weight * 4 + Math.min(12, signals.mentions?.(b.subject) ?? 0);
  const existingCharacterFacts = [...charFactBuckets.values()]
    .filter(b => b.weight >= 2)
    .sort((a, b) => castRank(b) - castRank(a) || b.lastFloor - a.lastFloor)
    .slice(0, maxCast)
    .map(b => ({
      subject: b.subject,
      roleLabel: b.roleLabel,
      facts: projectCharacterFacts(
        b.rows.filter(f => !['K_CHRONICLE','K_VOICE'].includes(facetKey(factKey(f)))),
        { limit: Infinity, asOf: minBatchFloor - 1, retainedIds: proofs }
      ).filter(f=>!f.historical).slice(0,b.weight>=4?6:4),
    }))
    .filter(b => b.facts.length > 0);

  // 5B. Rolling character chronicles + uncovered events & closed arcs for appearing non-mob cast
  const genericKnownRe = /^(?:公开|全员|众人|在场众人|所有人|大家)$/u;
  const personKnowsRecord = (rec, personKey) => {
    const known = Array.isArray(rec?.knownBy) ? rec.knownBy.filter(x => typeof x === 'string' && x.trim()) : [];
    if (!known.length || known.some(x => genericKnownRe.test(x.trim()))) return true;
    return known.some(x => signals.resolve(x) === personKey);
  };
  const softCapHint = weight => {
    if (weight >= 4) return '参考上限约300-400字（软上限，事少简写，重要长线可超出）';
    if (weight === 3) return '参考上限约150-250字（软上限，事少简写，有大事可超出）';
    return '参考上限约80-150字（软上限，只按实写一两句即可）';
  };
  const {floorSet}=resolveStarredFloors(starredFloors);
  const starredIds=new Set(starredFloors.map(x=>x?.sourceId).filter(Boolean));
  const isStarred=ev=>ev.pinned || isCardStarred(ev,floorSet) || ev.beats?.some(b=>b.sourceRefs?.some(ref=>starredIds.has(ref.sourceId)));
  const closedThreadsForSnapshot = folded.filter(t => isTerminalThreadState(t.state));
  const chronicleCandidates = new Map();
  for (const [key, b] of charFactBuckets.entries()) {
    if (b.weight >= 2) chronicleCandidates.set(key, { subject: b.subject, weight: b.weight, roleLabel: b.roleLabel, lastFloor: b.lastFloor, rows: b.rows });
  }
  for (const [key, rInfo] of roleAnalysis.entries()) {
    if (!key || rInfo.weight < 2 || chronicleCandidates.has(key)) continue;
    if (!mentionedPeople.has(key)) continue;
    const roleLabel = rInfo.role && PERSONA_ROLES[rInfo.role] && rInfo.role !== 'unknown'
      ? `${PERSONA_ROLES[rInfo.role]}${rInfo.manualLocked ? '（用户锁定）' : ''}`
      : '';
    chronicleCandidates.set(key, { subject: rInfo.name || key, weight: rInfo.weight, roleLabel, lastFloor: rInfo.lastFloor ?? -1, rows: [] });
  }
  const existingChronicles = [...chronicleCandidates.values()]
    .sort((a, b) => castRank(b) - castRank(a) || b.lastFloor - a.lastFloor)
    .slice(0, maxCast)
    .map(cand => {
      const key = signals.resolve(cand.subject);
      const rolling=projectCharacterFacts(cand.rows.filter(f=>['K_CHRONICLE','K_VOICE'].includes(facetKey(factKey(f)))),
        {limit:Infinity,asOf:minBatchFloor-1});
      const latestChron=rolling.find(f=>f.key==='K_CHRONICLE');
      const voice=rolling.find(f=>f.key==='K_VOICE')?.value;
      const count=latestChron?.chronicleNodes?.length??0;
      const compact=cand.weight>=4 ? count>15 && estimateUnits(latestChron.value)>550 : count>(cand.weight===3?10:6);
      const sinceFloor = latestChron ? latestChron.floor : -1;
      const pending = [];
      const myEvents = preparedEvents
        .filter(ev => {
          const evFloor = Math.max(-1, ...(ev.sourceFloors ?? []));
          if (evFloor < 0 || evFloor >= minBatchFloor || evFloor <= sinceFloor) return false;
          if (!(ev.participants ?? []).some(p => signals.resolve(p) === key)) return false;
          return personKnowsRecord(ev, key);
        })
        .sort((a, b) => Math.max(-1, ...(a.sourceFloors ?? [])) - Math.max(-1, ...(b.sourceFloors ?? [])));
      const eventPicks = latestChron
        ? myEvents.slice(-3)
        : milestoneSeed(myEvents,cand.weight>=4?12:cand.weight===3?6:3,isStarred);
      for (const ev of eventPicks) {
        const title = String(ev.title || recordTitle(ev)).trim();
        const brief = clipNarrative(String(ev.recallSummary || ev.description || ''), 56);
        const time=narrativeText(ev.temporal?.occurredAt ?? ev.temporal);
        if (title || brief) pending.push({floor:(ev.sourceFloors ?? []).at(-1) ?? -1,text:((isStarred(ev)?'★':'')+(time?'['+time+'] ':'')+(brief && !brief.startsWith(title) ? `${title}：${brief}` : (brief || title))).replace(/\s+/gu,' ').trim()});
      }
      const myClosed = closedThreadsForSnapshot
        .filter(t => {
          const tf = Math.max(-1, ...sourceFloors(t));
          if (tf < 0 || tf >= minBatchFloor || tf <= sinceFloor) return false;
          if (!(t.participants ?? []).some(p => signals.resolve(p) === key)) return false;
          return personKnowsRecord(t, key);
        })
        .sort((a, b) => Math.max(-1, ...sourceFloors(a)) - Math.max(-1, ...sourceFloors(b)))
        .slice(!latestChron && cand.weight>=4 ? -6 : -3);
      for (const t of myClosed) {
        const title = String(t.threadTitle || t.title || '').trim();
        const outcome = clipNarrative(String(t.mutable_progress?.delta || t.content || ''), 50);
        const stateText = threadStateLabel(t.state);
        pending.push({floor:sourceFloors(t).at(-1) ?? -1,text:`［${stateText}伏笔］${title}${outcome && outcome !== title ? `（${outcome}）` : ''}`.replace(/\s+/gu,' ').trim()});
      }
      const pendingUpdates=pending.sort((a,b)=>a.floor-b.floor).map(x=>x.text);
      if (!voice && !latestChron && !pendingUpdates.length) return null;
      return {
        subject: cand.subject,
        voice,
        roleHint: [cand.roleLabel, softCapHint(cand.weight),compact?'可合并重复的日常':''].filter(Boolean).join('｜'),
        chronicle: latestChron?.value ?? '',
        pendingUpdates,
      };
    })
    .filter(Boolean);

  // 6. Compact historical event quick-reference (≤ 12 relevant prior events with internal floor tags)
  const eventIdx = existingEventIndex ?? buildExistingEventIndex(records, sourceMessages, dictionary, { maxFloorExclusive: minBatchFloor, preparedEvents, signals });
  const relevantIds=new Set(eventIdx.items.filter(e=>e.required!==false).map(e=>e.id));
  const dirCards = [
    ...(Array.isArray(records.events) ? records.events.map(e => ({ ...e, category: 'events' })) : []),
    ...(Array.isArray(records.summaryView) ? records.summaryView.map(s => ({ ...s, category: 'summaryView' })) : []),
  ];
  const directoryRows = dirCards.length ? buildEventDirectory(dirCards, { starredFloors, deltaEvents: preparedEvents }) : [];
  const historicalDirectory = selectDirectoryForSummarySnapshot(directoryRows.filter(r=>relevantIds.has(r.id)), new Set(), {
    maxFloorExclusive: minBatchFloor,
    limit: 12,
  });

  const events = eventIdx.items;
  const requiredEvents = events.filter(e => e.required !== false);
  const activeAnchors = events.filter(e => e.required === false);
  const requiredThreads = activeThreads.filter(t => t.required).length;
  const coreExtras = { existingChronicles, relationships, existingCharacterFacts, diyDefinitions };
  const coreExtraCount = Object.values(coreExtras).reduce((n, a) => n + a.length, 0);
  const tailExtras = { diyStates: diyStates.slice(0, 24), recentMacros: events.length ? [] : macros.slice().reverse(), historicalDirectory };
  const tailExtraCount = Object.values(tailExtras).reduce((n, a) => n + a.length, 0);
  const details = requiredEvents.length;
  const max = coreExtraCount + details + tailExtraCount + activeAnchors.length;

  function at(level) {
    const threadCount = activeThreads.length;
    let left = level;
    const state = {};
    const richEvents = Math.min(requiredEvents.length, left);
    left = Math.max(0, left - richEvents);
    for (const [key, values] of Object.entries(coreExtras)) {
      state[key] = values.slice(0, left);
      left = Math.max(0, left - state[key].length);
    }
    for (const [key, values] of Object.entries(tailExtras)) {
      state[key] = values.slice(0, left);
      left = Math.max(0, left - state[key].length);
    }
    state.recentMacros.reverse();
    state.activeThreads = activeThreads.map(t => {
      if (!t.required) return { ...t, compact: true, trigger: t.record.mutable_progress?.next_trigger || t.record.immutable_anchor?.origin_text || t.record.content || t.title };
      return t.full ??= { ...t, ...renderThreadParts(t.record, 260) };
    });
    state.existingEvents = requiredEvents.map((e, i) => i < richEvents ? e : {
      code: e.code, id: e.id, eventKey: e.eventKey, title: e.title, status: e.status, compact: true,
      participants: e.participants, subjects: e.subjects, knownBy: e.knownBy, maxF: e.maxF,
    }).concat(activeAnchors.slice(0, left));
    if (!existingEventIndex) {
      state.existingEvents.sort((a, b) => a.maxF - b.maxF);
      state.existingEvents = state.existingEvents.map((ev, i) => ({ ...ev, code: 'E' + (i + 1) }));
    }
    return {
      text: renderSummaryStateSnapshot(state),
      existingEventIndex: snapshotIndex(state.existingEvents),
      existingThreadIndex: snapshotThreadIndex(state.activeThreads),
      trace: { snapshotBudgetUnits, level, max, requiredEvents: requiredEvents.length, requiredThreads, events: state.existingEvents.length,
        threads: threadCount, richThreads: requiredThreads, richEvents, totalEvents: events.length, totalThreads: activeThreads.length },
    };
  }
  let result = at(max);
  if (!existingEventIndex && estimateUnits(result.text) > snapshotBudgetUnits) {
    let low = 0, high = max;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      const view = at(mid);
      if (estimateUnits(view.text) > snapshotBudgetUnits) high = mid;
      else { low = mid; result = view; }
    }
    if (!low) result = at(0);
  }
  if (returnPlan) return { at, max, initial: result };
  if (cacheable) snapshotCache.set(sourceMessages, { signature, text: result.text });
  return result.text;
}

export function reconcileMemo2Records(records = {}) {
  const aliases = {};
  for (const sv of records.summaryView ?? []) {
    if (sv?.newAliases && typeof sv.newAliases === 'object') {
      for (const [canon, list] of Object.entries(sv.newAliases)) {
        const cleanList = parseInlineList(list);
        if (!canon.trim() || !cleanList.length) continue;
        aliases[canon.trim()] = [...new Set([...(aliases[canon.trim()] ?? []), ...cleanList])];
      }
    }
  }

  const activeThreads = [];
  const archivedThreads = [];
  for (const item of foldThreads(records.commitmentChanges)) {
    if (isTerminalThreadState(item.state)) archivedThreads.push(item);
    else activeThreads.push(item);
  }

  return {
    aliases,
    activeThreads: activeThreads.sort((a, b) => Math.max(-1, ...sourceFloors(b)) - Math.max(-1, ...sourceFloors(a))),
    archivedThreads: archivedThreads.sort((a, b) => Math.max(-1, ...sourceFloors(b)) - Math.max(-1, ...sourceFloors(a))),
  };
}
