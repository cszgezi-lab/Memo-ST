import {clone,sha256,sha256Async,stableStringify,makeId,yieldLocalWork} from './utils.js';
import {scopeKey,normalizeScope} from './contracts.js';
import {MemoryRepository} from './repository.js';
import {losslessStore,verifiedWrite} from './reliable-storage.js';
import {optionalLegacyRead} from './memo-legacy-memory.js';
import {normalizeHostMessage} from './product-host-adapters.js';
import {memoStorageLock} from './memo-storage-lock.js';
import {summaryFrontier,summaryOrigin} from './product-auto-summary.js';
import {applyPersonaCasting} from './persona-casting.js';
import {savedBatchOperation} from './product-batches.js';
import {decodeVectorDocumentAsync} from './product-vector-storage.js';

const NS='shiyi-memory-archives',MEMORY='shiyi-product-memory',WORK='shiyi-product-workspace';
const roots=['ui','hidden','auto-progress','summary-batches','dynamic-persona','vector-excluded','event-merge-decisions-v1','memory-quality-v1','memory-retrospective-v1','custom-mvu-snapshots','focus-archives-v1','starred-floors-v1','directory-overrides-v1'];
const versionFields=new Set(['versionId','baseVersionId','archiveId','appliedVersionId']);
const fail=message=>Object.assign(new Error(message),{code:'MEMORY_ARCHIVE_INVALID'});
const addressKey=a=>stableStringify([a.namespace,a.key]);
const keyOf=(prefix,text)=>`${prefix}-${sha256(text).slice(0,32)}`;
const bindingAddress=scope=>({namespace:NS,key:keyOf('binding',scopeKey(scope))});
const memoryPointer=scope=>keyOf('scope',scopeKey(scope))+'-pointer';
const workKey=(scope,name)=>sha256(scope).slice(0,24)+'-'+name;

// A branch has its own global storage generation. Immutable source receipts
// retain their original logical scope; the host ref remains the live guard.
export function archiveBranchStore(global,branchId){
 global=losslessStore(global);
 if(!/^[a-f0-9]{32}$/.test(branchId))throw fail('档案分支标识无效');
 const a=args=>({namespace:NS+'-'+branchId,key:`data-${sha256([args.namespace,args.key])}`});
 return Object.freeze({
  getJson:args=>global.getJson(a(args)),tryGetJson:args=>optionalLegacyRead(global,a(args)),
  setJson:args=>global.setJson({...a(args),value:args.value}),deleteJson:args=>global.deleteJson(a(args)),
 });
}

async function historySnapshot(session,check){
 let page=await session.handle.history.tail({limit:500});await check();const pages=[],total=page?.totalCount??page?.startIndex+page?.messages?.length;
 while(true){
  if(!Array.isArray(page?.messages)||!Number.isSafeInteger(page.startIndex)||page.startIndex<0||page.startIndex+page.messages.length!==(pages.length?pages.at(-1).startIndex:total))throw fail('聊天分页不完整，请保存聊天后重试');
  pages.push(page);if(page.startIndex===0)break;
  if(!page.messages.length||pages.length>20000||!session.handle.history.before)throw fail('无法完整读取聊天前缀');
  page=await session.handle.history.before(page,{limit:500});await check();
 }
 const rows=[];for(const p of pages.reverse()){for(let i=0;i<p.messages.length;i++){const raw=p.messages[i],m=normalizeHostMessage(raw,p.startIndex+i);rows.push({...m,speaker:String(raw.name??'')});}await yieldLocalWork({prioritized:false});await check();}
 checkSourceIds(rows);
 return rows;
}
function checkSourceIds(rows){
 const ids=new Set();
 for(const row of rows){
  if(ids.has(row?.id))throw fail('DUPLICATE_SOURCE_ID');
  ids.add(row?.id);
 }
}
const descriptor=m=>({index:m.index,id:m.id,version:m.version,hash:m.hash,role:m.role,speaker:m.speaker??''});
const sameBody=(a,b)=>a?.hash===b?.hash&&a?.role===b?.role&&a?.speaker===b?.speaker;
function savedRows(rows,view){return rows.map(b=>{
 const operation=savedBatchOperation(b);if(b.status==='deleted'||b.replacedBy||b.splitInto?.length||!operation)return b;
 const active=(view.records.history??[]).some(h=>!h.excluded&&(h.operationId===operation||h.operationId.startsWith(operation+'/child-')));
 return active?{...b,status:'saved',operationId:operation,savedOperationId:operation,...(b.operationId!==operation?{archivePreviousAttempt:b.operationId}:{}),error:null}:b;
});}

