import { facets,traitForms } from './v4-graph.js';
import { foldName } from './persona-identity.js';

const durableDetail = /只是.{1,60}而已|仅限|只限|除非|否则|不准|不许|底线|界限|规矩|条件是|一旦|违约|停手|约定|承诺|不能再|假扮|伪装|编造|说辞|借口|掩饰|比起|相比|宁愿|不得不|退路|原样|照搬|与其|只好|迫于|unless|boundary|undercover|pretend|compared with|on condition/iu;

function continuityClauses(source) {
  const text = source.replace(/<(think|thinking|analysis|reasoning|script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu,' ');
  return text.split(/(?<=[。！？；!?])|\n/u).map(part=>part.trim())
    .filter(part=>part.length>=8 && part.length<=140 && !/[<>]/u.test(part) && durableDetail.test(part));
}

export function continuityNotes(evidence, floors, summary, cues) {
  const notes = [];
  for (const floor of floors) {
    const row = evidence.get(floor);
    if (!row?.clauses?.length) continue;
    const single = floors.length === 1 && row.clauses.length <= 2;
    for (const clause of row.clauses) {
      if (summary.includes(clause) || notes.some(note=>note.text===clause)) continue;
      if (!single && !cues.some(cue=>cue.length>=2 && clause.includes(cue)) &&
          !row.clauses.some(part=>cues.some(cue=>cue.length>=3 && part.includes(cue)))) continue;
      notes.push({floor,text:clause});
      if (notes.length===2) return notes;
    }
  }
  return notes;
}

export function localEvidence(messages,dictionary={}){
  const people=new Map();
  for(const e of dictionary?.entries??[])if(!e.disabled&&e.kind==='人物'){
    for(const name of [e.name,...(e.aliases??[])]){
      const k=foldName(name);
      if(k.length>1)people.set(k,people.has(k)&&people.get(k)!==e.name?null:e.name);
    }
  }
  const names = [...people].filter(([, name]) => name);
  return messages.map(m=>{
    const text=String(m.text??''),body=names.length ? foldName(text) : "",quotes=[];
    for (const match of text.matchAll(/“[^”]+”|「[^」]+」|『[^』]+』|"[^"\n]+"/gu)) {
      const start = match.index + 1, end = match.index + match[0].length - 1;
      const lead = text.slice(Math.max(0, start - 42), start - 1);
      const explicit = lead.match(/([\p{L}·]{1,12}?)(?:说道|说|道|问|答|喊)?[：:]\s*$/u)?.[1];
      const speaker = explicit ? people.get(foldName(explicit)) ?? explicit : m.speaker;
      const id = 'Q' + m.index + '.' + (quotes.length + 1);
      quotes.push({id,start,end,text:text.slice(start,end),speaker,floor:m.index,explicit:Boolean(explicit)});
    }
    const row = {index:m.index,id:m.id,speaker:m.speaker,clauses:continuityClauses(text),quotes,acts:facets(text),
      clocks:[...text.matchAll(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}:\d{2}|第\d+天/gu)].map(x=>x[0]),
      entities:[...new Set(names.filter(([key])=>body.includes(key)).map(([,v])=>v))]};
    Object.defineProperty(row,"sourceText",{value:text});
    return row;
  });
}

export function repairFields(parsed,evidence){
  if(!parsed)return parsed;
  const rows=[...(parsed.eventUpdates??[]),...(parsed.microSummaries??[])];
  for(const row of rows){
    const text=[row.title,row.body,row.summary].filter(Boolean).join(' ');
    const cues=Array.isArray(row.searchCues)?row.searchCues:typeof row.searchCues==='string'?row.searchCues.split(/[,，、]/u):[];
    const extra=[...text.matchAll(/《([^》]{2,30})》/gu)].map(x=>x[1]);
    for(const v of evidence)for(const n of v.entities)if(text.includes(n))extra.push(n);
    const related={pledge:['承诺','约好'],breach:['爽约','未兑现'],transfer:['交接','转交'],preference:['喜好','口味'],keepsake:['信物','纪念品'],reveal:['告知','揭晓'],travel:['出行','行程'],music:['演奏','乐器'],test:['测定','检验']};
    for(const act of facets(text))extra.push(...related[act]??[]);
    extra.push(...traitForms(text));
    row.searchCues=[...new Set([...cues,...extra].map(x=>String(x).trim()).filter(Boolean))];
    if(!row.time&&evidence.length===1&&evidence[0].clocks.length===1&&text.includes(evidence[0].clocks[0]))row.time=evidence[0].clocks[0];
    for(const q of Array.isArray(row.keyDialogues)?row.keyDialogues:[]){
      if(!q||typeof q!=='object'||q.text||!q.speaker)continue;
      const found=evidence.flatMap(m=>m.quotes).filter(s=>s.speaker===q.speaker);
      if(found.length===1&&text.includes(found[0].text))q.text=found[0].text;
    }
  }
  return parsed;
}

