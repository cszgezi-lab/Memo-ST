import { buildDictionary } from '../product-dictionary.js';
import { autoSummaryPlan, hasNewerSavedCoverage } from '../product-auto-summary.js';
import { clone } from '../utils.js';
import { lazyViewState } from '../product-view-scheduling.js';
import { MEMORY_CATEGORIES } from '../product-batches.js';
import { mvuContext } from '../product-custom-modules.js';

/** view orchestration. Dependencies are limited by service-contracts.js. */
export function createViewService(appScope) {
function hostPlayerName(){
    try{
      const name=mvuContext(appScope.host)?.name1;
      return typeof name==='string'&&name.length<=160?name.trim():'';
    }catch{return '';}
  }
function activeDictionary(){
    const profiles=appScope.state.dynamicPersona?.profiles??[],identityKey=JSON.stringify(profiles.map(p=>[p.name,p.aliases,p.deleted]));
    if(appScope.dictionaryRevision!==appScope.recallRevision||appScope.dictionaryProfiles!==identityKey||!appScope.dictionaryCache){appScope.dictionaryCache=buildDictionary([...(appScope.state.stale?[]:appScope.state.cards.filter(c=>c.category!=='conflicts')),...(appScope.core.settings.knowledgeEnabled?appScope.knowledgeCache.filter(c=>!appScope.state.hidden.includes(c.id)):[])],{aliases:appScope.core.settings.aliases,automatic:appScope.core.settings.dictionaryEnabled,profiles:appScope.state.stale?[]:profiles});appScope.dictionaryRevision=appScope.recallRevision;appScope.dictionaryProfiles=identityKey;}
    return appScope.dictionaryCache;
  }

function taskMonitor(plan=appScope.automaticPlan()){
    const manualPending=appScope.state.batches.filter(batch=>['queued','running','failed','interrupted'].includes(batch.status)&&batch.trigger!=='auto'&&!hasNewerSavedCoverage(batch,appScope.state.batches)).length;
    const automatic={status:'waiting',reason:'pending',retryAt:appScope.autoRetryAt||null,manualPending,nextStart:plan.nextStart,nextEnd:plan.nextEnd,ready:plan.ready};
    const waiting=(status,reason)=>Object.assign(automatic,{status,reason});
    if(!appScope.enabled||appScope.automaticPaused||appScope.disposed)waiting('paused','plugin_paused');
    else if(!appScope.core.settings.autoSummaryEnabled)waiting('disabled','disabled');
    else if(appScope.state.summaryHold)waiting('paused','summary_hold');
    else if(manualPending)waiting('blocked','manual_plan');
    else if(appScope.opening||appScope.followPending||appScope.following||appScope.state.stale)waiting('waiting','chat_loading');
    else if(!appScope.workspace?.isCurrent())waiting('blocked','no_chat');
    else if(appScope.autoRunning||appScope.autoTaskOwner)waiting('running','running');
    else if(appScope.active||appScope.currentMemoryMutation())waiting('waiting','task_busy');
    else if(appScope.host.document?.visibilityState==='hidden')waiting('waiting','hidden');
    else if(!appScope.apiConnectionReady('summary'))waiting('blocked','api_unconfigured');
    else if(appScope.autoHistoryAttempts>3&&!appScope.autoPending)waiting('blocked','history_unavailable');
    else if(appScope.autoFailureCount>3)waiting('blocked','retry_exhausted');
    else if(appScope.autoPending&&appScope.autoRetryAt>Date.now())waiting('waiting','retry_wait');
    else if(plan.ready&&appScope.core.settings.focusMode==='ask_every')waiting('blocked','focus_required');
    else if(plan.lastIndex===null)waiting('waiting','progress_unknown');
    else if(!plan.ready)waiting('waiting','not_enough_floors');
    else if(appScope.autoPending)waiting('ready','ready');
    const batch=appScope.activeSummaryBatchId?appScope.state.batches.find(row=>row.id===appScope.activeSummaryBatchId):null;
    let current=null;
    if(appScope.activeSummaryOperation){const monitor=appScope.activeSummaryOperation.monitor??{};current={kind:'summary',trigger:monitor.trigger??batch?.trigger??'manual',phase:monitor.phase??(batch?'running':'preparing'),...(batch?{batchId:batch.id,startIndex:batch.startIndex,endIndex:batch.endIndex}:Object.fromEntries(['startIndex','endIndex'].filter(k=>Number.isSafeInteger(monitor[k])).map(k=>[k,monitor[k]]))),...Object.fromEntries(['completedBatches','totalBatches','requestNumber'].filter(k=>Number.isSafeInteger(monitor[k])&&monitor[k]>=0).map(k=>[k,monitor[k]]))};}
    else if(appScope.state.summaryResuming)current={kind:'summary',trigger:'manual',phase:'preparing'};
    else if(appScope.autoRunOwner||appScope.autoTaskOwner)current={kind:'summary',trigger:'auto',phase:'preparing',startIndex:plan.nextStart,endIndex:plan.nextEnd};
    else if(appScope.opening)current={kind:'chat',trigger:null,phase:'preparing'};
    else if(appScope.active)current={kind:'operation',trigger:null,phase:'running'};
    else if(appScope.personaLaunch||appScope.state.dynamicPersona?.busy)current={kind:'persona',trigger:null,phase:appScope.state.dynamicPersona?.busy?'running':'preparing'};
    else if(appScope.vectorJob)current={kind:'vectors',trigger:null,phase:'running'};
    else if(appScope.qualityOperation)current={kind:'quality',trigger:'auto',phase:'running'};
    else if(appScope.apiOperations.size)current={kind:'api',trigger:null,phase:'running'};
    const providerRequests=[...appScope.queuedRequests.entries()].map(([requestId,details])=>({requestId,...Object.fromEntries(['modelRole','purpose','reason','queuePosition','queueWaitMs','retryDelayMs'].filter(key=>details[key]!==undefined).map(key=>[key,details[key]]))}));
    const owner=appScope.activeSummaryOperation??appScope.autoRunOwner??appScope.autoTaskOwner??appScope.active??appScope.personaLaunch??appScope.vectorJob??appScope.qualityOperation??appScope.apiOperations.values().next().value;
    const runId=owner?appScope.viewIdentity(owner):providerRequests[0]?.requestId;
    return {current,providerRequests,automatic,...(runId!=null?{runId}:{})};
  }

function summaryMonitor(op,patch){
    if(appScope.activeSummaryOperation!==op)return;
    const next={...op.monitor};
    if(['preparing','queued','waiting','composing','validating','saving','running'].includes(patch.phase))next.phase=patch.phase;
    for(const key of ['completedBatches','totalBatches','requestNumber'])if(Number.isSafeInteger(patch[key])&&patch[key]>=0)next[key]=patch[key];
    if(Object.keys(next).every(key=>next[key]===op.monitor?.[key]))return;
    op.monitor=next;appScope.notify();
  }

function publicState() { const automatic=appScope.automaticPlan();return { ...clone(appScope.state),playerName:hostPlayerName(),automatic,autoRunning: appScope.autoRunning,taskMonitor:taskMonitor(automatic), merges:appScope.workspace?.isCurrent()&&!appScope.state.stale?clone(appScope.state.merges??[]):[], injectionLog:appScope.workspace?.isCurrent()?appScope.injectionLog?.state:null, dictionary:clone(activeDictionary()), runtimeLog:appScope.runtimeLog.state, enabled: appScope.enabled, chatReady:Boolean(appScope.workspace?.isCurrent())&&!appScope.state.stale, settings: appScope.core.settings, core: appScope.core.state, busy: Boolean(appScope.active)||appScope.apiOperations.size>0, credentialDirty:Object.fromEntries(Object.keys(appScope.keys).map(kind=>[kind,appScope.keyEdited.has(kind)&&Boolean(appScope.keys[kind])])), credentialPresent: Object.fromEntries(Object.entries(appScope.effectiveKeys()).map(([kind,value])=>[kind,Boolean(value)])) }; }

function viewAutomaticPlan(){
    const settings=appScope.core.settings,options={advanceFromLatest:true,startFloor:appScope.state.autoStartFloor??1,originFloor:appScope.state.autoOriginFloor,batchSize:settings.autoSummaryEvery,keepRecent:settings.autoKeepRecent,lastIndex:appScope.state.autoLastIndex??null};
    const key=[appScope.state.batches,appScope.autoInvalidSources,...Object.values(options)];
    if(!appScope.viewPlanCache||key.some((value,index)=>value!==appScope.viewPlanCache.key[index]))appScope.viewPlanCache={key,plan:autoSummaryPlan(appScope.validAutomaticBatches(),options)};
    return appScope.viewPlanCache.plan;
  }

// Large read-only state collections shared by UI painters without blocking
// clicks with multi-megabyte synchronous deep clones (2,593+ cards / 735+ dict).
const SHARED_READONLY_VIEW_KEYS = new Set([
  'cards', 'batches', 'records', 'rawRecords', 'deletedRecords', 'focusArchives',
  'starredFloors', 'directoryOverrides',
  'documents', 'history', 'moduleSnapshots', 'merges', 'preview', 'actual',
  // Already a fresh published copy from the persona controller (profiles cloned once per change).
  'dynamicPersona',
]);

function readViewState(){
    const readers=Object.fromEntries(Object.entries(appScope.state).map(([key,value])=>[
      key,
      SHARED_READONLY_VIEW_KEYS.has(key) ? () => value : () => clone(value),
    ]));
    const cardRevision=appScope.viewIdentity(appScope.state.cards);
    const batchRevision=appScope.viewIdentity(appScope.state.batches);
    const focusRevision=appScope.viewIdentity(appScope.state.focusArchives);
    const starRevision=appScope.viewIdentity(appScope.state.starredFloors);
    const directoryRevision=appScope.viewIdentity(appScope.state.directoryOverrides);
    return lazyViewState({...readers,
      cardRevision:()=>cardRevision,
      batchRevision:()=>batchRevision,
      focusRevision:()=>focusRevision,
      starRevision:()=>starRevision,
      directoryRevision:()=>directoryRevision,
      dictRevision:()=>appScope.dictionaryRevision,
      automatic:()=>viewAutomaticPlan(),
      autoRunning:()=>appScope.autoRunning,
      taskMonitor:()=>taskMonitor(viewAutomaticPlan()),
      playerName:()=>hostPlayerName(),
      // Compare source identities before the people view consumes/clones large fields.
      // Only the inputs the people view actually reads; per-turn persona status/injection
      // updates must not rebuild the whole directory.
      peopleRevision:()=>{const settings=appScope.core.settings,dp=appScope.state.dynamicPersona;return JSON.stringify([cardRevision,appScope.viewIdentity(dp?.profiles),appScope.viewIdentity(dp?.castingOverrides),appScope.viewIdentity(dp?.autoCastings),appScope.viewIdentity(dp?.directiveOverrides),appScope.viewIdentity(activeDictionary()),settings.aliases,settings.dynamicPersonaMvuMode,hostPlayerName()]);},
      merges:()=>appScope.workspace?.isCurrent()&&!appScope.state.stale?(appScope.state.merges??[]):[],
      injectionLog:()=>appScope.workspace?.isCurrent()?appScope.injectionLog?.state:null,
      dictionary:()=>activeDictionary(),
      runtimeLog:()=>appScope.runtimeLog.state,
      enabled:()=>appScope.enabled,
      chatReady:()=>Boolean(appScope.workspace?.isCurrent())&&!appScope.state.stale,
      settings:()=>appScope.core.settings,
      core:()=>appScope.core.readViewState?.()??appScope.core.state,
      busy:()=>Boolean(appScope.active)||appScope.apiOperations.size>0,
      summaryBatches:()=>appScope.state.batches.map(({records,replacement,...batch})=>({...batch,...(replacement?{replacement:{...replacement,affected:(replacement.affected??[]).map(({id,startIndex,endIndex})=>({id,startIndex,endIndex}))}}:{})})),
      cardCounts:()=>Object.fromEntries(MEMORY_CATEGORIES.map(category=>[category,appScope.state.cards.filter(c=>!c.customModuleId&&c.category===category).length])),
      personCount:()=>new Set(appScope.state.cards.filter(c=>!c.customModuleId&&c.category==='entityFactChanges').map(c=>c.entity??c.entityId).filter(Boolean)).size,
      credentialDirty:()=>Object.fromEntries(Object.keys(appScope.keys).map(kind=>[kind,appScope.keyEdited.has(kind)&&Boolean(appScope.keys[kind])])),
      credentialPresent:()=>Object.fromEntries(Object.entries(appScope.effectiveKeys()).map(([kind,value])=>[kind,Boolean(value)]))});
  }

function setMessage(message) { appScope.state.message = message; appScope.notify(); }

function summaryFeedback(level,text,trigger) { appScope.state.feedback={id:++appScope.feedbackSequence,kind:'summary',level,text,trigger};setMessage(text); }
  return Object.freeze({ activeDictionary, summaryMonitor, publicState, readViewState, setMessage, summaryFeedback });
}
