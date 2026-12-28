import {sourceView,sourceVersion,asOf} from '../v4-sync.js';
import { rewriteContext } from '../product-rewrite-context.js';
import { readLiveState } from '../memo2-context.js';
import { clone, sha256, estimateUnits, stableStringify, withTimeout } from '../utils.js';
import { recallMemory, recordDescription, selectRecallCardsAsync, prepareRecallIndex } from '../product-memory.js';
import { sceneClockFromMessages } from '../temporal.js';
import { mvuContext } from '../product-custom-modules.js';
import { awaitRecallReady, sceneRecallQuery, sceneClockForRequest, injectionTiming, resolveInjectionIndex, externalPromptBlocks, turnPromptDelta, extractSceneSignals } from '../product-recall-packing.js';
import { injectionRequestMetadata } from '../product-injection-log.js';

import { rerankDocument } from '../product-recall-policy.js';

/** recall orchestration. Dependencies are limited by service-contracts.js. */
export function createRecallService(appScope) {
let lastTurnRecall=null;
let promptCache=null, promptRevision=0;
const recallScope=()=>appScope.core.session?.archiveBranchId ? [appScope.boundScope,appScope.core.session.archiveBranchId] : appScope.boundScope;

function sensePrompt(blocks,root,source,dictionary,scene,people,player) {
  const serial=++promptRevision;
  const key='memo.cast.v1.'+sha256(recallScope()).slice(0,24);
  let store, raw;
  try {
    store=(appScope.host.document?.defaultView ?? globalThis.window)?.localStorage;
    raw=store?.getItem(key);
  } catch {}
  let prior=promptCache?.key===key ? promptCache.value : null;
  if (raw && raw!==promptCache?.raw) {
    try { prior=JSON.parse(raw); } catch { prior=null; }
  }
  const turn=source ? sha256([source.index,source.hash,source.version]).slice(0,24) : null;
  const {next,...signals}=turnPromptDelta(blocks,prior,dictionary,turn,root,()=>{
    let actor=player;
    try { actor ||= mvuContext(appScope.host)?.name1; } catch {}
    return [actor,...extractSceneSignals(scene,dictionary,people).presentPeople];
  });
  return {signals,commit(){
    if (!next || serial!==promptRevision) return;
    const encoded=JSON.stringify(next);
    try { if (store && store.getItem(key)!==raw) return; } catch {}
    promptCache={key,value:next,raw:encoded};
    if (encoded!==raw) {
      try { store?.setItem(key,encoded); } catch {}
    }
  }};
}

function captureRecallSnapshot(){
    if(appScope.currentMemoryMutation())return null;
    return {memoryCards:appScope.state.cards,cards:[...appScope.state.cards,...(appScope.core.settings.knowledgeEnabled?appScope.knowledgeCache.filter(card=>!appScope.state.hidden.includes(card.id)):[])],settings:appScope.core.settings,dictionary:appScope.activeDictionary(),starredFloors:appScope.state.starredFloors??[],directoryOverrides:appScope.state.directoryOverrides??{},revision:appScope.recallRevision,safetyRevision:appScope.recallSafetyRevision};
  }

function recallChanged({ clear = false, publicationOnly=false } = {}) {
    if(!publicationOnly){appScope.recallSafetyRevision++;appScope.committedRecall=null;lastTurnRecall=null;}
    appScope.recallRevision++; appScope.state.preview = null; if(clear)appScope.state.actual = null;
    if (clear) appScope.recallCache.clear();
  }

async function readNarrativeSource({floor}={}){
    appScope.assertCurrent();if(!Number.isInteger(floor)||floor<0)throw Error('请填写要预览的聊天楼号');
    const range=await appScope.core.readIndependentRange({startIndex:floor,endIndex:floor});appScope.assertCurrent();
    const source=range.messages.find(m=>m.index===floor);if(!source)throw Error('没有读到这一楼的原文');
    return clone(source);
  }

async function warmRecall() {
    const token = appScope.epoch, revision = appScope.recallRevision;
    const cards = [...appScope.state.cards, ...appScope.knowledgeCache.filter(card => !appScope.state.hidden.includes(card.id))];
    try {
      await prepareRecallIndex(appScope.recallCache, cards, appScope.core.settings, { scopeKey: stableStringify(recallScope()), revision });
      if(appScope.workspace?.isCurrent())appScope.assertCurrent(token);
    } catch (error) {
      if (token === appScope.epoch && revision === appScope.recallRevision) throw error;
    }
  }

function externalState({full=false}={}) {
    const paths=String(appScope.core.settings.externalStatePaths??'').split('\n').map(p=>p.trim()).filter(Boolean);
    if(!paths.length)return '未配置';
    const context=appScope.host.SillyTavern?.getContext?.()??appScope.host.getContext?.();
    const root={chatMetadata:context?.chatMetadata, lastMessageExtra:context?.chat?.at(-1)?.extra};
    const values={};for(const path of paths){const keys=path.split('.');if(!['chatMetadata','lastMessageExtra'].includes(keys[0])||keys.some(k=>['__proto__','constructor','prototype'].includes(k)))continue;let value=root;for(const key of keys)value=value?.[key];if(value!==undefined)values[path]=value;}
    const result=JSON.stringify(values);return full||result.length<=4000?result:'所选外部状态过长，请缩小字段路径';
  }

async function preview(query, { personaUnits=0,online = false, context='',characterContext=context,sceneContext='',playerSpeaker='',clock=null,snapshot=null,dossierPeople=[],dossierProfiles=[],excludeCardIds=null,includeDirectory=true,signal,publish=true,throughFloor=null,systemBlocks=[],triggeredCast=[],triggeredPairs=[],triggeredTopics=[] } = {}) {
    appScope.assertCurrent(); if(appScope.state.stale) throw new Error('正文已修改，先重新整理');
    if(appScope.currentMemoryMutation())throw appScope.pendingMemoryMutation();
    if (appScope.recallBusy&&!snapshot) throw new Error('记忆正在更新，请稍后检索');
    const op=appScope.begin(false),abort=()=>op.abort();appScope.recallReaders++;
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    try {
    // Foreground recall owns the cache snapshot. Drain one canceled background
    // checkpoint before loading it; maintenance must not clear a live query.
    let backgroundWaitMs=0,backgroundFallback=false;
    const revision = snapshot?.revision??appScope.recallRevision;
    const safetyRevision=snapshot?.safetyRevision??appScope.recallSafetyRevision;
    const settings=snapshot?.settings??appScope.core.settings;
    const source=sourceView(appScope.workspace,snapshot?.cards??[...appScope.state.cards,...await appScope.knowledgeCards(query)]);
    const cards=asOf(source.cards,throughFloor);
    const lookup=context?`${query}\n最近剧情参照：${context}\n当前询问：${query}`:query;
    if(!clock)try{clock=sceneClockFromMessages(await appScope.core.sceneMessages?.()??[],{fallbackDate:settings.storyDate});}catch(error){op.check();void appScope.reportError(error,{task:'recall',stage:'prepare'});clock={date:null,status:'unavailable',source:'scene'};}
    op.check();
    let hostPlayerName='';
    try{
      const name=mvuContext(appScope.host)?.name1;
      if(typeof name==='string'&&name.length<=160)hostPlayerName=name.trim();
    }catch{/* Optional identity unavailable: preserve ordinary recall and uncertainty. */}
    const playerName=settings.skillEvidenceEnabled===true?hostPlayerName:'';
    const resolvedPlayerSpeaker=playerSpeaker||hostPlayerName;
    const castingOverrides=appScope.state.dynamicPersona?.castingOverrides??{};
    let liveChat=null;
    try{const chat=mvuContext(appScope.host)?.chat;if(Array.isArray(chat)&&chat.length)liveChat=chat;}catch{/* Live chat optional for raw detail sniper. */}
    if (liveChat && Number.isInteger(throughFloor) && throughFloor >= 0) liveChat = liveChat.slice(0, throughFloor + 1);
    const deliveredState = systemBlocks.length && liveChat?.length ? liveChat.slice(-4).reverse().filter(m=>m && !m.is_user && !m.is_system && !m.is_hidden && !m.hidden && m.role!=='user' && m.role!=='system').map(readLiveState)
      .find(state=>{
        if (!state) return false;
        const json=JSON.stringify(state);
        const html=json.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
        return systemBlocks.some(text=>text.includes(json)||text.includes(html));
      }) ?? null : null;
    const ext=externalState({full:true});
    const externalText=ext!=='未配置'&&ext!=='{}'?'[外部权威状态·只读]\n'+ext:'';
    const result = await recallMemory(cards, lookup, {...settings,externalText,personaUnits,storyDate:clock.date??'',sceneClock:clock}, { ...(online ? await retrievalAdapters(cards) : {}),signal:op.signal, indexCache: appScope.recallCache, scopeKey: stableStringify(recallScope()), revision, dictionary:cards!==source.cards||source.dirty||source.unknown?null:snapshot?.dictionary??appScope.activeDictionary(),focusQuery:query,ordinaryQuery:context?[query,context].join('\n'):query,characterQuery:[query,characterContext].filter(Boolean).join('\n'),sceneContext,triggeredCast,triggeredPairs,triggeredTopics,dossierPeople,dossierProfiles,playerSpeaker:resolvedPlayerSpeaker,castingOverrides,customModules:appScope.state.modules,starredFloors:snapshot?.starredFloors??appScope.state.starredFloors??[],directoryOverrides:snapshot?.directoryOverrides??appScope.state.directoryOverrides??{},excludeCardIds,includeDirectory,liveChat,deliveredState,...(settings.skillEvidenceEnabled===true?{playerName}:{} ) });
    result.sceneClock=clock;
    result.trace.sourceSync={throughFloor,withheld:source.cards.length-cards.length,revision:source.revision,dirty:source.dirty,unknown:source.unknown,verified:source.verified};
    result.trace.timings.backgroundWaitMs=backgroundWaitMs;
    if(backgroundFallback){result.degraded=true;}
    op.check(); if (snapshot?safetyRevision!==appScope.recallSafetyRevision:revision!==appScope.recallRevision) throw new Error('记忆或设置已更新，请重新检索');
    if(publish){appScope.state.preview = result; appScope.notify();}return result;
    } finally { signal?.removeEventListener('abort',abort);appScope.recallReaders--;op.finish(); }
  }

async function inject(payload,{dossierPeople=[],dossierProfiles=[],personaInjection,preparation=injectionTiming(appScope.host.document),recallQuery:sourceQuery,sceneMessages:sourceSceneMessages,rewriting=false}={}) {
    if (!payload || !Array.isArray(payload.messages) || appScope.injectedPayloads.has(payload)) return;
    const started=Date.now();
    const ready=await awaitRecallReady(appScope,()=>appScope.recallBusy&&!appScope.committedRecall);
    if(appScope.injectedPayloads.has(payload))return;
    const log=appScope.injectionLog,initialToken=appScope.epoch;
    let querySource='unknown',request=injectionRequestMetadata(payload,sourceSceneMessages,sourceQuery);
    const audit=(status,options={})=>{const stages=preparation.finish();if(log&&appScope.core.settings.injectionLogEnabled)log.append({status,request,persona:personaInjection,preparation:stages,querySource,budgetUnits:appScope.core.settings.retrievalBudgetUnits,elapsedMs:Date.now()-started,...options});};
    if(!appScope.enabled||!appScope.core.settings.injectionEnabled){appScope.injectedPayloads.add(payload);audit('disabled');return;}
    if(!ready||appScope.state.stale||!appScope.workspace?.isCurrent()){appScope.injectedPayloads.add(payload);audit(appScope.state.stale?'stale':'unavailable');return;}
    if(appScope.currentMemoryMutation()){appScope.injectedPayloads.add(payload);audit('changed');return;}
    const liveContext=mvuContext(appScope.host);
    const staged=!sourceQuery && rewriteContext(liveContext,payload);
    rewriting=rewriting || Boolean(staged);
    const payloadType=payload?.type??payload?.generationType;
    const liveTail=Array.isArray(liveContext?.chat)?liveContext.chat.at(-1):null;
    const tailPlaceholder=Boolean(liveTail&&liveTail.is_user===false&&(!String(liveTail.mes??'').trim()||String(liveTail.mes??'').trim()==='...'));
    const skipPendingRefresh=Boolean(rewriting||liveContext?.streamingProcessor?.isFinished===false||tailPlaceholder||['swipe','regenerate'].includes(payloadType));
    if(appScope.state.sourceStatus?.pending&&!skipPendingRefresh){
      try{await appScope.refresh({boundOnly:true});}
      catch(error){
        if(['HISTORY_UNAVAILABLE','CHAT_IDENTITY_NOT_READY'].includes(error?.code)){
          void appScope.runtimeLog.record({task:'recall',phase:'reading',level:'warning',details:{stage:'prepare',reason:error.code,deferredSourceVerify:true}});
        }else{
          void appScope.reportError(error,{task:'recall',stage:'prepare'});
          appScope.injectedPayloads.add(payload);
          audit(initialToken===appScope.epoch?'failed':'changed');
          return;
        }
      }
    }
    appScope.injectedPayloads.add(payload);
    await appScope.syncModulesQuietly();
    preparation.mark('syncMs');
    if(appScope.state.stale||!appScope.workspace?.isCurrent()||appScope.epoch!==initialToken){audit('changed');return;}
    const token = appScope.epoch;
    const revision = appScope.recallSafetyRevision;
    if(!appScope.committedRecall&&!appScope.recallBusy)appScope.committedRecall=captureRecallSnapshot();
    const snapshot=appScope.committedRecall?{...appScope.committedRecall,dictionary:appScope.activeDictionary()}:null;
    const messages = payload.messages;
    let sceneMessages=sourceSceneMessages??[];
    if(!sourceQuery&&!sourceSceneMessages){
      const fallbackLiveScene=Array.isArray(liveContext?.chat)&&liveContext.chat.length
        ? {chat:liveContext.chat,endExclusive:(tailPlaceholder||(payloadType==='swipe'&&liveTail?.is_user===false))?liveContext.chat.length-1:liveContext.chat.length}
        : undefined;
      const liveScene=staged||((liveContext?.streamingProcessor?.isFinished===false||tailPlaceholder||['swipe','regenerate'].includes(payloadType))?fallbackLiveScene:undefined);
      try{sceneMessages=await appScope.core.sceneMessages?.(liveScene)??[];}
      catch{
        if(!liveScene&&fallbackLiveScene){
          try{sceneMessages=await appScope.core.sceneMessages?.(fallbackLiveScene)??[];}catch{}
        }
      }
    }
    if(staged){
      sceneMessages=sceneMessages.filter(m=>m.index<staged.endExclusive);
      if(!sceneMessages.some(m=>m.role==='user'&&m.text?.trim())){
        sceneMessages=staged.chat.slice(0,staged.endExclusive).map((m,index)=>({index,role:m.is_system?'system':m.is_user?'user':'assistant',speaker:m.name,text:m.mes}));
      }
    }
    const recallQuery=sourceQuery??sceneRecallQuery(messages,sceneMessages,{...(snapshot?.settings??appScope.core.settings),rewriting,rewriteDraftAt:staged?.draftAt,narrativeExtraction:(snapshot?.settings??appScope.core.settings).narrativeExtraction,excludedTags:(snapshot?.settings??appScope.core.settings).excludedTags});
    const {intent:query,context,characterContext,sceneContext='',playerSpeaker=''}=recallQuery;querySource=recallQuery.source;
    request=injectionRequestMetadata(payload,sceneMessages,recallQuery);
    const source=sceneMessages.find(message=>message.index===request.triggerFloor);
    const mainTurn=request.kind==='main'&&['normal','regenerate','swipe','unknown'].includes(request.type);
    const clock=sceneClockForRequest(messages,sceneMessages,recallQuery,{fallbackDate:(snapshot?.settings??appScope.core.settings).storyDate});
    const liveCastingOverrides=appScope.state.dynamicPersona?.castingOverrides??{};
    const systemBlocks=messages.filter(m=>m.role==='system'&&typeof m.content==='string').map(m=>m.content);
    const blocks=mainTurn ? externalPromptBlocks(messages) : [];
    const promptRoot=mainTurn ? sha256(blocks).slice(0,24) : null;
    const turnKey=source&&mainTurn?sha256({token,revision,sourceVersion:sourceVersion(appScope.workspace),index:source.index,hash:source.hash,version:source.version,
      query,context,characterContext,sceneContext,playerSpeaker,promptRoot,castingOverrides:liveCastingOverrides,clock,dossierPeople,dossierProfiles,persona:personaInjection?.text??''}):null;
    const previous=rewriting&&turnKey&&lastTurnRecall?.key===turnKey?lastTurnRecall.result:null;
    if(!rewriting&&mainTurn)lastTurnRecall=null;
    if(!sourceQuery)preparation.mark('sourceMs');
    const diagnosticRun=await appScope.runtimeLog.start('recall');
    try {
      // Retrieval already bounds both optional network stages and retains its
      // local candidates on failure. An outer timeout used to throw that work
      // away, repeat projection/indexing and overwrite the online trace.
      const sensing=mainTurn && !previous && appScope.boundScope ? sensePrompt(blocks,promptRoot,source,snapshot?.dictionary??appScope.activeDictionary(),sceneContext,dossierPeople,playerSpeaker) : null;
      const result = previous
        ? {...previous,trace:{...previous.trace,timings:{},rerank:{status:'skipped'},deadline:null}}
        : await preview(query, { personaUnits:personaInjection?.text?estimateUnits(personaInjection.text)+1:0,online: !rewriting&&(appScope.core.settings.rerankEnabled),context,characterContext,sceneContext,playerSpeaker,snapshot,clock,dossierPeople,dossierProfiles,publish:false,throughFloor:source?.index,systemBlocks,...sensing?.signals });
      preparation.mark('recallMs');
      appScope.assertCurrent(token); if (revision !== appScope.recallSafetyRevision || !appScope.enabled || !appScope.core.settings.injectionEnabled){audit('changed');return;}
      const role = ['system','user'].includes(appScope.core.settings.injectionRole) ? appScope.core.settings.injectionRole : 'system';
      const content=result.text;
      if(sensing){
        result.trace.promptDelta={chunks:sensing.signals.deltaCount,scanned:sensing.signals.scanned,step:sensing.signals.step};
        sensing.commit();
      }
      if(!content){audit('empty',{query,result});return;}
      if(!rewriting&&turnKey)lastTurnRecall={key:turnKey,result};
      const item = { role, content };
      // Idempotent guard: never double-inject if the host shallow-cloned `payload` around the same `messages` array.
      const alreadyInjected = messages.some(m => m?.role === role && m?.content === content);
      if (!alreadyInjected) {
        // The host awaits this event before serializing this same messages array.
        const insertAt = resolveInjectionIndex(messages, appScope.core.settings.injectionPosition, { anchorIndex: recallQuery.realUserIndex });
        let prior=-1;
        if (role==='system' && (rewriting || ['regenerate','swipe'].includes(request.type))) {
          const [header,...lines]=content.split(/\r?\n/u);
          const sections=new Set(lines.filter(line=>/^\S[^:]*:\s*$/u.test(line)));
          if (header?.trim() && sections.size && !externalPromptBlocks([{role,content:header}]).length) {
            prior=messages.findIndex(m=>{
              if (m?.role!==role || typeof m.content!=='string' || !m.content.startsWith(header+'\n') && !m.content.startsWith(header+'\r\n')) return false;
              const roots=m.content.split(/\r?\n/u).slice(1).filter(line=>/^\S/u.test(line));
              return roots.length>0 && roots.every(line=>sections.has(line));
            });
          }
        }
        if (prior>=0) messages.splice(prior,1);
        messages.splice(insertAt-Number(prior>=0 && prior<insertAt),0,item);
      }
      appScope.injectedPayloads.add(payload);
      appScope.state.actual = { ...result, text:content, usedUnits:estimateUnits(content), previewOnly:false, sent:false, stage:'request_prepared', preparedAt:Date.now() };
      audit('prepared',{query,text:content,result:appScope.state.actual,role,position:appScope.core.settings.injectionPosition});
      // 本轮注入花了多久、花在哪一步：写进运行日志，用户才能判断慢在重排还是本地检索。
      try{
        const t=result.trace?.timings??{},deadline=result.trace?.deadline??{};
        appScope.runtimeLog.record({run:diagnosticRun,task:'recall',phase:'prepared',details:{
          elapsedMs:Date.now()-started,
          rerankMs:Number.isFinite(t.rerankMs)?t.rerankMs:0,
          localMs:Number.isFinite(t.localMs)?t.localMs:0,
          totalMs:Number.isFinite(t.recallMs)?t.recallMs:Date.now()-started,
          deadlineMs:Number.isFinite(deadline.nominalAllowanceMs)?deadline.nominalAllowanceMs:0,
          deadlineScope:deadline.scope==='online_stages_shared'?'shared':'per_api',
          rerank:result.trace?.rerank?.status??'disabled',
          candidates:Number.isFinite(result.candidateCount)?result.candidateCount:undefined,
          usedUnits:appScope.state.actual.usedUnits,
        }});
      }catch{/* 记时不得影响注入本身 */}
      if (result.degraded) {
        const authFailed = result.trace?.rerank?.reason === 'auth_failed';
        appScope.state.message = authFailed
          ? '本轮记忆已加入；重排接口密钥失效（HTTP 401/403），已暂停在线请求并回退本地检索，请检查接口密钥。'
          : '本轮记忆已加入；在线检索未完全可用，召回可能不完整，请查看本轮注入。';
      }
      appScope.notify();
    } catch(error) { void appScope.reportError(error,{task:'recall',stage:'background'});audit(token===appScope.epoch?'failed':'changed',{query});if(token===appScope.epoch)appScope.setMessage('本轮记忆未加入请求：来源变化或检索失败'); }
  }

async function retrievalAdapters(cards) {
    const options = {};
    if (appScope.core.settings.rerankEnabled&&appScope.apiConnectionReady('rerank')) {
      let c, failure;
      try { c = appScope.client('rerank'); } catch (error) { failure = error; }
      options.reranker = async ({query,candidates,signal}) => {
        if (failure) throw failure;
        const documents=candidates.map(x=>{const record=x.record??x;return x.text??rerankDocument(record,recordDescription(record),query);});
        const authTag=c.profile?sha256({authMode:c.profile.authMode,header:c.profile.apiKeyHeader,key:c.profile.apiKey}).slice(0,12):'';
        const laneKey=sha256({scope:appScope.boundScope,url:c.profile.url,model:c.profile.model,authTag});
        const result = await appScope.rerankLane(laneKey,()=>withTimeout(c.rerank({model:c.profile.model,query,documents,top_n:candidates.length},{signal}), appScope.rerankBudgetMs(), '重排请求'),{signal});
        if (!Array.isArray(result.results) || result.results.length !== candidates.length) throw new Error('重排结果数量不匹配');
        const seen=new Set();
        return result.results.map(item=>{if(!Number.isInteger(item.index)||item.index<0||item.index>=candidates.length||seen.has(item.index))throw new Error('重排索引无效');seen.add(item.index);return {id:candidates[item.index].id,score:item.relevance_score??item.score};});
      };
    }
    // Optional recall lanes may degrade gracefully, but their cause must remain
    // inspectable even when the main chat successfully continues.
    if(options.reranker){const rerank=options.reranker;options.reranker=async args=>{try{return await rerank(args);}catch(error){void appScope.reportError(error,{task:'recall',stage:'validate',modelRole:'rerank',level:'warning'});throw error;}};}
    return options;
  }
  return Object.freeze({ captureRecallSnapshot, recallChanged, readNarrativeSource, warmRecall, externalState, preview, inject });
}