export function reconcileWindow(output,records){
  for(const e of output.events??[]){
    if(e.updatesEventId||!e.title||!e.participants?.length)continue;
    const matched=(records?.events??[]).filter(r=>r.title===e.title&&r.participants?.length===e.participants.length&&
      r.participants.every(p=>e.participants.includes(p))&&r.eventKey&&e.eventKey===r.eventKey);
    if(matched.length===1&&matched[0].id!==e.id)e.updatesEventId=matched[0].id;
  }
  return output;
}
export function deltaRecords(records, messages, dictionary, evidence = localEvidence(messages, dictionary)) {
  const names = new Set(evidence.flatMap(row => row.entities));
  const actions = new Set(evidence.flatMap(row => row.acts));
  const body = foldName(messages.map(row => row.text).join('\n'));
  const aliases = new Map();
  function bind(name, values = []) {
    if (typeof name !== 'string' || !name) return;
    for (const value of [name, ...(Array.isArray(values) ? values : [values]), ...name.split(/[·・\s]+/u), ...(/^\p{Script=Han}{3,}$/u.test(name) ? [name.slice(-2)] : [])]) {
      const key = foldName(value);
      if (key.length < 2) continue;
      if (!aliases.has(key)) aliases.set(key, new Set());
      aliases.get(key).add(name);
    }
  }
  for (const entry of dictionary?.entries ?? []) if (!entry.disabled) bind(entry.name,entry.aliases);
  for (const row of records.summaryView ?? []) {
    for (const [name, list] of Object.entries(row.newAliases ?? {})) bind(name, list);
  }
  for (const group of [records.events,records.commitmentChanges]) {
    for (const row of group ?? []) for (const actor of row.participants ?? []) bind(actor);
  }
  for (const [term, owners] of aliases) {
    if (owners.size === 1 && body.includes(term)) names.add(owners.values().next().value);
  }
  const start = messages[0]?.index ?? 0;
  const current = new Map();
  for (const fact of records.entityFactChanges ?? []) {
    if (fact.validFrom > start || fact.validUntil < start) continue;
    current.set(JSON.stringify([fact.subject,fact.field]),fact);
  }
  for (const fact of current.values()) {
    const value = String(fact.value ?? fact.object ?? '');
    if (fact.subject && !fact.revoked && [value,...traitForms(value)].some(term => term.length > 1 && body.includes(foldName(term)))) names.add(fact.subject);
  }
  const prose = messages.map(message => message.text).join('\n');
  const relevant = row => {
    const actors = [row.person, row.subject, row.entity, row.name, row.from, row.to,
      ...(row.participants ?? []), ...(row.pair ?? []), ...(row.subjects ?? [])];
    return actors.some(name => typeof name === 'string' && name.length > 1 && (names.has(name) || prose.includes(name)))
      || [row.title, row.threadTitle, row.location, row.object, row.trackedObject, ...(Array.isArray(row.objects) ? row.objects : []), ...(Array.isArray(row.searchCues) ? row.searchCues : [])]
        .some(term => typeof term === 'string' && term.length > 1 && (names.has(term) || prose.includes(term)))
      || facets([row.title,row.content,row.description,row.immutable_anchor?.origin_text,row.mutable_progress?.delta].join(' ')).some(act => actions.has(act));
  };
  const delta = { matchedNames:names };
  const events = records.events ?? [];
  const selected = new Set(events.slice(-2));
  for (const event of events) if (relevant(event)) selected.add(event);
  const byId = new Map(events.map(event => [event.id, event]));
  for (const event of selected) {
    for (const ref of [event.updatesEventId,event.mergeInto]) {
      const parent = byId.get(ref);
      if (parent) selected.add(parent);
    }
  }
  delta.events = events.filter(row => selected.has(row));
  const threads = records.commitmentChanges ?? [];
  const threadIds = new Set();
  for (const row of threads.filter(relevant)) {
    for (const k of [row.thread_id, foldName(row.threadTitle || row.title || ''), row.id]) if (k) threadIds.add(k);
  }
  delta.matchedThreadIds = threadIds;
  delta.commitmentChanges = threads;
  for (const key of ['entityFactChanges','relationshipChanges','personaChanges','awarenessChanges','summaryView']) {
    delta[key] = (records[key] ?? []).filter(row => row.confirmed || row.via === 'user_confirmed' || row.customModule
      || row.newAliases && Object.keys(row.newAliases).some(name => names.has(name) || prose.includes(name)) || relevant(row));
  }
  return delta;
}
