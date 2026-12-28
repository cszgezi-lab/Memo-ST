import { clone } from './utils.js';
import { productStoreFromSession } from './product-host-adapters.js';
import { PRODUCT_VERSION } from './product-release.js';
import { safeValidationIssues } from './validation-diagnostics.js';
import { safeDiagnosticFields, errorDiagnostics, safePersonaValidationDetails } from './diagnostics.js';
import {safeResponseExcerpt} from './response-excerpt.js';

export const RUNTIME_LOG_ADDRESS = Object.freeze({ namespace: 'shiyi-product-diagnostics', key: 'runtime-v1' });
export const RUNTIME_LOG_LIMIT = 400;
export const RUNTIME_LOG_BYTES = 384 * 1024;
export const LOG_TASKS = Object.freeze({'memory-retrospective':'记忆复盘',recall:'记忆召回', persona:'动态人设',quality:'内容校对',operation:'插件操作',transport:'API 请求',background:'后台任务',storage:'存档', summary:'总结', merge:'事件合并', connection:'连接测试', models:'拉取模型', assistant:'配置助手', 'knowledge-edit':'修改知识库资料',knowledge:'知识库分析', import:'导入文件' });
export const LOG_PHASES = Object.freeze({batch:'单批总结已保存',retry:'重试当前请求',preparing:'正在准备',saving:'正在保存',running:'正在进行',composing:'正在生成总结',records_skipped:'忽略无效明细或关联，继续校验（尚未保存）',response_excerpt:'失败响应原文（已遮蔽密钥）',preparation:'本地请求准备',auto_start_floor:'更新自动起点',prepared:'准备注入内容', waiting:'等待条件（本次检查结束）',skipped:'跳过本次处理', reading:'正文读取与过滤（本地，无额外模型请求）',queue_plan:'本次总结范围计划',queue_remaining:'余下范围尚未开始，本次不继续', body_start:'收到首段传输数据（不是总结完成）', resolution:'本次实际解决与仍需确认', records_deferred:'个别记录待核对，其他内容正常保存', character_details:'检查心迹与关键对话', service_paused:'接口异常，暂停剩余队列', queued:'等待共享请求队列', resume_rejected_source:'旧回答的来源无效，仅重做当前失败子批', review_notes:'复核说明条数（不是摘要覆盖率）', source_check:'校验当前聊天原文',plan:'本批请求计划',wait_complete:'等待结束', retry_wait:'等待并重试临时错误',stage_start:'开始分工阶段',stage_complete:'分工阶段已暂存',stage_resume:'复用已完成阶段',quality_split:'拆小校对范围',recovery_split:'输出截断，已拆分更小子批并保存断点',subslice_saved:'子批总结完成并独立暂存',subslice_reused:'复用已暂存子批，跳过重复请求',adaptive_batch_hint:'按历史截断记录自动调小本批子片',recovery_compact:'失败后压缩可选上下文',response_saved:'模型回复已缓存（尚未保存为记忆）',resume_response:'复用已返回结果',resume_commit:'确认上次已提交',checkpoint_warning:'进度记录待恢复',partial_repair:'补齐缺失内容',start:'任务开始', range:'读取楼层', request:'发送模型请求', response:'收到模型响应', merge_deferred:'总结先保存，合并单独处理', merge_accepted:'确认同一次事件', merge_separate:'暂不合并', normalize:'兼容模型字段', repair_request:'正在自动纠正字段', repair_response:'收到字段纠错结果', repair_complete:'字段纠错通过（尚待保存）', repair_failed:'字段纠错未通过', repair_skipped:'跳过字段纠错', floors:'逐楼覆盖检查（不是保存结果）', validate:'逐条校验记忆内容', commit:'正在写入记忆', complete:'任务完成', failed:'任务失败', canceled:'任务停止' });
const CODES = new Set(['PERSONA_RESPONSE_INVALID','PERSONA_STAGE_CHANGED','RECOVERY_LIMIT','RESUME_UNAVAILABLE','OPERATION_FAILED','MERGE_RESPONSE_INVALID','FLOOR_SUMMARY_MISSING','MODEL_OUTPUT_TRUNCATED','MODEL_OUTPUT_BLOCKED','INPUT_BUDGET_EXCEEDED','COVERAGE_INCOMPLETE','SUMMARY_RESPONSE_ERROR','SUMMARY_RESPONSE_INVALID','VALIDATION_ERROR','PROVIDER_HTTP_ERROR','PROVIDER_REQUEST_FAILED','PROVIDER_PROFILE_INVALID','MODEL_UNAVAILABLE','TIMEOUT','CANCELED','CHAT_REF_UNAVAILABLE','CHAT_HANDLE_UNAVAILABLE','CHAT_IDENTITY_NOT_READY','HISTORY_UNAVAILABLE','CHAT_CHANGED','SOURCE_INVALIDATED','SCOPE_CONFLICT','REVISION_CONFLICT','PERSISTENCE_ERROR','PERSISTENCE_UNAVAILABLE','HOST_CONTRACT_INVALID','network.timeout','network.connect_failed','network.proxy_failed','network.dns_failed','network.tls_failed','network.body_interrupted','network.request_failed']);
const FINISH_REASONS = new Set(['stop','length','max_tokens','truncated','abort','content_filter','tool_calls','end_turn','unknown']);
CODES.add('QUALITY_RESPONSE_INVALID');
CODES.add('PROVIDER_STREAM_ERROR');
CODES.add('PROVIDER_PERMISSION_DENIED');
CODES.add('FILE_EXPORT_FAILED');
CODES.add('RETROSPECTIVE_INVALID');
CODES.add('RETROSPECTIVE_BUDGET');
CODES.add('RETROSPECTIVE_BUSY');
CODES.add('NARRATIVE_REGEX_INVALID');
const NUMBERS = ['skippedLinks','skippedBatches','skippedRecords','plannedBatches','pendingBatches','batchSize','deferredRecords','deferredCommitments','deferredKnowledge','enumQuarantined','journalCount','stageObservations','rejectedDialogues','queueWaitMs','queuePosition','requestElapsedMs','plannedRequests','totalChildren','completedChildren','actualWaitMs','timerLagMs','sourceInputUnits','historyInputUnits','schemaInputUnits','bridgeInputUnits','retryDelayMs','recoveryCalls','batchNumber','childIndex','startIndex','endIndex','sourceCount','inputLimit','inputUnits','maxTokens','elapsedMs','status','expected','received','covered','invalidRows','duplicateCount','promptTokens','completionTokens','totalTokens','reasoningTokens','responseChars','rewrittenSourceSentences','retainedSourceSentences','savedBatches','normalizedFields','normalizedIdentifiers','defaultedValidityFields','repairFields','requestNumber','requestItems','inputChars','longestInputChars','indexedItems','pendingItems','failedItems','beforeInputUnits','afterInputUnits','removedRelevantRecords','recoveryInputTarget','requestedMaxTokens','effectiveMaxTokens','relevantCandidateCount','localMs','rerankMs','totalMs','deadlineMs','usedUnits','candidateCount'];
  NUMBERS.push('splitDepth','completedSlices','totalSlices','actualSends','cachedSlicesReused','subsliceIndex','parentStartIndex','parentEndIndex','adaptiveMaxFloors','skippedFloors','messageContentChars','toolSchemaChars','transportOverheadChars','sentSourceTextChars','sourceSectionChars','bridgeSectionChars','historySectionChars','schemaSectionChars','baseSystemChars','otherPromptChars');