export async function collectArchiveDocuments(store,scope,check=()=>{},vectorKeys=[]){
 store=losslessStore(store);const entries=new Map(),queue=[],ops=new Set(),seen=new Set();
 const add=(namespace,key,required=false)=>{if(typeof key!=='string'||key.length>600)throw fail('档案引用无效');queue.push({namespace,key,required});};
 const op=id=>{if(typeof id!=='string'||!id||ops.has(id))return;ops.add(id);add(MEMORY,keyOf('operation',id));};
 const scan=(v,optionalVersions=false)=>{if(!v||typeof v!=='object')return;if(Array.isArray(v)){v.forEach(item=>scan(item,optionalVersions));return;}for(const[k,x]of Object.entries(v)){if(['operationId','savedOperationId','previousOperation'].includes(k))op(x);if(k==='attempts'&&Array.isArray(x))x.forEach(op);if(versionFields.has(k)&&typeof x==='string'&&x)add(WORK,workKey(scope,x),!(optionalVersions||/^persona-v2-/i.test(x)||k==='versionId'&&Number.isSafeInteger(v.startIndex)&&Number.isSafeInteger(v.endIndex)));if(k==='batchSnapshotId'&&typeof x==='string'&&x)add(WORK,workKey(scope,x),false);scan(x,optionalVersions||k==='legacyV1Profiles');}
  if(Number.isSafeInteger(v.startIndex)&&Number.isSafeInteger(v.endIndex))add(WORK,workKey(scope,`persona-result-${v.startIndex}-${v.endIndex}`));
  if(v.id&&Array.isArray(v.items)){for(const item of v.items)add(WORK,workKey(scope,`persona-result-${v.id}-${item.startIndex}-${item.endIndex}`));for(const p of ['persona-manual-archive-','persona-rebuild-archive-'])add(WORK,workKey(scope,p+v.id));}
 };
 add(MEMORY,memoryPointer(scope));for(const root of roots)add(WORK,workKey(scope,root));
 for(const key of vectorKeys){if(!/^vectors-[a-f0-9]{20}$/.test(key))throw fail('向量缓存标识无效');for(const name of [key,key+'-jobs-v1',key+'-rebuild-v1',key+'-response-jobs-v1'])add(WORK,workKey(scope,name));}
 let chars=0;
 while(queue.length){
  const batch=[];
  while(queue.length&&batch.length<4){
   const {required,...a}=queue.shift(),id=addressKey(a);
   if(seen.has(id))continue;
   seen.add(id);batch.push({a,id,required});
  }
  await check();
  const results=await Promise.all(batch.map(({a})=>optionalLegacyRead(store,a)));
  await check();
  for(const [{a,id,required},row] of batch.map((entry,index)=>[entry,results[index]])){
   if(!row.found){if(required)throw fail('档案依赖缺失，原成果保留');continue;}
  chars+=stableStringify(row.value).length;if(chars>256*1024*1024||entries.size>20000)throw fail('档案超过本次导出容量');entries.set(id,{...a,value:row.value});
  if(a.namespace===MEMORY&&a.key===memoryPointer(scope)&&row.value.manifestRef)add(MEMORY,row.value.manifestRef,true);
  if(a.namespace===MEMORY&&row.value?.kind==='memory-manifest')for(const ref of row.value.chunks??[])add(MEMORY,ref.key,true);
  if(a.namespace===WORK){const name=a.key.slice(workKey(scope,'').length);if(name.startsWith('vectors-')){const decoded=await decodeVectorDocumentAsync(name,row.value);if(decoded?.kind==='shiyi-vector-index'&&decoded.version===2)for(const entry of Object.values(decoded.entries??{}))for(const part of entry.parts??[])add(WORK,workKey(scope,part.key),true);}}
   const isPersonaV2=a.namespace===WORK&&((a.key===workKey(scope,'dynamic-persona')&&row.value?.engineVersion===2)||(typeof row.value?.kind==='string'&&row.value.kind.startsWith('persona2-')));
   scan(row.value,isPersonaV2);
  }
  await yieldLocalWork({prioritized:false});
 }
 // Only heads can change under ordinary append-only writes. Verify all copied
 // mutable documents too, so an export never combines two user edit revisions.
 const documents=[...entries.values()];
 for(let offset=0;offset<documents.length;offset+=4){
  await check();
  await Promise.all(documents.slice(offset,offset+4).map(async e=>{
   const now=await optionalLegacyRead(store,e);await check();
   if(!now.found||stableStringify(now.value)!==stableStringify(e.value))throw fail('导出期间成果发生变化，请重新导出');
  }));
  await yieldLocalWork({prioritized:false});
 }
 return documents;
}
function documentStore(documents){
 const rows=new Map(documents.map(e=>[addressKey(e),clone(e.value)]));
 return {getJson:async a=>clone(rows.get(addressKey(a))),tryGetJson:async a=>rows.has(addressKey(a))?{found:true,value:clone(rows.get(addressKey(a)))}:{found:false},setJson:async a=>{rows.set(addressKey(a),clone(a.value));},deleteJson:async a=>{rows.delete(addressKey(a));}};
}
function validateArchive(input){
 if(input?.kind!=='memo-memory-archive'||input.version!==1||!Array.isArray(input.documents)||!Array.isArray(input.sources)||input.documents.length>20000||input.sources.length>1000000)throw fail('请选择Memo记忆档案文件');
 normalizeScope(input.scope);if(input.hash!==sha256({...input,hash:undefined}))throw fail('档案内容不完整，请重新导出');
 const seen=new Set();for(const e of input.documents){if(![MEMORY,WORK].includes(e.namespace)||typeof e.key!=='string'||e.key.length>600||seen.has(addressKey(e)))throw fail('档案存储目录无效');seen.add(addressKey(e));}
 for(let i=0;i<input.sources.length;i++){const s=input.sources[i];if(s?.index!==i||typeof s.id!=='string'||!s.id||typeof s.hash!=='string'||!/^[a-f0-9]{64}$/.test(s.hash)||!['assistant','user','system'].includes(s.role)||typeof s.speaker!=='string')throw fail('档案来源索引无效');}
 if(!input.documents.some(e=>e.namespace===MEMORY&&e.key===memoryPointer(input.scope))&&input.documents.some(e=>e.namespace===MEMORY&&['memory-manifest','immutable-memory-chunk'].includes(e.value?.kind)))throw fail('ARCHIVE_POINTER_MISSING');
 checkSourceIds(input.sources);
 return input;
}

