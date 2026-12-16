import { mvuContext } from '../product-custom-modules.js';
import { retrospectiveState } from '../product-memory-retrospective-controller.js';
import { stableStringify } from '../utils.js';
import { failureText } from '../product-feedback.js';
import { HostAdapter } from '../host-adapter.js';
import { createWorkspace } from '../product-workspace.js';
import { createInjectionLog } from '../product-injection-log.js';
import { beginRecallOpen, awaitRecallReady, sceneRecallQuery, auxiliaryInjectionReason, injectionTiming } from '../product-recall-packing.js';
import { rewriteContext } from '../product-rewrite-context.js';
import { PROMPT_KEY } from './shared.js';

/** lifecycle orchestration. Dependencies are limited by service-contracts.js. */
const sourceEvents = ['CHAT_CHANGED','MESSAGE_SENT','MESSAGE_RECEIVED','MESSAGE_EDITED','MESSAGE_UPDATED','MESSAGE_SWIPED','MESSAGE_DELETED','MESSAGE_SWIPE_DELETED'];

function protectedSourceEnd(app) {
  const dp=app.state.dynamicPersona??{};
  let end=Math.max(app.core.sourceEndIndex??-1,app.state.savedThrough??-1);
  for (const group of [app.state.batches,dp.batches,dp.manualPlan?.items,dp.profiles]) {
    for (const r of group??[]) end=Math.max(end,r.endIndex??r.through??-1);
  }
  return end;
}

function prefixStampsIntact(app) {
  const baseline=app.moduleSourceBaseline,end=protectedSourceEnd(app);
  const ctx=mvuContext(app.host),chat=ctx?.chat,id=ctx?.getCurrentChatId?.()??ctx?.chatId;
  if (!id || id!==app.moduleSourceChatId || !Array.isArray(chat) || !Array.isArray(baseline) ||
      !Number.isSafeInteger(end) || end>=Math.min(chat.length,baseline.length)) return false;
  for (let i=0;i<=end;i++) {
    const row=baseline[i],stamp=chat[i] && app.moduleStamp(chat[i]);
    if (!row || !stamp || !Object.keys(row).every(k=>row[k]===stamp[k])) return false;
  }
  return true;
}

export function sourcePrefixIntact(app) {
  if (app.state.sourceStatus?.invalid || app.state.sourceStatus?.unknown) return false;
  return prefixStampsIntact(app);
}

export function createFloorWatcher(app, reload) {
  const pending = new Set(), indexes = new Set();
  let handle, running, stopped = false, generation = 0;
  const same = (a,b) => a && b && Object.keys(a).every(k => a[k] === b[k]);
  async function settle(names, touched, token) {
    const epoch = app.epoch;
    const live = () => !stopped && !app.disposed && token === generation && epoch === app.epoch;
    const reason = names.has('CHAT_CHANGED') ? 'CHAT_CHANGED' : names.values().next().value;
    if (!app.workspace?.isCurrent() || app.state.stale) return reload(reason);
    const context = mvuContext(app.host);
    const chat = context?.chat;
    const id = context?.getCurrentChatId?.() ?? context?.chatId;
    if (names.has('CHAT_CHANGED') || !id) {
      const ref = await app.hostAdapter.currentRef();
      if (!live()) return;
      if (!ref || stableStringify(ref) !== app.boundRefKey) return reload('CHAT_CHANGED');
    }
    if (app.moduleSourceChatId && id !== app.moduleSourceChatId) return reload('CHAT_CHANGED');
    const old = app.moduleSourceBaseline;
    if (!Array.isArray(chat) || !old) return reload(reason);
    const count = chat.length, last = count - 1, end = old.length - 1;
    const at = i => i >= 0 && chat[i] && app.moduleStamp(chat[i]);
    const changed = i => !same(old[i], at(i));
    const mutation = [...names].some(n => !['MESSAGE_SENT','MESSAGE_RECEIVED'].includes(n));
    let first = Math.min(count, old.length);
    if (mutation && (touched.has(-1) || names.has('CHAT_CHANGED') || names.has('MESSAGE_DELETED'))) {
      for (let i = 0; i < first; i++) if (changed(i)) { first = i; break; }
    } else {
      for (const i of touched) if (i < first && changed(i)) first = i;
      if (end >= 0 && end < first && changed(end)) first = end;
    }
    if (first === count && end === last) {
      if (names.has('MESSAGE_UPDATED') && app.state.modules?.some(m => m.enabled && m.mode === 'mvu' && !m.archived)) await app.syncModulesQuietly();
      return;
    }
    const protectedEnd=protectedSourceEnd(app);
    const tailOnly=first>protectedEnd && !app.opening && prefixStampsIntact(app);
    if (first<=protectedEnd || ((first<=end || mutation) && !tailOnly)) return reload('MESSAGE_EDITED');
    if (!live()) return;
    old.length = first;
    for (let i = first; i < count; i++) old.push(at(i));
    if (app.sourceContextComplete) app.state.autoLastIndex = last;
    if (app.state.modules?.some(m => m.enabled && m.mode === 'mvu' && !m.archived)) await app.syncModulesQuietly();
    if (!live()) return;
    app.queueAutomaticSummary(last);
    app.dynamicPersona.wake();
    app.notify();
  }
  async function flush() {
    clearTimeout(handle);
    while (running) await running;
    if (stopped || app.disposed || !pending.size) return;
    const names = new Set(pending), touched = new Set(indexes), token = generation, epoch = app.epoch;
    pending.clear();
    indexes.clear();
    const task = settle(names,touched,token).catch(error => {
      if (stopped || app.disposed || token !== generation || epoch !== app.epoch) return;
      void app.reportError(error,{task:'background',stage:'source_check'});
      reload('CHAT_CHANGED');
    });
    running = task;
    try { await task; } finally { if (running === task) running = null; }
  }
  function schedule(name, detail) {
    if (app.disposed || stopped) return;
    pending.add(name);
    const index = detail?.index ?? detail?.messageId ?? detail;
    if (Number.isSafeInteger(index) && index >= 0) indexes.add(index);
    else if (name !== 'MESSAGE_SENT' && name !== 'MESSAGE_RECEIVED') indexes.add(-1);
    clearTimeout(handle);
    handle = setTimeout(flush, 240);
  }
  function dispose() {
    stopped = true;
    generation++;
    clearTimeout(handle);
    indexes.clear();
    pending.clear();
  }
  return { schedule, flush, dispose };
}

