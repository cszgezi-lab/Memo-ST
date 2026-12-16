import { HostAdapter } from '../host-adapter.js';
import { sha256, makeId, stableStringify } from '../utils.js';
import { pendingSummaryRows, numberedSummaryBatches, planSummaryRanges, batchRecords, MEMORY_CATEGORIES, batchOperationIds, sameBatchRange, savedBatchOperation, summaryOverwritePlan, batchErrorKind, retrySequentialRequest } from '../product-batches.js';
import { failureText } from '../product-feedback.js';
import { createWorkspace } from '../product-workspace.js';
import { summaryCoverage, missingSummaryRanges, retireIncompleteSyncTails } from '../product-auto-summary.js';
import { errorDiagnostics } from '../diagnostics.js';
import { qualityTargets } from '../product-quality-plan.js';
import { runStorageOperation } from '../reliable-storage.js';
import { buildFocusSummaryRequest, parseFocusSummaryResponse } from '../product-focus-archive.js';
import { sourceFloors, narrativeText, recordTitle } from '../product-narrative.js';
import { resolveStarredFloors } from '../product-starred-floors.js';
import { extractCleanNarrativeText, buildExistingEventIndex } from '../memo2-summary.js';
import { renderSummaryStateSnapshot } from '../memo2-yaml.js';
import { applySummaryArmor, bufferMemo2Response } from '../summary-armor.js';
import { mvuContext } from '../product-custom-modules.js';

const QUIET_SUMMARY_PHASES = new Set(['preparation', 'plan', 'range', 'response_saved', 'floors', 'commit']);
export function shouldRecordSummaryDiagnostic(event) {
  if (!event) return false;
  if (event.level === 'error' || event.level === 'warning') return true;
  if (QUIET_SUMMARY_PHASES.has(event.phase)) return false;
  if (event.phase === 'reading') return Boolean(event.details?.readingFallbacks);
  if (event.phase === 'normalize') return false;
  if (event.phase === 'character_details') return Boolean(event.details?.rejectedDialogues);
  if (event.phase === 'validate') return Boolean(event.details?.sourceTimeCorrections);
  if (event.phase === 'wait_complete') return (event.details?.timerLagMs ?? 0) >= 5000;
  return true;
}