function toCompactSpans(floors=[]){
 const sorted=[...new Set((Array.isArray(floors)?floors:[]).filter(n=>Number.isSafeInteger(n)&&n>=0))].sort((a,b)=>a-b);
 if(!sorted.length)return [];
 const spans=[];let lo=sorted[0],hi=sorted[0];
 for(let i=1;i<sorted.length;i++){if(sorted[i]<=hi+1)hi=sorted[i];else{spans.push([lo,hi]);lo=sorted[i];hi=sorted[i];}}
 spans.push([lo,hi]);return spans;
}
function slimMemo2ChunkRecords(chunk,liveById){
 const out={...chunk};
 const cats=['events','awarenessChanges','entityFactChanges','relationshipChanges','personaChanges','commitmentChanges','performanceHints','summaryView'];
 const refKey=r=>`${r?.sourceId??''}\0${r?.fragmentId??''}`;
 for(const cat of cats){
  if(!Array.isArray(chunk?.[cat]))continue;
  out[cat]=chunk[cat].map(r=>{
   if(!r||r.memo2Version!==2||!Array.isArray(r.sourceRefs)||r.sourceRefs.length<=4)return r;
   const origFloors=Array.isArray(r.sourceFloors)&&r.sourceFloors.length
    ?[...new Set(r.sourceFloors.filter(n=>Number.isSafeInteger(n)&&n>=0))].sort((a,b)=>a-b)
    :[...new Set(r.sourceRefs.map(ref=>liveById.get(ref?.sourceId)?.index).filter(n=>Number.isSafeInteger(n)&&n>=0))].sort((a,b)=>a-b);
   const floorSpans=Array.isArray(r.floorSpans)&&r.floorSpans.length?r.floorSpans:toCompactSpans(origFloors);
   const keepKeys=new Set([refKey(r.sourceRefs[0]),refKey(r.sourceRefs.at(-1))]);
   if(r.originalSource?.sourceId){
    const hit=r.sourceRefs.find(ref=>ref?.sourceId===r.originalSource.sourceId);
    if(hit)keepKeys.add(refKey(hit));
   }
   for(const q of Array.isArray(r.keyDialogues)?r.keyDialogues:[]){
    for(const qr of Array.isArray(q?.sourceRefs)?q.sourceRefs:[])if(qr?.sourceId)keepKeys.add(refKey(qr));
   }
   const nextRefs=r.sourceRefs.filter(ref=>ref?.sourceId&&keepKeys.has(refKey(ref)));
   const nextFloors=[...new Set(nextRefs.map(ref=>liveById.get(ref?.sourceId)?.index).filter(n=>Number.isSafeInteger(n)&&n>=0))].sort((a,b)=>a-b);
   return {
    ...r,
    sourceRefs:nextRefs.length?nextRefs:[r.sourceRefs[0],r.sourceRefs.at(-1)],
    ...(nextFloors.length?{sourceFloors:nextFloors}:origFloors.length?{sourceFloors:[origFloors[0],origFloors.at(-1)]}:{}),
    ...(floorSpans.length?{floorSpans}:{}),
    ...(origFloors.length&&!Array.isArray(r.floorRange)?{floorRange:[origFloors[0],origFloors.at(-1)]}:{}),
   };
  });
 }
 return out;
}

