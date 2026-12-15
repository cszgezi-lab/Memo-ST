import { documentPartKey } from '../product-workspace.js';
import { mvuContext } from '../product-custom-modules.js';
import { sourceKey } from '../product-sources.js';
import { manualNoteKnowledge } from '../repository.js';
import { batchRecords, MEMORY_CATEGORIES, editedMemoryFields, hasDuplicateSummaryBatchRanges, consolidateSummaryBatches } from '../product-batches.js';
import { QUALITY_STORE_KEY, qualityStatus, qualityEntryCurrent, projectQualityRecords } from '../product-memory-quality.js';
import { RETROSPECTIVE_STORE_KEY, projectRetrospectiveRecords } from '../product-memory-retrospective.js';
import { retrospectiveEntries, retrospectiveState } from '../product-memory-retrospective-controller.js';
import { MERGE_STORE_KEY, mergeJobs, projectMergedCards, settleEventMerges } from '../product-event-merge.js';
import { memoryCards, memoryCardsAsync } from '../product-memory.js';
import { clone, sha256, makeId, stableStringify } from '../utils.js';
import { editKeepsakePatch } from '../character-journal.js';
import { normalizeTags } from '../product-dictionary.js';
import { factSubject, factKey, factValue } from '../product-person-profiles.js';
import { FOCUS_ARCHIVE_STORE_KEY, normalizeFocusArchive, projectFocusArchiveCards } from '../product-focus-archive.js';
import { STARRED_FLOORS_STORE_KEY, normalizeStarredFloor, normalizeStarredFloorList, extractStarFloorSnapshot } from '../product-starred-floors.js';
import { DIRECTORY_OVERRIDES_STORE_KEY, normalizeDirectoryOverrides } from '../memo2-directory.js';
import { extractCleanNarrativeText } from '../memo2-summary.js';

