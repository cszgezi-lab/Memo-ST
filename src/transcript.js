import { narrativeReading, isNarrativeRegexConfig } from './narrative-reading.js';

export const DEFAULT_PARALLEL_MARKERS = 'parallel, parallel_line, *_parallel, *_parallel_line, 【平行线｜, 【平行线|';
export const SCENE_BRANCH = '\n\u2029\n';

const HUD_KEY = /^(?:hp|mp|sp|xp|exp|lv|level|time|location|status|stamina|mana|时间|地点|位置|体力|灵力|状态|等级|生命|境界)\s*[:：=]\s*\S/iu;

export function stripSceneHud(source) {
  let text = String(source ?? '')
    .replace(/<((?:[a-z0-9]+[_-])*(?:hud|status|director|recap|check|plan|note|report|mind|options|quest|tone|typesetting_spec|physiology|weather|battle_[a-z0-9_]+|rpg_[a-z0-9_]+|b\d+_hit))\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '\n')
    .replace(/<(?:[a-z0-9]+[_-])*(?:hud|status|director|recap|check|plan|note|report|mind|options|quest|tone|typesetting_spec|physiology|weather|battle_[a-z0-9_]+|rpg_[a-z0-9_]+|b\d+_hit)\b[^>]*>[\s\S]*$/iu, '')
    .replace(/<StatusPlaceHolderImpl\b[^>]*\/?>/giu, '\n');
  if (/<\/(?:[a-z0-9]+[_-])*(?:hud|status|director|recap|check|plan|note|report|mind|options|quest|tone|typesetting_spec|physiology|weather|battle_[a-z0-9_]+|rpg_[a-z0-9_]+|b\d+_hit)\s*>/i.test(text)) {
    text = text.replace(/^[\s\S]*?<\/(?:[a-z0-9]+[_-])*(?:hud|status|director|recap|check|plan|note|report|mind|options|quest|tone|typesetting_spec|physiology|weather|battle_[a-z0-9_]+|rpg_[a-z0-9_]+|b\d+_hit)\s*>/iu, '\n');
  }
  return text
    .split(/\r?\n/u).filter(line => {
      if (!/[|｜]/u.test(line) || /^\s*["'“「『〔]/u.test(line)) return true;
      const slots = line.split(/[|｜]/u).map(s => s.trim()).filter(Boolean);
      if (HUD_KEY.test(slots[0]) && slots.filter(s => HUD_KEY.test(s)).length >= 2) return false;
      return !(slots.length >= 8 && slots.filter(s => /^\d+\s*\/\s*\d+$/u.test(s)).length >= 2 &&
        slots.some(s => /^(?:S\d+N\d+|\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2})$/iu.test(s)));
    }).join('\n');
}

export function finalizedVisible(m) {
  return !!m && !m.is_system && !m.is_hidden && !m.hidden && m.role!=='system' &&
    !m.streaming && !m.isStreaming && !m.is_streaming && m.complete!==false && m.finalized!==false && m.isFinal!==false;
}

function branchRanges(text, markers) {
  const spec=String(markers?.parallelMarkers ?? (typeof markers==='string'?markers:DEFAULT_PARALLEL_MARKERS));
  if(!spec.trim())return [];
  const names=new Set(),suffixes=[],prefixes=['\u2029'];
  for(const token of spec.split(/[,，]/u).map(x=>x.trim()).filter(Boolean)){
    if(token.startsWith('*_'))suffixes.push(token.slice(1).toLowerCase());
    else if(!token.endsWith(':')&&/^[\p{L}_][\p{L}\d_.:-]*$/u.test(token))names.add(token.toLowerCase());
    else prefixes.push(token);
  }
  const ranges=[],stack=[];
  for(const m of text.matchAll(/<(\/?)([\p{L}_][\p{L}\d_.:-]*)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gu)){
    const name=m[2].toLowerCase();
    if(!names.has(name)&&!suffixes.some(s=>name.length>s.length&&name.endsWith(s)))continue;
    const end=m.index+m[0].length;
    if(m[1]){
      if(stack.at(-1)?.name!==name)continue;
      const open=stack.pop();
      if(!stack.length)ranges.push([open.start,end,open.body,m.index]);
    }else if(m[0].endsWith('/>')){
      if(!stack.length)ranges.push([m.index,end,end,end]);
    }else stack.push({name,start:m.index,body:end});
  }
  if(stack.length)ranges.push([stack[0].start,text.length,stack[0].body,text.length]);
  let start=0;
  for(let i=0;i<=ranges.length;i++){
    const end=ranges[i]?.[0]??text.length;
    let first=end;
    for(const prefix of prefixes){
      const pos=text.indexOf(prefix,start);
      if(pos!==-1&&pos<first)first=pos;
    }
    if(first<end){
      ranges.length=i;
      ranges.push([first,text.length,first,text.length]);
      break;
    }
    start=ranges[i]?.[1];
  }
  return ranges;
}

export function sceneBranches(value,markers) {
  const source=String(value??'');
  const ranges=branchRanges(source,markers);
  if(!ranges.length)return [source];
  if(source.includes(SCENE_BRANCH)){
    const [primary,...secondary]=source.split(SCENE_BRANCH);
    return [...sceneBranches(primary,markers),...secondary];
  }
  const parts=[],main=[];
  let cursor=0;
  for(const [start,end,lo,hi] of ranges){
    main.push(source.slice(cursor,start));
    parts.push(...source.slice(lo,hi).split('\u2029').filter(Boolean));
    cursor=end;
  }
  if(cursor<source.length)main.push(source.slice(cursor));
  return [main.join('\n'),...parts];
}

function subtract(spans,blocked){
  if(!blocked.length)return spans;
  blocked.sort((a,b)=>a[0]-b[0]);
  const kept=[];
  let i=0;
  for(const [lo,hi] of spans){
    let pos=lo;
    while(i<blocked.length&&blocked[i][1]<=pos)i++;
    for(let j=i;j<blocked.length&&blocked[j][0]<hi;j++){
      const [start,end]=blocked[j];
      if(pos<start)kept.push([pos,start]);
      pos=Math.max(pos,end);
      if(pos>=hi)break;
    }
    if(pos<hi)kept.push([pos,hi]);
  }
  return kept;
}

function storyRanges(text,settings,spans){
  const {autoStripRpgBlocks=true,stripBilingual=true}=settings;
  const extraExcludedTags=settings.extraExcludedTags??settings.excludedTags??[];
  const tags = String(extraExcludedTags).split(/[,，\s]+/u).filter(tag => /^[\p{L}_][\p{L}\d_:.~-]{0,63}$/u.test(tag));
  const privateTags = ['think','thinking','analysis','reasoning','thought'];
  const privateSuffix = autoStripRpgBlocks ? ['(?:[a-z0-9]+[_-])+think(?:ing)?'] : [];
  const meta = autoStripRpgBlocks ? ['UpdateVariable','JSONPatch','status_current_variable','status_bar','mainline_status','pending_threads','action_choices','options','ooc','hud','summary','StatusPlaceHolderImpl','(?:[a-z0-9]+[_-])+hud','(?:[a-z0-9]+[_-])+status','(?:[a-z0-9]+[_-])+director','(?:[a-z0-9]+[_-])+recap','(?:[a-z0-9]+[_-])+check','(?:[a-z0-9]+[_-])+plan','(?:[a-z0-9]+[_-])+note','(?:[a-z0-9]+[_-])+report','(?:[a-z0-9]+[_-])+mind','(?:[a-z0-9]+[_-])+options','(?:[a-z0-9]+[_-])+quest','(?:[a-z0-9]+[_-])+tone','(?:[a-z0-9]+[_-])+typesetting_spec','(?:[a-z0-9]+[_-])+physiology','(?:[a-z0-9]+[_-])+weather','(?:[a-z0-9]+[_-])+battle_[a-z0-9_]+','(?:[a-z0-9]+[_-])+rpg_[a-z0-9_]+','(?:[a-z0-9]+[_-])+b\\d+_hit'] : [];
  const names = [...privateTags, ...privateSuffix, ...meta, ...tags.map(tag => tag.replaceAll('.', '\\.'))].join('|');
  const marker = new RegExp('<(/?)(' + names + ')(?=[\\s/>])[^>]*>', 'giu');
  const blocked=[],stack=[];
  let start=0;
  for(const match of text.matchAll(marker)){
    const name=match[2].toLowerCase(),end=match.index+match[0].length;
    if(!match[1]){
      if(!stack.length)start=match.index;
      if(!match[0].endsWith('/>'))stack.push(name);
      else if(!stack.length)blocked.push([start,end]);
    }else if(stack.length){
      if(stack.at(-1)===name)stack.pop();
      if(!stack.length)blocked.push([start,end]);
    }else if(privateTags.includes(name)||/_think(?:ing)?$/i.test(name))blocked.push([0,end]);
  }
  if(stack.length)blocked.push([start,text.length]);
  if(autoStripRpgBlocks)for(const m of text.matchAll(/^[ \t]*\[Opt\d+\s*[:：][^\r\n]*/gimu))blocked.push([m.index,m.index+m[0].length]);
  spans=subtract(spans,blocked);
  if(autoStripRpgBlocks && stripBilingual && (joinSlices(text,spans).match(/\p{Script=Han}/gu)?.length??0)>=40){
    spans=subtract(spans,[...text.matchAll(/<(ja|en|jp|ko)\b[^>]*>[\s\S]*?<\/\1\s*>/giu)].map(m=>[m.index,m.index+m[0].length]));
  }
  return spans;
}

function joinSlices(text,spans,separator='\n'){
  return spans.map(([a,b])=>text.slice(a,b)).join(separator);
}

export function stripNonStoryRpgBlocks(value,settings={}){
  const text=String(value??'');
  return joinSlices(text,storyRanges(text,settings,[[0,text.length]])).trim();
}

function privateRanges(value){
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
      if(!depth)ranges.push([0,cursor]);
      else if(--depth===0)ranges.push([opened,cursor]);
    }else if(/\/\s*>$/u.test(text.slice(start,cursor))){
      if(!depth)ranges.push([start,cursor]);
    }else{if(!depth)opened=start;depth++;}
  }
  if(depth)ranges.push([opened,text.length]);
  return ranges;
}

