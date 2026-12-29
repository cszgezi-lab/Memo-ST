import { addressStem, addressedSurnames, personLexicon, sanitizePersonName } from './product-dictionary.js';
import { foldName } from './persona-identity.js';
import { sourceFloors, FloorDependencies } from './product-narrative.js';

const acts = {
  pledge:/约定|承诺|答应|说好|发誓|保证|拉钩|欠我|许诺|食言|爽约|失约|放鸽子|说话不算|promise|pledge|vow|swore|undertook|committed to|guarantee|我会|下次一定|下回给/i,
  breach:/食言|爽约|失约|放鸽子|说话不算|没来|未赴|未能履行|没兑现|背约|reneg|breach|broke|defaulted|no.show|(?:break|broke|breaking|back on)\s+(?:(?:my|your|his|her|our|their)\s+)?(?:word|vow|promise|commitment)\b/i,
  transfer:/赠|交给|送给|归还|转交|递给|给了|送的|gift|gave|handed/i,
  keepsake:/信物|遗物|纪念|定情|护身符|随身|贴身|珍藏|留念|keepsake|memento/i,
  preference:/最爱|偏爱|喜欢|不爱吃|讨厌|忌口|不喜欢|爱吃|口味|偏好|过敏|吃不惯|喝不惯|不碰|不加糖|favorite|prefer|dislike|allergic|can.t stand/i,
  secret:/隐瞒|秘密|瞒着|没告诉|不知情|蒙在鼓里|不让.*知道|保密|conceal|secret|unaware/i,
  reveal:/暴露|告知|揭穿|说破|挑明|坦白|得知|摊牌|公开|真相|reveal|confess/i,
  debt:/人情|欠|还债|报恩|偿还|debt|owed/i,
  rescue:/救下|救了|救命|脱险|搭救|解围|恩人|rescue|saved/i,
  return:/重逢|再见面|回来|归来|返回|久别|reunion|returned/i,
  leave:/离开|离去|告别|分开|出发|depart|farewell/i,
  refusal:/拒绝|回绝|不肯|没同意|refus|declin/i,
  identity:/真名|身份|化名|别名|马甲|本名|alias|real name/i,
  injury:/受伤|负伤|伤口|流血|injur|wound/i,
  walk:/散步|散心|漫步|溜达|走走|牵手|牵着|同行|一同走|stroll|walk(?:ed|ing)?\b/i,
  pact:/约定|约法|拉钩|说好|答应|承诺|规则|条件|誓言|协议|promise|pact/i,
  training:/修行|学习|训练|传功|练习|教会|修炼|拜师|学会|teach|train|learn/i,
  meal:/餐|早餐|午饭|晚饭|点菜|菜单|吃饭|dinner|lunch|menu|order food/i,
  drink:/咖啡|茶|饮料|喝|酒|coffee|tea\b|drink/i,
  exchange:/礼物|纪念品|饰品|首饰|项链|手链|佩戴|gift|jewelry|necklace/i,
  test:/测试|检测|实测|鉴定|测验|测定|检查|测出|检验|检测仪|assess|examine|testing/i,
  travel:/约车|接送|接应|班车|旅途|旅行|出行|乘车|订票|旅游|travel|trip|ride/i,
  music:/弹奏|演奏|乐谱|琴|合奏|四手联弹|乐器|音乐|曲子|violin|piano|instrument/i,
  threat:/威胁|恐吓|警告|要挟|threat|warned/i,
  betrayal:/背叛|出卖|叛变|反目|betray/i
};
const actionNames = Object.keys(acts);
const microKinds = ['pledge','transfer','preference','keepsake','debt'];
const microPattern = new RegExp(microKinds.map(kind=>acts[kind].source).join('|'),'i');
export function microKind(text) {
  return microPattern.test(text) ? microKinds.find(kind=>acts[kind].test(text)) : '';
}
export const facets = (text, names=actionNames) => names.filter(name => acts[name].test(text));
const continuitySignal = /拒绝|不能|不许|不准|不再|底线|界限|前提|条件|例外|限于|掩护|假扮|伪装|化名|保密|隐瞒|谎称|以为|借口|约定|承诺|答应|相比|比起|不如|超过|差距|高于|低于|原先|改变|改口|暂称|原本|一度|放下|减少|级别|等级|[a-z]级|从此|改为|变成|变为|升至|提升|晋升|降至|突破|恢复|耗尽|解除|取消|失去|受伤|boundary|forbid|refus|undercover|disguis|pledge|promis|compar|than\b|became|changed|promoted|no longer/iu;

export function continuityBeat(node) {
  return Number(node.c.salience) >= 3 || node.actions.some(action=>['refusal','pledge','pact','breach','transfer','identity','secret'].includes(action)) || node.c.continuity?.length > 0 || continuitySignal.test(node.body);
}

