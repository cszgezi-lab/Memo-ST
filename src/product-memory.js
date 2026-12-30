import { tokenizeChinese } from './tokenizer.js';
import { estimateUnits, clone, stableStringify, throwIfAborted, yieldLocalWork } from './utils.js';
import { enrichRetrievalMetadata } from './product-dictionary.js';
import { fullSearchText, narrativeText, recordTitle, sourceFloors, sourceLabel, stateLabel, awarenessLabel, viaLabel, relationLabel, epistemicLabel, fieldLabel,scopeLabel,compactAwarenessText } from './product-narrative.js';
import { hasStoryTime, storyDateOf } from './temporal.js';
import { factValue, factImportance, fullCharacterGroups, currentAttributeRecords, awarenessSubjectLabel, characterRecordSubjects, explicitSubjectNames, PERSON_RECORD_CATEGORIES, factKey, numericFactProjection, healFactRecordForDisplay } from './product-person-profiles.js';
import {foldName} from './persona-identity.js';
import { markMemoryStates } from './memory-current-state.js';
import { factValidity, awarenessAssociationSupported } from './memory-evidence.js';
import { originalSourceText, projectSourceForRecall } from './source-recall-evidence.js';
import { innerLifeText, markDiaryHistory } from './character-journal.js';
import { extractLatestPointTime } from './memo2-schema.js';
import { recallMemoryMemo2 } from './memo2-recall.js';
import { parseModuleField } from './product-custom-modules.js';
import { asOf } from './v4-sync.js';

export const CATEGORY_LABELS = Object.freeze({ events: '事件', awarenessChanges: '知情', entityFactChanges: '人物与事实', relationshipChanges: '关系', personaChanges: '人设变化', commitmentChanges: '约定', performanceHints: '演绎参考', summaryView: '楼层摘要', conflicts: '冲突与疑点', knowledge: '资料' });
/** Short names for the compact category tiles only. At 390px the full labels
 * ("人物与事实", "冲突与疑点") wrapped onto two lines inside the 48px tile. The
 * published tile metrics are a fixed contract, so the tile uses a shorter word
 * while every other surface keeps the full name. */
export const CATEGORY_TILE_LABELS = Object.freeze({ events: '事件', awarenessChanges: '知情', entityFactChanges: '人物', relationshipChanges: '关系', personaChanges: '人设', commitmentChanges: '约定', performanceHints: '演绎', summaryView: '楼层', conflicts: '疑点', knowledge: '资料' });
/** Which page owns a module. Memory records the shared timeline; the people page
 * owns everything that belongs to one character. Both pages read the SAME stored
 * categories — this split is presentation only and never migrates, rewrites or
 * re-files an existing record. */
export const PERSON_CATEGORIES = PERSON_RECORD_CATEGORIES;
export const EVENT_CATEGORY_LABELS = Object.freeze(Object.fromEntries(Object.entries(CATEGORY_LABELS).filter(([key]) => !PERSON_CATEGORIES.includes(key))));
/** The one line that tells a reader where a moved module now lives. */
export const CATEGORY_PAGE_HINT = Object.freeze(Object.fromEntries(PERSON_CATEGORIES.map(key => [key, `${CATEGORY_LABELS[key]}已归入“人物”页，按人物查看和修改；记录本身没有移动。`])));
export const readable = value => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
/** Star level (1–5) for a record, used to colour and rank rows in the memory and
 * people pages. The summary model supplies importance 1–10; when a record has
 * none (older memories) the level is derived from evidence the program already
 * holds, so the UI is never blank and no extra model call is needed. */
export function recordImportance(record){
  const raw=typeof record?.importance==='number'?record.importance:Number(record?.importance);
  const score=Number.isFinite(raw)&&raw>=1?Math.min(10,Math.round(raw)):(()=>{
    const floors=(record?.sourceRefs??[]).length||(record?.sourceFloors??[]).length;
    const links=1+(record?.eventRefs??[]).length+(record?.eventRef?1:0)+((record?.participants??[]).length>1?1:0);
    if(record?.category==='performanceHints'||record?.category==='summaryView')return 3;
    if(record?.category==='conflicts')return 7;
    return Math.max(3,Math.min(7,links*2+(floors>1?1:0)));
  })();
  return Math.min(5,Math.max(1,Math.ceil(score/2)));
}
/** 最近修改：先看人间改过的记录（controls.edits 会留下 recordedAt），再看最新的
 * 有来源记录。只读展示，不新增字段、不改写任何记录。 */
