import { anchorNarrative, anchorStoryTime } from './product-narrative.js';
import { extractCleanNarrativeText } from './memo2-summary.js';
import { materialize,track,plan,quoteIntent,continuityBeat,canStageKnow as stageKnows } from './v4-graph.js';
import { packViews } from './v4-pack.js';
import { rankPool,quoteBacktrack,microEvidence,lineage,liveChanges } from './v4-evidence.js';
import { clipNarrative } from './memo2-render.js';
import { annotateProvenance, verifiedLiveThread, liveProjection } from './memo2-context.js';
import { estimateUnits, clone } from './utils.js';
import { buildDictionary, isScenePerson, personLexicon } from './product-dictionary.js';
import { foldName } from './persona-identity.js';
import { renderRecallYaml, stripProvenanceFloors } from './memo2-yaml.js';
import { chronicleNodes, foldThreads, isTerminalThreadState, facetKey, projectCharacterFacts, threadStateLabel } from './memo2-schema.js';
import { characterRecordSubjects, factKey } from './product-person-profiles.js';
import { resolveStarredFloors, isCardStarred } from './product-starred-floors.js';
import { buildEventDirectory, indexLocalBeats, selectColdDirectoryForRecall } from './memo2-directory.js';
import { snipeRawFloorDetails } from './memo2-raw-sniper.js';
import { buildEntityConceptGraph, expandConceptualQuery, prepareSceneAndQueryExpansion } from './memo2-recall-graph.js';
import { extractSceneSignals, sceneBranches } from './product-recall-packing.js';
import { buildActiveThreads, packActiveStateLanes,projectBeat,relationshipVersions } from './memo2-recall-active.js';

export {buildEntityConceptGraph,expandConceptualQuery,buildActiveThreads};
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
 * Full Memo 3.0 Three-Tier YAML Recall Entrypoint.
 * Returns the exact result contract expected by `application/recall.js` & UI.
 */
