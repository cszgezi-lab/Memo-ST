import { SUMMARY_OUTPUT_CONTRACT } from './contracts.js';
import { clone } from './utils.js';

// Semantic authority stays with the frozen evidence and the full validator.
// This module changes enumerated scalars and absent metadata, never claims,
// knowledge status, timestamps already supplied, or source references.
const enums = SUMMARY_OUTPUT_CONTRACT.enums;
const common = { epistemicStatus:'epistemicStatus', perspective:'perspective' };
const fields = {
  events:{...common,state:'eventState'},
  awarenessChanges:{...common,status:'awarenessStatus',via:'awarenessVia'},
  entityFactChanges:common, relationshipChanges:{...common,evidenceKind:'relationEvidenceKind'},
  personaChanges:common, commitmentChanges:{...common,state:'eventState'},
  performanceHints:common, summaryView:common, conflicts:common,
};
const aliases = {
  awarenessStatus:{'已知':'known','知道':'known','已知情':'known','知情':'known','听说':'heard','听闻':'heard','怀疑':'suspected','疑似':'suspected','误信':'mistaken','误以为':'mistaken','明确不知情':'explicitly_unaware','明确不知道':'explicitly_unaware'},
  awarenessVia:{'亲眼目睹':'witnessed','目睹':'witnessed','在场听到':'heard_in_scene','阅读':'read','被告知':'told','背景设定':'background','用户确认':'user_confirmed','特殊能力':'special_ability'},
  eventState:{'提议':'proposed','尝试':'attempted','已接受':'accepted','已完成':'completed','拒绝':'declined','已取消':'canceled'},
  epistemicStatus:{'直接观察':'observed','用户明确':'user_asserted','角色自述':'character_claim','推测':'inferred','未知':'unknown'},
  perspective:{'第一人称':'first_person','第二人称':'second_person','第三人称':'third_person','全知视角':'omniscient','未知':'unknown'},
  relationEvidenceKind:{'表达':'expression','回应':'response','双方确认':'mutual_confirmation','边界':'boundary','共同经历':'shared_experience','习惯':'habit'},
};

export function normalizeSummaryEnums(output) {
  const value=clone(output); let normalizedFields=0,unknownEvidenceTypes=0,unknownKnowledgeMetadata=0,unknownEventPerspectives=0,misplacedEvidenceKinds=0;
  for(const [category,mapping] of Object.entries(fields)) {
    if(!Array.isArray(value?.[category]))continue;
    for(const row of value[category]) {
      if(!row||typeof row!=='object'||Array.isArray(row))continue;
      if(category==='events'&&!Object.hasOwn(row,'perspective')){row.perspective='unknown';unknownEventPerspectives++;}
      // Missing evidence classification is unknown, never observed or user
      // confirmed. Keep the sourced statement with that visible qualification;
      // state, knowledge status, sources and malformed explicit values
      // still need validation. This does not repair omitted story content.
      if(['events','entityFactChanges','relationshipChanges','personaChanges','commitmentChanges'].includes(category)&&!Object.hasOwn(row,'epistemicStatus')){
        row.epistemicStatus='unknown';unknownEvidenceTypes++;
      }
      // A relation-evidence label describes the interaction, not whether a
      // claim is observed/inferred. Do not promote it to observed. Preserve
      // the sourced content with explicitly unknown truth classification.
      if(typeof row.epistemicStatus==='string'&&enums.relationEvidenceKind.includes(row.epistemicStatus)&&!enums.epistemicStatus.includes(row.epistemicStatus)){
        row.epistemicStatus='unknown';misplacedEvidenceKinds++;
      }
      // Absence is not an acquisition event. In particular an explicitly
      // unaware person may have no acquisition channel at all. Retain the
      // original claim/status and expose missing metadata without inventing
      // an event time, witness, or person. Explicit invalid values still fail.
      if(category==='awarenessChanges'){
        if(!Object.hasOwn(row,'via')){row.via='unknown';unknownKnowledgeMetadata++;}
        if(!Object.hasOwn(row,'learnedAt')){row.learnedAt=null;unknownKnowledgeMetadata++;}
      }
      for(const [field,type] of Object.entries(mapping)) {
        // The validator supports knowledgeStatus as a status alias too.
        const key=field==='status'&&row.status==null&&row.knowledgeStatus!=null?'knowledgeStatus':field;
        const old=row[key]; if(typeof old!=='string'||enums[type].includes(old))continue;
        const word=old.trim().toLowerCase();
        const next=enums[type].includes(word)?word:(Object.hasOwn(aliases[type]??{},word)?aliases[type][word]:undefined);
        if(next!==undefined&&old!==next){row[key]=next;normalizedFields++;}
      }
    }
  }
  return {output:value,normalizedFields,unknownEvidenceTypes,unknownKnowledgeMetadata,unknownEventPerspectives,misplacedEvidenceKinds};
}

/** Missing duration/context means unspecified, not permanent or universal.
 * Missing scope is closed to the cited scene, never inferred as a lasting trait.
 * The full validator still requires a subject, target and valid evidence. */