NUMBERS.push('personaSystemChars','personaSourceChars','personaBaselineChars','personaNotesChars','personaDevelopmentChars','personaMaterialsChars','personaRequestChars','personaPayloadChars','personaUnpackedChars','personaStructureSavedChars','personaSourceParts','personaNoteParts','personaPeople','personaRequestView','personaStepIndex','personaStepTotal','personaMatchedFloors','personaTargetCount','personaUpdated','personaUnchanged','personaSkipped','gateFixes','bleedLifted');
export function safeLogDetails(value = {}) {
  const result = safeDiagnosticFields(value);
  for (const field of ['inputChars', 'ttftMs', 'generateMs']) {
    if (Number.isFinite(value[field]) && value[field] >= 0) result[field] = Math.round(value[field]);
  }
  if (value.ttftMs === null) result.ttftMs = null;
  if (typeof value.repairedOrSalvaged === 'boolean') result.repairedOrSalvaged = value.repairedOrSalvaged;
  if (['committed', 'resumed', 'salvaged', 'failed'].includes(value.outcome)) result.outcome = value.outcome;
  const excerpt=safeResponseExcerpt(value.responseExcerpt);if(excerpt)result.responseExcerpt=excerpt;
  if(['manual','manual_card_next','auto'].includes(value.trigger))result.trigger=value.trigger;
  for(const key of ['startFloor','from'])if(Number.isSafeInteger(value[key])&&value[key]>=0)result[key]=value[key];
  for(const key of ['beforeBatches','afterBatches','retainedBatches','removedBatches','candidateBatches'])if(Number.isSafeInteger(value[key])&&value[key]>=0)result[key]=value[key];
  if(typeof value.archived==='boolean')result.archived=value.archived;
  for(const key of ['readingOriginalChars','readingSafeChars','readingOutputChars','readingFilteredChars','readingFallbacks'])if(Number.isSafeInteger(value[key])&&value[key]>=0)result[key]=value[key];
  if(Number.isSafeInteger(value?.sourceTimeCorrections)&&value.sourceTimeCorrections>0)result.sourceTimeCorrections=value.sourceTimeCorrections;
  if(['response_shape','unexpected_path','model_unresolved','unexpected_fields','invalid_value','missing_evidence','invalid_evidence_shape','evidence_mismatch'].includes(value.repairRejection))result.repairRejection=value.repairRejection;
  if(Number.isSafeInteger(value?.requestChars)&&value.requestChars>=0)result.requestChars=value.requestChars;
  if(Number.isSafeInteger(value?.requestBytes)&&value.requestBytes>=0)result.requestBytes=value.requestBytes;
  if(Number.isSafeInteger(value?.liftedPersonaContexts)&&value.liftedPersonaContexts>0)result.liftedPersonaContexts=value.liftedPersonaContexts;
  if(Number.isSafeInteger(value?.unknownPersonaContexts)&&value.unknownPersonaContexts>0)result.unknownPersonaContexts=value.unknownPersonaContexts;
  if(Number.isSafeInteger(value?.restrictedPersonaScopes)&&value.restrictedPersonaScopes>0)result.restrictedPersonaScopes=value.restrictedPersonaScopes;
  if(Number.isSafeInteger(value?.resolvedSourceTextHints)&&value.resolvedSourceTextHints>0)result.resolvedSourceTextHints=value.resolvedSourceTextHints;
  if(Number.isSafeInteger(value?.wholeFloorEventAnnotations)&&value.wholeFloorEventAnnotations>0)result.wholeFloorEventAnnotations=value.wholeFloorEventAnnotations;
  if(Number.isSafeInteger(value?.wholeFloorRecordAnnotations)&&value.wholeFloorRecordAnnotations>0)result.wholeFloorRecordAnnotations=value.wholeFloorRecordAnnotations;
  if(Number.isSafeInteger(value?.duplicateEmptyModules)&&value.duplicateEmptyModules>0)result.duplicateEmptyModules=value.duplicateEmptyModules;
  if(Number.isSafeInteger(value?.misplacedEvidenceKinds)&&value.misplacedEvidenceKinds>0)result.misplacedEvidenceKinds=value.misplacedEvidenceKinds;
  if(Number.isSafeInteger(value?.unwrappedSourceGroups)&&value.unwrappedSourceGroups>0)result.unwrappedSourceGroups=value.unwrappedSourceGroups;
  for(const key of ['historyPages','fetchedMessages','normalizedMessages','prepareMs','modelMs','publishMs','reviewedPassages','expectedPassages','reviewedChecks','expectedChecks','invalidCheckNotes'])if(Number.isSafeInteger(value?.[key])&&value[key]>=0)result[key]=value[key];
  if(['narrative','details'].includes(value?.summaryStage))result.summaryStage=value.summaryStage;
  for(const key of ['compactFloors','compactChanges','normalizedSourceRefs','linkedEventSources','eventLinkFieldCorrections','unknownEventPerspectives','inferredModuleFormats','unwrappedSummaryRoots','unknownEvidenceTypes','unknownKnowledgeMetadata','accepted','rejected','rejectedRows'])if(Number.isSafeInteger(value?.[key])&&value[key]>=0)result[key]=value[key];
  const issues=safeValidationIssues(value?.validationIssues);
  if(issues.length)result.validationIssues=issues;
  if(Number.isSafeInteger(value?.validationIssueCount)&&value.validationIssueCount>issues.length)result.validationIssuesOmitted=value.validationIssueCount-issues.length;
  if(Number.isSafeInteger(value?.validationIssueCount)&&value.validationIssueCount>=0)result.validationIssueCount=value.validationIssueCount;
  for (const key of NUMBERS) if (Number.isSafeInteger(value?.[key]) && value[key] >= 0) result[key] = value[key];
  for (const key of ['missingFloors','duplicateFloors','emptyFloors']) if (Array.isArray(value?.[key])) result[key] = [...new Set(value[key].filter(n => Number.isSafeInteger(n) && n >= 0))].slice(0,200);
  if (value?.finishReason !== undefined) result.finishReason = FINISH_REASONS.has(value.finishReason) ? value.finishReason : 'unknown';
  if (typeof value?.truncated === 'boolean') result.truncated = value.truncated;
  if(typeof value?.streaming==='boolean')result.streaming=value.streaming;
  if(Number.isSafeInteger(value?.streamChunks)&&value.streamChunks>=0)result.streamChunks=value.streamChunks;
  if (typeof value?.degraded === 'boolean') result.degraded = value.degraded;
  for(const key of ['rerankStatus'])if(['passed','disabled','fallback','skipped'].includes(value?.[key]))result[key]=value[key];
  if(['shared','per_api'].includes(value?.deadlineScope))result.deadlineScope=value.deadlineScope;
  if (typeof value?.repairAttempted === 'boolean') result.repairAttempted = value.repairAttempted;
  if (typeof value?.cacheReused === 'boolean') result.cacheReused = value.cacheReused;
  if (typeof value?.isSubslice === 'boolean') result.isSubslice = value.isSubslice;
  if (['permission_denied','auth_denied','quota_denied','output_truncated','output_blocked','network_transient','canceled','unknown'].includes(value?.errorCategory)) result.errorCategory = value.errorCategory;
  if (['output_truncated','transient','resume_subslice','adaptive_presplit'].includes(value?.retryReason)) result.retryReason = value.retryReason;
  if (value?.code !== undefined) result.code = CODES.has(value.code) ? value.code : 'OPERATION_FAILED';
  if (['summary','supplement','assistant','rerank','dynamicPersona','knowledge'].includes(value?.modelRole)) result.modelRole = value.modelRole;
  if (['st_native','tt_native','browser_direct'].includes(value?.transport)) result.transport=value.transport;
  if (['write','read','readback','compare','decode','unknown'].includes(value?.storageStage)) result.storageStage=value.storageStage;
  if (['runtime_log','workspace','memory','checkpoint','batch-recovery','response-cache','credentials','settings'].includes(value?.storageArtifact)) result.storageArtifact=value.storageArtifact;
  if (typeof value?.personaCharacter === 'string' && value.personaCharacter.trim()) result.personaCharacter = value.personaCharacter.trim().slice(0, 48);
  if (typeof value?.personaCharacters === 'string' && value.personaCharacters.trim()) result.personaCharacters = value.personaCharacters.trim().slice(0, 180);
  if (['T1','T2','T3'].includes(value?.personaTier)) result.personaTier = value.personaTier;
  if (['updated','unchanged','skipped','failed'].includes(value?.personaOutcome)) result.personaOutcome = value.personaOutcome;
  return result;
}
function safeEntry(value) {
  const healedPhase = value?.phase === 'failed' && value?.level !== 'error' && ['committed','salvaged','resumed'].includes(value?.details?.outcome) ? 'batch' : value?.phase;
  if (!Object.hasOwn(LOG_TASKS,value?.task) || !Object.hasOwn(LOG_PHASES,healedPhase)) return null;
  if (![value.id,value.run,value.at].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return { id:value.id, run:value.run, at:value.at, pluginVersion:/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value.pluginVersion)?value.pluginVersion:null, task:value.task, phase:healedPhase, level:['info','success','warning','error'].includes(value.level)?value.level:'info', details:safeLogDetails(value.details) };
}