async function pruneArchiveDocuments(docs,scope,sourceRows,view,check){
 const byAddr=new Map(docs.map(d=>[addressKey(d),clone(d)])),liveById=new Map(sourceRows.map(s=>[s.id,s]));
 // Slim Persona 2.0 batch-rollback snapshots inside exported archives: retain the
 // latest 3 saved floor-batch snapshots (covering ~120-150 recent floors for exact
 // branch rollback) while dropping older full-profile snapshots that otherwise bloat
 // long-chat archives by 70%+. Local TT storage is untouched.
 const keepBatchSnapKeys=(()=>{
  const dp=byAddr.get(addressKey({namespace:WORK,key:workKey(scope,'dynamic-persona')}))?.value;
  if(dp?.engineVersion!==2)return null;
  const savedFloor=(dp.batches??[])
   .filter(b=>b&&b.status==='saved'&&b.batchSnapshotId)
   .sort((a,b)=>(a.endIndex??0)-(b.endIndex??0));
  const recentIds=new Set(savedFloor.slice(-3).map(b=>workKey(scope,b.batchSnapshotId)));
  for(const it of dp.manualPlan?.items??[])if(it?.batchSnapshotId)recentIds.add(workKey(scope,it.batchSnapshotId));
  return recentIds;
 })();
 const keepWorkEntry=e=>{
  if(e.namespace!==WORK||!keepBatchSnapKeys)return true;
  if(e.value?.kind==='persona2-batch-snapshot')return keepBatchSnapKeys.has(e.key);
  return true;
 };
 const ptrKey=memoryPointer(scope),ptrEntry=byAddr.get(addressKey({namespace:MEMORY,key:ptrKey}));
 const batchesKey=workKey(scope,'summary-batches'),batchesEntry=byAddr.get(addressKey({namespace:WORK,key:batchesKey}));
 if(!ptrEntry?.value?.manifestRef){
  return [...byAddr.values()].filter(e=>keepWorkEntry(e)&&(e.namespace!==MEMORY||(!e.key.startsWith('task-')&&!e.key.startsWith('checkpoint-'))));
 }
 const manifestKey=ptrEntry.value.manifestRef,manifestEntry=byAddr.get(addressKey({namespace:MEMORY,key:manifestKey}));
 const manifest=clone(manifestEntry?.value);
 if(!manifest||manifest.kind!=='memory-manifest')return docs;
 const controls=clone(manifest.controls??{}),opControls=controls.operations??{};
 const hasBatches=Array.isArray(batchesEntry?.value);
 const normalizedBatches=hasBatches?savedRows(batchesEntry.value,view):[];
 const activeBatches=normalizedBatches.filter(b=>{
  const op=savedBatchOperation(b);
  return b.status==='saved'&&!b.archiveExcluded&&!b.replacedBy&&!b.splitInto?.length&&Number.isSafeInteger(b.startIndex)&&Number.isSafeInteger(b.endIndex)&&b.startIndex>=0&&b.endIndex<sourceRows.length&&op&&!['deleted','pending'].includes(opControls[op]);
 });
 const activeBatchOps=new Set(activeBatches.map(savedBatchOperation).filter(Boolean));
 const chunkMatchesLive=chunk=>{
  const refs=[...(chunk?.coverage?.sourceRefs??[])];
  const verified=new Map(refs.map(r=>[r.sourceId,r]));
  for(const v of Object.values(chunk??{}))if(Array.isArray(v))for(const r of v)if(Array.isArray(r?.sourceRefs))refs.push(...r.sourceRefs);
  for(const r of refs){
   const sid=String(r?.sourceId??'');
   if(!sid||sid.startsWith('user-note'))continue;
   const live=liveById.get(sid);
   const receipt=verified.get(sid);
   if(!live||live.hash!==(r.hash??receipt?.hash)||live.version!==(r.version??receipt?.version))return false;
  }
  return true;
 };
 const keptChunks=[];
 for(const ref of manifest.chunks??[]){
  const entry=byAddr.get(addressKey({namespace:MEMORY,key:ref.key})),chunk=entry?.value;
  if(!chunk)continue;
  const opId=String(chunk.operationId??''),baseOp=opId.split('/child-')[0];
  if(['deleted','pending'].includes(opControls[opId])||['deleted','pending'].includes(opControls[baseOp]))continue;
  if(hasBatches&&baseOp.startsWith('product-summary_')&&!activeBatchOps.has(baseOp))continue;
  if(!chunkMatchesLive(chunk))continue;
  keptChunks.push({ref,chunk});
 }
 const seenAliases=new Map(),nextChunkRefs=[],keptMemoryKeys=new Set([ptrKey,manifestKey]),keptBaseOps=new Set();
 for(const {ref,chunk} of keptChunks){
  await check();
  const trimmedIdMap={};
  for(const [from,to] of Object.entries(chunk.idMap??{})){
   if(seenAliases.get(from)===to)continue;
   trimmedIdMap[from]=to;seenAliases.set(from,to);
  }
  const nextChunk=slimMemo2ChunkRecords({...chunk,idMap:trimmedIdMap},liveById),nextSha=await sha256Async(nextChunk);
  byAddr.set(addressKey({namespace:MEMORY,key:ref.key}),{namespace:MEMORY,key:ref.key,value:nextChunk});
  nextChunkRefs.push({...ref,sha256:nextSha});
  keptMemoryKeys.add(ref.key);
  const opId=String(chunk.operationId??''),baseOp=opId.split('/child-')[0];
  if(opId)keptMemoryKeys.add(keyOf('operation',opId));
  if(baseOp){keptMemoryKeys.add(keyOf('operation',baseOp));keptBaseOps.add(baseOp);}
 }
 const nextOperations={};
 for(const [opId,state] of Object.entries(opControls)){
  const baseOp=String(opId).split('/child-')[0];
  if(keptBaseOps.has(baseOp)&&state!=='deleted')nextOperations[opId]=state;
 }
 const nextManifest={...manifest,chunks:nextChunkRefs,controls:{...controls,operations:nextOperations}};
 const nextManifestSha=await sha256Async(nextManifest);
 byAddr.set(addressKey({namespace:MEMORY,key:manifestKey}),{namespace:MEMORY,key:manifestKey,value:nextManifest});
 byAddr.set(addressKey({namespace:MEMORY,key:ptrKey}),{namespace:MEMORY,key:ptrKey,value:{...ptrEntry.value,manifestSha256:nextManifestSha}});
 if(hasBatches){
  const cleanBatches=activeBatches.filter(b=>keptBaseOps.has(savedBatchOperation(b))).map(b=>{
   const op=savedBatchOperation(b),next={...b,status:'saved',operationId:op,savedOperationId:op,attempts:[],error:null};
   delete next.archivePreviousAttempt;delete next.previousOperation;return next;
  });
  byAddr.set(addressKey({namespace:WORK,key:batchesKey}),{namespace:WORK,key:batchesKey,value:cleanBatches});
 }
 return [...byAddr.values()].filter(e=>keepWorkEntry(e)&&(e.namespace!==MEMORY||keptMemoryKeys.has(e.key)));
}

