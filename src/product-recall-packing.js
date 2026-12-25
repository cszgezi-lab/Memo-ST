import { stableStringify, throwIfAborted, sha256 } from './utils.js';
import { tokenizeChinese } from './retrieval.js';
import { dictionaryQuery, isScenePerson, validTerm } from './product-dictionary.js';
import { foldName } from './persona-identity.js';
import { nameMentionAt } from './name-fold.js';
import { sceneClockFromMessages } from './temporal.js';
import { narrativeEvidence, withoutPrivateSpeech } from './memory-evidence.js';
import { narrativeReading, narrativeReadingText } from './narrative-reading.js';

// Wall time includes time in background or with the process suspended. It is
// not CPU time. Older logs without this probe cannot recover that distinction.
export function injectionTiming(document,now=Date.now){
  const start=now(),stages={};let markAt=start,last=start,hiddenMs=0,transitions=0,done=null;
  const visibility=()=>['visible','hidden'].includes(document?.visibilityState)?document.visibilityState:'unknown';
  const initial=visibility();let current=initial;
  const sample=()=>{const at=now();if(current==='hidden')hiddenMs+=Math.max(0,at-last);last=at;const next=visibility();if(next!==current)transitions++;current=next;};
  document?.addEventListener?.('visibilitychange',sample);
  return {mark(name){const at=now();stages[name]=Math.max(0,at-markAt);markAt=at;},finish(){
    if(done)return done;sample();document?.removeEventListener?.('visibilitychange',sample);
    done={...stages,totalMs:Math.max(0,last-start),hiddenMs,visibilityStart:initial,visibilityEnd:current,visibilityChanges:transitions};return done;
  }};
}

const normalized = value => String(value ?? '').toLocaleLowerCase().replace(/\s+/gu, '').replace(/[。！？]+$/u,'');
const refs = record => [...new Set([record.eventRef, record.eventId, ...(record.eventRefs ?? []), ...(record.relatedEvents ?? []).map(e => e.id)].filter(Boolean))];
const sentences = value => String(value ?? '').match(/[^。！？\n]+[。！？]?/g) ?? [];

// TT can label its own variable-only prefill as quiet, omit the type, or expose
// an ordinary generation type. Match only the anchored control signature; do
// not guess from MVU mentions or skip unrelated quiet/ordinary story requests.
export function auxiliaryInjectionReason(payload){
  const latest=(Array.isArray(payload?.messages)?payload.messages:[]).filter(m=>m?.role==='user').at(-1);
  const text=typeof latest?.content==='string'?latest.content:Array.isArray(latest?.content)?latest.content.filter(p=>p?.type==='text').map(p=>p.text??'').join('\n'):'';
  return /^\s*---\s+NoThinking refers to a method that bypasses the explicit reasoning process\b/i.test(text)
    && /<think>\s*- According to the user's input, I'm only responsible for updating variables\./i.test(text)
    ?'variable_update':null;
}

const HUD_KEY = /^(?:hp|mp|sp|xp|exp|lv|level|time|location|status|stamina|mana|时间|地点|位置|体力|灵力|状态|等级|生命|境界)\s*[:：=]\s*\S/iu;