export function recentChanges(cards = [], limit = 3) {
  const floor = record => Math.max(-1, ...(record?.sourceFloors ?? []).filter(Number.isInteger));
  const stamp = record => typeof record?.editedAt === 'string' ? Date.parse(record.editedAt) || 0 : 0;
  return [...cards]
    .sort((a, b) => stamp(b) - stamp(a) || floor(b) - floor(a))
    .slice(0, Math.max(0, limit));
}
const sameSource=(a,b)=>a.sourceId===b.sourceId&&['fragmentId','version','swipeId','hash','contentHash'].every(k=>(a[k]??null)===(b[k]??null));
const sharesSource=(a,b)=>(a.sourceRefs??[]).some(x=>(b.sourceRefs??[]).some(y=>sameSource(x,y)));
export function recordDescription(record) {
  const category=record.category;
  if ((record.entity||record.entityId)&&(record.field||record.key)&&category!=='personaChanges') {
    const label=record.fieldLabel??fieldLabel(record.field??record.key);
    const account=record.account&&!record.numericProjection?`（${narrativeText(record.account)}）`:'';
    return `${narrativeText(record.entity??record.entityId)} · ${label}${account}：${factValue(record)===null?'已清空 / 未赋值':narrativeText(factValue(record))}`;
  }
  const body=record.description??record.content??record.text??record.summary??record.knowledge??record.fact??record.guidance??record.instruction??record.hint??record.explanation??record.issue;
  if(category==='relationshipChanges'||record.evidenceKind){
    const heading=`${narrativeText(record.from??record.subject)} → ${narrativeText(record.to??record.object)}：${relationLabel(record.evidenceKind??record.kind)}`;
    // Preserve narrative/evidence, including asymmetric responses. An enum is not a narrative.
    const evidence=['expression','response','mutualConfirmation','publicScope'].filter(k=>record[k]!=null).map(k=>narrativeText({[k]:record[k]}));
    const text=narrativeText(body);
    return [text.startsWith(heading)?text:[heading,text].filter(Boolean).join('\n'),...evidence.filter(e=>!text.includes(e))].filter(Boolean).join('\n');
  }
  if(body!=null)return narrativeText(body);
  return [record.subject??record.person??record.actorId??record.entity,fieldLabel(record.aspect??record.field??record.key),record.action,record.object??record.objectRef,record.reason].map(narrativeText).filter(Boolean).join(' · ')||'暂无文字说明';
}
function dependencyIndex(records, keysFor) {
  const index = new Map();
  records.forEach((record, position) => {
    for (const key of new Set(keysFor(record).filter(Boolean))) {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push({ position, record });
    }
  });
  return keys => {
    const found = new Map();
    for (const key of keys) for (const entry of index.get(key) ?? []) found.set(entry.position, entry.record);
    return [...found].sort((a, b) => a[0] - b[0]).map(([, record]) => record);
  };
}
export function memoryCards(records={},options={}){
  const steps=memoryCardSteps(records,options);let next;do{next=steps.next();}while(!next.done);return next.value;
}

export async function memoryCardsAsync(records={},options={},{check=()=>{}}={}){
  if(Object.keys(CATEGORY_LABELS).reduce((n,k)=>n+(records[k]?.length??0),0)<256){check();return memoryCards(records,options);}
  const steps=memoryCardSteps(records,options);let next,nextYield=Date.now()+8;
  do{next=steps.next();if(!next.done&&Date.now()>=nextYield){await yieldLocalWork({prioritized:false});check();nextYield=Date.now()+8;}}while(!next.done);
  check();return next.value;
}

