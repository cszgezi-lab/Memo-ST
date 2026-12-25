import { LocalBM25Index, retrieveMemories, tokenizeChinese } from './retrieval.js';
import { estimateUnits, clone, stableStringify, throwIfAborted, yieldLocalWork } from './utils.js';
import { buildDictionary, dictionaryQuery,enrichRetrievalMetadata } from './product-dictionary.js';
import { fullSearchText, narrativeText, recordTitle, sourceFloors, sourceLabel, stateLabel, awarenessLabel, viaLabel, relationLabel, epistemicLabel, fieldLabel,scopeLabel,compactAwarenessText } from './product-narrative.js';
import { hasStoryTime, storyDateOf } from './temporal.js';
import { coveredRecallRecord, recallSelectionReason, nameOnlyRecallCandidates, coverLocalQuestionParts, coverLocalQuestionPartsAsync, recallActorFilter, recallRelationshipScope, structuredRecallMatch, hasSubstantiveRecallMatch, extractSceneSignals, classifyPersonIntent } from './product-recall-packing.js';
import { factValue, factImportance, fullCharacterGroups, currentAttributeRecords, awarenessSubjectLabel, characterRecordSubjects, explicitSubjectNames, PERSON_RECORD_CATEGORIES, factKey, numericFactProjection, healFactRecordForDisplay } from './product-person-profiles.js';
import {foldName} from './persona-identity.js';
import {markMemoryStates,memoryHistoryIntent} from './memory-current-state.js';
import { compileEventPacket } from './product-event-packet.js';
import { factValidity, awarenessAssociationSupported } from './memory-evidence.js';
import { originalSourceText, sourceRecallExcerpt, sourceQuote, evidenceTerms, sourceEvidenceQuery, projectSourceForRecall } from './source-recall-evidence.js';
import { innerLifeText, importantDialoguePacket,markDiaryHistory,characterKeepsakes } from './character-journal.js';
import { skillEvidencePacket } from './product-skill-evidence.js';
import { extractLatestPointTime } from './memo2-schema.js';
import { recallMemoryMemo2 } from './memo2-recall.js';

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