export function normalizePersonaValidity(output) {
  const value=clone(output);let defaultedValidityFields=0,liftedPersonaContexts=0,unknownPersonaContexts=0,restrictedPersonaScopes=0;
  if(Array.isArray(value?.personaChanges))for(const row of value.personaChanges){
    if(!row||typeof row!=='object'||Array.isArray(row))continue;
    if(!['expiresAt','validUntil','term','duration'].some(key=>Object.hasOwn(row,key))){
      row.expiresAt=null;defaultedValidityFields++;
    }
    // Some providers put the already explicit context on the quoted dialogue.
    // Lift only one unanimous, fully attributed context for these same people;
    // never infer it from a description, a different speaker, or a broad scope.
    const dialogues=row.keyDialogues,subject=row.subject??row.person??row.entity;
    if(!Object.hasOwn(row,'context')&&typeof subject==='string'&&typeof row.object==='string'&&Array.isArray(dialogues)&&dialogues.length&&dialogues.every(d=>d&&d.speaker===subject&&d.to===row.object&&typeof d.context==='string'&&d.context.trim())){
      const contexts=new Set(dialogues.map(d=>d.context));
      if(contexts.size===1){row.context=dialogues[0].context;liftedPersonaContexts++;}
    }
    if(!Object.hasOwn(row,'context')){row.context='情境未注明；仅限所列对象与范围，不推定普遍或永久变化';unknownPersonaContexts++;}
    // This is an application restriction, not a claim about the story. Keep
    // the original observation and its evidence; do not invent duration,
    // people or transfer the observation into a permanent character fact.
    // An explicit empty/invalid value is NOT silently rewritten.
    if(!Object.hasOwn(row,'scope')){
      row.scope='适用范围未注明；仅作所列来源场景中针对所列对象的观察，不外推到其他场景或长期人设';
      restrictedPersonaScopes++;
    }
  }
  return {output:value,defaultedValidityFields,liftedPersonaContexts,unknownPersonaContexts,restrictedPersonaScopes};
}

function targetFor(bundle,path) {
  const match=/^([a-zA-Z]+)\[(0|[1-9]\d{0,6})\]\.([a-zA-Z]+)$/.exec(path??'');
  if(!match)return null;
  const [,category,position,field]=match;
  const mapping=Object.hasOwn(fields,category)?fields[category]:null;
  const type=mapping&&Object.hasOwn(mapping,field)?mapping[field]:null;
  const record=bundle[category]?.[Number(position)];
  return type&&record&&typeof record==='object'?{category,index:Number(position),field,type,record,path}:null;
}

// Transport normalization only: some providers emit record ids and event
// references as JSON numbers even though the contract treats them as opaque
// strings. Both sides are stringified identically; what the id points at is
// still decided by the full validator.
export function normalizeRecordIdentifiers(output){
  const value=clone(output);let normalizedIdentifiers=0;
  const scalar=raw=>{if(typeof raw==='number'&&Number.isFinite(raw)){normalizedIdentifiers++;return String(raw);}return raw;};
  for(const category of Object.keys(fields)){
    // A non-array category is malformed input the validator must reject; the
    // transport normalization never iterates or rewrites it.
    for(const row of Array.isArray(value?.[category])?value[category]:[]){
      if(!row||typeof row!=='object'||Array.isArray(row))continue;
      if(Object.hasOwn(row,'id'))row.id=scalar(row.id);
      if(Object.hasOwn(row,'eventRef'))row.eventRef=scalar(row.eventRef);
      if(Array.isArray(row.eventRefs))row.eventRefs=row.eventRefs.map(scalar);
    }
  }
  return {output:value,normalizedIdentifiers};
}

// A residual invalid enum no longer discards the whole paid batch. Fields
// whose vocabulary contains 'unknown' fall back to that explicitly
// unclassified value with a pending review marker; every other validator
// (sources, coverage, structure) still runs and still fails on real damage.
export function quarantineInvalidEnums(bundle,validation){
  const value=clone(bundle),paths=[];
  for(const issue of validation.validationIssues??[]){
    const target=targetFor(value,issue.path);
    if(!target||!enums[target.type].includes('unknown'))continue;
    const current=target.record[target.field];
    // 'required' is quarantined only for an absent/null/empty enum value; a
    // required non-enum field (person, sources…) still fails validation.
    const eligible=issue.reason==='invalid_enum'||issue.reason==='required'&&(typeof current!=='string'||!current.trim());
    if(!eligible)continue;
    const original=current;
    target.record[target.field]='unknown';
    target.record.enumReview={status:'pending',field:target.field,...(typeof original==='string'&&original.length<=160?{originalValue:original}:{})};
    paths.push(issue.path);
  }
  return {output:value,paths};
}

// Unknown commitment state is a quarantined observation, NOT an accepted
// promise. Keep the sourced text for targeted review instead of losing a
// whole batch. Every other validator, including source and coverage, still runs.
export function deferCommitmentStates(bundle,validation){
  const value=clone(bundle),paths=[];
  for(const issue of validation.validationIssues??[]){
    const m=/^commitmentChanges\[(\d+)\]\.state$/.exec(issue.path??'');
    if(!m||!['invalid_enum','required'].includes(issue.reason))continue;
    const row=value.commitmentChanges?.[Number(m[1])];if(!row)continue;
    const original=row.state??row.status;
    row.state='unknown';
    row.stateReview={status:'pending',reason:issue.reason,originalType:typeof original,
      ...(typeof original==='string'&&original.length<=160?{originalValue:original}:{})};
    paths.push(issue.path);
  }
  return {output:value,paths};
}