export const quoteIntent = text => /原话|原文|逐字|一字不差|怎么说|说过什么|说了什么|说的什么|哪句话|台词|复述|what did .*say|my (?:exact )?words|verbatim|quote/i.test(text);
const intents={
  obligation:['pledge','debt','breach'],
  possession:['transfer','keepsake'],
  disclosure:['secret','reveal','identity'],
  separation:['return','leave'],
  allegiance:['rescue','betrayal','threat']
};
const intentKeys=actions=>Object.keys(intents).filter(k=>intents[k].some(a=>actions.includes(a)));
export const pairKey = (a,b) => JSON.stringify([a,b].sort());
const uniq = xs => [...new Set(xs.filter(Boolean))];
const list = x => Array.isArray(x)?x:x==null?[]:[x];
const push = (m,k,x) => {let a=m.get(k);if (!a) m.set(k,a=[]);a.push(x)};
const kind = {knowledge:'REFERENCE',events:'BEAT',commitmentChanges:'ARC_OPEN',relationshipChanges:'RELATION',entityFactChanges:'FACT',awarenessChanges:'EPI_BOUND',personaChanges:'PERSON'};
const textOf = c => [c.title,c.threadTitle,c.location,c.content,c.description,c.value,c.field,c.origin_text,c.immutable_anchor?.origin_text,c.mutable_progress?.delta,...list(c.searchCues),...list(c.tags)].filter(x=>typeof x==='string').join(' ');
function terms(text) {
  const words = new Set();
  for (const word of text.match(/[\p{Script=Han}]{2,}|[a-z0-9_-]{2,}/giu) ?? []) {
    words.add(word);
    if (word.length>2 && /^\p{Script=Han}/u.test(word)) {
      for (let offset=0;offset+1<word.length;offset++) words.add(word.slice(offset,offset+2));
    }
  }
  return [...words];
}
const segmenter=typeof Intl.Segmenter==='function'?new Intl.Segmenter('zh',{granularity:'word'}):null;
const functional=/^(?:什么|怎么|因为|为何|那个|这个|然后|一下|刚才|有没有|其他|晚上|东西|动作|准备|一边|开始|几次|先前|发现|确认|需要|之后|情况|现在|一起|直接|还有|因为|拿出|原来|清楚|先生|小姐|继续|安排|给我|一天|两人|一位|告诉|问题|走过|第二天|知道|出现|通过|东西|早上|已经|有人|信息|最后|真的|向前|应该|当时|什么|必要|时候|对方|回来|朋友|接下来|发给|一些|其实|看到|之前|过去|实在|最新|当初|那些|所有|现场|里面|出来|表示|这样|一个|后来|拿到|接受|立刻|一份|听到|带来|可能|找到|要求|为了|重新|商量|事情|时候|这些|那天|身上|打开|想法|the|and|what|how|did|say|last|time|from|with|there|said|before|after)$/iu;
const norm = v => foldName(String(v??''));
export function traitForms(value){
  const s=norm(value).replace(/(?:头发|发丝|秀发|毛发|毛毛|毛)/gu,'发').replace(/眼睛|眼眸|眸子|眼珠|眸|眼/gu,'瞳')
    .replace(/(?:穿着|身穿|一袭|戴着|色的|色|小小)/gu,'').replace(/(?:小)?(?:大夫|医师)/gu,'医生').replace(/(?:护工小姐|白衣天使)/gu,'护士')
    .replace(/眼镜娘|眼镜仔|眼镜妹|眼镜哥/gu,'眼镜').replace(/(?:校服妹|校服仔)/gu,'校服');
  const forms=[];
  for(const m of s.matchAll(/(银白|漆黑|淡金|金|银|红|紫|棕|白|粉|蓝|黑|灰|绿)(长|短|卷|直)?(发|瞳|马尾|斗篷|裙子?|外套|披风|校服|大衣|眼镜)|眼镜|校服|医生|护士|老师|队长|警官|店长|侍女|女仆|骑士/gu)){
    forms.push(m[0]);
    if(m[1])forms.push(m[1].slice(-1)+m[3].replace('裙子','裙'));
  }
  return uniq(forms);
}
function traitsOf(c) {
  const labels=list(c.traits??c.trait).flatMap(t=>typeof t==='string'?[t]:list(t?.forms));
  if(/外貌|特征|绰号|称呼|外号|trait|appearance|形象|别名|别称|发色|瞳色|衣着|穿着|长相|职业|身份|定位|角色|role|occupation/i.test(c.field??c.label??'')){
    const value=String(c.value??c.to??'');
    labels.push(value);
    for(const m of value.matchAll(/[“「『"]([^”」』"\n]{2,24})[”」』"]|(?:银白|漆黑|淡金|金|银|红|紫|棕|白|粉|蓝|黑|灰|绿)(?:色)?(?:长|短|卷|直)?(?:发|瞳|眼睛|马尾|斗篷|裙子|外套|披风|头发)/gu))labels.push(m[1]??m[0]);
  }
  return uniq(labels.filter(t=>typeof t==='string').flatMap(t=>[t,...traitForms(t),...t.split(/[,，、；;。]/u)]).map(norm)).filter(t=>t.length>=2&&t.length<=24);
}
export function materialize(cards,events,beats,open,lexicon,canonical) {
  const resolved = personLexicon(lexicon);
  const aliasesByName = new Map(), surnames = new Map();
  for (const entry of resolved.entries ?? []) {
    if (entry.disabled || entry.kind !== '人物') continue;
    const name = norm(entry.name);
    if (/^\p{Script=Han}{2,}$/u.test(name)) {
      const initial = name[0];
      if (!surnames.has(initial)) surnames.set(initial,new Set());
      surnames.get(initial).add(name);
    }
    for (const form of [name,...list(entry.aliases)]) {
      const spelling = norm(form);
      if (entry.ambiguous?.some(alias=>norm(alias)===spelling)) continue;
      aliasesByName.set(spelling,aliasesByName.has(spelling) && aliasesByName.get(spelling)!==name ? null : name);
    }
  }
  const resolvePerson = value => {
    const cleaned = typeof value === 'string' ? (sanitizePersonName(value) || value.split('\n')[0].trim()) : value;
    const key = norm(cleaned);
    if (!key) return '';
    if (aliasesByName.has(key)) return aliasesByName.get(key) ?? key;
    const stem = addressStem(cleaned);
    if (stem !== key && surnames.get(stem)?.size === 1) return surnames.get(stem).values().next().value;
    return aliasesByName.get(stem) ?? norm(canonical(cleaned));
  };
  const identities=new Map();
  const identify=v=>{
    if(!identities.has(v))identities.set(v,resolvePerson(v));
    return identities.get(v);
  };
  const arcs = [], searchableNodes = [];
  const validity=new Map(),nodes=new Map(), edges=new Map(), dep=new FloorDependencies(), post=new Map(), members=new Map(), roots=new Map(), aliases=new Map(), traits=new Map(), timelines=new Map(), spans=new Map();
  function link(a,rel,b){push(edges,a,{rel,to:b})}
  function index(key,id){push(post,key,id)}
  function add(type,id,c){
    const ref=type+':'+id;
    if(nodes.has(ref))return ref;
    const floors = c.dependencyFloors ?? sourceFloors(c);
    const participants=new Set(list(c.participants).filter(v=>typeof v==='string'&&v.length<=100).map(identify));
    const people=uniq([...participants,...[...list(c.subjects),...list(c.pair),c.subject,c.who,c.actor,c.person,c.entity,...(type==='RELATION'?[c.from,c.to]:[])].filter(v=>typeof v==='string'&&v.length<=100).map(identify)]);
    const searchable=type==='BEAT'||type==='ARC_OPEN';
    const text=searchable?textOf(c):'',body=norm(text),actions=searchable?facets(text):[];
    const objects=searchable?uniq([...list(c.objects),c.object,...list(c.searchCues),...Array.from(text.matchAll(/《([^》]+)》/gu),x=>x[1])].map(v=>typeof v==='string'?norm(v):'')).filter(x=>!people.includes(x)):[];
    const n={ref,type,id,c,part:[...participants],people,objects,body,actions,floors,last:c.last??floors.at(-1)??c.floorRange?.[1]??-1};
    nodes.set(ref,n);
    if (type==='ARC_OPEN') arcs.push(n);
    else if (type==='BEAT' || type==='REFERENCE') searchableNodes.push(n);
    dep.index(c, ref, floors);
    for(const p of people){
      index('p'+p,ref);
      link(ref,participants.has(p)?'PARTICIPATES':'MENTIONS','PERSON:'+p);
      if(searchable||type==='RELATION')for(const b of people)if(b>p){
        const k=pairKey(p,b);index('b'+k,ref);
        if(type==='RELATION'||type==='BEAT')push(timelines,k,n);
      }
    }
    for(const o of objects){index('o'+o,ref);link(ref,'REFERS_TO','OBJECT:'+o)}
    if(actions.length)for(const k of intentKeys(actions))index('i'+k,ref);
    for(const a of actions)index('a'+a,ref);
    if(type==='REFERENCE'&&c.keywordEnabled!==false){
      n.body=norm(c.description??c.text);
      const keys=uniq([...list(c.entities),...list(c.tags),c.documentName].map(t=>norm(typeof t==='string'?t:t?.name))).filter(k=>k.length>1);
      for(const k of keys)index('t'+k,ref);
    }
    if(type==='BEAT')for(const k of terms(norm([c.title,...list(c.searchCues)].join(' '))))index('t'+k,ref);
    if(searchable)for(const who of list(c.knownBy))if(typeof who==='string')link(ref,'KNOWS','PERSON:'+identify(who));
    for(const a of uniq([...list(c.thread_ids),c.thread_id])){index('l'+a,ref);link(ref,'LINK','ARC_OPEN:'+a)}
    for(const q of [...list(c.keyDialogues),...list(c.focusDialogues)]){
      const v=typeof q==='string'?{text:q}:q;
      if(v?.text){push(spans,ref,v);index('q'+norm(v.speaker),ref)}
    }
    if(c.updatesEventId)link(ref,'UPDATES','BEAT:'+c.updatesEventId);
    if(type==='FACT'||type==='PERSON'){
      const labels=traitsOf(c);
      for(const p of people){
        if(!labels.length)continue;
        const row={p,from:c.validFrom??n.last,to:c.validUntil??Infinity,field:c.field,ref};
        if(c.field)push(validity,JSON.stringify([p,c.field]),row);
        for(const t of labels)push(traits,t,row);
      }
    }
    return ref;
  }
  for(const entry of resolved.entries??[])if(!entry.disabled&&entry.kind==='人物'){
    const name=norm(entry.name);
    const parts=/^\p{Script=Han}+$/u.test(name)?[]:String(entry.name).split(/[-_ ·・•]/u).filter(p=>p.length>=2&&!entry.ambiguous?.some(x=>norm(x)===norm(p)));
    for(const a of [name,...list(entry.aliases),...parts]){
      const k=norm(a);if(k.length<2)continue;
      if(!aliases.has(k))aliases.set(k,new Set());
      aliases.get(k).add(name);
    }
  }
  for(const e of events){
    const root=e.id;
    for(const id of e.memberIds??[e.id]){roots.set(id,root);push(members,root,id);link('BEAT:'+id,'MEMBER_OF','EVENT:'+root)}
  }
  const deltas=[];
  function indexBeat(b){
    const id=b.id;
    if(!roots.has(id)){
      const root=b.timelineId??b.eventKey??id;
      roots.set(id,root);push(members,root,id);link('BEAT:'+id,'MEMBER_OF','EVENT:'+root);
    }
    deltas.push(b);add('BEAT',id,b);
  }
  if(typeof beats==='function')beats(indexBeat);
  else for(const b of beats)indexBeat(b);
  for(const c of cards)if(!['events','commitmentChanges'].includes(c.category))add(kind[c.category]??'DIY',c.id,c);
  for(const a of open)add('ARC_OPEN',a.id,a);
  for(const series of validity.values()){
    series.sort((a,b)=>b.from-a.from);
    let until=Infinity,prev=Infinity;
    for(const row of series){
      if(row.from<prev){until=prev;prev=row.from}
      row.to=Math.min(row.to,until);
    }
  }
  for(const a of timelines.values())a.sort((x,y)=>x.last-y.last||String(x.id).localeCompare(String(y.id)));
  return {nodes,surnames,arcs,searchableNodes,edges,dep,post,members,roots,aliases,traits,timelines,spans,deltas,resolvePerson};
}

function presenceMatcher(aliases) {
  const buckets = new Map();
  let order = 0;
  for (const [key,owners] of aliases) {
    if (owners.size !== 1) continue;
    const prefix = key.charCodeAt(0)*65536 + key.charCodeAt(1);
    if (!buckets.has(prefix)) buckets.set(prefix,[]);
    buckets.get(prefix).push({key,p:owners.values().next().value,order:order++});
  }
  return line => {
    const hits = new Map();
    for (let pos=0; pos+1<line.length; pos++) {
      const bucket = buckets.get(line.charCodeAt(pos)*65536 + line.charCodeAt(pos+1));
      if (!bucket) continue;
      for (const entry of bucket) if (line.startsWith(entry.key,pos)) hits.set(entry,pos);
    }
    return [...hits].sort(([a],[b])=>a.order-b.order);
  };
}

export function scanPeople(graph,text) {
  if (!graph?.aliases) return [];
  const match = graph.scanAliases ??= presenceMatcher(graph.aliases);
  return match(text);
}

export function track(g,q,live,active,present,casual,player,now){
  if (player) player = g.resolvePerson?.(player) ?? norm(player);
  const text=norm(quoteIntent(q)?q.replace(/“[^”]*”|「[^」]*」/gu,''):q), explicit=new Set(), ambiguous=[], soft=[], runs=[], last=new Map(), prior=new Map();
  const history=(live??[]).slice(-65,-1);
  const full=new Set();
  for(const owners of g.aliases.values())for(const n of owners)if(text.includes(n))full.add(n);
  for(const [key,owners] of g.aliases){
    if(!text.includes(key))continue;
    const exact=[...owners].filter(p=>full.has(p));
    const choice=exact.length?exact:[...owners];
    if(choice.length===1)explicit.add(choice[0]);
    else ambiguous.push({name:key,owners:choice});
  }
  for (const address of addressedSurnames(text)) {
    const owners = g.surnames?.get(addressStem(address));
    if (!owners || g.aliases.has(address) || [...full].some(name=>text.includes(name + address.slice(1)))) continue;
    if (owners.size === 1) explicit.add(owners.values().next().value);
    else if (![...owners].some(name => full.has(name))) ambiguous.push({name:address,owners:[...owners]});
  }
  const beforeCollision=new Set(present);
  for (const collision of ambiguous) {
    for (const owner of collision.owners) {
      if (!explicit.has(owner) && !present.has(owner) && owner !== player) active.delete(owner);
    }
  }
  for(let i=0;i<history.length;i++){
    const m=history[i];if(!m||m.is_system||m.is_hidden||m.hidden||m.role==='system')continue;
    const source = String(m.mes ?? m.text ?? m.content ?? '');
    const cache = g.presence ??= new WeakMap();
    let signals = cache.get(m);
    if (!signals || signals.source !== source) {
      const mentions = [];
      const raw=source.split(/\u2029|【平行线[｜|]/u)[0].replace(/<((?:[a-z0-9]+[_-])?parallel(?:_line)?|summary|status_bar|mainline_status|options|ooc|pending_threads|action_choices|UpdateVariable|JSONPatch|think|thinking|reasoning|(?:[a-z0-9]+[_-])+(?:hud|status|director|recap|check|plan|note|report|mind|options|quest|tone|typesetting_spec|physiology|weather|battle_[a-z0-9_]+|rpg_[a-z0-9_]+|b\d+_hit|think(?:ing)?))\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu,' ').replace(/<[^>]+>|“[^”]*”|「[^」]*」|"[^"]*"/gu,'');
      const reset = /转场|场景切换|场景转换|scene break/i.test(raw);
      const line=norm(raw);
      for (const [{key,p},pos] of scanPeople(g,line)) {
        if(/提起|听说|想起|回忆|关于|来信/.test(line.slice(Math.max(0,pos-6),pos)))continue;
        const exited = /离开|走远|不在场|离去|没来/.test(line.slice(pos+key.length,pos+key.length+8));
        mentions.push({p,exited});
      }
      signals = {source,mentions,reset};
      cache.set(m,signals);
    }
    if (signals.reset) {last.clear();prior.clear()}
    for (const {p,exited} of signals.mentions) {
      if (casual.has(p) || p===player) continue;
      if (exited) {last.delete(p);continue}
      const prev=prior.get(p);
      if(prev!=null&&prev<i)runs.push(i-prev);
      last.set(p,i);prior.set(p,i);
    }
  }
  const liveScores=new Set([...last].filter(([,i])=>!runs.length||runs.some(x=>x>=history.length-1-i)).map(([p])=>p));
  const forms=new Set(traitForms(text));
  for(const [k,rows] of g.traits){
    if(!text.includes(k)&&!forms.has(k))continue;
    const valid=rows.filter(r=>r.from<=now&&now<r.to&&(liveScores.has(r.p)||present.has(r.p)||explicit.has(r.p)||beforeCollision.has(r.p)&&!g.aliases.has(k)&&text===k));
    const owners=uniq(valid.map(r=>r.p));
    if(owners.length===1){explicit.add(owners[0]);soft.push(k)}
    else if(owners.length>1)ambiguous.push({name:k,owners});
  }
  const scores=[...last].map(([p,i])=>{
    const gap=history.length-1-i;
    return {p,gap,survival:runs.length?runs.filter(x=>x>=gap).length/runs.length:1/(1+gap)};
  }).filter(x=>x.survival>0).sort((a,b)=>b.survival-a.survival||a.gap-b.gap);
  for(const p of explicit)if(!casual.has(p))active.add(p);
  if(!explicit.size&&/他|她|那位|\b(s?he|they)\b/i.test(q)){
    const pool=[...present].filter(p=>p!==player);
    const nearby=scores.filter(x=>x.p!==player);
    const owners=pool.length?pool:nearby.filter(x=>x.gap===nearby[0]?.gap).map(x=>x.p);
    if(owners.length===1){explicit.add(owners[0]);active.add(owners[0])}
    else if(owners.length>1)ambiguous.push({name:'pronoun',owners});
  }
  return {explicit,soft,ambiguous,scores,player,present};
}

export function canStageKnow(node, graph, present, player) {
  const known = list(node.c.knownBy).filter(x => typeof x === 'string' && x.trim());
  if (!known.length || known.some(x => /^(?:公开|全员|众人|在场众人|所有人|大家)$/u.test(x.trim()))) return true;
  const actor = name => name.trim() === '玩家' && player ? player : graph.resolvePerson(name.trim());
  const readers = new Set(known.map(actor));
  for (const person of present) if (!readers.has(actor(person))) return false;
  if (player && !/^(?:user|player|narrator|玩家|用户|我|主角|旁白)$/iu.test(player)) return readers.has(actor(player));
  return present.size > 0 || readers.has(player || '玩家');
}

function detectSceneEcho(graph, latestTurn, blocked, presentOnStage, player, liveStart, hotCut, archivedThreads = []) {
  const echoed = new Map();
  if (!latestTurn || !presentOnStage?.size) return echoed;
  const playerPlaceholder = /^(?:玩家|用户|我|主角|旁白|user|player|narrator)$/iu;
  const glue = /[的了着过得是在有把被给对向从和与跟让叫替于之以而及或但也都被就还又再才只很太最这那我你他她它谁怎哪么呢吗吧啊呀哦嗯嘛哈别没不笑说看想走停站坐听问答道]/u;
  const rawWords = segmenter
    ? [...segmenter.segment(latestTurn)].filter(x => x.isWordLike).map(x => norm(x.segment))
    : terms(latestTurn);
  const candidateWords = uniq([
    ...rawWords.filter(w => w.length >= 2),
    ...(latestTurn.match(/[\p{Script=Han}]{2,8}/gu) ?? []).flatMap(run => {
      const out = [];
      for (let len = 3; len <= Math.min(5, run.length); len++) {
        for (let i = 0; i + len <= run.length; i++) out.push(run.slice(i, i + len));
      }
      return out;
    }),
  ]).filter(w => w.length >= 2 && !blocked.has(w) && !functional.test(w) && !graph.aliases.has(w) && !(w.length === 2 && glue.test(w)));

  const stageBeats = [];
  const seenRefs = new Set();
  for (const p of presentOnStage) {
    if (!p || p === player || playerPlaceholder.test(p)) continue;
    for (const ref of graph.post.get('p' + p) ?? []) {
      if (seenRefs.has(ref)) continue;
      seenRefs.add(ref);
      const bn = graph.nodes.get(ref);
      if (bn?.type === 'BEAT' && bn.last >= 0 && bn.last < liveStart && bn.part.includes(p)) stageBeats.push(bn);
    }
  }
  if (!stageBeats.length) return echoed;

  const maxRareDf = Math.max(3, Math.ceil(Math.sqrt(Math.max(1, graph.deltas.length))));
  const dfCache = new Map();
  const bodyDf = word => {
    if (dfCache.has(word)) return dfCache.get(word);
    let count = 0;
    for (const n of graph.searchableNodes) {
      if (n.type === 'BEAT' && n.body.includes(word) && ++count > maxRareDf) break;
    }
    dfCache.set(word, count);
    return count;
  };
  const genericNarrative = /^(?:忽然|轻轻|缓缓|微微|低声|轻声|随后|接着|转身|抬头|低头|停住|停下|看着|望着|站在|坐在|走在)|(?:[上下里外中旁前后面边处时后间]|起来|下来|出来|进去|过来|过去|一下|一点|片刻|脚步|身影|目光|眼神|神色|语气|声音|笑容|笑意)$/u;
  const rareWords = candidateWords.filter(w => {
    if (genericNarrative.test(w)) return false;
    if (graph.post.has('o' + w) || graph.post.has('t' + w)) return bodyDf(w) <= maxRareDf;
    if (w.length < 3 || glue.test(w[0]) || glue.test(w.at(-1))) return false;
    const df = bodyDf(w);
    return df >= 1 && df <= maxRareDf;
  });

  const echoedClosedThreadIds = new Set();
  const echoedClosedTitles = [];
  if (Array.isArray(archivedThreads) && archivedThreads.length) {
    for (const arc of archivedThreads) {
      if (!arc) continue;
      const arcParts = list(arc.participants).map(p => graph.resolvePerson(p));
      if (!arcParts.some(p => p !== player && presentOnStage.has(p))) continue;
      const arcTitle = norm(arc.threadTitle || arc.title || '');
      const arcBlob = norm([arcTitle, arc.immutable_anchor?.origin_text, arc.mutable_progress?.delta, arc.content].filter(Boolean).join(' '));
      const titleHit = arcTitle.length >= 3 && latestTurn.includes(arcTitle);
      const wordHit = rareWords.some(w => arcBlob.includes(w));
      if (!titleHit && !wordHit) continue;
      if (!canStageKnow({ c: arc }, graph, presentOnStage, player)) continue;
      if (arc.thread_id) echoedClosedThreadIds.add(arc.thread_id);
      if (arc.id) echoedClosedThreadIds.add(arc.id);
      if (arcTitle.length >= 3) echoedClosedTitles.push({ title: arcTitle, parts: arcParts });
    }
  }

  for (const bn of stageBeats) {
    let score = 0;
    const titleKey = norm(bn.c.title || '');
    if (titleKey.length >= 3 && latestTurn.includes(titleKey)) score += 4;
    const locKey = norm(bn.c.location || '');
    if (locKey.length >= 2 && !blocked.has(locKey) && !functional.test(locKey) && bn.last < hotCut && latestTurn.includes(locKey)) score += 2;
    for (const obj of bn.objects) {
      if (obj.length >= 2 && !blocked.has(obj) && !functional.test(obj) && latestTurn.includes(obj)) score += 3;
    }
    let rareHits = 0;
    for (const w of rareWords) {
      if (!bn.body.includes(w)) continue;
      rareHits++;
      score += w.length >= 3 ? 3 : 2;
      if (rareHits >= 3) break;
    }
    if (echoedClosedThreadIds.size && list(bn.c.thread_ids).some(id => echoedClosedThreadIds.has(id))) {
      score += 4;
    } else if (echoedClosedTitles.length && echoedClosedTitles.some(ct =>
      bn.part.some(p => ct.parts.includes(p)) && (bn.body.includes(ct.title) || (titleKey.length >= 3 && ct.title.includes(titleKey)))
    )) {
      score += 3;
    }
    if (score >= 3 && canStageKnow(bn, graph, presentOnStage, player)) echoed.set(bn.id, score);
  }
  return echoed;
}
function sceneEvidence(graph, scene, blocked, actors, recentFloor, nonPlayerStage = new Set()) {
  const anchors = new Map();
  const support = new Set();
  if (!scene) return support;
  const words = terms(scene);
  for (const word of new Set(words)) {
    if (word.length < 2 || blocked.has(word) || functional.test(word) || graph.aliases.has(word)) continue;
    const refs = graph.post.get('t' + word);
    if (!refs || refs.length > Math.ceil(Math.sqrt(graph.deltas.length))) continue;
    for (const ref of refs) push(anchors, ref, word);
  }
  const hasStageCast = nonPlayerStage.size > 0;
  for (const [ref, hits] of anchors) {
    const node = graph.nodes.get(ref);
    if (!node || node.type !== 'BEAT') continue;
    const shared = hasStageCast
      ? node.part.some(person => nonPlayerStage.has(person))
      : node.people.some(person => actors.has(person));
    const salient = hits.some(word => word.length > 2 || node.objects.includes(word) || node.objects.some(item => item.length > 2 && scene.includes(item)));
    if ((shared || (!hasStageCast && node.last >= recentFloor)) && (salient || hits.length > 1)) support.add(node.id);
  }
  return support;
}

export function plan(g,q,stage,active,expansion,starred) {
  const text=norm(q), actions=facets(q), people=uniq([...stage.explicit,...active]);
  const objects=uniq([...expansion.rareQueryTerms,...expansion.associatedTitles,...terms(text)]).filter(x=>x.length>1&&!people.includes(x)&&!expansion.commonTerms.has(x));
  const names=new Set([...g.aliases.keys(),...people]);
  const blocked=new Set();
  for(const k of names)for(let i=0;i<k.length-1;i++)blocked.add(k.slice(i,i+2));
  const segments=segmenter?new Set([...segmenter.segment(text)].filter(x=>x.isWordLike).map(x=>x.segment)):null;
  if(segments)for(const s of segments)if(s.length>=2&&!objects.includes(s))objects.push(s);
  const topical=objects.filter(o=>text.includes(o)&&!functional.test(o)&&!expansion.commonTerms.has(o)&&!names.has(o)&&!blocked.has(o)&&
    !/^(?:什么|怎么|为何|为什么|知道|那个|这个|我们|他们|已经|时候|今天|现在|自己|一下|一起|然后|直接|可以|还是|就是|没有|really|what|the|and|last)$/iu.test(o)&&
    !(o.length===2&&/[的了着过得是在有把被给对向从和与跟让叫替于之以而及或但也都就还又再才只很太最这那我你他她它谁怎哪么呢吗吧啊呀哦嗯嘛哈别没不]/u.test(o)));
  const grounded=topical.filter(k=>!segments||segments.has(k)||g.post.has('o'+k)||expansion.associatedTitles.includes(k));
  const scene=norm(expansion.scene??''),sceneActs=new Set(facets(scene));
  const peers=new Set();
  for(const [a,owners] of g.aliases)if(a.length>=2&&owners.size===1&&scene.includes(a))peers.add([...owners][0]);
  const actorSet=new Set([...stage.explicit,...(stage.present??[])]);
  const nonPlayerStage=new Set([...actorSet].filter(p=>p&&p!==stage.player));
  const sceneSupport = sceneEvidence(g, scene, blocked, actorSet, expansion.hotCutoff, nonPlayerStage);
  const liveStart = Number.isFinite(expansion.liveVisibleStart) ? expansion.liveVisibleStart : Infinity;
  const hotCut = Number(expansion.hotCutoff) || 0;
  const latestTurn = norm(expansion.latestSceneTurn ?? '');
  const sceneEcho = detectSceneEcho(g, latestTurn, blocked, stage.present ?? new Set(), stage.player, liveStart, hotCut, expansion.archivedThreads ?? []);
  const channels=new Map(), wake=new Set(), linked=new Set(), timeline=[];
  function vote(k,ch,owner){
    for(const ref of g.post.get(k)??[]){
      if (owner !== undefined && !g.nodes.get(ref).people.includes(owner)) continue;
      let row=channels.get(ref);if(!row)channels.set(ref,row=new Map());
      row.set(ch,(row.get(ch)??0)+1);
    }
  }
  for(const p of people){
    vote('p'+p,'person');
    for(const b of people)if(p<b){
      const key=pairKey(p,b);vote('b'+key,'pair');
      const rows=g.timelines.get(key);
      if(rows?.length)timeline.push({pair:[p,b],beats:rows.map(n=>n.id)});
    }
    for(const o of objects)vote('o'+o,'comp',p);
  }
  for(const k of intentKeys(actions))vote('i'+k,'intent');
  for(const k of actions)vote('a'+k,'act');
  for(const o of objects){vote('o'+o,'object');vote('t'+o,'word')}
  const continuity=[];
  const domains=new Set(['music','test','drink','walk','meal','keepsake','preference','exchange','debt','rescue','training','breach','pledge','pact']);
  const directDomains=actions.filter(a=>domains.has(a));
  const sceneDomains=[...sceneActs].filter(a=>domains.has(a));
  const sharedActors=n=>n.people.filter(p=>p!==stage.player&&(peers.has(p)||actorSet.has(p)));
  const roles=n=>sharedActors(n).filter(p=>stage.explicit.has(p)||peers.has(p)&&actorSet.has(p));

  const arcs = g.arcs;
  const df=new Map(grounded.map(k=>[k,arcs.reduce((n,a)=>n+Number(a.body.includes(k)),0)]));
  for(const n of arcs){
    const row=channels.get(n.ref);
    const heading=norm(n.c.threadTitle||n.c.title||'');
    const cue=grounded.filter(k=>n.body.includes(k));
    const topic=!names.has(text.trim())&&(n.objects.some(x=>grounded.includes(x))||
      cue.some(x=>heading.includes(x)&&(x.length>2||df.get(x)<=Math.ceil(Math.sqrt(arcs.length))))||
      cue.some(x=>x.length>=4)||cue.some(x=>df.get(x)===1)&&cue.length>1);
    const pair=row?.has('pair')&&n.people.filter(p=>actorSet.has(p)).length>=2&&n.people.some(p=>p!==stage.player&&actorSet.has(p));
    const direct=roles(n),addressed=direct.some(p=>stage.explicit.has(p));
    const agreed=directDomains.filter(k=>n.actions.includes(k));
    const local=sceneDomains.filter(k=>n.actions.includes(k));
    const related=pair&&direct.length>0&&(
      addressed&&agreed.length>0||
      expansion.sceneTopics?.some(k=>k.length>=3&&heading.includes(k)&&!names.has(k)&&scene.includes(k)&&!blocked.has(k))||
      direct.length>=2&&direct.every(p=>stage.explicit.has(p))&&n.people.every(p=>actorSet.has(p))&&(cue.length||local.length));
    const tag=norm(n.c.thread_id||n.id);
    const shared=n.people.filter(p=>peers.has(p)||actorSet.has(p));
    const implicitPair=shared.length>=2&&shared.some(p=>p!==stage.player&&peers.has(p));
    const currentAct=agreed.length&&direct.length&&n.people.every(p=>shared.includes(p));
    if(implicitPair&&direct.length&&n.actions.some(a=>a==='pledge'||a==='pact')&&local.length){
      continuity.push({n,sceneMatch:local.length,direct:direct.length,exact:n.people.length===shared.length});
    }
    if(topic||related||implicitPair&&currentAct||tag.length>=3&&text.includes(tag)){
      wake.add(n.id);
      for(const id of uniq([n.id,n.c.thread_id,...list(n.c.thread_ids)]))linked.add(id);
    }
  }
  continuity.sort((a,b)=>Number(b.exact)-Number(a.exact)||b.direct-a.direct||b.sceneMatch-a.sceneMatch||b.n.last-a.n.last);
  const candidates=continuity.filter(x=>!wake.has(x.n.id));
  const support=new Set();
  if(candidates.length&&(sceneActs.has('pact')||sceneActs.has('pledge')||candidates[0].exact&&candidates[0].sceneMatch>1))support.add(candidates[0].n.id);
  const reunion = new Map();
  const hotSpan = Number(expansion.hotSpan) || 0;
  const anchorFloor = Number(expansion.anchorFloor) || 0;
  const presentOnStage = stage.present ?? new Set();
  const playerPlaceholder = /^(?:玩家|用户|我|主角|旁白|user|player|narrator)$/iu;
  if (hotSpan >= 10 && anchorFloor >= hotSpan && presentOnStage.size) {
    for (const p of presentOnStage) {
      if (!p || p === stage.player || playerPlaceholder.test(p)) continue;
      let inHot = false, lastPreHot = -1, preHotBeats = 0, hasOpenArc = false;
      for (const ref of g.post.get('p' + p) ?? []) {
        const bn = g.nodes.get(ref);
        if (!bn) continue;
        if (bn.type === 'ARC_OPEN' && bn.part.includes(p)) { hasOpenArc = true; continue; }
        if (bn.type !== 'BEAT' || bn.last < 0 || !bn.part.includes(p)) continue;
        if (bn.last >= hotCut && bn.last < liveStart) { inHot = true; break; }
        if (bn.last < hotCut) {
          preHotBeats++;
          if (bn.last > lastPreHot) lastPreHot = bn.last;
        }
      }
      if (!inHot && lastPreHot >= 0 && anchorFloor - lastPreHot >= hotSpan && (hasOpenArc || preHotBeats >= 2 || stage.explicit.has(p))) {
        reunion.set(p, { gap: anchorFloor - lastPreHot, lastFloor: lastPreHot, hasOpenArc });
      }
    }
  }
  if (reunion.size) {
    const onStagePartners = new Set([...presentOnStage, ...(stage.player ? [stage.player] : []), '玩家']);
    const allowedForStage = arcNode => canStageKnow(arcNode, g, presentOnStage, stage.player);
    for (const [rp] of [...reunion.entries()].sort((a, b) => b[1].gap - a[1].gap).slice(0, 2)) {
      const picks = arcs
        .filter(n => !wake.has(n.id) && !support.has(n.id) && n.part.includes(rp) && allowedForStage(n))
        .map(n => {
          const coStage = n.part.filter(p => p !== rp && onStagePartners.has(p)).length;
          return { n, coStage, focused: Number(n.part.length <= 3), salience: n.c.salience ?? n.c.importance ?? 0 };
        })
        .sort((a, b) => Number(b.coStage > 0) - Number(a.coStage > 0) || b.focused - a.focused || b.salience - a.salience || b.n.last - a.n.last);
      for (const item of picks.slice(0, 2)) {
        support.add(item.n.id);
        if (support.size >= 3) break;
      }
      if (support.size >= 3) break;
    }
  }
  for(const k of linked)vote('l'+k,'arc');
  const rows=[],references=[];
  const rareObjLimit = Math.max(3, Math.ceil(Math.sqrt(Math.max(1, g.deltas.length))));
  for(const n of g.searchableNodes){
    if(n.type==='REFERENCE'&&n.body){
      const matches=objects.filter(o=>n.body.includes(o));
      const tagged=channels.get(n.ref)?.get('word')??0;
      if(tagged||matches.length)references.push({n,matches,tagged});
    }
    if(n.type!=='BEAT')continue;
    const r=channels.get(n.ref)??new Map();
    if(!r.has('word')&&objects.some(o=>n.body.includes(o)))r.set('word',1);
    if (sceneSupport.has(n.id)) r.set('scene', 1);
    if (sceneEcho.has(n.id)) { r.set('scene', 2); r.set('echo', sceneEcho.get(n.id)); }
    if(n.c.pinned||n.c.starred||n.floors.some(f=>starred.has(f)))r.set('star',1);
    const witnessCount = nonPlayerStage.size > 0 ? n.part.filter(p => nonPlayerStage.has(p)).length : 0;
    const stageHit = witnessCount > 0 ? 2 : (nonPlayerStage.size > 0 && n.people.some(p => nonPlayerStage.has(p)) ? 1 : 0);
    const rareHit = Number(n.objects.some(o => objects.includes(o) && (g.post.get('o' + o)?.length ?? 0) <= rareObjLimit));
    const witnessTermHit = Number(witnessCount > 0 && grounded.some(k => n.body.includes(k)));
    const strongComp = r.has('comp') && (!nonPlayerStage.size || stageHit >= 2 || rareHit > 0);
    const strongPair = r.has('pair') && (!nonPlayerStage.size || stageHit >= 2);
    const tier=r.has('echo')||strongPair||strongComp?0:r.has('object')||r.has('arc')||r.get('act')>1||r.has('comp')?1:r.size?2:3;
    rows.push({n,r,tier,stageHit,witnessCount,witnessTermHit,rareHit,root:g.roots.get(n.id)??n.id});
  }
  const origins=new Set();
  const contexts=directDomains.length?directDomains:sceneDomains;
  const earliest = new Map();
  if (contexts.length) {
    for (const row of rows) {
      const node = row.n;
      if (node.people.length < 2 || !node.actions.length) continue;
      const count = roles(node).length;
      if (!count || (count < 2 && !node.people.includes(stage.player))) continue;
      for (const domain of node.actions) {
        if (!contexts.includes(domain)) continue;
        const prior = earliest.get(domain);
        if (!prior || count > prior.count || (count === prior.count && node.last < prior.row.n.last)) {
          earliest.set(domain, {row, count});
        }
      }
    }
  }
  for (const domain of contexts) {
    const first = earliest.get(domain)?.row;
    if (!first) continue;
    if (!directDomains.length && domain !== 'pledge' && domain !== 'pact' && !facets(first.n.c.title ?? '').includes(domain)) continue;
    first.r.set('origin', 1);
    origins.add(first.n.id);
  }
  const diversity=()=>rows.filter(x=>x.n.actions.length).map(x=>({x,support:Math.min(...x.n.actions.map(a=>g.post.get('a'+a).length))}))
    .sort((a,b)=>a.support-b.support||b.x.n.actions.length-a.x.n.actions.length||b.x.n.last-a.x.n.last);
  if(!rows.some(x=>x.r.has('word')||x.r.has('act')||x.r.has('person')||x.r.has('object'))){
    const covered=new Set();
    for(const {x} of diversity()){
      if(!x.n.actions.some(a=>!covered.has(a)))continue;
      x.n.actions.forEach(a=>covered.add(a));x.r.set('discovery',1);x.tier=2;
    }
  }
  const byChannel = new Map();
  for (const row of rows) {
    for (const [channel, value] of row.r) {
      let counts = byChannel.get(channel);
      if (!counts) byChannel.set(channel, counts = new Map());
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  }
  for (const counts of byChannel.values()) {
    let total = 0;
    for (const count of counts.values()) total += count;
    let cumulative = 0;
    for (const value of [...counts.keys()].sort((a,b) => a-b)) {
      cumulative += counts.get(value);
      counts.set(value, cumulative / total);
    }
  }
  for (const row of rows) {
    row.salience = row.n.c.salience ?? row.n.c.importance ?? 0;
    row.median = 0;
    if (!row.r.size) continue;
    const ranks = [];
    for (const [channel, value] of row.r) ranks.push(byChannel.get(channel).get(value));
    ranks.sort((a,b) => a-b);
    row.median = ranks[Math.floor(ranks.length / 2)];
  }
  const order=(a,b)=>a.tier-b.tier||(b.stageHit??0)-(a.stageHit??0)||(b.witnessTermHit??0)-(a.witnessTermHit??0)||(b.witnessCount??0)-(a.witnessCount??0)||b.r.size-a.r.size||b.median-a.median||b.salience-a.salience||b.n.last-a.n.last||String(a.n.id).localeCompare(String(b.n.id));
  rows.sort(order);
  references.sort((a,b)=>b.tagged-a.tagged||b.matches.length-a.matches.length||a.n.id.localeCompare(b.n.id));
  return {rows,references,sceneSupport,sceneEcho,origins,actions,intents:intentKeys(actions),wake,timeline,order,objects,topical,grounded,support,reunion};
}