export async function exportMemoryArchive({session,store,cleanMessages=x=>x,check=()=>{},vectorKeys=[]}){
 const rawDocs=await collectArchiveDocuments(store,session.scope,check,vectorKeys),sourceRows=await historySnapshot(session,check);
 const sourceStore=documentStore(rawDocs),repo=new MemoryRepository({store:sourceStore,namespace:MEMORY}),view=await repo.readScope(session.scope);await check();
 const persona=(await optionalLegacyRead(sourceStore,{namespace:WORK,key:workKey(session.scope,'dynamic-persona')})).value;
 const personaChecks=(persona?.batches??[]).filter(b=>b.status==='saved'&&typeof b.sourceHash==='string').map(b=>({startIndex:b.startIndex,endIndex:b.endIndex,valid:b.sourceHash===sha256(cleanMessages(sourceRows.slice(b.startIndex,b.endIndex+1).map(({speaker,...m})=>m)))}));
 for(const a of [{namespace:MEMORY,key:memoryPointer(session.scope)},...[...roots,...vectorKeys.flatMap(key=>[key,key+'-jobs-v1',key+'-rebuild-v1',key+'-response-jobs-v1'])].map(name=>({namespace:WORK,key:workKey(session.scope,name)}))]){const before=await optionalLegacyRead(sourceStore,a),after=await optionalLegacyRead(store,a);await check();if(stableStringify(before)!==stableStringify(after))throw fail('导出期间档案发生变化，请重新导出');}
 const docs=await pruneArchiveDocuments(rawDocs,session.scope,sourceRows,view,check);
 await new MemoryRepository({store:documentStore(docs),namespace:MEMORY}).readScope(session.scope);await check();
 const data={kind:'memo-memory-archive',version:1,archiveId:session.archive?.archiveId??sha256(makeId('archive')).slice(0,32),scope:clone(session.scope),createdAt:Date.now(),sources:sourceRows.map(descriptor),personaChecks,documents:docs};
 data.hash=await sha256Async({...data,hash:undefined});await check();return data;
}

function archiveBatches(rows,view,sources) {
 const saved=savedRows(rows??[],view);
 const byId=new Map(sources.map(s=>[s.id,s]));
 const active=new Map();
 for(const h of view.records.history??[]){
  if(h.excluded)continue;
  const op=h.operationId.split('/child-')[0];
  if(!op.startsWith('product-summary_'))continue;
  const indices=active.get(op)??new Set();
  for(const r of h.coverage?.sourceRefs??[]){
   const live=byId.get(r.sourceId);
   if(live && live.hash===r.hash && live.version===r.version)indices.add(live.index);
  }
  active.set(op,indices);
 }
 if(rows?.length){
  for(const b of saved)if(b.status==='saved' && !b.archiveExcluded && !b.replacedBy && !b.splitInto?.length &&
    String(savedBatchOperation(b)).startsWith('product-summary_') && !active.has(savedBatchOperation(b)))throw fail('ARCHIVE_BATCH_MISSING');
  return saved;
 }
 for(const [op,indices] of active){
  const sorted=[...indices].sort((a,b)=>a-b),startIndex=sorted[0],endIndex=sorted.at(-1);
  if(!sorted.length || sorted.length!==endIndex-startIndex+1)throw fail('ARCHIVE_BATCH_COVERAGE');
  saved.push({id:keyOf('summary-batch',op),operationId:op,savedOperationId:op,startIndex,endIndex,status:'saved',attempts:[]});
 }
 return saved.sort((a,b)=>a.startIndex-b.startIndex);
}

