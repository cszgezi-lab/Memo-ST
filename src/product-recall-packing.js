import { stableStringify, throwIfAborted, sha256 } from './utils.js';
import { sameFactForRecall, explicitSubjectNames } from './product-person-profiles.js';
import { tokenizeChinese } from './retrieval.js';
import { dictionaryQuery, isScenePerson, validTerm } from './product-dictionary.js';
import { foldName } from './persona-identity.js';
import { nameMentionAt } from './name-fold.js';
import { sceneClockFromMessages } from './temporal.js';
import { evidenceTerms } from './source-recall-evidence.js';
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

// Person scope applies to every retrieval lane and linked-floor promotion.
// An actor shared by most events is not sufficient to connect two otherwise
// separate companions' experiences. Frequency only narrows retrieval here;
// it never assigns a character's identity, importance or knowledge.
export function recallRelationshipScope(records,dictionary,query){
  const people=(dictionary.entries??[]).filter(e=>!e.disabled&&e.kind==='人物');
  const named=new Set(people.flatMap(p=>[p.name,...(p.aliases??[])]).map(foldName));
  for(const record of records.filter(r=>r.category==='relationshipChanges'))for(const name of [record.from??record.subject,record.to??record.object].flatMap(explicitSubjectNames)){
    if(!name||/^(我|你|他|她|它|我们|你们|他们|她们)$/u.test(name)||named.has(foldName(name)))continue;
    const blocked=(dictionary.entries??[]).some(e=>e.disabled&&[e.name,...(e.aliases??[])].some(n=>foldName(n)===foldName(name)));
    if(!blocked){people.push({name,kind:'人物',aliases:[],ambiguous:[]});named.add(foldName(name));}
  }
  const owners=new Map();
  for(const person of people)for(const name of [person.name,...(person.aliases??[])]){
    const key=foldName(name);if((person.ambiguous??[]).some(a=>foldName(a)===key))continue;
    const set=owners.get(key)??new Set();set.add(foldName(person.name));owners.set(key,set);
  }
  const canonical=name=>{const key=foldName(name),set=owners.get(key);return set?.size===1?[...set][0]:null;};
  const mentioned=new Set(dictionaryQuery(query,{...dictionary,entries:people},{expandTopics:false,entityLimit:Infinity}).entities.map(canonical).filter(Boolean));
  const endpoints=record=>[...new Set([record.from??record.subject,record.to??record.object].flatMap(explicitSubjectNames).map(canonical).filter(Boolean))];
  return {
    matches(record){
      if(record.category!=='relationshipChanges'||!mentioned.size)return true;
      const names=endpoints(record);if(!names.length)return true;
      return mentioned.size>=2&&names.length>=2?names.every(name=>mentioned.has(name)):names.some(name=>mentioned.has(name));
    },
    explicitPair(record){const names=endpoints(record);return mentioned.size>=2&&names.length>=2&&names.every(name=>mentioned.has(name));},
  };
}

