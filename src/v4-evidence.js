import { validFloorRange } from './product-narrative.js';
import { withTimeout } from './utils.js';
import { foldName } from './persona-identity.js';
import { quoteIntent, facets, scanPeople, microKind } from './v4-graph.js';

const now=()=>globalThis.performance?.now?.()??Date.now();
export async function rankPool(graph,plan,query,settings,reranker,signal,excluded){
  const roots=new Map(), pool=[], seen=new Set(),start=now();
  const capacity=Math.min(60,Math.max(40,Math.trunc(Number(settings.rerankMaxCandidates))||60));
  for(const row of plan.rows){
    const n=row.n;
    if(n.people.some(p=>excluded.has(p))&&!row.r.has('object')&&!row.r.has('comp')&&!row.r.has('arc')&&!row.r.has('word'))continue;
    if(!roots.has(row.root))roots.set(row.root,[]);
    roots.get(row.root).push(row);
  }
  const all=[...roots.values()].map(a=>a[0]);
  const take=x=>{if(x&&!seen.has(x.root)&&pool.length<capacity){seen.add(x.root);pool.push(x)}};
  const composite=all.filter(x=>!x.tier);
  const discovery=all.find(x=>x.tier&&x.r.has('act'));
  if(discovery&&composite.length>=capacity)take(discovery);
  composite.forEach(take);
  if (pool.length < capacity) {
    const channelRows = new Map(['intent','act','object','arc','scene','person','word','focus','star','discovery'].map(name => [name, []]));
    for (const row of all) for (const name of row.r.keys()) channelRows.get(name)?.push(row);
    const queues = [...channelRows.values()];
    queues.push(all.slice().sort((a,b) => b.salience-a.salience || b.n.last-a.n.last));
    for (let i=0; i<all.length && pool.length<capacity; i++) for (const queue of queues) take(queue[i]);
  }
  const hydrated=pool.map(x=>({id:x.n.id,root:x.root,memberIds:graph.members.get(x.root)??[x.n.id]}));
  const trace={status:reranker?'skipped':'disabled',calls:0,hydrated};
  if(reranker&&pool.length){
    const candidates=pool.map((x,i)=>{
      const ids=hydrated[i].memberIds;
      const beats=ids.map(id=>graph.nodes.get('BEAT:'+id)).filter(Boolean);
      const samples=[...new Set([x.n,beats[0],beats.at(-1),...roots.get(x.root).filter(a=>a.tier<=1).map(a=>a.n)])].filter(Boolean);
      const text=samples.slice(0,6).map(n=>{
        const b=n.c,body=String(b.description??b.content??'');
        const pos=plan.objects.map(o=>body.indexOf(o)).find(v=>v>=0)??0;
        return [b.title,...n.actions,...(b.searchCues??[]),body.slice(Math.max(0,pos-60),pos+180)].filter(Boolean).join(' ').slice(0,360);
      }).join('\n').slice(0,1440);
      return {id:x.n.id,text,memberIds:ids,score:pool.length-i};
    });
    const controller=new AbortController(),cancel=()=>controller.abort();
    try{
      signal?.addEventListener('abort',cancel,{once:true});
      if(signal?.aborted)cancel();
      const fn=typeof reranker==='function'?reranker:reranker.rerank.bind(reranker);
      trace.calls=1;
      const raw=await withTimeout(fn({query,candidates,signal:controller.signal}),Math.min(settings.retrievalTimeoutMs||4000,settings.rerankTimeoutMs||4000),'RR_POOL');
      const scores=new Map(),allowed=new Set(candidates.map(c=>c.id));
      for(const z of Array.isArray(raw)?raw:raw?.items??[]){
        const id=z.id??z.candidateId;
        if(!allowed.has(id)||scores.has(id)||!Number.isFinite(z.score))throw Error('RR_INVALID');
        scores.set(id,z.score);
      }
      if(scores.size!==allowed.size)throw Error('RR_PARTIAL');
      const sorted=pool.slice().sort((a,b)=>scores.get(b.n.id)-scores.get(a.n.id)||plan.order(a,b));
      sorted.forEach((x,i)=>{x.rr=sorted.length-i});
      trace.status='ok';
      trace.scores=sorted.map(x=>({id:x.n.id,score:scores.get(x.n.id)}));
      const best=sorted[0];
      if(best&&scores.get(best.n.id)>scores.get(sorted.at(-1).n.id))best.discovered=true;
    }catch(e){trace.status='fallback';trace.reason=e.code??'RR_UNAVAILABLE'}
    finally{signal?.removeEventListener('abort',cancel);cancel()}
  }
  const ordered=trace.status!=='ok' ? plan.rows : plan.rows.slice().sort((a,b)=>Number(!a.tier)-Number(!b.tier)===0?
    (b.rr??0)-(a.rr??0)||plan.order(a,b):a.tier-b.tier);
  return {ordered,trace,ms:now()-start};
}

