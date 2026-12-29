import { tokenizeChinese } from './retrieval.js';

export function stripNonStoryRpgBlocks(value, { extraExcludedTags = [], autoStripRpgBlocks = true, stripBilingual = true } = {}) {
  const tags = String(extraExcludedTags).split(/[,，\s]+/u).filter(tag => /^[\p{L}_][\p{L}\d_:.~-]{0,63}$/u.test(tag));
  const privateTags = ['think','thinking','analysis','reasoning','thought'];
  const privateSuffix = autoStripRpgBlocks ? ['(?:[a-z0-9]+[_-])+think(?:ing)?'] : [];
  const meta = autoStripRpgBlocks ? ['UpdateVariable','JSONPatch','status_current_variable','status_bar','mainline_status','pending_threads','action_choices','options','ooc','hud','summary','StatusPlaceHolderImpl','(?:[a-z0-9]+[_-])+hud','(?:[a-z0-9]+[_-])+status','(?:[a-z0-9]+[_-])+director','(?:[a-z0-9]+[_-])+recap','(?:[a-z0-9]+[_-])+check','(?:[a-z0-9]+[_-])+plan','(?:[a-z0-9]+[_-])+note','(?:[a-z0-9]+[_-])+report','(?:[a-z0-9]+[_-])+mind','(?:[a-z0-9]+[_-])+options','(?:[a-z0-9]+[_-])+quest','(?:[a-z0-9]+[_-])+tone','(?:[a-z0-9]+[_-])+typesetting_spec','(?:[a-z0-9]+[_-])+physiology','(?:[a-z0-9]+[_-])+weather','(?:[a-z0-9]+[_-])+battle_[a-z0-9_]+','(?:[a-z0-9]+[_-])+rpg_[a-z0-9_]+','(?:[a-z0-9]+[_-])+b\\d+_hit'] : [];
  const names = [...privateTags, ...privateSuffix, ...meta, ...tags.map(tag => tag.replaceAll('.', '\\.'))].join('|');
  const marker = new RegExp('<(/?)(' + names + ')(?=[\\s/>])[^>]*>', 'giu');
  let result = '', cursor = 0;
  const stack = [];
  const text = String(value ?? '');
  for (const match of text.matchAll(marker)) {
    const name = match[2].toLowerCase();
    if (!match[1]) {
      if (!stack.length) result += text.slice(cursor, match.index) + '\n';
      if (!match[0].endsWith('/>')) stack.push(name);
    } else if (stack.length) {
      if (stack.at(-1) === name) stack.pop();
    } else if (privateTags.includes(name) || /_think(?:ing)?$/i.test(name)) result = '';
    cursor = match.index + match[0].length;
  }
  result += stack.length ? '' : text.slice(cursor);
  if (autoStripRpgBlocks) {
    result = result.replace(/^[ \t]*\[Opt\d+\s*[:：][^\r\n]*/gimu, '');
    if (stripBilingual && (result.match(/\p{Script=Han}/gu)?.length ?? 0) >= 40) {
      result = result.replace(/<(ja|en|jp|ko)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '\n');
    }
  }
  return result.trim();
}

export const evidenceWithoutPlanning = value => stripNonStoryRpgBlocks(value);
export const narrativeEvidence = evidenceWithoutPlanning;

// Public-speech projection only. General narrative/diary readers still need
// private thoughts. Scan before line filtering can discard standalone markers.
// Preserve all outside bytes and insert a non-whitespace boundary, so removing
// private text cannot join a speaker, utterance or GAL translation across it.
export function withoutPrivateSpeech(value){
  const text=String(value??''),ranges=[];
  let cursor=0,depth=0,opened=0;
  while(cursor<text.length){
    const start=text.indexOf('<',cursor);if(start<0)break;
    if(text.startsWith('<!--',start)){
      const end=text.indexOf('-->',start+4);cursor=end<0?text.length:end+3;continue;
    }
    const head=/^<\s*(\/?)\s*([A-Za-z][A-Za-z0-9_:-]*)(?=[\s/>]|$)/u.exec(text.slice(start));
    if(!head){cursor=start+1;continue;}
    const privateTag=head[2].toLowerCase()==='sy_private';
    let end=start+head[0].length,quote='';
    // Quoted > or apparent closing tags in attributes are not delimiters.
    for(;end<text.length;end++){
      const c=text[end];
      if(quote){if(c===quote)quote='';}
      else if(c==='"'||c==="'")quote=c;
      else if(c==='>'||c==='<')break;
    }
    if(text[end]!=='>'){
      if(privateTag){ranges.push([depth?opened:head[1]?0:start,text.length]);depth=0;break;}
      cursor=Math.max(start+1,end);continue;
    }
    cursor=end+1;if(!privateTag)continue;
    if(head[1]){
      // A closing marker without its opener makes the preceding prefix private.
      if(!depth)ranges.push([0,cursor]);
      else if(--depth===0)ranges.push([opened,cursor]);
    }else if(/\/\s*>$/u.test(text.slice(start,cursor))){
      if(!depth)ranges.push([start,cursor]);
    }else{if(!depth)opened=start;depth++;}
  }
  if(depth)ranges.push([opened,text.length]);
  if(!ranges.length)return text;
  const merged=[];
  for(const range of ranges.sort((a,b)=>a[0]-b[0])){
    const last=merged.at(-1);
    if(last&&range[0]<=last[1])last[1]=Math.max(last[1],range[1]);else merged.push([...range]);
  }
  let result='',end=0;
  for(const [from,to]of merged){result+=text.slice(end,from)+'\n\uFFFC\n';end=to;}
  return result+text.slice(end);
}

// Read-time compatibility: an explicit top-level null still means unknown.
export function factValidity(record, field) {
  return Object.hasOwn(record, field) ? record[field] : record.temporal?.[field];
}

export function factInstanceKey(record) {
  const value = record?.item_id ?? record?.skill_id ?? record?.subkey ?? record?.instance_id ?? record?.instance;
  return value == null || value === '' ? '*' : String(value);
}

export function normalizeFactValidity(record) {
  const result = { ...record };
  for (const key of ['validFrom', 'validUntil']) {
    if (!Object.hasOwn(result, key) && result.temporal && Object.hasOwn(result.temporal, key)) result[key] = result.temporal[key];
  }
  return result;
}

export function hasQuotedEvidence(evidence, quote) {
  // Substrings in narrator prose are not direct speech. Do not change or
  // fabricate an original line just to satisfy the quotation field.
  const spans = String(evidence).match(/“[^”]{1,12000}”|「[^」]{1,12000}」|『[^』]{1,12000}』|"[^"]{1,12000}"/gu) ?? [];
  return spans.some(span => span.slice(1, -1).includes(quote));
}

export function hasSpeechEvidence(evidence,quote,speaker){
  evidence=narrativeEvidence(withoutPrivateSpeech(evidence));
  if(!String(evidence).includes(speaker)||!String(evidence).includes(quote))return false;
  // GAL pairs have an explicitly attributed Japanese line AND a Chinese
  // translation. Neither unrelated speakers nor narrator brackets qualify.
  const gal=/^\s*([^\r\n「〔【]{1,160}?)\s*(?:【[^】\r\n]*】\s*)?「[^」]{1,12000}」\s*〔([^〕]{1,12000})〕/gmu;
  const pairs=[...String(evidence).matchAll(gal)];
  if(pairs.some(m=>m[2].includes(quote)))return pairs.some(m=>m[1].trim()===speaker&&m[2].includes(quote));
  if(hasQuotedEvidence(evidence,quote))return true;
  // No narrator-substring promotion: unquoted dialogue must have an explicit
  // same-line speaker and speech marker. Newline continuations need quotes.
  const escaped=speaker.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const start=new RegExp(`^\\s*${escaped}(?:\\s*(?:对|向)[^：:\\n]{1,80})?\\s*(?:说(?:道)?|说道|回答|答道|问道|问|喊道|喊|回应)?\\s*[：:]\\s*(.+)$`,'u');
  return String(evidence).split(/\r?\n/).some(line=>{const m=start.exec(line);return m&&m[1]===quote;});
}

export function bindKnowledgeEvidence(record,evidence,{actorNames=[],narrativeText=null}={}){
  if(record.acquisitionEvidence===undefined)return record; // legacy records remain readable
  const quote=record.acquisitionEvidence?.quote,person=record.person??record.actorId??record.personId;
  const text=typeof narrativeText==='string'?narrativeText:narrativeEvidence(evidence);
  // Accept only explicitly declared, unambiguous aliases from this source.
  // No suffix guessing, pronoun resolution, or unverified dictionary aliases.
  const declarations=[...text.matchAll(/([\p{L}\p{N}·]{1,40})的(?:昵称|别名|别称|简称|小名)是[“「"]?([\p{L}\p{N}·]{1,20})[”」"]?(?=[，。；\s]|$)/gu)];
  const names=typeof person==='string'?[person,...actorNames,...declarations.filter(m=>m[1]===person&&!declarations.some(other=>other[2]===m[2]&&other[1]!==person)).map(m=>m[2])]:[];
  const valid=typeof quote==='string'&&quote.trim().length>=2&&quote.length<=4000&&text.includes(quote)&&names.some(name=>quote.includes(name));
  return {...record,acquisitionEvidence:valid?{quote}:null,
    knowledgeReview:valid?null:{status:'pending',reason:'acquisition_evidence_missing'}};
}

const generic = /^(知道|不知|知情|得知|已经|此前|之前|当时|位置|信息|事情|内容|消息|他们|她们|没有|不能|明确|现在|相关|带来|来了|带了)$/;
export function topicalTokens(text, names = []) {
  let body = String(text ?? '').toLocaleLowerCase();
  for (const name of [...names].filter(n => typeof n === 'string' && n).sort((a, b) => b.length - a.length)) body = body.split(name.toLocaleLowerCase()).join(' ');
  return [...new Set(tokenizeChinese(body).filter(t => t.length > 1 && !generic.test(t)))];
}

// Conservative isolation, not automatic reassignment: preserve the knowledge
// row, but don't distribute it through an unrelated event. A later disclosure
// can legitimately refer to an earlier event, so source overlap isn't required.
export function awarenessAssociationSupported(row, event) {
  if (!row.sourceRefs?.length || !event.sourceRefs?.length) return true; // insufficient evidence, keep legacy behavior
  if (row.sourceRefs.some(a => event.sourceRefs.some(b => a.sourceId === b.sourceId && a.fragmentId === b.fragmentId))) return true;
  const names = [...(event.participants ?? []), row.actorId, row.person,
    ...(event.entities ?? []).filter(e => e.kind === '人物').map(e => e.name)];
  const terms = topicalTokens(row.knowledge ?? row.fact ?? row.content, names);
  if (!terms.length) return true;
  const text = [event.title, event.description, event.action, event.object, event.recallSummary].filter(Boolean).join('\n').toLocaleLowerCase();
  return terms.some(t => text.includes(t));
}