export function recallActorFilter(records,dictionary,query,{scenePeople=[],sceneTopics=[],discussedPeople=[]}={}){
  const relationships=recallRelationshipScope(records,dictionary,query);
  const people=(dictionary.entries??[]).filter(e=>!e.disabled&&e.kind==='人物');
  for(const name of new Set(records.filter(r=>r.category==='events').flatMap(r=>r.participants??[])))
    if(typeof name==='string'&&name.length>1&&![...(dictionary.entries??[]),...people].some(e=>e.name===name||(e.aliases??[]).includes(name)))people.push({name,kind:'人物',aliases:[]});
  const owners=new Map();
  for(const p of people)for(const n of [p.name,...(p.aliases??[])]){const key=foldName(n),set=owners.get(key)??new Set();if(!(p.ambiguous??[]).some(a=>foldName(a)===key))set.add(foldName(p.name));owners.set(key,set);}
  const canonical=name=>{const key=foldName(name),set=owners.get(key);return set?.size===1?[...set][0]:key;};
  const mentioned=new Set(dictionaryQuery(query,{...dictionary,entries:people},{expandTopics:false,entityLimit:Infinity}).entities.map(canonical));
  const events=records.filter(r=>r.category==='events'),counts=new Map();
  for(const e of events)for(const n of new Set((e.participants??[]).map(canonical)))counts.set(n,(counts.get(n)??0)+1);
  const specific=[...mentioned].filter(n=>events.length<8||(counts.get(n)??0)<events.length*.6);
  const focus=new Set([...(specific.length?specific:mentioned),...(scenePeople??[]).map(canonical).filter(Boolean)]);
  const discussed=new Set((discussedPeople??[]).map(canonical).filter(Boolean));
  const text=String(query??'');
  let topic=text;
  for(const name of people.flatMap(p=>[p.name,...(p.aliases??[])]).sort((a,b)=>b.length-a.length))topic=topic.split(name).join(' ');
  const combinedTopic=[topic,...(sceneTopics??[])].join(' ');
  const genericTopic=/^(?:什么|怎么|为什么|怎样|如何|哪个|这个|那个|是否|现在|之前|以前|当时|后来|继续|然后|一下|告诉|关于|他们|她们|我们|你们|究竟|到底|还是|发生|事情|有关|记得|知道|想起|提到|刚才|顺带|顺便|不要|不能|可以|应该)$/u;
  const nonPersonEntries=(dictionary.entries??[]).filter(e=>!e.disabled&&e.kind!=='人物');
  const explicitNonPerson=new Set([
    ...dictionaryQuery(combinedTopic,{...dictionary,entries:nonPersonEntries},{expandTopics:false,entityLimit:12}).entities.map(n=>n.toLocaleLowerCase()),
    ...[...text.matchAll(BOOK_TITLE_RE)].map(m=>m[1].trim().toLocaleLowerCase()),
    ...(sceneTopics??[]).map(t=>String(t).trim().toLocaleLowerCase()).filter(t=>t.length>=2),
  ]);
  const eventTexts=events.map(e=>[e.title,e.description,e.recallSummary,...(e.entities??[]).map(ent=>typeof ent==='string'?ent:ent?.name)].filter(Boolean).join('\n').toLocaleLowerCase());
  const dfCache=new Map();
  const termDf=term=>{
    if(!dfCache.has(term))dfCache.set(term,eventTexts.filter(t=>t.includes(term)).length);
    return dfCache.get(term);
  };
  const terms=[...new Set(tokenizeChinese(combinedTopic).filter(t=>t.length>=2&&!genericTopic.test(t)))];
  const rareTitle=terms.filter(t=>events.filter(e=>String(e.title??'').toLocaleLowerCase().includes(t)).length===1);
  const longDfLimit=Math.max(2,Math.floor(events.length*0.12));
  const shortDfLimit=Math.max(1,Math.floor(events.length*0.06));
  const rareLong=terms.filter(t=>[...t].length>=3&&termDf(t)>0&&termDf(t)<=longDfLimit);
  const rareShort=terms.filter(t=>[...t].length===2&&termDf(t)>0&&termDf(t)<=shortDfLimit);
  const evaluate=record=>{
    if(record.category==='relationshipChanges')return relationships.matches(record);
    if(!focus.size||!['events','summaryView'].includes(record.category))return true;
    const actors=(record.participants??[]).map(canonical).filter(Boolean);
    if(!actors.length||actors.some(n=>focus.has(n)))return true;
    if(discussed.size&&actors.some(n=>discussed.has(n)))return true;
    const bodyText=[record.title,record.description,record.recallSummary,...(record.entities??[]).map(e=>typeof e==='string'?e:e?.name)].filter(Boolean).join('\n').toLocaleLowerCase();
    // Strong topical evidence (explicit non-person entities like 《核心典籍》,
    // discussed scene anchors, or rare multi-char terms) in the
    // record body must never be vetoed merely because another person was named.
    if(discussed.size&&[...discussed].some(name=>name.length>=2&&bodyText.includes(name)))return true;
    if(explicitNonPerson.size&&[...explicitNonPerson].some(term=>bodyText.includes(term)))return true;
    if(rareLong.some(term=>bodyText.includes(term)))return true;
    const shortHits=rareShort.filter(term=>bodyText.includes(term));
    const distinctShort=shortHits.filter(t=>!shortHits.some(other=>other.length>t.length&&other.includes(t)));
    if(distinctShort.length>=2&&distinctShort.some((a,i)=>distinctShort.slice(i+1).some(b=>![...a].some(ch=>b.includes(ch)))))return true;
    // An explicitly requested scene can legitimately involve other actors.
    if(String(record.title??'').length>=4&&text.includes(record.title))return true;
    const place=typeof record.location==='string'?record.location:'';
    if(place.length>=2&&text.includes(place)&&/谈|提|回忆|想起|那件|旧事/u.test(topic))return true;
    const hits=rareTitle.filter(t=>String(record.title??'').toLocaleLowerCase().includes(t));
    const distinct=hits.filter(t=>!hits.some(other=>other.length>t.length&&other.includes(t)));
    return distinct.length>=2&&distinct.reduce((n,t)=>n+t.length,0)>=4;
  };
  const cache=new WeakMap();return record=>{if(!cache.has(record))cache.set(record,evaluate(record));return cache.get(record);};
}