const body=m=>String(m?.mes??m?.text??m?.content??'');
const visible=m=>m&&!m.is_hidden&&!m.hidden&&!m.is_system&&m.role!=='system'&&!m.streaming&&!m.isStreaming;
const speechCache = new WeakMap();
const speech=/“([^”\n]+)”|「([^」\n]+)」|『([^』\n]+)』|"([^"\n]+)"/gu;
function dateKey(s){
  const m=String(s??'').match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/u);
  return m?Date.UTC(+m[1],+m[2]-1,+m[3]):null;
}
function spans(m){
  const text=body(m);
  const cached = speechCache.get(m);
  if (cached?.text === text) return cached.spans;
  const blocked=[...text.matchAll(/<(thinking|think|analysis|script|style)\b[^>]*>[\s\S]*?<\/\1>/giu)].map(x=>[x.index,x.index+x[0].length]);
  const spans = [...text.matchAll(speech)].filter(x=>!blocked.some(([lo,hi])=>lo<=x.index&&x.index<hi)).map(x=>({text:x.slice(1).find(Boolean),start:x.index+1,end:x.index+x[0].length-1}));
  speechCache.set(m,{text,spans});
  return spans;
}
function* quoteFloors(node, limit) {
  const range = validFloorRange(node.c);
  if (!range || range[1] - range[0] < 256) {
    for (let i=node.floors.length-1; i>=0; i--) yield node.floors[i];
    return;
  }
  for (const floor of node.floors) if (floor > range[1] && floor < limit) yield floor;
  for (let floor=Math.min(limit-1,range[1]); floor>=range[0]; floor--) yield floor;
  for (const floor of node.floors) if (floor < range[0]) yield floor;
}