function personaPlan(persona,through,docs,scope) {
 const v2=persona?.engineVersion===2;
 const saved=(persona?.batches??[]).filter(b=>b.status==='saved'&&(!v2||!b.kind||b.kind==='floor_batch')).sort((a,b)=>a.startIndex-b.startIndex);
 const removed=saved.find(b=>b.endIndex>through);
 if(!removed)return {mode:'current',through};
 const byKey=new Map(docs.filter(d=>d.namespace===WORK).map(d=>[d.key,d.value]));
 for(const b of saved.filter(b=>b.startIndex<=removed.startIndex).reverse()){
  const id=v2?b.batchSnapshotId:b.versionId;
  if(!id)continue;
  const snap=byKey.get(workKey(scope,id));
  if(!Array.isArray(snap?.profiles))continue;
  if(!v2 && (snap.batchId!=null&&snap.batchId!==b.id || snap.startIndex!=null&&snap.startIndex!==b.startIndex || snap.endIndex!=null&&snap.endIndex!==b.endIndex))continue;
  if(v2 && (snap.kind!=='persona2-batch-snapshot'||snap.batchId!==b.id||snap.startIndex!==b.startIndex||snap.endIndex!==b.endIndex))continue;
  if(snap.profiles.some(p=>!p||!p.manual&&p.through!=null&&(!Number.isSafeInteger(p.through)||p.through>=b.startIndex)))continue;
  if(Object.values(snap.characterProgress??{}).some(v=>v?.lastProcessedFloor>=b.startIndex))continue;
  return {mode:b===removed?'snapshot':'earlier_snapshot',source:id,through:b===removed?through:b.startIndex-1,resumeAt:b.startIndex,requestedThrough:through};
 }
 const resumeAt=Math.max(1,Math.min(saved[0].startIndex,through+1));
 return {mode:'restart',reason:'PERSONA_SNAPSHOT_UNAVAILABLE',requestedThrough:through,through:resumeAt-1,resumeAt};
}

function unreferencedOpening(archive,current,view,rows,persona) {
 const first=archive.sources[0],now=current[0];
 if(!first || !now || first.role!=='assistant' || now.role!==first.role || first.speaker!==now.speaker || first.hash===now.hash)return false;
 if(!rows.some(b=>b.status==='saved' && b.startIndex>0 && b.endIndex<current.length))return false;
 if([...rows,...(persona?.batches??[])].some(b=>b.status==='saved'&&b.startIndex===0))return false;
 const refsZero=r=>r?.sourceFloors?.includes(0)||r?.floorRange?.[0]===0||r?.floorSpans?.some(span=>span[0]===0)||
   r?.originalSource?.sourceId===first.id||[...(r?.sourceRefs??[]),...(r?.bridgeRefs??[])].some(ref=>ref.sourceId===first.id)||
   (r?.keyDialogues??[]).some(q=>q?.sourceRefs?.some(ref=>ref.sourceId===first.id));
 if((view.records.history??[]).some(h=>!h.excluded&&refsZero(h.coverage)))return false;
 if(Object.values(view.records).some(list=>Array.isArray(list)&&list.some(refsZero)))return false;
 for(let i=1;i<Math.min(archive.sources.length,current.length);i++)if(!sameBody(archive.sources[i],current[i]))return false;
 return true;
}

export async function previewMemoryArchive({archive,session,check=()=>{}}){
 validateArchive(archive);const store=documentStore(archive.documents);const view=await new MemoryRepository({store,namespace:MEMORY}).readScope(archive.scope);await check();
 const current=await historySnapshot(session,check);let prefix=0;while(prefix<archive.sources.length&&sameBody(archive.sources[prefix],current[prefix]))prefix++;
 const batchRoot=(await optionalLegacyRead(store,{namespace:WORK,key:workKey(archive.scope,'summary-batches')})).value;
 const rows=archiveBatches(batchRoot,view,archive.sources);
 const persona=(await optionalLegacyRead(store,{namespace:WORK,key:workKey(archive.scope,'dynamic-persona')})).value;
 const openingChanged=prefix===0&&unreferencedOpening(archive,current,view,rows,persona);
 const through=openingChanged?Math.min(archive.sources.length,current.length)-1:prefix-1;
 let summaryThrough=through,personaThrough=through;
 for(const p of archive.personaChecks??[])if(!p.valid)personaThrough=Math.min(personaThrough,p.startIndex-1);
 const personaRestore=personaPlan(persona,personaThrough,archive.documents,archive.scope);
 personaThrough=personaRestore.through;
 const byId=new Map(archive.sources.map(s=>[s.id,s])),activeOps=new Set(rows.filter(r=>r.status==='saved').map(savedBatchOperation).filter(Boolean));
 for(const h of view.records.history??[]){if(h.excluded)continue;const baseOp=String(h.operationId??'').split('/child-')[0];if(rows.length&&baseOp.startsWith('product-summary_')&&!activeOps.has(baseOp))continue;for(const ref of h.coverage?.sourceRefs??[]){if(ref.sourceId.startsWith('user-note'))continue;const s=byId.get(ref.sourceId);if(!s||s.hash!==ref.hash||s.version!==ref.version)summaryThrough=Math.min(summaryThrough,s?s.index-1:-1);}}
 // Each stream keeps its independently completed batches. A partial persona
 // batch must not discard a complete main summary over the same prefix.
 const kept=rows.filter(r=>r.status==='saved'&&r.endIndex<=summaryThrough);
 const progress=(await optionalLegacyRead(store,{namespace:WORK,key:workKey(archive.scope,'auto-progress')})).value??{};
 const origin=summaryOrigin(kept,{startFloor:progress.originFloor??1,originFloor:progress.originFloor});
 const nextSummaryFloor=summaryFrontier(kept,Math.min(origin,through+1));
 const plan={matchedThrough:through,summaryThrough,personaThrough,personaRestore,openingChanged,reconstructedBatches:!batchRoot?.length&&rows.length>0,identicalThrough:prefix-1,totalCount:current.length,summaryBatches:kept.length,personaBatches:(persona?.batches??[]).filter(r=>r.status==='saved'&&r.endIndex<=personaThrough).length,nextSummaryFloor,requests:0};
 return {...plan,previewHash:sha256([archive.hash,session.refKey,session.archive?.branchId??null,current.map(descriptor),plan]),_sources:current.map(descriptor)};
}