// Only verified event links or identical evidence qualify. Similar wording,
// shared names, categories and dates alone never establish event identity.
export function sameRecallEvent(a, b) {
  if (a.category === 'knowledge' || b.category === 'knowledge') return false;
  const left = a.category === 'events' ? [a.id] : refs(a);
  const right = b.category === 'events' ? [b.id] : refs(b);
  if (left.length === 1 && right.length === 1 && left[0] === right[0]) return true;
  return a.category === b.category && a.sourceRefs?.length > 0 &&
    normalized(a.description) === normalized(b.description) &&
    stableStringify(a.sourceRefs) === stableStringify(b.sourceRefs);
}

export function recallGuardSignature(record) {
  // Ignoring display IDs here is safe, ignoring facts/knowledge/time is not.
  const rows = value => (value ?? []).map(({ id, sourceRefs, ...rest }) => rest);
  return stableStringify({ temporal: record.temporal??null, participants: record.participants??[], location: record.location??null,
    awareness: rows(record.awareness), state: record.state??null, epistemicStatus: record.epistemicStatus??null,validFrom:record.validFrom??null,
    followUps: rows(record.followUps), context: record.context??null, validUntil: record.validUntil??null,
    expiresAt:record.expiresAt??null,term:record.term??null,duration:record.duration??null,perspective:record.perspective??null,
    subject:record.subject??record.person??record.entity??null,object:record.object??record.objectRef??null,aspect:record.aspect??record.field??record.key??null,
    viewpoints: record.viewpoints??[], keyDialogues: record.keyDialogues??[], customModuleId: record.customModuleId??null,fieldId:record.fieldId??null,scope:record.scope??null });
}

const charBigrams = value => {
  const s = normalized(value).replace(/[^\p{L}\p{N}]/gu, '');
  const set = new Set();
  const chars = [...s];
  for (let i = 0; i < chars.length - 1; i++) set.add(chars[i] + chars[i + 1]);
  return set;
};

export function bigramCoverage(candidateText, referenceText) {
  const a = charBigrams(candidateText), b = charBigrams(referenceText);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const g of a) if (b.has(g)) shared++;
  return shared / a.size;
}

const sameFrozenSource = (a, b) => a?.sourceId && a.sourceId === b?.sourceId &&
  ['fragmentId', 'version', 'swipeId', 'hash', 'contentHash'].every(k => (a[k] ?? null) === (b[k] ?? null));

const coversSourceRefs = (candidate, previous) => {
  const left = candidate.sourceRefs ?? [], right = previous.sourceRefs ?? [];
  return left.length > 0 && right.length > 0 && left.every(ref => right.some(other => sameFrozenSource(ref, other)));
};