export function quoteBacktrack(graph,ordered,stage,query,live,clock,canonical,excludedTags=''){
  if(!quoteIntent(query)||!live?.length)return null;
  const explicit=stage.explicit;
  if(stage.ambiguous.length&&!explicit.size)return null;
  const rawQuotes=[...query.matchAll(speech)].map(x=>({full:x[0],text:x.slice(1).find(Boolean)??'',index:x.index}));
  const isQuestionQuote=qObj=>{
    if(quoteIntent(qObj.text)||/[?？]/.test(qObj.text))return true;
    const before=query.slice(Math.max(0,qObj.index-24),qObj.index);
    return /(?:我|自己).{0,16}(?:问|问道|说|说道|开口|追问|轻声|低声|叹道|笑道)[：:\s]*$/u.test(before)
      &&!/(?:说过|讲过|提过|答应过|说过一句|那句|原话是|台词是)[：:\s]*$/u.test(before);
  };
  const literalSpans=rawQuotes.filter(qObj=>!isQuestionQuote(qObj));
  let prompt=query;
  for(const qObj of literalSpans)prompt=prompt.replace(qObj.full,'');
  const who=[...explicit].filter(p=>foldName(prompt).includes(p)||[...graph.aliases].some(([k,v])=>v.size===1&&v.has(p)&&foldName(prompt).includes(k)));
  if(!who.length)who.push(...explicit);
  const otherToMe=/(?:你|他|她|对方|人家).{0,10}(?:跟|对|向|朝)我(?:说|讲|提|答应|承诺|立下)/u.test(prompt);
  const self=stage.player&&!otherToMe&&/(?:我(?:之前|上次|上回|当初|昨天|昨晚|前天|上周|以前|曾经|那次|那天)?(?:对.{0,8}|跟.{0,8}|向.{0,8})?说过|我(?:之前|上次|当初|昨天|上周)?(?:说的|讲的|答应的|承诺的|立下的|留下的)|what did i\b|my (?:exact )?words)/iu.test(prompt);
  const contextActors=who.slice();
  if(self)who.splice(0,who.length,stage.player);
  let date=dateKey(clock);
  if(date===null){
    for(let i=live.length-1;i>=Math.max(0,live.length-8)&&date===null;i--){
      if(visible(live[i]))date=dateKey(body(live[i]).slice(0,600));
    }
    if(date===null){
      for(const row of ordered){
        date=dateKey(row.n.c.temporal?.occurredAt??row.n.c.storyTime??row.n.c.time);
        if(date!==null)break;
      }
    }
  }
  const count=s=>Number(s)||({一:1,两:2,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10,one:1,two:2,three:3,four:4,five:5,six:6,seven:7})[s.toLowerCase()];
  const ago=prompt.match(/(\d+|[一两二三四五六七八九十]|one|two|three|four|five|six|seven)\s*(天前|周前|星期前|days? ago|weeks? ago)/iu);
  const offset=/前天|day before yesterday/i.test(prompt)?2:/昨晚|昨天|昨日|yesterday|last night/i.test(prompt)?1:ago?count(ago[1])*(/周|星期|week/i.test(ago[2])?7:1):null;
  const week=/上周|上星期|上个星期|last week/i.test(prompt);
  const startOfWeek=date===null?null:date-((new Date(date).getUTCDay()+6)%7+7)*86400000;
  const target=date===null?dateKey(prompt):week?startOfWeek:offset===null?dateKey(prompt):date-offset*86400000;
  let rangeRelaxed=false;
  const inRange=day=>rangeRelaxed||target===null||day!==null&&day>=target&&day<target+(week?7:1)*86400000;
  const nth=prompt.match(/(?:倒数第|往前第|前)(\d+|[一两二三四五六七八九十])次|(\d+)(?:st|nd|rd|th)\s+(?:most recent|to last|last|previous)/iu);
  const ordinal=/上上次|上一次之前|前一次的前一次|time before last|second (?:most recent|to last)/iu.test(prompt)?2:nth?count(nth[1]??nth[2]):0;
  let allowed=null;
  if(ordinal){
    const pair=[...new Set([...contextActors,...(stage.player&&contextActors.length<2?[stage.player]:[])])];
    if(pair.length===1&&stage.present?.size===2)for(const p of stage.present)if(!pair.includes(p))pair.push(p);
    if(pair.length!==2)return null;
    const timeline=graph.timelines.get(JSON.stringify(pair.slice().sort()))??[];
    const interactions=new Map();
    for(const n of timeline)if(n.type==='BEAT'&&n.floors.length&&n.floors.at(-1)<live.length-1){
      const participants=(n.c.participants??[]).map(p=>foldName(canonical(p)));
      if(pair.every(p=>participants.includes(p)))interactions.set(n.floors.join(','),n);
    }
    const interaction=[...interactions.values()].at(-ordinal);
    if(!interaction)return null;
    allowed=new Set(quoteFloors(interaction,live.length-1));
  }
  const literal=literalSpans.map(qObj=>qObj.text);
  const names=who.flatMap(p=>[p,...[...graph.aliases].filter(([,v])=>v.size===1&&v.has(p)).map(([k])=>k)]);
  const rows=new Map(), checked=new Set(),last=live.length-1;
  const custom=String(excludedTags).split(/[,，\s]+/u).filter(Boolean);
  function inspect(f,n,structured){
    const m=live[f];
    if(!visible(m)||f===last&&(m.is_user||m.role==='user')||f<0)return;
    if(allowed&&!allowed.has(f)||!inRange(dateKey(body(m).slice(0,500))??dateKey(n?.c.temporal?.occurredAt??n?.c.storyTime??n?.c.time)))return;
    const text=body(m),speaker=foldName(canonical(String(m.name??m.speaker??'')));
    if(!rows.has(f))rows.set(f,spans(m));
    const direct=who.includes(speaker)||who.includes(stage.player)&&(m.is_user||m.role==='user');
    const items=direct&&!(rows.get(f).length)&&!/[<>]/.test(text)?[{start:0,end:text.length,text}]:rows.get(f);
    for(const s of items.slice().reverse()){
      if(!s.text.trim()||literal.some(x=>!s.text.includes(x)))continue;
      if(custom.some(tag=>text.lastIndexOf('<'+tag,s.start)>text.lastIndexOf('</'+tag+'>',s.start)))continue;
      const context=foldName(text.slice(Math.max(0,s.start-52),s.start-1).split(/[。！？\n”」]/u).at(-1));
      const attributed=names.some(n=>context.includes(n))&&![...graph.aliases].some(([k,v])=>context.includes(k)&&v.size===1&&!who.includes([...v][0])&&!names.some(n=>n.includes(k)));
      const proof=(graph.spans.get(n?.ref)??[]).find(q=>q.text===s.text&&(!who.length||who.includes(foldName(canonical(q.speaker??'')))));
      if(structured&&!proof||who.length&&!direct&&!attributed&&!proof)continue;
      if(!who.length&&!literal.length&&!proof&&!target)continue;
      return {...s,floor:f,term:who.join('/'),speaker:proof?.speaker??(direct?speaker:who[0]),stage:proof?'structured':'raw',sourceRevision:m.version??m.swipe_id??m.swipeId??0,kind:'verbatim'};
    }
  }
  const requested=foldName(prompt.split(/的原话|的台词|说过什么|怎么说/u)[0]);
  if(literal.length===1&&requested){
    for(const [ref,quotes] of graph.spans){
      for(const q of quotes){
        if(q.text!==literal[0]||!q.speaker||foldName(canonical(q.speaker))!==foldName(canonical(requested)))continue;
        const n=graph.nodes.get(ref);
        for(const f of q.sourceFloors?.length?q.sourceFloors:quoteFloors(n,last)){
          const m=live[f],text=body(m),start=text.indexOf(q.text);
          if(start<0||!visible(m)||f>=last||!graph.dep.get(f)?.includes(n.ref))continue;
          if(allowed&&!allowed.has(f)||!inRange(dateKey(text.slice(0,500))??dateKey(n.c.temporal?.occurredAt)))continue;
          if(custom.some(tag=>text.lastIndexOf('<'+tag,start)>text.lastIndexOf('</'+tag+'>',start)))continue;
          if([...text.matchAll(/<(thinking|think|analysis|script|style)\b[^>]*>[\s\S]*?<\/\1>/giu)].some(z=>z.index<=start&&start<z.index+z[0].length))continue;
          return {text:q.text,start,end:start+q.text.length,floor:f,term:q.speaker,speaker:q.speaker,stage:'structured',sourceRevision:m.version??m.swipe_id??0,kind:'verbatim'};
        }
      }
    }
  }
  const latest=!!ordinal||week||/上次|刚才|之前|最后|last|recent/i.test(prompt);
  const rowsByTime=latest?ordered.slice().sort((a,b)=>b.n.last-a.n.last):ordered;
  let structured=null;
  for(const {n} of rowsByTime)if(graph.spans.has(n.ref))for(const f of quoteFloors(n,last)){
    const hit=inspect(f,n,true);if(!hit)continue;
    if(!latest)return hit;
    if(!structured||hit.floor>structured.floor)structured=hit;
  }
  if(!latest)for(const {n,tier} of rowsByTime)if(tier<3)for(const f of quoteFloors(n,last)){
    if(checked.has(f))continue;
    const hit=inspect(f,n,false);if(hit)return hit;checked.add(f);
  }
  for(let f=last;f>=0;f--)if(!checked.has(f)){
    if(structured&&f<=structured.floor)return structured;
    if(allowed&&!allowed.has(f))continue;
    const n=graph.nodes.get(graph.dep.get(f)?.find(k=>k.startsWith('BEAT:')));
    const hit=inspect(f,n,false);if(hit)return hit;
  }
  if(structured)return structured;
  if(week&&who.length&&!rangeRelaxed){
    rangeRelaxed=true;
    for(const {n} of rowsByTime)if(graph.spans.has(n.ref))for(const f of quoteFloors(n,last)){
      const hit=inspect(f,n,true);if(hit)return hit;
    }
    for(let f=last;f>=0;f--){
      if(allowed&&!allowed.has(f))continue;
      const n=graph.nodes.get(graph.dep.get(f)?.find(k=>k.startsWith('BEAT:')));
      const hit=inspect(f,n,false);if(hit)return hit;
    }
  }
  return null;
}
export function lineage(g,selected){
  const out=[],seen=new Set();
  const add=(ids,x,root,type)=>{
    if(ids.length<2||seen.has(root))return;
    seen.add(root);
    const interior=ids.slice(1,-1);
    const pivot=interior.includes(x.n.id)?x.n.id:interior.at(-1)??x.n.id;
    out.push({seed:ids[0],pivot,payoff:ids.at(-1),trigger:x.n.id,root,type});
  };
  for(const x of selected){
    add((g.members.get(x.root)??[]).filter(id=>g.nodes.has('BEAT:'+id)),x,x.root,'revision');
    for(const edge of g.edges.get(x.n.ref)??[])if(edge.rel==='LINK'){
      const beats=(g.post.get('l'+edge.to.slice(9))??[]).map(k=>g.nodes.get(k)).filter(n=>n.type==='BEAT').sort((a,b)=>a.last-b.last);
      add(beats.map(n=>n.id),x,edge.to,'arc');
    }
  }
  return out;
}
export function liveChanges(live,scene,through,topics,settings){
  if(!live?.length||!scene||settings.narrativeExtraction||settings.excludedTags?.length)return;
  const floor=live.length-2,m=live[floor];
  if(floor<=through||!visible(m)||m.is_user||m.role==='user')return;
  const raw=body(m);
  const suffix=scene.split('\u2029')[0].replace(/\s+/gu,' ');
  const main = raw.split(/【平行线[｜|]/u)[0].replace(/<((?:[a-z0-9]+[_-])?parallel(?:_line)?|summary|thinking|think|analysis|reasoning|thought|ooc|options|action_choices|pending_threads|UpdateVariable|JSONPatch|status_bar|mainline_status|(?:[a-z0-9]+[_-])+(?:hud|status|director|recap|check|plan|note|report|mind|options|quest|tone|typesetting_spec|physiology|weather|battle_[a-z0-9_]+|rpg_[a-z0-9_]+|b\d+_hit|think(?:ing)?))\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu,' ');
  const clauses=suffix.split(/(?<=[。！？；!?」”])\s*/u).map(s=>s.trim()).filter(s=>s.length>=8&&s.length<=180&&main.includes(s)&&!/[<>|｜]/.test(s));
  const transitions=/刚|仍|尚|只剩|已经|却|忽然|不再|正要|准备|刚才|与此同时|此时|正在|刚刚|还没|暂时|突然|还在|等着|停下|答应|决定|变化|发现|响起|靠近|抬起|移到|离开|打算|打开|收起|落在|刚好|此刻|正好|始终|突然间|还未|now |still |just |waiting|no longer/iu;
  const picked=[];
  let left=360;
  for(let i=clauses.length-1;i>=0;i--){
    const s=clauses[i];
    if(s.length>left||picked.includes(s)||!transitions.test(s)&&!topics.some(t=>t.length>=2&&s.includes(t)))continue;
    picked.unshift(s);left-=s.length;
  }
  if(picked.length)return {floor,term:'上段末尾，按各人当时所见',text:picked.join(' … '),kind:'scene_delta'};
}

