import { estimateUnits } from './utils.js';

export function linearFrontier(min,full,count,target=10000,burst=2000,elasticUpgrade=null){
  const n=min.length, choice=new Uint8Array(n);
  let required=0;
  for(let i=0;i<count;i++)required+=min[i];
  const cap=Math.min(target+burst,Math.max(target,required));
  let used=0,missing=0;
  for(let i=0;i<count;i++){
    if(used+min[i]<=cap){used+=min[i];choice[i]=1}
    else missing++;
  }
  for(let i=count;i<n;i++){
    if(used+min[i]<=target){choice[i]=1;used+=min[i]}
  }
  for(let i=0;i<n;i++){
    if(!choice[i])continue;
    const upgrade=full[i]-min[i];
    if(used+upgrade<=target){choice[i]=2;used+=upgrade}
  }
  if(elasticUpgrade&&burst>0){
    const elasticCap=target+burst;
    for(let i=0;i<n;i++){
      if(choice[i]!==1||!elasticUpgrade[i])continue;
      const upgrade=full[i]-min[i];
      if(upgrade>0&&used+upgrade<=elasticCap){choice[i]=2;used+=upgrade}
    }
  }
  return {choice,required,cap,used,missing};
}

function factorThreads(atoms,target){
  const clusters=new Map(),out=[];
  for(const x of atoms){
    const t=x.full;
    if(x.key!=='activeThreads'||!x.required||!t?.title||t.ambiguous||t.history){out.push(x);continue}
    const k=JSON.stringify([t.participants,t.knownBy,t.status]);
    if(!clusters.has(k))clusters.set(k,[]);
    clusters.get(k).push(x);
  }
  for(const items of clusters.values()){
    if(items.length<3){out.push(...items);continue}
    items.sort((a,b)=>a.full.floor-b.full.floor);
    const t=items[0].full;
    const lines=items.map(({full:r})=>[r.title,r.origin,r.progress,r.content].filter(Boolean).join(' · '));
    const mask=s=>s.replace(/\d+/g,'{n}');
    const ids=lines.map(s=>s.match(/\d+/g)??[]);
    const header=[t.status,...(t.participants??[])].join(' · ');
    const emit=(children,body)=>out.push({...children[0],children,full:{...t,title:header,origin:'',progress:'',content:body,compact:true},small:null});
    if(!lines.some(s=>s.includes('{n}'))&&ids.every((row,i)=>row.length&&row.every(n=>String(Number(n))===n&&Number.isSafeInteger(+n)&&+n===Number(ids[0][0])+i)&&mask(lines[i])===mask(lines[0]))){
      emit(items,mask(lines[0])+'（n 逐一取 '+ids[0][0]+' 至 '+ids.at(-1)[0]+' 的全部整数）');
      continue;
    }
    const limit=Math.ceil(Math.sqrt(Math.max(1,target)*(estimateUnits(header)+1)));
    let start=0,cost=0;
    const flush=end=>{
      if(end-start===1)out.push(items[start]);
      else emit(items.slice(start,end),lines.slice(start,end).join('；'));
      start=end;cost=0;
    };
    for(let i=0;i<lines.length;i++){
      const size=estimateUnits(lines[i])+1;
      if(i>start&&cost+size>limit)flush(i);
      cost+=size;
    }
    flush(lines.length);
  }
  return out;
}