function* memoryCardSteps(records = {}, { hidden = [], knowledge = [], includeAwareness = false, throughFloor = null } = {}) {
  if(Number.isSafeInteger(throughFloor) && throughFloor>=0){
    records=Object.fromEntries(Object.keys(CATEGORY_LABELS).map(k=>[k,asOf(records[k]??[],throughFloor)]));
    knowledge=asOf(knowledge,throughFloor);
  }
  const ignored = new Set(hidden);
  const cards = [];
  const visible=r=>!ignored.has(r.id) && !r.hidden && !r.is_hidden&&!['retracted','superseded'].includes(r.lifecycleState);
  const links=r=>[r.eventRef,r.eventId,r.sourceEventId,r.recordRef,...(r.eventRefs??[]),...(r.eventIds??[])].filter(Boolean);
  const events=(records.events??[]).filter(r=>visible(r)&&!r.disabled),eventById=new Map(events.map(e=>[e.id,e]));
  const sourcedFloorDetails=new Map();
  for(const floor of records.summaryView??[])if(visible(floor)&&!floor.disabled)for(const id of links(floor)){
    const event=eventById.get(id);
    if(!event||!sharesSource(floor,event))continue;
    const detail=recordDescription({...floor,category:'summaryView'});
    if(!detail)continue;
    if(!sourcedFloorDetails.has(id))sourcedFloorDetails.set(id,[]);
    sourcedFloorDetails.get(id).push(detail);
  }
  const eventsBySource=dependencyIndex(events,e=>(e.sourceRefs??[]).map(r=>r.sourceId));
  const knowledgeRows=(records.awarenessChanges??[]).filter(r=>visible(r)&&!r.disabled&&r.knowledgeReview?.status!=='pending');
  const awarenessFor = dependencyIndex(knowledgeRows,links);
  const unlinkedBySource=dependencyIndex(knowledgeRows.filter(a=>!links(a).length),a=>(a.sourceRefs??[]).map(r=>r.sourceId));
  const commitments=markMemoryStates((records.commitmentChanges??[]).filter(r=>visible(r)&&!r.disabled).map(r=>({...r,category:'commitmentChanges'})));
  const commitmentById=new Map(commitments.map(r=>[r.id,r]));
  const rawCommitmentById=new Map((records.commitmentChanges??[]).map(r=>[r.id,r]));
  const followUpLinks=a=>[a.eventRef,a.completionOf,a.correctionOf,a.supersedes,...(a.eventRefs??[])];
  const followUpsFor = dependencyIndex(commitments.filter(r=>r.state!=='unknown'&&!r.stateHistorical).map(r=>rawCommitmentById.get(r.id)), a => [...followUpLinks(a),...(commitmentById.get(a.id)?.stateHistoryIds??[]).flatMap(id=>followUpLinks(commitmentById.get(id)??{}))]);
  for (const category of Object.keys(CATEGORY_LABELS)) {
    if (category==='knowledge'||category==='awarenessChanges'&&!includeAwareness)continue;
    for (const record of records[category] ?? []) {
      if(record.journalOnly&&!record.innerLife?.text)continue;
      if (!visible(record)) continue;
      const refIds = new Set([record.id,...links(record)].filter(Boolean));
      // A knowledge row describes this actor's knowledge, not every other actor
      // linked to the same event. Shared event IDs don't make claims interchangeable.
      const associated = awarenessFor(refIds);
      const awareness = category==='awarenessChanges'?[record]:associated.filter(a=>category!=='events'||awarenessAssociationSupported(a,record));
      const followUps = followUpsFor(refIds).filter(a => a.id !== record.id);
      const rawCopy = clone(record);
      if (category === 'entityFactChanges') {
        Object.assign(rawCopy, healFactRecordForDisplay(rawCopy));
      }
      if (rawCopy.memo2Version === 2 && ['entityFactChanges', 'personaChanges', 'performanceHints'].includes(category)) {
        if (typeof rawCopy.temporal?.occurredAt === 'string') {
          rawCopy.temporal = { ...rawCopy.temporal, occurredAt: extractLatestPointTime(rawCopy.temporal.occurredAt) };
        }
        if (['personaChanges', 'performanceHints'].includes(category) && typeof rawCopy.context === 'string' && (rawCopy.context.match(/、/gu) ?? []).length >= 3) {
          const singleQuoteCtx = Array.isArray(rawCopy.keyDialogues) && rawCopy.keyDialogues.length === 1 && rawCopy.keyDialogues[0]?.context
            ? String(rawCopy.keyDialogues[0].context).trim()
            : '';
          if (category === 'personaChanges') rawCopy.context = singleQuoteCtx || '本阶段剧情';
          else if (singleQuoteCtx) rawCopy.context = singleQuoteCtx;
          else delete rawCopy.context;
        }
      }
      const description = recordDescription({...rawCopy,category});
      const card={ ...enrichRetrievalMetadata(rawCopy,[description,...(rawCopy.keyDialogues??[]).map(q=>q.text)].join('\n')), id: rawCopy.id, category, description, awareness, followUps, temporal: rawCopy.temporal ?? rawCopy.storyTime ?? rawCopy.time ?? null };
      if(category==='events'&&sourcedFloorDetails.has(record.id))card.linkedFloorText=sourcedFloorDetails.get(record.id).join('\n');
      card.importanceLevel=recordImportance({...record,category});
      if(category==='events' && awareness.length!==associated.length)card.associationReviewCount=associated.length-awareness.length;
      if(category==='summaryView'||['awarenessChanges','relationshipChanges','personaChanges','commitmentChanges','performanceHints','conflicts'].includes(category)){
        const explicit=links(record);
        // Old summaries can reconnect by exact frozen source, never by names,
        // similar text, floor number alone, or memories in another chat.
        const related=explicit.length?explicit.map(id=>eventById.get(id)).filter(e=>e&&(category!=='awarenessChanges'||awarenessAssociationSupported(record,e))):category==='summaryView'?eventsBySource((record.sourceRefs??[]).map(r=>r.sourceId)).filter(e=>sharesSource(e,record)):[];
        const notLater=a=>{const floors=sourceFloors(a);return Number.isInteger(record.floorIndex)&&floors.length?Math.max(...floors)<=record.floorIndex:sharesSource(a,record)&&(a.sourceRefs??[]).length===1;};
        // A missing event ID must not make independently sourced knowledge
        // disappear. Attach only to its exact frozen floor, never invent an
        // event relationship or spread this actor's claim to participants.
        if(category==='summaryView')card.awareness=[...awarenessFor([record.id]),...unlinkedBySource((record.sourceRefs??[]).map(r=>r.sourceId)).filter(a=>sharesSource(a,record))].filter(notLater);
        card.relatedEvents=[...new Map(related.map(e=>[e.id,e])).values()].map(e=>({id:e.id,sourceFloors:sourceFloors(e),title:recordTitle(e),participants:clone(e.participants??[]),location:clone(e.location??null),temporal:clone(e.temporal??e.storyTime??e.time??null),awareness:category==='summaryView'?clone(awarenessFor([e.id]).filter(a=>notLater(a)&&awarenessAssociationSupported(a,e))):[]}));
      }
      card.text=card.searchText=fullSearchText(card,description);
      if(card.relatedEvents?.length)card.text=card.searchText+='\n'+card.relatedEvents.map(e=>fullSearchText(e,'')).join('\n');
      const original=originalSourceText(card);
      if(original)card.localSearchText=`${card.searchText}\n${original}`;
      cards.push(card);
      yield;
    }
  }
  const attached=new Set(cards.filter(c=>c.category!=='awarenessChanges'&&c.category!=='summaryView').flatMap(c=>(c.awareness??[]).map(a=>a.id)));
  for(const card of cards)if(card.category==='awarenessChanges')card.standaloneRecall=!attached.has(card.id);
  return markMemoryStates(numericFactProjection([...markDiaryHistory(cards), ...knowledge.filter(r => !ignored.has(r.id))]));
}
function dateOnly(value) {
  const s = storyDateOf(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s ?? '')) return null;
  const n = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(n) && new Date(n).toISOString().slice(0, 10) === s ? { text: s, n } : null;
}
export function relativeStoryDate(value, now) {
  const d = dateOnly(value), current = dateOnly(now);
  if (!d || !current) return narrativeText(value);
  const delta = Math.round((d.n - current.n) / 86400000);
  const relative = ({ '-2': '前天', '-1': '昨天', 0: '今天', 1: '明天', 2: '后天' })[delta] ?? `${Math.abs(delta)}天${delta < 0 ? '前' : '后'}`;
  return `${narrativeText(value)}（${relative}）`;
}
function timeLines(time,settings){
  if(!hasStoryTime(time))return [];
  if(typeof time==='string')return [`故事时间：${relativeStoryDate(time,settings.storyDate)}`];
  const lines=[];
  for(const [key,label]of [['assertedAt','作出表述'],['occurredAt','事件发生'],['plannedFor','原定'],['actualAt','实际发生']])if(hasStoryTime(time[key])){
    if(key==='actualAt'&&hasStoryTime(time.occurredAt)&&stableStringify(time.actualAt)===stableStringify(time.occurredAt))continue;
    lines.push(`${label}：${relativeStoryDate(time[key],settings.storyDate)}`);
  }
  if(!lines.length)lines.push(`故事时间：${relativeStoryDate(time,settings.storyDate)}`);
  return lines;
}
function currentSceneTime(settings){
  const clock=settings.sceneClock;
  if(clock&&clock.status!=='known')return '';
  const date=clock?.date??settings.storyDate;
  if(!dateOnly(date))return '';
  return [date,clock?.period,clock?.time].filter(Boolean).join(' ');
}
function timeFocusPacket(records,settings,base,budget){
  const current=currentSceneTime(settings);
  const empty={text:'',eventCount:0,units:0,extraModelCalls:0,currentConfirmed:Boolean(current),recordIds:[]};
  if(!current)return empty;
  const lines=[`[本轮时间核对] 当前场景：${current}`],ids=[];
  const fits=rows=>estimateUnits(rows.join('\n'))<=200&&estimateUnits([base,rows.join('\n')].filter(Boolean).join('\n\n'))<=budget;
  if(!fits(lines))return empty;
  for(const record of records){
    if(ids.length===2)break;
    if(!['events','commitmentChanges','summaryView'].includes(record.category)||record.mergedParts?.length)continue;
    const t=record.temporal;
    const values=typeof t==='string'?[['发生',t]]:[['实际发生',t?.actualAt],['发生',hasStoryTime(t?.actualAt)&&stableStringify(t?.actualAt)===stableStringify(t?.occurredAt)?null:t?.occurredAt],['原定',t?.plannedFor]];
    const times=values.filter(([,value])=>dateOnly(value)).map(([label,value])=>`${label}：${relativeStoryDate(value,settings.storyDate)}`);
    if(!times.length)continue;
    const title=recordTitle(record).replace(/[\r\n]/gu,' ').slice(0,36);
    const state=record.state?`；${stateLabel(record.state)}`:'';
    const row=`${title}：${times.join('；')}${state}`;
    // The duplicate reminder yields to already adopted facts, never trims
    // their provenance or turns a past planned date into a completed event.
    if(!fits([...lines,row]))continue;
    lines.push(row);ids.push(record.id);
  }
  const text=lines.join('\n');
  return {...empty,text,eventCount:ids.length,units:estimateUnits(text),recordIds:ids};
}
function awarenessText(rows){
  return rows.map(a=>`${awarenessSubjectLabel(a)}：${narrativeText(a.knowledge??a.fact??a.content)}〔${awarenessLabel(a.status??a.knowledgeStatus)}；${viaLabel(a.via)}${hasStoryTime(a.learnedAt)?`；获知时间：${narrativeText(a.learnedAt)}`:''}${a.acquisitionEvidence?.method==='context-review-v1'&&a.acquisitionEvidence.access?`；获知范围（不可超出）：${narrativeText(a.acquisitionEvidence.access)}`:''}〕`).join('；');
}
function awarenessDedupeKey(row){
  const subject=foldName(awarenessSubjectLabel(row)||'');
  const status=String(row.status??row.knowledgeStatus??'known').toLocaleLowerCase();
  const fact=foldName(narrativeText(row.knowledge??row.fact??row.content)).replace(/[\s，。！？；：、,.!?;:]+/gu,'');
  return `${subject}|${status}|${fact}`;
}
function isAwarenessEmitted(row,emittedKeys){
  if(!emittedKeys||!emittedKeys.size)return false;
  return Boolean((row?.id&&emittedKeys.has(`id:${row.id}`))||emittedKeys.has(`k:${awarenessDedupeKey(row)}`));
}
function recordAwarenessEmitted(rows,emittedKeys){
  if(!emittedKeys)return;
  for(const row of rows??[]){
    if(!row)continue;
    if(row.id)emittedKeys.add(`id:${row.id}`);
    emittedKeys.add(`k:${awarenessDedupeKey(row)}`);
  }
}
function filterFreshAwareness(rows,emittedKeys,collectAwareness){
  const list=(rows??[]).filter(Boolean);
  if(!emittedKeys){collectAwareness?.(list);return list;}
  const localSeen=new Set();
  const fresh=[];
  for(const row of list){
    const key=awarenessDedupeKey(row);
    if(isAwarenessEmitted(row,emittedKeys)||localSeen.has(key))continue;
    localSeen.add(key);
    fresh.push(row);
  }
  if(fresh.length)collectAwareness?.(fresh);
  return fresh;
}
export function renderMemoryCard(card, settings = {}, { body=card.description, metadataOnly=false, detail=false, full=false, query=null, sourceContextSplit=false, injection=false, olderAttribute=false, omitModuleTitle=false, omitAwareness=false, emittedAwarenessKeys=null, emittedEventIds=null, collectAwareness=null, captureModule, captureRelatedContext, captureMetadataRanges }={}) {
  const moduleLabel=injection&&olderAttribute?'较早属性记录':card.category==='entityFactChanges'?'人物事实':CATEGORY_LABELS[card.category]??'记忆';
  const modulePrefix=injection&&!metadataOnly&&!omitModuleTitle?`[${moduleLabel}]\n`:'';
  if(modulePrefix)captureModule?.({key:stableStringify([card.category,card.customModuleId??null,olderAttribute]),prefix:modulePrefix});
  const knowledge=rows=>injection?compactAwarenessText(rows,{subjectLabel:awarenessSubjectLabel}):awarenessText(rows);
  if(card.mergedParts?.length){
    const parts=card.mergedParts;
    const guard=p=>stableStringify({temporal:p.temporal,location:p.location,state:p.state,epistemicStatus:p.epistemicStatus,perspective:p.perspective,awareness:(p.awareness??[]).map(({id,sourceRefs,eventRef,eventId,...a})=>a),followUps:p.followUps??[]});
    if(parts.every(p=>guard(p)===guard(parts[0]))){
      const {mergedParts,...single}=card;
      return renderMemoryCard({...single,temporal:parts[0].temporal,awareness:parts[0].awareness,followUps:parts[0].followUps},settings,{body,metadataOnly,detail,full,query,injection,olderAttribute,omitModuleTitle,omitAwareness,emittedAwarenessKeys,emittedEventIds,collectAwareness,captureModule,captureRelatedContext,captureMetadataRanges});
    }
    return modulePrefix+[injection?'[事件分段]':'[同一事件的分段记录；知情范围仅适用于各自片段，不自动扩散]',...parts.map((p,index)=>{
      const copy={...p};delete copy.mergeReview;
      const brief=detail||full?p.description:p.recallSummary||p.description;
      const excerpt=!detail&&!full&&query!==null?relevantPassage(p.description,p.recallSummary,query):'';
      return `${injection?`片段 ${index+1}`:`来源：${sourceFloors(p).map(n=>`第 ${n} 楼`).join('、')||'原记录'}`}\n${renderMemoryCard(copy,settings,{body:excerpt?`${brief}\n相关经过：${excerpt}`:brief,detail,full,query,injection,omitModuleTitle:injection,emittedAwarenessKeys,emittedEventIds,collectAwareness})}`;
    })].join('\n\n');
  }
  const repeatedKnowledge=injection&&card.category==='awarenessChanges'&&body===narrativeText(card.knowledge??card.fact??card.content);
  const lines = metadataOnly?[]:[injection?`${modulePrefix}${repeatedKnowledge?'':body}`:`[${CATEGORY_LABELS[card.category] ?? '记忆'}] ${body}`].filter(Boolean);
  if(card.stateHistorical)lines.push(injection?'记录状态：历史':'这是已被后续记录接续的历史状态，不作当前关系或待履行约定。');
  if(!injection&&card.stateHistoryIds?.length)lines.push(`当前记录；另有 ${card.stateHistoryIds.length} 条前序依据保留在历史，不重复注入旧状态。`);
  if(!injection&&card.category==='commitmentChanges'&&card.state==='unknown')lines.push('约定状态待核对：正文已保留，暂不自动注入。可在内容校对中单独修正，无需重新总结。');
  if(card.knowledgeReview?.status==='pending')lines.push(injection?'获知依据：待核对':'获知依据待核对：暂不把这条作为角色已知信息注入，可在内容校对中单独修正。');
  if(!injection&&card.category==='conflicts')lines.push('核对参考：保留分歧及原文结论；未解决不作事实，已否认不再当真。不由召回决定谁知情。');
  for(const warning of card.continuityWarnings??[])lines.push(`待确认：${warning}`);
  if(detail&&!full&&card.acquisitionEvidence?.method==='context-review-v1'){
    lines.push(`校对结论：${card.acquisitionEvidence.reason}`);
  }
  if(detail&&!full)for(const e of card.qualityEvidence??[])lines.push(`校对依据${Number.isInteger(e.floor)?` · 第 ${e.floor} 楼`:''}：「${e.quote}」`);
  if (Array.isArray(card.participants)&&card.participants.length)lines.push(`${sourceContextSplit?'本楼摘要参与人物':'参与人物'}：${narrativeText(card.participants)}`);
  if (card.location&&!/^(null|undefined|unknown)$/i.test(String(card.location).trim()))lines.push(`${sourceContextSplit?'本楼摘要地点':'地点'}：${narrativeText(card.location)}`);
  const names=[...(card.participants??[]),...(card.entities??[]).flatMap(e=>typeof e==='string'?[e]:[e.name,...(e.aliases??[])])].filter(n=>typeof n==='string');
  const topics=query===null?[]:tokenizeChinese(query).filter(t=>t.length>1&&!names.some(n=>n.includes(t))&&!/^(什么|怎么|为什么|这次|那个|这个|现在|是否|一下|告诉|关于|他们|她们)$/.test(t));
  const relevant=text=>full||detail||query===null||topics.some(t=>String(text).toLocaleLowerCase().includes(t));
  const viewpoints=(card.viewpoints??[]).filter(v=>relevant(`${v.content} ${v.context??''} ${v.target??''}`)).slice(0,full?Infinity:detail?8:2);
  const dialogues=(detail&&!full||settings.dialogueEnabled!==false?card.keyDialogues??[]:[]).filter(q=>(detail||!q.disabled)&&(relevant(`${q.text} ${q.context??''} ${q.meaning??''}`)||query!==null&&/原话|台词|说过什么/.test(query))).slice(0,full||detail?Infinity:2);
  for(const v of viewpoints)lines.push(`观念 / 态度：${v.holder}${v.target?` 对 ${v.target}`:''}：${v.content}${v.context?`〔${v.context}〕`:''}${v.basis?`（${epistemicLabel(v.basis)}）`:''}`);
  for(const q of dialogues)if(!full||!q.disabled)lines.push(`关键台词：${q.speaker}${q.to?` 对 ${q.to}`:''}：「${q.text}」${q.context?`〔${q.context}〕`:''}${q.meaning?`；体现：${q.meaning}`:''}${q.status==='historical'?(injection?'〔过去阶段〕':'〔过去阶段，不作当前承诺〕'):''}${q.disabled?'〔不再注入〕':''}${q.provenance==='user_authored'?'〔用户编写〕':''}`);
  if(!injection&&dialogues.length)lines.push('原话仅作当时语境的证据，不要求复读；说过不等于仍持相同态度。');
  if(card.category==='performanceHints')lines.push(injection?'演绎范围：来源情境':'演绎范围：本条仅证明来源情境中的表现，不凭一次经历推定每次必然如此；与本轮正文及当前阶段不符时不沿用。');
  if(full&&(card.innerLifeHistorical||card.innerLife?.status==='historical'))lines.push(injection?`心迹历程：${card.innerLife.stage}（过去阶段）`:`心迹历程：${card.innerLife.stage}（过去阶段，完整心迹按相关往事召回；不作当前状态）`);
  else if((detail&&!full||settings.journalEnabled!==false)&&innerLifeText(card,{injection}))lines.push(innerLifeText(card,{injection}));
  if(detail&&card.detailWarnings?.rejectedDialogues)lines.push(`提取提示：${card.detailWarnings.rejectedDialogues} 句台词未通过原话或说话人校验，未作为逐字引语保存。可在关键对话中人工补充。`);
  if(detail&&card.detailWarnings?.invalidInnerLife)lines.push('提取提示：心迹缺少所属角色、阶段或正文，本条未保存日记内容。');
  if (card.state) lines.push(`状态：${stateLabel(card.state)}`);
  if (card.mergeReview?.status==='pending') {
    lines.push(injection?'同一事件归属：待核对':'合并待核对：尚未确认与已有记录为同一次事件，暂存独立；不据此认定发生了两次。');
    if(detail)lines.push(`旧记录发生时间：${narrativeText(card.mergeReview.previousTime)||'未提取'}；本次提取：${narrativeText(card.mergeReview.proposedTime)||'未提取'}`);
  }
  if (card.epistemicStatus && card.epistemicStatus !== 'observed') lines.push(`性质：${epistemicLabel(card.epistemicStatus)}`);
  if (card.category === 'knowledge') lines.push(injection?'资料类型：外部设定':'外部设定资料：当前聊天分支事实优先，原作与计划不等于已经发生或角色已知情。');
  else if (!omitAwareness&&card.category==='awarenessChanges') {
    const fresh=injection?filterFreshAwareness([card],emittedAwarenessKeys,collectAwareness):[card];
    if(fresh.length)lines.push(`${injection?'当时知情：\n':'知情：'}${knowledge(fresh)}`);
  }
  else if (!omitAwareness&&card.awareness?.length) {
    const fresh=injection?filterFreshAwareness(card.awareness,emittedAwarenessKeys,collectAwareness):card.awareness;
    if(fresh.length)lines.push(`${injection?'当时知情：\n':'知情：'}${knowledge(fresh)}`);
  }
  else if(!injection&&detail&&!card.relatedEvents?.some(e=>e.awareness.length)&&['events','summaryView'].includes(card.category))lines.push('本条未关联知情记录，不等于无人知情；不能据此让所有角色知情。');
  if(detail||settings.timeProtection)lines.push(...timeLines(card.temporal,settings).map(line=>sourceContextSplit?`本楼摘要${line}`:line));
  if(!injection&&full&&['awarenessChanges','relationshipChanges','personaChanges','performanceHints'].includes(card.category)&&sourceFloors(card).length)lines.push(`记录${sourceLabel(card)}（来源顺序，不代替生效时间）`);
  if(card.category==='entityFactChanges'){
    // Preserve a chronology anchor even when the model supplied no validity
    // date. A source floor is evidence provenance, not an inferred effective date.
    if(!injection&&sourceFloors(card).length)lines.push(`属性记录${sourceLabel(card)}`);
    if(Object.hasOwn(card,'from')||Object.hasOwn(card,'oldValue')){
      const previous=Object.hasOwn(card,'from')?card.from:card.oldValue;
      lines.push(`原先取值：${previous===null?'空值（未提供具体旧值）':narrativeText(previous)}`);
    }
    if(hasStoryTime(factValidity(card,'validFrom')))lines.push(`${injection?'生效':'开始适用'}：${narrativeText(factValidity(card,'validFrom'))}`);
    if(hasStoryTime(factValidity(card,'validUntil')))lines.push(`${injection?'截至':'适用截至'}：${narrativeText(factValidity(card,'validUntil'))}`);
  }
  if(card.relatedEvents?.length&&(detail||card.category==='summaryView')){
    const start=lines.join('\n').length+(lines.length?1:0);
    if(injection&&emittedEventIds?.size&&card.relatedEvents.every(e=>emittedEventIds.has(e.id))){
      lines.push(`关联事件：${card.relatedEvents.map(e=>e.title).join('、')}（见上方事件）`);
    }else{
      lines.push(injection?'关联事件：':'关联事件（不代表全部发生在本楼，参与者不等于本楼全部在场）：');
      for(const e of card.relatedEvents){
        if(injection&&emittedEventIds?.has(e.id)){
          lines.push(`事件：${e.title}（见上方事件）`);
          continue;
        }
        lines.push(`事件：${e.title}`);
        if(e.participants.length)lines.push(`事件参与者：${narrativeText(e.participants)}`);
        if(e.location)lines.push(`事件地点：${narrativeText(e.location)}`);
        if(detail||settings.timeProtection)lines.push(...timeLines(e.temporal,settings));
        const freshRelAwareness=injection?filterFreshAwareness(e.awareness,emittedAwarenessKeys,collectAwareness):e.awareness;
        if(freshRelAwareness.length)lines.push(`${injection?'当时知情：\n':'截至本楼的知情记录：'}${knowledge(freshRelAwareness)}`);
        else if(!injection&&detail&&card.category==='summaryView')lines.push('该事件暂无可关联到本楼及此前的知情记录，不据参与者推断。');
      }
    }
    captureRelatedContext?.({start,end:lines.join('\n').length});
  }
  if(detail&&['events','summaryView'].includes(card.category)){
    if(!hasStoryTime(card.temporal)&&!card.relatedEvents?.some(e=>hasStoryTime(e.temporal)))lines.push('发生时间：尚未单独记录');
    if(!card.location&&!card.relatedEvents?.some(e=>e.location))lines.push('发生地点：尚未单独记录');
  }
  for (const f of card.followUps ?? []) lines.push(`后续：${recordDescription(f)}〔${stateLabel(f.state) ?? '未确认'}〕`);
  if(card.category==='personaChanges'){
    if(Object.hasOwn(card,'before')||Object.hasOwn(card,'after'))lines.push(`变化前：${narrativeText(card.before)}；变化后：${narrativeText(card.after)}`);
    lines.push(`变化人物：${narrativeText(card.subject??card.person??card.entity)}；针对对象：${narrativeText(card.object??card.objectRef)}`);
    lines.push(`适用情境与范围：${narrativeText(card.context)}；${narrativeText(scopeLabel(card.scope))}`);
    const validity=card.expiresAt??card.validUntil??card.term??card.duration;
    lines.push(validity?`有效期：${narrativeText(validity)}`:injection?'有效期：未确认':'有效期未确认；仅用于上述对象、情境与范围，不推定永久变化。');
  }else if (card.context || card.validUntil || card.term) lines.push(`适用范围：${narrativeText(card.context)} ${narrativeText(card.validUntil ?? card.term)}`);
  if(full){
    if(card.scope)lines.push(`记录范围：${narrativeText(scopeLabel(card.scope))}`);
    if(card.perspective)lines.push(`叙述视角：${narrativeText({perspective:card.perspective})}`);
    if(card.customModuleId)lines.push(`扩展模块：${card.customModuleId}${card.readonly?'（只读）':''}`);
  }
  if(captureMetadataRanges){
    let offset=0;
    const ranges=[];
    for(const line of lines){
      if(!/[\r\n]/.test(line)&&/^(参与人物|地点|故事时间|事件发生|作出表述|原定|实际发生|状态|性质|知情|后续)：/u.test(line))ranges.push({start:offset,end:offset+line.length});
      offset+=line.length+1;
    }
    captureMetadataRanges(ranges);
  }
  return lines.join('\n');
}
export function relevantPassage(body,brief,query){
  if(typeof body!=='string'||!brief)return '';
  const tokens=[...new Set(tokenizeChinese(query).filter(t=>t.length>1&&!String(brief).toLocaleLowerCase().includes(t)))];
  if(!tokens.length)return '';
  const sentences=body.match(/[^。！？\n]+[。！？]?/g)??[body];
  const ranked=sentences.map((text,i)=>({i,score:tokens.filter(t=>text.toLocaleLowerCase().includes(t)).length})).filter(s=>s.score).sort((a,b)=>b.score-a.score||a.i-b.i);
  if(!ranked.length)return '';
  const n=ranked[0].i;
  // Keep neighbouring sentences so a refusal/cancellation after an action is
  // not silently stripped. Never truncate inside a sentence.
  return sentences.slice(Math.max(0,n-1),n+2).join('');
}
export function recallCardsAsOf(cards,throughFloor,records){
  const past=asOf(cards,throughFloor);
  if(past===cards || !records)return past;
  const allowed=new Set(past.map(c=>c.id));
  const subset={};
  for(const key of Object.keys(CATEGORY_LABELS)){
    subset[key]=(records[key]??[]).filter(r=>allowed.has(r.id));
  }
  const joined=memoryCards(subset,{includeAwareness:true,throughFloor});
  const byId=new Map(joined.map(c=>[c.id,c]));
  return past.map(c=>c.customModuleId || c.mergedParts || c.sourceOrderResolved ? c : byId.get(c.id)??c);
}