export function createLifecycleService(appScope) {
  let watcher, detachWatcher, foregroundGenType = null;
  function watch(list) {
    detachWatcher?.();
    const current = watcher = createFloorWatcher(appScope, reason => {
      if (!appScope.state.stale && appScope.workspace) {
        appScope.core.invalidateBoundSource?.(reason);
        invalidate(reason);
      }
      if (appScope.tracking) requestChatFollow();
    });
    const listeners = [];
    detachWatcher = () => {
      current.dispose();
      for (const off of listeners.splice(0)) {
        try { Promise.resolve(off()).catch(error=>appScope.reportError(error,{stage:'source_cleanup'})); }
        catch (error) { void appScope.reportError(error,{stage:'source_cleanup'}); }
      }
    };
    list.push(detachWatcher);
    for (const name of sourceEvents) {
      try {
        const off = appScope.hostAdapter.subscribe(name, payload => current.schedule(name, payload));
        if (off) listeners.push(typeof off === "function" ? off : () => off.unsubscribe?.());
      } catch (error) {
        if (error?.code === "CANCELED") throw error;
      }
    }
  }
async function personaPromptManager() {
    const exposed=appScope.host.promptManager??mvuContext(appScope.host)?.promptManager;
    if(exposed)return exposed;
    if(typeof appScope.host.document?.createElement!=='function')return null;
    // Read the already-loaded host singleton. Optional capability: an older
    // host keeps its original card fields when no provenance hook is available.
    appScope.personaPromptModule??=import('/scripts/openai.js').catch(()=>null);
    return (await appScope.personaPromptModule)?.promptManager??null;
  }

function bindGenerationLifecycle(){
    if(appScope.generationListeners.length)return;
    for(const name of ['GENERATION_STARTED','GENERATION_ENDED','GENERATION_STOPPED']){
      try{appScope.generationListeners.push(appScope.hostAdapter.subscribe(name,(type,_options,dryRun)=>{
        if(dryRun===true)return;
        foregroundGenType=name==='GENERATION_STARTED'?(typeof type==='string'&&type?type:null):null;
        markForeground(name==='GENERATION_STARTED');
      }));}catch{/* Injection has its own guard on older hosts. */}
    }
    try{appScope.generationListeners.push(appScope.hostAdapter.subscribe('CHAT_COMPLETION_PROMPT_READY',async payload=>{
      if(!await awaitRecallReady(appScope,()=>appScope.opening))return;
      if(appScope.enabled&&appScope.core.settings.dynamicPersonaEnabled)await appScope.dynamicPersona.ensureSources();
      appScope.personaWorldbook.applyCardPrompt(payload,appScope.enabled&&appScope.core.settings.dynamicPersonaEnabled&&!auxiliaryInjectionReason({messages:payload?.chat})?appScope.dynamicPersona.profiles():[]);
    }));}catch{}
    try{appScope.generationListeners.push(appScope.hostAdapter.subscribe('CHAT_COMPLETION_SETTINGS_READY', async payload => {
      await watcher?.flush();
      if((appScope.state.stale || !appScope.workspace?.isCurrent()) && !appScope.opening && !appScope.active && !appScope.disposed){
        try{await open({enable:appScope.enabled,passive:true,skipHistoryTail:true});}catch(error){if(error?.code!=='CANCELED')void appScope.reportError(error,{task:'recall',stage:'reopen_before_inject'});}
      }
      if(!await awaitRecallReady(appScope,()=>appScope.opening)){
        void appScope.runtimeLog.record({task:'recall',phase:'skipped',level:'warning',details:{stage:'prepare',reason:appScope.state.stale?'stale':appScope.opening?'open_timeout':'not_ready'}});
        if(appScope.core.settings.injectionLogEnabled)appScope.injectionLog?.append({status:appScope.state.stale?'stale':'unavailable'});
        return;
      }
      if(auxiliaryInjectionReason(payload)){
        if(appScope.injectedPayloads.has(payload))return;
        await appScope.personaWorldbook.finalize(payload,[]);
        appScope.injectedPayloads.add(payload);
        if(appScope.core.settings.injectionLogEnabled)appScope.injectionLog?.append({status:'auxiliary',persona:{replaced:0,supplemental:0,profiles:[]}});
        return;
      }
      appScope.injecting++;appScope.providerScheduler.setForeground?.(true);appScope.dynamicPersona.interruptReview();
      const preparation=injectionTiming(appScope.host.document);
      try{
      if(appScope.personaWorldbook.foreignRequest(payload)){await appScope.personaWorldbook.finalize(payload,[]);return;}
      if(!appScope.enabled||(!appScope.core.settings.injectionEnabled&&!appScope.core.settings.dynamicPersonaEnabled)){
        await appScope.inject(payload,{preparation});return;
      }
      const requestEpoch=appScope.epoch;
      const context=appScope.host.SillyTavern?.getContext?.()??appScope.host.getContext?.();
      const rewrite=rewriteContext(context,payload);
      const streaming=context?.streamingProcessor?.isFinished===false&&Array.isArray(context.chat);
      const payloadType=payload?.type??payload?.generationType??foregroundGenType;
      const liveTail=Array.isArray(context?.chat)?context.chat.at(-1):null;
      const tailPlaceholder=Boolean(liveTail&&liveTail.is_user===false&&(!String(liveTail.mes??'').trim()||String(liveTail.mes??'').trim()==='...'));
      const skipPendingRefresh=Boolean(rewrite||streaming||tailPlaceholder||['swipe','regenerate'].includes(payloadType));
      if(appScope.state.sourceStatus?.pending&&!skipPendingRefresh){
        try{await appScope.refresh({boundOnly:true});}
        catch(error){
          if(['HISTORY_UNAVAILABLE','CHAT_IDENTITY_NOT_READY'].includes(error?.code)){
            void appScope.runtimeLog.record({task:'recall',phase:'reading',level:'warning',details:{stage:'prepare',reason:error.code,deferredSourceVerify:true}});
          }else{throw error;}
        }
      }
      const fallbackLiveScene=Array.isArray(context?.chat)&&context.chat.length
        ? {chat:context.chat,endExclusive:(tailPlaceholder||(payloadType==='swipe'&&liveTail?.is_user===false))?context.chat.length-1:context.chat.length}
        : undefined;
      const liveScene=rewrite??((streaming||tailPlaceholder||['swipe','regenerate'].includes(payloadType))?fallbackLiveScene:undefined);
      let sourceMessages=[];
      try{sourceMessages=await appScope.core.sceneMessages(liveScene)??[];}
      catch{
        if(!liveScene&&fallbackLiveScene){
          try{sourceMessages=await appScope.core.sceneMessages(fallbackLiveScene)??[];}catch{}
        }
      }
      if(rewrite && !sourceMessages.some(m=>m.role==='user'&&m.text?.trim())){
        sourceMessages=rewrite.chat.slice(0,rewrite.endExclusive).map((m,index)=>({index,role:m.is_system?'system':m.is_user?'user':'assistant',speaker:m.name,text:m.mes}));
      }
      const recallQuery=sceneRecallQuery(payload.messages,sourceMessages,{rewriting:Boolean(rewrite),rewriteDraftAt:rewrite?.draftAt,narrativeExtraction:appScope.core.settings.narrativeExtraction});
      if(rewrite&&recallQuery.source!=='chat_source'){
        void appScope.runtimeLog.record({task:'recall',phase:'skipped',level:'warning',details:{stage:'prepare',reason:'rewrite_unanchored',querySource:recallQuery.source}});
        if(appScope.core.settings.injectionLogEnabled)appScope.injectionLog?.append({status:'unavailable',querySource:recallQuery.source});
        await appScope.personaWorldbook.finalize(payload,[]);
        return;
      }
      const sceneQuery=recallQuery.mainSceneProse?[recallQuery.mainSceneProse,recallQuery.intent].filter(Boolean).join('\n'):undefined;
      preparation.mark('sourceMs');
      let personaInjection;
      if(!appScope.injectedPayloads.has(payload))try{personaInjection=await appScope.dynamicPersona.inject(payload,{enabled: appScope.enabled,sceneQuery,playerSpeaker:recallQuery.playerSpeaker,anchorIndex:recallQuery.realUserIndex});}catch(error){void appScope.reportError(error,{task:'persona',stage:'prepare'});}
      preparation.mark('personaMs');
      if(requestEpoch!==appScope.epoch){
        if(appScope.core.settings.injectionLogEnabled)appScope.injectionLog?.append({status:'changed'});
        await appScope.personaWorldbook.finalize(payload,[]);return;
      }
      await appScope.inject(payload,{dossierPeople:personaInjection?.people??[],dossierProfiles:personaInjection?.profiles??[],personaInjection,preparation,recallQuery,sceneMessages:sourceMessages,rewriting:Boolean(rewrite)});
      }catch(error){
        void appScope.reportError(error,{task:'recall',stage:'prepare'});
        if(!appScope.injectedPayloads.has(payload)&&appScope.core.settings.injectionLogEnabled){
          appScope.injectionLog?.append({status:'failed',preparation:preparation.finish()});
        }
      }finally{preparation.finish();appScope.injecting--;appScope.providerScheduler.setForeground?.(appScope.foregroundBusy());if(!appScope.foregroundBusy()){wakeChatFollower();appScope.queueAutomaticSummary();appScope.dynamicPersona.wake();}}
    }));}catch(error){void appScope.reportError(error,{task:'background',stage:'recall_subscription'});}
  }

function markForeground(value){
    appScope.foreground=value;appScope.state.foregroundBusy=value;appScope.providerScheduler.setForeground?.(appScope.foregroundBusy());appScope.notify();
    if(value){clearTimeout(appScope.followTimer);appScope.followTimer=null;appScope.vectorJob?.cancel();appScope.dynamicPersona.interruptReview();appScope.retrospectiveOperation?.abort();
    }
    else {wakeChatFollower();appScope.queueAutomaticSummary();appScope.dynamicPersona.wake();appScope.wakeVectors();}
  }

async function clearPrompt() { try { await appScope.hostAdapter?.setExtensionPrompt?.(PROMPT_KEY, '', 1, 1, false, 0); } catch { /* capability reported at enable */ } }

async function stopListeners() { for (const off of appScope.bindings.splice(0)) { try { await off(); } catch { /* tracked by host */ } } }

function emptyChatView(status='loading'){
    appScope.sourcePrefixVerified=false;
    appScope.retrospectiveOperation?.abort();appScope.retrospectiveSaved=null;appScope.state.memoryRetrospective=retrospectiveState(null);
    appScope.dynamicPersona.clear();
    appScope.state.summaryHold=null;
    appScope.workspace=null;appScope.boundScope=null;appScope.boundRefKey=null;appScope.moduleSourceBaseline=null;appScope.modules.clear();
    appScope.qualitySaved={};appScope.preparedQuality=null;Object.assign(appScope.state,{rawRecords:{},memoryControls:{},quality:null,qualityPlan:null,qualityProgress:'',cards:[],records:{},batches:[],deletedRecords:[],hidden:[],savedThrough:-1,autoStartFloor:1,autoOriginFloor:undefined,autoLastIndex:null,sourceStatus:null,progress:'',preview:null,actual:null,status,stale:status==='loading'});
    appScope.recallChanged({clear:true});
  }

function wakeChatFollower(){
    if(!appScope.tracking||appScope.disposed||!appScope.followPending||appScope.followTimer!==null||appScope.following||appScope.active||appScope.opening||appScope.foregroundBusy())return;
    // TT emits CHAT_CHANGED while completing its own UI work. Do not block
    // that emitter or bind to an intermediate ref inside its callback.
    appScope.followTimer=setTimeout(()=>{appScope.followTimer=null;void runChatFollower();},Math.max(0,appScope.followNotBefore-Date.now()));
  }

function requestChatFollow({content=false,retryDelay=0}={}){
    if(appScope.disposed)return;
    if(!retryDelay)appScope.followReadAttempts=0;
    appScope.followNotBefore=retryDelay?Date.now()+retryDelay:content?Date.now()+240:0;clearTimeout(appScope.followTimer);appScope.followTimer=null;
    appScope.followVersion++;appScope.followPending=true;wakeChatFollower();
  }

async function runChatFollower(){
    if(appScope.disposed||!appScope.tracking||appScope.active||appScope.opening||appScope.following||appScope.foregroundBusy())return;
    const version=appScope.followVersion;appScope.followPending=false;
    appScope.following=(async()=>{
      try{
        const target=await appScope.hostAdapter.currentRef();
        if(appScope.disposed||version!==appScope.followVersion)return;
        if(appScope.foregroundBusy()){appScope.followPending=true;return;}
        if(!target){await stopListeners();emptyChatView('no_chat');await clearPrompt();const text='打开一段聊天后，会自动加载对应记忆和总结批次';appScope.state.feedback={id:++appScope.feedbackSequence,kind:'chat',level:'info',text};appScope.setMessage(text);return;}
        if(appScope.workspace?.isCurrent()&&!appScope.state.stale&&appScope.boundRefKey===stableStringify(target)&&(appScope.core.readViewState?.()??appScope.core.state).status!=='invalidated')return;
        await open({enable:appScope.enabled,expectedRef:target,passive:true});
        appScope.followReadAttempts=0;
      }catch(error){
        if(appScope.disposed||version!==appScope.followVersion)return;
        if(error?.code==='CHAT_CHANGED'&&++appScope.followReadAttempts<=3){requestChatFollow({retryDelay:250});return;}
        if(error?.code==='HISTORY_UNAVAILABLE'&&++appScope.followReadAttempts<=3){requestChatFollow({retryDelay:[250,750,1500][appScope.followReadAttempts-1]});return;}
        if(error?.code!=='CANCELED'){
          void appScope.reportError(error,{task:'background',stage:'background'});
          const text=`当前聊天记忆加载未完成：${failureText(error)}`;
          appScope.state.feedback={id:++appScope.feedbackSequence,kind:'chat',level:'warning',text};appScope.setMessage(text);
        }
      }
    })();
    const following=appScope.following;
    try{await following;}finally{
      if(appScope.following!==following)return;
      appScope.following=null;
      if(appScope.followPending&&!appScope.disposed)wakeChatFollower();
      else {for(const resolve of appScope.followWaiters.splice(0))resolve();appScope.queueAutomaticSummary();appScope.dynamicPersona.wake();}
    }
  }

async function startChatTracking(){
    if(appScope.disposed)return;
    if(appScope.trackingStart)return appScope.trackingStart;
    appScope.trackingStart=(async()=>{
      await appScope.loadApiSettings();appScope.hostAdapter??=new HostAdapter(appScope.host);await appScope.hostAdapter.ready?.();if(appScope.disposed)return;
      bindGenerationLifecycle();appScope.tracking=true;
      watch(appScope.chatListeners);
      requestChatFollow();
    })();
    try{await appScope.trackingStart;}catch(error){appScope.trackingStart=null;throw error;}
  }

async function followCurrentChat({returnState=true}={}){
    await startChatTracking();if(appScope.disposed)return returnState?appScope.publicState():undefined;
    if(!appScope.followPending&&!appScope.following&&!appScope.opening&&appScope.workspace?.isCurrent()&&!appScope.state.stale){
      const epoch=appScope.epoch,version=appScope.followVersion;
      let target;
      try{target=await appScope.hostAdapter.currentRef();}catch{/* The follower handles unavailable identity. */}
      if(appScope.disposed)return returnState?appScope.publicState():undefined;
      if(target&&epoch===appScope.epoch&&version===appScope.followVersion&&appScope.workspace?.isCurrent()&&!appScope.state.stale&&appScope.boundRefKey===stableStringify(target))return returnState?appScope.publicState():undefined;
    }
    requestChatFollow();return new Promise(resolve=>{appScope.followWaiters.push(returnState?()=>resolve(appScope.publicState()):()=>resolve());wakeChatFollower();});
  }

function rememberModuleSources(){
    const context=mvuContext(appScope.host),chat=context?.chat;
    appScope.moduleSourceBaseline=Array.isArray(chat)?chat.map(appScope.moduleStamp):null;
    try{const id=context?.getCurrentChatId?.()??context?.chatId;appScope.moduleSourceChatId=typeof id==='string'&&id?id:null;}catch{appScope.moduleSourceChatId=null;}
  }

function sourceEventRelevant(reason,{sameRef=false}={}){
    if(reason==='CHAT_CHANGED'&&!sameRef){
      // TT also emits CHAT_CHANGED after API/regex display refreshes. Its
      // native ref getter is synchronous (TT 2.2); keep the binding only when
      // the complete native identity and the protected raw prefix still match.
      // Unknown/async references and partial contexts retain the reload path.
      try{const current=appScope.host.__TAURITAVERN__?.api?.chat?.current,ref=current?.ref?.call(current);if(!ref||typeof ref.then==='function'||stableStringify(ref)!==appScope.boundRefKey)return true;}
      catch{return true;}
    }
    if(reason==='MESSAGE_UPDATED'&&moduleMetadataOnly())return false;
    // The native context gives the complete live chat. Compare exact source
    // stamps, never infer a deletion position from MESSAGE_DELETED's new count.
    // Only an untouched prefix beyond every saved/planned source can retain the
    // binding; unknown/partial contexts keep the conservative reload path.
    if(appScope.state.stale||!appScope.workspace?.isCurrent()||!appScope.moduleSourceBaseline||appScope.moduleSourceChatId===null)return true;
    let context;try{context=mvuContext(appScope.host);if(context?.getCurrentChatId?.()!==appScope.moduleSourceChatId)return true;}catch{return true;}
    const chat=context?.chat;if(!Array.isArray(chat))return true;
    const baseline=appScope.moduleSourceBaseline;
    // A host refresh or tail update can leave every existing floor intact.
    // Keep the current binding and its existing source verification status.
    if((reason==='CHAT_CHANGED'||reason==='MESSAGE_UPDATED')&&chat.length>=baseline.length&&baseline.every((old,index)=>{
      const next=appScope.moduleStamp(chat[index]);
      return Object.keys(old).every(key=>old[key]===next[key]);
    }))return false;
    if(reason==='CHAT_CHANGED')return true;
    if(!appScope.sourcePrefixVerified&&(reason!=='MESSAGE_UPDATED'||chat.length<baseline.length))return true;
    const persona=appScope.state.dynamicPersona??{};
    const ends=[appScope.core.sourceEndIndex,...appScope.state.batches.map(b=>b.endIndex),...(persona.batches??[]).map(b=>b.endIndex),...(persona.manualPlan?.items??[]).map(b=>b.endIndex),...(persona.profiles??[]).map(p=>p.through)];
    if(!Number.isInteger(ends[0]))return true;
    const through=Math.max(-1,...ends.filter(Number.isSafeInteger));
    if(appScope.moduleSourceBaseline.length<=through||chat.length<=through)return true;
    for(let i=0;i<=through;i++){
      const old=appScope.moduleSourceBaseline[i],next=appScope.moduleStamp(chat[i]);
      if(Object.keys(old).some(k=>old[k]!==next[k]))return true;
    }
    return false;
  }

async function settledHistoryTail(){
    const context=mvuContext(appScope.host),chat=context?.chat;
    if(!appScope.sourceContextComplete||!Array.isArray(chat)||context?.getCurrentChatId?.()!==appScope.moduleSourceChatId){
      const workspace=appScope.workspace;
      const lastIndex=await appScope.core.historyTail();
      if(workspace===appScope.workspace&&workspace?.isCurrent()&&!appScope.state.stale){
        const live=mvuContext(appScope.host);
        const chatId=live?.getCurrentChatId?.();
        if(chatId&&chatId===appScope.moduleSourceChatId&&Array.isArray(live.chat)&&live.chat.length===lastIndex+1)appScope.sourceContextComplete=true;
      }
      return lastIndex;
    }
    const tail=await appScope.core.historyTail({includeMessage:true}),raw=chat.at(-1);
    if(tail.totalCount!==chat.length||!raw||tail.message.text!==String(raw.text??raw.mes??raw.content??'')||tail.message.version!==(raw.version??raw.swipeId??raw.swipe_id??0))throw Object.assign(new Error('酒馆尚未保存本次回复，稍后重读；已有结果保留'),{code:'HISTORY_UNAVAILABLE',details:{stage:'prepare',reason:'history_save_pending'}});
    return tail.index;
  }

function localPersonaHistoryState(){
    // Eligibility only: actual dispatch still verifies the persisted tail.
    const context=mvuContext(appScope.host);
    if(!appScope.sourceContextComplete||appScope.state.stale||!appScope.workspace?.isCurrent()||context?.getCurrentChatId?.()!==appScope.moduleSourceChatId||!Array.isArray(context.chat))return null;
    return {lastIndex:context.chat.length-1};
  }

function moduleMetadataOnly(){
    if(!appScope.state.modules.some(m=>m.mode==='mvu'&&m.enabled&&!m.archived)||!appScope.moduleSourceBaseline?.length||appScope.state.stale)return false;
    const chat=mvuContext(appScope.host)?.chat;
    return Array.isArray(chat)&&chat.length>=appScope.moduleSourceBaseline.length&&appScope.moduleSourceBaseline.every((old,i)=>{const next=appScope.moduleStamp(chat[i]);return Object.keys(old).every(k=>old[k]===next[k]);});
  }

function invalidate(reason) {
    appScope.sourcePrefixVerified=false;
    if(reason==='CHAT_CHANGED')appScope.sourceContextComplete=false;
    if(reason==='CHAT_CHANGED'){appScope.foreground=false;appScope.state.foregroundBusy=false;appScope.providerScheduler.setForeground?.(appScope.injecting>0);appScope.autoFailureRange='';appScope.autoFailureCount=0;}
    appScope.dynamicPersona.clear();
    appScope.epoch++; appScope.abortAll(); appScope.moduleSourceBaseline=null;appScope.modules.clear();appScope.state.cards=appScope.state.cards.filter(c=>!c.readonly);appScope.state.stale = true; appScope.state.preview = null; appScope.state.actual = null;
    appScope.recallChanged({ clear: true });
    if(appScope.tracking){emptyChatView();appScope.state.feedback={id:++appScope.feedbackSequence,level:'info',text:'正在加载当前聊天的记忆和总结批次…'};}
    clearPrompt(); appScope.state.status = appScope.tracking?'loading':'stale'; appScope.setMessage(appScope.tracking?'正在加载当前聊天的记忆和总结批次…':reason === 'CHAT_CHANGED' ? '聊天已切换；开始总结时会自动读取当前聊天' : '正文已修改，旧记忆已暂停注入；重新整理相关范围后恢复');
  }

async function open({enable = true, expectedRef, passive=false,rebind=false,skipHistoryTail=false} = {}) {
    if (appScope.active || appScope.opening) throw new Error('请先停止当前任务');
    appScope.opening = true;appScope.vectorStopped=false;
    const finishRecallOpen=beginRecallOpen(appScope.state);
    const opener=new AbortController(), version=appScope.cancelVersion;
    appScope.operations.add(opener); appScope.active=opener;
    const checkOpen=()=>{if(opener.signal.aborted||version!==appScope.cancelVersion)throw Object.assign(new Error('聊天加载已取消'),{code:'CANCELED'});};
    try {
    await appScope.loadApiSettings();checkOpen();
    appScope.hostAdapter ??= new HostAdapter(appScope.host);bindGenerationLifecycle();
    const target=expectedRef??await appScope.hostAdapter.currentRef();checkOpen();
    if(!target)throw Object.assign(new Error('TT 当前没有打开聊天'),{code:'CHAT_REF_UNAVAILABLE'});
    const targetKey=stableStringify(target);
    const checkTarget=async()=>{const current=await appScope.hostAdapter.currentRef();checkOpen();if(stableStringify(current)!==targetKey)throw Object.assign(new Error('读取期间聊天已切换'),{code:'CHAT_CHANGED'});};
    await checkTarget();
    await stopListeners(); checkOpen(); await clearPrompt(); checkOpen();
    appScope.hostAdapter ??= new HostAdapter(appScope.host);
    appScope.workspace=null;appScope.boundScope=null;appScope.boundRefKey=null;appScope.state.cards=[];appScope.state.records={};appScope.state.batches=[];appScope.state.deletedRecords=[];appScope.state.progress='';appScope.modules.clear();appScope.state.status='loading';appScope.notify();
    const result = await appScope.core.bindCurrentChat({rebind,externalSourceWatcher:true,expectedRef:target,signal:opener.signal,check:checkOpen});
    await checkTarget();
    if (result.status !== 'ready' || result.persistence !== 'available') throw Object.assign(new Error((appScope.core.readViewState?.()??appScope.core.state).errorMessage ?? '当前聊天尚未保存或宿主存储不可用'),{code:result.errorCode??'PERSISTENCE_UNAVAILABLE'});
    checkOpen();
    appScope.epoch++; appScope.knowledgeCache = []; appScope.recallChanged({ clear: true });
    appScope.workspace = createWorkspace(appScope.core.workspace());
    {const current=appScope.workspace;appScope.injectionLog=createInjectionLog({workspace:current,onChange:()=>{if(appScope.workspace===current)appScope.notify();}});await appScope.injectionLog.load();checkOpen();}
    await appScope.apiSettings.adoptLegacy(appScope.core.legacySettings);checkOpen();
    appScope.core.setSessionCredential(appScope.effectiveKeys().summary);
    appScope.boundScope = (appScope.core.readViewState?.()??appScope.core.state).scope;appScope.boundRefKey=targetKey;
    const [hidden,excludedVectors,autoProgress,openingBatchRows]=await Promise.all([
      appScope.workspace.read('hidden',[]),
      appScope.workspace.read('vector-excluded',[]),
      appScope.workspace.read('auto-progress',{startFloor:1}),
      appScope.workspace.read('summary-batches',[]),
    ]);
    checkOpen();appScope.vectorExcluded=Array.isArray(excludedVectors)?excludedVectors.filter(id=>typeof id==='string'):[];
    checkOpen();appScope.assertCurrent();Object.assign(appScope.state,{savedThrough:-1,hidden,preview:null,actual:null,stale:false});
    appScope.state.autoStartFloor=Number.isSafeInteger(autoProgress.startFloor)&&autoProgress.startFloor>=0?autoProgress.startFloor:1;appScope.state.autoOriginFloor=Number.isSafeInteger(autoProgress.originFloor)&&autoProgress.originFloor>=0?autoProgress.originFloor:undefined;appScope.state.autoLastIndex=null;
    await appScope.migrateWorkspace();checkOpen();
    const normalizedBatchRows=await appScope.normalizeBatchRanges(openingBatchRows);
    checkOpen();
    if (!appScope.tracking) watch(appScope.bindings);
    appScope.state.status = 'ready';
    const [memoryResult,personaResult]=await Promise.allSettled([
      appScope.refresh({boundOnly:true,savedOnly:true,openingBatchRows:normalizedBatchRows}),
      appScope.dynamicPersona.load({savedOnly:true}),
    ]);
    checkOpen();
    if(memoryResult.status==='rejected')throw memoryResult.reason;
    if(personaResult.status==='rejected'){
      void appScope.reportError(personaResult.reason,{task:'persona',stage:'prepare'});
      appScope.state.dynamicPersona={...appScope.dynamicPersona.state,message:appScope.dynamicPersona.state.message||failureText(personaResult.reason)};
    }
    const savedEnds=appScope.state.batches.filter(batch=>batch.status==='saved').map(batch=>batch.endIndex).filter(Number.isSafeInteger);
    if(savedEnds.length)appScope.state.savedThrough=Math.max(...savedEnds);
    else if(!appScope.state.summaryHold){
      const legacyUi=await appScope.workspace.read('ui',{savedThrough:-1});checkOpen();
      appScope.state.savedThrough=legacyUi.savedThrough??-1;
    }
    try{await appScope.syncAutoStartFloor();}catch(error){void appScope.reportError(error,{task:'summary',stage:'auto_start_floor'});}checkOpen();
    let last=appScope.state.autoLastIndex;
    if(!skipHistoryTail && !appScope.foregroundBusy() && !Number.isSafeInteger(last) && appScope.moduleSourceBaseline && appScope.moduleSourceChatId){
      try{last=await appScope.core.historyTail();}catch{last=null;}
      checkOpen();
      if(Number.isSafeInteger(last))appScope.state.autoLastIndex=last;
    }
    appScope.sourceContextComplete=Number.isSafeInteger(last)&&appScope.moduleSourceChatId!==null&&appScope.moduleSourceBaseline?.length===last+1;
    appScope.sourcePrefixVerified=appScope.sourceContextComplete&&sourcePrefixIntact(appScope);
    await appScope.loadKnowledge(); await checkTarget(); appScope.enabled = enable;if(enable)appScope.automaticPaused=false;
    try {
      // Generation end must stay subscribed while chat listeners are rebound.
      // Otherwise a reply finishing during open() leaves foreground latched forever.
      const cardPromptManager=await personaPromptManager();checkOpen();
      if(cardPromptManager)appScope.bindings.push(appScope.personaWorldbook.attachPromptManager(cardPromptManager));
      try{appScope.bindings.push(appScope.hostAdapter.subscribe('WORLDINFO_ENTRIES_LOADED',async payload=>{if(!appScope.enabled)return;try{const enabled=appScope.core.settings.dynamicPersonaEnabled;if(enabled)await appScope.dynamicPersona.ensureSources();await appScope.personaWorldbook.applyLoaded(payload,enabled&&appScope.core.settings.dynamicPersonaEnabled?appScope.dynamicPersona.profiles():[],{shieldEnabled:appScope.core.settings.dynamicPersonaShieldStatic!==false,unshieldedAddrs:new Set(appScope.state.dynamicPersona?.unshieldedAddrs??[])});}catch(error){void appScope.reportError(error,{task:'persona',stage:'prepare'});}}));}catch{/* Optional capability must not disable automatic summary. */}
      const events=appScope.host.Mvu?.events;
      for(const name of [events?.VARIABLE_INITIALIZED??'mag_variable_initiailized',events?.VARIABLE_UPDATE_ENDED??'mag_variable_update_ended']){
        const eventOn=appScope.host.eventOn??appScope.host.TavernHelper?.eventOn,eventRemove=appScope.host.eventRemoveListener??appScope.host.TavernHelper?.eventRemoveListener;
        const callback=()=>{Promise.resolve().then(appScope.syncModulesQuietly);appScope.dynamicPersona.wake();};
        if(typeof eventOn==='function'){const listener=eventOn(name,callback);appScope.bindings.push(()=>{if(typeof listener?.stop==='function')listener.stop();else eventRemove?.(name,callback);});}
        else {try{appScope.bindings.push(appScope.hostAdapter.subscribe(name,callback));}catch{ /* explicit refresh still available */ }}
      }
    } catch { appScope.setMessage('已打开；宿主不支持自动任务，可手动整理和预览'); }
    appScope.setMessage(`已加载当前聊天：${appScope.state.cards.length} 条记忆、${appScope.state.batches.filter(b=>b.status!=='deleted').length} 个总结批次`);
    if(passive){appScope.state.feedback={id:++appScope.feedbackSequence,kind:'chat',level:'info',text:appScope.state.message};appScope.notify();}
    return passive?undefined:appScope.publicState();
    } catch(error){checkOpen();appScope.workspace=null;appScope.boundScope=null;appScope.boundRefKey=null;appScope.state.cards=[];appScope.state.records={};appScope.state.batches=[];appScope.state.deletedRecords=[];appScope.state.progress='';appScope.modules.clear();appScope.state.status='unavailable';appScope.recallChanged({clear:true});await stopListeners();checkOpen();await clearPrompt();checkOpen();appScope.setMessage(`聊天读取未完成：${failureText(error)}`);throw error;
    } finally { finishRecallOpen();appScope.operations.delete(opener);if(appScope.active===opener){appScope.active=null;appScope.opening=false;}appScope.notify();wakeChatFollower();appScope.queueAutomaticSummary();appScope.dynamicPersona.wake(); }
  }

async function stop(){
    appScope.personaCommandVersion++;
    appScope.automaticPaused=true;
    appScope.vectorStopped=true;
    clearTimeout(appScope.vectorTimer);
    appScope.vectorTimer=null;
    const jobs=[];
    const launch=(task,fn)=>{
      const failed=error=>{if(error?.code!=='CANCELED')void appScope.reportError(error,{task,stage:'ui'});};
      try{jobs.push(Promise.resolve(fn()).catch(failed));}catch(error){failed(error);}
    };
    launch('operation',()=>appScope.providerScheduler.cancelAll?.());
    appScope.queuedRequests.clear();
    appScope.state.requestQueueNotice='';
    launch('summary',()=>appScope.interruptSummaryQueue());
    appScope.abortAll();
    const version=appScope.cancelVersion;
    for(const op of appScope.apiOperations)op.abort();
    appScope.apiOperations.clear();
    appScope.operations.clear();
    appScope.active=null;
    appScope.opening=false;
    appScope.activeSummaryOperation=null;
    appScope.activeSummaryBatchId=null;
    appScope.state.batches=appScope.state.batches.map(row=>row.status==='running'?{...row,status:'interrupted'}:row);
    appScope.state.progress='';
    appScope.personaLaunch=null;
    appScope.followVersion++;
    appScope.following=null;
    appScope.followPending=false;
    clearTimeout(appScope.followTimer);
    appScope.followTimer=null;
    for(const resolve of appScope.followWaiters.splice(0))resolve();
    launch('vectors',()=>appScope.vectorJob?.cancel());
    appScope.vectorJob=null;
    if(appScope.automaticQualityQueue)appScope.automaticQualityQueue.length=0;
    appScope.qualityJob=null;
    appScope.qualityOperation?.abort();
    appScope.qualityOperation=null;
    appScope.retrospectiveOperation?.abort();
    appScope.retrospectiveOperation=null;
    launch('summary',()=>appScope.core.cancelSummary());
    launch('persona',()=>appScope.dynamicPersona.pause());
    if(appScope.state.dynamicPersona?.busy)appScope.state.dynamicPersona={...appScope.state.dynamicPersona,busy:false,status:'paused'};
    if(appScope.state.status==='loading'&&!appScope.workspace)appScope.state.status='unavailable';
    if(appScope.boundScope)launch('storage',()=>{
      const core=appScope.core.readViewState?.()??appScope.core.state;
      if(core?.status!=='invalidated'&&core?.scope&&stableStringify(core.scope)===stableStringify(appScope.boundScope))
        appScope.workspace=createWorkspace(appScope.core.workspace());
    });
    appScope.notify();
    launch('settings',()=>appScope.saveSettings({autoSummaryEnabled:false}));
    let timer;
    const timedOut=await Promise.race([
      Promise.allSettled(jobs).then(()=>false),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(true),500);})
    ]);
    clearTimeout(timer);
    if(!appScope.disposed&&version===appScope.cancelVersion&&!appScope.active&&!appScope.personaLaunch){
      appScope.setMessage(timedOut?'已停止等待，已保存的结果会保留。':'任务已停止，已保存的结果会保留。');
    }
    return {status:'stopped',timedOut};
  }

async function disable(){appScope.enabled=false;appScope.automaticPaused=true;appScope.recallChanged({clear:true});await stop();await stopListeners();await clearPrompt();appScope.setMessage('已暂停插件任务和记忆注入，仍会跟随聊天加载记忆');}
  return Object.freeze({ clearPrompt, wakeChatFollower, startChatTracking, followCurrentChat, rememberModuleSources, sourceEventRelevant, settledHistoryTail, localPersonaHistoryState, open, stop, disable });
}