export function withoutPrivateSpeech(value){
  const text=String(value??'');
  return joinSlices(text,subtract([[0,text.length]],privateRanges(text)),'\n\uFFFC\n');
}

function readingRanges(text,settings) {
  const config=settings.narrativeExtraction;
  if(config&&(isNarrativeRegexConfig(config)||(typeof config==='string'?config.trim().length>2:Object.keys(config).length))){
    try {
      const reading=narrativeReading({id:'story-clean',text},config,{sourceIds:false});
      const ranges=[];
      for(const {start,end} of [...reading.segments,...(reading.structuralContext??[])].sort((a,b)=>a.start-b.start)){
        const last=ranges.at(-1);
        if(last&&start<=last[1])last[1]=Math.max(last[1],end);
        else ranges.push([start,end]);
      }
      return ranges;
    } catch {}
  }
  return [[0,text.length]];
}

export function extractCleanNarrativeText(value,settings={}){
  const text=String(value?.text??value?.mes??value?.content??(typeof value==='string'?value:''));
  return joinSlices(text,storyRanges(text,settings,readingRanges(text,settings))).trim();
}

export function visibleTranscript(value,settings={},includeBranches=false){
  const raw=String(value?.mes??value?.text??value?.content??(typeof value==='string'?value:''));
  const blocked=privateRanges(raw);
  for(const m of raw.matchAll(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu))blocked.push([m.index,m.index+m[0].length]);
  const story=subtract(storyRanges(raw,settings,[[0,raw.length]]),blocked);
  const source=mask(raw,story);
  const branches=branchRanges(source,settings.parallelMarkers);
  const visible=settings.narrativeExtraction?subtract(readingRanges(raw,settings),subtract([[0,raw.length]],story)):story;
  const spans=subtract(visible,branches);
  const result={raw,spans,text:mask(raw,spans)};
  if(includeBranches){
    const selected=mask(raw,visible);
    result.branches=branches.map(([, ,lo,hi])=>selected.slice(lo,hi));
  }
  return result;
}

function mask(raw,spans){
  let text='',cursor=0;
  for(const [start,end] of spans){
    text+='\n'.repeat(start-cursor)+raw.slice(start,end);
    cursor=end;
  }
  return text+'\n'.repeat(raw.length-cursor);
}