export function selectRecallCards(cards, settings, {includeAwareness=false,projectSource=true,customModules=[],excludeCardIds=null}={}) {
  const excluded=excludeCardIds instanceof Set ? excludeCardIds : new Set(excludeCardIds??[]);
  function eligible(c){
    if(!c || c.hidden || c.is_hidden || c.disabled===true || excluded.has(c.id) ||
      ['retracted','superseded'].includes(c.lifecycleState) || c.knowledgeReview?.status==='pending')return false;
    if(c.category==='commitmentChanges' && c.state==='unknown')return false;
    if(c.journalOnly && (settings.journalEnabled===false || !c.innerLife?.text || c.innerLife.disabled))return false;
    if(c.category==='conflicts' && !c.sourceRefs?.length)return false;
    if(c.category==='awarenessChanges' && !includeAwareness && c.standaloneRecall!==true)return false;
    if(c.category==='performanceHints' && settings.performanceEnabled===false)return false;
    if(c.category==='knowledge' && settings.knowledgeEnabled===false)return false;
    const tag=parseModuleField(factKey(c));
    if(tag || c.customModuleId){
      const mod=customModules.find(m=>m.id===(tag?.moduleId??c.customModuleId));
      return mod?.enabled===true && !mod.disabled && !mod.archived &&
        mod.fields?.some(f=>f.id===(tag?.fieldId??c.fieldId) && !f.disabled) &&
        (mod.inject || mod.recallMode==='always' || mod.recallMode==='search' || mod.recallMode==null);
    }
    return c.customInject!==false && (settings.personaEnabled!==false ||
      !['entityFactChanges','personaChanges','relationshipChanges','awarenessChanges'].includes(c.category));
  }
  function project(card){
    let row=card;
    for(const key of ['keyDialogues','focusDialogues','beats','awareness','followUps','relatedEvents']){
      if(!Array.isArray(card[key]) || !card[key].length)continue;
      const dialogue=key==='keyDialogues'||key==='focusDialogues';
      const values=dialogue ? (settings.dialogueEnabled===false?[]:card[key].filter(q=>!q?.disabled))
        : card[key].filter(eligible).map(project);
      if(values.length!==card[key].length || values.some((v,i)=>v!==card[key][i]))row={...row,[key]:values};
    }
    if(row!==card && (card.searchText || card.localSearchText)){
      row.text=row.searchText=fullSearchText(row,row.description);
      delete row.localSearchText;
    }
    return projectSource?projectSourceForRecall(row,settings.narrativeExtraction??''):row;
  }
  return cards.filter(eligible).map(project);
}
export async function selectRecallCardsAsync(cards,settings,{signal,...options}={}){
  throwIfAborted(signal);
  const selected=[];let nextYield=Date.now()+8;
  for(const card of cards){
    selected.push(...selectRecallCards([card],settings,options));
    if(cards.length>=256&&Date.now()>=nextYield){await yieldLocalWork({prioritized:false});throwIfAborted(signal);nextYield=Date.now()+8;}
  }
  return selected;
}
function assertRecallIds(cards){
  const ids=new Set();
  for(const card of cards){
    if(typeof card.id!=='string' || !card.id.trim() || ids.has(card.id))throw new Error('recall snapshot contains missing or duplicate IDs');
    ids.add(card.id);
  }
}