export function microEvidence(live,query,people,graph,topics=[],scene=''){
  if(!live?.length)return [];
  const focus=facets(query),evidence=[],seen=new Set(),kinds=['pledge','transfer','preference','keepsake','debt'];
  const domains=['meal','drink','exchange','travel','music'];
  const words=topics.length?topics:foldName(query).match(/[a-z]{4,}|[\p{Script=Han}]{2,6}/gu)??[];
  const relevant = focus.some(kind => kinds.includes(kind) || domains.includes(kind));
  if (!relevant && !words.length) return [];
  const candidates=new Set();
  for(let i=live.length-2;i>=Math.max(0,live.length-18);i--)candidates.add(i);
  for(const k of kinds)for(const ref of graph?.post.get('a'+k)??[]){
    const n=graph.nodes.get(ref);
    if(n.type==='BEAT'&&(n.people.some(p=>people.has(p))||words.some(w=>n.body.includes(w))||n.actions.some(a=>focus.includes(a))))
      for(const f of n.floors)candidates.add(f);
  }
  for(const f of [...candidates].sort((a,b)=>b-a)){
    const m=live[f];if(!visible(m)||f>=live.length-1)continue;
    const player=m.is_user||m.role==='user',raw=body(m);
    if (!relevant && !words.some(word => raw.includes(word))) continue;
    let lines=spans(m);
    if(!lines.length&&!/[<>]/.test(raw)&&raw.length<=400)lines=[{text:raw,start:0,end:raw.length}];
    for(const line of lines){
      const text = line.text.trim();
      if (!text || text.length>400 || /[?？]/u.test(text) || seen.has(text)) continue;
      const kind = line.kind ??= microKind(text);
      if (!kind || scene.includes(text)) continue;
      if (!relevant && !words.some(word => (line.folded ??= foldName(text)).includes(word))) continue;
      const before=foldName(raw.slice(Math.max(0,line.start-48),line.start).split(/[。！？\n”」]/u).at(-1));
      const names=new Set();
      for(const [{p}] of scanPeople(graph,before))names.add(p);
      const named = names.size===1 ? names.values().next().value : null;
      const attribution = named && before.slice(before.lastIndexOf(named)+named.length);
      const addressed = named && /(?:对|朝|向|问|看着|望着|告诉|冲着|跟)$/u.test(before.slice(0,before.lastIndexOf(named)));
      const speaker = player ? m.name || '玩家' : named && !addressed && attribution.length<=12 ? named : null;
      if(!speaker||names.size>1)continue;
      const subject=foldName(speaker),content=line.folded ??= foldName(text),match=words.some(w=>w.length>1&&!people.has(w)&&content.includes(w));
      if(!player&&people.size&&!people.has(subject)&&![...people].some(p=>content.includes(p)))continue;
      const acts = line.acts ??= facets(text);
      const domain=acts.some(a=>domains.includes(a)&&focus.includes(a));
      if(!domain&&!match&&!focus.includes(kind))continue;
      if (!domain && !match && (f < live.length - 3 || !people.has(subject))) continue;
      if (kind === 'keepsake' && !domain && !focus.includes(kind) && !words.some(word => word.length > 2 && content.includes(word))) continue;
      if(!domain&&!focus.includes(kind)&&kind!=='preference'&&kind!=='keepsake'&&
        !words.some(w=>w.length>2&&content.includes(w)&&!graph?.aliases.has(w)))continue;
      if(!player&&!match&&(!people.has(subject)||!focus.some(a=>acts.includes(a))))continue;
      if(graph&&!match&&!acts.some(k=>domains.includes(k)&&focus.includes(k))&&
        !(people.size&&[...people].some(p=>content.includes(p)||subject===p)))continue;
      seen.add(text);evidence.push({start:line.start,end:line.end,text:line.text,floor:f,speaker,term:speaker+' · '+({pledge:'约定',preference:'喜好',keepsake:'信物',debt:'欠下的事',transfer:'转交'})[kind],kind:player?'player_source':'npc_source'});
      if(evidence.length>=2)return evidence;
    }
  }
  return evidence;
}