export function memo2Budgets(settings={},includeDirectory=true) {
  const units=v=>v==null||v===''||!Number.isFinite(+v)?null:Math.max(0,Math.min(60000,Math.floor(+v)));
  const total=units(settings.retrievalBudgetUnits)??10000;
  const keys=['recentBudgetUnits','activeStateBudgetUnits','coldRecallBudgetUnits','directoryBudgetUnits'];
  const weights=[36,28,28,8];
  const tiers=keys.map(k=>total?units(settings[k]):0);
  const explicit=tiers.every(v=>v!==null);
  if (!includeDirectory || settings.directoryInjectionEnabled===false) {
    tiers[3]=0;
    weights[0]+=weights[3];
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
  const [recentBudget,activeStateBudget,coldBudget,directoryBudget]=tiers;
  const totalBudgetUnits=explicit ? sum() : total;
  const envelope=Math.min(totalBudgetUnits,settings.retrievalBudgetUnits==null&&explicit?60000:total);
  const limit=units(settings.coldRecallLimit)??Math.max(4,Math.min(16,Math.round(coldBudget/450)));
  return {recentBudget,activeStateBudget,coldBudget,directoryBudget,totalBudgetUnits,envelope,
    coldRecallLimit:coldBudget?limit:0};
}

export async function recallMemoryMemo2(cards, query, settings, {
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
  directiveOverrides = {},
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
    c && !c.hidden && !c.is_hidden && !(c.category==='relationshipChanges' && c.disabled) &&
    !['retracted', 'superseded'].includes(c.lifecycleState) &&
    (!excludedSet || !excludedSet.has(c.id))
  );
  const { floorSet: starredFloorSet } = resolveStarredFloors(starredFloors);
  const lastMessage = liveChat?.at(-1);
  playerName ||= (lastMessage?.is_user || lastMessage?.role==='user') && lastMessage.name || '';
  let dictionaryInput = dictionary ?? buildDictionary(activeCards, { playerName, aliases: settings.aliases, automatic: settings.dictionaryEnabled !== false });

  const directiveNames=Object.keys(directiveOverrides??{}).filter(name=>directiveOverrides[name]?.length);
  if(directiveNames.length){
    const known=new Set(dictionaryInput.entries.flatMap(e=>[e.name,...(e.aliases??[]),...(e.ambiguous??[])]).map(foldName));
    const missing=directiveNames.filter(name=>!known.has(foldName(name))).map(name=>({name,kind:'人物',aliases:[]}));
    if(missing.length)dictionaryInput={...dictionaryInput,entries:[...dictionaryInput.entries,...missing]};
  }
  const view = archiveProjection(indexCache, scopeKey, revision, activeCards, dictionaryInput, playerName, castingOverrides);
  const lexicon = view.lexicon ??= personLexicon(dictionaryInput,playerName);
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
    expansion,
    latestSummarizedFloor,
    warmSpan,
    hotCutoff,
    warmCutoff,
    carriedTopics,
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

  // Multi-turn main-scene cast continuity: if the latest short slice had no non-player character
  // (e.g. long >2k reply ending in pronouns/first-person POV, or short continuation turn),
  // scan the cleaned main-scene prose of the prior 1-2 assistant turns (stopping at scene breaks).
  const playerFold = foldName(cleanPlayer);
  const hasNonPlayerPresent = [...presentPeople].some(p => p && p !== playerFold);
  if (!hasNonPlayerPresent && Array.isArray(liveChat) && liveChat.length >= 2) {
    const sceneBreakRe = /(?:次日|第二天|隔天|数日后|几天后|一周后|回到家中|抵达.+后|告别后|分别后|转场|镜头切)/u;
    let scannedTurns = 0;
    for (let i = liveChat.length - 1; i >= Math.max(0, liveChat.length - 6) && scannedTurns < 2; i--) {
      const m = liveChat[i];
      if (!m || m.is_hidden || m.hidden || m.is_system || m.role === 'system' || m.is_user || m.role === 'user') continue;
      scannedTurns++;
      const [mainRaw] = sceneBranches(String(m.mes ?? m.text ?? m.content ?? ''));
      const mainProse = extractCleanNarrativeText(mainRaw, settings);
      if (!mainProse) continue;
      const recovered = extractSceneSignals(mainProse, lexicon, [], cleanedFocusQuery);
      for (const name of recovered.presentPeople ?? []) {
        const k = foldName(canonical(name));
        if (!k || k === playerFold || casualPeople.has(k)) continue;
        presentPeople.add(k);
        activePeople.add(k);
      }
      if ([...presentPeople].some(p => p && p !== playerFold)) break;
      if (sceneBreakRe.test(mainProse.slice(-600))) break;
    }
  }

  const budgets=memo2Budgets(settings,includeDirectory);
  const {activeStateBudget,directoryBudget,envelope}=budgets;
  const remote = new Set();
  if (triggeredCast.length) {
    const known = new Set((lexicon.entries ?? []).filter(isScenePerson).map(e=>e.name));
    for (const actor of triggeredCast) {
      const key = foldName(actor);
      if (known.has(actor) && !presentPeople.has(key) && canonical(actor)===actor) remote.add(key);
      if (remote.size===4) break;
    }
  }
  const eligible = new Set();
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
    return core;
  };
  if (liveChat?.length && (settings.narrativeExtraction || settings.excludedTags)) {
    const source = liveChat;
    const projected = new Map();
    liveChat = new Proxy(source, {
      get(chat, key) {
        if (typeof key !== 'string' || !/^\d+$/u.test(key) || !chat[key]) return Reflect.get(chat, key);
        if (projected.has(key)) return projected.get(key);
        const message = chat[key];
        const raw = String(message.mes ?? message.text ?? message.content ?? '');
        const visible = extractCleanNarrativeText(raw, settings);
        let cursor = 0, masked = '';
        for (const line of visible.split('\n')) {
          if (!line) continue;
          const start = raw.indexOf(line, cursor);
          if (start < 0) continue;
          masked += ' '.repeat(start - cursor) + line;
          cursor = start + line.length;
        }
        const result = {...message, text:masked, mes:masked, content:masked};
        projected.set(key, result);
        return result;
      }
    });
  }
  const live = liveProjection(liveChat, latestSummarizedFloor, cleanPlayer);
  const folded = view.folded ??= foldThreads(view.graph.commitments);
  const openThreads = folded.filter(t => !isTerminalThreadState(t.state) && !verifiedLiveThread(t,live).closed);
  const archivedThreads = folded.filter(t => isTerminalThreadState(t.state));
  if(!view.inv||view.open.length!==openThreads.length||openThreads.some((t,i)=>t!==view.open[i])){
    view.inv=materialize(view.graph.records,[],emit => { view.participation = indexLocalBeats(view.graph.events,emit,view.graph.macros,view.graph.floorMemo); },openThreads,lexicon,canonical);
    annotateProvenance(view.inv.deltas,openThreads);
    view.open=openThreads;
  }
  const inv=view.inv,{deltas}=inv;
  const newest = (a,b) => b.last-a.last||Number(isCardStarred(b,starredFloorSet))-Number(isCardStarred(a,starredFloorSet))||
    Number(!!b.provenance?.linked)-Number(!!a.provenance?.linked)||(b.salience??0)-(a.salience??0)||(b.importance??0)-(a.importance??0)||String(a.id).localeCompare(String(b.id));
  const liveVisibleStart = Math.max(0,(liveChat?.length ?? 0)-6);
  const recent = deltas.filter(c => c.last >= warmCutoff).sort(newest);


  const invMs=performance.now()-startedAt;
  const stage=track(inv,cleanedFocusQuery,liveChat,activePeople,presentPeople,casualPeople,foldName(cleanPlayer),liveChat?.length?liveChat.length-1:latestSummarizedFloor);
  for(const p of [...activePeople,...remote,...stage.explicit])eligible.add(p);
  const prevLiveMsg = liveChat?.length >= 2 ? liveChat.at(-2) : null;
  const rawPrevTurn = prevLiveMsg && !prevLiveMsg.is_user && prevLiveMsg.role !== 'user'
    ? String(prevLiveMsg.mes ?? prevLiveMsg.text ?? prevLiveMsg.content ?? '')
    : '';
  const latestSceneTurn = rawPrevTurn
    ? extractCleanNarrativeText(rawPrevTurn.split(/【平行线[｜|]/u)[0].replace(/<((?:[a-z0-9]+_)?parallel(?:_line)?)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, ' '), settings).slice(-900)
    : cleanedScene.slice(-600);
  expansion.player=stage.player;
  expansion.scene=cleanedScene;
  expansion.latestSceneTurn=latestSceneTurn;
  expansion.hotCutoff=hotCutoff;
  expansion.hotSpan=Math.max(10, Number(settings.hotWindowFloors) || 50);
  expansion.anchorFloor=Math.max(latestSummarizedFloor, (liveChat?.length ?? 0) - 1);
  expansion.liveVisibleStart=liveVisibleStart;
  expansion.archivedThreads=archivedThreads;
  expansion.sceneTopics=(sceneSignals.sceneTopics??[]).map(foldName).filter(x=>x.length>=2&&!inv.aliases.has(x)&&!commonTerms.has(x));
  const request=plan(inv,cleanedFocusQuery,stage,eligible,expansion,starredFloorSet);
  expansion.rareQueryTerms.push(...request.topical);
  expansion.queriedActors=stage.explicit;
  expansion.topical=request.grounded;
  expansion.awakeEvents=new Set(request.rows.filter(x=>x.r.has('arc') || x.r.has('scene')).map(x=>x.n.id));
  const awake=openThreads.filter(t=>request.wake.has(t.id)||request.support.has(t.id));
  const state=packActiveStateLanes({
    activeCards,deltas,recent,openThreads:awake,folded:awake,lexicon,view,settings,customModules,castingOverrides,
    playerName,cleanPlayer,cleanedScene,cleanedFocusQuery,historyIntent,canonical,eligible,activePeople,presentPeople,
    casualPeople,pendingCast,remote,paired,expansion,commonTerms,latestSummarizedFloor,warmSpan,warmCutoff,hotCutoff,
    activeStateBudget,live,liveChat,deliveredState,
  });
  const {isContradictedLater,retainsGuard,expiredGuards,retainedIds,delivered,casualDeferredDecisions}=state;
  const stateMs=performance.now()-startedAt-invMs;
  const guards=state.guards;
  const projection={chosenGuards:guards,eligible,canonical,warmCutoff,isContradictedLater,retainsGuard,expansion};
  const {ordered,trace:rr,ms}=await rankPool(inv,request,cleanedFocusQuery,settings,reranker,signal,casualPeople);
  const onlineTrace={rerank:rr};
  const atoms=[];
  const add = (key,id,full,required=false,small=null,elasticBurst=false) => {
    if (key === 'activeThreads' || key === 'warmMacros') {
      full = anchorNarrative(full);
      if (small) small = anchorNarrative(small);
    }
    atoms.push({key,id,full,small,required,elasticBurst});
  };
  for(const g of guards)add('epistemicGuards',g.id,g,g.required,g.clue?{...g,clue:null}:null);
  const quote=settings.rawDetailSniperEnabled===false?null:quoteBacktrack(inv,ordered,stage,cleanedFocusQuery,liveChat,settings.storyDate||sceneTime,canonical,settings.excludedTags);
  if(quote)add('rawDetailSnippets','quote:'+quote.floor,quote,true);
  for (const recorded of state.threads) {
    const newer = liveChat && Number.isFinite(recorded.floor) && recorded.floor < liveChat.length - 2;
    const t = newer ? {...recorded, status:'上次记录时' + (recorded.status || '未结') + '，后来的变化以对话为准'} : recorded;

    if(request.support.has(t.id)&&!request.wake.has(t.id)){
      const summaryText=t.origin&&t.progress&&t.origin!==t.progress?`${t.origin}；${t.progress}`:(t.progress||t.content);
      add('activeThreads',t.id,{...t,origin:'',history:'',progress:'',compact:true,content:clipNarrative(summaryText,110)});
    }
    if(request.wake.has(t.id))add('activeThreads',t.id,t,true,{...t,origin:'',history:'',progress:'',compact:true,content:clipNarrative(t.progress||t.content,36)});
  }
  const matchCache = new Map();
  function matches(body) {
    if (!matchCache.has(body)) matchCache.set(body,request.grounded.filter(term => body.includes(term)));
    return matchCache.get(body);
  }
  const itemExits = new Map();
  function currentInventory(value, owner, floor) {
    if (!itemExits.has(owner)) {
      const exits = [];
      for (const beat of deltas) {
        if (!beat.participants?.some(name => foldName(canonical(name)) === owner)) continue;
        const text = String(beat.description ?? beat.content ?? '');
        for (const match of text.matchAll(/(?:取出|拿出|掏出|将|把)([^。；！？\n]{2,96}?)(?:放回|放到|归还|交还|交给|送给|还给|递给|退还|留在)/gu)) {
          const prefix = text.slice(Math.max(0, match.index - 48), match.index).split(/[。；！？]/u).at(-1);
          if (!foldName(prefix).includes(owner) || /(?:没有|并未|不曾|准备|打算|想要|拒绝|如果|假如|不要|别|没|不|未).{0,6}$/u.test(prefix)) continue;
          for (const item of match[1].split(/[、，和与及]/u)) {
            if (item.length >= 2) exits.push({item, last:beat.last});
          }
        }
      }
      itemExits.set(owner, exits);
    }
    const exits = itemExits.get(owner);
    if (!exits.length) return value;
    return value.split(/([、，；])/u).filter((part, index, parts) => {
      const item = (index % 2 ? parts[index+1] : part).replace(/等物品?$/u,'');
      if (item.length < 2) return true;
      return !exits.some(exit => exit.last > floor && exit.item.endsWith(item.slice(-2))
        && (item.endsWith(exit.item) || exit.item.endsWith(item) || /的|代管|收存/u.test(item)));
    }).join('').replace(/^[、，；]+|[、，；]+$/gu,'');
  }
  const primary=stage.explicit,profiled=new Set();
  for(const row of state.facts){
    const key=foldName(row.subject),major=state.roleWeightOf(key)>=4||key===expansion.player;
    if(!major&&!presentPeople.has(key)&&!row.triggered&&!row.facts.some(f=>/指令|要求|directive/i.test(f.label)))continue;
    if (state.roleWeightOf(key) <= 1 && !primary.has(key) && !row.triggered && !row.facts.some(f=>/指令|要求|directive/i.test(f.label))) continue;
    const budget=major?500:200;
    const facts=[],priority=f=>request.topical.filter(k=>foldName(f.value).includes(k)).length+Number(!!f.queried),rank=f=>Number(/指令|要求|directive/i.test(f.label))*3+Number(/物品|能力|身份|持有|携带|背包|技能/.test(f.label));
    let used=estimateUnits(row.subject)+8;
    for(let f of row.facts.slice().sort((a,b)=>priority(b)-priority(a)||rank(b)-rank(a))){
      if (!f.live && !f.historical && !f.isUserConfirmed && /物品|持有|背包|携带|inventory/i.test(f.label)) {
        const value = currentInventory(f.value, key, f.floor);
        if (!value) continue;
        if (value !== f.value) f = {...f, value};
      }
      if (liveChat?.length && !f.live && !f.isUserConfirmed && !f.historical &&
          /衣着|穿着|服饰|着装|装束|outfit|clothing/iu.test(f.label) &&
          !(Number.isInteger(f.floor) && f.floor>=liveVisibleStart)) {
        f = {...f,historical:true};
      }
      const cost=estimateUnits([f.label,f.value].join(' '))+5;
      if(!rank(f)&&/外貌|眼睛|发色|衣着|外观|appearance|outfit/i.test(f.label)&&
        !stage.soft.length&&!request.grounded.some(k=>foldName(f.value).includes(k))&&
        !/穿|相貌|打扮|长相|装束|衣服|外表|发型|外貌|wear|appearance|looks? like/i.test(cleanedFocusQuery))continue;
      if(!f.live&&!f.historical&&/物品|持有|背包|携带|inventory/i.test(f.label)&&!f.isUserConfirmed){
        const subject=foldName(f.value);
        const transfer=state.facts.some(other=>other!==row&&other.facts.some(later=>
          later.floor>f.floor&&!later.historical&&/物品|持有|背包|携带|inventory/i.test(later.label)&&
          /收下|接过|转交|获赠|收到|received/i.test(later.value)&&foldName(later.value).includes(key)&&
          request.grounded.some(k=>subject.includes(k)&&foldName(later.value).includes(k))));
        if(transfer){if(!historyIntent||used+cost>budget)continue;facts.push({...f,historical:true});used+=cost;continue}
      }
      if(rank(f)>=3){add('characterFacts','directive:'+f.source_ref,{...row,facts:[f]},true);continue}
      if(!presentPeople.has(key)&&!major&&!row.triggered&&facts.length)continue;
      if(used+cost>budget){
        if(facts.length||!priority(f)&&!/身份|技能|能力|物品|指令/.test(f.label))continue;
        const length=Math.max(1,budget-used-estimateUnits(f.label??'')-6);
        const raw=String(f.value??''),needle=matches(foldName(raw))[0],pos=needle?foldName(raw).indexOf(needle):0;
        const value=clipNarrative(raw.slice(Math.max(0,pos-Math.floor(length/3))),length);
        if(length>8)facts.push({...f,value});used=budget;continue;
      }
      facts.push(f);used+=cost;
    }
    if(facts.length){
      profiled.add(key);
      add('characterFacts','person:'+key,{...row,facts},major||presentPeople.has(key),{...row,facts:facts.slice(0,1)});
    }
  }
  for(const p of stage.explicit)if(!profiled.has(p)&&!presentPeople.has(p)&&settings.personaEnabled!==false)
    add('characterFacts','identity:'+p,{subject:canonical(p),facts:[{label:'身份',value:canonical(p)}]},true);
  for (const relation of state.relations) {
    const variants = relationshipVersions(relation);
    atoms.push({key:'relationships',id:relation.latestCard?.id ?? relation.pair.join('-'),full:relation,small:variants.at(-1),required:relation.relevance===2,variants});
  }
  for(const d of state.diy)add('diyItems',d.record?.id??d.label,d,d.record?.recallMode==='always');
  const sceneDelta = settings.rawDetailSniperEnabled !== false && !quote ?
    liveChanges(liveChat, cleanedScene, latestSummarizedFloor, request.grounded, {}) : null;
  const deltaText = foldName(sceneDelta?.text || '');
  const sceneText = foldName(cleanedScene);
  const directRecall = historyIntent || quoteIntent(cleanedFocusQuery);
  const rawEvidence = new Set();
  function offerSnippet(id, snippet) {
    const key = foldName(snippet.text);
    if (!key || rawEvidence.has(key) || sceneText.includes(key)) return;
    rawEvidence.add(key);
    add('rawDetailSnippets', id, snippet);
  }
  const selected=[],seen=new Set(),seenRoots=new Set(),seenTitles=new Set(),chosenByRoot=new Map(),mergedSnippets=[],priorityIds=new Set(guards.filter(g=>g.required).map(g=>g.event?.id).filter(Boolean));
  const recentIds=new Set(recent.map(c=>c.id));
  function scopeKnowledge(item) {
    const card = item.card;
    if (!item.knownBy?.length) return;
    const narrative = [item.title,item.body,item.summary,...(item.evolutionSteps ?? [])].filter(Boolean).join(' ');
    const privateThought = /心想|心里|心中|心底|内心|暗自|暗中|盘算|回忆|回想|忆起|忆及|想起|想到|猜测|揣测|打算|念头|动机|独白|没说出口|未说出|\b(?:privately|recalled|thought to|silently)\b/iu.test(narrative);
    const subjective = /决定|下定决心|决心|想要|意图|计划着|看出|识破|料到|deliberated|intended|decided|担心|担忧|焦虑|羡慕|嫉妒|后悔|看穿|意识到|害怕|惦记|感到|恐惧|顾虑|揣摩|忐忑|认定|介意|忧虑|怀疑|worried|envied|feared|regretted|suspected/iu.test(narrative);
    const personalCounter = /(?:值|点|分数?|积分|余额|经验|好感度|points?|xp|score)\s*(?:[+＋\-−]\s*\d+|增加|减少|上升|下降)/iu.test(narrative);
    const pendingContact = /未接通|未接听|未接起|还没接|尚未接|接通前|响铃中|没有接听|unanswered|not (?:yet )?connected/iu.test([card.infoGap,narrative].join(' '));
    const separated = /挂断|挂了电话|断线|通话结束|离开后|离场后|走后|背着|避开众人|\b(?:hung up|after leaving|disconnected)\b/iu.test(narrative);
    const limited = /独自|私下|偷偷|瞒着|隐瞒|假装|伪装|谎称|掩饰|不知情|暗示|内心|心声|心想|自言自语|盘算|并未告诉|没有告诉|心里|对外宣称|未察觉|未发觉|不知不觉|暗忖|悄悄|心头|腹诽|心念|心下|心道|心中|默念|私聊|私信|传音|独白|以为|怀疑|推测|认为|猜想/u.test(narrative);
    const narration = /(?:视角|叙事|旁白|转场|剧情|镜头|时间线).{0,12}(?:切换|转到|转换|跳至|要求)|(?:要求|切换|转到|改用|转为|跳到).{0,16}(?:视角|叙事|旁白|转场|剧情|镜头|时间线)|\b(?:narration|point of view|pov switch)\b/iu.test(narrative);
    if (!privateThought && !separated && !narration && !limited && !pendingContact && !subjective && !personalCounter) return;
    const limits = [];
    if (narration) limits.push('叙事要求不属于角色经历或听到的话');
    if (limited && !privateThought) limits.push('私下的事和个人判断不算大家的共识');
    if (privateThought) limits.push('没说出口的心思和回忆只有本人知道');
    if (subjective && !privateThought) limits.push('当事人的感受、判断和打算，没说出口就只有本人知道');
    if (personalCounter) limits.push('个人数值的变化只有实际看到提示的人知道');
    if (pendingContact) limits.push('接通前，通话双方都看不到也听不到对面发生的事');
    if (separated) limits.push('离场或断线的人不知道之后的事，除非后来有人转告');
    const id = 'scope:' + card.id;
    const text = '「' + item.title + '」中，' + item.knownBy.join('、') + '各自只知道亲见亲闻的部分。' + limits.join('。');
    add('epistemicGuards', id, {id, text, floor:card.last, card, scopeOnly:true, required:true}, true);
    item.knownBy = [];
  }
  const isPreWindow = node => node.last >= warmCutoff && node.last < liveVisibleStart;
  const isGap = value => !!value && !/^(?:无|没有|暂无|none|null|n\/a)[。.]?$/iu.test(String(value).trim());
  function visibleEcho(node) {
    const card = node.c;
    if (!liveChat?.length || !node.floors.length || node.last < liveVisibleStart ||
        !node.floors.every(floor => floor >= liveVisibleStart && floor < liveChat.length)) return false;
    if (card.pinned || card.starred || node.floors.some(floor => starredFloorSet.has(floor)) ||
        isGap(card.infoGap) || card.awareness?.length || priorityIds.has(card.id) || node.actions.includes('transfer') ||
        node.actions.includes('secret') || /心想|心里|心中|暗中|暗自|盘算|打算|猜测|未说|没说|动机|私下|悄悄|独白|内心|privately|motive|silently/iu.test(node.body)) return false;
    return !matches(node.body).some(term => !sceneText.includes(term));
  }
  const usedNotes = new Set();
  const choose=(x,mandatory=false)=>{
    const c=x.n.c;
    const rootKey = inv.roots.get(x.n.id) ?? c.eventKey ?? c.id;
    const titleKey = foldName(c.title || '');
    if(seen.has(c.id) || visibleEcho(x.n))return;
    const hitTerms = matches(x.n.body).slice().sort((a,b) => b.length - a.length);
    if (!c.pinned && (seenRoots.has(rootKey) || (titleKey && seenTitles.has(titleKey)))) {
      const existing = chosenByRoot.get(rootKey) ?? (titleKey ? chosenByRoot.get('t:' + titleKey) : null);
      if (existing && hitTerms.length) {
        const curFold = foldName(existing.full?.body || existing.full?.summary || '');
        const missing = hitTerms.filter(t => t.length >= 2 && !curFold.includes(t));
        const rawDesc = String(c.description || c.text || c.content || c.recallSummary || '').trim();
        if (missing.length && rawDesc) {
          const snippet = anchorStoryTime(clipNarrative(rawDesc, 160, { matchedTerms: missing }));
          if (snippet && !curFold.includes(foldName(snippet))) {
            seen.add(c.id);
            mergedSnippets.push({ text: foldName(snippet), witnesses: x.witnessCount ?? 0 });
            const prefix = '相关早先节点：';
            for (const variant of ['full', 'small']) {
              if (!existing[variant]) continue;
              const field = existing.key === 'warmMacros' ? 'summary' : 'body';
              const prevText = String(existing[variant][field] || '');
              const addPiece = variant === 'small' ? clipNarrative(snippet, 96, { matchedTerms: missing }) : snippet;
              if (!foldName(prevText).includes(foldName(missing[0]))) {
                existing[variant] = { ...existing[variant], [field]: [prevText, prefix + addPiece].filter(Boolean).join('\n') };
              }
            }
          }
        }
      }
      return;
    }
    seen.add(c.id);seenRoots.add(rootKey);if(titleKey)seenTitles.add(titleKey);selected.push(x);
    const hot=c.last>=hotCutoff,active=recentIds.has(c.id);
    const key=hot?'hotMicros':'coldItems';
    const item = anchorNarrative(projectBeat(c,c.pinned ? 1200 : 650,{...projection, matchedTerms: hitTerms}));
    if (item.evolutionSteps) item.evolutionSteps = item.evolutionSteps.map(anchorStoryTime);
    if (liveChat && c.last < liveChat.length - 2) {
      if (item.status) item.status = '记录时' + item.status;
      if (!item.time) item.time = '此前，具体时间不明';
    }
    item.aftermath=anchorStoryTime(c.aftermath);item.reasons=[...x.r.keys()];item.score=x.rr??x.median;
    const preWindow = isPreWindow(x.n);
    if (preWindow && /(?:升级|升至|晋升|升到|突破|升为|修到|达到|踏入|进阶|promoted|advanced).{0,10}(?:级|阶|境|段|level|rank)/iu.test(x.n.body) &&
        /(?:以为|认为|猜测|推测|自称|估计|猜想|以为|推断|觉得|suppose|believe)/iu.test(x.n.body)) {
      item.status = '当时的个人判断，当前阶段以最近确认的情况为准';
      item.title = '当时自述：' + item.title;
    }
    if (preWindow && Array.isArray(c.continuity)) {
      const notes = c.continuity.filter(note=>!usedNotes.has(note.text) && x.n.floors.includes(note.floor) && !sceneText.includes(foldName(note.text)) &&
        !(item.body || '').includes(note.text)).map(note=>note.text);
      for (const text of notes) usedNotes.add(text);
      if (notes.length) item.body = (item.body || '') + ' 当时片段（心思仅本人知道，非公开事实）：' + notes.join(' … ');
    }
    scopeKnowledge(item);
    item.compact = preWindow && !directRecall && !c.pinned && !x.r.has('star') && !x.r.has('arc') && !x.r.has('echo') &&
      !x.discovered && !priorityIds.has(c.id) && !matches(x.n.body).some(term=>term.length>2);
    if (item.compact && item.keyDialogues?.length && !matches(x.n.body).length) {
      item.keyDialogues = item.keyDialogues.filter(line => {
        const text = line.text ?? line;
        return !item.body.includes(text) && /约定|答应|保证|除非|否则|必须|不许|不能|允许|拒绝|底线|条件|如果|记住|决不|永远|promise|unless|never|只能|只有|只要|而已|一旦|答复|同意|不行|就算|不会|可以|之前|当时|原来|原本|曾经|上次|第一次|下次|上回|下回|记得|以前|以后|从来|后来|一直|还没|已经|明天|昨天|[0-9一二三四五六七八九十半]+[刻时分天周日月年点]/iu.test(text);
      });
    }
    if (!directRecall && !c.pinned && item.keyDialogues?.length) {
      item.keyDialogues = item.keyDialogues.filter(line => !sceneText.includes(foldName(line.text ?? line)));
    }
    const clipOpts = hitTerms.length ? { matchedTerms: hitTerms } : {};
    const small={...item,body:clipNarrative(item.body,120,clipOpts),evolutionSteps:[],keyDialogues:item.keyDialogues?.slice(0,1)};
    if(active&&!hot&&!c.pinned&&!mandatory&&x.tier>=2){
      const summary=clipNarrative(item.body||item.title,96,clipOpts);
      add('warmMacros',c.id,{...item,summary,cardIds:[c.id]},false,{...item,summary:clipNarrative(summary,32,clipOpts),cardIds:[c.id]});
    }else add(key,c.id,item,mandatory,small);
    const atom = atoms.at(-1);
    if (atom) {
      chosenByRoot.set(rootKey, atom);
      if (titleKey) chosenByRoot.set('t:' + titleKey, atom);
    }
  };
  const foldedQuery = foldName(cleanedFocusQuery);
  const exact = ordered.filter(({n}) => {
    const title = foldName(n.c.title || '');
    return n.c.pinned || title.length >= 3 && foldedQuery.includes(title);
  });
  for(const x of exact)choose(x,true);
  if(settings.rawDetailSniperEnabled!==false&&!quote){
    if (sceneDelta) {
      rawEvidence.add(deltaText);
      add('rawDetailSnippets','delta:'+sceneDelta.floor,sceneDelta);
    }
    for (const snip of microEvidence(liveChat,cleanedFocusQuery,stage.explicit,inv,request.grounded,cleanedScene)) {
      offerSnippet('micro:'+snip.floor, snip);
    }
  }
  if(settings.rawDetailSniperEnabled!==false&&!quote&&liveChat?.length){
    for(let i=liveChat.length-2;i>Math.max(latestSummarizedFloor,liveChat.length-8);i--){
      const m=liveChat[i];
      if(!m||m.is_hidden||m.hidden||m.is_system||m.isStreaming||m.streaming||!(m.is_user||m.role==='user'))continue;
      const raw=String(m.mes??m.text??'').trim();
      if(!raw||raw.length>480||/[<>]/.test(raw)||!/(?:请求|申请|能否|可否|拜托|希望|请问|劳烦|恳请|can you|could you|please)/iu.test(raw))continue;
      if(!request.topical.some(k=>foldName(raw).includes(k)))continue;
      offerSnippet('pending:'+i,{floor:i,text:raw,term:'玩家此前请求，结果以之后的答复为准',kind:'player_source'});
      break;
    }
  }
  const sceneTerms = expansion.sceneTopics.filter(term => term.length >= 2 && cleanedScene.includes(term));
  const sceneActor = node => node.people.some(person => person !== stage.player && (presentPeople.has(person) || primary.has(person)));
  const sceneLink = node => sceneActor(node) && (node.actions.some(action => request.actions.includes(action))
    || sceneTerms.some(term => term.length > 2 && node.body.includes(term) && !node.people.some(person => person.includes(term))));
  const continuityByActor = new Map();
  const changeOfState = /(?:原本|从前|以往|以前|这几天|这段时间|减少|停下|放弃|改变|升至|降至|不再|等到|曾经|当初|改为|[a-z]级|previously|used to|no longer)/iu;
  const continuityClass = node => changeOfState.test(node.body) ? 3 : node.c.continuity?.length ? 2 : node.actions.includes('pledge') ? 1 : 0;
  const unnamedPartner = node => /她|他|对方|\b(?:she|he|they)\b/iu.test(cleanedFocusQuery + cleanedScene) &&
    node.people.some(p=>/^(?:她|他|对方|she|he|they)$/iu.test(p)) && node.people.every(p=>p===stage.player||/^(?:玩家|我|她|他|对方|she|he|they|player)$/iu.test(p));
  const continuityCast = node => sceneActor(node) || unnamedPartner(node);
  for (const row of ordered) {
    const node = row.n;
    if (!isPreWindow(node) || !continuityCast(node) || !continuityBeat(node)) continue;
    if (node.c.continuity?.length && sceneActor(node)) choose(row);
    for (const actor of node.people) {
      if (actor === stage.player || (!primary.has(actor) && !presentPeople.has(actor) &&
          !(unnamedPartner(node) && /^(?:她|他|对方|she|he|they)$/iu.test(actor)))) continue;
      const best = continuityByActor.get(actor);
      const direct = row.r.has('comp') || row.r.has('arc') || matches(node.body).length>0;
      const priority = continuityClass(node);
      if (!best || priority > best.priority || (priority === best.priority &&
          ((direct && !best.direct) || (direct === best.direct && node.last > best.row.n.last)))) {
        continuityByActor.set(actor,{row,direct,priority});
      }
    }
  }
  for (const {row} of continuityByActor.values()) choose(row,true);
  const nonPlayerStageSet = new Set([...presentPeople, ...stage.explicit].filter(p => p && p !== stage.player));
  const rareTermLimit = Math.max(3, Math.ceil(Math.sqrt(Math.max(1, inv.deltas.length))));
  const strictRareLimit = Math.min(6, Math.max(2, Math.ceil(Math.sqrt(Math.max(1, inv.deltas.length)) / 2)));
  const termDfCache = new Map();
  const termBodyDf = term => {
    if (termDfCache.has(term)) return termDfCache.get(term);
    let count = 0;
    for (const node of inv.searchableNodes) {
      if (node.type === 'BEAT' && node.body.includes(term) && ++count > rareTermLimit) break;
    }
    termDfCache.set(term, count);
    return count;
  };
  const isRareTerm = term => {
    const df = termBodyDf(term);
    if (df < 1) return false;
    if (term.length >= 3) {
      const objRefs = inv.post.get('o' + term);
      if (objRefs?.length && objRefs.length <= rareTermLimit && df <= rareTermLimit) return true;
      const titleRefs = inv.post.get('t' + term);
      if (titleRefs?.length && titleRefs.length <= strictRareLimit && df <= strictRareLimit) return true;
      return df <= Math.min(3, strictRareLimit);
    }
    const objRefs = inv.post.get('o' + term);
    return Boolean(objRefs?.length && objRefs.length <= 2 && df <= 2);
  };
  const hasRareTermMatch = node => matches(node.body).some(isRareTerm);
  const confirmed=x=>x.r.has('scene')||x.discovered||x.r.has('discovery')||x.r.has('star')||x.r.has('arc')||matches(x.n.body).length||
    sceneLink(x.n)||(x.r.has('act') || x.r.has('intent')) && (sceneActor(x.n) || !stage.explicit.size && !presentPeople.size && x.n.actions.length);
  const stageRelevant = x => !nonPlayerStageSet.size || x.stageHit >= 2 || (x.stageHit >= 1 && x.n.people.some(p => stage.explicit.has(p) && p !== stage.player)) || x.r.has('arc') || x.r.has('echo') || x.discovered || x.n.c.pinned || x.rareHit > 0 || hasRareTermMatch(x.n);
  const candidates=ordered.filter(x=>(confirmed(x)||x.r.has('comp')||x.r.has('pair')&&sceneLink(x.n))&&stageRelevant(x)&&(!x.n.people.some(p=>casualPeople.has(p))||x.r.has('object')||x.r.has('arc')||x.r.has('scene')));
  for(const x of ordered)if(request.origins.has(x.n.id))choose(x);
  const top=candidates[0];
  if(top)choose(top,top.tier===0||top.discovered||top.r.has('object'));
  const semantic=candidates.find(x=>x.discovered);
  if(semantic)choose(semantic,true);
  if(settings.knowledgeEnabled!==false)for(const {n,matches} of request.references.slice(0,budgets.coldRecallLimit)){
    const value=String(n.c.description??n.c.text??''),pos=matches.map(k=>value.toLowerCase().indexOf(k)).find(i=>i>=0)??0;
    const ref={id:n.id,card:n.c,name:n.c.documentName,body:value.slice(Math.max(0,pos-160),pos+420)};
    add('referenceItems',n.id,ref,false,{...ref,body:value.slice(Math.max(0,pos-48),pos+132)});
  }
  const byId=new Map(ordered.map(x=>[x.n.id,x]));
  const nearby = new Set();
  for (const row of candidates) {
    if (row.n.last < hotCutoff) continue;
    if (row.r.has('scene') || row.r.has('arc') || matches(row.n.body).length) {
      for (const floor of row.n.floors) nearby.add(floor);
    }
  }
  for (const floor of nearby) {
    for (const ref of inv.dep.get(floor) ?? []) {
      const node = inv.nodes.get(ref);
      if (node?.type !== 'BEAT') continue;
      const row = byId.get(node.id);
      if (!row || seen.has(node.id)) continue;
      const continuing = node.objects.some(term => term.length >= 2 && deltaText.includes(term));
      const connected = node.actions.some(action => request.actions.includes(action)) || node.c.infoGap || priorityIds.has(node.id);
      if (row.r.has('scene') || (sceneActor(node) && (continuing || connected))) choose(row);
    }
  }
  for(const x of candidates.slice(0,budgets.coldRecallLimit))choose(x);
  for(const id of priorityIds)if(byId.has(id))choose(byId.get(id));
  for(const x of lineage(inv,selected.slice())){
    const seed=byId.get(x.seed),pivot=byId.get(x.pivot),current=byId.get(x.payoff);
    if(!seed||!pivot||!current||current.n.last-seed.n.last<warmSpan||!confirmed(byId.get(x.trigger)))continue;
    const path=[...new Set([seed,pivot,current])].sort((a,b)=>a.n.last-b.n.last);
    const owners=n=>(n.c.knownBy??[]).map(foldName).sort().join('/');
    if(!owners(seed.n)||!path.every(b=>owners(b.n)===owners(seed.n)))continue;
    const item=atoms.find(a=>a.id===x.trigger);
    if(item&&path.length===3){
      const note=path.map(b=>clipNarrative(b.n.c.title,28)).join(' -> ');
      for(const k of ['full','small'])if(item[k]){
        const field=item.key==='warmMacros'?'summary':'body';
        item[k]={...item[k],[field]:[item[k][field],note].filter(Boolean).join('\n')};
      }
    }
    choose(seed);choose(current);
  }
  const onStagePartners = new Set([...presentPeople, ...(stage.player ? [stage.player] : []), '玩家']);
  const canStageKnow = node => stageKnows(node, inv, presentPeople, stage.player);
  if (request.sceneEcho?.size) {
    const echoedRows = ordered
      .filter(x => request.sceneEcho.has(x.n.id) && !visibleEcho(x.n) && canStageKnow(x.n))
      .sort((a, b) => (request.sceneEcho.get(b.n.id) ?? 0) - (request.sceneEcho.get(a.n.id) ?? 0) || b.salience - a.salience || b.n.last - a.n.last);
    for (const row of echoedRows.slice(0, 2)) choose(row);
  }
  for(const {pair,beats} of request.timeline)if(pair.some(p=>primary.has(p)&&p!==stage.player)){
    const newest=beats.map(k=>byId.get(k)).filter(Boolean).at(-1);
    if(newest && (historyIntent || confirmed(newest)))choose(newest);
  }
  if (request.reunion?.size) {
    let addedReunionBeats = 0;
    for (const [rp, info] of [...request.reunion.entries()].sort((a, b) => b[1].gap - a[1].gap)) {
      if (addedReunionBeats >= 2) break;
      if (state.roleWeightOf(rp) <= 1 && !info.hasOpenArc && !primary.has(rp)) continue;
      const candidatesForActor = ordered.filter(x =>
        x.n.last >= 0 && x.n.last < hotCutoff && x.n.part.includes(rp) && !visibleEcho(x.n) && canStageKnow(x.n)
      );
      const sharedWithStage = candidatesForActor
        .filter(x => x.n.part.some(p => p !== rp && onStagePartners.has(p)))
        .sort((a, b) => b.n.last - a.n.last || b.salience - a.salience);
      const pick = sharedWithStage[0]
        ?? candidatesForActor.slice().sort((a, b) => b.n.last - a.n.last || b.salience - a.salience)[0];
      if (pick) {
        if (!seen.has(pick.n.c.id)) addedReunionBeats++;
        choose(pick);
      }
    }
  }
  for(const x of candidates.slice(budgets.coldRecallLimit))if(x.r.has('comp')&&matches(x.n.body).length>1)choose(x);

  // Rolling Character Chronicles (weight-scaled soft caps + elastic burst + parallel-line isolation + 0-API fallback)
  const playerPlaceholder = /^(?:玩家|用户|我|主角|旁白|user|player|narrator)$/iu;
  const partnerDisplay = cleanPlayer && !playerPlaceholder.test(cleanPlayer) ? canonical(cleanPlayer) : '玩家';
  const parallelPeople = new Set(
    (sceneSignals.secondaryPeople ?? [])
      .map(n => foldName(canonical(n)))
      .filter(k => k && k !== stage.player && !playerPlaceholder.test(k) && !presentPeople.has(k) && !casualPeople.has(k))
  );
  const genericKnownRe = /^(?:公开|全员|众人|在场众人|所有人|大家)$/u;
  const personKnows = (rec, pk) => {
    const known = Array.isArray(rec?.knownBy) ? rec.knownBy.filter(x => typeof x === 'string' && x.trim()) : [];
    if (!known.length || known.some(x => genericKnownRe.test(x.trim()))) return true;
    return known.some(x => {
      const resolved = x.trim() === '玩家' && stage.player ? stage.player : inv.resolvePerson(x.trim());
      return resolved === pk || foldName(canonical(x)) === pk;
    });
  };
  const actors = new Set([...presentPeople,...stage.explicit,...parallelPeople,...remote]);
  const seenDirectives = new Set();
  let directiveSeq = 0;
  for (const [name,lines] of Object.entries(directiveOverrides ?? {})) {
    const key=inv.resolvePerson(name);
    if (!actors.has(key) && key!==stage.player) continue;
    for (const value of (Array.isArray(lines)?lines:[lines])) {
      const clean = typeof value==='string' ? value.trim() : '';
      if (!clean) continue;
      const dedupKey = key + '\0' + clean;
      if (seenDirectives.has(dedupKey)) continue;
      seenDirectives.add(dedupKey);
      add('directives',`directive:${key}:${directiveSeq++}`,{subject:canonical(key),text:clean},true);
    }
  }
  const rollingCards = new Map();
  for (const c of activeCards) {
    if (c.category!=='entityFactChanges' || c.customModuleId || c.disabled || !['K_CHRONICLE','K_VOICE'].includes(facetKey(factKey(c)))) continue;
    const key=inv.resolvePerson(c.entity ?? c.subject ?? c.entityId ?? '');
    if (!actors.has(key)) continue;
    if (!rollingCards.has(key)) rollingCards.set(key,[]);
    rollingCards.get(key).push({...c,entity:canonical(key)});
  }
  const chronicleCandidates = [];
  const seenChronCand = new Set();
  const pushChronCand = (key, sceneKind, sceneTag) => {
    if (!key || key === stage.player || playerPlaceholder.test(key) || casualPeople.has(key) || seenChronCand.has(key)) return;
    const rWeight = state.roleWeightOf(key);
    if (rWeight <= 1 && sceneKind !== 'queried') return;
    seenChronCand.add(key);
    chronicleCandidates.push({
      key,
      sceneKind,
      sceneTag,
      isParallel: sceneKind === 'parallel',
      roleWeight: rWeight,
      roleLabel: state.roleLabelOf?.(key) ?? '',
      reunionGap: request.reunion?.get(key)?.gap ?? 0,
    });
  };
  for (const p of presentPeople) pushChronCand(p, 'present', '在场');
  for (const p of stage.explicit) pushChronCand(p, 'queried', '提及');
  const parallelSorted = [...parallelPeople]
    .filter(p => p && p !== stage.player && !playerPlaceholder.test(p) && !casualPeople.has(p) && state.roleWeightOf(p) >= 3)
    .sort((a, b) => state.roleWeightOf(b) - state.roleWeightOf(a) || String(a).localeCompare(String(b)))
    .slice(0, 2);
  for (const p of parallelSorted) pushChronCand(p, 'parallel', '平行线，不在主场景');
  const sceneRank = k => k === 'present' ? 3 : k === 'queried' ? 2 : 1;
  chronicleCandidates.sort((a, b) =>
    sceneRank(b.sceneKind) - sceneRank(a.sceneKind)
    || b.roleWeight - a.roleWeight
    || b.reunionGap - a.reunionGap
    || String(a.key).localeCompare(String(b.key))
  );
  const chronicleCovered = new Set();
  const chronicleSoftPool = Math.min(4000, Math.max(1200, Math.round(envelope * 0.40)));
  let chronicleSoftUsed = 0;
  const formatClosedArcEntry = t => {
    const title = stripProvenanceFloors(String(t.threadTitle || t.title || '')).trim();
    const outcome = clipNarrative(stripProvenanceFloors(String(t.mutable_progress?.delta || t.content || '')), 44);
    const label = threadStateLabel(t.state);
    if (!title && !outcome) return '';
    return outcome && !outcome.startsWith(title) ? `［${label}伏笔］${title}（${outcome}）` : `［${label}伏笔］${title || outcome}`;
  };
  const formatBeatEntry = bn => {
    const title = stripProvenanceFloors(String(bn.c.title ?? '')).trim();
    const loc = stripProvenanceFloors(String(bn.c.location ?? '')).trim();
    const brief = clipNarrative(stripProvenanceFloors(String(bn.c.recallSummary || bn.c.description || '')), 48);
    const head = loc && !title.includes(loc) && !brief.includes(loc) ? `${title}［${loc}］` : title;
    return brief && !brief.startsWith(title) ? `${head}（${brief}）` : (brief || head);
  };
  for (const cand of chronicleCandidates) {
    const { key, sceneKind, sceneTag, isParallel, roleWeight, roleLabel } = cand;
    const subject = canonical(key);
    const softCap = roleWeight >= 4 ? 360 : roleWeight === 3 ? 220 : roleWeight === 2 ? 130 : 90;
    const projected=projectCharacterFacts(rollingCards.get(key)??[],{limit:Infinity,asOf:liveChat?.length ? live.asOf : undefined});
    const voice=projected.find(f=>f.key==='K_VOICE' && !f.historical);
    const voiceRequired = sceneKind === 'present' || sceneKind === 'queried' || (sceneKind === 'parallel' && roleWeight >= 3);
    if (voice && roleWeight>1 && settings.personaEnabled!==false) add('characterVoices','voice:'+key,{subject,sceneTag,text:voice.value},voiceRequired);
    const llmEntry=projected.find(f=>f.key==='K_CHRONICLE' && !f.historical);
    const allowedArc = t => {
      if (!(t.participants ?? []).some(p => inv.resolvePerson(p) === key || foldName(canonical(p)) === key)) return false;
      return personKnows(t, key);
    };
    const myClosedArcs = archivedThreads
      .filter(allowedArc)
      .map(t => ({ t, floor: Math.max(-1, ...(t.history?.map(h => h.tick).filter(Number.isFinite) ?? [-1]), t.mutable_progress?.tick ?? -1) }))
      .sort((a, b) => a.floor - b.floor);

    let nodes=[];
    let sourceMode = 'llm';

    if (llmEntry?.value) {
      nodes=llmEntry.chronicleNodes ?? chronicleNodes(llmEntry.value);
      const fullText = llmEntry.value;
      const postAdditions = [];
      for (const { t, floor } of myClosedArcs.filter(x => x.floor > llmEntry.floor).slice(-4)) {
        const entry = formatClosedArcEntry(t);
        if (entry && !fullText.includes(t.threadTitle || t.title || '\0')) postAdditions.push({floor,text:entry,closedArc:true});
      }
      const postBeats = [];
      for (const ref of inv.post.get('p' + key) ?? []) {
        const bn = inv.nodes.get(ref);
        if (!bn || bn.type !== 'BEAT' || bn.last <= llmEntry.floor || bn.last >= liveVisibleStart || visibleEcho(bn)) continue;
        if (!bn.part.includes(key) || !personKnows(bn.c, key)) continue;
        if ((bn.c.salience ?? 0) >= 4 || continuityBeat(bn)) postBeats.push(bn);
      }
      postBeats.sort((a, b) => a.last - b.last);
      for (const bn of postBeats.slice(-2)) {
        const entry = formatBeatEntry(bn);
        if (entry && !fullText.includes(String(bn.c.title ?? '\0'))) postAdditions.push({floor:bn.last,text:entry});
      }
      nodes = nodes.concat(postAdditions.sort((a,b)=>a.floor-b.floor));
    } else {
      sourceMode = 'fallback';
      const byRoot = new Map();
      for (const ref of inv.post.get('p' + key) ?? []) {
        const bn = inv.nodes.get(ref);
        if (!bn || bn.type !== 'BEAT' || bn.last < 0 || bn.last >= liveVisibleStart || visibleEcho(bn) || !bn.part.includes(key)) continue;
        if (!personKnows(bn.c, key)) continue;
        const root = inv.roots.get(bn.id) ?? bn.id;
        const prev = byRoot.get(root);
        if (!prev || bn.last > prev.last) byRoot.set(root, bn);
      }
      const distinctBeats = [...byRoot.values()].sort((a, b) => a.last - b.last);
      const hasUnexpanded = distinctBeats.some(bn => !seen.has(bn.c.id));
      if (!hasUnexpanded && !myClosedArcs.length) continue;
      const entries = [];
      const addPiece = (floor, text, priority) => {
        if (text) entries.push({ floor, text, priority });
      };
      if (distinctBeats.length) {
        addPiece(distinctBeats[0].last, formatBeatEntry(distinctBeats[0]), 100);
        if (distinctBeats.length > 1) addPiece(distinctBeats.at(-1).last, formatBeatEntry(distinctBeats.at(-1)), 95);
        const middles = distinctBeats.slice(1, -1)
          .map(bn => ({
            bn,
            score: Number(continuityBeat(bn)) * 4 + (bn.c.salience ?? 0) * 2 + Number(!seen.has(bn.c.id)) * 2 + Math.min(3, bn.objects.length),
          }))
          .sort((a, b) => b.score - a.score || b.bn.last - a.bn.last);
        for (const m of middles.slice(0, roleWeight >= 4 ? 6 : roleWeight === 3 ? 4 : 2)) {
          addPiece(m.bn.last, formatBeatEntry(m.bn), 50 + m.score);
        }
      }
      for (const { t, floor } of myClosedArcs.slice(-(roleWeight >= 4 ? 6 : roleWeight===3 ? 3 : 2))) {
        addPiece(floor, formatClosedArcEntry(t), 90);
      }
      if (!entries.length) continue;
      // Pick highest-priority real items within softCap (never pad if fewer items exist!), then sort chronologically
      const byPriority = entries.slice().sort((a, b) => b.priority - a.priority || b.floor - a.floor);
      const pickedEntries = [];
      let synthUnits = 0;
      const seenText = new Set();
      for (const item of byPriority) {
        if (seenText.has(item.text)) continue;
        const u = estimateUnits(item.text) + 2;
        if (item.priority < 90 && synthUnits + u > softCap) continue;
        seenText.add(item.text);
        pickedEntries.push(item);
        synthUnits += u;
      }
      pickedEntries.sort((a, b) => a.floor - b.floor);
      nodes=pickedEntries.map((x,i)=>({...x,closedArc:x.priority===90,
        text:(x.priority===90?'':i===0?'[初遇] ':i===pickedEntries.length-1?'[近况] ':'[后来] ')+x.text}));
    }
    nodes=nodes.map(n=>({...n,text:stripProvenanceFloors(n.text)})).filter(n=>n.text);
    const fullText=nodes.map(n=>n.text).join('\n');
    let smallText=nodes.filter((n,i)=>!i || i===nodes.length-1 || n.closedArc ||
      /已(?:完结|解决|取消|拒绝|兑现|了结|结清)|结案|了结|收尾|完结|结清|结局|旧约兑现|伏笔.{0,6}(?:完成|结清|揭晓)|resolved|closed|fulfilled/iu.test(n.text))
      .map(n=>n.text).join('\n');
    const smallCap = roleWeight >= 4 ? 170 : roleWeight === 3 ? 110 : roleWeight === 2 ? 72 : 60;
    if (smallText === fullText && estimateUnits(fullText) > smallCap) {
      smallText = clipNarrative(fullText, smallCap);
    }

    if (!fullText) continue;
    const itemCost = estimateUnits(fullText) + 12;
    const withinSoftPool = chronicleSoftUsed === 0 || (chronicleSoftUsed + itemCost <= chronicleSoftPool);
    const isRequired = withinSoftPool && (
      (sceneKind === 'present' && roleWeight >= 2)
      || (sceneKind === 'queried' && roleWeight >= 2)
      || (sceneKind === 'parallel' && roleWeight >= 3)
    );
    const fullItem = { subject, roleLabel, sceneTag, isParallel, sourceMode, roleWeight, text: fullText };
    const smallItem = smallText && smallText !== fullText
      ? { subject, roleLabel, sceneTag, isParallel, sourceMode, roleWeight, text: smallText }
      : null;
    add('characterChronicles', 'chron:' + key, fullItem, isRequired, smallItem, true);
    chronicleSoftUsed += itemCost;
    chronicleCovered.add(key);
  }

  // Stage 1 Progressive Encounter Digest: compact shared-history overview (first meeting -> turning points -> latest)
  const presentNonPlayer = [...presentPeople].filter(p => p && p !== stage.player && !playerPlaceholder.test(p) && !casualPeople.has(p));
  presentNonPlayer.sort((a, b) =>
    Number(request.reunion?.has(b) ?? false) - Number(request.reunion?.has(a) ?? false)
    || (request.reunion?.get(b)?.gap ?? 0) - (request.reunion?.get(a)?.gap ?? 0)
    || state.roleWeightOf(b) - state.roleWeightOf(a)
  );
  let pairDigestCount = 0;
  for (const rp of presentNonPlayer) {
    if (pairDigestCount >= 2) break;
    const isReunited = request.reunion?.has(rp) === true;
    if (chronicleCovered.has(rp) && !isReunited) continue;
    if (!isReunited && state.roleWeightOf(rp) <= 1) continue;
    const byRoot = new Map();
    for (const ref of inv.post.get('p' + rp) ?? []) {
      const bn = inv.nodes.get(ref);
      if (!bn || bn.type !== 'BEAT' || bn.last < 0 || bn.last >= liveVisibleStart || !bn.part.includes(rp) || visibleEcho(bn) || !canStageKnow(bn)) continue;
      const shared = bn.part.some(p => p !== rp && onStagePartners.has(p)) || (isReunited && bn.part.length === 1);
      if (!shared) continue;
      const root = inv.roots.get(bn.id) ?? bn.id;
      const prev = byRoot.get(root);
      if (!prev || bn.last > prev.last) byRoot.set(root, bn);
    }
    const distinctBeats = [...byRoot.values()].sort((a, b) => a.last - b.last);
    if (distinctBeats.length < 2) continue;
    const hasUnexpanded = isReunited
      ? distinctBeats.some(bn => !seen.has(bn.c.id))
      : distinctBeats.some(bn => bn.last < warmCutoff && !seen.has(bn.c.id));
    if (!hasUnexpanded) continue;
    const firstBeat = distinctBeats[0], lastBeat = distinctBeats.at(-1);
    const middlePicks = distinctBeats.slice(1, -1)
      .map(bn => ({ bn, weight: Number(continuityBeat(bn)) * 4 + (bn.c.salience ?? 0) * 2 + Math.min(3, bn.objects.length) }))
      .sort((a, b) => b.weight - a.weight || b.bn.last - a.bn.last)
      .slice(0, 2)
      .map(x => x.bn);
    const milestoneBeats = [...new Set([firstBeat, ...middlePicks, lastBeat])].sort((a, b) => a.last - b.last);
    const fmtMilestone = bn => {
      const t = stripProvenanceFloors(String(bn.c.title ?? '')).trim();
      const loc = stripProvenanceFloors(String(bn.c.location ?? '')).trim();
      const brief = clipNarrative(stripProvenanceFloors(String(bn.c.recallSummary || bn.c.description || '')), 44);
      const head = loc && !t.includes(loc) && !brief.includes(loc) ? `${t}［${loc}］` : t;
      return brief && !brief.startsWith(t) ? `${head}（${brief}）` : (brief || head);
    };
    const fullDigest = { pair: [partnerDisplay, canonical(rp)], milestones: milestoneBeats.map(fmtMilestone), isReunion: isReunited };
    const smallDigest = { pair: [partnerDisplay, canonical(rp)], milestones: [...new Set([firstBeat, lastBeat])].map(fmtMilestone), isReunion: isReunited };
    add('pairHistories', 'pair:' + rp, fullDigest, false, smallDigest);
    pairDigestCount++;
  }

  // World Evolution Engine: surface off-stage open arcs & dormant important people when hooks or transitions fit
  const evoMode = settings.worldEvolutionMode ?? 'opportunistic';
  if (evoMode !== 'off' && expansion.anchorFloor >= 20) {
    const recentTextRaw = `${latestSceneTurn}\n${cleanedFocusQuery}`;
    const highTension = /厮杀|激战|交锋|搏命|追杀|逃命|濒死|重伤昏迷|枪口|刀锋|剑气|爆炸|坍塌|窒息|吻住|拥吻|衣衫|喘息|滚烫|相拥而眠/u.test(recentTextRaw);
    const transitionWindow = /转场|次日|第二天|隔天|清晨|天亮|傍晚|入夜|夜幕|午后|散步|走在|街上|街头|巷口|回到|推门|茶馆|酒馆|车站|月台|闲聊|歇息|忙完|告一段落|等待|空档|良久|沉默片刻/u.test(recentTextRaw)
      || cleanedFocusQuery.length <= 18;
    const sceneCheckFold = foldName(`${cleanedScene} ${cleanedFocusQuery}`);
    const timeCheckFold = foldName(`${sceneTime || ''} ${latestSceneTurn.slice(0, 260)} ${cleanedFocusQuery}`);
    const timeTokens = ['周末','周六','周日','月底','月初','除夕','中秋','春天','夏日','夏天','秋天','秋日','冬天','冬日','入夜','深夜','午夜','黎明','清晨','傍晚','雨天','下雨','雪天','三天后','七天后'];
    const maxSeeds = evoMode === 'proactive' ? 3 : 2;
    const hookedSeeds = [], ambientSeeds = [];
    const coveredOffActors = new Set();

    for (const arcNode of inv.arcs) {
      if (request.wake.has(arcNode.id) || request.support.has(arcNode.id)) continue;
      const offActors = arcNode.part.filter(p => p && p !== stage.player && !playerPlaceholder.test(p) && !presentPeople.has(p) && !casualPeople.has(p));
      if (!offActors.length) continue;
      let hook = '', hookScore = 0;
      const objHit = arcNode.objects.find(o => o.length >= 2 && !commonTerms.has(o) && !inv.aliases.has(o) && sceneCheckFold.includes(o));
      if (objHit) { hook = `当前场景触及关联线索「${objHit}」`; hookScore += 5; }
      if (!hook) {
        for (const oa of offActors) {
          for (const ref of inv.post.get('p' + oa) ?? []) {
            const bn = inv.nodes.get(ref);
            const loc = bn?.type === 'BEAT' ? foldName(String(bn.c.location ?? '')) : '';
            if (loc.length >= 2 && !commonTerms.has(loc) && sceneCheckFold.includes(loc) && (arcNode.body.includes(loc) || bn.part.includes(oa))) {
              hook = `当前来到关联地点「${bn.c.location}」`; hookScore += 5; break;
            }
          }
          if (hook) break;
        }
      }
      if (!hook) {
        const tHit = timeTokens.find(tok => arcNode.body.includes(tok) && timeCheckFold.includes(tok));
        if (tHit) { hook = `当前时点接近约定节点「${tHit}」`; hookScore += 4; }
      }
      const salience = arcNode.c.salience ?? arcNode.c.importance ?? 3;
      const maxWeight = Math.max(...offActors.map(a => state.roleWeightOf(a)));
      const title = stripProvenanceFloors(String(arcNode.c.threadTitle || arcNode.c.title || '')).trim();
      const origin = stripProvenanceFloors(String(arcNode.c.immutable_anchor?.origin_text || '')).trim();
      const progress = stripProvenanceFloors(String(arcNode.c.mutable_progress?.delta || arcNode.c.content || '')).trim();
      const summaryBody = clipNarrative(origin && progress && origin !== progress ? `${origin}；${progress}` : (progress || origin), 96);
      const detail = summaryBody && !summaryBody.startsWith(title) ? `${title}（${summaryBody}）` : (summaryBody || title);
      const seed = {
        id: arcNode.id,
        actors: offActors.slice(0, 3).map(canonical),
        hookKind: hookScore > 0 ? 'matched_hook' : 'ambient_arc',
        hook: hook || '场外未完伏笔可在自然空档期顺势推进，也可以借来讯或偶遇带入',
        detail,
        score: hookScore * 10 + salience * 2 + maxWeight,
        last: arcNode.last,
      };
      for (const oa of offActors) coveredOffActors.add(oa);
      if (hookScore > 0) hookedSeeds.push(seed);
      else if (salience >= 3 || maxWeight >= 3 || evoMode === 'proactive') ambientSeeds.push(seed);
    }

    for (const entry of lexicon.entries ?? []) {
      if (entry.disabled || !isScenePerson(entry)) continue;
      const actorKey = foldName(entry.name);
      if (!actorKey || actorKey === stage.player || playerPlaceholder.test(actorKey) || presentPeople.has(actorKey) || casualPeople.has(actorKey) || coveredOffActors.has(actorKey)) continue;
      const rWeight = state.roleWeightOf(actorKey);
      if (rWeight < (evoMode === 'proactive' ? 2 : 3)) continue;
      let inHot = false, latestBeat = null;
      for (const ref of inv.post.get('p' + actorKey) ?? []) {
        const bn = inv.nodes.get(ref);
        if (!bn || bn.type !== 'BEAT' || bn.last < 0 || !bn.part.includes(actorKey)) continue;
        if (bn.last >= hotCutoff) { inHot = true; break; }
        if (!latestBeat || bn.last > latestBeat.last) latestBeat = bn;
      }
      if (inHot || !latestBeat || expansion.anchorFloor - latestBeat.last < expansion.hotSpan) continue;
      const locRaw = String(latestBeat.c.location ?? '').trim();
      const locFold = foldName(locRaw);
      const locHit = locFold.length >= 2 && !commonTerms.has(locFold) && sceneCheckFold.includes(locFold);
      const objHit = latestBeat.objects.find(o => o.length >= 2 && !commonTerms.has(o) && !inv.aliases.has(o) && sceneCheckFold.includes(o));
      const hook = locHit ? `当前来到其旧事关联地「${locRaw}」` : objHit ? `当前场景触及其过往关联物「${objHit}」` : '';
      const bTitle = stripProvenanceFloors(String(latestBeat.c.title ?? '')).trim();
      const bSummary = clipNarrative(stripProvenanceFloors(String(latestBeat.c.recallSummary || latestBeat.c.description || '')), 84);
      const seed = {
        id: 'actor:' + actorKey,
        actors: [canonical(actorKey)],
        hookKind: hook ? 'matched_hook' : 'dormant_person',
        hook: hook || '阔别已久的重要故人，场外动向可在合适转场时产生交集或来讯',
        detail: `上次同场停在「${bTitle}」（${bSummary}）`,
        score: (hook ? 45 : 0) + rWeight * 3 + Math.min(8, Math.floor((expansion.anchorFloor - latestBeat.last) / 50)),
        last: latestBeat.last,
      };
      if (hook) hookedSeeds.push(seed);
      else ambientSeeds.push(seed);
    }

    const chosenSeeds = [];
    if (!highTension) {
      hookedSeeds.sort((a, b) => b.score - a.score || b.last - a.last);
      for (const s of hookedSeeds.slice(0, maxSeeds)) chosenSeeds.push(s);
    }
    const allowAmbient = !highTension && (evoMode === 'proactive' || transitionWindow);
    const ambientCap = evoMode === 'proactive' ? Math.max(0, maxSeeds - chosenSeeds.length) : (chosenSeeds.length === 0 ? 1 : 0);
    if (allowAmbient && ambientCap > 0 && ambientSeeds.length) {
      ambientSeeds.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
      const offset = Math.floor(Math.max(0, expansion.anchorFloor) / 2) % ambientSeeds.length;
      for (let k = 0; k < Math.min(ambientCap, ambientSeeds.length); k++) {
        chosenSeeds.push(ambientSeeds[(offset + k) % ambientSeeds.length]);
      }
    }
    for (const seed of chosenSeeds) add('worldSeeds', 'world:' + seed.id, seed);
  }
  if(settings.rawDetailSniperEnabled!==false&&!quote){
    if(liveChat?.length&&!quoteIntent(cleanedFocusQuery)){
      const topSelected = selected.slice(0, budgets.coldRecallLimit);
      const recalledYamlText = topSelected.map(x=>x.n.body).join(' ');
      const recalledCoverage = [
        ...topSelected.map(x => ({ text: x.n.body, witnesses: x.witnessCount ?? 0 })),
        ...mergedSnippets,
      ];
      const stagePeople = [...nonPlayerStageSet];
      const snippets=snipeRawFloorDetails({liveChat,focusQuery:cleanedFocusQuery,recalledYamlText,recalledCoverage,stagePeople,lexicon,activePeople,casualPeople,scopeKey,narrativeExtraction:'',autoStripRpgBlocks:settings.autoStripRpgBlocks!==false,stripBilingual:settings.stripBilingual,excludedTags:String(settings.excludedTags??'').split(/[,，\s]+/).filter(Boolean)});
      for (const snippet of snippets) offerSnippet('raw:'+snippet.floor, snippet);
    }
  }
  if(cleanedFocusQuery.length<24||stage.ambiguous.length){
    for(const c of recent.slice(5,8)){
      if(!byId.has(c.id)||visibleEcho(byId.get(c.id).n)||!sceneLink(byId.get(c.id).n)||seen.has(c.id)||!c.title||!c.knownBy?.length)continue;
      const step=c.evolutionSteps?.find(s=>typeof s==='string'&&s.length>=6);
      const item = {id:c.id, card:c, title:c.title, knownBy:c.knownBy, time:c.temporal?.occurredAt||c.storyTime||'', cardIds:[c.id]};
      item.summary = [item.title,step].filter(Boolean).join(' · ');
      scopeKnowledge(item);
      add('warmMacros', c.id, item);
      seen.add(c.id);
    }
  }
  const directoryRows=directoryBudget&&(historyIntent||Object.keys(directoryOverrides??{}).length||settings.directoryInjectionEnabled===true)?
    buildEventDirectory(activeCards,{starredFloors,overrides:directoryOverrides,deltaEvents:deltas}):[];
  const coldDirectory=selectColdDirectoryForRecall(directoryRows,{warmCutoff,excludedCardIds:seen,priorityActors:new Set([...presentPeople,...stage.explicit]),budgetUnits:directoryBudget});
  for(const [i,line] of coldDirectory.lines.entries())add('coldDirectoryLines','dir:'+i,line);
  if (!selected.length && !quote && !rawEvidence.size) {
    const continuity = ordered.find(row => !visibleEcho(row.n) && sceneActor(row.n) && row.n.last >= warmCutoff)
      ?? (!nonPlayerStageSet.size ? ordered.find(row => !visibleEcho(row.n) && row.n.last >= hotCutoff && !row.n.people.some(person => casualPeople.has(person))) : null);
    if (continuity) choose(continuity);
    else if (!nonPlayerStageSet.size) {
      const lastBeat = ordered.find(row => !visibleEcho(row.n) && !row.n.people.some(person => casualPeople.has(person)));
      if (lastBeat) choose(lastBeat);
    }
  }
  const ambiguityIndex = new Map();
  for (const item of [...(expansion.dictHit.ambiguities ?? []),...stage.ambiguous]) {
    const owners = [...new Set(item.owners.map(owner=>inv.resolvePerson(owner)))];
    if (owners.length < 2) continue;
    const name = item.name === 'pronoun' ? '代词指向未定' : item.name;
    ambiguityIndex.set(foldName(name),{name,owners});
  }
  const ambiguities = [...ambiguityIndex.values()];
  const renderer=a=>render({sceneTime,ambiguities,proseCleanEnabled:settings.proseCleanEnabled!==false,...a});
  const evidenceMs=performance.now()-startedAt-invMs-stateMs;
  const retired=new Set();
  for(const x of atoms){
    if(x.key==='epistemicGuards'){
      const g=x.full;
      if(g.isUserConfirmed || g.scopeOnly)continue;
      const claims=g.text.split('；').filter(s=>!isContradictedLater(g.whoKey,g.floor,s.split('）：').at(-1),g.card));
      if(!claims.length){retired.add(x);continue}
      const text=claims.join('；');
      x.full={...g,text};if(x.small)x.small={...x.small,text};
    }
  }
  const pack=packViews(atoms.filter(a=>!retired.has(a)),renderer,envelope,2000,settings.externalText,settings.personaUnits??0);
  const {referenceItems:chosenReferences=[],hotMicros:chosenHot=[],warmMacros:chosenWarm=[],coldItems:chosenCold=[],activeThreads:chosenThreads=[],characterFacts:chosenFacts=[],characterChronicles:chosenChronicles=[],relationships:chosenRels=[],pairHistories:chosenPairHistories=[],worldSeeds:chosenWorldSeeds=[],epistemicGuards:chosenGuards=[],diyItems:chosenDiy=[],rawDetailSnippets:chosenRawSnippets=[],coldDirectoryLines:lines=[]}=pack.groups;
  const yamlText=pack.text,usedUnits=estimateUnits(yamlText);
  const rowsOf=rows=>rows.map(x=>({id:x.id,first:x.card.first,last:x.card.last}));
  const coverage={hot:rowsOf(chosenHot),warm:rowsOf(chosenWarm),cold:rowsOf(chosenCold),directoryInjected:lines,deficit:pack.missing.map(id=>({id}))};
  const injected=new Set(pack.picked.map(x=>x.id));
  const v4={retired:[...retired].map(x=>x.id),phases:{invMs,stateMs,evidenceMs,packMs:performance.now()-startedAt-invMs-stateMs-evidenceMs},wake:[...request.wake],unrepresented:pack.missing,level:pack.level,burst:pack.burst,solverMs:pack.solverMs,
    nodeCount:inv.nodes.size,keys:inv.post.size,actions:request.actions,intents:request.intents,stage:{explicit:[...stage.explicit],soft:stage.soft,ambiguous:stage.ambiguous,scores:stage.scores},
    pairTimeline:request.timeline,pairHistories:chosenPairHistories.map(p=>({pair:p.pair,count:p.milestones.length,isReunion:p.isReunion})),
    voices:(pack.groups.characterVoices??[]).map(v=>v.subject),
    chronicles:chosenChronicles.map(c=>({subject:c.subject,roleWeight:c.roleWeight,sourceMode:c.sourceMode,isParallel:c.isParallel,units:estimateUnits(c.text)})),
    sceneEcho:request.sceneEcho?[...request.sceneEcho.keys()]:[],
    reunion:request.reunion?[...request.reunion.entries()].map(([actor,info])=>({actor:canonical(actor),...info})):[],
    worldEvolution:{mode:settings.worldEvolutionMode??'opportunistic',seeds:chosenWorldSeeds.map(s=>({id:s.id,actors:s.actors,hookKind:s.hookKind,hook:s.hook}))},
    lineage:lineage(inv,selected.filter(x=>injected.has(x.n.id))),quote:quote?{floor:quote.floor,start:quote.start,end:quote.end,stage:quote.stage}:null,
    wakeRendered:pack.picked.filter(t=>t.key==='activeThreads'&&request.wake.has(t.id)).map(t=>t.id),
    replay:{revision,anchor:latestSummarizedFloor,through:(liveChat?.length??0)-1,selected:[...injected]}};
  const u=pack.units,activeRejected=pack.missing;
  const recentUsed=(u.hotMicros??0)+(u.warmMacros??0),coldUsed=(u.coldItems??0)+(u.referenceItems??0)+(u.worldSeeds??0);
  const activeUsed=['directives','characterVoices','activeThreads','characterFacts','characterChronicles','epistemicGuards','relationships','pairHistories','diyItems'].reduce((v,k)=>v+(u[k]??0),0);
  const packedCards = [
    ...chosenReferences.map(x=>x.card),
    ...chosenHot.map(x => x.card),
    ...chosenWarm.map(x => x.card).filter(Boolean),
    ...chosenRels.map(x => x.latestCard).filter(Boolean),
    ...chosenDiy.map(x => x.record).filter(Boolean),
    ...chosenThreads.map(x => x.record).filter(Boolean),
    ...chosenCold.map(x => x.card).filter(Boolean),
  ];

  const decisions = [
    ...chosenReferences.map(x=>({id:x.id,title:x.name,category:'knowledge',reason:'资料命中',status:'selected'})),
    ...chosenHot.map(x => ({ id: x.id, title: x.title, category: 'events', reason: '近期事件', status: 'selected' })),
    ...chosenWarm.map(x => ({ id: x.id, title: x.time || '阶段脉络', category: 'summaryView', reason: '阶段脉络', status: 'selected' })),
    ...chosenRels.map(x => ({ id: x.latestCard?.id ?? x.pair.join('-'), title: `${x.pair.join(' ↔ ')} 关系演变`, category: 'relationshipChanges', reason: '在场人物关系演变', status: 'selected' })),
    ...chosenPairHistories.map((x, idx) => ({ id: `pair-hist-${idx}`, title: `${x.pair.join(' ↔ ')} 共同经历概览`, category: 'pairHistory', reason: x.isReunion ? '重逢往事概览' : '在场人物往事脉络', status: 'selected' })),
    ...chosenChronicles.map((x, idx) => ({ id: `chronicle-${idx}`, title: `${x.subject} 经历脉络`, category: 'characterChronicle', reason: x.isParallel ? '平行线人物经历脉络' : (x.sourceMode === 'llm' ? '人物滚动经历脉络' : '旧档过往经历脉络'), status: 'selected' })),
    ...chosenThreads.map(x => ({ id: x.id, title: x.title, category: 'commitmentChanges', reason: '进行中长期伏笔', status: 'selected' })),
    ...chosenCold.map(x => ({ id: x.id, title: x.title, category: x.card.category, reason: x.reasons.length ? x.reasons.join('、') : '远期关联事件', scores: { final: Number(x.score.toFixed(2)) }, status: 'selected' })),
    ...chosenWorldSeeds.map(x => ({ id: `world-${x.id}`, title: `${x.actors.join('与')}的场外世界动向`, category: 'worldEvolution', reason: x.hook, status: 'selected' })),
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
    candidateCount: ordered.length,
    degraded: !!activeRejected.length || onlineTrace.rerank?.status === 'fallback',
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
      rerank: onlineTrace.rerank,
      anchorFloor: latestSummarizedFloor,
      windows: { hotCutoff, warmCutoff, latestSummarizedFloor },
      coverage,
      activePeople: [...activePeople],
      presentPeople: [...presentPeople],
      parallelPeople: [...parallelPeople],
      pendingCast: [...pendingCast],
      secondaryPeople: sceneSignals.secondaryPeople.map(n=>foldName(canonical(n))),
      commonTermCount: commonTerms.size,
      triggeredCast: [...remote].map(canonical),
      triggeredTopics: [...(triggeredTopics ?? [])],
      carriedTopics,
      live: { delivered, tick: live.tick, asOf: live.asOf, pending: live.pending.size, closed: live.closed.size,
        overrides: live.facts.map(f => f.field), keepsakes: live.keepsakes?.length ?? 0 },
      activeRejected,v4,
      factSources: chosenFacts.flatMap(row => row.facts.filter(f=>!f.historical).map(f => ({key:f.key, floor:f.floor, subKind:f.subKind, live:f.live, kind:f.kind}))),
      historicalFacts: chosenFacts.flatMap(row=>row.facts.filter(f=>f.historical).map(f=>({key:f.key,floor:f.floor}))),
      overflowRefs: [...chosenHot,...chosenCold].flatMap(i=>i.overflowRefs ?? []),
      retainedIds:[...retainedIds],
      partialClues: chosenGuards.filter(g=>g.clue).map(g=>({guard:g.id,who:g.whoKey,kind:g.clue.kind,id:g.clue.id})),
      expiredGuards,
      guardFloors: chosenGuards.map(g => g.floor),
      guardSources: chosenGuards.map(g => ({id:g.id, restricted:g.uncertain, status:g.card.status, floor:g.floor, length:g.text.length, queryHit:g.queryHit, target:g.target})),
      cast:[...eligible],bridges:[...request.wake],threadSources:v4.lineage,reunionEligible:[...stage.explicit],reunionAnchors:v4.lineage,epistemicBridges:chosenGuards.map(g=>({id:g.id,who:g.whoKey,target:g.target})),
      directTerms: expansion.direct,
      casualPeople: [...casualPeople],
      counts: {
        hot: chosenHot.length,
        warm: chosenWarm.length,
        relationships: chosenRels.length,
        diy: chosenDiy.length,
        threads: chosenThreads.length,
        facts: chosenFacts.length,
        chronicles: chosenChronicles.length,
        guards: chosenGuards.length,
        knowledge: chosenReferences.length,
        cold: chosenCold.length,
        rawSnippets: chosenRawSnippets.length,
        directory: lines.length,
        directoryFoldedEras: coldDirectory.foldedEraCount,
      },
      conceptualExpansion: {
        owners: expansion.ownerAnchors,
        associatedTitles: expansion.associatedTitles,
        ownerConceptPairs: expansion.ownerConceptPairs.map(p => `${p.rawOwner}+${p.rawConcept}`),
      },
      budget: {
        burst:pack.burst,combinedUsed:pack.used,externalUnits:u.external??0,
        ...budgets,
        usedUnits,
        recentUsed,
        activeUsed,
        coldUsed,
        directoryUsed: u.coldDirectoryLines??0,
      },
      timings: {
        recallMs: elapsedMs,
        localMs: elapsedMs,
        rerankMs: ms,
      },
    },
  };
}