export async function importMemoryArchive({archive,session,global,previewHash,check=()=>{}}){
 global=losslessStore(global);
 const hostScope=session.hostScope??session.scope,target=bindingAddress(hostScope);
 return memoStorageLock(global,'archive-import-'+sha256(hostScope),async()=>{
  const prior=await optionalLegacyRead(global,target);await check();
  if((prior.value?.branchId??null)!==(session.archive?.branchId??null)||prior.found&&!prior.value?.branchId)throw fail('当前聊天启用的档案已变化，请重新打开聊天并比较');
  const plan=await previewMemoryArchive({archive,session,check});if(!previewHash||plan.previewHash!==previewHash)throw fail('聊天或档案已变化，请重新比较');
  if(plan.matchedThrough<0)throw fail('没有可继承的相同前缀，未创建绑定');
  const branchId=sha256(makeId('branch')).slice(0,32),store=losslessStore(archiveBranchStore(global,branchId));
  for(const e of archive.documents){await check();await verifiedWrite(store,{namespace:e.namespace,key:e.key},e.value);await yieldLocalWork({prioritized:false});}
  const wp=name=>({namespace:WORK,key:workKey(archive.scope,name)}),read=async name=>(await optionalLegacyRead(store,wp(name))).value;
  const repo=new MemoryRepository({store,namespace:MEMORY}),view=await repo.readScope(archive.scope);await check();
  const indices=new Map(archive.sources.map(s=>[s.id,s.index]));const discard={};
  for(const h of view.records.history??[]){const refs=h.coverage?.sourceRefs??[];if(refs.some(r=>(indices.get(r.sourceId)??Infinity)>plan.summaryThrough&&!r.sourceId.startsWith('user-note_')))discard[h.operationId]='deleted';}
  const batches=archiveBatches(await read('summary-batches'),view,archive.sources);
  for(const b of batches)if(b.endIndex>plan.summaryThrough||b.status!=='saved'){for(const id of [b.operationId,b.savedOperationId,...(b.attempts??[])])if(typeof id==='string')discard[id]='deleted';}
  await repo.updateControls(archive.scope,{operations:discard,automation:{summaryHold:{reason:'archive_import',endIndex:plan.nextSummaryFloor-1}}},{check});
  await verifiedWrite(store,wp('summary-batches'),batches.map(b=>b.endIndex<=plan.summaryThrough&&b.status==='saved'?b:{...b,status:'deleted',archiveExcluded:true}));
  const persona=await read('dynamic-persona');if(persona){
   if(persona.engineVersion===2){
    const keptBatches=(persona.batches??[]).filter(b=>b.status==='saved'&&b.endIndex<=plan.personaThrough);
    const restore=plan.personaRestore;
    const prior=restore.source?await read(restore.source):null;
    const baseProfiles=prior?.profiles??persona.profiles??[];
    const baseProgress=prior?.characterProgress??(restore.mode==='current'?persona.characterProgress:{})??{};
    const manual=(persona.profiles??[]).filter(p=>p.manual&&!p.deleted);
    const profiles=[
     ...baseProfiles.filter(p=>!manual.some(m=>m.id===p.id)&&(p.manual||p.through==null&&restore.mode!=='restart'||Number.isSafeInteger(p.through)&&p.through<=plan.personaThrough)),
     ...manual,
    ].map(p=>applyPersonaCasting(p,persona.castingOverrides));
    const nextProgress={};
    for(const [k,v] of Object.entries(baseProgress)){
     if(v&&Number.isInteger(v.lastProcessedFloor)&&v.lastProcessedFloor<=plan.personaThrough)nextProgress[k]=v;
    }
    let nextStartFloor=Number.isSafeInteger(persona.startFloor)?persona.startFloor:1;
    if(restore.resumeAt!=null)nextStartFloor=restore.resumeAt;
    else if(nextStartFloor>plan.personaThrough+1)nextStartFloor=Math.max(1,plan.personaThrough+1);
    await verifiedWrite(store,wp('dynamic-persona'),{...persona,engineVersion:2,startFloor:nextStartFloor,profiles,characterProgress:nextProgress,batches:keptBatches,manualPlan:null,paused:true});
   }else{
    const restore=plan.personaRestore;
    const prior=restore.source?await read(restore.source):null;
    let profiles=prior?.profiles??persona.profiles??[];
    const manual=(persona.profiles??[]).filter(p=>p.manual);
    profiles=[...profiles.filter(p=>!manual.some(m=>m.id===p.id)&&(p.through==null&&restore.mode!=='restart'||Number.isSafeInteger(p.through)&&p.through<=plan.personaThrough)),...manual].map(p=>applyPersonaCasting(p,persona.castingOverrides));
    await verifiedWrite(store,wp('dynamic-persona'),{...persona,...(restore.resumeAt!=null?{startFloor:restore.resumeAt}:{}),profiles,batches:(persona.batches??[]).filter(b=>b.status==='saved'&&b.endIndex<=plan.personaThrough),manualPlan:null,batchRemoval:null,paused:true,historyCheck:null,refinement:{version:1,queue:[],last:{},status:'idle'},factualReview:{version:1,queue:[],last:{},status:'idle'}});
   }
  }
  await verifiedWrite(store,wp('auto-progress'),{startFloor:plan.nextSummaryFloor,originFloor:Math.min((await read('auto-progress'))?.originFloor??1,plan.nextSummaryFloor)});
  await verifiedWrite(store,wp('ui'),{...(await read('ui')??{}),savedThrough:plan.nextSummaryFloor-1});
  await repo.readScope(archive.scope);await check();
  const current=await historySnapshot(session,check);if(sha256(current.map(descriptor))!==sha256(plan._sources))throw fail('导入期间聊天已变化，未启用分支；请重新比较');
  const binding={kind:'memo-archive-binding',version:1,archiveId:archive.archiveId,branchId,scope:clone(archive.scope),hostScope:clone(hostScope),sources:archive.sources.slice(0,plan.matchedThrough+1).map((s,i)=>i===0&&plan.openingChanged?plan._sources[0]:s),matchedThrough:plan.matchedThrough,createdAt:Date.now()};
  // Final pointer is the sole activation write. Interrupted staging stays inert.
  await verifiedWrite(global,{namespace:NS,key:'branch-'+branchId},binding);await check();
  const latest=await optionalLegacyRead(global,target);await check();
  if(stableStringify(latest)!==stableStringify(prior))throw fail('当前聊天启用的档案已变化，请重新打开聊天并比较');
  await verifiedWrite(global,target,binding);return {...plan,branchId,archiveId:binding.archiveId};
 });
}

