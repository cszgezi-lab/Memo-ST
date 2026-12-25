import { clone, makeId } from './utils.js';
import { PRODUCT_VERSION } from './product-release.js';
import { recordTitle, sourceFloors } from './product-narrative.js';

export const INJECTION_LOG_LIMIT=30;
export const RECENT_RECALL_EXPORT_LIMIT=20;
const STORAGE='injection-log-v1',MAX_CHARS=500000;
const statuses=new Set(['prepared','empty','disabled','stale','unavailable','failed','changed','auxiliary']);
const num=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:0;
const measured=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
const querySource=v=>['chat_source','request_before_rules','request_user'].includes(v)?v:'unknown';
const requestStats=v=>({kind:['main','preview'].includes(v?.kind)?v.kind:'unknown',type:['normal','continue','swipe','regenerate','quiet'].includes(v?.type)?v.type:'unknown',triggerFloor:Number.isSafeInteger(v?.triggerFloor)&&v.triggerFloor>=0?v.triggerFloor:null,triggerRole:['user','assistant'].includes(v?.triggerRole)?v.triggerRole:null});
// The source floor is the verified player input, not a guessed future reply.
export function injectionRequestMetadata(payload,sceneMessages=[],query={}){
  const source=query.source==='chat_source'?sceneMessages.findLast(m=>m?.role==='user'&&String(m.text??'').trim()===query.intent):null;
  return requestStats({kind:payload?.dryRun===true||payload?.dry_run===true||payload?.previewOnly===true?'preview':'main',type:payload?.type??payload?.generationType,triggerFloor:source?.index,triggerRole:source?.role});
}
const preparationStats=v=>v&&typeof v==='object'?{...Object.fromEntries(['personaMs','syncMs','sourceMs','recallMs','totalMs','hiddenMs','visibilityChanges'].map(k=>[k,measured(v[k])])),visibilityStart:['visible','hidden'].includes(v.visibilityStart)?v.visibilityStart:'unknown',visibilityEnd:['visible','hidden'].includes(v.visibilityEnd)?v.visibilityEnd:'unknown'}:null;
const budgetStats=v=>v&&typeof v==='object'?{...Object.fromEntries(['ordinaryUnits','ordinaryLimit','currentUnits','contextOmitted','externalUnits'].map(k=>[k,measured(v[k])])),...(Object.hasOwn(v,'skillEvidenceUnits')?{skillEvidenceUnits:measured(v.skillEvidenceUnits)}:{})}:null;
const skillEvidenceStats=v=>({units:num(v?.units),budgetUnits:num(v?.budgetUnits),selectedCount:num(v?.selectedCount),candidatesExamined:num(v?.candidatesExamined),currentAttributesExamined:num(v?.currentAttributesExamined),omittedBudget:num(v?.omittedBudget),budgetInsufficient:v?.budgetInsufficient===true,extraModelCalls:num(v?.extraModelCalls),extraVectorCalls:num(v?.extraVectorCalls),extraIndexQueries:num(v?.extraIndexQueries)});
const str=(v,n)=>typeof v==='string'?v.slice(0,n):'';
const stage=v=>['passed','disabled','fallback','skipped'].includes(v)?v:'disabled';
const stageReason=v=>{
  if(v==='vector search timed out'||v==='timeout')return 'timeout';
  if(v==='shared deadline exceeded'||v==='shared_deadline')return 'shared_deadline';
  if(v==='background_pending')return 'background_pending';
  if(v==='cooldown')return 'cooldown';
  if(v==='auth_failed'||(typeof v==='string'&&(/\b(?:401|403|unauthorized|forbidden)\b|token is invalid|invalid api[ _-]?key/iu.test(v))))return 'auth_failed';
  if(v==='rate_limited'||(typeof v==='string'&&(/\b429\b|rate[ _-]?limit|too many requests/iu.test(v))))return 'rate_limited';
  if(v==='upstream_error')return 'upstream_error';
  if(v==='invalid_response'||v==='truncated_response'||v==='unknown_duplicate_or_invalid_score')return 'invalid_response';
  if(typeof v==='string'&&/^vector (adapter|result) (returned|is missing|has|contains)/.test(v))return 'invalid_response';
  return v?'other':null;
};
export const INJECTION_DETAIL_LABELS=Object.freeze({source_evidence_omitted:'原文限制片段放不下，整条省略，未退回可能漏条件的短摘要',source_evidence:'附带相关原文片段',full_character:'完整人物档案',current_field:'当前字段',excerpt:'相关正文片段',brief:'召回摘要',persona_budget:'人物预算上限暂缓',casual_mention_cap:'离场顺带提及字段限额',required_overflow:'必选字段超出人物预算',module_top_n:'同类能力字段上限'});
const array=v=>Array.isArray(v)?v:[];
const reasonAliasMap=Object.freeze({
  reunion_anchor:'重逢锚点',
  thread_origin:'伏笔起源',
  cast_link:'在场关联',
  epistemic_target:'信息差核对',
  thread_ref:'伏笔关联',
  origin:'首次出现',
  user_authored_exact:'手写备忘精确命中',
  RECENT_OVERFLOW:'近期溢出归档',
  原文细节补漏:'原文补充未覆盖的检索细节',
});
const reasons=new Set(['重点事件(置顶)','重点事件命中','重点标记事件','近期事件','阶段脉络','远期关联事件','重点精记(置顶)','重点精记命中','近期细节(热层)','近期概况(温层)','在场人物关系演变','进行中长期伏笔','远期多信号加权召回','★重点标记事件','起源锚点事件','多人事实锚点','人物重要对话','人物身份匹配','人物档案全量','当前属性','人物预算暂缓','关键词匹配','标签匹配','分类检索','直接匹配本轮问题的记录','语义匹配','人物精确匹配','相关候选','解释已注入知情的明确关联事件','同源约定的原始事件','多楼同源细节的完整事件','原文补充未覆盖的检索细节','分别覆盖本轮的问题','相关性过低','重排相关性过低','离场顺带提及限额','重逢锚点','伏笔起源','在场关联','信息差核对','伏笔关联','首次出现','手写备忘精确命中','近期溢出归档','关联专名','正文关联专名','归属概念共现','归属专名+概念']);
const normalizeDecisionReason=raw=>{
  const out=[];
  for(const part of String(raw??'').split('、')){
    const trimmed=part.trim();
    if(!trimmed)continue;
    const base=trimmed.split(/[:：]/u)[0].trim();
    const mapped=reasonAliasMap[trimmed]??reasonAliasMap[base]??(reasons.has(trimmed)?trimmed:reasons.has(base)?base:'');
    if(mapped&&!out.includes(mapped))out.push(mapped);
  }
  return out.join('、');
};
const scores=v=>Object.fromEntries(['keyword','vector','fusion','final'].map(k=>[k,typeof v?.[k]==='number'&&Number.isFinite(v[k])?v[k]:null]));
const personaStats=v=>v&&typeof v==='object'?{prepared:v.prepared===true,textKind:v.textKind==='inserted_messages_and_fragments'?v.textKind:'selected_materials',replaced:num(v.replaced),supplemental:num(v.supplemental),...(v.coverage?{coverage:Object.fromEntries(['replacedEntries','replacedFragments','restoredFragments','replacedCardFields','rejectedProfiles','owned','shared','unresolved'].map(k=>[k,num(v.coverage[k])]))}:{}),profiles:array(v.profiles).slice(0,100).map(p=>({id:str(p.id,160),name:str(p.name,120),through:num(p.through),chars:num(p.chars),mode:p.mode==='replacement'?'replacement':'supplement'}))}:null;
function storedEntry(e){
  if(!statuses.has(e?.status)||typeof e.id!=='string')return null;
  const safe=injectionEntry({id:str(e.id,160),at:num(e.at),status:e.status,persona:e.persona,query:e.query,text:e.text,budgetUnits:e.budgetUnits,elapsedMs:e.elapsedMs,role:e.role,position:e.position,result:{usedUnits:e.usedUnits,degraded:e.degraded,cards:array(e.selected).filter(c=>c&&typeof c==='object'),trace:{timings:e.timings,vector:{status:e.vector,reason:e.vectorReason,crossActorOmitted:e.vectorCrossActorOmitted},rerank:{status:e.rerank,reason:e.rerankReason},local:{count:e.localCandidates},dictionary:{matched:array(e.dictionary).map(name=>({name}))},tags:{lanes:array(e.tags).map(tag=>({tag}))},skillEvidence:e.skillEvidence,packing:{duplicates:e.duplicates,decisions:array(e.decisions).filter(d=>d&&typeof d==='object')}}}});
  return {...safe,request:requestStats(e.request),personaText:str(e.personaText,100000),personaTextTruncated:Boolean(e.personaTextTruncated),querySource:querySource(e.querySource),queryChars:measured(e.queryChars)??null,preparation:preparationStats(e.preparation),budget:budgetStats(e.budget),evidenceOmitted:Math.max(safe.evidenceOmitted,num(e.evidenceOmitted)),importantDialogues:{count:num(e.importantDialogues?.count),units:num(e.importantDialogues?.units)},quarantinedLinks:num(e.quarantinedLinks),knowledgeContext:knowledgeStats(e.knowledgeContext),eventPacket:packetStats(e.eventPacket),version:str(e.version,30),chars:num(e.chars),contentTruncated:Boolean(e.contentTruncated)||safe.contentTruncated,characters:characterStats(e.characters),selectedCount:num(e.selectedCount)||safe.selectedCount,memorySelected:num(e.memorySelected)};
}
const knowledgeStats=v=>({events:num(v?.events),units:num(v?.units),unresolved:num(v?.unresolved)});
const characterStats=v=>({full:v?.full===true,people:num(v?.people),records:num(v?.records),units:num(v?.units)});
const packetStats=v=>Object.fromEntries(['groups','groupedRecords','sharedLines','beforeChars','afterChars','savedChars'].map(k=>[k,num(v?.[k])]));
export function injectionEntry(input={}){
  const result=input.result??{},trace=result.trace??{};
  return {id:input.id??makeId('injection'),at:input.at??Date.now(),version:PRODUCT_VERSION,status:statuses.has(input.status)?input.status:'failed',request:requestStats(input.request),
    query:str(input.query,800),querySource:querySource(input.querySource),queryChars:typeof input.query==='string'?input.query.length:0,preparation:preparationStats(input.preparation),budget:budgetStats(trace.budget),text:str(input.text,100000),contentTruncated:typeof input.text==='string'&&input.text.length>100000,
    chars:typeof input.text==='string'?input.text.length:0,usedUnits:num(result.usedUnits),budgetUnits:num(input.budgetUnits),elapsedMs:num(input.elapsedMs),
    persona:personaStats(input.persona),personaText:str(input.persona?.text,100000),personaTextTruncated:typeof input.persona?.text==='string'&&input.persona.text.length>100000,
    characters:characterStats({full:trace.characters?.mode==='full',people:trace.characters?.people?.length,records:trace.characters?.records,units:trace.characters?.units}),selectedCount:array(result.cards).length,memorySelected:num(trace.packing?.memorySelected),
    role:['system','user'].includes(input.role)?input.role:null,position:['start','before_last'].includes(input.position)?input.position:null,
    sent:false,degraded:Boolean(result.degraded),selected:array(result.cards).slice(0,100).map(c=>({id:str(c.id,160),title:str(recordTitle(c),160),category:str(c.category,40),sourceFloors:sourceFloors({...c,sourceRefs:array(c.sourceRefs),sourceFloors:array(c.sourceFloors)}).slice(0,100)})),
    timings:{...Object.fromEntries(['localMs','vectorMs','rerankMs','recallMs'].map(k=>[k,num(trace.timings?.[k])])),...Object.fromEntries(['prepareMs','packingMs','backgroundWaitMs'].map(k=>[k,measured(trace.timings?.[k])]))},
    vector:stage(trace.vector?.status),vectorReason:stageReason(trace.vector?.reason),vectorCrossActorOmitted:num(trace.vector?.crossActorOmitted),rerank:stage(trace.rerank?.status),rerankReason:stageReason(trace.rerank?.reason),localCandidates:num(trace.local?.count),duplicates:num(trace.packing?.duplicates),
    eventPacket:packetStats(trace.packing?.eventPacket),
    ...(trace.skillEvidence?{skillEvidence:skillEvidenceStats(trace.skillEvidence)}:{}),
    importantDialogues:{count:num(trace.importantDialogues?.count),units:num(trace.importantDialogues?.units)},
    knowledgeContext:knowledgeStats({events:trace.knowledgeContext?.eventIds?.length,units:trace.knowledgeContext?.units,unresolved:trace.knowledgeContext?.unresolvedRecordIds?.length}),
    quarantinedLinks:num(trace.evidence?.quarantinedLinks),
    dictionary:(trace.dictionary?.matched??[]).slice(0,12).map(t=>str(t.name,80)),tags:(trace.tags?.lanes??[]).slice(0,12).map(t=>str(t.tag,40)),
    evidenceOmitted:num(trace.packing?.decisions?.filter(d=>d.detail==='source_evidence_omitted').length),
    decisions:(trace.packing?.decisions??[]).slice(0,200).map(d=>({id:str(d.id,160),title:str(d.title,160),status:['selected','duplicate','budget','limit','name_only','low_relevance'].includes(d.status)?d.status:'limit',reason:normalizeDecisionReason(d.reason),...(Object.hasOwn(INJECTION_DETAIL_LABELS,d.detail)?{detail:d.detail}:{}),scores:scores(d.scores)})),
  };
}
export function createInjectionLog({workspace,onChange=()=>{}}){
  let entries=[],persistence='not_loaded',queue=Promise.resolve(),writable=false;
  const notify=()=>{try{onChange();}catch{}};
  function trim(){entries=entries.slice(-INJECTION_LOG_LIMIT);while(entries.length>1&&JSON.stringify(entries).length>MAX_CHARS)entries.shift();}
  function persist(){const frozen=clone(entries);queue=queue.catch(()=>{}).then(async()=>{if(!writable)return;try{await workspace.write(STORAGE,{version:1,entries:frozen});persistence='saved';}catch{persistence='failed';}notify();});return queue;}
  return {
    async load(){try{const doc=await workspace.read(STORAGE,{version:1,entries:[]});if(doc?.version!==1||!Array.isArray(doc.entries))throw new Error('invalid');entries=doc.entries.slice(-INJECTION_LOG_LIMIT).map(storedEntry).filter(Boolean);trim();writable=true;persistence='ready';}catch{persistence='unavailable';}notify();},
    append(input){const entry=injectionEntry(input);entries.push(entry);trim();notify();void persist();return entry;},
    get state(){return {entries:clone(entries),persistence,limit:INJECTION_LOG_LIMIT};},
    async remove(id){entries=entries.filter(e=>e.id!==id);notify();await persist();if(!writable||persistence!=='saved')throw new Error('注入日志删除未通过保存确认');},
    async clear(){entries=[];notify();await persist();if(!writable||persistence!=='saved')throw new Error('注入日志清空未通过保存确认');},
    async export({includeContent=false}={}){await queue;return {kind:'shiyi-injection-log',version:1,pluginVersion:PRODUCT_VERSION,persistence,containsStoryContent:includeContent,entries:entries.map(e=>includeContent?clone(e):{id:e.id,at:e.at,version:e.version,status:e.status,sent:false,persona:e.persona?{replaced:e.persona.replaced,supplemental:e.persona.supplemental,...(e.persona.coverage?{coverage:clone(e.persona.coverage)}:{}),profiles:e.persona.profiles.map(({name,...p})=>p)}:null,chars:e.chars,usedUnits:e.usedUnits,budgetUnits:e.budgetUnits,elapsedMs:e.elapsedMs,degraded:e.degraded,querySource:e.querySource,queryChars:e.queryChars,preparation:e.preparation,budget:e.budget,timings:e.timings,vector:e.vector,vectorReason:e.vectorReason,vectorCrossActorOmitted:e.vectorCrossActorOmitted,rerank:e.rerank,rerankReason:e.rerankReason,localCandidates:e.localCandidates,selectedCount:e.selectedCount,evidenceOmitted:e.evidenceOmitted,characters:e.characters,memorySelected:e.memorySelected,duplicates:e.duplicates,knowledgeContext:e.knowledgeContext,importantDialogues:e.importantDialogues,eventPacket:e.eventPacket,...(e.skillEvidence?{skillEvidence:clone(e.skillEvidence)}:{}),quarantinedLinks:e.quarantinedLinks,dictionaryCount:e.dictionary.length,tagCount:e.tags.length})};},
    async exportRecentRecall(){
      await queue;
      const eligible=entries.filter(e=>(e.status==='prepared'||(['empty','disabled','failed'].includes(e.status)&&e.persona?.prepared===true))&&e.request?.kind!=='preview'),recent=eligible.slice(-RECENT_RECALL_EXPORT_LIMIT);
      return {kind:'memo-recent-recall',version:1,pluginVersion:PRODUCT_VERSION,persistence,containsStoryContent:true,sent:false,
        requestedCount:RECENT_RECALL_EXPORT_LIMIT,exportedCount:recent.length,order:'oldest_to_newest',characterUnit:'UTF-16 code units',
        retention:{entryLimit:INJECTION_LOG_LIMIT,serializedCharacterLimit:MAX_CHARS,bodyCharacterLimit:100000,retainedCount:entries.length,eligibleCount:eligible.length,excludedCount:entries.length-eligible.length,earlierHistoryComplete:false},
        notes:['仅含本聊天日志仍保留、已加入本地主请求的最近20次召回；不重跑召回或请求模型。','prepared表示已加入本地待发送请求，不证明服务器已收到；后续插件仍可能修改请求。','日志最多保留30次及约50万序列化字符，大记录可能提前淘汰旧项；被清理、关闭记录或从未记录的内容不能恢复。','text是当次加入的记忆正文。persona.textKind为inserted_messages_and_fragments时，personaText是实际加入的人设消息及替换片段；旧日志selected_materials仅为选用材料，不是净新增篇幅或完整宿主请求。','memoryKind区分记忆召回与仅人物注入；空记忆只在已有persona.prepared明确回执时收录。','旧日志没有触发楼层或请求类型时保留null/unknown；来源楼层取已存元数据，不由正文猜测。','contentTruncated/personaTextTruncated为true时仅有当时保存的前10万字符，导出不能补全。'],
        entries:recent.map(e=>({...clone(e),memoryKind:e.status==='prepared'?'memory_recall':'persona_only',storedChars:e.text.length,personaStoredChars:e.personaText.length,queryTruncated:e.queryChars===null?null:e.queryChars>e.query.length,sourceListTruncated:e.selectedCount>e.selected.length,bodyComplete:!e.contentTruncated,personaBodyComplete:!e.personaTextTruncated})),
      };
    },
    async flush(){await queue;},
  };
}