export function coveredRecallRecord(record, body, chosen, { hasNovelEvidence = false } = {}) {
  for (const previous of chosen) {
    // Facts with a shared event/source can still have different validity or
    // distinct DIY field IDs. They must pass the stronger fact comparison.
    if(record.category==='entityFactChanges'||previous.record.category==='entityFactChanges'){
      if(!sameFactForRecall(record,previous.record))continue;
    }else {
      const linkedFloorToEvent = record.category === 'summaryView' && previous.record.category === 'events' &&
        (refs(record).includes(previous.record.id) || coversSourceRefs(record, previous.record));
      const linkedEventToFloor = record.category === 'events' && previous.record.category === 'summaryView' &&
        (refs(previous.record).includes(record.id) || coversSourceRefs(previous.record, record));
      // A floor summary whose parent event is ALREADY emitted and carries no
      // uncovered query evidence / sourceExcerpt is redundant repetition.
      if (linkedFloorToEvent && !hasNovelEvidence) return previous.record.id;
      const sameExactSources = coversSourceRefs(record, previous.record) && coversSourceRefs(previous.record, record);
      if (linkedEventToFloor && !hasNovelEvidence && (bigramCoverage(body, previous.body) >= 0.68 || (sameExactSources && typeof record.recallSummary === 'string' && record.recallSummary.trim() && bigramCoverage(record.recallSummary, previous.body) >= 0.68))) return previous.record.id;
      const sameEvent = sameRecallEvent(record, previous.record);
      const sameSource = record.category === previous.record.category && coversSourceRefs(record, previous.record) && coversSourceRefs(previous.record, record);
      if (!sameEvent && !sameSource) continue;
    }
    // For a floor, only compare when its projected event metadata is exactly
    // the same; a later disclosure must never replace an earlier perspective.
    let comparable = record;
    if (record.category === 'summaryView' && previous.record.category === 'events' && record.relatedEvents?.length === 1) {
      const event = record.relatedEvents[0];
      comparable = { ...record, temporal: record.temporal ?? event.temporal,
        location: record.location ?? event.location,
        participants: record.participants?.length ? record.participants : event.participants,
        awareness: record.awareness?.length ? record.awareness : event.awareness,
        state: record.state??previous.record.state, epistemicStatus: record.epistemicStatus??previous.record.epistemicStatus,
        viewpoints:record.viewpoints??previous.record.viewpoints,keyDialogues:record.keyDialogues??previous.record.keyDialogues };
    }
    const text = normalized(previous.body), parts = sentences(body).map(normalized).filter(Boolean);
    const exactMatch = parts.length && parts.every(part => text.includes(part));
    if (recallGuardSignature(comparable) === recallGuardSignature(previous.record)) {
      if (exactMatch || (!hasNovelEvidence && bigramCoverage(body, previous.body) >= 0.68)) return previous.record.id;
    } else if (!hasNovelEvidence && record.category === previous.record.category &&
      (record.state ?? null) === (previous.record.state ?? null) &&
      (record.epistemicStatus ?? null) === (previous.record.epistemicStatus ?? null) &&
      bigramCoverage(body, previous.body) >= 0.78) {
      return previous.record.id;
    }
  }
  return null;
}

export function recallSelectionReason(candidate) {
  const names = { entity_identity: '人物身份匹配', bm25: '关键词匹配', local: '关键词匹配',
    tag_local: '标签匹配', category_local: '分类检索', vector_optional: '语义匹配', entity_exact: '人物精确匹配' };
  const channels = [...new Set((candidate.channels ?? []).map(c => names[c] ?? (/bm25/i.test(c) ? '关键词匹配' : '相关候选')))];
  return channels.join('、') || '相关候选';
}

// Match the record's own proposition. Attached events, source floors and
// dictionary expansion are useful context, but cannot establish a direct hit.
export function structuredRecallMatch(record, tokens, personNames) {
  if (!['events','entityFactChanges','relationshipChanges','commitmentChanges','personaChanges'].includes(record.category)) return false;
  const own = [record.title, record.description, record.recallSummary, record.field, record.fieldLabel,
    record.content, record.aspect, typeof record.to==='string' && record.category==='entityFactChanges' ? record.to : '']
    .filter(Boolean).join('\n').toLocaleLowerCase();
  return hasSubstantiveRecallMatch(own,evidenceTerms(record,tokens,personNames));
}

export function hasSubstantiveRecallMatch(text, tokens) {
  const terms = tokens.filter(term=>text.includes(term));
  if (terms.some(term=>[...term].length>=3)) return true;
  return terms.some((term,index)=>terms.slice(index+1).some(other=>![...term].some(ch=>other.includes(ch))));
}

// When semantic reranking is unavailable, independent questions must not
// compete as one bag of words. Reuse the existing local index and candidate
// pool, promoting at most one hit per question; no API calls or larger packet.
export function coverLocalQuestionParts(candidates,query,index,{filter,dictionary,limit=8,reranked=false}={}){
  const work=questionPartCoverage(candidates,query,index,{filter,dictionary,limit,reranked});
  let step=work.next();
  while(!step.done){step=work.next(index.search(step.value.query,step.value.options));}
  return step.value;
}

