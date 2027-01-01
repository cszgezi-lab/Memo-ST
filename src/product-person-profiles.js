import { stableStringify } from './utils.js';
import { fieldLabel, sourceFloors } from './product-narrative.js';
import { dictionaryQuery, sanitizePersonName } from './product-dictionary.js';

export const factValue = record => Object.hasOwn(record,'to')?record.to:Object.hasOwn(record,'value')?record.value:record.newValue;
export const factSubject = record => {
  const raw = record?.entity ?? record?.entityId;
  if (typeof raw !== 'string') return raw;
  return sanitizePersonName(raw) || raw.split('\n')[0].trim();
};
export const factKey = record => record.fieldKey??record.field??record.key;

const CASH_FIELD=/^(?:(日元|美元|人民币|港元|欧元|英镑|金币|银币|铜币))?(?:现金余额|现金持有量|持有现金|现金)$/u;
const BOGUS_PIPE_VAL_RE=/^(?:\||\|-|\|\+|>|>-|>\+)$/u;

export function isTimestampSplitFact(record){
  if(record?.customModuleId||record?.fieldId)return false;
  const k=String(factKey(record)??'').trim(),v=String(factValue(record)??'').trim();
  return k.length>18&&/\d{1,2}$/u.test(k)&&/^\d{2}(?:\D|$)/u.test(v);
}

export function healFactRecordForDisplay(record){
  if(!isTimestampSplitFact(record))return record;
  const k=String(factKey(record)??'').trim(),v=String(factValue(record)??'').trim();
  const healedVal=`${k}:${v}`;
  return {
    ...record,
    field:'阶段状态',
    ...(Object.hasOwn(record,'key')?{key:'阶段状态'}:{}),
    ...(record.fieldKey?{fieldKey:'阶段状态'}:{}),
    ...(Object.hasOwn(record,'fieldLabel')?{fieldLabel:'阶段状态'}:{}),
    to:healedVal,
    ...(Object.hasOwn(record,'value')?{value:healedVal}:{}),
    ...(Object.hasOwn(record,'newValue')?{newValue:healedVal}:{}),
    description:`${factSubject(record)} · 阶段状态：${healedVal}`,
  };
}