export function stripSceneHud(source) {
  return String(source ?? '')
    .replace(/<((?:[a-z0-9]+_)*hud)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '\n')
    .replace(/<(?:[a-z0-9]+_)*hud\b[^>]*>[\s\S]*$/iu, '')
    .split(/\r?\n/u).filter(line => {
      if (!/[|｜]/u.test(line) || /^\s*["'“「『〔]/u.test(line)) return true;
      const slots = line.split(/[|｜]/u).map(s => s.trim()).filter(Boolean);
      if (HUD_KEY.test(slots[0]) && slots.filter(s => HUD_KEY.test(s)).length >= 2) return false;
      return !(slots.length >= 8 && slots.filter(s => /^\d+\s*\/\s*\d+$/u.test(s)).length >= 2 &&
        slots.some(s => /^(?:S\d+N\d+|\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2})$/iu.test(s)));
    }).join('\n');
}

export const SCENE_BRANCH = '\n\u2029\n';

const recallOpenings=new WeakMap();

export function beginRecallOpen(state) {
  const finish=()=>{
    if (recallOpenings.get(state)===finish) recallOpenings.delete(state);
  };
  recallOpenings.set(state,finish);
  return finish;
}

export async function awaitRecallReady(app,pending=()=>false,limit=1500) {
  const busy=()=>recallOpenings.has(app.state) || app.state.stale || pending() || app.state.status==='loading' || !app.workspace?.isCurrent();
  if (app.disposed || !busy()) return !app.disposed;
  const current=()=>{
    const ctx=app.host?.SillyTavern?.getContext?.()??app.host?.getContext?.();
    return ctx?.getCurrentChatId?.()??ctx?.chatId;
  };
  const effectiveLimit = (recallOpenings.has(app.state) || app.opening) ? Math.max(limit, 8000) : limit;
  const id=current(),scope=app.boundScope,epoch=app.epoch,until=Date.now()+effectiveLimit;
  while (busy()) {
    const ms=until-Date.now();
    if (app.disposed || ms<=0 || app.state.status==='unavailable' && !recallOpenings.has(app.state)) return false;
    await new Promise(resolve=>setTimeout(resolve,Math.min(20,ms)));
  }
  return !app.disposed && (id ? current()===id : app.epoch===epoch) && (!scope || stableStringify(scope)===stableStringify(app.boundScope??null));
}

export function sceneRecallQuery(messages=[],sceneMessages=[],{narrativeExtraction='',rewriting=false,rewriteDraftAt=null}={}) {
  if (rewriting) {
    if (Number.isInteger(rewriteDraftAt) && rewriteDraftAt >= 0 && rewriteDraftAt < messages.length) {
      messages = messages.slice(0, rewriteDraftAt);
    } else {
      const feedback=messages.findLastIndex(m=>m?.role==='user');
      const draft=messages.slice(0,feedback).findLastIndex(m=>m?.role==='assistant');
      if (draft>=0 && feedback>draft) messages=messages.slice(0,draft);
    }
  }
  const text=m=>typeof m?.content==='string'?m.content:Array.isArray(m?.content)?m.content.filter(p=>p?.type==='text').map(p=>p.text??'').join('\n'):'';
  // The host already sends previous assistant turns to the model. Reusing that
  // prose as a retrieval query expands old scene terms and every named person's
  // standing fields, even when the current turn asks for something else.
  if (messages.some(isInjectedBlock)) messages=messages.map(m=>isInjectedBlock(m)?{...m,role:'system'}:m);
  const users=messages.filter(m=>m?.role==='user').map(text),fallback=users.at(-1)??'';
  // A host can append a long user-role instruction block after the actual
  // turn. Detect that message structurally: adjacent user roles, a much
  // longer trailing block, and multiple list rules. No preset wording or
  // story vocabulary is assumed.
  const last=messages.at(-1),previous=messages.at(-2),priorText=text(previous);
  const ruleLines=String(fallback).split(/\r?\n/u).filter(line=>/^\s*(?:[-*•]|\d+[.)、])\s*\S/u.test(line)).length;
  const supplemental=last?.role==='user'&&previous?.role==='user'&&priorText.trim()&&fallback.length>=800&&fallback.length>=priorText.length*2&&ruleLines>=4;
  const requestTurn=supplemental?priorText:'';
  const latest=sceneMessages.at(-1);
  const sourceUser=sceneMessages.filter(m=>m?.role==='user'&&typeof m.text==='string'&&m.text.trim()).at(-1);
  const raw=sourceUser?.text.trim()??'';
  // Only trust the chat source when that exact turn is also present in the
  // assembled request. It may have been wrapped in a long user-side preset.
  // Presets may add several user messages plus an assistant prefill. During
  // regeneration the source still contains the reply being replaced, while
  // the assembled request ends at the retained player turn. Look across the
  // request, and reject an old anchor if its following real reply is included.
  const rawAt=raw?messages.findLastIndex(m=>m?.role==='user'&&text(m).includes(raw)):-1;
  const followingReply=latest?.role==='assistant'&&typeof latest.text==='string'?latest.text.trim():'';
  const staleAnchor=!rewriting&&rawAt>=0&&followingReply&&messages.slice(rawAt+1).some((m,i,tail)=>m?.role==='assistant'&&
    (text(m).includes(followingReply)||tail.slice(i+1).some(next=>next?.role==='user')));
  const trusted=rewriting&&!!raw||rawAt>=0&&!staleAnchor&&!(followingReply&&requestTurn&&!requestTurn.includes(raw));
  const intent=trusted?raw:rewriting?'':requestTurn||fallback;
  const source=trusted?'chat_source':requestTurn?'request_before_rules':'request_user';
  const rawSpeaker=String(sourceUser?.speaker??sourceUser?.name??'').trim();
  const playerSpeaker=rawSpeaker&&rawSpeaker.length<=48&&!/^(?:user|assistant|system|玩家|用户|我|主角|narrator|旁白)$/iu.test(rawSpeaker)?rawSpeaker:'';
  const stripSceneMetaBlocks=input=>{
    let s=narrativeEvidence(withoutPrivateSpeech(stripSceneHud(input)))
      .replace(/<(wave_plan|qj_think|kyoko_note|kyoko1_note|kyoko_director|check_report|combat_options|scene_lookahead|original_node_synopsis|wave_weather|dice_system|system_dice_pool|cultivation_forecast|breakthrough_check|dw_battle_summary|dw_battle_actor|dw_battle_actor_unknown|dw_rpg_recap|ooc|options|summary|status_bar|action_choices|pending_threads|mainline_status|UpdateVariable|JSONPatch|status_current_variable)\b[^>]*>[\s\S]*?<\/\1\s*>/giu,'')
      .replace(/<(?:wave_plan|qj_think|kyoko_note|kyoko1_note|kyoko_director|check_report|combat_options|scene_lookahead|original_node_synopsis|wave_weather|dice_system|system_dice_pool|cultivation_forecast|breakthrough_check|dw_battle_summary|dw_battle_actor|dw_battle_actor_unknown|dw_rpg_recap|ooc|options|summary|status_bar|action_choices|pending_threads|mainline_status|UpdateVariable|JSONPatch|status_current_variable)\b[^>]*>[\s\S]*$/giu,'')
      .replace(/^[ \t]*\[Opt\d+:[^\]\r\n]*\][^\r\n]*/gmu,'');
    if((s.match(/[一-鿿]/gu)??[]).length>=40){
      s=s.replace(/<(ja|en|jp|ko|wave_original)\b[^>]*>[\s\S]*?<\/\1\s*>/giu,'');
    }
    return s.replace(/<[^>]+>/gu,' ').replace(/\s+/gu,' ').trim();
  };
  const extractPriorScene=prior=>{
    const rawPrior=String(prior?.text??'');
    if(!rawPrior.trim())return {summaryText:'',sceneContext:''};
    const summaries=[...rawPrior.matchAll(/<summary>([\s\S]*?)<\/summary>/giu)];
    const summaryText=stripSceneHud(summaries.at(-1)?.[1]).replace(/<[^>]*>/gu,'').trim().slice(0,500);
    let filteredPrior=rawPrior;
    if(narrativeExtraction){
      try{
        const reading=narrativeReading({id:prior?.id??'scene-prior',text:rawPrior},narrativeExtraction);
        const projected=narrativeReadingText(reading);
        if(projected&&projected.trim())filteredPrior=projected;
      }catch{/* Invalid extraction config must never block recall scene detection. */}
    }
    // Separate <parallel_line> / trailing 【平行线｜...】 subplots BEFORE tail slicing
    // so off-site parallel scenes cannot crowd out main-scene on-stage characters!
    const parallelParts=[];
    let mainRaw=filteredPrior.replace(/<parallel_line\b[^>]*>([\s\S]*?)<\/parallel_line\s*>/giu,(_,inner)=>{
      parallelParts.push(inner);
      return ' ';
    });
    if(!parallelParts.length){
      mainRaw=mainRaw.replace(/(?:^|\n)\s*【平行线[｜|][\s\S]*$/u,m=>{
        parallelParts.push(m);
        return ' ';
      });
    }
    const cleanedMain=stripSceneMetaBlocks(mainRaw);
    const branches=parallelParts.map(stripSceneMetaBlocks).filter(Boolean);
    const tailLimit=summaryText?Math.max(0,1400-summaryText.length-1):1400;
    const mainTail=tailLimit ? cleanedMain.slice(-tailLimit) : '';
    const sceneContext=branches.length
      ? [cleanedMain,...branches].join(SCENE_BRANCH)
      : [summaryText,mainTail].filter(Boolean).join('\n');
    const mainSceneProse=cleanedMain.slice(-1200);
    return {summaryText,sceneContext,mainSceneProse};
  };
  if(!trusted&&!requestTurn){
    // Even when a preset wraps the user turn, recover sceneContext from the
    // latest assistant reply proven present in the live assembled prompt
    // (checking both raw and thinking-stripped heads so host think-stripping
    // and regeneration stay safe while withdrawn/other-chat replies never leak).
    const matchesLiveAssistant=m=>{
      const rawHead=m.text.trim().slice(0,80);
      const cleanHead=narrativeEvidence(m.text).trim().slice(0,80);
      const storyHead=stripSceneMetaBlocks(m.text).slice(0,80);
      return messages.some(msg=>{
        if(msg?.role!=='assistant')return false;
        const body=text(msg);
        if(rawHead.length>=12&&body.includes(rawHead))return true;
        if(cleanHead.length>=12&&body.includes(cleanHead))return true;
        if(storyHead.length>=12&&body.replace(/<[^>]+>/gu,' ').replace(/\s+/gu,' ').includes(storyHead))return true;
        return rawHead.length>0&&rawHead.length<12&&body.trim()===rawHead;
      });
    };
    const livePrior=!staleAnchor?sceneMessages.filter(m=>m?.role==='assistant'&&typeof m.text==='string'&&m.text.trim()).findLast(matchesLiveAssistant):null;
    const priorInfo=livePrior?extractPriorScene(livePrior):{sceneContext:'',mainSceneProse:''};
    return {intent,context:'',characterContext:'',sceneContext:priorInfo.sceneContext,mainSceneProse:priorInfo.mainSceneProse,playerSpeaker,source,realUserIndex:-1};
  }
  const prior=(latest?.role==='assistant'&&!trusted?sceneMessages:sceneMessages.slice(0,-1)).filter(m=>m?.role==='assistant').at(-1);
  const continuation=/昨天|前天|上次|刚才|之前|那(?:个|些|两)|这(?:个|些)|继续|接着|帮忙|委托|答应|约定/u.test(intent);
  const {summaryText,sceneContext,mainSceneProse}=extractPriorScene(prior);
  const context=continuation?summaryText:'';
  return {intent,context,characterContext:'',sceneContext,mainSceneProse,playerSpeaker,source,realUserIndex:trusted?rawAt:(requestTurn?messages.length-2:-1)};
}