/** memory orchestration. Dependencies are limited by service-contracts.js. */
export function createMemoryService(appScope) {
const openingCards=new Map();
let starWriteChain=Promise.resolve();
async function migrateWorkspace(){
    if(await appScope.globalWorkspace.read('legacy-imported'))return;
    // Only the chat explicitly opened by the user is eligible. Never scan chats.
    if(!appScope.state.documents.length){
      const docs=await appScope.workspace.read('documents',[]);
      for(const doc of docs){
        for(let i=0;i<doc.chunks;i++)await appScope.globalWorkspace.write(documentPartKey(doc,i),await appScope.workspace.read(documentPartKey(doc,i)));
        await appScope.globalWorkspace.write(documentPartKey(doc,'analysis'),await appScope.workspace.read(documentPartKey(doc,'analysis'),[]));
      }
      appScope.state.documents=await appScope.globalWorkspace.write('documents',docs);
    }
    if(!appScope.state.history.length&&appScope.state.conversations.length===1&&appScope.state.conversationId==='main'){
      const list=await appScope.workspace.read('conversations',[{id:'main',title:'配置对话'}]);
      for(const item of list)await appScope.globalWorkspace.write(`assistant-${item.id}`,await appScope.workspace.read(`assistant-${item.id}`,[]));
      appScope.state.conversations=await appScope.globalWorkspace.write('conversations',list);
      const ui=await appScope.workspace.read('ui',{});appScope.state.conversationId=ui.conversationId??'main';appScope.state.draft=ui.draft??appScope.state.draft;
      appScope.state.history=await appScope.globalWorkspace.read(`assistant-${appScope.state.conversationId}`,[]);
      await appScope.globalWorkspace.write('ui',{conversationId:appScope.state.conversationId,draft:appScope.state.draft});
    }
    await appScope.globalWorkspace.write('legacy-imported',{at:Date.now()});
  }

async function refresh({savedOnly=false,recheckSources=false,boundOnly=false,summaryCommit=false,bookkeepingOnly=false,check:parentCheck,view:reusableView,openingBatchRows}={}) {
    parentCheck?.();
    if(appScope.tracking&&!boundOnly&&(!appScope.workspace?.isCurrent()||appScope.state.stale)){await appScope.followCurrentChat();parentCheck?.();if(!appScope.workspace?.isCurrent())throw Object.assign(new Error('当前没有可读取的聊天'),{code:'CHAT_REF_UNAVAILABLE'});return;}
    const mutationKey=appScope.memoryMutationKey(),mutation=appScope.memoryMutationGuards.get(mutationKey),mutationRevision=mutation?.revision;
    if(mutation?.pending.size)throw appScope.pendingMemoryMutation();
    appScope.recallBusy++; if(!summaryCommit&&!bookkeepingOnly)appScope.recallChanged();
    try {
    const token = appScope.epoch, bound = appScope.workspace,check=()=>{appScope.assertCurrent(token);parentCheck?.();};check();
    const view = await appScope.core.readMemoryView({check,forOpening:savedOnly,...(reusableView?{reuse:reusableView}:{})});check();
    if(bookkeepingOnly){
      await readBatches(view,{check});check();appScope.state.memoryControls=view.controls??{};appScope.state.summaryHold=view.controls?.automation?.summaryHold??null;
      if(appScope.memoryMutationKey()!==mutationKey||appScope.memoryMutationGuards.get(mutationKey)!==mutation||mutation&&(mutation.pending.size||mutation.revision!==mutationRevision))throw appScope.pendingMemoryMutation();
      if(mutation)appScope.memoryMutationGuards.delete(mutationKey);
      appScope.notify();return view;
    }
    const validity = savedOnly ? {validKeys:[],invalidKeys:[],unknownKeys:[],totalCount:null,readStats:{savedOnly:true}} : await appScope.core.sourceValidity(view.records ?? {},{includeMessages:true,reuseVerified:!recheckSources});
    check();
    const liveChat=mvuContext(appScope.host)?.chat;
    appScope.sourcePrefixVerified=!savedOnly&&(validity.totalCount===null&&!appScope.sourceEventRelevant('SOURCE_REFRESH')||Array.isArray(liveChat)&&liveChat.length===validity.totalCount&&!validity.invalidKeys.length&&!validity.unknownKeys.length&&(validity.messages??[]).every(m=>{
      return appScope.core.matchesLiveSource(m,liveChat[m.index]);
    }));
    if(validity.invalidKeys?.length||validity.unknownKeys?.length){
      appScope.runtimeLog.record({task:'background',phase:'reading',level:'warning',details:{stage:'prepare',...validity.readStats}});
    }
    const valid = new Set(validity.validKeys);
    const filtered = savedOnly ? view.records??{} : Object.fromEntries(Object.entries(view.records ?? {}).map(([key, records]) => [key, Array.isArray(records) ? records.filter(record => (record.sourceRefs ?? []).every(ref => valid.has(sourceKey(ref)))) : records]));
    const all=Object.values(view.records?.history??{}).flatMap(h=>MEMORY_CATEGORIES.flatMap(k=>h.categories?.[k]??[]));
    appScope.state.deletedRecords=[...new Map(all.filter(r=>view.controls?.deletedRecords?.[r.id]).map(r=>[r.id,r])).values()];
    appScope.state.rawRecords=filtered;appScope.state.memoryControls=view.controls??{};
    appScope.state.summaryHold=view.controls?.automation?.summaryHold??null;
    const [loadedQuality,loadedRetrospective,loadedMerges,loadedFocusArchives,loadedStarredFloors,loadedDirectoryOverrides]=await Promise.all([
      bound.read(QUALITY_STORE_KEY,{}),
      bound.read(RETROSPECTIVE_STORE_KEY,null),
      bound.read(MERGE_STORE_KEY,{}),
      bound.read(FOCUS_ARCHIVE_STORE_KEY,[]),
      bound.read(STARRED_FLOORS_STORE_KEY,[]),
      bound.read(DIRECTORY_OVERRIDES_STORE_KEY,{}),
    ]);check();
    appScope.state.focusArchives=Array.isArray(loadedFocusArchives)?loadedFocusArchives.map(normalizeFocusArchive):[];
    appScope.state.starredFloors=normalizeStarredFloorList(loadedStarredFloors);
    appScope.state.directoryOverrides=normalizeDirectoryOverrides(loadedDirectoryOverrides);
    appScope.qualitySaved=loadedQuality;
    appScope.state.records=projectQualityRecords(filtered,appScope.qualitySaved,view.controls,{copyUnchanged:false});
    appScope.state.quality=qualityStatus(filtered,appScope.qualitySaved,view.controls,appScope.state.records);
    appScope.retrospectiveSaved=loadedRetrospective;
    if(!appScope.retrospectiveOperation)appScope.state.memoryRetrospective=retrospectiveState(appScope.retrospectiveSaved,{records:appScope.state.records,controls:view.controls,dictionary:appScope.activeDictionary()});
    appScope.state.records=projectRetrospectiveRecords(appScope.state.records,retrospectiveEntries(appScope.retrospectiveSaved),view.controls,{dictionary:appScope.activeDictionary()});
    const qualityDeleted=Object.values(appScope.qualitySaved).filter(e=>qualityEntryCurrent(e,filtered)).flatMap(e=>(e.additions??[]).map(a=>a.record)).filter(r=>view.controls?.deletedRecords?.[r.id]);
    appScope.state.deletedRecords.push(...qualityDeleted);
    const settled=settleEventMerges(appScope.state.records,loadedMerges,{enabled:appScope.core.settings.autoMergeEnabled});
    if(settled.changed){await bound.write(MERGE_STORE_KEY,settled.decisions);check();}
    appScope.mergeDecisions=settled.decisions;
    appScope.state.merges=mergeJobs(appScope.state.records,appScope.mergeDecisions);
    try{await appScope.modules.sync();}catch(error){check();void appScope.reportError(error,{task:'background',stage:'background'});appScope.state.message='MVU 暂不可读，扩展区块没有使用旧值；可点击刷新重试';}
    const cardKey=view.openingKey&&!Object.keys(loadedQuality).length&&!loadedRetrospective
      ?stableStringify([view.openingKey,appScope.state.hidden]):null;
    const cachedCards=cardKey?openingCards.get(cardKey):null;
    const cards=cachedCards?clone(cachedCards):await memoryCardsAsync(appScope.state.records,{hidden:appScope.state.hidden,includeAwareness:true},{check});
    if(cardKey){
      openingCards.delete(cardKey);
      openingCards.set(cardKey,cachedCards??clone(cards));
      if(openingCards.size>2)openingCards.delete(openingCards.keys().next().value);
    }
    const focusCards=projectFocusArchiveCards(appScope.state.focusArchives);
    check();appScope.state.cards = [...focusCards, ...projectMergedCards(appScope.modules.cards(cards),appScope.state.records,appScope.mergeDecisions,appScope.state.merges)].filter(c=>!appScope.state.hidden.includes(c.id));
    await readBatches(view,{check,rows:openingBatchRows});check();
    if(summaryCommit&&!savedOnly){
      try{
        const pName=mvuContext(appScope.host)?.name1;
        await appScope.dynamicPersona?.syncAutoCastings?.({
          cards:appScope.state.cards,
          dictionary:appScope.activeDictionary(),
          playerName:typeof pName==='string'?pName.trim():'',
        });
      }catch{/* Non-fatal background role sync */}
      check();
    }
    // Publish a completed view atomically for sends. Pure additions do not
    // invalidate an in-flight recall of the preceding committed snapshot.
    // Replacements/deletions/knowledge changes still invalidate it immediately.
    const nextCards=new Map(appScope.state.cards.map(card=>[card.id,card]));
    const additive=summaryCommit&&appScope.committedRecall&&appScope.committedRecall.memoryCards.every(card=>stableStringify(card)===stableStringify(nextCards.get(card.id)));
    appScope.recallChanged({publicationOnly:Boolean(additive)});
    appScope.state.sourceStatus = {invalid:validity.invalidKeys.length,unknown:validity.unknownKeys.length,pending:savedOnly};
    appScope.autoInvalidSources=new Set([...validity.invalidKeys,...validity.unknownKeys]);
    const docs = await appScope.globalWorkspace.read('documents', []);check();
    appScope.state.documents = docs;
    if(!savedOnly){await appScope.warmRecall();check();}
    if(appScope.memoryMutationKey()!==mutationKey||appScope.memoryMutationGuards.get(mutationKey)!==mutation||mutation&&(mutation.pending.size||mutation.revision!==mutationRevision))throw appScope.pendingMemoryMutation();
    if(mutation)appScope.memoryMutationGuards.delete(mutationKey);
    appScope.committedRecall=appScope.captureRecallSnapshot();
    appScope.rememberModuleSources();
    appScope.notify(); return view;
    } finally { appScope.recallBusy--; }
  }

async function syncModulesQuietly(){
    if(!appScope.workspace?.isCurrent()||appScope.state.stale||!appScope.state.modules.some(m=>m.mode==='mvu'&&m.enabled&&!m.archived))return;
    const token=appScope.epoch,version=appScope.cancelVersion,bound=appScope.workspace,current=()=>!appScope.disposed&&token===appScope.epoch&&version===appScope.cancelVersion&&appScope.workspace===bound&&bound.isCurrent();
    try{const different=await appScope.modules.sync();if(!current()||!different)return;appScope.state.cards=projectMergedCards(appScope.modules.cards(memoryCards(appScope.state.records,{hidden:appScope.state.hidden,includeAwareness:true})),appScope.state.records,appScope.mergeDecisions).filter(c=>!appScope.state.hidden.includes(c.id));appScope.recallChanged();appScope.notify();}
    catch(error){if(!current())return;void appScope.reportError(error,{task:'background',stage:'background'});appScope.state.cards=appScope.state.cards.filter(c=>!c.readonly);appScope.recallChanged();appScope.setMessage('MVU 读取未完成，旧变量未注入；请重新加载当前聊天或刷新变量');}
  }

async function normalizeBatchRanges(rows){
    const list=rows??await appScope.workspace.read('summary-batches',[]);
    if(!hasDuplicateSummaryBatchRanges(list))return list;
    const view=await appScope.core.readMemoryView();
    const consolidated=consolidateSummaryBatches(list,view.controls?.operations);
    if(!consolidated.removed)return list;
    // Save a recovery copy before hiding duplicate generations. A failed write
    // leaves the old batch list available so normalization can safely retry.
    if(!await appScope.workspace.read('summary-batches-before-range-dedup-v1'))await appScope.workspace.write('summary-batches-before-range-dedup-v1',list);
    if(Object.keys(consolidated.retire).length)await appScope.core.updateMemoryControls({operations:consolidated.retire});
    return appScope.workspace.write('summary-batches',consolidated.rows);
  }

async function readBatches(view,{check:parentCheck,rows}={}){
    const token=appScope.epoch,bound=appScope.workspace,check=()=>{appScope.assertCurrent(token);parentCheck?.();};check();
    let list=rows??await bound.read('summary-batches',[]);check();
    const known=new Set(list.flatMap(b=>[b.operationId,b.previousOperation,...(b.attempts??[])]));
    const parents=[...new Set((view.records?.history??[]).map(h=>h.operationId?.split('/child-')[0]).filter(id=>id?.startsWith('product-summary_')&&!known.has(id)))];
    const legacy=parents.map((operationId,i)=>{
      const records=batchRecords(view.records?.history,operationId),indices=Object.values(records).flatMap(rows=>rows.flatMap(r=>[r.floorIndex,...(r.sourceRefs??[]).map(ref=>{const match=/^message:(\d+):/.exec(ref.sourceId);return match?Number(match[1]):null;})])).filter(Number.isInteger);
      return {id:makeId('legacy-batch'),number:list.length+i+1,operationId,startIndex:indices.length?Math.min(...indices):null,endIndex:indices.length?Math.max(...indices):null,status:'saved',legacy:true,attempts:[],focus:''};
    });
    if(legacy.length)list=await bound.write('summary-batches',[...list,...legacy]);
    check();
    appScope.state.batches=list.map(item=>{
      const mode=view.controls?.operations?.[item.operationId];
      const records=batchRecords(view.records?.history,item.operationId);
      const scheduled=item.status==='queued'&&item.freshStart;
      const cutoff=view.controls?.automation?.summaryHold;
      const abandonedTail=Boolean(cutoff&&item.replacement&&cutoff.id===item.replacement.id&&item.endIndex>cutoff.endIndex);
      const running=appScope.activeSummaryBatchId===item.id;
      const status=abandonedTail?'deleted':scheduled?'queued':mode==='active'?'saved':mode==='deleted'?'deleted':item.status==='running'&&!running?'interrupted':item.status;
      return {...item,status,...(!scheduled&&mode==='active'?{error:null,savedOperationId:item.operationId}:{}),records,counts:Object.fromEntries(MEMORY_CATEGORIES.map(k=>[k,records[k].length]))};
    });
    if(view.controls?.automation?.summaryHold){
      appScope.state.summaryHold=view.controls.automation.summaryHold;
      if(appScope.state.summaryHold.reason!=='batch_deleted')appScope.state.autoStartFloor=appScope.state.summaryHold.endIndex+1;
      appScope.state.savedThrough=Math.max(-1,...appScope.state.batches.filter(b=>b.status==='saved').map(b=>b.endIndex).filter(Number.isInteger));
    }
    // Reconcile UI bookkeeping against the committed view after a restart.
    // This never activates pending content or changes memory evidence.
    const recovered=appScope.state.batches.filter(b=>list.some(old=>old.id===b.id&&(b.status==='saved'&&(old.status!=='saved'||old.savedOperationId!==b.operationId||old.error)||b.status==='deleted'&&old.status!=='deleted'||b.status==='interrupted'&&old.status==='running')));
    if(recovered.length){
      await bound.update('summary-batches',rows=>rows.map(row=>{
        check();
        const valid=recovered.find(b=>b.id===row.id&&b.operationId===row.operationId);
        return valid?{...row,status:valid.status,...(valid.status==='saved'?{savedOperationId:valid.operationId,error:null}:{})}:row;
      }),[]).catch(()=>{});check();
      appScope.state.savedThrough=Math.max(appScope.state.savedThrough,...recovered.filter(b=>b.status==='saved').map(b=>b.endIndex).filter(Number.isInteger));
    }
  }

async function deleteRecord(id){
    return deleteRecords([id]);
  }

function prepareRecordDeletion(selected,keepsakes,{originalParts=false}={}){
    if(!Array.isArray(selected)||!Array.isArray(keepsakes)||!selected.length&&!keepsakes.length||selected.some(id=>!appScope.state.cards.some(c=>c.id===id)))throw new Error('记忆不存在');
    const ids=[...new Set(selected.flatMap(id=>appScope.state.cards.find(c=>c.id===id).mergedIds??[id]))];
    const edits={},seen=new Set();
    for(const row of [...keepsakes].sort((a,b)=>(b.index??0)-(a.index??0))){
      const record=originalParts?appScope.keepsakeSourceCard(row?.recordId):appScope.state.cards.find(c=>c.id===row?.recordId),key=JSON.stringify([row?.kind,row?.recordId,row?.index]);
      if(!record||sha256(record)!==row.expected)throw new Error('原记录已变化，请刷新人物页后重试');
      if(record.mergedIds?.length)throw new Error('请先撤销事件合并，再移除其中的台词或心迹');
      if(seen.has(key)||ids.includes(record.id))continue;seen.add(key);
      edits[record.id]={...edits[record.id],...editKeepsakePatch({...record,...edits[record.id]},{...row,remove:true})};
    }
    return {ids,edits};
  }

async function deletePerson(input){
    appScope.assertCurrent();
    if(appScope.state.stale)throw appScope.personDeleteFailure('person_delete_stale');
    if(appScope.active||appScope.personaLaunch||appScope.dynamicPersona.state.busy||appScope.retrospectiveOperation)throw appScope.personDeleteFailure('person_delete_busy');
    if(!input||!Array.isArray(input.records)||!Array.isArray(input.keepsakes)||!Array.isArray(input.profiles)||!input.records.length&&!input.keepsakes.length&&!input.profiles.length)throw appScope.personDeleteFailure('person_delete_missing');
    const token=appScope.epoch;
    return appScope.reservePersonaCommand(async()=>{
      const op=appScope.begin();let memoryAttempted=false;
      const prepare=()=>{
        op.check();if(input.scopeKey!==JSON.stringify((appScope.core.readViewState?.()??appScope.core.state).scope))throw appScope.personDeleteFailure('person_delete_stale');
        for(const row of input.records){const card=appScope.state.cards.find(c=>c.id===row?.id);if(!card||sha256(card)!==row.expected)throw appScope.personDeleteFailure('person_delete_stale');}
        if(!input.records.length&&!input.keepsakes.length)return {ids:[],edits:{}};
        try{return prepareRecordDeletion(input.records.map(r=>r.id),input.keepsakes,{originalParts:true});}
        catch(error){throw appScope.personDeleteFailure('person_delete_stale',error);}
      };
      const commitRelated=async()=>{
        const prepared=prepare();if(!prepared.ids.length&&!Object.keys(prepared.edits).length)return;
        const view=await appScope.core.readMemoryView();op.check();const checked=prepare();
        for(const id of Object.keys(checked.edits))checked.edits[id]={...view.controls?.edits?.[id],...checked.edits[id]};
        memoryAttempted=true;
        await appScope.core.updateMemoryControls({deletedRecords:Object.fromEntries(checked.ids.map(id=>[id,true])),edits:checked.edits});op.check();
      };
      try{
        appScope.assertCurrent(token);prepare();
        if(input.profiles.length)await appScope.dynamicPersona.deleteProfiles(input.profiles,{checkRelated:prepare,commitRelated});
        else await commitRelated();
        op.check();await refresh();op.check();
        const message='人物关联记忆已移入回收站，动态档案保留旧版；共享事件、其他人物台词和聊天原文保留。';
        appScope.setMessage(message);return {message,level:'success'};
      }catch(error){
        if(memoryAttempted||error?.details?.reason==='person_delete_partial'){
          // A storage readback can fail after a real write. Reconcile this chat's
          // actual saved state; if it cannot be read, do not keep injecting a stale view.
          if(appScope.epoch===token&&op.workspace.isCurrent()){
            try{op.check();if(input.profiles.length)await appScope.dynamicPersona.reconcileSaved();op.check();await refresh();op.check();}
            catch{if(appScope.epoch===token&&op.workspace.isCurrent()){appScope.state.stale=true;appScope.recallChanged({clear:true});appScope.notify();}}
          }
          throw appScope.personDeleteFailure('person_delete_partial',error);
        }
        if(error?.code==='PERSISTENCE_ERROR')throw appScope.personDeleteFailure('person_delete_storage',error);
        throw error;
      }finally{op.finish();}
    });
  }

const patchListeners = new Set();

function subscribeMemoryPatch(listener) {
  patchListeners.add(listener);
  return () => patchListeners.delete(listener);
}

function patchRecords(records, controls, added, restored, ids) {
  const next = { ...records };
  const eventRefs = r => [r.eventRef, ...(r.eventRefs ?? [])].filter(Boolean);
  for (const key of MEMORY_CATEGORIES) {
    const rows = records?.[key] ?? [];
    const changes = [...(added?.[key] ?? []), ...(restored?.[key] ?? [])];
    const changed = r => ids.has(r.id) || (key === 'awarenessChanges' && eventRefs(r).some(id => ids.has(id)));
    if (!changes.length && !rows.some(changed)) continue;
    const projected = [];
    const sources = key === 'awarenessChanges' ? new Map((records?.events ?? []).filter(r=>ids.has(r.id)).map(r=>[r.id,r])) : null;
    for (const row of [...rows, ...changes]) {
      if (controls.deletedRecords?.[row.id] || (key === 'awarenessChanges' && eventRefs(row).some(id => controls.deletedRecords?.[id]))) continue;
      const edit = controls.edits?.[row.id];
      if (edit && ids.has(row.id)) projected.push({ ...row, ...edit, epistemicStatus:'user_asserted' });
      else if (sources?.has(row.eventRef)) projected.push(manualNoteKnowledge(row,sources.get(row.eventRef),controls));
      else projected.push(row);
    }
    next[key] = projected;
  }
  return next;
}

function publishMemory({ added = {}, patch = {}, restored = {}, focusArchives, ids = [] }) {
  const state = appScope.state;
  const controls = { ...state.memoryControls };
  for (const key of ['edits','deletedRecords']) controls[key] = { ...controls[key], ...patch[key] };
  const changed = new Set([...ids, ...Object.keys(patch.edits ?? {}), ...Object.keys(patch.deletedRecords ?? {}),
    ...Object.values(added).flat().map(r => r.id), ...Object.values(restored).flat().map(r => r.id)]);
  const deleted = [...(state.deletedRecords ?? [])].filter(r => controls.deletedRecords[r.id]);
  for (const category of MEMORY_CATEGORIES) for (const row of state.records?.[category] ?? []) {
    if (patch.deletedRecords?.[row.id]) deleted.push({ ...row, category });
  }
  const raw = patchRecords(state.rawRecords ?? state.records, controls, added, restored, changed);
  const projected = patchRecords(state.records, controls, added, restored, changed);
  const hidden = state.hidden ?? [];
  const linked = row => changed.has(row.id) || [row.eventRef, row.eventId, row.completionOf, row.correctionOf, row.supersedes, ...(row.eventRefs ?? [])].some(id => changed.has(id));
  const affected = new Set();
  for (const key of MEMORY_CATEGORIES) {
    for (const row of [...(state.records?.[key] ?? []), ...(projected[key] ?? [])]) if (linked(row)) affected.add(key);
  }
  if (['events','awarenessChanges','summaryView','commitmentChanges'].some(c => affected.has(c))) {
    for (const k of ['events','awarenessChanges','summaryView','commitmentChanges']) affected.add(k);
  }
  const subset = Object.fromEntries([...affected].map(key => [key, projected[key] ?? []]));
  const localCards = memoryCards(subset, { hidden, includeAwareness:true });
  const merged = affected.has('events') ? projectMergedCards(localCards, projected, appScope.mergeDecisions, state.merges) : localCards;
  const byId = new Map(merged.filter(c=>!hidden.includes(c.id)).map(c=>[c.id,c]));
  const cards = [];
  const archives = focusArchives ?? state.focusArchives ?? [];
  const previous = state.cards ?? [];
  for (const card of previous) {
    if (card.isFocusArchive) continue;
    if (card.customModuleId || card.readonly || !affected.has(card.category)) {
      cards.push(card);
      byId.delete(card.id);
      continue;
    }
    const replacement = byId.get(card.id);
    if (replacement) cards.push(changed.has(card.id) || linked(card) || stableStringify(card)!==stableStringify(replacement) ? replacement : card);
    byId.delete(card.id);
  }
  for (const card of byId.values()) if (!card.customModuleId && !card.readonly) cards.push(card);
  state.rawRecords = raw;
  state.records = projected;
  state.deletedRecords = deleted;
  state.memoryControls = controls;
  state.focusArchives = archives;
  state.cards = [...projectFocusArchiveCards(archives).filter(c=>!hidden.includes(c.id)), ...cards];
  if (state.batches?.length) state.batches = state.batches.map(batch => {
    if (!Object.values(batch.records ?? {}).some(rows => rows.some(r => changed.has(r.id)))) return batch;
    const records = patchRecords(batch.records, controls, {}, {}, changed);
    return { ...batch, records, counts:Object.fromEntries(MEMORY_CATEGORIES.map(k => [k, records[k]?.length ?? 0])) };
  });
  appScope.recallChanged({clear:true, deferVectors:true});
  appScope.committedRecall = appScope.captureRecallSnapshot();
  const categories = new Set();
  for (const list of [previous,state.cards]) for (const card of list) if (linked(card)) categories.add(card.category);
  if (focusArchives || categories.has('awarenessChanges')) categories.add('events');
  for (const listener of patchListeners) {
    try { listener({ids:[...changed], categories:[...categories], revision:appScope.committedRecall?.revision}); }
    catch (error) { void appScope.reportError(error,{task:'operation',stage:'display'}); }
  }
  return [...changed];
}

async function writeMemory(task) {
  appScope.assertCurrent();
  if (appScope.state.stale || appScope.active || appScope.retrospectiveOperation || appScope.recallBusy) throw new Error('请等当前任务完成后再保存');
  const op = appScope.begin();
  appScope.recallBusy++;
  try {
    const change = await task(op.check);
    op.check();
    const ids = publishMemory(change);
    return { status:'saved', ids, id:change.result?.eventId ?? ids[0] };
  } catch (error) {
    if (op.token === appScope.epoch && (error.code === 'PERSISTENCE_ERROR' || error.code === 'CANCELED')) {
      appScope.recallChanged({clear:true, deferVectors:true});
      appScope.state.stale = true;
    }
    throw error;
  } finally {
    appScope.recallBusy--;
    op.finish({silent:true});
  }
}

function memoryEdits(edits) {
  const controls = appScope.state.memoryControls ?? {};
  return Object.fromEntries(Object.entries(edits ?? {}).map(([id, edit]) => [id, {
    ...controls.edits?.[id], ...edit, user_authored:true, author:'user_authored', protected:true, editedAt:new Date().toISOString(),
  }]));
}

function changeMemory({ edits = {}, deletedRecords = {} }, restored) {
  return writeMemory(async check => {
    const patch = { edits:memoryEdits(edits), deletedRecords };
    await appScope.core.updateMemoryControls(patch,{check});
    return { patch, restored };
  });
}

function rememberMemory(text, people = '', options = {}) {
  return writeMemory(async () => {
    const patch = options.controlsPatch ? { ...options.controlsPatch, edits:memoryEdits(options.controlsPatch.edits) } : undefined;
    const observedTick = Math.max(0, Number(appScope.state.savedThrough) || 0);
    const result = await appScope.core.remember(text,{ ...options, people, controlsPatch:patch, observedTick });
    return { result, added:result.added, patch };
  });
}

function quickAddMemory(input = {}) {
  const category = ({event:'events',thread:'commitmentChanges',fact:'entityFactChanges',keepsake:'entityFactChanges',relationship:'relationshipChanges'})[input.kind];
  if (!category || typeof category !== 'string') throw new Error('请选择记忆类型');
  const subject = String(input.subject ?? '').trim(), target = String(input.target ?? '').trim();
  const people = String(input.people ?? subject).trim();
  const field = input.kind === 'keepsake' ? '随身物品' : String(input.field ?? '').trim();
  const title = String(input.title ?? '').trim();
  if ([subject,target,field,title].some(s => s.length > 160)) throw new Error('名称最多 160 字');
  if (input.kind === 'fact' && !field) throw new Error('请填写属性名称');
  return rememberMemory(input.text,people,{category,subject:category==='events'?'':subject,target,field,title,keepsake:input.kind==='keepsake'});
}

async function deleteRecords(selected,{keepsakes=[]}={}){
    const {ids,edits}=prepareRecordDeletion(selected,keepsakes);
    return changeMemory({deletedRecords:Object.fromEntries(ids.map(key=>[key,true])),edits});
  }

async function restoreRecord(id) {
  const row = appScope.state.deletedRecords?.find(r=>r.id===id);
  if (!row) throw new Error('找不到这条记忆');
  return writeMemory(async check => {
    const patch = {deletedRecords:{[id]:false}};
    const saved = await appScope.core.updateMemoryControls(patch,{check,returnView:true});
    const restored = {};
    for (const key of MEMORY_CATEGORIES) {
      const rows = (saved?.memoryView?.records?.[key] ?? []).filter(r => (r.id===id || (key==='awarenessChanges' && r.eventRef===id)) && !(r.sourceRefs??[]).some(ref=>appScope.autoInvalidSources?.has(sourceKey(ref))));
      if (rows.length) restored[key]=rows;
    }
    if (!saved?.memoryView && row.category) restored[row.category]=[row];
    return { patch, restored };
  });
}

async function editRecord(id,text,metadata={}){
    appScope.assertCurrent();if(appScope.active)throw new Error('请先停止总结');
    const record=appScope.state.cards.find(c=>c.id===id);if(!record)throw new Error('记忆不存在');
    if(record.mergedIds?.length)throw new Error('这是合并视图，请先在记录 → 事件合并中撤销合并，再修改对应原记录。');
    const patch=editedMemoryFields(record.category,record,text);
    if (record.category==='awarenessChanges') Object.assign(patch,{description:text.trim(),recallSummary:null});
    if(record.category==='entityFactChanges'&&!record.customModuleId){
      for(const [name,aliases]of [['entity',['entity','entityId']],['field',['field','key']]])if(Object.hasOwn(metadata,name)){
        if(typeof metadata[name]!=='string'||!metadata[name].trim()||metadata[name].length>160)throw new Error('人物和属性名称需要 1–160 字');
        for(const key of aliases)patch[key]=metadata[name].trim();
      }
      if(metadata.field&&metadata.field!==(record.field??record.key))patch.fieldLabel=null;
      if(metadata.valueFormat==='json'){
        let value;try{value=JSON.parse(text);}catch{throw new Error('属性内容不是有效的 JSON，请检查格式');}
        Object.assign(patch,{to:value,value,newValue:value});
      }
      // Derived aliases must not survive a manual identity/value rewrite.
      patch.entities=[];patch.recallSummary=null;patch.description=text.trim();
    }
    for(const name of ['title','recallSummary'])if(Object.hasOwn(metadata,name)){if(typeof metadata[name]!=='string'||metadata[name].length>(name==='title'?160:2000))throw new Error('标题或召回速览过长');patch[name]=metadata[name].trim()||null;}
    if(Object.hasOwn(metadata,'tags'))patch.tags=normalizeTags(metadata.tags);
    if (metadata.expected && sha256(record) !== metadata.expected) throw new Error('这条记忆已更新，请重新打开');
    if (record.category === 'commitmentChanges') {
      if (metadata.title) patch.threadTitle = metadata.title.trim();
      if (record.mutable_progress) patch.mutable_progress={...(typeof record.mutable_progress==='object'?record.mutable_progress:{}),delta:text.trim()};
    }
    if (record.category === 'relationshipChanges') patch.stage = text.trim();
    if (record.category === 'events' && record.evolutionSteps?.length) patch.evolutionSteps=[text.trim()];
    return changeMemory({edits:{[id]:patch}});
  }

async function editPersonProfile(subject,rows){
    appScope.assertCurrent();if(appScope.active)throw new Error('请先停止总结');
    if(!Array.isArray(rows)||!rows.length||rows.length>200)throw new Error('人物档案需要 1–200 项属性');
    const edits={},deletedRecords={},added=[],seen=new Set();
    for(const row of rows){
      if(typeof row.field!=='string'||!row.field.trim()||row.field.length>160)throw new Error('属性名称需要 1–160 字');
      if(typeof row.text!=='string'||row.text.length>12000)throw new Error('每项属性内容不能超过 12000 字');
      let value=row.text;if(row.format==='json'){try{value=JSON.parse(row.text);}catch{throw new Error(`“${row.field}”不是有效 JSON`);}}
      if(row.id){
        const record=appScope.state.cards.find(c=>c.id===row.id&&c.category==='entityFactChanges'&&!c.customModuleId&&factSubject(c)===subject);
        if(!record||seen.has(row.id))throw new Error('人物属性已变化，请重新打开档案');seen.add(row.id);
        if(row.expected!==sha256(record))throw new Error('人物属性已被更新，请重新打开档案后修改');
        if(row.remove){deletedRecords[row.id]=true;continue;}
        if(factKey(record)===row.field.trim()&&stableStringify(factValue(record))===stableStringify(value))continue;
        edits[row.id]={...editedMemoryFields('entityFactChanges',record,row.text),description:row.text.trim(),field:row.field.trim(),key:row.field.trim(),fieldLabel:null,to:value,value,newValue:value,title:null,recallSummary:null,entities:[]};
      }else if(!row.remove){if(!row.text.trim())throw new Error('新增属性内容不能为空');added.push({field:row.field.trim(),value});}
    }
    const controlsPatch={edits,deletedRecords};
    if (added.length) return rememberMemory('用户编辑人物档案','',{category:'entityFactChanges',subject,profileFacts:added,controlsPatch});
    return changeMemory(controlsPatch);
  }

async function saveCharacterKeepsake(input){
    appScope.assertCurrent();if(appScope.active)throw new Error('请先停止总结');
    if(!input||typeof input!=='object'||input.origins!==undefined&&(!Array.isArray(input.origins)||!input.origins.length||input.origins.length>10000))throw new Error('角色记录的编辑来源无效，请重新打开');
    const edits={},rows=input.origins?.length?input.origins:[input];
    for(const row of [...rows].sort((a,b)=>(b.index??0)-(a.index??0))){
      const record=appScope.keepsakeSourceCard(row.recordId);
      if(!record||sha256(record)!==row.expected)throw new Error('原记录已变化，请重新打开后修改');
      if(record.mergedIds?.length)throw new Error('请先在事件合并中撤销合并，再修改原记录的台词');
      edits[record.id]={...edits[record.id],...editKeepsakePatch({...record,...edits[record.id]},{...input,index:row.index})};
    }
    return changeMemory({edits});
  }

async function hideRecord(id){appScope.assertCurrent();const ids=appScope.state.cards.find(c=>c.id===id)?.mergedIds??[id];appScope.recallBusy++;appScope.recallChanged();try{appScope.state.hidden=await appScope.workspace.update('hidden',list=>[...new Set([...list,...ids])],[]);await refresh();}finally{appScope.recallBusy--;}}

async function restoreHidden(){appScope.assertCurrent();appScope.state.hidden=await appScope.workspace.write('hidden',[]);await refresh();}
async function saveFocusArchive(input){
    appScope.assertCurrent();
    const token=appScope.epoch;
    const item=normalizeFocusArchive(input);
    const list=await appScope.workspace.update(FOCUS_ARCHIVE_STORE_KEY,rows=>{
      const arr=Array.isArray(rows)?rows.map(normalizeFocusArchive):[];
      const idx=arr.findIndex(x=>x.id===item.id);
      if(idx>=0)arr[idx]={...arr[idx],...item,updatedAt:Date.now()};
      else arr.unshift(item);
      return arr;
    },[]);
    appScope.assertCurrent(token);
    publishMemory({focusArchives:list,ids:[item.id]});
    return item;
  }


async function editFocusArchive(id,patch={}){
    appScope.assertCurrent();
    const existing=(appScope.state.focusArchives??[]).find(x=>x.id===id);
    if(!existing)throw new Error('找不到这条重点事件');
    return saveFocusArchive({...existing,...patch,id,createdAt:existing.createdAt,updatedAt:Date.now()});
  }

async function deleteFocusArchive(id){
    appScope.assertCurrent();
    const token=appScope.epoch;
    const list=await appScope.workspace.update(FOCUS_ARCHIVE_STORE_KEY,rows=>(Array.isArray(rows)?rows:[]).filter(x=>x.id!==id),[]);
    appScope.assertCurrent(token);
    publishMemory({focusArchives:list,ids:[id]});
    return {deleted:id};
  }


async function togglePinFocusArchive(id){
    appScope.assertCurrent();
    const existing=(appScope.state.focusArchives??[]).find(x=>x.id===id);
    if(!existing)throw new Error('找不到这条重点事件');
    return saveFocusArchive({...existing,pinned:!existing.pinned,updatedAt:Date.now()});
  }

async function updateThreadStatus(id,state){
    appScope.assertCurrent();
    if(!['accepted','in_progress','completed','canceled'].includes(state))throw new Error('无效的伏笔状态');
    const card=appScope.state.cards.find(c=>c.id===id&&c.category==='commitmentChanges');
    if(!card)throw new Error('找不到这条长期伏笔');
    const delta=card.mutable_progress && typeof card.mutable_progress === 'object' ? {mutable_progress:{...card.mutable_progress,status:state}} : {};
    return changeMemory({edits:{[id]:{state,...delta}}});
  }

async function toggleStarFloor(input={}){
    appScope.assertCurrent();
    const floorIndex=Number(input?.floorIndex);
    if(!Number.isInteger(floorIndex)||floorIndex<0)throw new Error('请提供有效的楼层号（≥ 0）');
    if(!appScope.workspace?.isCurrent()){
      await appScope.followCurrentChat();
      appScope.assertCurrent();
      if(!appScope.workspace?.isCurrent())throw new Error('当前没有可读取的聊天');
    }
    const bound=appScope.workspace,token=appScope.epoch;
    const current=normalizeStarredFloorList(appScope.state.starredFloors??[]);
    const existing=current.find(x=>x.floorIndex===floorIndex);
    const nextStarred=typeof input?.starred==='boolean'?input.starred:!existing;

    if(!nextStarred){
      const nextList=current.filter(x=>x.floorIndex!==floorIndex);
      appScope.state.starredFloors=nextList;
      appScope.recallChanged();
      appScope.notify();
      starWriteChain=starWriteChain.catch(()=>{}).then(async()=>{
        if(appScope.epoch!==token||appScope.workspace!==bound||!bound.isCurrent())return;
        await bound.write(STARRED_FLOORS_STORE_KEY,normalizeStarredFloorList(appScope.state.starredFloors??[]));
      });
      await starWriteChain;
      return {floorIndex,starred:false};
    }

    const settings=appScope.core.settings??{};
    const stripRpg=settings.autoStripRpgBlocks!==false;
    const narrativeExtraction=settings.narrativeExtraction??'';
    const extraExcludedTags=String(settings.excludedTags??'').split(/[,，\s]+/).filter(Boolean);
    const snapshot=input?.cachedText
      ? input
      : {
        ...extractStarFloorSnapshot({host:appScope.host,floorIndex,narrativeExtraction,stripRpg,extraExcludedTags}),
        ...input,
      };
    const entry=normalizeStarredFloor({
      ...existing,
      ...snapshot,
      floorIndex,
      createdAt:existing?.createdAt??Date.now(),
      updatedAt:Date.now(),
    });
    const nextList=normalizeStarredFloorList([...current.filter(x=>x.floorIndex!==floorIndex),entry]);
    // Immediate 0ms state update without rebuilding 2,500+ memory cards!
    appScope.state.starredFloors=nextList;
    appScope.recallChanged();
    appScope.notify();

    // If starred by floor number when the floor was already hidden/unmounted from live chat,
    // attempt a lightweight 2-floor independent read in the background to populate cachedText.
    const hydrateIfNeeded=async()=>{
      if(entry.cachedText||!appScope.core.readIndependentRange)return;
      try{
        const range=await appScope.core.readIndependentRange({startIndex:Math.max(0,floorIndex-1),endIndex:floorIndex});
        if(appScope.epoch!==token||appScope.workspace!==bound||!bound.isCurrent())return;
        const msg=(range.messages??[]).find(m=>m.index===floorIndex);
        if(!msg?.text)return;
        const prev=(range.messages??[]).find(m=>m.index===floorIndex-1);
        const cleanBody=extractCleanNarrativeText(msg,{narrativeExtraction,autoStripRpgBlocks:stripRpg,excludedTags:extraExcludedTags});
        const prevClean=prev?.text?extractCleanNarrativeText(prev,{narrativeExtraction,autoStripRpgBlocks:stripRpg,excludedTags:extraExcludedTags}):'';
        const prevWho=prev?.speaker||(prev?.role==='user'?'玩家':'前文');
        const contextBefore=prevClean?`【第${floorIndex-1}楼｜${prevWho}】：${prevClean.length>340?`…${prevClean.slice(-340)}`:prevClean}`.slice(0,400):'';
        const listNow=normalizeStarredFloorList(appScope.state.starredFloors??[]);
        const idxNow=listNow.findIndex(x=>x.floorIndex===floorIndex);
        if(idxNow>=0&&!listNow[idxNow].cachedText){
          listNow[idxNow]=normalizeStarredFloor({
            ...listNow[idxNow],
            sourceId:listNow[idxNow].sourceId||String(msg.id??''),
            hashPrefix:listNow[idxNow].hashPrefix||String(msg.hash??'').slice(0,16),
            speaker:listNow[idxNow].speaker||String(msg.speaker??''),
            role:listNow[idxNow].role||(msg.role==='user'?'user':'assistant'),
            cachedText:cleanBody.slice(0,4500),
            contextBefore,
            updatedAt:Date.now(),
          });
          appScope.state.starredFloors=listNow;
          appScope.notify();
        }
      }catch{/* optional background hydration */}
    };

    starWriteChain=starWriteChain.catch(()=>{}).then(async()=>{
      await hydrateIfNeeded();
      if(appScope.epoch!==token||appScope.workspace!==bound||!bound.isCurrent())return;
      await bound.write(STARRED_FLOORS_STORE_KEY,normalizeStarredFloorList(appScope.state.starredFloors??[]));
    });
    await starWriteChain;
    return {floorIndex,starred:true,entry:appScope.state.starredFloors.find(x=>x.floorIndex===floorIndex)??entry};
  }

async function markStarFloorsFocused(floorIndices=[],archiveId=null){
    if(!Array.isArray(floorIndices)||!floorIndices.length||!appScope.workspace?.isCurrent())return;
    const targetSet=new Set(floorIndices.map(Number).filter(Number.isInteger));
    if(!targetSet.size)return;
    const current=normalizeStarredFloorList(appScope.state.starredFloors??[]);
    let changed=false;
    const nextList=current.map(item=>{
      if(!targetSet.has(item.floorIndex)||item.focusedArchiveId===archiveId)return item;
      changed=true;
      return {...item,focusedArchiveId:archiveId,updatedAt:Date.now()};
    });
    if(!changed)return;
    appScope.state.starredFloors=nextList;
    const bound=appScope.workspace,token=appScope.epoch;
    starWriteChain=starWriteChain.catch(()=>{}).then(async()=>{
      if(appScope.epoch!==token||appScope.workspace!==bound||!bound.isCurrent())return;
      await bound.write(STARRED_FLOORS_STORE_KEY,normalizeStarredFloorList(appScope.state.starredFloors??[]));
    });
    await starWriteChain;
    appScope.notify();
  }

async function saveDirectoryOverride(id,patch={}){
    appScope.assertCurrent();
    const key=String(id??'').trim();
    if(!key)throw new Error('缺少速查条目 ID');
    if(!appScope.workspace?.isCurrent())throw new Error('请先打开聊天');
    const prev=appScope.state.directoryOverrides?.[key]??{};
    const merged=patch?.reset
      ? Object.fromEntries(Object.entries(appScope.state.directoryOverrides??{}).filter(([k])=>k!==key))
      : normalizeDirectoryOverrides({
        ...(appScope.state.directoryOverrides??{}),
        [key]:{...prev,...patch,updatedAt:Date.now()},
      });
    appScope.state.directoryOverrides=merged;
    await appScope.workspace.write(DIRECTORY_OVERRIDES_STORE_KEY,merged);
    appScope.recallChanged();
    appScope.setMessage(patch?.reset?'已恢复该条大事记速查默认内容':'大事记速查已更新，后续召回自动生效');
    return merged[key]??null;
  }
  return Object.freeze({ subscribeMemoryPatch, rememberMemory, quickAddMemory, migrateWorkspace, refresh, syncModulesQuietly, normalizeBatchRanges, readBatches, deleteRecord, deletePerson, deleteRecords, restoreRecord, editRecord, editPersonProfile, saveCharacterKeepsake, hideRecord, restoreHidden, saveFocusArchive, editFocusArchive, deleteFocusArchive, togglePinFocusArchive, updateThreadStatus, toggleStarFloor, markStarFloorsFocused, saveDirectoryOverride });
}