/** summary orchestration. Dependencies are limited by service-contracts.js. */
export function createSummaryService(appScope) {
let manualPreview=null;
let pausedAt = null;
let releasePause = null;
let queueGeneration = 0;
let selectedQueue = false;
let savingControl = false;

function discardWaiting() {
  savingControl = true;
  try { for (const entry of [...batchActions]) entry.op.abort(); }
  finally { savingControl = false; }
}

function releaseQueue() {
  pausedAt = null;
  releasePause?.();
  releasePause = null;
  appScope.state.summaryQueuePaused = false;
}
function checkpointInterrupted(){
  const id=appScope.activeSummaryBatchId;
  if(!id||!appScope.workspace?.isCurrent())return;
  const generation=queueGeneration,active=appScope.activeSummaryOperation;
  const mark=row=>row.id===id&&row.status==='running'?{...row,status:'interrupted'}:row;
  appScope.state.batches=appScope.state.batches.map(mark);
  return appScope.workspace.update('summary-batches',rows=>
    generation!==queueGeneration||(active!==appScope.activeSummaryOperation&&appScope.activeSummaryBatchId===id)?rows:rows.map(mark),[]);
}

function interruptSummaryQueue(){
  queueGeneration++;
  discardWaiting();
  releaseQueue();
  selectedQueue=false;
  drainingBatchActions=false;
  appScope.state.summaryResuming=false;
  manualPreview=null;
  return checkpointInterrupted();
}
async function batchBoundary(check, generation, signal) {
  check();
  if (pausedAt && pausedAt.epoch !== appScope.epoch) releaseQueue();
  if (pausedAt) {
    const abort = () => releaseQueue();
    signal?.addEventListener('abort', abort, {once:true});
    try { await pausedAt.promise; }
    finally { signal?.removeEventListener('abort', abort); }
  }
  check();
  if (generation !== queueGeneration) throw Object.assign(new Error('CANCELED'), {code:'CANCELED'});
}
async function queueControl(action) {
  if (action === 'pause') {
    if (!pausedAt) pausedAt = { epoch: appScope.epoch, promise: new Promise(resolve => { releasePause = resolve; }) };
    appScope.state.summaryQueuePaused = true;
  } else {
    savingControl = true;
    try {
      if (action === 'cancel') {
        queueGeneration++;
        selectedQueue=false;
        drainingBatchActions=false;
        appScope.state.summaryResuming=false;
        for (const entry of [...batchActions]) entry.op.abort();
        const active = appScope.activeSummaryOperation;
        if (active) {
          active.abort();
          const checkpoint=checkpointInterrupted();
          appScope.activeSummaryOperation=null;
          appScope.activeSummaryBatchId=null;
          active.finish();
          const cancellation=Promise.allSettled([checkpoint,appScope.core.cancelSummary?.()]);
          let timer;
          try{await Promise.race([cancellation,new Promise(resolve=>{timer=setTimeout(resolve,500);})]);}
          finally{clearTimeout(timer);}
        }
      }
    } finally {
      releaseQueue();
      savingControl = false;
      wakeBatchActions();
    }
  }
  appScope.notify();
  return { status: action === 'pause' ? 'paused' : action === 'resume' ? 'running' : 'canceled' };
}
const batchActions=[];
let drainingBatchActions=false;
async function prepareSummaryChat({preview=false}={}){
    if(appScope.following&&!appScope.active)await appScope.following;
    if(appScope.opening||appScope.active&&!preview)throw new Error('已有任务正在运行，请等待完成或停止');
    const version=appScope.cancelVersion;appScope.hostAdapter??=new HostAdapter(appScope.host);
    let target;try{target=await appScope.hostAdapter.currentRef();}catch{throw Object.assign(new Error('无法读取 TT 当前聊天'),{code:'CHAT_REF_UNAVAILABLE'});}
    if(version!==appScope.cancelVersion)throw Object.assign(new Error('任务已停止'),{code:'CANCELED'});
    if(!target)throw Object.assign(new Error('TT 当前没有打开聊天'),{code:'CHAT_REF_UNAVAILABLE'});
    if(appScope.workspace?.isCurrent()&&!appScope.state.stale&&appScope.boundRefKey===stableStringify(target)){if(appScope.state.sourceStatus?.pending&&!appScope.active)await appScope.refresh({boundOnly:true});return;}
    if(appScope.active)throw Object.assign(new Error('当前聊天已变化，请重新打开后预览'),{code:'CHAT_CHANGED'});
    appScope.summaryFeedback('running','正在读取 TT 当前聊天…','manual');
    await appScope.open({enable:appScope.enabled,expectedRef:target});
    if(appScope.state.sourceStatus?.pending)await appScope.refresh({boundOnly:true});
  }

async function previewSummary(options={}){
    await prepareSummaryChat({preview:true});
    const check=appScope.continuationCheck(),lastIndex=await appScope.core.historyTail();check();
    const list=await appScope.workspace.read('summary-batches',[],{check});check();
    const size=options.batchSize??appScope.core.settings.summaryBatchSize;
    if(options.startIndex!=null&&options.endIndex==null)options={...options,endIndex:lastIndex};
    const ranges=planSummaryRanges({...options,count:options.count??appScope.core.settings.messageCount,lastIndex,batchSize:size});
    const plan=summaryOverwritePlan(ranges,list,size,lastIndex);
    const previewHash=appScope.overwriteHash(plan);
    manualPreview={previewHash,requested:plan.requested,plannedBatches:plan.plannedBatches,selection:summarySelection(options),settings:batchActionSettings(),check};
    return {...plan,previewHash,waiting:Boolean(appScope.active||batchActions.length)};
  }

const summarySelection=options=>[options.count,options.startIndex,options.endIndex,options.batchSize,options.focus??''];
const batchFingerprint=rows=>rows.map(b=>[b.id,b.startIndex,b.endIndex,b.status,b.operationId,b.savedOperationId,b.partialSummary?.savedFloors,b.focus,b.replacement?.id]);

function batchActionSettings(){
    const settings=appScope.core.settings;
    return sha256([appScope.summaryRecipeHash(),...['providerEndpoint','providerEndpointMode','providerModel','providerAuthMode',
      'summaryRequestMode','summaryStreaming','summaryStaged','summaryReviewEnabled','inputBudgetUnits','outputBudgetUnits'].map(key=>settings[key])]);
  }

function showBatchQueue(){
    appScope.state.queuedBatchActions=batchActions.flatMap(item=>(item.ids??[]).map(id=>({id,action:item.batchAction??item.action})));
    appScope.state.queuedSummaryPlans=batchActions.filter(item=>item.action==='summary').map(({requested,plannedBatches})=>({requested,plannedBatches}));
  }

function finishBatchAction(entry){
    const index=batchActions.indexOf(entry);
    if(index<0)return;
    batchActions.splice(index,1);
    entry.op.signal.removeEventListener('abort',entry.cancel);
    showBatchQueue();
    entry.op.finish();
  }

function addBatchAction(details,message){
    const op=appScope.begin(false),entry={...details,settings:batchActionSettings(),op};
    entry.cancel=()=>finishBatchAction(entry);
    batchActions.push(entry);
    op.signal.addEventListener('abort',entry.cancel,{once:true});
    showBatchQueue();
    appScope.summaryFeedback('info',message,'manual');
    wakeBatchActions();
    return {status:'queued',requests:0,level:'info'};
  }

function queueBatchAction(ids,action,options={}){
    appScope.assertCurrent();
    const rows=[...new Set(ids)].map(id=>appScope.state.batches.find(b=>b.id===id));
    if(!rows.length||rows.some(b=>!b||b.status==='deleted'||b.replacedBy||!Number.isInteger(b.startIndex)||!Number.isInteger(b.endIndex)))
      throw new Error('请选择可处理的批次');
    if(rows.some(b=>b.status==='running'||b.id===appScope.activeSummaryBatchId))
      return {status:'running',requests:0,level:'info'};
    if(rows.some(b=>batchActions.some(entry=>entry.ids?.includes(b.id))))return {status:'queued',requests:0,level:'info'};
    return addBatchAction({ids:rows.map(b=>b.id),action,options:{...options},fingerprint:stableStringify(batchFingerprint(rows))},
      `${action==='regenerate'?'重新生成':'重试'} ${rows.length} 批已排队，当前任务结束后处理。`);
  }

function queueManualSummary(options){
    const preview=manualPreview;
    if(!preview||!options.previewHash||options.previewHash!==preview.previewHash||
      stableStringify(preview.selection)!==stableStringify(summarySelection(options))||preview.settings!==batchActionSettings())
      throw new Error('请重新预览待排队的总结范围');
    preview.check();
    const {requested,plannedBatches}=preview;
    if(!plannedBatches)return {status:'complete',batches:0,requests:0};
    const submission=sha256([requested,options.focus??'',options.batchSize]);
    if(appScope.activeSummaryOperation?.submission===submission||batchActions.some(entry=>entry.submission===submission)){
      appScope.summaryFeedback('info','相同范围的总结已在处理队列中。','manual');
      return {status:'queued',requests:0,level:'info'};
    }
    manualPreview=null;
    return addBatchAction({action:'summary',options:{...options,...requested},requested,plannedBatches,submission},
      `已排队 ${requested.startIndex}–${requested.endIndex} 楼，共 ${plannedBatches} 批。当前任务结束后处理。`);
  }

function wakeBatchActions(){
    if(pausedAt&&pausedAt.epoch!==appScope.epoch)releaseQueue();
    if(savingControl||pausedAt||selectedQueue||drainingBatchActions||!batchActions.length||appScope.active||appScope.opening)return;
    const owner=drainingBatchActions={};
    void (async()=>{
      while(owner===drainingBatchActions&&!pausedAt&&batchActions.length&&!appScope.active&&!appScope.opening){
        const entry=batchActions[0];
        try{
          entry.op.check();
          if(entry.action==='summary'){
            if(batchActionSettings()!==entry.settings)throw new Error('总结设置已变化，请重新预览');
            await executeSummary(entry.options);
            finishBatchAction(entry);
            continue;
          }
          await appScope.refresh({check:entry.op.check});entry.op.check();
          if(appScope.active||appScope.opening)break;
          const rows=entry.ids.map(id=>appScope.state.batches.find(b=>b.id===id));
          if(rows.some(b=>!b)||stableStringify(batchFingerprint(rows))!==entry.fingerprint||batchActionSettings()!==entry.settings)
            throw new Error('排队批次或总结设置已变化，请重新选择');
          await manageBatchesTask(entry.ids,entry.action,{...entry.options,dispatchQueued:true},entry.op.check);
        }catch(error){
          if(owner!==drainingBatchActions)return;
          if(!entry.op.signal.aborted&&error.code!=='CHAT_CHANGED'){
            appScope.summaryFeedback('warning',`排队操作未完成：${failureText(error)}`,'manual');
          }
          if(entry.action==='summary'||batchErrorKind(error)==='stop') {
            for (const pending of [...batchActions]) finishBatchAction(pending);
            break;
          }
        }
        finishBatchAction(entry);
      }
    })().finally(()=>{if(owner===drainingBatchActions){drainingBatchActions=false;wakeBatchActions();}});
  }

async function publishSummaryReplacement(replacement,op){
    const rows=await appScope.workspace.read('summary-batches',[]);op.check();
    // Existing formal coverage is replaced atomically (U118). Individual
    // candidates can be retried, regenerated and split without publishing
    // an incomplete replacement or retiring the original tail.
    const memberIds=replacement.memberIds;
    const members=memberIds.map(id=>rows.find(b=>b.id===id));
    if(members.some(b=>!b?.replacementReady||b.status==='deleted'))return false;
    const view=await appScope.core.readMemoryView();op.check();
    if(members.some(b=>view.controls?.operations?.[b.operationId]==='deleted'))throw Object.assign(new Error('所选候选已被删除，未重新应用；可在回收站恢复仍开放的任务'),{code:'CANCELED'});
    if(replacement.editsHash&&appScope.replacementEditsHash(replacement.recordIds,view.controls)!==replacement.editsHash)throw Object.assign(new Error('覆盖期间旧记忆有新的人工修改，请撤下候选后重新预览；没有覆盖该修改'),{code:'SUMMARY_REBUILD_CONFLICT'});
    if(appScope.summaryRecipeHash()!==replacement.recipeHash)throw Object.assign(new Error('覆盖期间记录规则已变化；请撤下候选后重新覆盖，旧记忆保留'),{code:'SOURCE_INVALIDATED'});
    for(const b of members){
      const current=await appScope.core.readRange({startIndex:b.startIndex,endIndex:b.endIndex});op.check();
      if(current.status!=='ready'||current.sourceRevision!==b.sourceRevision)throw Object.assign(new Error(`覆盖候选 #${b.startIndex}–${b.endIndex} 的原文已变化；请撤下候选后重新覆盖，旧记忆保留`),{code:'SOURCE_INVALIDATED'});
    }
    // Source reads can yield to settings or manual edits. Verify the current
    // commit snapshot again, including authoritative deletion controls, before
    // activating any cached candidate.
    const currentView=await appScope.core.readMemoryView();op.check();
    if(members.some(b=>currentView.controls?.operations?.[b.operationId]==='deleted'))throw Object.assign(new Error('所选候选已被删除，没有重新应用'),{code:'CANCELED'});
    if(replacement.editsHash&&appScope.replacementEditsHash(replacement.recordIds,currentView.controls)!==replacement.editsHash)throw Object.assign(new Error('覆盖期间旧记忆有新的人工修改，没有覆盖该修改'),{code:'SUMMARY_REBUILD_CONFLICT'});
    if(appScope.summaryRecipeHash()!==replacement.recipeHash)throw Object.assign(new Error('覆盖期间记录规则已变化，旧记忆保留；请重新建立覆盖计划'),{code:'SOURCE_INVALIDATED'});
    const canceledIds=replacement.canceledIds??[];
    const retire=[...replacement.oldOperations,...members.flatMap(b=>b.attempts??[]),...rows.filter(b=>canceledIds.includes(b.id)).flatMap(batchOperationIds)];
    const oldBatchIds=replacement.oldIds;
    const hold=replacement.discardedTail||replacement.explicitCutoff?{id:replacement.id,endIndex:replacement.requested.endIndex,discardedTail:replacement.discardedTail}:null;
    await appScope.core.updateMemoryControls({operations:{...Object.fromEntries(retire.map(id=>[id,'deleted'])),...Object.fromEntries(members.map(b=>[b.operationId,'active']))},...(hold?{automation:{summaryHold:hold}}:{})},{check:op.check,signal:op.signal});op.check();
    if(hold){appScope.state.summaryHold=hold;appScope.state.savedThrough=replacement.requested.endIndex;}
    await appScope.workspace.update('summary-batches',list=>list.map(b=>memberIds.includes(b.id)?{...b,status:'saved',savedOperationId:b.operationId,error:null}:oldBatchIds.includes(b.id)||canceledIds.includes(b.id)?{...b,status:'deleted',replacedBy:replacement.id}:b),[],{check:op.check}).catch(()=>{});op.check();
    return true;
  }

function executeSummary(options){
    return appScope.logged('summary',run=>summarizeTask({...options,diagnosticRun:run}),{trigger:options.trigger??'manual'});
  }

async function summarize(options={}){
    if(options.retryBatchIds||options.regenerateBatchIds)return manageBatches(options.retryBatchIds??options.regenerateBatchIds,options.retryBatchIds?'retry':'regenerate');
    const newManual=(options.trigger??'manual')==='manual'&&!options.replaceBatchId&&!options.missingOnly&&!options.retryBatchIds;
    if(newManual&&(pausedAt||selectedQueue||appScope.active||batchActions.length))return queueManualSummary(options);
    if(newManual&&options.previewHash&&options.previewHash===manualPreview?.previewHash)manualPreview.check();
    return executeSummary(options);
  }

async function summarizeTask({count,startIndex,endIndex,batchSize,focus='',trigger='manual',replaceBatchId=null,resume=false,rebuildCandidate=false,missingOnly=false,fullBatchesOnly=false,previewHash=null,diagnosticRun}={}){
    const generation = queueGeneration;
    const taskStarted=Date.now();let firstRequestAt=null,modelMs=0,publishMs=0;
    if(trigger==='manual'&&!replaceBatchId){
      const version=appScope.cancelVersion;
      try{await prepareSummaryChat();if(version!==appScope.cancelVersion)throw Object.assign(new Error('任务已停止'),{code:'CANCELED'});}catch(error){appScope.summaryFeedback(['CANCELED','CHAT_CHANGED','SOURCE_INVALIDATED'].includes(error.code)?'info':'error',`总结未完成：${failureText(error)}`,trigger);throw error;}
    }
    if(!appScope.workspace)throw Object.assign(new Error('当前聊天尚未读取'),{code:'CHAT_REF_UNAVAILABLE'});
    batchSize??=appScope.core.settings.summaryBatchSize;
    const op=appScope.begin();op.monitor={trigger:trigger==='auto'?'auto':'manual',phase:'preparing',completedBatches:0,totalBatches:0,requestNumber:0,...(Number.isSafeInteger(startIndex)?{startIndex}:{}),...(Number.isSafeInteger(endIndex)?{endIndex}:{})};appScope.activeSummaryOperation=op;
    if(trigger==='auto'&&appScope.autoRunOwner)appScope.autoRunOwner.controller=appScope.active;
    let saved=0,currentBatch=null,remainingPlanned=0,bookkeepingWarning=false,deferredRecords=0,skippedRecords=0,skippedLinks=0,automaticQualityIds=[],usedVerification=appScope.core.settings.summaryReviewEnabled,stagedOnly=false,partialSummary=null;
    appScope.summaryFeedback('running','正在读取总结范围…',trigger);
    try{
      // Read current source again only inside the same bound chat.
      if(appScope.state.stale){const probe=await appScope.core.readRange({count:1});if(probe.status!=='ready')throw new Error('请重新打开当前聊天');appScope.workspace=createWorkspace(appScope.core.workspace());}
      op.check();const lastIndex=await appScope.core.historyTail();op.check();
      appScope.state.autoLastIndex=lastIndex;
      if(missingOnly){await appScope.syncAutoStartFloor(diagnosticRun,{check:op.check,resumeAfterDeletion:true});op.check();batchSize=appScope.core.settings.autoSummaryEvery;}
      const coverage=missingOnly?summaryCoverage(appScope.validAutomaticBatches(),{advanceFromLatest:true,startFloor:appScope.state.autoStartFloor??1,originFloor:appScope.state.autoOriginFloor,lastIndex,keepRecent:appScope.core.settings.autoKeepRecent,batchSize}):null;
      if(missingOnly&&fullBatchesOnly){
        const oldRows=await appScope.workspace.read('summary-batches',[]);op.check();
        const rows=retireIncompleteSyncTails(oldRows,coverage,batchSize);
        if(rows.some((row,i)=>row!==oldRows[i])){
          await appScope.workspace.write('summary-batches',rows);op.check();
          const byId=new Map(rows.map(row=>[row.id,row]));
          appScope.state.batches=appScope.state.batches.map(row=>byId.get(row.id)?.retiredReason==='sync_incomplete_tail'?{...row,status:'deleted',retiredReason:'sync_incomplete_tail'}:row);appScope.notify();
        }
      }
      const missing=missingOnly?missingSummaryRanges(coverage,batchSize,{fullBatchesOnly}):null;
      let ranges=missingOnly?missing.map(r=>({...r,startIndex:Math.max(r.startIndex,startIndex??r.startIndex),endIndex:Math.min(r.endIndex,endIndex??r.endIndex)})).filter(r=>r.startIndex<=r.endIndex):planSummaryRanges({count:count??appScope.core.settings.messageCount,startIndex,endIndex,lastIndex,batchSize});
      if(ranges.length)op.submission=sha256([{startIndex:ranges[0].startIndex,endIndex:ranges.at(-1).endIndex},focus,batchSize]);
      if(!ranges.length){appScope.summaryFeedback('success','当前可处理楼层没有缺口；没有调用总结模型。',trigger);return {status:'complete',batches:0};}
      let groupId=makeId('summary-group');
      const list=await appScope.workspace.read('summary-batches',[]);op.check();
      if(!replaceBatchId&&list.some(b=>b.sequential&&['failed','interrupted','queued','running'].includes(b.status)&&ranges.some(r=>b.startIndex<=r.endIndex&&b.endIndex>=r.startIndex)))
        throw new Error('这个范围还有未完成的批次，请先继续或撤下这些批次。');
      let previous=replaceBatchId?list.find(b=>b.id===replaceBatchId):null;
      if(replaceBatchId&&!previous)throw new Error('总结批次不存在');
      if(previous&&ranges.length!==1)throw new Error('重生保留原批次范围');
      if(list.some(b=>b.replacement&&b.status!=='deleted'&&b.status!=='saved'&&b.replacement.id!==previous?.replacement?.id&&ranges.some(r=>b.startIndex<=r.endIndex&&b.endIndex>=r.startIndex)))throw new Error('所选范围已有未完成覆盖候选。请展开本页“总结批次”，勾选后“重试所选”；要重建则“删除所选”候选，旧正式记忆保留。');
      let overwrite=null;
      if(!missingOnly&&!replaceBatchId){
        overwrite=summaryOverwritePlan(ranges,list,batchSize,lastIndex,{truncateTail:trigger==='manual'});
        if(previewHash&&previewHash!==appScope.overwriteHash(overwrite))throw new Error('总结覆盖范围已变化，请重新确认预览');
        if(list.some(b=>b.replacement&&b.status!=='deleted'&&b.status!=='saved'&&b.startIndex<=overwrite.endIndex&&b.endIndex>=overwrite.startIndex))throw new Error('所选范围已有未完成覆盖候选。请展开本页“总结批次”，勾选后“重试所选”；要重建则“删除所选”候选，旧正式记忆保留。');
        if(trigger==='manual'&&overwrite.affected.length)overwrite.grouped=true;
        ranges=overwrite.ranges;
      }
      if((resume||rebuildCandidate||previous?.sequential)&&previous?.groupId)groupId=previous.groupId;
      const sequential=Boolean(previous?.sequential||!previous&&trigger==='manual');
      const plan=(resume||rebuildCandidate||previous?.sequential)&&previous?.plan?previous.plan:{startIndex:ranges[0].startIndex,endIndex:ranges.at(-1).endIndex,batchSize};
      let planned=ranges.map((range,i)=>{
        const prior=previous??(overwrite?.grouped?null:list.find(b=>!b.replacement&&!b.splitInto?.length&&!b.replacedBy&&sameBatchRange(b,range)));
        return {...prior,id:prior?.id??makeId('summary-batch'),number:prior?.number??Math.max(0,...list.map(b=>b.number??0))+i+1,groupId,plan,...range,focus,trigger,sequential,status:'queued',freshStart:resume&&prior?.status!=='saved'&&prior?.status!=='deleted'?prior?.freshStart??!prior?.operationId:true,operationId:prior?.operationId??null,createdAt:prior?.createdAt??Date.now(),attempts:prior?.attempts??[]};
      });
      const replacement=((resume||rebuildCandidate)?previous?.replacement:null)??(overwrite?.grouped?{id:groupId,memberIds:planned.map(p=>p.id),oldIds:overwrite.affected.map(b=>b.id),oldOperations:[...new Set(overwrite.affected.flatMap(batchOperationIds))],affected:overwrite.affected.map(({id,startIndex,endIndex})=>({id,startIndex,endIndex})),recipeHash:appScope.summaryRecipeHash(),requested:overwrite.requested,discardedTail:overwrite.discardedTail}:null);
      if(replacement&&!resume&&!rebuildCandidate){
        const view=await appScope.core.readMemoryView();op.check();
        replacement.recordIds=[...new Set(replacement.oldOperations.flatMap(id=>Object.values(batchRecords(view.records.history,id)).flat().map(r=>r.id)))];
        replacement.editsHash=appScope.replacementEditsHash(replacement.recordIds,view.controls);
      }
      if(!resume)planned=planned.map(p=>({...p,replacement:null,replacementReady:false,replacedBy:null,splitInto:null,retiredReason:null}));
      if(replacement)planned=planned.map(p=>({...p,replacement,replacementReady:resume?Boolean(p.replacementReady):false}));
      if(overwrite)planned=planned.map(p=>({...p,excludeOperations:overwrite.excludeOperations}));
      appScope.summaryMonitor(op,{totalBatches:planned.length});
      if(!previous&&(replacement||sequential)){
        const plannedById=new Map(planned.map(row=>[row.id,row]));
        let manifest;
        await op.workspace.update('summary-batches',rows=>{
          op.check();
          const existing=new Set(rows.map(row=>row.id));
          if(rows.some(row=>plannedById.has(row.id)&&row.status==='saved'))throw new Error('总结进度已变化，请重新预览。');
          manifest=[...rows.map(row=>plannedById.get(row.id)??row),...planned.filter(row=>!existing.has(row.id))];
          return manifest;
        },[],{check:op.check});
        op.check();
        const visible=new Map(appScope.state.batches.map(b=>[b.id,b]));
        appScope.state.batches=manifest.map(row=>plannedById.has(row.id)?row:visible.get(row.id)??row);
        appScope.notify();
      }
      if(planned.length>1)appScope.runtimeLog.record({run:diagnosticRun,task:'summary',phase:'queue_plan',details:{trigger,startIndex:plan.startIndex,endIndex:plan.endIndex,batchSize:plan.batchSize,plannedBatches:planned.length}});
      for(let i=0;i<planned.length;i++){
        await batchBoundary(op.check,generation,op.signal);
        remainingPlanned=planned.length-i-1;
        op.check();const item=planned[i],continuing=resume&&!item.freshStart&&Boolean(item.operationId),operationId=continuing?item.operationId:makeId('product-summary');
        const oldOperation=item.status==='deleted'?null:savedBatchOperation(item);
        currentBatch={...item,status:'running',freshStart:!continuing,error:null,operationId,autoIndex:Boolean(appScope.core.settings.vectorEnabled),previousOperation:oldOperation??null,attempts:batchOperationIds(item).filter(id=>id!==operationId),updatedAt:Date.now()};
        appScope.activeSummaryBatchId=item.id;
        await appScope.workspace.update('summary-batches',rows=>rows.some(b=>b.id===item.id)?rows.map(b=>b.id===item.id?currentBatch:b):[...rows,currentBatch],[],{check:op.check});op.check();
        // Staged generations survive crashes but are never available for recall.
        if(!continuing)await appScope.core.updateMemoryControls({operations:{[operationId]:'pending'}},{check:op.check,signal:op.signal});op.check();
        const range=await appScope.core.readRange({startIndex:item.startIndex,endIndex:item.endIndex});
        op.check();if(range.status!=='ready')throw Object.assign(new Error((appScope.core.readViewState?.()??appScope.core.state).errorMessage??'范围读取失败'),{code:range.errorCode??'HISTORY_UNAVAILABLE',details:range.errorDetails});
        const currentView=await appScope.core.readMemoryView();op.check();
        await appScope.readBatches(currentView,{check:op.check});op.check();
        const displayNumber=numberedSummaryBatches(appScope.state.batches).find(b=>b.id===item.id)?.displayNumber??i+1;
        appScope.state.progress=`第 ${i+1}/${planned.length} 批 · 已读取 #${item.startIndex}–${item.endIndex}，共 ${range.count} 楼`;
        appScope.summaryFeedback('running',`正在总结 ${appScope.state.progress}`,trigger);
        currentBatch={...currentBatch,freshStart:false};
        await appScope.workspace.update('summary-batches',rows=>rows.map(b=>b.id===item.id?currentBatch:b),[],{check:op.check});op.check();
        let lastRequestModelMs=null;
        const result=await retrySequentialRequest(async attempt=>{
          await batchBoundary(op.check,generation,op.signal);
        const outcome=await appScope.core.startSummary({focus,confirmedFocus:true,trigger,operationId,resume:continuing||attempt>0,excludeOperations:[...currentBatch.attempts,...(currentBatch.excludeOperations??[])],requireFloorSummaries:true,onDiagnostic:event=>{
          // A settings edit during the request applies to future work. It must
          // not append another paid review/merge after a two-pass generation.
          usedVerification ||= event.details.purpose==='summary_verification';
          if(event.phase==='request'&&event.level==='info')firstRequestAt??=Date.now();
          if(event.phase==='wait_complete'){
            modelMs+=event.details.modelMs??0;
            if(Number.isSafeInteger(event.details?.modelMs))lastRequestModelMs=event.details.modelMs;
          }
          if(shouldRecordSummaryDiagnostic(event)){
            const mergedModelMs=['response','repair_response'].includes(event.phase)&&lastRequestModelMs!==null?{modelMs:lastRequestModelMs}:{};
            if(['response','repair_response'].includes(event.phase))lastRequestModelMs=null;
            appScope.runtimeLog.record({run:diagnosticRun,task:'summary',...event,details:{...mergedModelMs,...event.details,batchNumber:displayNumber}});
          }
          if(op.token!==appScope.epoch||op.signal.aborted)return;
          const phase=event.phase==='commit'?'saving':['response','normalize','character_details','floors','validate','repair_complete'].includes(event.phase)?'validating':event.phase==='retry_wait'?'waiting':event.phase==='request'&&event.level==='info'?'composing':null;
          if(phase)appScope.summaryMonitor(op,{phase,...(Number.isSafeInteger(event.details.requestNumber)?{requestNumber:event.details.requestNumber}:{})});
          if(event.phase==='plan')appScope.summaryFeedback('running',`第 ${i+1}/${planned.length} 批 · ${event.details.plannedRequests===0?'已复用完成进度，无需模型请求':event.details.plannedRequests===1?'本批一次总结请求':`本批预计 ${event.details.plannedRequests} 次请求（${appScope.core.settings.summaryReviewEnabled?'主总结＋原文复核':appScope.core.settings.summaryStaged?'已开启分工':'输入预算或续跑计划'}）`} · 后台处理，可继续聊天`,trigger);
          if(event.phase==='request'&&event.level==='info'){
            const repairing=['enum_repair','reference_repair','floor_repair','category_repair'].includes(event.details.purpose);
            const action=event.details.purpose==='summary_verification'?'正在对照原文补漏纠错':repairing?(event.details.purpose==='enum_repair'?'正在自动纠正字段':'正在补全缺失内容'):'正在总结';
            appScope.summaryFeedback('running',`${action} · 第 ${i+1}/${planned.length} 批 · #${event.details.startIndex}–${event.details.endIndex} · 本批第 ${event.details.requestNumber} 次请求${event.details.recoveryCalls?'（恢复重试）':''}${repairing?'，无需重做整批总结':''}`,trigger);
          }
          if(event.phase==='records_skipped'){skippedRecords+=event.details.skippedRecords??0;skippedLinks+=event.details.skippedLinks??0;appScope.summaryFeedback('warning',`${skippedRecords?`已跳过 ${skippedRecords} 条无效明细。`:''}${skippedLinks?`已忽略 ${skippedLinks} 处无效事件关联，正文保留。`:''}正在继续校验，尚未确认保存；详情见运行日志。`,trigger);}
          if(event.phase==='records_deferred'){deferredRecords+=event.details.deferredRecords??0;appScope.summaryFeedback('warning','个别记忆待核对，暂不注入；其余内容正常保存，稍后可在内容校对中单独处理。',trigger);}
          if(event.phase==='repair_request')appScope.summaryFeedback('running',`正在自动纠正 ${event.details.repairFields} 个字段 · #${item.startIndex}–${item.endIndex}，无需重做整批总结`,trigger);
          if(event.phase==='repair_complete')appScope.summaryFeedback('running',`字段纠错通过，正在保存 #${item.startIndex}–${item.endIndex}`,trigger);
          if(event.phase==='partial_repair')appScope.summaryFeedback(event.details.purpose==='summary_verification'?'warning':'running',event.details.purpose==='summary_verification'?`已缓存 ${event.details.accepted??0} 项复核改动，${event.details.rejected??0} 项待修复；本批尚未发布到记忆`:`正在补齐缺失内容 · #${item.startIndex}–${item.endIndex}，不重做整批总结`,trigger);
          if(event.phase==='resume_response')appScope.summaryFeedback('running',`已读取上次模型结果 · #${item.startIndex}–${item.endIndex}，继续校验和保存`,trigger);
          if(event.phase==='resume_commit')appScope.summaryFeedback('running',`已确认上次提交成功，跳过这部分模型请求`,trigger);
          if(event.phase==='recovery_compact')appScope.summaryFeedback('running',`接口响应异常，正在压缩无关历史后重试 · #${item.startIndex}–${item.endIndex}`,trigger);
          if(event.phase==='recovery_split')appScope.summaryFeedback('running',`本批输出触及上限，已拆分为 ${event.details.totalSlices??2} 段并记住断点（#${event.details.startIndex}–${event.details.endIndex}）`,trigger);
          if(event.phase==='subslice_reused')appScope.summaryFeedback('running',`复用已暂存子批 #${event.details.startIndex}–${event.details.endIndex}，跳过重复发送`,trigger);
          if(event.phase==='subslice_saved')appScope.summaryFeedback('running',`已完成并暂存子批 #${event.details.startIndex}–${event.details.endIndex}（${event.details.completedSlices}/${event.details.totalSlices}）`,trigger);
          if(event.phase==='retry_wait')appScope.summaryFeedback('running',`接口暂时异常，${Math.max(1,Math.ceil(event.details.retryDelayMs/1000))} 秒后重试当前片段；已保存内容不重做`,trigger);
        }});
          op.check();
          if(outcome.status!=='saved')throw Object.assign(new Error((appScope.core.readViewState?.()??appScope.core.state)?.errorMessage??'SUMMARY_FAILED'),{
            code:outcome.errorCode??outcome.failure?.code??'SUMMARY_RESPONSE_ERROR',details:{...outcome.failure,...outcome.errorDetails}});
          return outcome;
        },{ signal:op.signal,check:op.check,retryTruncated:!appScope.core.settings.memo2Enabled,onRetry:details=>{
          appScope.runtimeLog.record({run:diagnosticRun,task:'summary',phase:'retry_wait',level:'warning',details});
          appScope.summaryFeedback('running',`第 ${i+1} 批正在重试（${details.attempt}/2）`,trigger);
        }});
        if(result.partialSummary&&(currentBatch.replacement||oldOperation&&oldOperation!==operationId))throw Object.assign(new Error('覆盖候选只有部分有效内容，尚未替换旧正式记忆；可从失败缓存查看。'),{code:'COVERAGE_INCOMPLETE'});
        const publishingAt=Date.now();let publishedView=null;
        if(currentBatch.replacement){
          currentBatch={...currentBatch,status:'queued',replacementReady:true,sourceRevision:range.sourceRevision,requests:result.requests,updatedAt:Date.now()};
          // This checkpoint is required: no old operation is retired before
          // every replacement member has a durable, source-verified result.
          await appScope.workspace.update('summary-batches',rows=>rows.map(b=>b.id===item.id?currentBatch:b),[],{check:op.check});op.check();
          stagedOnly=!await publishSummaryReplacement(currentBatch.replacement,op);
        }else{
          const applied=await appScope.core.updateMemoryControls({operations:{...Object.fromEntries(currentBatch.attempts.map(id=>[id,'deleted'])),[operationId]:'active'}},{check:op.check,signal:op.signal,returnView:'deferred'});op.check();
          publishedView=applied?.memoryView;
          currentBatch={...currentBatch,status:'saved',savedOperationId:operationId,partialSummary:result.partialSummary??null,requests:result.requests,updatedAt:Date.now()};
          await appScope.workspace.update('summary-batches',rows=>rows.map(b=>b.id===item.id?currentBatch:b),[],{check:op.check}).catch(error=>{bookkeepingWarning=true;appScope.runtimeLog.record({run:diagnosticRun,task:'summary',phase:'checkpoint_warning',level:'warning',details:{...errorDiagnostics(error),storageArtifact:'checkpoint'}});});
        }
        op.check();saved++;appScope.summaryMonitor(op,{phase:'saving',completedBatches:saved});if(!stagedOnly)appScope.state.savedThrough=Math.max(appScope.state.savedThrough,item.endIndex);appScope.state.stale=false;
        await appScope.workspace.write('ui',{savedThrough:appScope.state.savedThrough},{check:op.check}).catch(error=>{bookkeepingWarning=true;void appScope.reportError(error,{task:'storage',stage:'storage'});});op.check();await appScope.refresh({summaryCommit:true,view:publishedView,check:op.check});op.check();currentBatch=null;
        // Use the refreshed committed batches, not the pre-request running row.
        try{await appScope.syncAutoStartFloor(diagnosticRun,{check:op.check});}catch(error){void appScope.reportError(error,{task:'summary',stage:'background'});}
        op.check();publishMs+=Date.now()-publishingAt;
        if(result.partialSummary){partialSummary=result.partialSummary;break;}
        if(!result.currentOnly&&appScope.core.settings.autoQualityEnabled&&!usedVerification&&!appScope.core.settings.summaryReviewEnabled){
          const batch=appScope.state.batches.find(b=>b.operationId===operationId),ids=MEMORY_CATEGORIES.flatMap(k=>batch?.records?.[k]??[]).map(r=>r.id);
          const risks=new Set(qualityTargets(appScope.state.rawRecords,appScope.qualitySaved).map(r=>r.id));
          automaticQualityIds.push(...ids.filter(id=>risks.has(id)));
        }
        // op.finish() wakes the bounded vector queue after releasing the
        // summary lock. The batch's durable autoIndex marker survives reloads.
      }
      if(stagedOnly){appScope.summaryFeedback('info','覆盖候选已保存，旧记忆仍在使用；请继续未完成批次，整组成功后替换。',trigger);return {status:'staged',batches:saved};}
      if(partialSummary){
        appScope.summaryFeedback('warning',`部分已保存：${partialSummary.savedFloors.length} 楼摘要及通过校验的明细已入库，${partialSummary.missingFloors.length} 楼未保存。本轮已停止；未保存楼层可在批次详情查看并用手动更新补建。`,trigger);
        return {status:'saved',batches:saved,partialSummary,level:'warning',timings:{prepareMs:(firstRequestAt??Date.now())-taskStarted,modelMs,publishMs}};
      }
      // Event decisions were finalized by the committed memory refresh.
      if(automaticQualityIds.length)appScope.queueAutomaticQuality(automaticQualityIds);
      if(op.token===appScope.epoch)appScope.summaryFeedback(bookkeepingWarning||deferredRecords||skippedRecords||skippedLinks?'warning':'success',`总结成功并已保存：#${ranges[0].startIndex}–${ranges.at(-1).endIndex}，共 ${saved} 批。${skippedRecords?`已跳过 ${skippedRecords} 条无效明细，未写入正式记忆；详情见运行日志。`:''}${skippedLinks?`已忽略 ${skippedLinks} 处无效事件关联，摘要正文已保留。`:''}${deferredRecords?`${deferredRecords} 条记忆待核对，暂不注入；可在记忆 → 内容校对中单独修正。`:''}${bookkeepingWarning?'批次进度资料待恢复，记忆正文已确认保存，无需重新生成。':''}`,trigger);
      return {status:'saved',batches:saved,level:bookkeepingWarning||deferredRecords||skippedRecords||skippedLinks?'warning':'success',timings:{prepareMs:(firstRequestAt??Date.now())-taskStarted,modelMs,publishMs}};
    }catch(error){
      if(appScope.activeSummaryOperation===op&&(trigger==='manual'||batchErrorKind(error)==='stop'))discardWaiting();
      // Report the API failure before potentially slow native bookkeeping.
      // The final log also carries the durable logical-batch count, not just
      // a model/validation success or a commit-start marker.
      error.details={...error.details,savedBatches:saved,pendingBatches:remainingPlanned,modelMs,publishMs,
        ...(currentBatch?{startIndex:currentBatch.startIndex,endIndex:currentBatch.endIndex}:{})};
      if(op.token===appScope.epoch&&appScope.activeSummaryOperation===op)appScope.summaryFeedback(op.signal.aborted?'info':'error',`${op.signal.aborted?'总结已停止':'总结未完成'}；已保存 ${saved} 批。${failureText(error)}`,trigger);
      if(currentBatch&&appScope.workspace?.isCurrent()&&op.token===appScope.epoch&&appScope.activeSummaryOperation===op){
        const failed={...currentBatch,status:currentBatch.replacementReady?'queued':op.signal.aborted?'interrupted':'failed',error:failureText(error)};
        appScope.state.batches=appScope.state.batches.map(b=>b.id===failed.id&&b.operationId===failed.operationId?{...b,status:failed.status,error:failed.error}:b);
        appScope.summaryFeedback(op.signal.aborted?'info':'error',failed.error,trigger);
        await appScope.workspace.update('summary-batches',rows=>rows.map(b=>b.id===failed.id&&b.operationId===failed.operationId&&b.status==='running'?failed:b),[]).catch(()=>{});
        // Persist the forward cursor, but do not dispatch another batch here.
        if(appScope.activeSummaryOperation!==op)throw error;
        if(!op.signal.aborted)await appScope.syncAutoStartFloor(diagnosticRun,{check:op.check});
        // A rejected provider request has no newly activated memory. Avoid a
        // full archive/source scan solely to display its failed batch status.
        if(!op.signal.aborted&&!['request','read_body','parse_envelope','parse_content'].includes(error.details?.stage))await appScope.refresh({check:op.check}).catch(()=>{});
      }
      appScope.runtimeLog.record({run:diagnosticRun,task:'summary',phase:'queue_remaining',details:{savedBatches:saved,pendingBatches:remainingPlanned}});
      if(op.token===appScope.epoch&&appScope.activeSummaryOperation===op)appScope.summaryFeedback(op.signal.aborted?'info':'error',`${op.signal.aborted?'总结已停止':'总结未完成'}；已保存 ${saved} 批${remainingPlanned?`，另有 ${remainingPlanned} 批尚未开始` :''}。${failureText(error)}`,trigger);
      throw error;
    }finally{if(appScope.activeSummaryOperation===op){appScope.activeSummaryOperation=null;appScope.activeSummaryBatchId=null;}op.finish();}
  }

async function regenerateBatch(id,{trigger='manual',check:parentCheck,dispatchQueued=false}={}){
    const check=appScope.continuationCheck(parentCheck);check();const rows=await appScope.workspace.read('summary-batches',[]);check();const row=rows.find(b=>b.id===id);
    if(!row)throw new Error('批次不存在');
    if(row.replacedBy||row.status==='deleted'&&rows.some(b=>b.id!==row.id&&b.status==='saved'&&b.startIndex<=row.endIndex&&b.endIndex>=row.startIndex))throw new Error('旧批次已被范围覆盖，请从手动总结选择需要重新覆盖的范围');
    if(!Number.isInteger(row.startIndex)||!Number.isInteger(row.endIndex))throw new Error('旧版未保存楼层范围，请在手动总结中指定范围重新整理');
    if(!dispatchQueued&&trigger==='manual')return manageBatches([id],'regenerate');
    check();
    return summarize({startIndex:row.startIndex,endIndex:row.endIndex,batchSize:row.endIndex-row.startIndex+1,focus:row.focus,replaceBatchId:id,trigger,rebuildCandidate:Boolean(row.replacement&&row.status!=='saved'&&row.status!=='deleted')});
  }

async function retryBatch(id,{check:parentCheck,explicit=true,dispatchQueued=false}={}){
    const check=appScope.continuationCheck(parentCheck);check();
    if(explicit&&!dispatchQueued)return manageBatches([id],'retry');
    // A stale retry button can be clicked again before the busy UI paints.
    // Keep the current operation (and its progress) intact; never start a twin.
    // The skip stays silent to the caller but tells the user why nothing ran.
    if(appScope.active||appScope.opening){appScope.summaryFeedback('info','已有总结任务正在运行；本批重试已跳过，当前任务结束后可再试。','manual');return {status:'running',requests:0,level:'warning'};}
    await appScope.refresh({check});check();const row=appScope.state.batches.find(b=>b.id===id);
    if(appScope.active||appScope.opening){appScope.summaryFeedback('info','已有总结任务正在运行；本批重试已跳过，当前任务结束后可再试。','manual');return {status:'running',requests:0,level:'warning'};}
    if(!row)throw new Error('批次不存在');
    if(row.status==='saved'){appScope.summaryFeedback('info','该批总结已保存，无需重复总结；索引未完成时可单独补建。','manual');return {status:'saved',requests:0};}
    if(!['failed','interrupted','queued'].includes(row.status))throw new Error('此批次当前不能续跑');
    if(!row.replacementReady&&!row.freshStart&&row.operationId&&appScope.core.inspectSummaryResume){
      const recovery=await appScope.core.inspectSummaryResume(row.operationId,{focus:row.focus});check();
      if((!recovery.frozen||recovery.revisionChanged)&&!recovery.hasCachedResponse&&!recovery.hasCommittedChildren){
        appScope.summaryFeedback('info','其它批次已保存，本批尚无可复用的成功答复；正在单独重试此批，已成功批次保留。','manual');
        return regenerateBatch(id,{trigger:row.trigger??'manual',check,dispatchQueued});
      }
    }
    if(row.replacementReady&&row.replacement){
      // Reuse the successful candidate with no model call. The original
      // formal results remain active while any required member is missing.
      const op=appScope.begin();try{const applied=await publishSummaryReplacement(row.replacement,op);check();await appScope.refresh({check});check();return {status:applied?'saved':'staged',requests:0};}finally{op.finish();}
    }
    check();
    return summarize({startIndex:row.startIndex,endIndex:row.endIndex,batchSize:row.endIndex-row.startIndex+1,focus:row.focus,replaceBatchId:id,resume:true,trigger:row.trigger??'manual'});
  }

async function retryIncompleteBatches(){
    if(pausedAt){
      const waiting=appScope.activeSummaryOperation||selectedQueue||batchActions.length;
      const result=await queueControl('resume');
      if(waiting)return result;
    }
    if(appScope.state.summaryResuming||appScope.active||selectedQueue)return {status:'running',requests:0};
    const generation=queueGeneration,version=appScope.cancelVersion;
    appScope.state.summaryResuming=true;
    appScope.notify();
    try{
      await prepareSummaryChat();
      if(generation!==queueGeneration||version!==appScope.cancelVersion)throw Object.assign(new Error('CANCELED'),{code:'CANCELED'});
      const check=appScope.continuationCheck();
      await appScope.refresh({check});check();
      const ids=pendingSummaryRows(appScope.state.batches).map(b=>b.id);
      if(!ids.length){const message='没有未完成的总结批次；如需补建向量，请点击“补建全部未完成索引”，不会重新总结。';appScope.summaryFeedback('info',message,'manual');return {status:'idle',processed:0,failed:0,message,level:'info'};}
      return await manageBatches(ids,'retry');
    }finally{
      if(generation===queueGeneration){appScope.state.summaryResuming=false;appScope.notify();}
    }
  }

async function splitSummaryBatch(id,{batchSize}={}){
    appScope.assertCurrent();if(appScope.active||appScope.opening)throw new Error('请先停止总结');
    const op=appScope.begin();
    try{
      const rows=await op.workspace.read('summary-batches',[]);op.check();
      const row=rows.find(b=>b.id===id);
      if(!row||!['failed','interrupted','queued'].includes(row.status)||row.replacementReady)throw new Error('只能拆分未完成的总结批次；已完成结果无需重做');
      const length=row.endIndex-row.startIndex+1;
      if(!Number.isSafeInteger(row.startIndex)||!Number.isSafeInteger(row.endIndex)||length<=1)throw new Error('此批次只有一楼或没有范围，不能继续按楼层拆分');
      batchSize??=Math.ceil(length/2);
      if(!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>=length||batchSize>200)throw new Error('拆分后每批楼数应小于当前批次，且为1–200的整数');
      const ranges=planSummaryRanges({startIndex:row.startIndex,endIndex:row.endIndex,batchSize,lastIndex:await appScope.core.historyTail()});op.check();
      const children=ranges.map((range,index)=>({...row,...range,id:makeId('summary-batch'),number:Math.max(0,...rows.map(b=>b.number??0))+index+1,status:'queued',operationId:null,savedOperationId:null,previousOperation:null,attempts:[],freshStart:true,replacementReady:false,error:null,requests:undefined,sourceRevision:undefined,splitFrom:id,updatedAt:Date.now()}));
      let replacement=row.replacement;
      // A failed regeneration may still have a live former generation. Its
      // smaller children form one atomic replacement of that old range.
      const oldOperation=savedBatchOperation(row);
      if(!replacement&&oldOperation){
        const view=await appScope.core.readMemoryView();op.check();
        const oldOperations=batchOperationIds(row),recordIds=[...new Set(Object.values(batchRecords(view.records.history,oldOperation)).flat().map(r=>r.id))];
        replacement={id:makeId('summary-group'),memberIds:[id],oldIds:[id],oldOperations,affected:[row],recipeHash:appScope.summaryRecipeHash(),requested:{startIndex:row.startIndex,endIndex:row.endIndex},discardedTail:null,recordIds,editsHash:appScope.replacementEditsHash(recordIds,view.controls)};
      }
      if(replacement){
        replacement={...replacement,memberIds:replacement.memberIds.flatMap(member=>member===id?children.map(c=>c.id):[member])};
        for(const child of children){child.replacement=replacement;child.groupId=replacement.id;child.excludeOperations=[...new Set([...(row.excludeOperations??[]),...(replacement.oldOperations??[])])];}
      }
      const deletedOperations=Object.fromEntries(batchOperationIds(row).filter(operation=>operation!==oldOperation).map(operation=>[operation,'deleted']));
      if(Object.keys(deletedOperations).length)await appScope.core.updateMemoryControls({operations:deletedOperations},{check:op.check,signal:op.signal});op.check();
      const next=rows.map(b=>b.id===id?{...b,status:'deleted',splitInto:children.map(c=>c.id),updatedAt:Date.now()}:replacement&&b.replacement?.id===replacement.id?{...b,replacement}:b);
      await op.workspace.write('summary-batches',[...next,...children]);op.check();await appScope.refresh();
      appScope.summaryFeedback('info',`已把 ${row.startIndex}–${row.endIndex} 楼拆为 ${children.length} 批；其它批次和已完成结果保留，选择后可单独重试。`,'manual');
      return {status:'queued',ids:children.map(c=>c.id),plannedBatches:children.length,requests:0,diagnostics:{reason:'summary_batch_split',startIndex:row.startIndex,endIndex:row.endIndex,plannedBatches:children.length,modelRequested:false}};
    }finally{op.finish();}
  }

async function summaryPrefixPreview(id){
    const rows=await appScope.workspace.read('summary-batches',[]),row=rows.find(b=>b.id===id);
    if(!row?.replacement||row.savedOperationId||row.status==='saved')throw new Error('请选择尚未应用的覆盖候选；普通成功批次已经保存');
    const replacement=row.replacement,members=replacement.memberIds.map(member=>rows.find(b=>b.id===member));
    if(members.some(b=>!b))throw new Error('覆盖计划成员缺失，请先恢复或重新建立所选批次');
    const ordered=[...members].sort((a,b)=>a.startIndex-b.startIndex),ready=[];
    let next=ordered[0].startIndex;
    for(const candidate of ordered){
      if(candidate.startIndex!==next||!candidate.replacementReady||!candidate.operationId||candidate.status==='deleted')break;
      ready.push(candidate);next=candidate.endIndex+1;
    }
    if(!ready.length)throw new Error('计划最前一批尚未成功，请先重试或拆小该批；没有撤下旧记忆');
    const startIndex=ready[0].startIndex,endIndex=ready.at(-1).endIndex,memberIds=ready.map(b=>b.id),canceledIds=members.filter(b=>!memberIds.includes(b.id)).map(b=>b.id);
    const oldThrough=Math.max(endIndex,...(replacement.affected??[]).map(b=>b.endIndex));
    const plannedThrough=Math.max(endIndex,...members.map(b=>b.endIndex));
    const discardedTail=oldThrough>endIndex?{startIndex:endIndex+1,endIndex:oldThrough}:null;
    const unappliedRange=plannedThrough>endIndex?{startIndex:endIndex+1,endIndex:plannedThrough}:null;
    const previewHash=sha256([replacement,ordered.map(b=>[b.id,b.startIndex,b.endIndex,b.status,b.operationId,b.replacementReady,b.sourceRevision]),memberIds,endIndex]);
    return {groupId:replacement.id,startIndex,endIndex,discardedTail,unappliedRange,readyBatches:ready.length,pendingBatches:canceledIds.length,previewHash,memberIds,canceledIds,replacement};
  }

async function previewApplySummaryPrefix(id){
    appScope.assertCurrent();if(appScope.active||appScope.opening)throw new Error('请先停止总结');
    const {memberIds,canceledIds,replacement,...preview}=await summaryPrefixPreview(id);return preview;
  }

async function applySummaryPrefix(id,{previewHash}={}){
    appScope.assertCurrent();if(appScope.active||appScope.opening)throw new Error('请先停止总结');
    const op=appScope.begin();
    try{
      const preview=await summaryPrefixPreview(id);op.check();
      if(!previewHash||previewHash!==preview.previewHash)throw new Error('已完成范围发生变化，请重新查看并确认应用范围');
      const replacement={...preview.replacement,memberIds:preview.memberIds,canceledIds:preview.canceledIds,requested:{...preview.replacement.requested,endIndex:preview.endIndex},discardedTail:preview.discardedTail,explicitCutoff:true};
      if(!await publishSummaryReplacement(replacement,op))throw new Error('已完成候选状态变化，没有应用覆盖');
      await appScope.refresh({summaryCommit:true});
      appScope.summaryFeedback('success',`已应用 ${preview.startIndex}–${preview.endIndex} 楼的 ${preview.readyBatches} 批，取消剩余 ${preview.pendingBatches} 批；旧结果保留可追溯归档，本聊天自动接续已暂停。`,'manual');
      return {status:'saved',batches:preview.readyBatches,requests:0,endIndex:preview.endIndex,diagnostics:{reason:'summary_prefix_applied',startIndex:preview.startIndex,endIndex:preview.endIndex,savedBatches:preview.readyBatches,pendingBatches:preview.pendingBatches,archived:true,modelRequested:false}};
    }finally{op.finish();}
  }

async function manageBatches(ids,action,options={}){
    appScope.assertCurrent();
    if(['pause','resume','cancel'].includes(action))return queueControl(action);
    if(['retry','regenerate'].includes(action)&&(pausedAt||selectedQueue||appScope.active||batchActions.length))return queueBatchAction(ids,action,options);
    if(appScope.active)throw new Error('请先停止总结');
    if(!['delete','restore'].includes(action))return manageBatchesTask(ids,action,options,appScope.continuationCheck());
    const op=appScope.begin();
    appScope.setMessage(`${action==='delete'?'正在撤下':'正在恢复'}所选批次；等待存储确认，可停止等待`);
    try{return await runStorageOperation(check=>manageBatchesTask(ids,action,options,check),{check:op.check,signal:op.signal,waitMs:30000,storageArtifact:'memory'});}
    catch(error){
      if(error?.details?.operationPending){
        const text=error.code==='CANCELED'?'已停止等待存储；本次操作尚未全部确认，已完成的步骤保留，可稍后刷新重试':'存储未响应，本次操作尚未全部确认；已完成的步骤保留，可稍后刷新重试';
        appScope.setMessage(text);appScope.state.feedback={id:++appScope.feedbackSequence,level:'warning',text};appScope.notify();
      }
      throw error;
    }finally{op.finish();}
  }

async function manageBatchesTask(ids,action,options,check){
    check();let selected=[...new Set(ids)];const rows=await appScope.workspace.read('summary-batches',[],{check});check();
    if(action==='delete'||action==='restore'){
      // U237: 人设连续性需要时，显式 cascade=true 才级联——保持默认单批删除语义不变。
      // 任何被删的 saved 批次，后续所有 saved 批次一起删（按 startIndex 排序）。
      // 失败的批次保留，方便用户重试；进行中的新批次保留。
      if(action==='delete'&&options.cascade===true){
        const deletedStarts=rows.filter(b=>selected.includes(b.id)&&b.status==='saved'&&Number.isInteger(b.startIndex)).map(b=>b.startIndex);
        if(deletedStarts.length){
          const minStart=Math.min(...deletedStarts);
          const cascaded=rows.filter(b=>b.status==='saved'&&Number.isInteger(b.startIndex)&&b.startIndex>minStart);
          if(cascaded.length)selected=[...new Set([...selected,...cascaded.map(b=>b.id)])];
        }
      }
    }
    const targets=selected.map(id=>rows.find(b=>b.id===id));
    if(!targets.length||targets.some(b=>!b))throw new Error('请选择仍存在的批次');
    const directCount=ids.length;
    const cascadedCount=selected.length-directCount;
    const token=appScope.epoch,version=appScope.cancelVersion;
    if(action==='regenerate'||action==='retry'){
      if(targets.some(b=>!Number.isInteger(b.startIndex)||!Number.isInteger(b.endIndex)))throw new Error('所选旧批次没有楼层范围，请取消选择');
      if(selectedQueue)return queueBatchAction(ids,action,options);
      const owner=selectedQueue={};
      const generation=queueGeneration,queue=targets.slice().sort((a,b)=>a.startIndex-b.startIndex||a.endIndex-b.endIndex);
      const resuming=appScope.state.summaryResuming;
      appScope.state.summaryResuming=true;
      appScope.notify();
      let processed=0;
      try {
        while(queue.length){
          await batchBoundary(check,generation);
          const row=queue.shift();
          appScope.assertCurrent(token);
          if(version!==appScope.cancelVersion)throw Object.assign(new Error('CANCELED'),{code:'CANCELED'});
          const run=action==='retry'?retryBatch:regenerateBatch;
          const result=await run(row.id,{check,dispatchQueued:true});
          if(result?.status==='running')throw Object.assign(new Error('CANCELED'),{code:'CANCELED'});
          processed++;
          if(result?.partialSummary)return result;
        }
        await appScope.refresh({check});check();
        const text=`已按楼层顺序处理 ${processed} 批`;
        appScope.setMessage(text);appScope.state.feedback={id:++appScope.feedbackSequence,level:'success',text};appScope.notify();
        return {status:'saved',processed,failed:0,batches:processed};
      }finally{
        if(owner===selectedQueue){
          selectedQueue=false;
          appScope.state.summaryResuming=Boolean(resuming);
          appScope.notify();
          wakeBatchActions();
        }
      }
    }
    if(!['delete','restore'].includes(action))throw new Error('未知批量操作');
    const operations={};
    // Empty queued/failed attempts have no formal records to reproject.
    const beforeView=action==='delete'?await appScope.core.readMemoryView({check}):null;check();
    const affectedOps=new Set(targets.flatMap(batchOperationIds));
    const bookkeepingOnly=action==='delete'&&targets.every(b=>!savedBatchOperation(b)&&!b.replacementReady)&&!(beforeView.records?.history??[]).some(h=>[...affectedOps].some(id=>h.operationId===id||h.operationId?.startsWith(id+'/child-')));
    // Removing a queued member does not manufacture a completed group. It
    // can be restored to the same pending slot until that plan is explicitly
    // cut off; a split parent or an abandoned tail belongs to a closed plan.
    const restorableCandidate=row=>Boolean(row.replacement&&!row.savedOperationId&&!row.replacedBy&&!row.splitInto?.length&&!(appScope.state.summaryHold?.id===row.replacement.id&&row.endIndex>appScope.state.summaryHold.endIndex));
    if(action==='restore'){
      const view=await appScope.core.readMemoryView({check});check();
      for(const target of targets)if(!restorableCandidate(target)&&rows.some(b=>!selected.includes(b.id)&&view.controls?.operations?.[b.operationId]==='active'&&b.startIndex<=target.endIndex&&b.endIndex>=target.startIndex))throw new Error('此范围已有生效的覆盖结果，请先撤下重叠批次再恢复；没有叠加旧记忆');
    }
    for(const row of targets){
      const staged=restorableCandidate(row);
      const keep=savedBatchOperation(row)??(staged?row.operationId:null);
      if(action==='restore'&&!keep&&!staged)throw new Error('所选批次尚无结果可恢复');
      for(const id of batchOperationIds(row))operations[id]='deleted';
      if(action==='restore'&&keep)operations[keep]=staged?'pending':'active';
    }
    appScope.assertCurrent(token);check();const mutation=appScope.beginMemoryMutation();
    // Persist the pause with the same controls commit as withdrawal. Otherwise
    // releasing the last manual barrier immediately buys the deleted range again.
    // Reuse the existing chat-level hold; keep a prior explicit cutoff intact.
    const firstStart=Math.min(...targets.map(b=>b.startIndex).filter(Number.isSafeInteger));
    const hold=action==='delete'&&!appScope.state.summaryHold?{id:makeId('summary-delete-hold'),reason:'batch_deleted',endIndex:Math.max(-1,Math.min(Number.isSafeInteger(appScope.state.autoStartFloor)?appScope.state.autoStartFloor:firstStart,Number.isFinite(firstStart)?firstStart:appScope.state.autoStartFloor??1)-1)}:null;
    const applied=await appScope.trackedMemoryMutation(mutation,()=>appScope.core.updateMemoryControls({operations,...(hold?{automation:{summaryHold:hold}}:{})},{check,returnView:'deferred'}));
    if(hold)appScope.state.summaryHold=hold;
    check();
    await appScope.trackedMemoryMutation(mutation,()=>appScope.workspace.update('summary-batches',list=>list.map(row=>selected.includes(row.id)?{...row,status:action==='delete'?'deleted':restorableCandidate(row)?'queued':'saved',...(action==='restore'&&restorableCandidate(row)&&!row.replacementReady?{freshStart:true}:{}),savedOperationId:savedBatchOperation(row),operationId:action==='restore'?(savedBatchOperation(row)??row.operationId):row.operationId}:row),[],{check}));check();
    await appScope.refresh({check,view:applied?.memoryView,bookkeepingOnly});check();appScope.setMessage(action==='delete'?cascadedCount>0?`已撤下 ${directCount} 批（另有 ${cascadedCount} 批因人设连续性自动撤下）；已应用记忆可恢复，未应用候选不会进入正式记忆；聊天原文未改变`:`已撤下 ${targets.length} 批；已应用记忆可恢复，未应用候选不会进入正式记忆；聊天原文未改变`:`已恢复 ${targets.length} 批`);
    await appScope.runtimeLog.record({task:'summary',phase:'commit',level:'success',details:{reason:action==='delete'?'summary_batches_deleted':'summary_batches_restored',startIndex:Math.min(...targets.map(b=>b.startIndex)),endIndex:Math.max(...targets.map(b=>b.endIndex)),beforeBatches:rows.filter(b=>b.status!=='deleted').length,afterBatches:appScope.state.batches.filter(b=>b.status!=='deleted').length,modelRequested:false}});
    // 撤下或恢复批次都会改变真实覆盖，起算楼层跟着回到正确位置（删除的楼层重新变成待总结）。
    check();try{await appScope.syncAutoStartFloor(undefined,{check});}catch(error){check();void appScope.reportError(error,{task:'summary',stage:'auto_start_floor'});}check();
  }

async function deleteBatch(id,options={}){return manageBatches([id],'delete',options);}

async function restoreBatch(id){return manageBatches([id],'restore');}
async function runFocusSummary({ startIndex, endIndex, topic = '', pinned = false, replaceId = null } = {}) {
    await prepareSummaryChat({ preview: false });
    const check = appScope.continuationCheck();
    const lastIndex = await appScope.core.historyTail(); check();
    const resolvedStars = resolveStarredFloors(appScope.state.starredFloors ?? [], mvuContext(appScope.host)?.chat);
    const pendingStars = resolvedStars.list.filter(s => !s.focusedArchiveId && s.floorIndex <= lastIndex);
    const hasExplicitStart = startIndex !== undefined && startIndex !== null && String(startIndex).trim() !== '';
    const hasExplicitEnd = endIndex !== undefined && endIndex !== null && String(endIndex).trim() !== '';
    const start = hasExplicitStart
      ? Number(startIndex)
      : (pendingStars.length ? pendingStars[0].floorIndex : Math.max(0, lastIndex - 10));
    const end = hasExplicitEnd
      ? Number(endIndex)
      : (pendingStars.length ? pendingStars.at(-1).floorIndex : lastIndex);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > lastIndex) {
      throw new Error(`楼层范围无效（当前聊天 0–${lastIndex} 楼）`);
    }

    const starredInRange = resolvedStars.list
      .filter(s => s.floorIndex >= start && s.floorIndex <= end)
      .sort((a, b) => a.floorIndex - b.floorIndex);
    const span = end - start + 1;
    if (starredInRange.length > 0 && span > 300) {
      throw new Error('单次重点整理最多跨 300 楼，请缩小区间分段整理');
    }
    if (starredInRange.length === 0 && span > 100) {
      throw new Error('未标记重点楼层时单次最多选择 100 楼；标记关键楼层后最高支持 300 楼');
    }

    const c = appScope.client('focusSummary');
    const op = appScope.begin(false);
    try {
      const settings = appScope.core.settings;
      const stripRpg = settings.autoStripRpgBlocks !== false;
      const narrativeExtraction = settings.narrativeExtraction ?? '';
      const extraExcludedTags = String(settings.excludedTags ?? '').split(/[,，\s]+/).filter(Boolean);
      const cleanStory = msgOrTxt => extractCleanNarrativeText(msgOrTxt, {
        narrativeExtraction,
        autoStripRpgBlocks: stripRpg,
        excludedTags: extraExcludedTags,
      });

      appScope.summaryFeedback(
        'running',
        `正在整理第 ${start}–${end} 楼重点事件（${c.profile.model}）…`,
        'manual',
      );

      // --- PART A: Read range prose (100% filtered by Tag Management) + Starred Floors ---
      const starredFloorItems = [];
      let rawMessages = [];
      if (starredInRange.length > 0) {
        for (const star of starredInRange) {
          op.check();
          let liveBody = '';
          let liveBefore = '';
          let liveSpeaker = star.speaker || '';
          let liveRole = star.role || '';
          try {
            const sub = await appScope.core.readIndependentRange({
              startIndex: Math.max(0, star.floorIndex - 1),
              endIndex: star.floorIndex,
            });
            const msg = (sub?.messages ?? []).find(m => m.index === star.floorIndex);
            const prev = (sub?.messages ?? []).find(m => m.index === star.floorIndex - 1);
            if (msg && String(msg.text ?? '').trim()) {
              const hashMatches = !star.hashPrefix || !msg.hash || String(msg.hash).startsWith(star.hashPrefix);
              if (hashMatches) {
                liveBody = cleanStory(msg);
                liveSpeaker = msg.speaker || liveSpeaker || (msg.role === 'user' ? '玩家' : '剧情');
                liveRole = msg.role || liveRole;
              }
            }
            if (prev && String(prev.text ?? '').trim()) {
              const pClean = cleanStory(prev);
              if (pClean) {
                const pWho = prev.speaker || (prev.role === 'user' ? '玩家' : '前文');
                liveBefore = `【第${star.floorIndex - 1}楼｜${pWho}】：${pClean.length > 340 ? `…${pClean.slice(-340)}` : pClean}`;
              }
            }
          } catch {
            // Hidden >20 floors fallback to cached snapshot seamlessly
          }
          const finalText = liveBody || (star.cachedText ? cleanStory(star.cachedText) : '');
          op.check();
          if (!finalText) throw Object.assign(new Error('FOCUS_SOURCE_MISSING'), { code: 'FOCUS_SOURCE_MISSING', floorIndex: star.floorIndex });
          starredFloorItems.push({
            floorIndex: star.floorIndex,
            speaker: liveSpeaker || (liveRole === 'user' ? '玩家' : '剧情'),
            role: liveRole,
            text: finalText,
            alreadyCleaned: true,
            contextBefore: liveBefore || star.contextBefore || '',
            note: star.note || '',
          });
        }
        // When span <= 40, also include the cleaned range messages so user's 侧重点 has full context
        if (span <= 40) {
          try {
            const range = await appScope.core.readIndependentRange({ startIndex: start, endIndex: end });
            op.check();
            rawMessages = (range.messages ?? []).map(m => ({ ...m, text: cleanStory(m), alreadyCleaned: true })).filter(m => m.text);
          } catch { /* starredFloorItems alone still succeeds */ }
        }
        if (!starredFloorItems.length && !rawMessages.length) {
          throw new Error('所选区间经标签过滤后没有可读取的正文内容');
        }
      } else {
        const range = await appScope.core.readIndependentRange({ startIndex: start, endIndex: end });
        op.check();
        rawMessages = (range.messages ?? []).map(m => ({ ...m, text: cleanStory(m), alreadyCleaned: true })).filter(m => m.text);
        if (!rawMessages.length) {
          throw new Error('所选区间经标签过滤后没有可读取的正文内容');
        }
      }

      // --- PART B: Existing Routine Batch Summaries in [start, end] (or preceding batch continuity anchor) ---
      const allCards = (appScope.state.cards ?? []).filter(card => card && !['retracted', 'superseded'].includes(card.lifecycleState));
      const partBCardIds = new Set();
      // Also exclude any prior Focus Archive covering this exact range from Part C self-echo
      for (const fc of allCards) {
        if (fc.isFocusArchive && fc.floorRange?.[0] === start && fc.floorRange?.[1] === end) {
          partBCardIds.add(fc.id);
        }
      }

      const cardSpan = card => {
        const fl = sourceFloors(card).filter(Number.isInteger);
        if (fl.length) return [Math.min(...fl), Math.max(...fl)];
        if (Array.isArray(card.floorRange) && card.floorRange.length >= 2) return [card.floorRange[0], card.floorRange[1]];
        if (Number.isInteger(card.floorIndex)) return [card.floorIndex, card.floorIndex];
        return [-1, -1];
      };

      const routineCandidates = allCards
        .filter(card => !card.isFocusArchive && ['summaryView', 'events'].includes(card.category))
        .map(card => ({ card, span: cardSpan(card) }))
        .filter(x => x.span[0] >= 0 && x.span[1] >= 0);

      const overlapping = routineCandidates
        .filter(({ span: [lo, hi] }) => lo <= end && hi >= start)
        .sort((a, b) => a.span[0] - b.span[0] || (a.card.category === 'summaryView' ? -1 : 1));

      const rangeRoutineSummaries = [];
      if (overlapping.length > 0) {
        for (const { card, span: [lo, hi] } of overlapping.slice(0, 18)) {
          partBCardIds.add(card.id);
          const isMacro = card.category === 'summaryView';
          rangeRoutineSummaries.push({
            kind: isMacro ? 'macro' : 'micro',
            floorLabel: lo === hi ? `第${lo}楼` : `第${lo}–${hi}楼`,
            time: narrativeText(card.temporal?.occurredAt ?? card.temporal) || '',
            location: String(card.location ?? '').trim(),
            participants: card.participants ?? [],
            title: isMacro ? '' : recordTitle(card),
            summary: String(card.description ?? card.text ?? card.recallSummary ?? '').trim().slice(0, 900),
          });
        }
      } else {
        // Selected range not yet batch-summarized -> attach immediate preceding batch anchor (< start)
        const precedingMacros = routineCandidates
          .filter(x => x.card.category === 'summaryView' && x.span[1] < start)
          .sort((a, b) => b.span[1] - a.span[1])
          .slice(0, 1);
        const precedingEvents = routineCandidates
          .filter(x => x.card.category === 'events' && x.span[1] < start)
          .sort((a, b) => b.span[1] - a.span[1])
          .slice(0, 2)
          .reverse();
        for (const { card, span: [lo, hi] } of [...precedingMacros, ...precedingEvents]) {
          partBCardIds.add(card.id);
          rangeRoutineSummaries.push({
            kind: 'anchor',
            floorLabel: lo === hi ? `前序第${lo}楼` : `前序第${lo}–${hi}楼`,
            time: narrativeText(card.temporal?.occurredAt ?? card.temporal) || '',
            location: String(card.location ?? '').trim(),
            participants: card.participants ?? [],
            title: card.category === 'events' ? recordTitle(card) : '紧邻前一批次概况',
            summary: String(card.description ?? card.text ?? card.recallSummary ?? '').trim().slice(0, 700),
          });
        }
      }

      // --- PART C: Execute Real Memo Internal Memory Recall (`appScope.preview`) for Coherent Archive Context ---
      let recalledMemoryYaml = '';
      if (allCards.length > 0) {
        const seedParts = [
          String(topic ?? '').trim(),
          ...starredFloorItems.map(x => `${x.note ? `${x.note} ` : ''}${x.text.slice(0, 420)}`),
          ...rawMessages.slice(0, 4).map(m => cleanStory(m.text ?? m.mes ?? '').slice(0, 300)),
        ].filter(Boolean);
        const recallSeed = seedParts.join('\n').slice(0, 2400);
        if (recallSeed) {
          try {
            const recallRes = await appScope.preview(recallSeed, {
              online: Boolean(settings.vectorEnabled || settings.rerankEnabled),
              excludeCardIds: partBCardIds,
              includeDirectory: false,
              publish: false,
              signal: op.signal,
            });
            op.check();
            recalledMemoryYaml = String(recallRes?.text ?? '').trim();
          } catch {
            // Degrade gracefully if recall index is mid-mutation; Part A + Part B still complete
            op.check();
          }
        }
      }

      const existingEventIndex = buildExistingEventIndex(
        { events: allCards.filter(card => card.category === 'events' && card.id !== replaceId) },
        [...rawMessages, ...starredFloorItems],
        appScope.state.dictionary ?? null,
        { limit: 16 },
      );
      const existingEventsYaml = existingEventIndex.items.length
        ? renderSummaryStateSnapshot({ existingEvents: existingEventIndex.items })
        : '';

      const rawPayload = buildFocusSummaryRequest({
        messages: rawMessages,
        starredFloorItems,
        rangeRoutineSummaries,
        recalledMemoryYaml,
        existingEventsYaml,
        topic: String(topic ?? '').trim(),
        startIndex: start,
        endIndex: end,
        model: c.profile.model,
        maxTokens: settings.focusSummaryOutputTokens ?? 8192,
        narrativeExtraction,
        stripRpg,
        extraExcludedTags,
      });
      const payload = applySummaryArmor(rawPayload);
      const response = await c.chatCompletions(payload, { signal: op.signal, timeoutMs: c.profile.timeoutMs, allowUnmarkedJson: true });
      op.check();
      const coveredStarFloors = starredFloorItems.map(x => x.floorIndex);
      const buffered = await bufferMemo2Response(response);
      op.check();
      const entry = parseFocusSummaryResponse(buffered, {
        startIndex: start,
        endIndex: end,
        starredFloors: coveredStarFloors,
        topic: String(topic ?? '').trim(),
        pinned: Boolean(pinned),
        model: c.profile.model,
        existingEventIndex,
        replaceId,
        proseCleanEnabled: appScope.core.settings.proseCleanEnabled !== false,
      });
      const saved = replaceId
        ? await appScope.editFocusArchive(replaceId, entry)
        : await appScope.saveFocusArchive(entry);
      if (coveredStarFloors.length) {
        await appScope.markStarFloorsFocused(coveredStarFloors, saved.id);
      }
      appScope.summaryFeedback('success', `重点事件已生成：${saved.title}`, 'manual');
      return saved;
    } finally {
      op.finish();
    }
  }
  return Object.freeze({ interruptSummaryQueue, prepareSummaryChat, previewSummary, summarize, regenerateBatch, retryBatch, retryIncompleteBatches, splitSummaryBatch, previewApplySummaryPrefix, applySummaryPrefix, manageBatches, deleteBatch, restoreBatch, wakeBatchActions, runFocusSummary });
}