export async function coverLocalQuestionPartsAsync(candidates,query,index,{signal,...options}={}){
  throwIfAborted(signal);
  const work=questionPartCoverage(candidates,query,index,options); let step=work.next();
  while(!step.done){
    const prepared=await index.prepareSearch(step.value.query,{signal});
    throwIfAborted(signal);
    const hits=prepared.searchAsync?await prepared.searchAsync(step.value.options):prepared.search(step.value.options);
    step=work.next(hits);
  }
  throwIfAborted(signal); return step.value;
}

function* questionPartCoverage(candidates,query,index,{filter,dictionary,limit=8,reranked=false}={}){
  if(reranked||!index?.search||limit<2)return candidates;
  // A comma often joins a claim and its correction ("why cancelled, was it
  // stage fright?"). Splitting there can promote the disproved claim.
  const parts=[...new Set(String(query??'').split(/[；;？?\n]+/u).map(s=>s.trim()).filter(s=>s.length>=4&&/谁|什么|怎么|哪里|哪儿|何时|是否|吗|多久|几个|多少|如何|为何|为什么/u.test(s)))].slice(0,3);
  if(parts.length<2)return candidates;
  const byId=new Map(candidates.map(c=>[String(c.id),c])),selected=[],seen=new Set();
  for(const part of parts){
    const expanded=dictionary?dictionaryQuery(part,dictionary,{expandTopics:false}).query:part;
    const results=yield {query:expanded,options:{limit:candidates.length,filter:r=>r.keywordEnabled!==false&&(!filter||filter(r))}};
    const hit=results.find(c=>byId.has(String(c.id))&&!seen.has(String(c.id)));
    if(hit&&selected.length<Math.min(3,limit)){seen.add(String(hit.id));selected.push({...byId.get(String(hit.id)),queryPartCoverage:true});}
  }
  return selected.length>1?[...selected,...candidates.filter(c=>!seen.has(String(c.id)))]:candidates;
}