const CONTRACT_RULE_RE=/<(?:output_contract|native_thinking_guidance|post_history_instructions|writing_style_contract|system_instructions|jailbreak)\b|【输出协议】|输出协议\s*[:：]/i;
const MEMO_OWN_BLOCK_RE=/【在场(?:角色(?:动态 YAML 档案|互动表现与分寸)|人物(?:近况参考|相处近况))】|(?:^|\n)(?:记忆说明|近期事件|阶段脉络|远期速查|早先事件简目|未了事项|在场人物未知事项|重点精记|重点事件|关系演变)\s*:/u;

const MAX_PROMPT_ACTORS = 4;
const MAX_PROMPT_TOPICS = 6;
const BOOK_TITLE_RE = /《([^《》\r\n]{2,32})》/gu;
const fieldLine = /^\s*(?:[-*]\s*)?(?:"[^"]+"|'[^']+'|[\p{L}\p{N}_. /-]+)\s*[:=]/u;
const promptHash = value => sha256(value).slice(0,24);

function isInjectedBlock(m) {
  return m && (m.is_system || m.injected===true || m.isInjected===true || m.is_injected===true ||
    m.metadata?.injected===true || m.isChat===false);
}

export function externalPromptBlocks(messages) {
  const blocks = [];
  for (const m of messages) {
    if (!m || m.hidden || m.is_hidden || m.role==='tool') continue;
    if (!['system','developer','injection'].includes(m.role) && !isInjectedBlock(m)) continue;
    const text = typeof m.content==='string' ? m.content : Array.isArray(m.content)
      ? m.content.filter(p=>p?.type==='text' && typeof p.text==='string').map(p=>p.text).join('\n') : '';
    if (text.trim() && !MEMO_OWN_BLOCK_RE.test(text)) blocks.push(text);
  }
  return blocks;
}