function* memoryCardSteps(records = {}, { hidden = [], knowledge = [], includeAwareness = false } = {}) {
  const ignored = new Set(hidden);
  const cards = [];
  const visible=r=>!ignored.has(r.id)&&!['retracted','superseded'].includes(r.lifecycleState);
  const links=r=>[r.eventRef,r.eventId,r.sourceEventId,r.recordRef,...(r.eventRefs??[]),...(r.eventIds??[])].filter(Boolean);
  const events=(records.events??[]).filter(visible),eventById=new Map(events.map(e=>[e.id,e]));
  const sourcedFloorDetails=new Map();
  for(const floor of records.summaryView??[])if(visible(floor))for(const id of links(floor)){
    const event=eventById.get(id);
    if(!event||!sharesSource(floor,event))continue;
    const detail=recordDescription({...floor,category:'summaryView'});
    if(!detail)continue;
    if(!sourcedFloorDetails.has(id))sourcedFloorDetails.set(id,[]);
    sourcedFloorDetails.get(id).push(detail);
  }
  const eventsBySource=dependencyIndex(events,e=>(e.sourceRefs??[]).map(r=>r.sourceId));
  const knowledgeRows=(records.awarenessChanges??[]).filter(r=>visible(r)&&r.knowledgeReview?.status!=='pending');
  const awarenessFor = dependencyIndex(knowledgeRows,links);
  const unlinkedBySource=dependencyIndex(knowledgeRows.filter(a=>!links(a).length),a=>(a.sourceRefs??[]).map(r=>r.sourceId));
  const commitments=markMemoryStates((records.commitmentChanges??[]).filter(visible).map(r=>({...r,category:'commitmentChanges'})));
  const commitmentById=new Map(commitments.map(r=>[r.id,r]));
  const rawCommitmentById=new Map((records.commitmentChanges??[]).map(r=>[r.id,r]));
  const followUpLinks=a=>[a.eventRef,a.completionOf,a.correctionOf,a.supersedes,...(a.eventRefs??[])];
  const followUpsFor = dependencyIndex(commitments.filter(r=>r.state!=='unknown'&&!r.stateHistorical).map(r=>rawCommitmentById.get(r.id)), a => [...followUpLinks(a),...(commitmentById.get(a.id)?.stateHistoryIds??[]).flatMap(id=>followUpLinks(commitmentById.get(id)??{}))]);
  for (const category of Object.keys(CATEGORY_LABELS)) {
    if (category==='knowledge'||category==='awarenessChanges'&&!includeAwareness)continue;
    for (const record of records[category] ?? []) {
      if(record.journalOnly&&!record.innerLife?.text)continue;
      if (ignored.has(record.id) || ['retracted', 'superseded'].includes(record.lifecycleState)) continue;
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
        card.relatedEvents=[...new Map(related.map(e=>[e.id,e])).values()].map(e=>({id:e.id,title:recordTitle(e),participants:clone(e.participants??[]),location:clone(e.location??null),temporal:clone(e.temporal??e.storyTime??e.time??null),awareness:category==='summaryView'?clone(awarenessFor([e.id]).filter(a=>notLater(a)&&awarenessAssociationSupported(a,e))):[]}));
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
export function expandAliases(query, aliases = '') {
  let out = query;
  for (const line of aliases.split('\n')) { const names = line.split(/[=,，]/).map(s => s.trim()).filter(Boolean); if (names.length && names.some(n => query.includes(n))) out += ` ${names.join(' ')}`; }
  return out;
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
export function selectRecallCards(cards, settings, {includeAwareness=false,projectSource=true}={}) {
  cards=cards.filter(c=>!(c.category==='commitmentChanges'&&c.state==='unknown'));
  cards=cards.filter(c=>c.knowledgeReview?.status!=='pending');
  cards=cards.filter(c=>!c.journalOnly||(settings.journalEnabled!==false&&c.innerLife?.text&&!c.innerLife.disabled));
  return cards.filter(c => c.customInject !== false && (includeAwareness||c.category !== 'awarenessChanges'||c.standaloneRecall===true) && !['retracted', 'superseded'].includes(c.lifecycleState) && (c.category !== 'conflicts'||c.sourceRefs?.length>0) && (settings.personaEnabled || !['entityFactChanges','personaChanges','relationshipChanges','awarenessChanges'].includes(c.category)) && (settings.performanceEnabled || c.category !== 'performanceHints') && (settings.knowledgeEnabled || c.category !== 'knowledge')).map(c=>projectSource?projectSourceForRecall(c,settings.narrativeExtraction??''):c);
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
export async function prepareRecallIndex(cache, cards, settings, { scopeKey, revision, signal } = {}) {
  if (revision === undefined) throw new Error('recall cache requires a snapshot revision');
  const selected=await selectRecallCardsAsync(cards,settings,{signal});
  return cache.prepare(selected, { scopeKey, revision: { snapshot: revision, persona: settings.personaEnabled, performance: settings.performanceEnabled, knowledge: settings.knowledgeEnabled,journal:settings.journalEnabled,reading:settings.narrativeExtraction??'' }, k1: settings.bm25K1, b: settings.bm25B, signal });
}

/** Persona modular budget planner (U209, 2026-09-25).
 *
 * Goal: cut the dossier character text down to a budget without changing
 * the meaning of "current" or breaking the awareness link to history.
 *
 * Hard constraints (do NOT relax these without re-deriving the tests):
 *  1. Field group = one person + one raw `fieldKey`. A whole group is
 *     selected together; mixed-floor disputes stay together.
 *  2. Required fields (identity, school, residence, plus user-registered
 *     key set in `settings.personaRequiredKeys`) are kept BEFORE anything
 *     optional is considered.
 *  3. Awareness rows that satisfy the existing visibility / lifecycle /
 *     injection gates are collected first; an awareness attached to a
 *     field the budget later drops must STILL appear.
 *  4. `coveredStandingIds` must include only IDs whose content will be
 *     rendered. The retrieval filter relies on this; an optimistic set
 *     produces real-world omissions.
 *  5. The planner must run BEFORE `standingIds/fullIds` are built and
 *     BEFORE `retrieveMemories` is called. Putting it after creates the
 *     classic "we filtered out what we then failed to render" cycle.
 *  6. Disabled switch (settings.personaModularBudget !== true) returns a
 *     plan whose `coveredStandingIds` mirrors the original standingIds
 *     set exactly. The character text it emits must be byte-equal to the
 *     pre-planner text otherwise consumers see a regression in trace.
 *
 * What is intentionally NOT in this planner:
 *  - It does not call models, does not rewrite records, does not touch the
 *    user's original store. The function is a pure planner over the
 *    `attributePlan` already in memory.
 *  - It does not change rendering semantics. Compact renderers belong to
 *    a follow-up; today it reuses the field-by-field dossier renderer.
 *  - It does not decide omission from recall. A field deferred here may
 *    still come back via ordinary retrieval if the query names it.
 */
function classifyFieldModule(fieldKey) {
  // Plain keys first; fieldLabel fallback is documented in product-narrative.
  const key = String(fieldKey ?? '').toLowerCase();
  if (!key) return 'misc';
  if (['identity','name','姓名','名字','entity','entityid'].includes(key)) return 'identity';
  if (['school','class','grade','学校','班级','年级','学部'].includes(key)) return 'school';
  if (['residence','home','address','住所','住址','居住地','住处'].includes(key)) return 'residence';
  if (['ability','skill','abilities','skills','能力','技能','专长'].includes(key)) return 'ability';
  if (['preference','habit','preferences','habits','爱好','习惯','偏好'].includes(key)) return 'preference';
  return 'misc';
}

function renderStandingRecords(records,settings){
  const parts=[];let pending=null;
  const flush=()=>{if(pending){parts.push(['[当时知情]',compactAwarenessText(pending.records,{subjectLabel:awarenessSubjectLabel}),pending.tail].filter(Boolean).join('\n'));pending=null;}};
  for(const record of records){
    const view={...record,innerLife:null,innerLifeHistorical:false};
    const options={body:record.description??'',detail:true,full:true,injection:true,omitModuleTitle:true};
    const renderSettings={...settings,timeProtection:true};
    const fact=narrativeText(record.knowledge??record.fact??record.content);
    const simple=record.category==='awarenessChanges'&&(record.description??'')===fact&&
      !['keyDialogues','viewpoints','followUps','continuityWarnings'].some(key=>record[key]?.length)&&
      !record.stateHistorical&&!record.stateHistoryIds?.length&&!record.mergeReview&&!record.knowledgeReview;
    if(!simple){flush();parts.push(renderMemoryCard(view,renderSettings,options));continue;}
    const tail=renderMemoryCard({...view,relatedEvents:[]},renderSettings,{...options,detail:false,metadataOnly:true,omitAwareness:true});
    // Same links AND complete linked snapshots. Sharing a person or date
    // cannot make separate events or A -> B -> A snapshots interchangeable.
    const key=stableStringify({tail,eventRef:record.eventRef??null,eventId:record.eventId??null,eventRefs:record.eventRefs??[],relatedEvents:record.relatedEvents??[],temporal:record.temporal??null,perspective:record.perspective??null,state:record.state??null,epistemicStatus:record.epistemicStatus??null});
    if(pending?.key!==key){flush();pending={key,tail,records:[]};}
    pending.records.push(record);
  }
  flush();return parts.filter(Boolean).join('\n\n');
}

const AWARENESS_STOP_TERMS=/^(?:知道|不知|知情|得知|听说|隐瞒|瞒着|已经|此前|之前|以前|当时|现在|后来|他们|她们|我们|你们|事情|情况|内容|消息|信息|这个|那个|什么|怎么|为什么|如何|是否|没有|不能|可以|应该|一下|告诉|关于|以及|相关|刚才|顺带|顺便|提起|提到)$/u;
const GUARD_AWARENESS_STATUS=new Set(['explicitly_unaware','mistaken','suspected']);

export function scoreAwarenessRelevance(row,{topicTokens=[],sceneTopicTerms=[],role='present',explicitAwarenessAsk=false,selectedEventIds=null}={}){
  const text=foldName([row.knowledge,row.fact,row.content,row.description,row.title,row.context].filter(Boolean).join('\n'));
  const cleanTopics=[...new Set((topicTokens??[]).map(t=>foldName(t)).filter(t=>[...t].length>=2&&!AWARENESS_STOP_TERMS.test(t)))];
  const cleanScene=[...new Set((sceneTopicTerms??[]).map(t=>foldName(t)).filter(t=>[...t].length>=2&&!AWARENESS_STOP_TERMS.test(t)))];
  const sceneHits=cleanScene.filter(t=>text.includes(t));
  const longHits=cleanTopics.filter(t=>[...t].length>=3&&text.includes(t));
  const shortHits=cleanTopics.filter(t=>[...t].length===2&&text.includes(t));
  const distinctShortPair=shortHits.length>=2&&shortHits.some((a,i)=>shortHits.slice(i+1).some(b=>![...a].some(ch=>b.includes(ch))));
  const hasSubstantiveTopic=sceneHits.length>0||longHits.length>0||distinctShortPair;
  const status=String(row.status??row.knowledgeStatus??'known').toLocaleLowerCase();
  const isGuard=GUARD_AWARENESS_STATUS.has(status);
  const refs=[row.eventRef,row.eventId,row.sourceEventId,...(row.eventRefs??[])].filter(Boolean);
  const eventMatched=Boolean(selectedEventIds?.size&&refs.some(id=>selectedEventIds.has(id)));
  let keep=false;
  if(role==='casual'){
    // Off-stage casual mentions only surface awareness directly tied to the active topic/event.
    keep=hasSubstantiveTopic||eventMatched;
  }else if(role==='queried'){
    keep=hasSubstantiveTopic||eventMatched||explicitAwarenessAsk||(isGuard&&shortHits.length>=1);
  }else{
    keep=hasSubstantiveTopic||eventMatched||explicitAwarenessAsk||(isGuard&&shortHits.length>=1);
  }
  const latestFloor=Math.max(-1,...sourceFloors(row));
  const importance=recordImportance(row);
  const score=(isGuard?10:0)+sceneHits.length*8+longHits.length*6+shortHits.length*3+(eventMatched?5:0)+importance*0.4+Math.min(2,Math.max(0,latestFloor/1000));
  return {keep,score,isGuard,hasSubstantiveTopic,latestFloor,importance};
}

const CASUAL_STATUS_KEY=/^(?:状态|当前状态|近况|去向|伤势|健康|处境|status|condition)$/iu;

export async function buildPersonaBudgetPlan(attributePlan, settings, { focusQuery='', sceneTopics=[], personRoles=null, topicTokens=[], explicitAwarenessAsk=false, renderPlan } = {}) {
  // Planner-side defaults: modular budgeting is ON by default so a casual
  // mention never dumps an unbounded dossier or dozens of unrelated awareness
  // blocks, while on-stage characters retain rich context and anti-amnesia
  // standing awareness. Explicit `personaModularBudget: false` keeps legacy mode.
  const personasEnabled = settings.personaModularBudget !== false;
  const personaBudgetChars = Number.isFinite(settings.personaBudgetChars) && settings.personaBudgetChars > 0
    ? Math.floor(settings.personaBudgetChars)
    : 5600;
  const requiredKeys = new Set([
    'identity','name','姓名','名字',
    'school','class','grade','学校','班级','年级',
    'residence','home','address','住所','住址',
    ...((settings.personaRequiredKeys ?? []).map(k => String(k).toLowerCase()))
  ]);
  const topN = Number.isInteger(settings.personaAbilityTopN) && settings.personaAbilityTopN >= 0
    ? settings.personaAbilityTopN
    : 999; // 0 means "drop abilities entirely"; large default keeps prior behaviour.
  const roleOf = subject => personRoles?.get?.(foldName(subject)) ?? 'present';
  const roleRank = role => role === 'present' ? 0 : role === 'queried' ? 1 : 2;
  const rawTopics = Array.isArray(topicTokens) && topicTokens.length ? topicTokens : tokenizeChinese(focusQuery ?? '');
  const cleanTopics = [...new Set(rawTopics.map(t => foldName(t)).filter(t => [...t].length >= 2 && !AWARENESS_STOP_TERMS.test(t)))];
  const cleanScene = [...new Set((sceneTopics ?? []).map(t => foldName(t)).filter(t => [...t].length >= 2))];
  const fieldTopicScore = field => {
    const subjectFold = foldName(field.subject ?? '');
    const blob = foldName([field.key, ...field.records.map(r => `${r.fieldLabel ?? ''} ${factValue(r) ?? ''}`)].join('\n'));
    let score = 0;
    for (const term of cleanScene) if (term !== subjectFold && blob.includes(term)) score += 6;
    for (const term of cleanTopics) if (term !== subjectFold && blob.includes(term)) score += [...term].length >= 3 ? 4 : 2;
    return score;
  };

  // Build field-group view. Preserve every current record; required flag is
  // computed from the module classification so future "registration" of
  // additional required keys via settings works without code changes.
  const fields = [];
  const allAwarenessRows = [];
  const admittedAwarenessRows = [];
  const deferredAwarenessIds = new Set();
  const seenAwarenessKeys = new Set();

  for (const group of attributePlan) {
    const role = roleOf(group.subject);
    const byKey = new Map();
    const awarenesses = [];
    for (const record of [
      ...group.current,
      ...group.records.filter(item => item.category === 'awarenessChanges'),
    ]) {
      if (record.category === 'awarenessChanges') {
        awarenesses.push(record);
        continue;
      }
      const key = factKey(record);
      if (!key) continue;
      if (!byKey.has(key)) {
        const moduleName = classifyFieldModule(key);
        byKey.set(key, {
          subject: group.subject,
          role,
          key,
          module: moduleName,
          records: [],
          importance: 0,
          latestFloor: -1,
          topicScore: 0,
          required: requiredKeys.has(String(key).toLowerCase()),
        });
      }
      byKey.get(key).records.push(record);
    }
    for (const field of byKey.values()) {
      field.importance = Math.max(0, ...field.records.map(factImportance));
      field.latestFloor = Math.max(-1, ...field.records.flatMap(r => sourceFloors(r)));
      field.topicScore = fieldTopicScore(field);
    }
    fields.push(...byKey.values());
    allAwarenessRows.push(...awarenesses);

    if (!personasEnabled) {
      for (const awareness of awarenesses) {
        fields.push({
          subject: group.subject,
          role,
          key: `awareness:${awareness.id ?? fields.length}`,
          module: 'awareness',
          records: [awareness],
          importance: 0,
          latestFloor: -1,
          topicScore: 0,
          required: false,
        });
      }
    } else {
      const cap = role === 'present' ? 8 : role === 'queried' ? 5 : 1;
      const scored = awarenesses.map(row => ({
        row,
        eval: scoreAwarenessRelevance(row, { topicTokens: cleanTopics, sceneTopicTerms: cleanScene, role, explicitAwarenessAsk }),
      }));
      const kept = scored
        .filter(item => item.eval.keep)
        .sort((a, b) => b.eval.score - a.eval.score || b.eval.latestFloor - a.eval.latestFloor);
      const chosenIds = new Set();
      for (const item of kept) {
        if (chosenIds.size >= cap) break;
        const dk = awarenessDedupeKey(item.row);
        if (seenAwarenessKeys.has(dk)) continue;
        seenAwarenessKeys.add(dk);
        chosenIds.add(item.row.id);
        admittedAwarenessRows.push(item.row);
      }
      // Anti-amnesia standing reserve for ON-STAGE (`present`) and EXPLICITLY
      // QUERIED (`queried`) actors: retain recent, high-importance, or guard
      // awareness rows even when the player's current sentence didn't repeat
      // the exact keyword; casual off-stage asides still receive 0 reserve.
      if ((role === 'present' || role === 'queried') && chosenIds.size < cap) {
        const standingMax = Math.min(cap - chosenIds.size, role === 'present' ? 4 : 2);
        let addedStanding = 0;
        const standingCandidates = scored
          .filter(item => !chosenIds.has(item.row.id) && (role === 'present'
            ? (item.eval.isGuard || item.eval.importance >= 4 || item.eval.latestFloor >= 0)
            : (item.eval.isGuard || item.eval.importance >= 6)))
          .sort((a, b) => (b.eval.isGuard ? 1 : 0) - (a.eval.isGuard ? 1 : 0) || b.eval.latestFloor - a.eval.latestFloor || b.eval.importance - a.eval.importance);
        for (const item of standingCandidates) {
          if (addedStanding >= standingMax) break;
          const dk = awarenessDedupeKey(item.row);
          if (seenAwarenessKeys.has(dk)) continue;
          seenAwarenessKeys.add(dk);
          chosenIds.add(item.row.id);
          admittedAwarenessRows.push(item.row);
          addedStanding++;
        }
      }
      for (const row of awarenesses) {
        if (!chosenIds.has(row.id)) deferredAwarenessIds.add(row.id);
      }
    }
  }

  // Awareness rows attached to attribute fields (off-mode retains all; on-mode
  // retains admitted standalone awareness plus topic-relevant attached rows).
  const awarenessRows = personasEnabled
    ? admittedAwarenessRows
    : fields.flatMap(field =>
        field.records.flatMap(record =>
          record.category === 'awarenessChanges' ? [record] : (record.awareness ?? [])
        )
      );

  const defaultRenderPlan = (selectedFields, awareness) => {
    const selectedSet = new Set(selectedFields);
    const records = fields.filter(f => selectedSet.has(f)).flatMap(f => f.records);
    const knowledgeKey = r => awarenessDedupeKey(r);
    const coveredKnowledge = new Set(records.flatMap(r => r.category === 'awarenessChanges' ? [r] : (r.awareness ?? [])).map(knowledgeKey));
    for (const row of awareness) {
      if (!coveredKnowledge.has(knowledgeKey(row))) {
        records.push({ ...row, category: 'awarenessChanges', description: row.description ?? narrativeText(row.knowledge ?? row.fact ?? row.content) });
        coveredKnowledge.add(knowledgeKey(row));
      }
    }
    const groups = new Map();
    for (const record of records) {
      const subject = record.entity
        ?? record.entityId
        ?? (record.category === 'awarenessChanges' ? awarenessSubjectLabel(record) : null)
        ?? fields.find(f => f.records.includes(record))?.subject
        ?? '';
      if (!groups.has(subject)) groups.set(subject, []);
      groups.get(subject).push(record);
    }
    const parts = [];
    const rendered = [];
    for (const [subject, groupRecords] of groups) {
      const text = renderStandingRecords(groupRecords, settings);
      rendered.push(...groupRecords);
      if (text) parts.push(`${groupRecords.every(r => r.category === 'awarenessChanges') ? '' : `[当前属性：${subject || '未注明人物'}]\n`}${text}`);
    }
    const header = '[人物当前记录]';
    const text = parts.length ? [header, ...parts].filter(Boolean).join('\n\n') : '';
    return { text, renderedRecords: rendered };
  };
  const renderer = typeof renderPlan === 'function' ? renderPlan : defaultRenderPlan;

  // ----- Off-mode: faithful mirror of the original character pipeline.
  if (!personasEnabled) {
    const allChosenRecords = fields.flatMap(f => f.records);
    const allChosen = allChosenRecords.map(record => ({ record, body: record.description ?? '' }));
    const emittedAwarenessKeys = new Set();
    const defaultPlan = {
      characterText: '',
      characterChosen: allChosen,
      coveredCurrentIds: new Set(allChosenRecords.map(r => r.id)),
      coveredAwarenessIds: new Set(awarenessRows.map(r => r.id)),
      coveredStandingIds: new Set(attributePlan.flatMap(group => [
        ...group.current.map(r => r.id),
        ...group.records.filter(r => r.category === 'awarenessChanges').map(r => r.id),
      ])),
      deferredCurrentIds: new Set(),
      deferredAwarenessIds: new Set(),
      emittedAwarenessKeys,
      characterParts: [],
      decisions: [],
      awarenessRows,
      stats: {
        mode: 'current_fields',
        targetChars: personaBudgetChars,
        actualChars: 0,
        actualUnits: 0,
        requiredChars: 0,
        overBudget: false,
        overflowChars: 0,
        selectedFieldKeys: fields.map(f => ({ subject: f.subject, key: f.key, module: f.module, importance: f.importance })),
        deferredFieldKeys: [],
        olderExcludedIds: 0,
        unknownFieldKeys: 0,
        standaloneAwarenessCount: awarenessRows.filter(r => r.category === 'awarenessChanges').length,
        attachedAwarenessCount: awarenessRows.filter(r => r.category !== 'awarenessChanges').length,
        retainedAwarenessCount: awarenessRows.length,
        omittedAwarenessCount: 0,
      },
    };
    const coveredSeen = [];
    const grouped = new Map();
    for (const r of allChosenRecords) {
      const subject = r.entity ?? r.entityId ?? (r.category === 'awarenessChanges' ? awarenessSubjectLabel(r) : '');
      const covered = r.category === 'awarenessChanges' ? null : coveredRecallRecord(r, r.description ?? '', coveredSeen);
      if (covered) continue;
      coveredSeen.push({ record: r, body: r.description ?? '' });
      if (!grouped.has(subject)) grouped.set(subject, []);
      grouped.get(subject).push(r);
      recordAwarenessEmitted(r.category === 'awarenessChanges' ? [r] : (r.awareness ?? []), emittedAwarenessKeys);
    }
    const parts = [];
    for (const [subject, recs] of grouped) {
      const text = renderStandingRecords(recs, settings);
      if (text) parts.push(`${recs.every(r => r.category === 'awarenessChanges') ? '' : `[当前属性：${subject || '未注明人物'}]\n`}${text}`);
    }
    defaultPlan.characterParts = parts;
    defaultPlan.characterText = parts.length ? ['[人物当前记录]', ...parts].join('\n\n') : '';
    defaultPlan.stats.actualChars = defaultPlan.characterText.length;
    defaultPlan.stats.actualUnits = defaultPlan.characterText.length ? estimateUnits(defaultPlan.characterText) : 0;
    return defaultPlan;
  }

  // ----- On-mode: role-tiered, topic-aware modular budgeting.
  const compare = (a, b) =>
    roleRank(a.role) - roleRank(b.role)
    || b.topicScore - a.topicScore
    || (a.module === 'identity' ? 0 : 1) - (b.module === 'identity' ? 0 : 1)
    || b.importance - a.importance
    || b.latestFloor - a.latestFloor
    || String(a.subject).localeCompare(String(b.subject))
    || String(a.key).localeCompare(String(b.key));

  const deferred = [];
  // Casual off-stage mentions only keep compact identity/topic-matched fields
  // (at most 2 fields and <= 360 chars per person), never a full dossier dump.
  const eligibleFields = [];
  const casualCountBySubject = new Map();
  const casualCharsBySubject = new Map();
  for (const field of [...fields].sort(compare)) {
    if (field.role !== 'casual') {
      eligibleFields.push(field);
      continue;
    }
    const subjectKey = foldName(field.subject);
    const isIdentity = field.module === 'identity';
    const isActiveStatus = CASUAL_STATUS_KEY.test(String(field.key ?? '').trim());
    if (!isIdentity && !isActiveStatus && field.topicScore <= 0) {
      deferred.push({ field, reason: 'casual_mention_cap' });
      continue;
    }
    const count = casualCountBySubject.get(subjectKey) ?? 0;
    const chars = casualCharsBySubject.get(subjectKey) ?? 0;
    const fieldChars = field.records.reduce((n, r) => n + String(r.description ?? '').length, 0);
    if (count >= 2 || (count > 0 && chars + fieldChars > 360)) {
      deferred.push({ field, reason: 'casual_mention_cap' });
      continue;
    }
    casualCountBySubject.set(subjectKey, count + 1);
    casualCharsBySubject.set(subjectKey, chars + fieldChars);
    eligibleFields.push(field);
  }

  const required = eligibleFields.filter(f => f.required && f.role !== 'casual').sort(compare);
  const optional = eligibleFields.filter(f => !(f.required && f.role !== 'casual')).sort(compare);

  const abilitiesByPerson = new Map();
  for (const field of optional) {
    if (field.module !== 'ability') continue;
    const list = abilitiesByPerson.get(field.subject) ?? [];
    list.push(field);
    abilitiesByPerson.set(field.subject, list);
  }
  const eligibleAbilities = new Set();
  for (const list of abilitiesByPerson.values()) {
    for (const field of [...list].sort(compare).slice(0, topN)) {
      eligibleAbilities.add(field);
    }
  }

  const candidates = optional
    .filter(field => field.module !== 'ability' || eligibleAbilities.has(field))
    .map(field => ({ field, reason: null }))
    .concat(
      optional
        .filter(field => field.module === 'ability' && !eligibleAbilities.has(field))
        .map(field => ({ field, reason: 'module_top_n' }))
    );

  let selectedFields = [...required];
  let trial = renderer(selectedFields, awarenessRows);
  const requiredChars = trial.text.length;
  let currentText = trial.text;
  const chosenNow = [...trial.renderedRecords];

  for (const entry of candidates.sort((a, b) => {
    const sortA = a.reason === 'module_top_n' ? 1 : 0;
    const sortB = b.reason === 'module_top_n' ? 1 : 0;
    if (sortA !== sortB) return sortA - sortB;
    return compare(a.field, b.field);
  })) {
    if (entry.reason) {
      deferred.push({ field: entry.field, reason: entry.reason });
      continue;
    }
    const field = entry.field;
    if (requiredChars > personaBudgetChars) {
      deferred.push({ field, reason: 'required_overflow' });
      continue;
    }
    const next = renderer([...selectedFields, field], awarenessRows);
    if (next.text.length > personaBudgetChars) {
      deferred.push({ field, reason: 'persona_budget' });
      continue;
    }
    selectedFields.push(field);
    currentText = next.text;
    chosenNow.length = 0;
    chosenNow.push(...next.renderedRecords);
  }

  const emittedAwarenessKeys = new Set();
  for (const record of chosenNow) {
    recordAwarenessEmitted(record.category === 'awarenessChanges' ? [record] : (record.awareness ?? []), emittedAwarenessKeys);
  }

  const coveredRecordIds = new Set(chosenNow.map(r => r.id));
  const coveredCurrentIds = new Set(
    attributePlan.flatMap(group => group.current.filter(r => coveredRecordIds.has(r.id)).map(r => r.id))
  );
  const coveredAwarenessIds = new Set(
    awarenessRows.filter(r => coveredRecordIds.has(r.id)).map(r => r.id)
  );
  const coveredStandingIds = new Set([...coveredCurrentIds, ...coveredAwarenessIds]);
  const deferredCurrentIds = new Set(
    deferred.flatMap(({ field }) => field.records.map(r => r.id))
  );

  return {
    characterText: currentText,
    characterChosen: chosenNow.map(record => ({ record, body: record.description ?? '' })),
    coveredCurrentIds,
    coveredAwarenessIds,
    coveredStandingIds,
    deferredCurrentIds,
    deferredAwarenessIds,
    emittedAwarenessKeys,
    characterParts: [],
    decisions: deferred.map(({ field, reason }) => ({
      id: field.records[0]?.id,
      record: field.records[0],
      status: 'budget',
      detail: reason,
      key: field.key,
      subject: field.subject,
      module: field.module,
      importance: field.importance,
      reason,
    })),
    awarenessRows,
    stats: {
      mode: 'persona_modular_budget',
      targetChars: personaBudgetChars,
      actualChars: currentText.length,
      actualUnits: currentText.length ? estimateUnits(currentText) : 0,
      requiredChars,
      overBudget: currentText.length > personaBudgetChars,
      overflowChars: Math.max(0, currentText.length - personaBudgetChars),
      selectedFieldKeys: selectedFields.map(f => ({ subject: f.subject, key: f.key, module: f.module, importance: f.importance })),
      deferredFieldKeys: deferred.map(({ field, reason }) => ({ subject: field.subject, key: field.key, module: field.module, reason })),
      olderExcludedIds: 0,
      unknownFieldKeys: 0,
      standaloneAwarenessCount: awarenessRows.filter(r => r.category === 'awarenessChanges').length,
      attachedAwarenessCount: awarenessRows.filter(r => r.category !== 'awarenessChanges').length,
      retainedAwarenessCount: awarenessRows.length,
      omittedAwarenessCount: deferredAwarenessIds.size,
      totalAwarenessCount: allAwarenessRows.length,
    },
  };
}

export async function recallMemory(cards, query, settings, { vectorAdapter = null, reranker = null, signal, indexCache = null, scopeKey, revision, dictionary=null,focusQuery=query,ordinaryQuery=focusQuery,characterQuery=query,sceneContext='',dossierPeople=[],dossierProfiles=[],playerName='',playerSpeaker='',castingOverrides={},customModules=[],starredFloors=[],directoryOverrides={},excludeCardIds=null,includeDirectory=true,liveChat=null,deliveredState=null,triggeredCast=[],triggeredPairs=[],triggeredTopics=[] } = {}) {
  if(settings.sceneClock)settings={...settings,storyDate:settings.sceneClock.status==='known'?settings.sceneClock.date??'':''};
  // Memo 2.0 Three-Tier YAML Recall route (default enabled in product settings)
  if(settings.memo2Enabled===true && settings.memo2YamlOutput!==false){
    throwIfAborted(signal);
    let index = null;
    if (indexCache && !vectorAdapter && !reranker) {
      if (typeof scopeKey !== 'string' || !scopeKey || revision === undefined) throw new Error('recall cache requires scope and snapshot revision');
      const ids = new Set();
      for (const card of selectRecallCards(cards, settings, { projectSource:false })) {
        if (typeof card.id !== 'string' || !card.id || ids.has(card.id)) throw new Error('recall snapshot contains missing or duplicate IDs');
        ids.add(card.id);
      }
    }
    if (vectorAdapter || reranker) {
      index = indexCache
        ? (await prepareRecallIndex(indexCache, cards, settings, { scopeKey, revision, signal })).index
        : new LocalBM25Index(await selectRecallCardsAsync(cards, settings, { signal }), { k1: settings.bm25K1, b: settings.bm25B });
    }
    return recallMemoryMemo2(cards, query, settings, {
      vectorAdapter,
      reranker,
      signal,
      index,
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
      castingOverrides,
      customModules,
      starredFloors,
      directoryOverrides,
      excludeCardIds,
      includeDirectory,
      sceneTime: currentSceneTime(settings),
      liveChat,
      deliveredState,
      scopeKey,
    });
  }
  const startedAt = globalThis.performance?.now?.() ?? Date.now();
  // Ordinary event cards provide facts and source context. Verbatim historical
  // keyDialogues have one bounded request-time owner below; otherwise a place
  // name can select several event cards and each card silently adds two quotes.
  // Detail/full views continue to render their complete saved dialogues.
  const ordinaryRenderSettings={...settings,dialogueEnabled:false};
  const selected = await selectRecallCardsAsync(cards, settings,{signal});
  const prepared = indexCache ? await prepareRecallIndex(indexCache, selected, settings, { scopeKey, revision, signal }) : null;
  const index = prepared?.index ?? new LocalBM25Index(selected, { k1: settings.bm25K1, b: settings.bm25B });
  const lexicon=dictionary??buildDictionary(selected,{aliases:settings.aliases,automatic:settings.dictionaryEnabled!==false});
  const historyIntent=memoryHistoryIntent(focusQuery);
  const historicalIds=new Set(markMemoryStates(cards,{dictionary:lexicon}).filter(c=>c.stateHistorical).map(c=>c.id));
  const sceneSignals=extractSceneSignals(sceneContext,lexicon,dossierPeople,focusQuery);
  // A person's alias expands identity, not every topic in their lifetime.
  const matched=dictionaryQuery(query,lexicon,{expandTopics:false}),q=matched.query;
  const focusMatched=query===focusQuery?matched:dictionaryQuery(focusQuery,lexicon,{expandTopics:false});
  const sceneMatched=sceneSignals.sceneQueryHint?dictionaryQuery(sceneSignals.sceneQueryHint,lexicon,{expandTopics:false}):null;
  const retrievalQuery=sceneSignals.sceneQueryHint?[q,sceneMatched?.query||sceneSignals.sceneQueryHint].filter(Boolean).join(' '):q;
  const focused=retrievalQuery===focusMatched.query?null:focusMatched;
  const personNames=(lexicon.entries??[]).filter(e=>e.kind==='人物').flatMap(e=>[e.name,...(e.aliases??[])]);
  const questionTopic=text=>sourceEvidenceQuery(text,personNames)
    .replace(/是什么关系|关系如何|关系怎么样|是什么|有多少|有什么|做了什么|是在哪里|在哪里|完成的|的约定|怎么回事|如何|怎样|现在|以前|当时|后来/gu,' ');
  const topicQuery=questionTopic(focusQuery);
  const queryTokens=tokenizeChinese(questionTopic(focusMatched.query));
  const sceneTopicTerms=[...new Set([...sceneSignals.sceneTopics,...sceneSignals.discussedPeople].map(t=>String(t).trim().toLocaleLowerCase()).filter(t=>t.length>=2))];
  const explicitAwarenessAsk=/知道|知情|知不知道|是否知道|知道吗|隐瞒|瞒着|听说|获知|不知情/u.test(focusQuery);
  const evidenceExcerpts=new Map();
  const sourceExcerptFor=record=>{
    if(!evidenceExcerpts.has(record.id))evidenceExcerpts.set(record.id,sourceRecallExcerpt(record,queryTokens,personNames));
    return evidenceExcerpts.get(record.id);
  };
  // Only an actually inserted current dossier can replace the full-person lane.
  // Its historical records remain ordinary searchable candidates, not deleted.
  // Resolve each spelling once per immutable recall. Re-scanning the whole
  // dictionary for every field/candidate dominated long-history local search.
  const canonicalNames=new Map(),canonicalResults=new Map();
  const skillPlayerKey=settings.skillEvidenceEnabled===true&&typeof playerName==='string'?foldName(playerName):'';
  const skillAliasCandidates=[];
  for(const e of lexicon.entries??[]){
    if(e.disabled)continue;
    const ambiguous=new Set((e.ambiguous??[]).map(foldName));
    const spellings=new Set([e.name,...(e.aliases??[])].map(foldName));
    if(skillPlayerKey&&spellings.has(skillPlayerKey))skillAliasCandidates.push(...[...spellings].slice(0,64-skillAliasCandidates.length));
    for(const key of spellings){
      if(ambiguous.has(key))continue;
      const matches=canonicalNames.get(key)??[];matches.push(e.name);canonicalNames.set(key,matches);
    }
  }
  const canonical=name=>{
    if(!canonicalResults.has(name)){const matches=canonicalNames.get(foldName(name));canonicalResults.set(name,matches?.length===1?matches[0]:name);}
    return canonicalResults.get(name);
  };
  // An unresolved query spelling may remain searchable, but must not acquire
  // authority to hide another record through a raw-string fallback.
  const unsafeAuthorityNames=new Set((lexicon.entries??[]).flatMap(e=>[
    ...(e.ambiguous??[]),...(e.disabled?[e.name,...(e.aliases??[])]:[]),
  ]).map(foldName));
  const authorityName=name=>{
    if(typeof name!=='string'||!name.trim())return null;
    const key=foldName(name);
    return unsafeAuthorityNames.has(key)||(canonicalNames.get(key)?.length??0)>1?null:foldName(canonical(name));
  };
  const supplied=new Set(dossierPeople.map(name=>foldName(canonical(name))));
  const presentPeopleSet=new Set(sceneSignals.presentPeople.map(name=>foldName(canonical(name))));
  const dossierCoverage=new Map(),dossierAttitudes=new Map();
  for(const profile of dossierProfiles??[]){
    if(!profile||typeof profile.name!=='string'||!Number.isInteger(profile.through))continue;
    const through=['pending','unreviewed'].includes(profile.reviewStatus)?profile.reviewedThrough:profile.through;
    if(!Number.isInteger(through)||through<0||through>profile.through)continue;
    const key=foldName(canonical(profile.name)),old=dossierCoverage.get(key)??-1;
    if(through>old)dossierCoverage.set(key,through);
    // Scoped authority, not semantic deletion: the inserted dossier owns this
    // person's current expression toward this target. Unknown/custom fields
    // and different contexts are not classified from their free-form values.
    if(!supplied.has(key)||authorityName(profile.name)!==key)continue;
    for(const attitude of Array.isArray(profile.currentAttitudes)?profile.currentAttitudes:[]){
      if(attitude?.phase==='historical'||typeof attitude?.target!=='string'||!attitude.target.trim()||!Number.isInteger(attitude.floor)||attitude.floor<0||attitude.floor>through||typeof(attitude.scope??'')!=='string')continue;
      const target=authorityName(attitude.target);if(!target)continue;
      const rows=dossierAttitudes.get(key)??[];
      rows.push({target,scope:(attitude.scope??'').trim(),through});dossierAttitudes.set(key,rows);
    }
  }
  const coveredAttitudeAttribute=record=>{
    if(record.category!=='entityFactChanges'||record.customModuleId)return false;
    // Use the stored field identity, never a friendly label or words found in
    // the value (which may mix stable facts, capabilities and attitudes).
    const field=factKey(record);
    if(typeof field!=='string')return false;
    const match=/^对(.+?)(?:的)?(?:态度|口吻|表现|具体表现|相处方式|互动方式)$/u.exec(field.trim());
    if(!match)return false;
    const target=authorityName(match[1].trim());
    const owners=characterRecordSubjects(record),floors=sourceFloors(record);
    if(!target||!owners.length||!floors.length)return false;
    if(record.context&&record.scope&&record.context!==record.scope)return false;
    const scope=record.scope??record.context??'';
    if(typeof scope!=='string')return false;
    const last=Math.max(...floors);
    return owners.every(name=>(dossierAttitudes.get(authorityName(name))??[]).some(a=>a.target===target&&a.scope===scope.trim()&&a.through>=last));
  };
  const coveredPersonaHistory=record=>{
    if(historyIntent)return false;
    if(record.category==='entityFactChanges')return coveredAttitudeAttribute(record);
    if(!['relationshipChanges','personaChanges','performanceHints'].includes(record.category))return false;
    const floors=sourceFloors(record);if(!floors.length)return false;
    const last=Math.max(...floors);
    // A target's dossier does not certify the other person's attitude. In a
    // directed relationship, only the explicitly recorded actor owns it.
    const owners=record.category==='relationshipChanges'?explicitSubjectNames(record.from??record.subject):characterRecordSubjects(record);
    return owners.length>0&&owners.every(name=>(dossierCoverage.get(foldName(canonical(name)))??-1)>=last);
  };
  // Include confirmed on-stage speakers (strictly outside quoted speech) so
  // the active opponent is recognized even when the player uses pronouns.
  const effectiveCharacterQuery=[characterQuery,...sceneSignals.presentPeople].filter(Boolean).join('\n');
  const characters=fullCharacterGroups((await selectRecallCardsAsync(cards,settings,{includeAwareness:true,signal})).filter(c=>(historyIntent||!historicalIds.has(c.id))&&!coveredPersonaHistory(c)),effectiveCharacterQuery,lexicon);
  // Classify each active character into present / queried / casual so casual
  // off-stage mentions never dump a lifetime of attributes or awareness.
  const personRoles=new Map();
  for(const group of characters.groups){
    const canon=canonical(group.subject);
    const entry=(lexicon.entries??[]).find(e=>!e.disabled&&foldName(e.name)===foldName(canon));
    const role=classifyPersonIntent(canon,entry?.aliases??[],focusQuery,presentPeopleSet);
    personRoles.set(foldName(group.subject),role);
    personRoles.set(foldName(canon),role);
    if(role==='present'){
      presentPeopleSet.add(foldName(group.subject));
      presentPeopleSet.add(foldName(canon));
    }
  }
  const casualPeopleKeys=new Set([...personRoles.entries()].filter(([,role])=>role==='casual').map(([key])=>key));
  // A dynamic dossier replaces covered attitude prose, including explicitly
  // targeted attitude fields. Objective/unknown attributes keep their values.
  const attributePlan=characters.groups.map(group=>{const {current,older}=currentAttributeRecords(group.records);return {...group,current,older};});
  // Planner must run before retrieval filters are built; otherwise the
  // ordinary-recall filter excludes IDs that the dossier will never actually
  // render.
  const personaPlan=await buildPersonaBudgetPlan(attributePlan,settings,{focusQuery,sceneTopics:sceneTopicTerms,personRoles,topicTokens:queryTokens,explicitAwarenessAsk});
  const standingIds=personaPlan.coveredStandingIds;
  const deferredCurrentIds=personaPlan.deferredCurrentIds??new Set();
  const deferredAwarenessIds=personaPlan.deferredAwarenessIds??new Set();
  const olderFactIds=new Set(attributePlan.flatMap(group=>group.older.map(record=>record.id)));
  const fullIds=standingIds;
  const directPeople=new Set([...characters.people.map(foldName),...presentPeopleSet]);
  const directPersonOnly=c=>{
    if(retrievalQuery===focusQuery||!['entityFactChanges','relationshipChanges','personaChanges','performanceHints'].includes(c.category))return true;
    const subjects=characterRecordSubjects(c);
    return !subjects.length||subjects.some(name=>directPeople.has(foldName(canonical(name))));
  };
  const tagLanes=settings.tagRecallEnabled===false?[]:matched.tags.map(tag=>({tag,limit:settings.tagCandidateLimit??4}));
  const BROADCAST_CATEGORIES=new Set(['events','commitmentChanges','conflicts','knowledge']);
  const categoryLanes=settings.distributedEnabled&&settings.distributedStrategy==='broadcast'
    ? [...new Set(selected.filter(c=>!fullIds.has(c.id)&&BROADCAST_CATEGORIES.has(c.category)).map(c=>c.category))].map(category=>({category,limit:Math.min(settings.tagCandidateLimit??3,3)})) : [];
  const channelFilter=settings.distributedEnabled&&settings.distributedStrategy==='leader_only'
    ? c=>(c.category==='knowledge'?'knowledge':'memory')===settings.distributedChannel : undefined;
  const factAsked=record=>[record.field,record.fieldLabel,typeof record.to==='string'?record.to:''].filter(item=>typeof item==='string'&&item.trim().length>=2).some(item=>String(focusQuery).includes(item));
  const relationshipScope=recallRelationshipScope(selected,lexicon,focusQuery);
  const directQuestion=/[?？]|谁|什么|怎么|哪里|哪儿|何时|是否|吗|多久|几个|多少|如何|为何|为什么/u.test(focusQuery);
  const scopedPairQuestion=directQuestion&&/关系|态度|相处|什么交情|什么来往/u.test(focusQuery)&&
    !matched.terms.some(term=>lexicon.entries.some(e=>e.name===term.name&&['地点','组织','物品'].includes(e.kind)));
  const namedRelationship=record=>record.category==='relationshipChanges'&&scopedPairQuestion&&relationshipScope.explicitPair(record);
  const attitudeBlob=record=>[record.description,record.recallSummary,record.title,record.aspect,record.context,record.scope,record.innerLife?.text,record.innerLife?.stage,...(record.keyDialogues??[]).flatMap(quote=>[quote.text,quote.context,quote.meaning])].filter(item=>typeof item==='string').join('\n');
  const attitudeAsked=record=>{
    if(!['relationshipChanges','personaChanges','performanceHints'].includes(record.category))return true;
    if(historyIntent||namedRelationship(record))return true;
    const names=new Set(tokenizeChinese([record.from,record.to,record.subject,record.object,record.entity].filter(Boolean).join(' ')));
    const topics=tokenizeChinese(focusQuery).filter(token=>token.length>1&&!names.has(token)&&!/^(什么|怎么|为什么|怎样|如何|现在|继续|然后|一下|来了|说了|说话)$/.test(token));
    if(!topics.length)return false;
    const blob=attitudeBlob(record);
    return topics.some(token=>blob.includes(token));
  };
  const actorScope=recallActorFilter(selected,lexicon,focusQuery,{scenePeople:sceneSignals.presentPeople,sceneTopics:sceneSignals.sceneTopics,discussedPeople:sceneSignals.discussedPeople}),actorDecisions=new WeakMap();
  const actorRelevant=c=>{
    if(actorDecisions.has(c))return actorDecisions.get(c);
    let relevant=actorScope(c);
    // One floor may contain several scenes. Its short summary's participant
    // list cannot veto a concrete, source-backed excerpt from another scene.
    if(!relevant&&c.category==='summaryView'){
      // Check the small scene index first. Opening every original floor here
      // would turn a cheap index filter into a full-archive prose scan.
      const indexedActors=(c.entities??[]).filter(e=>e.kind==='人物').map(e=>e.name);
      if(indexedActors.length&&actorScope({...c,participants:indexedActors})){
        const excerpt=sourceExcerptFor(c),actors=excerpt?dictionaryQuery(excerpt,lexicon,{expandTopics:false,entityLimit:Infinity}).entities.filter(n=>lexicon.entries.some(e=>e.name===n&&e.kind==='人物')):[];
        relevant=actors.length>0&&actorScope({...c,participants:actors});
      }
    }
    actorDecisions.set(c,relevant);return relevant;
  };
  const directTerms=tokenizeChinese(topicQuery);
  const awarenessAllowedInOrdinary=c=>{
    if(c.category!=='awarenessChanges')return true;
    const subjectKey=foldName(canonical(awarenessSubjectLabel(c)||''));
    const role=personRoles.get(subjectKey)??'casual';
    if(role==='casual'&&deferredAwarenessIds.has(c.id))return false;
    return scoreAwarenessRelevance(c,{topicTokens:queryTokens,sceneTopicTerms,role,explicitAwarenessAsk}).keep;
  };
  const deferredFactAllowed=c=>!deferredCurrentIds.has(c.id)||factAsked(c)||structuredRecallMatch(c,directTerms,personNames);
  const filter=c=>actorRelevant(c)&&(historyIntent||!historicalIds.has(c.id))&&!fullIds.has(c.id)&&deferredFactAllowed(c)&&awarenessAllowedInOrdinary(c)&&(historyIntent||!olderFactIds.has(c.id)||factAsked(c))&&attitudeAsked(c)&&directPersonOnly(c)&&!coveredPersonaHistory(c)&&(!channelFilter||channelFilter(c));
  const pairFocus=scopedPairQuestion&&selected.some(namedRelationship);
  const structuredFilter=settings.retrievalLimit>=3&&(directTerms.length||pairFocus)
    ? c=>pairFocus?namedRelationship(c):structuredRecallMatch(c,directTerms,personNames) : undefined;
  const retrievalEntityIds=[...new Set([...matched.entities,...(sceneMatched?.entities??[]),...sceneSignals.presentPeople,...sceneSignals.discussedPeople,...sceneSignals.sceneTopics])];
  const retrievalStarted=globalThis.performance?.now?.()??Date.now();
  const result = await retrieveMemories({ index, query: retrievalQuery, limit: Math.max(settings.retrievalLimit, settings.retrievalCandidateLimit ?? 24), vectorAdapter, reranker, signal,categoryLanes,filter,structuredFilter,
    focus: focused ? {query: focused.query, entityIds: focused.entities} : null,
    entityIds:retrievalEntityIds,tagLanes,
    totalTimeoutMs: settings.retrievalTimeoutMs,
    vectorTimeoutMs: settings.vectorTimeoutMs, vectorOptions: { rankConstant: settings.fusionRankConstant, localWeight: settings.fusionLocalWeight, vectorWeight: settings.vectorWeight },
    rerankOptions: { timeoutMs: settings.rerankTimeoutMs, maxCandidates: settings.rerankMaxCandidates, sourcePersonNames: personNames } });
  const packingStarted=globalThis.performance?.now?.()??Date.now();
  result.trace.timings.prepareMs=retrievalStarted-startedAt;
  let candidates = [...result.candidates];
  const seen = new Set(); candidates = candidates.filter(c => !seen.has(c.id) && seen.add(c.id));
  const coverageOptions={filter,dictionary:lexicon,limit:settings.retrievalLimit,reranked:result.trace.rerank.status==='passed',signal};
  candidates=index.compact ? await coverLocalQuestionPartsAsync(candidates,focusQuery,index,coverageOptions) : coverLocalQuestionParts(candidates,focusQuery,index,coverageOptions);
  // An uncorroborated vector hit must not pull another person's old scene
  // into a turn that explicitly names someone else. Keep local or reranked
  // evidence, and allow a directly named scene/location even across actors.
  // This only applies after an optional semantic lane returned candidates;
  // ordinary local retrieval and current character fields are unchanged.
  let crossActorVectorOmitted=0;
  if(result.trace.rerank.status!=='passed'&&directPeople.size){
    candidates=candidates.filter(candidate=>{
      const record=candidate.record;
      if(record?.category!=='events'||!candidate.channels?.includes('vector_optional')||Number(candidate.localScore)>0)return true;
      const actors=(record.participants??[]).map(foldName).filter(Boolean);
      if(!actors.length||actors.some(actor=>directPeople.has(actor)))return true;
      const place=String(record.location??'');
      const sceneNamed=String(record.title??'').length>=4&&String(focusQuery).includes(record.title)||
        tokenizeChinese(place).some(term=>[...term].length>=3&&String(focusQuery).includes(term));
      if(sceneNamed)return true;
      crossActorVectorOmitted++;
      return false;
    });
  }
  result.trace.vector.crossActorOmitted=crossActorVectorOmitted;
  result.trace.actorScope={omittedEvents:selected.filter(c=>c.category==='events'&&!actorRelevant(c)).length};
  // An explicit request for the next agreed schedule needs open commitments,
  // not only earlier scenes mentioning the same people. Reuse stored state;
  // never turn a proposal into completion or infer an unstated appointment.
  if(/接下来|下一步|下一次|接着/u.test(focusQuery)&&/安排|日程|约定|计划/u.test(focusQuery)&&characters.people.length){
    const related=c=>filter(c)&&c.category==='commitmentChanges'&&(c.participants??[]).some(p=>characters.people.includes(p));
    const floor=c=>Math.max(-1,...sourceFloors(c));
    const terminal=selected.filter(c=>related(c)&&['completed','canceled','declined'].includes(c.state));
    const plans=selected.filter(c=>related(c)&&['accepted','proposed'].includes(c.state)&&
      !terminal.some(t=>(t.completionOf===c.id||t.correctionOf===c.id||typeof c.content==='string'&&t.content===c.content)&&floor(t)>=floor(c))).sort((a,b)=>floor(b)-floor(a)).slice(0,Math.min(2,settings.retrievalLimit));
    const schedule=[];
    for(const plan of plans){
      schedule.push(plan);
      const evidence=selected.filter(c=>c.category==='summaryView'&&sharesSource(c,plan)).sort((a,b)=>floor(b)-floor(a))[0];
      if(evidence&&!schedule.some(c=>c.id===evidence.id))schedule.push(evidence);
    }
    const ids=new Set(schedule.map(c=>c.id));
    candidates=[...schedule.map(record=>({...candidates.find(c=>c.id===record.id),id:record.id,record,queryPlanCoverage:true,queryPartCoverage:true,channels:['category_local']})),...candidates.filter(c=>!ids.has(c.id))];
  }
  // Prefer the concise event card before its linked floor summaries unless the
  // user explicitly asked for verbatim floor text or dialogue.
  const wantsVerbatimFloor=/原文|原话|台词|怎么说|哪一楼|第\s*\d+\s*楼|逐楼/u.test(focusQuery);
  const byId=new Map(candidates.map(c=>[c.id,c])),ordered=[],placed=new Set();
  for(const c of candidates){
    const links=c.record.category==='summaryView'?(c.record.relatedEvents??[]).map(e=>e.id):[];
    for(const id of links){
      const linked=byId.get(id);
      if(linked?.record.category==='events'&&!placed.has(id)){
        if(!wantsVerbatimFloor){ordered.push(linked);placed.add(id);}
        else{
          const floorText=[c.record.description,originalSourceText(c.record)].join('\n').toLocaleLowerCase();
          const detailTerms=evidenceTerms(c.record,queryTokens,personNames).filter(t=>floorText.includes(t));
          const eventText=[linked.record.description,linked.record.recallSummary].join('\n').toLocaleLowerCase();
          if(detailTerms.length&&detailTerms.every(t=>eventText.includes(t))){ordered.push(linked);placed.add(id);}
        }
      }
    }
    if(!placed.has(c.id)){ordered.push(c);placed.add(c.id);}
  }
  candidates=ordered;
  // Distinct, query-matching floors can identify their already-linked parent
  // event even when the event's compact description omits those exact words.
  // Require two frozen-source overlaps and independent rare details; one broad
  // person mention or one model-supplied event ID cannot promote a whole scene.
  const floorCorpus=selected.filter(c=>c.category==='summaryView');
  const floorTexts=floorCorpus.map(c=>String(c.description??'').toLocaleLowerCase());
  const detailTokens=[...new Set(tokenizeChinese(sourceEvidenceQuery(focusQuery,personNames)).filter(term=>[...term].length>=2))];
  const floorFrequency=new Map();
  const rareFloorTerm=term=>{
    if(!floorFrequency.has(term))floorFrequency.set(term,floorTexts.filter(text=>text.includes(term)).length);
    const count=floorFrequency.get(term);
    return count>0&&count<=Math.max(1,Math.floor(floorCorpus.length*0.03));
  };
  const eventById=new Map(selected.filter(c=>c.category==='events').map(c=>[c.id,c]));
  const linkedFloorGroups=new Map();
  for(const candidate of candidates){
    const floor=candidate.record;
    if(floor.category!=='summaryView'||floor.relatedEvents?.length!==1)continue;
    const event=eventById.get(floor.relatedEvents[0].id);
    if(!event||!filter(event)||!sharesSource(floor,event)||
      !(event.participants??[]).some(name=>personNames.includes(name)))continue;
    const text=String(floor.description??'').toLocaleLowerCase();
    const terms=evidenceTerms(floor,detailTokens,personNames).filter(term=>text.includes(term)&&rareFloorTerm(term));
    if(!terms.length)continue;
    if(!linkedFloorGroups.has(event.id))linkedFloorGroups.set(event.id,{event,floors:new Map()});
    linkedFloorGroups.get(event.id).floors.set(floor.id,new Set(terms));
  }
  const promotedFloorEvents=[...linkedFloorGroups.values()].filter(group=>{
    if(group.floors.size<2)return false;
    const terms=[...new Set([...group.floors.values()].flatMap(set=>[...set]))];
    return terms.length>=2&&terms.some(term=>[...term].length>=3);
  }).slice(0,2);
  const sourceFloorPromotedIds=new Set(promotedFloorEvents.map(group=>group.event.id));
  if(sourceFloorPromotedIds.size){
    const promoted=promotedFloorEvents.map(({event})=>({...candidates.find(c=>c.id===event.id),id:event.id,record:event,channels:['category_local'],sourceFloorPromotion:true}));
    candidates=[...promoted,...candidates.filter(c=>!sourceFloorPromotedIds.has(c.id))];
  }
  const sceneTime=currentSceneTime(settings);
  const header = ['[记忆]', settings.storyDate ? `当前故事日期：${sceneTime||settings.storyDate}` : ''].filter(Boolean).join('\n');
  const ambiguities=[...new Map([...matched.ambiguities,...characters.matched.ambiguities].map(a=>[a.name,a])).values()];
  const ambiguity=ambiguities.map(a=>`同名待区分：${a.name} → ${a.owners.join('、')}`).join('\n');
  const personaAuthority=supplied.size?'当前动态档案：'+[...supplied].join('、'):'';
  const packetHeader=[header,personaAuthority,ambiguity].filter(Boolean).join('\n');
  const firstRecord=candidates[0]?.record??{};
  const represented=[firstRecord.description,firstRecord.recallSummary,sourceExcerptFor(firstRecord)].filter(Boolean).join('\n').toLocaleLowerCase();
  const rescue=candidates.map((c,i)=>{
    const excerpt=sourceExcerptFor(c.record);
    const novel=excerpt?evidenceTerms(c.record,queryTokens,personNames).filter(t=>!represented.includes(t)&&excerpt.toLocaleLowerCase().includes(t)):[];
    const standalone=excerpt?renderMemoryCard(c.record,ordinaryRenderSettings,{body:`${c.record.recallSummary||c.record.description}\n${sourceQuote(c.record,excerpt,{injection:true})}`,query:focusQuery,injection:true}):'';
    return {c,i,novel, fits:standalone&&estimateUnits(`${packetHeader}\n\n${standalone}`)<=settings.retrievalBudgetUnits};
  }).filter(r=>r.novel.length&&r.fits).sort((a,b)=>b.novel.length-a.novel.length||a.i-b.i)[0];
  if(rescue)candidates=[{...rescue.c,queryCoverageRescue:true},...candidates.filter(c=>c.id!==rescue.c.id)];
  let content = packetHeader;
  const packetEntries=[];
  const packed = [], omitted = [], chosen=[],decisions=[];
  // Record reranker-filtered low-relevance candidates for observability.
  for (const item of result.rerankCutoff ?? []) {
    omitted.push(item.id);
    decisions.push({
      id: item.id,
      title: recordTitle(item.record),
      category: item.record.category,
      reason: '重排相关性过低',
      scores: { keyword: item.localScore ?? null, vector: item.vectorScore ?? null, fusion: item.fusionScore ?? null, final: item.rerankScore ?? item.score ?? null },
      status: 'low_relevance',
    });
  }
  // Local relevance gate when reranker did not run: block low-scoring tail
  // filler and chitchat noise while capping the relative drop-off so one
  // exact multi-keyword mega-hit never wipes out genuine secondary clues.
  const topVectorScore = Math.max(0, ...candidates.map(c => Number.isFinite(c.vectorScore) ? c.vectorScore : 0));
  const nonPersonFocusEntities=focusMatched.entities.filter(name=>(lexicon.entries??[]).some(e=>!e.disabled&&e.name===name&&e.kind!=='人物'));
  const rawCoreAnchors=[...new Set([
    ...nonPersonFocusEntities,
    ...sceneSignals.sceneTopics,
    ...sceneSignals.discussedPeople,
    ...sceneSignals.presentPeople,
    ...presentPeopleSet,
  ].map(a=>foldName(String(a??'').trim())).filter(a=>a.length>=2&&!casualPeopleKeys.has(a)))];
  const recordAnchorText=r=>foldName([r.title,r.description,r.recallSummary,...(r.participants??[]),...(r.entities??[]).map(e=>typeof e==='string'?e:e?.name)].filter(Boolean).join('\n'));
  // Only low-frequency/distinctive anchors (not ubiquitous recurring locations
  // like a school appearing in 60% of routine events) qualify to exempt a
  // secondary clue from the relative BM25 drop-off floor.
  const eventCount=Math.max(1,selected.filter(c=>c.category==='events').length);
  const anchorDfLimit=Math.max(3,Math.floor(eventCount*0.30));
  const rareCoreAnchors=rawCoreAnchors.filter(anchor=>
    selected.filter(c=>c.category==='events'&&recordAnchorText(c).includes(anchor)).length<=anchorDfLimit
  );
  const coreAnchors=rawCoreAnchors;
  let localCutoffOmitted = 0;
  if (result.trace.rerank.status !== 'passed' && candidates.length) {
    const topLocalScore = Math.max(0, ...candidates.map(c => Number(c.localScore ?? 0)));
    const docCount = Math.max(1, index.documents?.size ?? selected.length);
    const maxUnitIdf = Math.log(1 + (docCount - 0.5) / 1.5);
    const absFloor = Math.min(1.5, maxUnitIdf * 0.65);
    const relFloor = Math.min(maxUnitIdf * 1.4, topLocalScore * 0.22);
    const localFloor = Math.max(absFloor, relFloor);
    const chitchatStop = /^(?:你好|您好|早安|早上好|午安|晚安|晚上好|下午好|哈喽|嗨|天气|不错|很好|挺好|今天|明天|昨天|谢谢|多谢|感谢|好的|好吧|行吧|可以|嗯|哦|啊|哈哈|呵呵|没事|没关系|再见|拜拜|随便|看看|怎么了|干嘛呢)$/u;
    const substantiveTerms = [...new Set([...queryTokens, ...sceneTopicTerms])].filter(t => [...t].length >= 2 && !chitchatStop.test(t) && !AWARENESS_STOP_TERMS.test(t));
    const hasRealQuerySignal = matched.entities.length > 0 || sceneSignals.presentPeople.length > 0 || sceneSignals.discussedPeople.length > 0 || sceneTopicTerms.length > 0 || substantiveTerms.length > 0;
    const shortChitchat = String(focusQuery ?? '').trim().length <= 20;
    const keptLocal = [];
    for (const item of candidates) {
      const strongVector = Number.isFinite(item.vectorScore) && item.vectorScore >= 0.36;
      const protectedHit = Boolean(item.queryPartCoverage || item.queryCoverageRescue || item.queryPlanCoverage || item.sourceProvenance || item.sourceFloorPromotion);
      const localScore = Number(item.localScore ?? 0);
      const hitsCoreAnchor = rareCoreAnchors.length > 0 && localScore >= absFloor && rareCoreAnchors.some(anchor => recordAnchorText(item.record).includes(anchor));
      const dropForChitchat = !hasRealQuerySignal && shortChitchat && !(Number.isFinite(item.vectorScore) && item.vectorScore >= 0.42);
      const dropForScore = !strongVector && !protectedHit && !hitsCoreAnchor && localScore < localFloor;
      if (dropForChitchat || dropForScore) {
        localCutoffOmitted++;
        omitted.push(item.id);
        decisions.push({
          id: item.id,
          title: recordTitle(item.record),
          category: item.record.category,
          reason: '相关性过低',
          scores: { keyword: item.localScore ?? null, vector: item.vectorScore ?? null, fusion: item.fusionScore ?? null, final: item.score ?? null },
          status: 'low_relevance',
        });
        continue;
      }
      keptLocal.push(item);
    }
    candidates = keptLocal;
  }
  const characterChosen = personaPlan.characterChosen;
  const seenChosenIds = new Set();
  const localChosen = [];
  for (const entry of characterChosen) {
    const record = entry?.record;
    if (!record) continue;
    const coveredBy = record.category==='awarenessChanges'?null:coveredRecallRecord(record, record.description ?? '', localChosen);
    if (coveredBy) {
      omitted.push(record.id);
      decisions.push({
        id: record.id,
        title: recordTitle(record),
        category: record.category,
        reason: '当前属性',
        scores: { keyword: null, vector: null, fusion: null, final: null },
        status: 'duplicate',
        coveredBy,
      });
      continue;
    }
    packed.push(record);
    localChosen.push({ record, body: record.description ?? '' });
    seenChosenIds.add(record.id);
    decisions.push({
      id: record.id,
      title: recordTitle(record),
      category: record.category,
      reason: '当前属性',
      scores: { keyword: null, vector: null, fusion: null, final: null },
      status: 'selected',
      detail: 'current_field',
    });
  }
  for (const { record, status, detail, coveredBy } of (personaPlan.decisions ?? [])) {
    if (!record || seenChosenIds.has(record.id)) continue;
    decisions.push({
      id: record.id,
      title: recordTitle(record),
      category: record.category,
      reason: '人物预算暂缓',
      status: status ?? 'budget',
      detail,
      coveredBy,
    });
  }
  const diaryRows=settings.journalEnabled===false?[]:characterKeepsakes(characterChosen.map(r=>r.record),{withExpected:false}).diaries;
  const oldDiaryQuery=/当初|以前|过去|当时|日记|心迹|心路|阶段|为什么.*(?:信任|喜欢|拒绝)/u.test(focusQuery);
  const diaryText=diaryRows.filter(r=>!r.data.disabled&&(oldDiaryQuery||!r.record.innerLifeHistorical&&r.data.status!=='historical')).map(r=>innerLifeText({...r.record,innerLife:{...r.data,...(r.record.innerLifeHistorical?{status:'historical'}:{})}},{injection:true})).filter(Boolean).join('\n\n');
  const characterText = [personaPlan.characterText,diaryText].filter(Boolean).join('\n\n');
  let memoryCount=0;
  let excerpts=0;
  const budget = settings.retrievalBudgetUnits;
  const rerankScoresMap = result.trace.rerank.status === 'passed'
    ? new Map(candidates.filter(c => Number.isFinite(c.rerankNormScore)).map(c => [String(c.id), c.rerankNormScore]))
    : null;
  const nameOnly=nameOnlyRecallCandidates(candidates,ordinaryQuery,lexicon,result.trace.rerank.status==='passed'?(result.trace.rerank.scores??[]).map(s=>s.id):[],selected,focusQuery,{rerankScores:rerankScoresMap,topVectorScore,sceneTopics:[...sceneSignals.sceneTopics,...sceneSignals.discussedPeople]});
  for(const id of sourceFloorPromotedIds)nameOnly.delete(id);
  for(const item of candidates)if(item.structuredMatch||namedRelationship(item.record))nameOnly.delete(item.id);
  if(result.trace.rerank.status!=='passed'){
    const firstFloor=candidates.findIndex(c=>c.record.category==='summaryView'&&!nameOnly.has(c.id)&&
      !c.queryCoverageRescue&&!c.queryPartCoverage);
    if(firstFloor>=0){
      const promoted=candidates.slice(firstFloor+1).filter(c=>c.structuredMatch)
        .slice(0,Math.min(3,settings.retrievalLimit-1)).map(c=>({...c,structuredPriority:true}));
      const ids=new Set(promoted.map(c=>c.id));
      candidates=[...candidates.slice(0,firstFloor),...promoted,...candidates.slice(firstFloor).filter(c=>!ids.has(c.id))];
    }
  }
  // Adaptive multi-topic interleaving: when multiple distinct non-casual
  // anchors (e.g. an explicit 《Title》, an off-stage mentor, and an on-stage actor) match the candidate pool,
  // give each anchor its best representative upfront so no single entity
  // monopolizes all slots (single-axis deep dives remain untouched).
  if(coreAnchors.length>=2){
    const promotedAnchors=[],promotedAnchorIds=new Set();
    for(const anchor of coreAnchors){
      const hit=candidates.find(c=>!nameOnly.has(c.id)&&!promotedAnchorIds.has(c.id)&&recordAnchorText(c.record).includes(anchor));
      if(hit){promotedAnchors.push(hit);promotedAnchorIds.add(hit.id);}
      if(promotedAnchors.length>=4)break;
    }
    if(promotedAnchors.length>=2){
      candidates=[...promotedAnchors,...candidates.filter(c=>!promotedAnchorIds.has(c.id))];
    }
  }
  const rankFloorsLocally=result.trace.rerank.status!=='passed'&&!wantsVerbatimFloor;
  const directRecords=rankFloorsLocally?characterChosen.map(({record})=>record).filter(record=>structuredRecallMatch(record,directTerms,personNames)):[];
  // A retrieved open agreement carries its encounter when exact source
  // revisions and substantive content identify one event. This applies to any
  // story topic; a list of scenario verbs must not decide whether context exists.
  for(const plan of candidates.filter(c=>c.record.category==='commitmentChanges'&&!nameOnly.has(c.id)&&['accepted','proposed'].includes(c.record.state))){
    const sourceRefs=plan.record.sourceRefs??[];
    if(sourceRefs.length<2)continue;
    const planText=String(plan.record.content??plan.record.description??'');
    const planTerms=[...new Set(tokenizeChinese(planText).filter(term=>term.length>=3))];
    const matches=selected.filter(event=>event.category==='events'&&filter(event)&&sourceRefs.every(ref=>(event.sourceRefs??[]).some(other=>sameSource(ref,other)))&&
      planTerms.filter(term=>String(event.description??'').includes(term)).length>=2);
    if(matches.length!==1)continue;
    const event=matches[0],existing=candidates.find(c=>c.id===event.id);
    candidates=[plan,{...existing,id:event.id,record:event,channels:existing?.channels??['category_local'],sourceProvenance:true},...candidates.filter(c=>c.id!==event.id&&c.id!==plan.id)];
    nameOnly.delete(event.id);
    break;
  }
  const emittedAwarenessKeys=new Set(personaPlan.emittedAwarenessKeys??[]);
  const emittedEventIds=new Set();
  const casualCounts=new Map();
  const ordinaryAwarenessCounts=new Map();
  const casualDominantOwner=record=>{
    if(!casualPeopleKeys.size)return null;
    const blob=foldName([record.title,record.description,record.recallSummary,...(record.entities??[]).map(e=>typeof e==='string'?e:e?.name)].filter(Boolean).join('\n'));
    if(coreAnchors.some(anchor=>blob.includes(anchor)))return null;
    const actors=[...(record.participants??[]),...characterRecordSubjects(record)].map(n=>foldName(canonical(n))).filter(Boolean);
    const casualHit=actors.find(a=>casualPeopleKeys.has(a));
    if(!casualHit)return null;
    if(actors.some(a=>presentPeopleSet.has(a)))return null;
    return casualHit;
  };
  for (const item of candidates) {
    // Disputes/corrections must retain the full qualification and outcome;
    // concise event descriptions (<= 260 chars) or top-ranked core events
    // (top 3, <= 420 chars) also emit their full factual body instead of
    // shrinking to a single-sentence brief and dropping concrete story details.
    const descLen=String(item.record.description??'').length;
    const emitFullEvent=item.record.category==='events'&&descLen>0&&(descLen<=260||(memoryCount<3&&descLen<=420));
    const useFullDescription=item.record.category==='conflicts'||item.sourceProvenance||item.sourceFloorPromotion||emitFullEvent;
    const compactSummary=emitFullEvent&&typeof item.record.recallSummary==='string'&&item.record.recallSummary.trim()&&item.record.recallSummary.trim().length<descLen?item.record.recallSummary.trim():'';
    const brief=useFullDescription?item.record.description:typeof item.record.recallSummary==='string'&&item.record.recallSummary.trim()?item.record.recallSummary:item.record.description;
    // Detail is driven by the original request, not by available space or
    // expanded alias names. Store/search the full narrative without sending it.
    const excerpt=useFullDescription?'':relevantPassage(item.record.description,item.record.recallSummary,focusQuery);
    const sourceExcerpt=item.queryPlanCoverage&&item.record.category==='summaryView'?originalSourceText(item.record):sourceExcerptFor(item.record);
    const body=[excerpt?`${brief}\n相关经过：${excerpt}`:brief,sourceExcerpt?sourceQuote(item.record,sourceExcerpt,{injection:true}):''].filter(Boolean).join('\n');
    const decision={id:item.id,title:recordTitle(item.record),category:item.record.category,reason:item.sourceProvenance?'同源约定的原始事件':item.sourceFloorPromotion?'多楼同源细节的完整事件':item.queryCoverageRescue?'原文补充未覆盖的检索细节':item.queryPartCoverage?'分别覆盖本轮的问题':item.structuredPriority?'直接匹配本轮问题的记录':recallSelectionReason(item),scores:{keyword:item.localScore??null,vector:item.vectorScore??null,fusion:item.fusionScore??null,final:item.score??null}};
    if(rankFloorsLocally&&directRecords.length&&item.record.category==='summaryView'&&!item.queryPartCoverage&&
      !item.queryCoverageRescue&&!item.channels?.includes('vector_optional')&&
      !directRecords.some(record=>sharesSource(item.record,record))){
      const text=body.toLocaleLowerCase(),terms=evidenceTerms(item.record,directTerms,personNames);
      const shortTopic=topicQuery.trim();
      if(!hasSubstantiveRecallMatch(text,terms)&&!(terms.includes(shortTopic)&&text.includes(shortTopic))){
        omitted.push(item.id);decisions.push({...decision,status:'name_only'});continue;
      }
    }
    if(nameOnly.has(item.id)&&!sourceExcerpt&&!item.queryPlanCoverage){omitted.push(item.id);decisions.push({...decision,status:'name_only'});continue;}
    // Cap standalone awareness rows per person in ordinary recall so a shared
    // location/topic cannot flood the prompt with 10+ standalone awareness blocks.
    const standaloneAwarenessOwner=item.record.category==='awarenessChanges'?foldName(canonical(awarenessSubjectLabel(item.record)||'')):null;
    if(standaloneAwarenessOwner&&(ordinaryAwarenessCounts.get(standaloneAwarenessOwner)??0)>=3){
      omitted.push(item.id);decisions.push({...decision,status:'limit'});continue;
    }
    // Cap records dominated solely by a casually-mentioned off-stage actor.
    const casualOwner=casualDominantOwner(item.record);
    if(casualOwner&&(casualCounts.get(casualOwner)??0)>=1){
      omitted.push(item.id);decisions.push({...decision,reason:'离场顺带提及限额',status:'limit'});continue;
    }
    // Check whether a linked floor summary carries genuinely uncovered query
    // evidence or a sourceExcerpt before deduplicating against its event.
    let hasNovelEvidence=Boolean(sourceExcerpt);
    if(!hasNovelEvidence&&item.record.category==='summaryView'){
      const parentEntries=chosen.filter(prev=>prev.record.category==='events'&&((item.record.relatedEvents??[]).some(e=>e.id===prev.record.id)||sharesSource(item.record,prev.record)));
      if(parentEntries.length){
        const parentText=parentEntries.map(p=>p.body).join('\n').toLocaleLowerCase();
        const terms=evidenceTerms(item.record,queryTokens,personNames);
        const bodyLower=body.toLocaleLowerCase();
        const novelTerms=terms.filter(t=>[...t].length>=2&&bodyLower.includes(t)&&!parentText.includes(t));
        if(novelTerms.length)hasNovelEvidence=true;
      }
    }
    const coveredBy=item.record.category==='awarenessChanges'
      ?(isAwarenessEmitted(item.record,emittedAwarenessKeys)?'character_awareness':null)
      :coveredRecallRecord(item.record,body,chosen,{hasNovelEvidence});
    if(coveredBy){decisions.push({...decision,status:'duplicate',coveredBy});omitted.push(item.id);continue;}
    let relatedContext=null,metadataRanges=[],module=null,cardAwareness=[];
    const captureModule=value=>{module=value;};
    const captureRelatedContext=value=>{relatedContext=value;};
    const captureMetadataRanges=value=>{metadataRanges=value;};
    const collectAwareness=rows=>{cardAwareness.push(...rows);};
    let part = renderMemoryCard(item.record, ordinaryRenderSettings,{body,query:focusQuery,injection:true,olderAttribute:olderFactIds.has(item.id),emittedAwarenessKeys,emittedEventIds,collectAwareness,captureModule,sourceContextSplit:Boolean(sourceExcerpt)&&item.record.category==='summaryView',captureRelatedContext,captureMetadataRanges});
    const candidatePacket=()=>compileEventPacket([...packetEntries,{record:item.record,text:part,relatedContext,metadataRanges,module}]);
    let trial=candidatePacket();
    let usedBody=body,usedExcerpt=Boolean(excerpt||sourceExcerpt),fellBackFromFull=false;
    if(estimateUnits(`${packetHeader}\n\n${trial.text}`)>budget&&(excerpt||sourceExcerpt||compactSummary)){
      // If only the source contains the query's detail, never substitute an
      // irrelevant brief and claim that detail was recalled.
      // Naming the queried object does not prove the brief retained its
      // conditions. Never replace a source-backed restriction with a shorter
      // potentially unconditional claim merely to fit the history budget.
      if(sourceExcerpt){omitted.push(item.id);decisions.push({...decision,status:'budget',detail:'source_evidence_omitted'});continue;}
      const fallbackBody=excerpt?brief:compactSummary;
      relatedContext=null;metadataRanges=[];module=null;cardAwareness=[];part=renderMemoryCard(item.record,ordinaryRenderSettings,{body:fallbackBody,query:focusQuery,injection:true,olderAttribute:olderFactIds.has(item.id),emittedAwarenessKeys,emittedEventIds,collectAwareness,captureModule,captureRelatedContext,captureMetadataRanges});usedBody=fallbackBody;usedExcerpt=false;fellBackFromFull=!excerpt&&Boolean(compactSummary);trial=candidatePacket();
    }
    if (memoryCount >= settings.retrievalLimit || estimateUnits(`${packetHeader}\n\n${trial.text}`) > budget) { omitted.push(item.id);decisions.push({...decision,status:memoryCount>=settings.retrievalLimit?'limit':'budget'});continue; }
    packed.push(item.record);packetEntries.push({record:item.record,text:part,relatedContext,metadataRanges,module});chosen.push({record:item.record,body:usedBody});content = `${packetHeader}\n\n${trial.text}`;
    recordAwarenessEmitted(cardAwareness,emittedAwarenessKeys);
    if(item.record.category==='events')emittedEventIds.add(item.record.id);
    if(standaloneAwarenessOwner)ordinaryAwarenessCounts.set(standaloneAwarenessOwner,(ordinaryAwarenessCounts.get(standaloneAwarenessOwner)??0)+1);
    if(casualOwner)casualCounts.set(casualOwner,(casualCounts.get(casualOwner)??0)+1);
    if(rankFloorsLocally&&item.structuredMatch)directRecords.push(item.record);
    memoryCount++;
    if(usedExcerpt)excerpts++;
    decisions.push({...decision,status:'selected',detail:sourceExcerpt&&usedExcerpt?'source_evidence':usedExcerpt?'excerpt':'brief',detailOmitted:(Boolean(excerpt||sourceExcerpt)&&!usedExcerpt)||fellBackFromFull});
  }
  const memoryUnits=memoryCount?estimateUnits(content):0;
  const eventPacket=compileEventPacket(packetEntries);
  // Resolve explicit links ONLY for vague awareness rows (bounded to max 2
  // events and <= 800 units) so concrete standalone awareness never drags an
  // unbounded second wave of past events outside the budget.
  const packedIds=new Set(packed.map(r=>r.id)),eventLookup=new Map(selected.filter(c=>c.category==='events').map(c=>[c.id,c]));
  const knowledgeContext=new Map(),unresolvedKnowledge=[];
  let contextOmitted=0;
  const characterKnowledgeSources=characterChosen.map(({record})=>record);
  const historyKnowledgeSources=packetEntries.map(({record})=>record);
  const recalledKnowledge=new Map(
    [...characterKnowledgeSources,...historyKnowledgeSources]
      .flatMap(record=>record.category==='awarenessChanges'
        ?[record]
        :(record.awareness??[]))
      .map(row=>[row.id,row])
  );
  const contextParts=[];
  const CONTEXT_MAX_EVENTS=3,CONTEXT_MAX_UNITS=1200;
  for(const row of recalledKnowledge.values()){
    const ids=[...new Set([row.eventRef,row.eventId,row.sourceEventId,row.recordRef,...(row.eventRefs??[])].filter(Boolean))];
    let resolved=false;
    for(const id of ids){
      const event=eventLookup.get(id);
      if(!event||!(event.awareness??[]).some(a=>a.id===row.id))continue;
      resolved=true;
      const vague=/^(?:(?:知道|了解|听说|得知|不知|不清楚|明白|目睹|获知)了?)?(?:这|那|此|该|相关|某|一些|整个|具体|其中|发生的|之前的|所有|的|个|件)*(?:事|事情|事件|情况|详情|经过|秘密|信息|内容|真相)[。.!！]?$/u.test(String(row.knowledge??'').trim());
      if(!vague||packedIds.has(id)||emittedEventIds.has(id)||knowledgeContext.has(id))continue;
      if(knowledgeContext.size>=CONTEXT_MAX_EVENTS){contextOmitted++;continue;}
      const ctxAwareness=[];
      const rendered=renderMemoryCard(event,{...ordinaryRenderSettings,timeProtection:true},{body:event.recallSummary||event.description,query:focusQuery,injection:true,omitModuleTitle:true,emittedAwarenessKeys,emittedEventIds,collectAwareness:rows=>ctxAwareness.push(...rows)});
      const trialText=['[关联事件]',...contextParts,rendered].join('\n\n');
      if(estimateUnits(trialText)>CONTEXT_MAX_UNITS){contextOmitted++;continue;}
      knowledgeContext.set(id,event);
      contextParts.push(rendered);
      recordAwarenessEmitted(ctxAwareness,emittedAwarenessKeys);
      emittedEventIds.add(id);
    }
    if(!resolved)unresolvedKnowledge.push(row.id);
  }
  const contextText=contextParts.length?['[关联事件]',...contextParts].join('\n\n'):'';
  // Reserve a bounded reminder from remaining ordinary space before packing
  // optional dialogue; existing selected event and persona content stays whole.
  const timeFocus=timeFocusPacket(packetEntries.map(entry=>entry.record),settings,[packetHeader,eventPacket.text].filter(Boolean).join('\n\n'),budget);
  const ordinaryText=(dialogue='')=>[packetHeader,eventPacket.text,dialogue,timeFocus.text].filter(Boolean).join('\n\n');
  // The important-dialogue lane is another injection route over the same
  // records. Apply the dossier coverage rule here too, or covered relationship
  // history returns after ordinary retrieval correctly filtered it out.
  const dialogueSource=selected.filter(record=>!coveredPersonaHistory(record)&&actorRelevant(record));
  const dialogueBudget=Math.min(1200,Math.max(0,Math.floor(budget*0.12)),Math.max(0,budget-estimateUnits(ordinaryText())-2));
  const dialoguePacket=settings.dialogueEnabled===false?{rows:[],text:''}:importantDialoguePacket(dialogueSource,focusQuery,lexicon,[characterText,eventPacket.text,contextText].join('\n'),{injection:true,maxRows:4,maxUnits:dialogueBudget,includeRow:row=>actorRelevant({...row.record,category:'events',participants:[row.subject,row.target].filter(Boolean)})});
  const dialogueCards=[...new Map(dialoguePacket.rows.map(r=>[r.recordId,r.record])).values()].filter(c=>!packedIds.has(c.id)&&!knowledgeContext.has(c.id));
  let skillPacket=null;
  if(settings.skillEvidenceEnabled===true){
    const playerAuthority=authorityName(playerName);
    const aliases=playerAuthority?skillAliasCandidates.filter(name=>authorityName(name)===playerAuthority):[];
    skillPacket=skillEvidencePacket({playerName:playerAuthority?canonical(playerName):'',aliases,query:focusQuery,injection:true,
      candidates:candidates.slice(0,48).filter(candidate=>candidate.record&&filter(candidate.record)),
      currentAttributes:characterChosen.slice(0,48).map(row=>row.record),budgetUnits:900,
      render:record=>renderMemoryCard(record,ordinaryRenderSettings,{body:record.description,query:focusQuery,injection:true,olderAttribute:olderFactIds.has(record.id),emittedAwarenessKeys,emittedEventIds})});
  }
  const bodyParts=[
    characterText,
    eventPacket.text,
    contextText,
    dialoguePacket.text,
    skillPacket?.text,
  ].filter(text=>typeof text==='string'&&text.trim().length>0);
  content=bodyParts.length?[packetHeader,...bodyParts,timeFocus.text].filter(Boolean).join('\n\n'):'';
  result.trace.timeFocus={...timeFocus,units:bodyParts.length?timeFocus.units:0,eventCount:bodyParts.length?timeFocus.eventCount:0};
  delete result.trace.timeFocus.text;
  result.trace.importantDialogues={count:dialoguePacket.rows.length,units:estimateUnits(dialoguePacket.text),extraModelCalls:0};
  result.trace.personaAuthority={people:[...dossierCoverage.keys()],suppressedIds:selected.filter(coveredPersonaHistory).map(c=>c.id),historicalQuery:historyIntent,extraModelCalls:0};
  for(const c of dialogueCards)decisions.push({id:c.id,title:recordTitle(c),category:c.category,status:'selected',detail:'important_dialogue',reason:'人物重要对话'});
  result.trace.index = prepared?.stats ?? { status: 'uncached', size: selected.length };
  result.trace.dictionary={matched:matched.terms,ambiguous:lexicon.entries.filter(e=>e.ambiguous.length).length};
  result.trace.evidence={quarantinedLinks:selected.reduce((n,c)=>n+(c.associationReviewCount??0),0)};
  const emittedCharacterCount = decisions.filter(d => d.reason === '当前属性' && d.status === 'selected').length;
  result.trace.characters={mode:personaPlan.stats?.mode??'current_fields',people:[...new Set(attributePlan.filter(group=>group.current.length).map(group=>group.subject))],records:emittedCharacterCount,units:estimateUnits(characterText),truncated:Boolean(personaPlan.stats?.deferredFieldKeys?.length||personaPlan.stats?.omittedAwarenessCount),budget:personaPlan.stats};
  result.trace.knowledgeContext={eventIds:[...knowledgeContext.keys()],units:estimateUnits(contextText),unresolvedRecordIds:unresolvedKnowledge,mode:'explicit_link_brief',extraModelCalls:0};
  result.trace.budget={ordinaryUnits:bodyParts.length?estimateUnits(ordinaryText(dialoguePacket.text)):0,ordinaryLimit:budget,currentUnits:estimateUnits(characterText),contextOmitted};
  result.trace.relevanceGate={rerankCutoffOmitted:result.rerankCutoff?.length??0,localCutoffOmitted,presentPeople:sceneSignals.presentPeople,discussedPeople:sceneSignals.discussedPeople,sceneTopics:sceneSignals.sceneTopics};
  if(skillPacket){result.trace.skillEvidence=skillPacket.trace;result.trace.budget.skillEvidenceUnits=estimateUnits(skillPacket.text);}
  for(const event of knowledgeContext.values())decisions.push({id:event.id,title:recordTitle(event),category:'events',status:'selected',detail:'knowledge_context',reason:'解释已注入知情的明确关联事件'});
  result.trace.packing={selected:packed.length+knowledgeContext.size+dialogueCards.length,memorySelected:memoryCount,memoryUnits,expanded:0,excerpts,brief:memoryCount-excerpts,omitted:omitted.length,duplicates:decisions.filter(d=>d.status==='duplicate').length,decisions};
  result.trace.packing.eventPacket={groups:eventPacket.groups,groupedRecords:eventPacket.groupedRecords,sharedLines:eventPacket.sharedLines,beforeChars:eventPacket.beforeChars,afterChars:eventPacket.afterChars,savedChars:eventPacket.savedChars};
  result.trace.timings.recallMs = (globalThis.performance?.now?.() ?? Date.now()) - startedAt;
  result.trace.timings.packingMs=(globalThis.performance?.now?.()??Date.now())-packingStarted;
  const emittedCards=[...packed,...knowledgeContext.values(),...dialogueCards];
  if(skillPacket)for(const record of skillPacket.records??[])if(!emittedCards.some(card=>card.id===record.id))emittedCards.push(record);
  return { status: 'preview', previewOnly: true, sent: false, degraded: result.trace.degraded, text: content, timeFocusText:bodyParts.length?timeFocus.text:'', cards: emittedCards, usedUnits: content ? estimateUnits(content) : 0, omitted, trace: result.trace };
}