export async function resolveArchiveSession(session,global){
 global=losslessStore(global);
 const found=await optionalLegacyRead(global,bindingAddress(session.scope));if(!found.found)return session;
 const b=found.value;if(b?.kind!=='memo-archive-binding'||b.version!==1||stableStringify(b.hostScope)!==stableStringify(session.scope)||!Array.isArray(b.sources))throw fail('档案绑定无法读取，已有档案保留');normalizeScope(b.scope);
 if (b.sources.length) {
  if(typeof session.handle?.history?.tail!=='function')throw fail('HISTORY_UNAVAILABLE');
  const page=await session.handle.history.tail({limit:500});
  if(!Array.isArray(page?.messages)||!Number.isSafeInteger(page.startIndex)||page.startIndex<0||
     (page.totalCount!=null&&page.startIndex+page.messages.length!==page.totalCount))throw fail('HISTORY_UNAVAILABLE');
   if(!page.messages.length)return session;
   const matchAt=(raw,idx)=>idx<b.sources.length&&sameBody(b.sources[idx],{...normalizeHostMessage(raw,idx),speaker:String(raw.name??'')});
   let anchored=page.messages.some((raw,i)=>matchAt(raw,page.startIndex+i));
   if(!anchored&&page.startIndex>0&&typeof session.handle.history.before==='function'){
    let cur=page,steps=0;
    while(cur.startIndex>0 && steps++<20000){
     const end=cur.startIndex;
     cur=await session.handle.history.before(cur,{limit:500});
     if(!Array.isArray(cur?.messages)||!Number.isSafeInteger(cur.startIndex)||cur.startIndex<0||cur.startIndex>=end||
        cur.startIndex+cur.messages.length!==end)throw fail('HISTORY_INCOMPLETE');
    }
    if(cur?.startIndex===0&&cur.messages.length)anchored=matchAt(cur.messages[0],0);
   }
   if(!anchored)return session;
 }
 checkSourceIds(b.sources);
 const canonicalMessage=(raw,index)=>{const old=b.sources[index];if(!old)return raw;const current={...normalizeHostMessage(raw,index),speaker:String(raw.name??'')};return sameBody(old,current)?{...raw,id:old.id,version:old.version}:raw;};
 const mapPage=page=>({...page,messages:page.messages.map((raw,i)=>canonicalMessage(raw,page.startIndex+i))});
 const history={tail:async o=>mapPage(await session.handle.history.tail(o)),before:async(p,o)=>mapPage(await session.handle.history.before(p,o))};
 return Object.freeze({...session,hostScope:session.scope,scope:Object.freeze(clone(b.scope)),archive:clone(b),canonicalMessage,handle:{...session.handle,history,store:archiveBranchStore(global,b.branchId)}});
}