export function packViews(atoms,render,target,burst,external='',reserved=0){
  const head=render({}),base=estimateUnits(head)+reserved+1;
  const headings=new Map();
  const cost=(key,item)=>{
    if(key==='external')return estimateUnits(item)+1;
    const block=render({[key]:[item]}).slice(head.length);
    const start=block.search(/\n +-/u);
    if(start<=0)return estimateUnits(block)+1;
    headings.set(key,estimateUnits(block.slice(0,start))+1);
    return estimateUnits(block.slice(start))+1;
  };
  const factor=atoms.filter(x=>x.key==='activeThreads'&&x.required).length>Math.max(2,Math.floor(target/120));
  const rows=factor?factorThreads(atoms,target):atoms.slice();
  if(external)rows.push({key:'external',id:'external',full:external,required:true});
  const guards=[],directives=[],core=[],rest=[],optionalRows=[];
  for(const x of rows){
    if(x.key==='epistemicGuards'&&x.required)guards.push(x);
    else if(!x.required)optionalRows.push(x);
    else if(x.key==='directives')directives.push(x);
    else if(x.key==='external'||x.key==='rawDetailSnippets')core.push(x);
    else rest.push(x);
  }
  const required=guards.concat(directives,core,rest),ordered=required.concat(optionalRows);
  const min=new Uint32Array(ordered.length),full=new Uint32Array(ordered.length),elasticUpgrade=new Uint8Array(ordered.length);
  for(let i=0;i<ordered.length;i++){
    const x=ordered[i];
    full[i]=cost(x.key,x.full);
    min[i]=x.small?Math.min(full[i],cost(x.key,x.small)):full[i];
    if(x.elasticBurst)elasticUpgrade[i]=1;
  }
  const start=performance.now();
  const floor=base+[...headings.values()].reduce((a,b)=>a+b,0);
  const limit=Math.max(0,target-floor),extra=Math.max(0,Math.min(burst,target+burst-floor));
  const p=linearFrontier(min,full,required.length,limit,extra,elasticUpgrade);
  const solverMs=performance.now()-start;
  let spare = Math.max(0,limit - p.used);
  const missing=[],picked=[],groups={},units={};
  for(let i=0;i<ordered.length;i++){
    const x=ordered[i];
    if(!p.choice[i] && !directives.includes(x)){if(x.required)missing.push(x.id);continue}
    let item=p.choice[i]===1&&min[i]<full[i]?x.small:x.full;
    let units = item === x.full ? full[i] : min[i];
    if (x.variants && item !== x.full && spare > 0) {
      for (const variant of x.variants) {
        const size = cost(x.key, variant);
        if (size > units + spare) continue;
        spare -= size - units;
        item = variant;
        units = size;
        break;
      }
    }
    picked.push({...x,item,units});
  }
  if(missing.length&&ordered.some((x,i)=>x.key==='epistemicGuards'&&x.required&&!p.choice[i])){
    for(let i=picked.length-1;i>=0;i--){
      const x=picked[i];
      if(x.key==='epistemicGuards'||x.key==='directives')continue;
      if(x.required)missing.push(x.id);
      picked.splice(i,1);
    }
  }
  function emit(){
    for(const k of Object.keys(groups))delete groups[k];
    let side='';
    for(const x of picked){
      if(x.key==='external')side=x.item;
      else (groups[x.key]??=[]).push(x.item);
    }
    for(const k of ['warmMacros','hotMicros'])groups[k]?.sort((a,b)=>a.card.last-b.card.last);
    const text=render(groups);
    return [text,side].filter(Boolean).join('\n\n');
  }
  let text=emit();
  const ceiling=Math.max(1,target+burst-reserved);
  while (estimateUnits(text) > ceiling) {
    let debt = estimateUnits(text) - ceiling + 16;
    let popped = false;
    for (const skipGuards of [true, false]) {
      for (let i = picked.length - 1; i >= 0 && debt > 0; i--) {
        if (picked[i].key === 'directives') continue;
        if (skipGuards && picked[i].key === 'epistemicGuards') continue;
        const [x] = picked.splice(i, 1);
        debt -= Math.max(1, x.units);
        if (x.required) missing.push(x.id);
        popped = true;
      }
      if (popped) break;
    }
    if (!popped) break;
    text = emit();
  }
  if(!picked.length&&estimateUnits(text)>ceiling)text='仅依当前对话。'.slice(0,ceiling);
  for(const x of picked)units[x.key]=(units[x.key]??0)+x.units;
  const used=estimateUnits(text)+reserved;
  const expanded=picked.flatMap(x=>x.children??[x]);
  const bundle=new Map(rows.filter(x=>x.children).map(x=>[x.id,x.children.map(c=>c.id)]));
  const loss=missing.flatMap(id=>bundle.get(id)??[id]);
  return {text,groups,picked:expanded,units,missing:loss,solverMs,used,burst:Math.max(0,used-target),level:missing.length?'L3':factor?'L2':used>target?'L1':p.choice.some((v,i)=>v===1&&min[i]<full[i])?'L2':'L0'};
}