export async function prepareRecallIndex(cache, cards, settings, { scopeKey, revision, signal } = {}) {
  throwIfAborted(signal);
  if(typeof scopeKey!=='string' || !scopeKey || revision===undefined)throw new Error('recall cache requires scope and snapshot revision');
  return {index:null,stats:{status:'skipped',size:0,added:0,reindexed:0,metadata:0,removed:0}};
}

export async function recallMemory(cards, query, settings, { reranker = null, signal, indexCache = null, scopeKey, revision, dictionary = null, focusQuery = query, sceneContext = '', dossierPeople = [], playerName = '', playerSpeaker = '', castingOverrides = {}, directiveOverrides = {}, customModules = [], starredFloors = [], directoryOverrides = {}, excludeCardIds = null, includeDirectory = true, liveChat = null, throughFloor = null, records = null, deliveredState = null, triggeredCast = [], triggeredPairs = [], triggeredTopics = [] } = {}) {
  if (settings.sceneClock) settings = { ...settings, storyDate: settings.sceneClock.status === 'known' ? settings.sceneClock.date ?? '' : '' };
  throwIfAborted(signal);
  if(settings.retrievalBudgetUnits===0)return recallMemoryMemo2([],query,settings,{focusQuery,includeDirectory,revision});
  if(indexCache && !reranker && (typeof scopeKey !== 'string' || !scopeKey || revision === undefined))
    throw new Error('recall cache requires scope and snapshot revision');
  cards=selectRecallCards(recallCardsAsOf(cards,throughFloor,records),settings,{customModules,excludeCardIds});
  assertRecallIds(cards);
  return recallMemoryMemo2(cards, query, settings, {
    reranker,
    signal,
    indexCache,
    revision,
    dictionary,
    focusQuery,
    sceneContext,
    triggeredCast,
    triggeredPairs,
    triggeredTopics,
    dossierPeople,
    playerName: playerName || playerSpeaker,
    castingOverrides, directiveOverrides,
    customModules,
    starredFloors,
    directoryOverrides,
    includeDirectory,
    sceneTime: currentSceneTime(settings),
    liveChat:Number.isSafeInteger(throughFloor)&&throughFloor>=0?liveChat?.slice(0,throughFloor+1):liveChat,
    deliveredState,
    scopeKey,
  });
}