function narrativeChunks(blocks) {
  const chunks=new Map();
  const bullet=/^\s*(?:[-*+\u2022]|\(?\d+[.)\u3001]|\[\d+\])\s+/u;
  const heading=/^\s*#{1,6}\s+/u;
  const directive=/^(?:(?:you|the model)\s+)?(?:must|shall|should|always|never|do not|don't|ensure|avoid|write|include|exclude|describe|output|respond|ignore|follow|format|use|keep|mention)\b|^(?:\u5fc5\u987b|\u52a1\u5fc5|\u7981\u6b62|\u4e0d\u5f97|\u4e25\u7981|\u8bf7\u52ff|\u5e94\u5f53|\u59cb\u7ec8|\u4e0d\u8981|\u907f\u514d|\u53ea\u80fd)/iu;
  const label=/^(?:\*{1,2})?[\p{L}\p{N}_. /-]+(?:\*{1,2})?\s*:\s*(?:\*{1,2})?\s*/u;
  for(const raw of blocks){
    let fence='';
    const sections=[[]];
    const normalized=raw.normalize('NFKC').replace(/\r\n?/g,'\n');
    const split=CONTRACT_RULE_RE.test(normalized) ? normalized :
      normalized.replace(/(<\/[a-z][\w.:-]*\s*>)[ \t]*(?=\n+\s*<[a-z][\w.:-]*(?:\s|>))/giu,'$1\n---');
    for(const line of split.split('\n')){
      if(fence){
        if(line.trim().startsWith(fence))fence='';
        continue;
      }
      const marker=line.match(/^\s*(\x60{3,}|~{3,})/u);
      if(marker){fence=marker[1];sections.at(-1).push('');continue;}
      if(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(line)){sections.push([]);continue;}
      sections.at(-1).push(line);
    }
    for(const section of sections){
      const content=section.join('\n');
      if(CONTRACT_RULE_RE.test(content)||/(?:^|\n)\s*(?:<|["']?)deliveredState(?:["']?\s*[:=]|[\s>])/iu.test(content))continue;
      const body=content.replace(/<[^<>\n]+>/gu,' ').replace(/[\u200b-\u200d\ufeff]/gu,'');
      const lines=body.split('\n');
      const titleLine=l=>/^[^:=\n{}[\]|]+:\s*$/u.test(l.trim());
      const proseLines=[];
      let rules=0,proseCount=0,structured=false;
      for (const [index,l] of lines.entries()) {
        const line=l.replace(bullet,'').replace(heading,'').replace(/[*_]/gu,'').trim();
        if (directive.test(line)||directive.test(line.replace(label,''))) { rules++; continue; }
        if (fieldLine.test(l)) {
          if (/:\s*[>|][-+0-9]*\s*$/u.test(l)) structured=true;
          if (titleLine(l)) {
            const next=lines.slice(index+1).find(v=>v.trim());
            if (next && (/^\s/u.test(next) && (fieldLine.test(next)||bullet.test(next)) ||
                fieldLine.test(next) && !titleLine(next) && !/[.!?\u3002]/u.test(next))) structured=true;
          }
        }
        if (line && !heading.test(l) && !titleLine(l)) proseCount++;
        proseLines.push(l);
      }
      if (structured || rules>proseCount) continue;
      for(const para of proseLines.join('\n').split(/\n\s*\n/u)){
        const rows=para.split('\n').filter(l=>l.trim());
        if(/[{}]|\[[\s\n]*["{]|&(?:quot|#34);|["']\s*:/iu.test(para))continue;
        const fields=rows.filter(l=>fieldLine.test(l)&&!titleLine(l)&&!bullet.test(l));
        if(fields.some(l=>/=/.test(l)||/^\s+/u.test(l)))continue;
        if(fields.length>1 && !(rows.some(l=>heading.test(l)) && fields.every(l=>/[.!?\u3002]/u.test(l))))continue;
        const hasProse=rows.some(l=>!titleLine(l)&&!heading.test(l)&&!fieldLine.test(l)&&/\p{L}/u.test(l));
        for(const rawLine of rows){
          const line=rawLine.trim();
          if(/^[|>]/u.test(line)||/(?:\||\t|[:=].*[:=])/u.test(line))continue;
          if (titleLine(line)) {
            const title=line.slice(0,-1).replace(heading,'').replace(/[*_]/gu,'').trim().toLowerCase();
            if (hasProse && title) chunks.set(promptHash(title),{chunk:title,marked:true});
            continue;
          }
          const bare=line.replace(bullet,'').replace(/[*_]/gu,'');
          const marked=heading.test(line)||!fieldLine.test(bare)&&(bullet.test(line)||/^\*{1,2}/u.test(line));
          let prose=line.replace(bullet,'').replace(heading,'').replace(/^\[[^\]]*\]\s*/u,'').replace(/\s+/gu,' ').trim();
          if(!heading.test(line))prose=prose.replace(label,'');
          if(directive.test(prose)||!marked&&fieldLine.test(bare)&&!/[.!?\u3002]|\p{L}\s+\p{L}|\p{Script=Han}{4}/u.test(prose))continue;
          const letters=prose.match(/\p{L}/gu)?.length??0;
          if(!letters || (prose.match(/[\p{P}\p{S}]/gu)?.length??0)>=letters)continue;
          for(const part of prose.split(/(?<=[.!?\u3002\uff01\uff1f])\s+|(?<=\u3002)/u)){
            const chunk=part.trim().toLowerCase();
            if(chunk)chunks.set(promptHash(chunk),{chunk,marked});
          }
        }
      }
    }
  }
  return chunks;
}

function promptActors(chunks,lexicon,present=[]) {
  const owners = new Map();
  for (const entry of lexicon?.entries ?? []) {
    if (!isScenePerson(entry)) continue;
    const ambiguous = new Set((entry.ambiguous ?? []).map(foldName));
    for (const name of [entry.name,...(entry.aliases ?? [])]) {
      const term = String(name).normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ');
      if (term.length<2) continue;
      const collision = ambiguous.has(foldName(term)) || (owners.has(term) && owners.get(term)!==entry.name);
      owners.set(term,collision ? null : entry.name);
    }
  }
  const scores = new Map(), groups = [];
  for (const part of chunks) {
    const chunk=part.chunk??part;
    const hits = [];
    for (const [term,actor] of owners) {
      for (let i=chunk.indexOf(term);i>=0;i=chunk.indexOf(term,i+term.length)) {
        if (nameMentionAt(chunk,term,i)) hits.push({actor,i,end:i+term.length});
      }
    }
    if (!hits.length) continue;
    hits.sort((a,b)=>a.i-b.i || b.end-a.end);
    const names = [];
    let cursor=0, rest='';
    for (const h of hits) {
      if (h.i<cursor) continue;
      rest+=chunk.slice(cursor,h.i);
      cursor=h.end;
      if (h.actor) names.push(h.actor);
    }
    if (!part.marked && !/\p{L}/u.test(rest+chunk.slice(cursor))) continue;
    groups.push(new Set(names));
    for (const actor of names) scores.set(actor,(scores.get(actor)??0)+1/Math.sqrt(chunk.length));
  }
  const excluded=new Set([...present].filter(Boolean).map(n=>foldName(owners.get(foldName(n))??n)));
  const triggeredCast=[...scores].filter(([name])=>!excluded.has(foldName(name))).sort((a,b)=>b[1]-a[1]).slice(0,MAX_PROMPT_ACTORS).map(([name])=>name);
  const triggeredPairs=triggeredCast.flatMap((a,i)=>triggeredCast.slice(i+1)
    .filter(b=>groups.some(g=>g.has(a)&&g.has(b))).map(b=>[a,b]));
  return {triggeredCast,triggeredPairs};
}

function promptTopics(chunks,lexicon) {
  const topicOwners = new Map();
  for (const entry of lexicon?.entries ?? []) {
    if (!entry || entry.disabled || entry.kind === '人物' || !entry.name || !validTerm(entry.name)) continue;
    const ambiguous = new Set((entry.ambiguous ?? []).map(foldName));
    for (const name of [entry.name, ...(entry.aliases ?? [])]) {
      const term = String(name).normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
      if ([...term].length < 2) continue;
      const collision = ambiguous.has(foldName(term)) || (topicOwners.has(term) && topicOwners.get(term) !== entry.name);
      topicOwners.set(term, collision ? null : entry.name);
    }
  }
  const scores = new Map();
  for (const part of chunks) {
    const chunk = String(part.chunk ?? part);
    if (!chunk) continue;
    const weight = 1 / Math.sqrt(Math.max(16, chunk.length));
    for (const m of chunk.matchAll(BOOK_TITLE_RE)) {
      const title = String(m[1] ?? '').trim();
      if ([...title].length >= 2 && [...title].length <= 32) {
        scores.set(title, (scores.get(title) ?? 0) + weight * 1.25);
      }
    }
    if (!topicOwners.size) continue;
    const hits = [];
    for (const [term, canonicalName] of topicOwners) {
      if (!canonicalName) continue;
      for (let i = chunk.indexOf(term); i >= 0; i = chunk.indexOf(term, i + term.length)) {
        if ([...term].length >= 3 || nameMentionAt(chunk, term, i)) {
          hits.push({ name: canonicalName, i, end: i + term.length });
        }
      }
    }
    if (!hits.length) continue;
    hits.sort((a, b) => a.i - b.i || b.end - a.end);
    let cursor = 0;
    for (const h of hits) {
      if (h.i < cursor) continue;
      cursor = h.end;
      scores.set(h.name, (scores.get(h.name) ?? 0) + weight);
    }
  }
  return [...scores].sort((a, b) => b[1] - a[1]).slice(0, MAX_PROMPT_TOPICS).map(([name]) => name);
}

const PROMPT_TTL = 4;

export function turnPromptDelta(blocks,prior,lexicon,turn,root=promptHash(blocks),present=[]) {
  const empty={triggeredCast:[],triggeredPairs:[],triggeredTopics:[],deltaCount:0,scanned:0};
  const isSet=a=>Array.isArray(a) && a.every(v=>typeof v==='string' && /^[a-f0-9]{24}$/.test(v));
  const valid=isSet(prior?.hashes);
  const repeat=!!(valid && turn && prior.turn===turn);
  const last=valid && Number.isSafeInteger(prior.step) && prior.step>=0 ? prior.step : 0;
  const step=last+Number(valid&&!repeat);
  const active=prior?.activeChunks??{};
  if (valid && prior.root===root && !Object.keys(active).length) return {...empty,step};
  const chunks=narrativeChunks(blocks);
  const hashes=[...chunks.keys()].sort();
  const previous=repeat && isSet(prior.previous) ? prior.previous : valid ? prior.hashes : null;
  const baseline=new Set(previous);
  const ages=repeat && prior.previous ? prior.beforeActive??{} : active;
  const activeChunks={},live=[];
  let deltaCount=0;
  if (previous && step>0) for (const [key,chunk] of chunks) {
    const added=!baseline.has(key);
    const end=added ? step+PROMPT_TTL : ages[key];
    if (!Number.isSafeInteger(end) || end<=step || end>step+PROMPT_TTL) continue;
    if (added) deltaCount++;
    activeChunks[key]=end;
    live.push(chunk);
  }
  const next={root,hashes,step,activeChunks};
  if (turn) {
    next.turn=turn;
    if (previous && (deltaCount || hashes.length!==previous.length)) {
      next.previous=previous;
      next.beforeActive=Object.fromEntries(previous.filter(k=>Number.isSafeInteger(ages[k])&&ages[k]>step&&ages[k]<=step+PROMPT_TTL).map(k=>[k,ages[k]]));
    }
  }
  if (!live.length) return {...empty,next,step};
  const actors=promptActors(live,lexicon,typeof present==='function'?present():present);
  const triggeredTopics=promptTopics(live,lexicon);
  return {...actors,triggeredTopics,next,step,deltaCount,scanned:live.length};
}

/**
 * Find the universal near-end insertion index right BEFORE the final real user turn
 * (and strictly ABOVE any Depth-0 or Depth-1 post-history rules such as `<output_contract>`,
 * `<native_thinking_guidance>`, `<post_history_instructions>`, trailing user-role
 * continuation/jailbreak wrappers, or assistant prefills).
 * Preserves 100% Prefix KV-Cache for all preceding chat history.
 */
export function nearEndInsertIndex(messages=[],{anchorIndex=-1}={}){
  if(!Array.isArray(messages)||!messages.length)return 0;
  const textOf=m=>typeof m?.content==='string'?m.content:Array.isArray(m?.content)?m.content.filter(p=>p?.type==='text').map(p=>p.text??'').join('\n'):'';
  let idx=-1;
  if(Number.isInteger(anchorIndex)&&anchorIndex>=0&&anchorIndex<messages.length){
    if(messages[anchorIndex]?.role==='user'&&!CONTRACT_RULE_RE.test(textOf(messages[anchorIndex])))idx=anchorIndex;
    else if(anchorIndex+1<messages.length&&messages[anchorIndex+1]?.role==='user'&&!CONTRACT_RULE_RE.test(textOf(messages[anchorIndex+1])))idx=anchorIndex+1;
  }
  if(idx<0){
    const hasPriorRealUser=beforeIdx=>{
      for(let j=beforeIdx-1;j>=0;j--){
        if(messages[j]?.role==='user'&&!CONTRACT_RULE_RE.test(textOf(messages[j])))return true;
      }
      return false;
    };
    const isTrailingRuleMessage=(m,i)=>{
      if(m?.role!=='user')return true;
      const body=textOf(m);
      if(CONTRACT_RULE_RE.test(body))return true;
      const prev=i>0?messages[i-1]:null;
      // Short user-role continuation/jailbreak sitting AFTER a system output_contract block
      if(prev?.role==='system'&&CONTRACT_RULE_RE.test(textOf(prev))&&hasPriorRealUser(i))return true;
      if(prev?.role==='user'){
        const prevBody=textOf(prev).trim();
        const ruleLines=body.split(/\r?\n/u).filter(line=>/^\s*(?:[-*•]|\d+[.)、])\s*\S/u.test(line)).length;
        if(prevBody&&body.length>=800&&body.length>=prevBody.length*2&&ruleLines>=4)return true;
      }
      return false;
    };
    for(let i=messages.length-1;i>=0;i--){
      if(!isTrailingRuleMessage(messages[i],i)){idx=i;break;}
    }
    if(idx<0)idx=Math.max(0,messages.length-1);
  }
  // If a Depth-1 post-history contract sits directly ABOVE the final user turn, step above it too.
  while(idx>0){
    const prev=messages[idx-1];
    if(prev?.role!=='system')break;
    const prevText=textOf(prev);
    if(MEMO_OWN_BLOCK_RE.test(prevText)||!CONTRACT_RULE_RE.test(prevText))break;
    idx--;
  }
  return idx;
}

/**
 * Resolve Memo memory injection index for user-configured position:
 * - 'start': top of prompt (index 0, system reference zone)
 * - 'depth_4': 4 dialogue messages before the current user turn (worldbook @D4 zone)
 * - 'before_last' (default): right before the current real user turn, strictly above `<output_contract>`
 */
export function resolveInjectionIndex(messages=[],position='before_last',{anchorIndex=-1}={}){
  if(!Array.isArray(messages)||!messages.length)return 0;
  if(position==='start')return 0;
  const nearEnd=nearEndInsertIndex(messages,{anchorIndex});
  if(position==='depth_4'){
    let turns=0;
    let cursor=nearEnd;
    for(let i=nearEnd-1;i>=0;i--){
      const role=messages[i]?.role;
      if(role==='user'||role==='assistant'){
        turns++;
        cursor=i;
        if(turns>=4)break;
      }
    }
    return cursor;
  }
  return nearEnd;
}

const QUOTED_SPEECH_RE=/\u201c[^\u201d]*\u201d|\u300c[^\u300d]*\u300d|\u300e[^\u300f]*\u300f|"[^"]*"|\u2018[^\u2019]*\u2019|(?<!\p{L})'[^'\n]+'(?!\p{L})/gu;

export function extractSceneSignals(sceneContext='',dictionary={},dossierPeople=[],focusQuery=''){
  const [primary,...secondary]=String(sceneContext??'').split(SCENE_BRANCH).map(s=>stripSceneHud(s).trim());
  const text=[primary,...secondary].join('\n').trim();
  const entries=(dictionary.entries??[]).filter(e=>!e.disabled);
  const people=entries.filter(isScenePerson);
  const owners=new Map();
  for(const p of people)for(const n of [p.name,...(p.aliases??[])]){
    const k=foldName(n);if((p.ambiguous??[]).some(a=>foldName(a)===k))continue;
    const set=owners.get(k)??new Set();set.add(p.name);owners.set(k,set);
  }
  const canonical=n=>{
    const k=foldName(n),set=owners.get(k);
    if(set?.size===1)return [...set][0];
    if(set||entries.some(e=>[e.name,...(e.aliases??[])].some(a=>foldName(a)===k)))return '';
    return isScenePerson({name:n,kind:'人物'})?String(n).trim():'';
  };
  const presentSet=new Map();
  for(const name of dossierPeople??[]){const c=canonical(name);if(c)presentSet.set(foldName(c),c);}
  const discussedSet=new Map();
  const topicSet=new Map();
  const pendingSet=new Map(),secondarySet=new Map();
  if(text){
    const nonPeople=entries.filter(e=>e.kind!=='人物');
    // Detect on-stage actors strictly outside quoted speech so "角色甲说：'别提角色乙'"
    // identifies 角色甲 as present and keeps 角色乙 out of presentPeople.
    // Exclude reporting/memory/past/absent/distant narrative contexts ("想起当年角色丙",
    // "想到远在西京的角色乙以及失散的角色丁") while accepting any live action/dialogue subject.
    const offstageContext=/\b(?:heard(?: about)?|rumou?rs? (?:of|about)|unlike|remembered|recalled|thought (?:of|about)|talked about|mentioned|similar to|not like|compared (?:with|to)|don't be like|reminded .+ of|asked about)\s*$/iu;
    const branches=[];
    const offstageBefore=/(?:提起|提到|想起|想到|想着|回忆|说起|谈及|提及|谈起|谈到|聊起|聊到|问起|打听|担心|担忧|惦记|牵挂|想念|挂念|听闻|听说|别提|别像|别学|不像|比不上|比起|不如|关于|当年|昔日|从前|记得|托人|派人|传信给|留给|寄给|模仿|如同|宛如|堪比|正如)$/u;
    const offstageAfter=/^(?:(?:当年|昔日|从前|曾经|曾|已故|不在|没来|还没来|还未到|尚未归来|去了|前往|住在|远在|身在|失散|留下的)|的(?:信|书|遗物|旧事|传闻|消息|下落|去向|名字|名号))/u;
    const clauseOffstageRe=/(?:想起|想到|想着|思及|思念|想念|惦记|牵挂|担忧|担心|挂念|回忆|忆起|提到|提起|谈及|提及|说起|问起|打听|听说|听闻|远在|身在|留在|滞留|失散|分别|分开后|告别后|不知去向|不知下落|未归|尚未归来|还未到|还没来|不在场|已离开|已离去|已经离开|隔着|千里之外|另一边|彼端|传信给|寄给|留给|托人)/u;
    const clauseArrivalRe=/(?:突然出现|推门|走了进来|走进|走到|走来|来到|赶到|现身|站在|坐在|就在眼前|迎面|开口|说道|笑道|问道|望向|看向)/u;
    for(const branch of [primary,...secondary]){
      const outsideQuotes=branch.replace(QUOTED_SPEECH_RE,' ').replace(/\u3014[^\u3015]*\u3015/gu,' ');
      const cast=[];
      for(const p of people){
        const spellings=[...new Set([p.name,...(p.aliases??[])].filter(n=>n&&owners.get(foldName(n))?.size===1&&!(p.ambiguous??[]).includes(n)))].sort((a,b)=>b.length-a.length);
        let active=false;
        const coveredSpans=[];
        for(const spelling of spellings){
          let at=outsideQuotes.indexOf(spelling);
          while(at>=0){
            const end=at+spelling.length;
            if(!coveredSpans.some(([s,e])=>at<e&&end>s)&&nameMentionAt(outsideQuotes,spelling,at)){
              coveredSpans.push([at,end]);
              const before=outsideQuotes.slice(Math.max(0,at-12),at).trimEnd();
              const after=outsideQuotes.slice(end,end+12).trimStart();
              const clauseBefore=outsideQuotes.slice(Math.max(0,at-40),at).split(/[\uff0c,\u3002\uff01\uff1f\uff1b\n]/u).at(-1)??'';
              const absentInClause=clauseOffstageRe.test(clauseBefore)&&!clauseArrivalRe.test(clauseBefore);
              if(!offstageContext.test(clauseBefore)&&!offstageBefore.test(before)&&!offstageAfter.test(after)&&!/^(?:\u624b\u5e95\u4e0b|\u90a3\u5934)/u.test(after)&&!absentInClause){
                active=true;break;
              }
            }
            at=outsideQuotes.indexOf(spelling,end);
          }
          if(active)break;
        }
        if(active)cast.push({name:p.name,last:Math.max(...spellings.map(n=>outsideQuotes.lastIndexOf(n)))});
      }
      if(secondary.length)cast.sort((a,b)=>b.last-a.last);
      branches.push(cast);
    }
    for(let i=0;branches.some(group=>i<group.length);i++){
      for(const [b,group] of branches.entries()){
        if(!group[i])continue;
        const name=group[i].name,k=foldName(name);
        presentSet.set(k,name);
        if(b)secondarySet.set(k,name);
      }
    }
    // Scope discussedPeople & sceneTopics to avoid R3 echo-chamber leaks when
    // the player pivots to a fresh topic not mentioned in sceneContext.
    const focusText=stripSceneHud(focusQuery).trim();
    const focusTitles=[...focusText.matchAll(BOOK_TITLE_RE)].map(m=>m[1].trim()).filter(Boolean);
    const focusNonPeople=focusText?dictionaryQuery(focusText,{...dictionary,entries:nonPeople},{expandTopics:false,entityLimit:8}).entities:[];
    const focusConcreteTopics=[...new Set([...focusTitles,...focusNonPeople].map(t=>t.toLocaleLowerCase()).filter(t=>t.length>=2))];
    const textLower=text.toLocaleLowerCase();
    const overlapsScene=focusConcreteTopics.some(t=>textLower.includes(t));
    const hasOwnUnrelatedTopic=focusConcreteTopics.length>0&&!overlapsScene;
    // Strip negative-comparison clauses ("别像角色乙在旧城...", "别学角色丙在北山...")
    // so rhetorical warnings in prior AI dialogue do not drag old scenes in.
    const clauses=part=>part.split(/[\u3002\uff01\uff1f\uff1b.!?;\n]+/u).map(clause=>clause.split(/[,\uff0c]/u)
      .filter(piece=>!/(?:\b(?:unlike|instead of|rather than|compared (?:to|with)|just like|similar to|as if|not like|don't|do not|never|without|except)\b|\u522b\u50cf|\u4e0d\u8981\u50cf|\u4e0d\u50cf|\u522b\u5b66|\u4e0d\u8981\u5b66|\u522b\u63d0|\u4e0d\u7528\u63d0|\u4e0d\u8981\u63d0|\u6bd4\u8d77|\u6bd4\u4e0d\u4e0a|\u4e0d\u5982|\u5c31\u50cf|\u5982\u540c|\u4eff\u4f5b|\u76f8\u6bd4)/iu.test(piece))
      .join(' ').trim()).filter(Boolean);
    const positiveClauses=[primary,...secondary].flatMap(branch=>clauses(branch.replace(QUOTED_SPEECH_RE,' ')));
    const pureGreeting=/^[\s，,。！!？?~～]*(?:你好|您好|早安|早上好|午安|晚安|晚上好|下午好|哈喽|嗨|谢谢|多谢|感谢|再见|拜拜|嗯|哦|哈哈|呵呵|今天天气(?:不错|挺好|很好))[\s，,。！!？?~～]*$/u;
    let scopedText='';
    if(!hasOwnUnrelatedTopic){
      if(overlapsScene){
        scopedText=positiveClauses.filter(c=>focusConcreteTopics.some(t=>c.toLocaleLowerCase().includes(t))).join('\n');
      }else if(!focusText||!pureGreeting.test(focusText)){
        scopedText=positiveClauses.slice(-5).join('\n');
      }
    }
    if(!hasOwnUnrelatedTopic && !pureGreeting.test(focusText)){
      const collect=(parts,group)=>{
        for(const part of parts){
          const content=clauses(part).join('\n');
          if(!content)continue;
          const {triggeredCast}=promptActors([content.normalize('NFKC').toLowerCase()],{entries:people});
          for(const name of triggeredCast){
            const key=foldName(name);
            if(presentSet.has(key))continue;
            group.set(key,name);
            discussedSet.set(key,name);
          }
        }
      };
      const hearsay=/\b(?:heard|rumou?rs?|gossip|used to|yesterday|last year|reminds? me of|they say)\b|\u542c\u8bf4|\u636e\u8bf4|\u4f20\u95fb|\u516b\u5366|\u636e\u4f20|\u542c\u95fb|\u5f53\u5e74|\u4ee5\u524d/iu;
      const upcoming=/\b(?:go see|go to|on the way|due to arrive|will|shall|soon|tomorrow|next|going to|about to|is coming|is waiting|meet|send|fetch|bring|call|ask|tell|contact|invite|expect)\b|\u5373\u5c06|\u5c06\u8981|\u9a6c\u4e0a|\u5feb\u5230|\u5c31\u5230|\u5feb\u6765|\u4e00\u4f1a|\u7b49\u4f1a|\u7a0d\u540e|\u660e\u5929|\u5f85\u4f1a|\u5c06\u4f1a|\u8981\u6765|\u53bb\u627e|\u53bb\u89c1|\u53bb\u63a5|\u6d3e|\u901a\u77e5|\u8054\u7cfb|\u8bf7|\u53eb|\u8ba9|\u5e26\u6765|\u6765\u89c1|\u5df2\u7ecf\u5230|\u6b63\u5728\u7b49/iu;
      for(const branch of [primary,...secondary]){
        const speech=[];
        for(const m of branch.matchAll(QUOTED_SPEECH_RE)){
          const raw=m[0].slice(1,-1).trim();
          if(/[!\uff01]$/u.test(raw)){
            const name=raw.slice(0,-1).trim(),set=owners.get(foldName(name));
            if(set?.size===1){
              const actor=[...set][0],key=foldName(actor);
              if(!presentSet.has(key)){pendingSet.set(key,actor);discussedSet.set(key,actor);}
            }
          }
          for(const line of raw.split(/[.!?;\u3002\uff01\uff1f\uff1b\n]/u)){
            if(!line.trim()||hearsay.test(line)||/\b(?:will not|won't|isn't|is not|not going to|couldn't|can't)\b|\u4e0d\u4f1a|\u4e0d\u7528|\u522b\u53bb|\u522b\u53eb|\u4e0d\u8981/iu.test(line))continue;
            const parts=line.split(/[,\uff0c:\uff1a]/u);
            const address=parts.length>1 && [parts[0],parts.at(-1)].some(n=>owners.get(foldName(n.trim()))?.size===1);
            if(address || upcoming.test(line))speech.push(line);
          }
        }
        if(speech.length)collect([speech.join('\n')],pendingSet);
      }
    }
    if(scopedText){
      for(const m of scopedText.matchAll(BOOK_TITLE_RE)){const title=m[1].trim();if(title)topicSet.set(foldName(title),title);}
      const matchedNonPeople=dictionaryQuery(scopedText,{...dictionary,entries:nonPeople},{expandTopics:false,entityLimit:8});
      for(const name of matchedNonPeople.entities)topicSet.set(foldName(name),name);
      const discussed=scopedText.split('\n').filter(l=>!/\b(?:heard|rumou?rs?|gossip|they say|unlike|compared (?:with|to))\b|\u542c\u8bf4|\u636e\u8bf4|\u4f20\u95fb|\u516b\u5366/iu.test(l)).join('\n');
      const allMentionedPeople=dictionaryQuery(discussed,{...dictionary,entries:people},{expandTopics:false,entityLimit:10}).entities;
      for(const name of allMentionedPeople){
        const k=foldName(name);
        if(!presentSet.has(k))discussedSet.set(k,name);
      }
    }
    // Also harvest non-person topics from recent positive quoted dialogue in primary scene
    // (kept strictly out of presentPeople & discussedPeople so off-stage actors in speech never leak!).
    if(!hasOwnUnrelatedTopic && !pureGreeting.test(focusText) && primary){
      const rumorRe=/\b(?:heard|rumou?rs?|gossip|they say|unlike|compared (?:with|to))\b|\u542c\u8bf4|\u636e\u8bf4|\u4f20\u95fb|\u516b\u5366|\u636e\u4f20|\u542c\u95fb/iu;
      const quotedLines=[];
      for(const m of primary.matchAll(QUOTED_SPEECH_RE)){
        const cleanedSpeech=clauses(m[0].slice(1,-1).trim()).filter(l=>!rumorRe.test(l)).join('\n');
        if(cleanedSpeech)quotedLines.push(cleanedSpeech);
      }
      const recentSpeech=quotedLines.slice(-6).join('\n');
      if(recentSpeech){
        const scopedSpeech=overlapsScene
          ? recentSpeech.split('\n').filter(c=>focusConcreteTopics.some(t=>c.toLocaleLowerCase().includes(t))).join('\n')
          : recentSpeech;
        if(scopedSpeech){
          for(const m of scopedSpeech.matchAll(BOOK_TITLE_RE)){const title=m[1].trim();if(title)topicSet.set(foldName(title),title);}
          const speechNonPeople=dictionaryQuery(scopedSpeech,{...dictionary,entries:nonPeople},{expandTopics:false,entityLimit:6});
          for(const name of speechNonPeople.entities)topicSet.set(foldName(name),name);
        }
      }
    }
  }
  const presentPeople=[...presentSet.values()];
  const discussedPeople=[...discussedSet.values()];
  const sceneTopics=[...topicSet.values()];
  const sceneQueryHint=[...presentPeople,...discussedPeople,...sceneTopics].join(' ').slice(0,240);
  return {presentPeople,discussedPeople,pendingPeople:[...pendingSet.values()],secondaryPeople:[...secondarySet.values()],sceneTopics,sceneQueryHint};
}

export function classifyPersonIntent(personName,aliases=[],focusQuery='',presentPeopleSet=new Set()){
  const canonKey=foldName(personName);
  if(presentPeopleSet.has(canonKey))return 'present';
  const text=String(focusQuery??'').trim();
  if(!text)return 'casual';
  const spellings=[...new Set([personName,...(aliases??[])].filter(n=>typeof n==='string'&&n.trim()))].sort((a,b)=>b.length-a.length);
  const folded=foldName(text);
  const asidePrefix=/(?:别让|不要让|别告诉|不要告诉|别跟|不要跟|别和|不要和|别对|不要对|别向|不要向|别提|不用提|别管|不用管|别理|不要理|不像|别像|比不上|比起|不如|宛如|如同|除了|顺便(?:提(?:一句|了句)?)?|顺口(?:提(?:一句|了句)?)?|顺带(?:提(?:一句|了句)?)?|提(?:一句|了句)|至于|哪怕|就算)$/u;
  const explicitKnowledgeOverride=/(?:知不知道|是否知道|知道吗|早就知道|是不是知道|知不知情|知情吗)/u;
  const physicalBefore=/(?:看向|望着|看着|盯着|望向|面对|拍了?拍|扶住?|抱住?|搂住?|牵起?|拉住?|握住?|吻|凑近|走近|走到|来到|坐到|坐在|站在|靠近|转身看|抬头看|低头看|递给|交给|塞给|推给|陪着?|拉着?)$/u;
  const prepBefore=/(?:对|向|朝|冲|跟|和|与)$/u;
  const livePrepAfter=/^(?:说道|说|低声|轻声|小声|大声|问|答|回答|解释|开口|耳语|点头|摇头|招手|示意|挥手|微笑|笑了笑|笑|道谢|道歉|道别|一起|并肩|对视|举杯|碰杯|商量)/u;
  const directVocativeAfter=/^(?:[，,：:！!]|说道|问道|笑道|低声|轻声|开口|点点头|摇摇头|微微|皱眉|愣了|转身|起身|上前|退后)/u;
  const offstageClauseBefore=/(?:昨天|前天|昨晚|上周|上个月|去年|上次|当初|之前|以前|曾经|明天|后天|明晚|下次|以后|将来|打算|准备|计划|想去|要去|如果|要是|假如|万一|听说|听闻|记得|记着|回忆|想起|梦到|以为|分开|离开|告别|道别|没见|不见|找不到|联系不上)/u;
  const nonLiveAfter=/^(?:说过|曾经|以前|之前|昨天|上次|当初|本来|原本|一直|一向|其实|好像|似乎|大概|应该|已经|早已|早就|有关|无关|来说|而言|相比|一样|不同|相似|影响|态度|印象|看法|感情|关系|愧疚|不满|失望|信任|怀疑|的下落|的消息|的事|住|去了|离开|不在|没来)/u;
  let foundNonAside=false,foundDirectInteract=false;
  const coveredSpans=[];
  for(const spelling of spellings){
    const needle=foldName(spelling);
    let at=folded.indexOf(needle);
    while(at>=0){
      const end=at+needle.length;
      if(!coveredSpans.some(([s,e])=>at<e&&end>s)&&nameMentionAt(folded,needle,at)){
        coveredSpans.push([at,end]);
        const before=folded.slice(Math.max(0,at-12),at);
        const beforeTrim=before.trimEnd();
        const clauseBefore=folded.slice(Math.max(0,at-32),at).split(/[，,。！？；\n“「『"：:]/u).at(-1)?.trimEnd()??'';
        const after=folded.slice(end,end+16);
        const afterTrim=after.trimStart();
        const isAside=asidePrefix.test(beforeTrim)&&!explicitKnowledgeOverride.test(after);
        if(!isAside){
          foundNonAside=true;
          const clauseStart=!beforeTrim||/[。！？；\n“「『"：:]$/.test(beforeTrim);
          const liveContext=!offstageClauseBefore.test(clauseBefore)&&!nonLiveAfter.test(afterTrim);
          if(liveContext&&(physicalBefore.test(beforeTrim)||(prepBefore.test(beforeTrim)&&livePrepAfter.test(afterTrim))||(clauseStart&&directVocativeAfter.test(afterTrim)))){
            foundDirectInteract=true;
          }
        }
      }
      at=folded.indexOf(needle,end);
    }
  }
  if(foundDirectInteract)return 'present';
  // Explicit non-aside declarative mention or direct question in the player's
  // turn (not a passing aside like "别让X知道" or "顺便提一句X") deserves
  // queried-tier memory rather than being truncated to casual-mention scraps.
  if(foundNonAside)return 'queried';
  return 'casual';
}

// Only real retained chat turns can anchor the scene clock. Request presets,
// examples and assistant prefills are not evidence of the current story time.
export function sceneClockForRequest(messages=[],sceneMessages=[],query=sceneRecallQuery(messages,sceneMessages),{fallbackDate}={}) {
  const text=m=>typeof m?.content==='string'?m.content:Array.isArray(m?.content)?m.content.filter(p=>p?.type==='text').map(p=>p.text??'').join('\n'):'';
  let retained=[];
  if(query.source==='chat_source'){
    const at=sceneMessages.findLastIndex(m=>m?.role==='user'&&String(m.text??'').trim()===query.intent);
    // During regeneration the host may still contain the withdrawn answer.
    if(at>=0)retained=sceneMessages.slice(0,at+1);
  }else{
    retained=sceneMessages.filter(m=>typeof m?.text==='string'&&m.text.trim()&&messages.some(row=>row?.role===m.role&&text(row).includes(m.text.trim())));
  }
  if(retained.at(-1)?.role!=='user'||String(retained.at(-1)?.text??'').trim()!==query.intent)retained=[...retained,{role:'user',text:query.intent}];
  return sceneClockFromMessages(retained,{fallbackDate});
}