// A person's presence is not evidence that every past scene with that person
// matters to a concrete question. This only rejects topic-unrelated local matches
// when another candidate supplies actual topic evidence. Broad continuation,
// semantic hits, reranked rows and explicit event dependencies are untouched.
export function nameOnlyRecallCandidates(candidates,query,dictionary,rerankedIds=[],allRecords=[],currentQuery=query,{rerankScores=null,topVectorScore=0,sceneTopics=[]}={}){
  const original=String(query??'').toLocaleLowerCase();
  const names=[...new Set((dictionary.entries??[]).filter(e=>!e.disabled&&e.kind==='人物')
    .flatMap(e=>[e.name,...(e.aliases??[])].filter(n=>!(e.ambiguous??[]).includes(n))))]
    .map(n=>n.toLocaleLowerCase()).sort((a,b)=>b.length-a.length);
  const mentioned=names.filter(n=>original.includes(n));
  let rest=original;for(const name of mentioned)rest=rest.split(name).join(' ');
  const generic=/^(的|在|是|了|吗|呢|啊|吧|我|你|他|她|它|和|与|及|什么|怎么|为什么|怎样|如何|哪个|这个|那个|是否|现在|之前|以前|当时|后来|继续|然后|一下|告诉|关于|他们|她们|究竟|到底|还是)$/;
  const shortFiller=/^(?:\d+[月日号时分点岁年]?|事情|问题|情况|时候|时间|地方|这里|那里|今天|昨天|明天|刚才|刚刚|已经|没有|不能|不会|可以|应该|可能|觉得|以为|知道|听说|看见|看到|听见|听到|说起|说到|说过|聊起|谈起|问起|提到|想起|记得|开始|结束|回来|回去|过来|过去|出来|出去|起来|下来|之后|以后|一起|一直|一样|有点|一些|有些|一点|这么|那么|如果|要是|虽然|但是|不过|可是|因为|所以|而且|或者|准备|打算|想要|希望|来历|经过|原因|结果|了吗)$/u;
  const fillerPhrase=/(?:事情|问题|情况|时候|时间|地方|这里|那里|今天|昨天|明天|刚才|刚刚|已经|没有|不能|不会|可以|应该|可能|觉得|以为|知道|听说|看见|看到|听见|听到|说起|说到|说过|聊起|谈起|问起|提到|想起|记得|开始|结束|回来|回去|过来|过去|出来|出去|起来|下来|之后|以后|之前|以前|当时|后来|继续|然后|一下|告诉|关于|他们|她们|究竟|到底|还是|什么|怎么|为什么|怎样|如何|哪个|这个|那个|是否|现在|一起|一直|一样|有点|一些|有些|一点|这么|那么|如果|要是|虽然|但是|不过|可是|因为|所以|而且|或者|准备|打算|想要|希望|来历|经过|原因|结果|了吗)/gu;
  // Keep exact object/place aliases useful after removing person names. The
  // BM25 query already expands these aliases; judging the original alias only
  // here would discard the correct canonical match as "name only". Related
  // index words stay off, and ambiguous/disabled aliases still do not expand.
  const matched=dictionaryQuery(rest,dictionary,{expandTopics:false});
  const exactEntities=matched.entities;
  const places=matched.terms.filter(term=>(dictionary.entries??[]).some(e=>e.name===term.name&&e.kind==='地点')).flatMap(term=>term.matched);
  let withoutPlaces=rest;for(const place of places)withoutPlaces=withoutPlaces.split(place.toLocaleLowerCase()).join(' ');
  const nonPlaceEntities=exactEntities.filter(name=>(dictionary.entries??[]).some(e=>e.name===name&&e.kind!=='人物'&&e.kind!=='地点'));
  const nonPlaceTokens=[...new Set(tokenizeChinese(withoutPlaces.replace(fillerPhrase,' ')).filter(t=>t.length>1&&!generic.test(t)&&!shortFiller.test(t)))];
  const hasOtherTopic=nonPlaceEntities.length>0||nonPlaceTokens.some(t=>candidates.some(c=>[c.record.description,c.record.recallSummary,c.record.title,c.record.content,c.record.knowledge].filter(v=>typeof v==='string').join('\n').toLocaleLowerCase().includes(t)));
  const extraTopics=(sceneTopics??[]).map(t=>String(t??'').trim().toLocaleLowerCase()).filter(t=>t.length>=2);
  const topicalQuery=[hasOtherTopic?withoutPlaces:rest,...exactEntities.filter(name=>(dictionary.entries??[]).some(e=>e.name===name&&e.kind!=='人物'&&(!hasOtherTopic||e.kind!=='地点'))),...extraTopics].join(' ');
  const topics=[...new Set(tokenizeChinese(topicalQuery).filter(t=>t.length>1&&!generic.test(t)))];
  if(!topics.length)return new Set();
  // A generic three-character phrase elsewhere in the request must not erase
  // a rarer two-character scene cue in an event involving the named person.
  // Check rarity against the searchable event corpus, not just the top hits.
  const mentionedPeople=new Set(dictionaryQuery(String(currentQuery??'').toLocaleLowerCase(),dictionary,{expandTopics:false}).entities
    .filter(name=>(dictionary.entries??[]).some(e=>e.kind==='人物'&&e.name===name)).map(name=>name.toLocaleLowerCase()));
  const eventCorpus=allRecords.filter(record=>record.category==='events');
  const exactTitleIds=new Set(eventCorpus.filter(record=>String(record.title??'').toLocaleLowerCase().trim()===String(currentQuery??'').toLocaleLowerCase().trim()).map(record=>record.id));
  const shortTopics=topics.filter(term=>[...term].length===2);
  const ownEventText=record=>[record.description,record.recallSummary,record.title].filter(v=>typeof v==='string').join('\n').toLocaleLowerCase();
  const ownTexts=eventCorpus.map(ownEventText),floorTexts=eventCorpus.map(record=>String(record.linkedFloorText??'').toLocaleLowerCase());
  const frequency=new Map();
  const termFrequency=(term,kind)=>{const key=`${kind}:${term}`;if(!frequency.has(key))frequency.set(key,(kind==='own'?ownTexts:floorTexts).filter(text=>text.includes(term)).length);return frequency.get(key);};
  const rareLimit=Math.max(1,Math.floor(eventCorpus.length*0.03));
  const pairTermLimit=Math.max(2,Math.floor(eventCorpus.length*0.15));
  // Don't qualify an unrelated event via attached knowledge, expanded tags
  // or the participants of an associated event. A quote owned by this event
  // can prove its own topic, but its broad scene/context cannot. If a concrete
  // longer match exists, a stray two-character verb cannot qualify old scenes.
  const topicStrength=c=>{
    const blob=[c.record.description,c.record.recallSummary,c.record.title,c.record.content,c.record.knowledge,c.record.field,c.record.to,
      ...(c.record.keyDialogues??[]).flatMap(q=>[q.text,q.meaning])].filter(v=>typeof v==='string').join('\n').toLocaleLowerCase();
    return Math.max(0,...topics.filter(t=>blob.includes(t)).map(t=>t.length));
  };
  const strengths=new Map(candidates.map(c=>[c.id,topicStrength(c)]));
  const strongest=Math.max(0,...strengths.values());
  const rareOwnEventCue=c=>{
    if(c.record.category!=='events'||(exactTitleIds.size&&!exactTitleIds.has(c.id))||!mentionedPeople.size||
      !(c.record.participants??[]).some(name=>mentionedPeople.has(String(name).toLocaleLowerCase())))return false;
    const own=ownEventText(c.record),floor=String(c.record.linkedFloorText??'').toLocaleLowerCase();
    const meaningfulShort=shortTopics.filter(term=>!shortFiller.test(term));
    const ownMatches=meaningfulShort.filter(term=>own.includes(term)),floorMatches=meaningfulShort.filter(term=>floor.includes(term));
    if(ownMatches.some(term=>termFrequency(term,'own')<=rareLimit)||
      floorMatches.some(term=>termFrequency(term,'floor')<=rareLimit))return true;
    const bounded=ownMatches.filter(term=>termFrequency(term,'own')<=pairTermLimit);
    return bounded.some((a,i)=>bounded.slice(i+1).some(b=>
      ![...a].some(ch=>b.includes(ch))&&ownTexts.filter(text=>text.includes(a)&&text.includes(b)).length<=rareLimit));
  };
  const specificShortLimit=Math.max(1,Math.floor(eventCorpus.length*0.15));
  const specificShortCue=c=>{
    if(!shortTopics.length)return false;
    const blob=[c.record.description,c.record.recallSummary,c.record.title,c.record.content,c.record.knowledge,c.record.field,c.record.to,
      ...(c.record.keyDialogues??[]).flatMap(q=>[q.text,q.meaning])].filter(v=>typeof v==='string').join('\n').toLocaleLowerCase();
    const hits=shortTopics.filter(term=>!shortFiller.test(term)&&blob.includes(term));
    if(!hits.length)return false;
    // A genuinely specific 2-char topic noun (DF <= 15% of event corpus,
    // excluding generic verbs/dates/filler) must not be collateral-killed just
    // because another candidate matched a 3+ char entity/place.
    return hits.some(term=>termFrequency(term,'own')>0&&termFrequency(term,'own')<=specificShortLimit);
  };
  const hasTopic=c=>(strengths.get(c.id)??0)>=(strongest>=3&&['events','summaryView'].includes(c.record.category)?3:2)||rareOwnEventCue(c)||specificShortCue(c);
  const topical=candidates.filter(hasTopic);if(!topical.length)return new Set();
  const linked=new Set(topical.flatMap(c=>c.record.category==='events'?[c.id]:refs(c.record)));
  const ranked=new Set(rerankedIds.map(String));
  const hasRerankMap=rerankScores instanceof Map&&rerankScores.size>0;
  const topNorm=hasRerankMap?Math.max(0,...rerankScores.values()):0;
  const strongRerank=c=>hasRerankMap
    ?(rerankScores.get(String(c.id))??0)>=Math.max(0.32,topNorm*0.45)
    :ranked.has(String(c.id));
  const strongVector=c=>(c.channels??[]).includes('vector_optional')&&Number.isFinite(c.vectorScore)&&
    c.vectorScore>=Math.max(0.40,(topVectorScore||0)-0.12);
  return new Set(candidates.filter(c=>!hasTopic(c)&&!strongRerank(c)&&
    !strongVector(c)&&!refs(c.record).some(id=>linked.has(id)))
    .map(c=>c.id));
}