/** Fields a phone-sized failure report actually needs. Everything else (stack
 * frames, nested cause chains, validation issue lists) is what made even a
 * filtered export tens of thousands of characters long. */
const COMPACT_KEYS=['outcome','repairedOrSalvaged','ttftMs','generateMs','inputChars','action','reason','field','ruleIndex','kind','stage','storageStage','storageArtifact','saveStage','exportAttempt','exportBytes','hostOperations','code','errorType','causeErrorType','personaStep','personaIssue','personaField','personaCharacter','personaCharacters','personaTier','personaOutcome','personaStepIndex','personaStepTotal','personaMatchedFloors','personaTargetCount','personaPeople','personaUpdated','personaUnchanged','personaSkipped','profileIndex','editIndex','recoveryExhausted','modelRequested','modelRole','status','upstreamCode','upstreamHint','batchNumber','startIndex','endIndex','beforeBatches','afterBatches','retainedBatches','removedBatches','candidateBatches','archived','retryDelayMs','stackFrames','validationIssues','purpose','streaming','finishReason','elapsedMs','prepareMs','modelMs','publishMs','queueWaitMs','responseHeadersMs','firstBodyMs','plannedRequests','plannedBatches','batchSize','totalChildren','sourceCount','requestChars','sentSourceTextChars','schemaSectionChars','inputUnits','promptTokens','completionTokens','totalTokens','reasoningTokens','responseChars','readingOriginalChars','readingOutputChars','readingFilteredChars','rejectedDialogues','recoveryCalls','savedBatches','splitDepth','completedSlices','totalSlices','actualSends','cachedSlicesReused','subsliceIndex','parentStartIndex','parentEndIndex','adaptiveMaxFloors','cacheReused','isSubslice','errorCategory','retryReason'];
const PERSONA_COMPACT_RESPONSE_KEYS=['bodyChars','contentType','repairAttempted'];
/** Local bounded diagnostics; explicitly typed, redacted failure excerpts only. */
export function createRuntimeLog({getStore,onChange=()=>{},now=()=>Date.now(),ioWaitMs=1000,canRecover=()=>true} = {}) {
  let entries=[],store,loaded=false,loading,queue=Promise.resolve(),nextRun=0,nextId=0,persistence='not_loaded';
  let runOffset=0;
  let pending=false,writing=false,droppedEntries=0,partialRuns=[],storageFailure=null,legacyRetentionUnknown=false;
  let timer=null,entryBytes=2;
  const byteSize=e=>new TextEncoder().encode(JSON.stringify(e)).length;
  const notify=()=>{try{onChange();}catch{/* diagnostics must not break a task */}};
  async function bounded(work){
    let timeout;
    try{return await Promise.race([work,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Object.assign(new Error('日志存储响应超时'),{details:{reason:'log_io_timeout'}})),ioWaitMs);})]);}
    finally{clearTimeout(timeout);}
  }
  function trim(){
    const removed=[];
    if(entries.length>RUNTIME_LOG_LIMIT)removed.push(...entries.splice(0,entries.length-RUNTIME_LOG_LIMIT));
    entryBytes-=removed.reduce((n,e)=>n+byteSize(e)+1,0);
    while(entries.length&&entryBytes>RUNTIME_LOG_BYTES){const chunk=entries.splice(0,Math.max(1,Math.ceil(entries.length/10)));removed.push(...chunk);entryBytes-=chunk.reduce((n,e)=>n+byteSize(e)+1,0);}
    droppedEntries+=removed.length;
    const retained=new Set(entries.map(e=>e.run));partialRuns=[...new Set([...partialRuns,...removed.map(e=>e.run)])].filter(r=>retained.has(r));
  }
  function logReadFailed(error) {
    if(!canRecover())return;
    loaded=true;
    persistence='unavailable';
    storageFailure=safeLogDetails({...errorDiagnostics(error),storageStage:'read',storageArtifact:'runtime_log'});
    notify();
  }
  async function readStoredLog() {
    const candidate=productStoreFromSession({store:await getStore()});
    const found=await candidate.tryGetJson(RUNTIME_LOG_ADDRESS);
    if(!canRecover())return;
    const hasLiveEntries=entries.length>0;
    if(found.found){
      const document=found.value;
      if(document?.version!==1||!Array.isArray(document.entries))throw Object.assign(new Error('invalid log document'),{details:{reason:'log_document_invalid'}});
      const previous=document.entries.map(safeEntry).filter(Boolean);
      const lastId=Math.max(0,...previous.map(e=>e.id));
      const lastRun=Math.max(0,...previous.map(e=>e.run));
      // Runs started during a slow read keep their caller's handle. Only
      // their persisted numbers move above the existing history.
      if(nextRun>0||hasLiveEntries){
        runOffset=previous.length ? lastRun+1 : 0;
        entries=entries.map(e=>({...e,id:e.id+lastId,run:e.run+runOffset}));
        partialRuns=partialRuns.map(run=>run+runOffset);
      }else nextRun=lastRun;
      nextId+=lastId;
      entries=[...previous,...entries];
      entryBytes=2+entries.reduce((n,e)=>n+byteSize(e)+1,0);
      droppedEntries+=(Number.isSafeInteger(document.droppedEntries)?Math.max(0,document.droppedEntries):0)+document.entries.length-previous.length;
      legacyRetentionUnknown=document.diagnosticVersion!==2||document.legacyRetentionUnknown===true;
      if(Array.isArray(document.partialRuns))partialRuns=[...document.partialRuns.filter(Number.isSafeInteger),...partialRuns];
      trim();
    }
    store=candidate;
    loaded=true;
    persistence='ready';
    storageFailure=null;
    if(hasLiveEntries)void persist();
    notify();
  }
  async function load() {
    if(loaded)return;
    if(loading)return loading;
    // The caller's wait is bounded. The original read can still settle and
    // restore persistence, without starting another read or dropping entries.
    loading=bounded(readStoredLog().catch(logReadFailed)).catch(logReadFailed).finally(()=>{loading=null;});
    return loading;
  }
  function matchesStoredLog(stored, expected) {
    if(!stored||stored.version!==1||stored.diagnosticVersion!==2)return false;
    if(!Array.isArray(stored.entries)||stored.entries.length!==expected.entries.length)return false;
    if(stored.droppedEntries!==expected.droppedEntries||Boolean(stored.legacyRetentionUnknown)!==Boolean(expected.legacyRetentionUnknown))return false;
    if(!Array.isArray(stored.partialRuns)||stored.partialRuns.length!==expected.partialRuns.length)return false;
    const count=expected.entries.length;
    if(!count)return true;
    const firstS=stored.entries[0],firstE=expected.entries[0];
    const lastS=stored.entries[count-1],lastE=expected.entries[count-1];
    return firstS?.id===firstE?.id&&lastS?.id===lastE?.id&&lastS?.phase===lastE?.phase&&lastS?.level===lastE?.level;
  }
  function persist() {
    clearTimeout(timer);timer=null;
    pending=true;
    if(writing)return queue;
    writing=true;
    queue=queue.catch(()=>{}).then(async()=>{
      while(pending){
      pending=false;
      if(!store)continue;
      const document={version:1,diagnosticVersion:2,droppedEntries,partialRuns:clone(partialRuns),legacyRetentionUnknown,entries:clone(entries)};
      let storageStage='write';
      try {
        await store.setJson({...RUNTIME_LOG_ADDRESS,value:document});
        storageStage='readback';
        const check=await store.tryGetJson(RUNTIME_LOG_ADDRESS);
        if(!check.found||!matchesStoredLog(check.value,document))throw Object.assign(new Error('log readback mismatch'),{details:{reason:'storage_mismatch',storageStage:'compare'}});
        persistence='saved';storageFailure=null;
      } catch(error) {persistence='failed';storageFailure=safeLogDetails({storageStage,...errorDiagnostics(error),storageArtifact:'runtime_log'});}
      notify();
      }
    }).finally(()=>{writing=false;});return queue;
  }
  function record({run,task,phase,level='info',details={}}) {
    const localRun=Number.isSafeInteger(run)&&run>=0?run:nextRun+1;
    nextRun=Math.max(nextRun,localRun);
    const resolvedPhase=Object.hasOwn(LOG_PHASES,phase)?phase:(level==='error'?'failed':'complete');
    const entry=safeEntry({id:++nextId,run:localRun+runOffset,task:Object.hasOwn(LOG_TASKS,task)?task:'operation',phase:resolvedPhase,level,details,at:now(),pluginVersion:PRODUCT_VERSION});
    if(!entry)return;
    entries.push(entry);entryBytes+=byteSize(entry)+1;trim();notify();
    // Keep every entry in memory; coalesce disk writes, not diagnostics.
    // Terminal states/export/flush force a verified write immediately.
    if(['complete','batch','failed','canceled','waiting','skipped'].includes(entry.phase))void persist();
    else if(timer===null){timer=setTimeout(()=>{timer=null;void persist();},1500);timer?.unref?.();}
  }
  return {
    load,record,async start(task,details={}){await load();const run=++nextRun;record({run,task,phase:'start',details});return run;},
    get state(){return {entries:clone(entries),persistence,limit:RUNTIME_LOG_LIMIT,byteLimit:RUNTIME_LOG_BYTES,droppedEntries,partialRuns:clone(partialRuns),legacyRetentionUnknown,storageFailure:clone(storageFailure)};},
    async flush(){try{await bounded(timer!==null?persist():queue);}catch(error){persistence='pending';storageFailure=safeLogDetails({...errorDiagnostics(error),storageStage:'write',storageArtifact:'runtime_log'});notify();}},
    async clear(){await load();if(!store)throw new Error('日志清空未通过保存确认，请重试');entries=[];entryBytes=2;droppedEntries=0;partialRuns=[];legacyRetentionUnknown=false;storageFailure=null;notify();await persist();if(persistence!=='saved')throw new Error('日志清空未通过保存确认，请重试');},
    async export({filter}={}){await load();
      // Drain already-queued error callbacks, not their storage promises. A
      // failed action immediately followed by export must include its error.
      await new Promise(resolve=>setTimeout(resolve,0));return snapshot(filter);},
  };
  /** A phone report needs the facts that locate a failure, not the full
   * diagnostic dump: stack frames and nested cause chains are what made even a
   * filtered export tens of thousands of characters long. `COMPACT_KEYS` is
   * hoisted into the factory scope below so `snapshot` can use it. */
  function compactEntry(entry){
    const details={};
    for(const key of COMPACT_KEYS)if(entry.details?.[key]!==undefined)details[key]=entry.details[key];
    if(entry.task==='persona')for(const key of PERSONA_COMPACT_RESPONSE_KEYS)if(entry.details?.[key]!==undefined)details[key]=entry.details[key];
    // Keep one concrete persona failure with bounded local coordinates. Other
    // valid causes remain counted and are available in the full safe export.
    Object.assign(details,safePersonaValidationDetails(entry.details,{compact:true}));
    // Native failures already identify the exact bridge operation. For other
    // failures retain one safe code location and one validation path instead of
    // removing the only clue (or exporting an entire repeated stack).
    if(details.hostOperations?.length){delete details.stackFrames;delete details.validationIssues;}
    else {if(details.stackFrames)details.stackFrames=details.stackFrames.slice(0,1);if(details.validationIssues)details.validationIssues=details.validationIssues.slice(0,1);}
    return {id:entry.id,task:entry.task,phase:entry.phase,level:entry.level,details};
  }
  function snapshot(filter){
    const wants=filter?{levels:Array.isArray(filter.levels)&&filter.levels.length?filter.levels:null,task:typeof filter.task==='string'&&filter.task?filter.task:null,limit:Number.isSafeInteger(filter.limit)&&filter.limit>0?filter.limit:null}:null;
    let selected=entries;
    if(wants&&(wants.levels||wants.task)){
      selected=[];
      for(const entry of entries){
        if(wants.levels&&!wants.levels.includes(entry.level))continue;
        if(wants.task&&entry.task!==wants.task)continue;
        selected.push(entry);
      }
    }
    // A phone report only needs the newest few records; older history stays
    // available through the unfiltered export.
    let truncated=false;
    if(wants?.limit&&selected.length>wants.limit){truncated=true;selected=selected.slice(-wants.limit);}
    const terminal=new Set(entries.filter(e=>['complete','failed','canceled','waiting','skipped'].includes(e.phase)).map(e=>e.run));
    const filtered=selected.length!==entries.length;
    // A filtered snapshot is meant to be read and copied on a phone, so the bulk
    // metadata (retention limits, limitation list, unfinished runs) is left to
    // the full export and only the failing records are returned.
    if(filtered)return {kind:'shiyi-runtime-log',version:1,diagnosticVersion:2,pluginVersion:PRODUCT_VERSION,exportedAt:now(),filtered:true,truncated,
      filter:{levels:wants.levels,task:wants.task,limit:wants.limit,compact:Boolean(filter.compact),total:entries.length,returned:selected.length},entries:clone(selected).map(filter.compact?compactEntry:entry=>entry)};
    return {kind:'shiyi-runtime-log',version:1,diagnosticVersion:2,pluginVersion:PRODUCT_VERSION,exportedAt:now(),persistence,pendingWrites:writing||pending||timer!==null,
      filtered:false,retention:{limit:RUNTIME_LOG_LIMIT,byteLimit:RUNTIME_LOG_BYTES,droppedEntries,partialRuns:clone(partialRuns),legacyRetentionUnknown,firstId:entries[0]?.id??null,lastId:entries.at(-1)?.id??null},unfinishedRuns:[...new Set(entries.filter(e=>e.phase==='start'&&!terminal.has(e.run)).map(e=>e.run))],storageFailure:clone(storageFailure),limitations:['不含请求正文；失败响应保留最多2048字符首尾原文，已遮蔽已知密钥和凭据字段。','宿主或服务未提供的错误原因无法还原。','未结束任务可能仍在运行或曾被强制退出；不能据此断定崩溃。','旧版本丢失的日志不能补录。','导出为当前内存快照，不等待写盘或正在运行的任务结束；pendingWrites 表示本机保存仍在进行。','运行中日志最多合并 1500ms 后写盘；强制退出可能丢失尚未写入的最后几条。'],entries:clone(selected)};
  }
}