export function cashUnit(record){
  if(record.customModuleId||record.fieldId)return null;
  const match=CASH_FIELD.exec(String(factKey(record)??'').trim());
  if(!match)return null;
  const value=factValue(record);
  const amount=typeof value==='string'&&/^\s*[+-]?\d[\d,]*(?:\.\d+)?\s*([^\d\s.,，。；;()（）]+)(?:\s*[（(].*)?\s*$/u.exec(value);
  if(match[1]&&amount&&match[1]!==amount[1])return null;
  return match[1]??(amount?amount[1]:null);
}

export function attributeField(record){
  if(cashUnit(record))return '现金余额';
  const key=factKey(record);
  return typeof key==='string'?key.trim():key;
}

// Only explicit transaction fields participate. Balance/age/snapshot numbers
// retain their normal replacement semantics. Stored evidence stays immutable.
export function numericFactProjection(records){
  const totals=new Map(),seen=new Set(),projected=new Map();let sequence=0;
  const ordered=[...records].sort((a,b)=>Math.max(-1,...sourceFloors(a))-Math.max(-1,...sourceFloors(b)));
  for(const r of ordered){
    if(r.numericProjection||r.customModuleId||r.category&&r.category!=='entityFactChanges')continue;
    const kind=/^(?:本次|当次|今日|当天|当日)(收入|支出)$/.exec(factKey(r)??'');
    const amount=/^(\d{1,14})(?:\.(\d{1,2}))?\s*([^\d\s.,+-]+)$/.exec(String(factValue(r)??'').trim());
    if(!kind||!amount||!factSubject(r)||!sourceFloors(r).length||['unknown','uncertain','rumor','inferred'].includes(r.epistemicStatus))continue;
    const key=stableStringify([factSubject(r),kind[1],amount[3],r.account??null,r.scope??null]);
    const duplicate=r.id?key+'\0'+r.id:null;if(duplicate&&seen.has(duplicate))continue;if(duplicate)seen.add(duplicate);
    const cents=BigInt(amount[1])*100n+BigInt((amount[2]??'').padEnd(2,'0'));
    const total=(totals.get(key)??0n)+cents;totals.set(key,total);
    const value=(total/100n).toString()+(total%100n?'.'+(total%100n).toString().padStart(2,'0'):'')+amount[3];
    const field='累计'+kind[1]+'（'+amount[3]+(r.account?'·'+r.account:'')+'）';
    const description=`${factSubject(r)} · ${field}：${value}`;
    projected.set(r,{...r,field,...(r.fieldKey?{fieldKey:field}:{}),to:value,...(r.category?{description,text:description,searchText:[description,r.searchText??''].join('\n')}:{}),numericProjection:true,numericStep:++sequence,numericOriginalValue:factValue(r)});
  }
  return records.map(r=>projected.get(r)??r);
}

// Older accepted records may name a person with a string, an explicit list or
// an {id,name} reference. Do not let an internal ID hide a supplied name.
export function explicitSubjectNames(value){
  if(Array.isArray(value))return value.flatMap(explicitSubjectNames);
  if(value&&typeof value==='object')return explicitSubjectNames(value.name??value.id);
  return typeof value==='string'&&value.trim()?[value.trim()]:[];
}
export function awarenessSubjects(record){
  return [...new Set([record.person,record.audience,record.actorId,record.personId].flatMap(explicitSubjectNames))];
}
export function awarenessSubjectLabel(record){
  const named=[record.person,record.audience].flatMap(explicitSubjectNames);
  return [...new Set(named.length?named:awarenessSubjects(record))].join('、');
}

/** Records that belong to one named person rather than to the shared timeline:
 * an attribute, a relationship, a promise or a persona shift. The people page
 * reads them; the memory page keeps events, awareness, floors and references. */
export const PERSON_RECORD_CATEGORIES = Object.freeze(['entityFactChanges','relationshipChanges','commitmentChanges','personaChanges']);

// Owners are explicit record fields, never the names found in recalled events.
// Mentioning a person selects their reference dossier, not proof of presence.
export function characterRecordSubjects(card) {
  let names=[];
  if(card.category==='entityFactChanges')names=[factSubject(card)];
  else if(card.category==='personaChanges')names=[card.subject??card.person??card.entity];
  else if(card.category==='relationshipChanges')names=[card.from??card.subject,card.to??card.object];
  else if(card.category==='awarenessChanges')names=awarenessSubjects(card);
  else if(card.category==='performanceHints')names=[card.subject??card.person??card.entity,...(card.entities??[]).filter(e=>typeof e==='object'&&e.kind==='人物').map(e=>e.name)];
  // Explicitly stored subjects need not fit the search dictionary's 80-char
  // vocabulary rule. A configured “主角” is valid; bare pronouns aren't IDs.
  return [...new Set(names.flatMap(explicitSubjectNames).filter(n=>!/^(我|你|他|她|它|我们|你们|他们|她们|i|you|he|she|they)$/i.test(n)))];
}

/** Read-only projection. No per-person count/length limit, model call or schema
 * migration. Disabled/retracted cards must be removed by selectRecallCards.
 * Aliases select records but never merge the identities of their owners.
 */
export function fullCharacterGroups(cards,query,dictionary) {
  // Only an explicit non-person classification can remove a fact owner from
  // full-person injection. Untyped old/DIY owners keep the existing fallback;
  // a real person classification or person-specific record wins a conflict.
  // Objects remain ordinary retrievable facts, not discarded memories.
  const lower=s=>s.toLocaleLowerCase(),nonPeople=new Set(),people=new Set();
  for(const term of [...cards.flatMap(c=>c.entities??[]),...(dictionary.entries??[])]){
    if(typeof term?.name!=='string')continue;
    if(['地点','组织','物品'].includes(term.kind))nonPeople.add(lower(term.name));
    if(term.kind==='人物')people.add(lower(term.name));
  }
  for(const card of cards)if(card.category!=='entityFactChanges')for(const name of characterRecordSubjects(card))people.add(lower(name));
  const rows=cards.map(card=>({card,subjects:characterRecordSubjects(card).filter(name=>!nonPeople.has(lower(name))||people.has(lower(name)))})).filter(r=>r.subjects.length);
  const names=[...new Set(rows.flatMap(r=>r.subjects))];
  const entries=[...(dictionary.entries??[])];
  for(const name of names)if(!entries.some(e=>[e.name,...e.aliases].some(n=>lower(n)===lower(name))))entries.push({name,aliases:[],indexWords:[],kind:'人物',ambiguous:[]});
  // The retrieval query's expansion cap must not truncate a scene's roster.
  const matched=dictionaryQuery(query,{...dictionary,entries},{entityLimit:Infinity});
  const matchedNames=new Set(matched.entities.map(lower));
  const active=names.filter(name=>{
    const exact=entries.find(e=>lower(e.name)===lower(name));
    if(exact)return !exact.disabled&&matchedNames.has(lower(name));
    const owners=entries.filter(e=>!e.disabled&&e.aliases.some(a=>lower(a)===lower(name))&&!e.ambiguous.some(a=>lower(a)===lower(name)));
    return owners.length===1&&matchedNames.has(lower(owners[0].name));
  });
  const groups=active.map(subject=>({subject,records:[]})),byName=new Map(groups.map(g=>[g.subject,g]));
  for(const row of rows){const owner=row.subjects.find(n=>byName.has(n));if(owner)byName.get(owner).records.push(row.card);}
  return {groups:groups.filter(g=>g.records.length),people:active,matched};
}

// A read-only presentation, not a new persistent schema. Arbitrary user/model
// attributes remain first-class. Search aliases are not identity authority.
/** Star level of one fact, for ranking a whole dossier. This mirrors
 * recordImportance in src/product-memory.js, which cannot be imported here
 * without a cycle; the fallback uses only evidence this module already holds.
 *
 * Exported (2026-09-25, U209): `product-memory.js` imports this to score
 * field groups inside the personaModularBudget planner. Do NOT add an
 * import from product-memory.js to this file as a "convenience" — the
 * reverse cycle is what motivated keeping the function local in the first
 * place. If new signal sources are needed, mirror them here instead. */
export function factImportance(record){
  const raw=typeof record?.importance==='number'?record.importance:Number(record?.importance);
  const score=Number.isFinite(raw)&&raw>=1?Math.min(10,Math.round(raw)):(()=>{
    const floors=(record?.sourceRefs??[]).length||(record?.sourceFloors??[]).length;
    const links=1+(record?.eventRefs??[]).length+(record?.eventRef?1:0)+((record?.participants??[]).length>1?1:0);
    return Math.max(3,Math.min(7,links*2+(floors>1?1:0)));
  })();
  return Math.min(5,Math.max(1,Math.ceil(score/2)));
}
export function characterProfiles(cards=[]) {
  const profiles=new Map();
  for(const rawCard of cards){
    if(rawCard?.category!=='entityFactChanges'||rawCard.customModuleId)continue;
    if(BOGUS_PIPE_VAL_RE.test(String(factValue(rawCard)??'').trim()))continue;
    const card=healFactRecordForDisplay(rawCard);
    const subject=factSubject(card),key=factKey(card);
    if(typeof subject!=='string'||!subject.trim()||typeof key!=='string')continue;
    if(!profiles.has(subject))profiles.set(subject,{id:`profile:${subject}`,subject,fields:[],records:[]});
    const profile=profiles.get(subject);profile.records.push(card);
    let field=profile.fields.find(f=>f.key===key);
    if(!field){field={key,label:card.fieldLabel??fieldLabel(key),versions:[]};profile.fields.push(field);}
    // Identical values share one visible paragraph, with every evidence row
    // available underneath. A -> B -> A and knowledge differences aren't lost.
    const value=factValue(card),signature=stableStringify(value);
    let version=field.versions.find(v=>v.signature===signature);
    if(!version){version={value,signature,records:[]};field.versions.push(version);}
    version.records.push(card);
  }
  for(const profile of profiles.values())for(const field of profile.fields){
    const latest=version=>Math.max(-1,...version.records.flatMap(sourceFloors));
    field.versions.sort((a,b)=>latest(b)-latest(a)||Math.max(0,...b.records.map(r=>r.numericStep??0))-Math.max(0,...a.records.map(r=>r.numericStep??0)));
  }
  // A whole dossier ranks by its most important attribute, so one ★★★★★ fact lifts
  // the person instead of the card sinking as an unranked record in the list.
  return [...profiles.values()].map(profile=>({...profile,importanceLevel:Math.max(1,...profile.records.map(factImportance))}));
}
// Latest value of each field is standing context. An earlier row leaves that
// card only when a strictly later source floor, or the same floor with a later
// validFrom, identifies a successor. Same-moment disagreements stay together.
// Authoritative user edits stay in the same channel as observed records so
// editing the latest record updates it in place instead of splitting behind
// older observed rows.
export function currentAttributeRecords(records,{subject}={}){
  const groups=new Map();
  for(const rawRecord of records){
    if(rawRecord?.category!=='entityFactChanges'||!factSubject(rawRecord)||!factKey(rawRecord))continue;
    if(BOGUS_PIPE_VAL_RE.test(String(factValue(rawRecord)??'').trim()))continue;
    const record=healFactRecordForDisplay(rawRecord);
    const epistemicChannel=(record.epistemicStatus==null||record.epistemicStatus==='user_asserted')?'observed':record.epistemicStatus;
    const key=stableStringify([subject??factSubject(record),attributeField(record),cashUnit(record),
      record.account??null,record.scope??null,record.context??null,record.customModuleId??null,record.fieldId??null,
      epistemicChannel]);
    const rows=groups.get(key)??[];rows.push(record);groups.set(key,rows);
  }
  const current=[],older=[];
  const rank=record=>{
    const floors=sourceFloors(record);
    const tick=Number.isSafeInteger(record?.observed_tick)&&record.observed_tick>=0?record.observed_tick:-1;
    const floor=floors.length?Math.max(...floors):tick;
    const editedMs=typeof record?.editedAt==='string'?(Date.parse(record.editedAt)||0):0;
    const userAuthored=(record?.epistemicStatus==='user_asserted'||record?.user_authored)?1:0;
    return {floor,from:typeof record.validFrom==='string'?record.validFrom:'',step:record.numericProjection?record.numericStep??0:0,editedMs,userAuthored};
  };
  const compareRank=(a,b)=>{
    const x=rank(a),y=rank(b);
    return y.floor-x.floor||y.from.localeCompare(x.from)||y.step-x.step||y.editedMs-x.editedMs||y.userAuthored-x.userAuthored;
  };
  for(const rows of groups.values()){
    const ordered=[...rows].sort(compareRank);
    const top=rank(ordered[0]),known=top.floor>=0||top.from!=='';
    const kept=known?ordered.filter(record=>{const item=rank(record);return item.floor===top.floor&&item.from===top.from&&item.step===top.step;}):ordered;
    const keep=new Set(kept);
    for(const record of ordered)(keep.has(record)?current:older).push(record);
  }
  if(groups.size>1){
    current.sort(compareRank);
    older.sort(compareRank);
  }
  return {current,older};
}

export function attributeFieldGroups(records, subject){
  const fields=new Map();
  for(const rawRecord of records){
    if(BOGUS_PIPE_VAL_RE.test(String(factValue(rawRecord)??'').trim()))continue;
    const record=healFactRecordForDisplay(rawRecord);
    const field=attributeField(record)??'属性';
    const rows=fields.get(field)??[];
    rows.push(record);fields.set(field,rows);
  }
  return [...fields].map(([field,rows])=>({field,...currentAttributeRecords(rows,{subject})})).filter(g=>g.current.length>0);
}
// Only identical fact payload AND guards may be omitted from a recall packet.
// Different dates, belief holders, values or scoped custom modules stay distinct.
export function sameFactForRecall(a,b){
  if(a.category!=='entityFactChanges'||b.category!=='entityFactChanges'||!factSubject(a)||!factKey(a))return false;
  const signature=r=>stableStringify({entity:factSubject(r),field:factKey(r),fieldId:r.fieldId??null,value:factValue(r),
    temporal:r.temporal??null,validFrom:r.validFrom??null,validUntil:r.validUntil??null,
    epistemicStatus:r.epistemicStatus??null,context:r.context??null,scope:r.scope??null,account:r.account??null,
    from:r.from??r.oldValue??null,confirmed:r.confirmed??null,changeKind:r.changeKind??null,correctionOf:r.correctionOf??null,
    awareness:(r.awareness??[]).map(({id,sourceRefs,...row})=>row),eventRef:r.eventRef??null,eventRefs:r.eventRefs??[],
    customModuleId:r.customModuleId??null,viewpoints:r.viewpoints??[],keyDialogues:r.keyDialogues??[],followUps:r.followUps??[]});
  return signature(a)===signature(b);
}
