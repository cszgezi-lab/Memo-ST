import { FloorDependencies } from './product-narrative.js';
import { normalizeHostMessage } from './product-host-adapters.js';
import { sourceKey } from './product-sources.js';
import { fullSearchText, sourceFloors } from './product-narrative.js';

const sessions=new WeakMap();
const ticks=['tick','observed_tick','origin_tick','originTick','observedTick','floor','first','last'];
const nested=['mutable_progress','immutable_anchor','temporal','history','custody_changes','continuity','awareness','followUps','relatedEvents','beats','keyDialogues','focusDialogues'];
function coordinates(row,visit){
  if(!row || typeof row!=='object')return;
  if(Array.isArray(row)){
    for(const item of row)coordinates(item,visit);
    return;
  }
  for(const f of sourceFloors(row))visit(f);
  for(const k of ticks)if(Number.isSafeInteger(row[k]))visit(row[k]);
  for(const k of nested)if(row[k])coordinates(row[k],visit);
}

function remap(row,moved){
  const map=f=>moved.get(f)??f;
  if(!row || typeof row!=='object')return row;
  if(Array.isArray(row))return row.map(item=>remap(item,moved));
  const copy={...row};
  const floors=sourceFloors(row);
  if(floors.length){
    copy.sourceFloors=floors.map(map);
    copy.sourceOrderResolved=true;
    if(row.floorSpans)copy.floorSpans=row.floorSpans.map(sp=>sp.map(map));
    if(row.floorRange)copy.floorRange=row.floorRange.map(map);
  }
  for(const k of [...ticks,'floorIndex'])if(moved.has(row[k]))copy[k]=map(row[k]);
  for(const k of nested)if(row[k])copy[k]=remap(row[k],moved);
  return copy;
}
const eq=(x,y)=>x===y||x&&y&&typeof x==='object'&&Object.keys(x).every(k=>x[k]===y[k]);
const add=(map,k,v)=>{if(!map.has(k))map.set(k,new Set());map.get(k).add(v)};
const hostId=m=>m?.id??m?.messageId??m?.uuid??m?.sourceId;
export function floorMount(scope,chat,cards,stamp,{cold=false,onDone}={}){
  if(!scope||!Array.isArray(chat))return null;
  const old=sessions.get(scope);
  const positions=new Map(),dependencies=new Map(),reverse=new Map(),references=new Map(),unknown=new Set(),dirty=new Set();
  const host=new Map(),byRow=new WeakMap();
  let serial=old?.serial??0;
  const alloc=m=>{const v='s'+(++serial);if(m&&typeof m==='object')byRow.set(m,v);return v};
  const ids=chat.map((m,i)=>{
    const id=hostId(m);if(id!=null)host.set(id,i);
    const sid=old?.byRow.get(m)??alloc(m);
    if(m&&typeof m==='object')byRow.set(m,sid);
    positions.set(sid,i);return sid;
  });
  const baseline=chat.map(stamp);
  const rangeIndex = new FloorDependencies();
  const mountedFloors = new Map(ids.map((id,index)=>[id,index]));
  for(const c of cards){
    if (c.floorRange) rangeIndex.index(c,c.id,[]);
    coordinates(c,f=>{if(ids[f])add(dependencies,ids[f],c.id)});
    for(const ref of c.sourceRefs??[]){
      if(String(ref.sourceId).startsWith('user-note_'))continue;
      const f=host.get(ref.sourceId)??Number(/^message:(\d+):/.exec(ref.sourceId)?.[1]);
      const key=sourceKey(ref);
      if(!references.has(key))references.set(key,{ref,f,sid:ids[f],cards:[]});
      references.get(key).cards.push(c.id);
      if(ids[f])add(dependencies,ids[f],c.id);
      if(cold)unknown.add(c.id);
    }
    for(const parent of [c.eventRef,c.recordRef,c.sourceEventId,...(c.eventRefs??[]),...(c.memberIds??[])])if(parent&&parent!==c.id)add(reverse,parent,c.id);
  }
  const state={rangeIndex,mountedFloors,ids,byRow,positions,baseline,serial,dependencies,reverse,dirty,unknown,revision:0,mode:'LIVE',verified:!cold,refs:references};
  sessions.set(scope,state);
  if(!cold)return state;
  const pending=[...references.values()].sort((a,b)=>b.f-a.f);
  const remaining=new Map();
  for(const r of pending)for(const id of r.cards)remaining.set(id,(remaining.get(id)??0)+1);
  let i=0;
  function step(){
    if(sessions.get(scope)!==state)return;
    const start=performance.now();
    do{
      const r=pending[i++];if(!r)break;
      let ok=false;
      const pos=ids[r.f]===r.sid?r.f:ids.indexOf(r.sid);
      const row=chat[pos];
      if(row&&eq(baseline[pos],stamp(row))){
        try{
          const x=normalizeHostMessage(row,r.f);
          ok=x.id===r.ref.sourceId&&x.version===r.ref.version&&x.hash===r.ref.hash;
        }catch{}
      }
      for(const id of r.cards){
        if(!ok)invalidate(state,[id]);
        remaining.set(id,remaining.get(id)-1);
        if(!remaining.get(id))unknown.delete(id);
      }
    }while(i<pending.length&&performance.now()-start<4);
    state.revision++;
    if(i<pending.length)setTimeout(step,0);
    else{state.verified=true;onDone?.(state)}
  }
  step();
  return state;
}
function invalidateFloor(state, id) {
  invalidate(state, state.dependencies.get(id));
  invalidate(state, state.rangeIndex.get(state.mountedFloors.get(id)));
}
function invalidate(s,ids){
  const stack=Array.from(ids??[]);
  while(stack.length){
    const id=stack.pop();if(s.dirty.has(id))continue;
    s.dirty.add(id);
    for(const child of s.reverse.get(id)??[])stack.push(child);
  }
}
export function floorPatch(scope,chat,stamp,names,touched){
  const s=sessions.get(scope);if(!s)return null;
  const old=s.baseline,delta=chat.length-old.length;
  const changed=[],removed=[],t=[...touched].filter(i=>i>=0);
  const same=i=>!!chat[i]&&eq(old[i],stamp(chat[i]));
  const drop=i=>{
    const sid=s.ids[i];invalidateFloor(s,sid);removed.push(i);
    s.dependencies.delete(sid);s.positions.delete(sid);s.ids.splice(i,1);old.splice(i,1);
    s.shiftFrom=Math.min(i,s.shiftFrom??Infinity);
  };
  if(delta>0 && old.length){
    const last=old.length-1;
    if(s.byRow.get(chat[last])!==s.ids[last]){
      let cut=0;
      while(cut<old.length && same(cut) && (s.byRow.get(chat[cut])??s.ids[cut])===s.ids[cut])cut++;
      if(cut<old.length){
        for(let i=cut;i<old.length;i++)invalidateFloor(s,s.ids[i]);
        s.ids.length=old.length=cut;
        s.shiftFrom=Math.min(cut,s.shiftFrom??Infinity);
      }
    }
  }
  if(delta<0){
    const matches=(i,j)=>i<0||!!chat[i]&&(s.byRow.get(chat[i])??s.ids[j])===s.ids[j]&&eq(old[j],stamp(chat[i]));
    const known=t.length===1&&delta===-1&&t[0]<=chat.length&&matches(t[0]-1,t[0]-1)&&(t[0]===chat.length||matches(t[0],t[0]+1));
    if(known)drop(t[0]);
    else{
      const retained=new Set(chat.map(row=>s.byRow.get(row)).filter(Boolean));
      if(retained.size===chat.length){
        for(let i=s.ids.length-1;i>=0;i--)if(!retained.has(s.ids[i]))drop(i);
      }else{
        let pos=0;
        for(let n=0;n< -delta;n++){
          while(pos<chat.length&&same(pos))pos++;
          drop(pos);
        }
      }
    }
  }
  const scan=touched.has(-1)||names.has('CHAT_CHANGED')||delta< -1||delta<0&&t.length!==1||delta===0&&names.has('MESSAGE_DELETED');
  const patch=i=>{
    if(i<0||i>=chat.length)return;
    const next=stamp(chat[i]);
    if(eq(old[i],next))return;
    if(i>=old.length){
      const sid='s'+(++s.serial);s.ids[i]=sid;
    }else invalidateFloor(s,s.ids[i]);
    if(chat[i]&&typeof chat[i]==='object')s.byRow.set(chat[i],s.ids[i]);
    old[i]=next;changed.push(i);
  };
  if(scan){for(let i=0;i<chat.length;i++)patch(i)}
  else{
    for(const i of t)if(i<old.length)patch(i);
    if((delta>0||!t.length)&&old.length)patch(old.length-1);
    for(let i=old.length;i<chat.length;i++)patch(i);
  }
  if(changed.length||removed.length)s.revision++;
  s.mode='LIVE';
  return {changed,removed,dirty:s.dirty.size,revision:s.revision,baseline:old};
}
export function asOf(cards,floor){
  if(!Number.isSafeInteger(floor)||floor<0)return cards;
  let out=null;
  for(let i=0;i<cards.length;i++){
    const c=cards[i];
    if((sourceFloors(c).at(-1)??-1)>floor || c.floorRange?.[1]>floor || c.observed_tick>floor || c.tick>floor){
      out??=cards.slice(0,i);
      continue;
    }
    let row=c;
    for(const key of ['awareness','followUps','relatedEvents','beats']){
      if(!Array.isArray(c[key]) || !c[key].length)continue;
      const filtered=asOf(c[key],floor);
      if(filtered===c[key])continue;
      if(row===c)row={...c};
      row[key]=filtered;
    }
    if(row!==c){
      out??=cards.slice(0,i);
      if(row.relatedEvents!==c.relatedEvents){
        row.text=row.searchText=[fullSearchText(row,row.description),...row.relatedEvents.map(e=>fullSearchText(e,''))].join('\n');
        if(row.localSearchText)row.localSearchText=row.searchText;
      }
    }
    if(out)out.push(row);
  }
  return out??cards;
}
export function sourceView(scope,cards){
  const s=sessions.get(scope);
  if(!s)return {cards,revision:0};
  let result=cards;
  if(s.shiftFrom!=null){
    if(s.orderRev!==s.revision){
      s.orderRev=s.revision;s.order=new Map(s.ids.map((sid,i)=>[sid,i]));
      s.moved=new Map();
      for(const [sid,f] of s.positions)if(s.order.get(sid)!==f)s.moved.set(f,s.order.get(sid));
    }
    result=cards.flatMap(c=>{
      if(s.dirty.has(c.id)||s.unknown.has(c.id))return [];
      let shifted=false,missing=false;
      coordinates(c,f=>{
        if(!s.moved.has(f))return;
        shifted=true;
        if(s.moved.get(f)==null)missing=true;
      });
      if(missing)return [];
      return shifted?[{...remap(c,s.moved),sourceOrderResolved:true}]:[c];
    });
  }
  if(s.dirty.size||s.unknown.size)result=result.filter(c=>!s.dirty.has(c.id)&&!s.unknown.has(c.id));
  return {cards:result,revision:s.revision,dirty:s.dirty.size,unknown:s.unknown.size,verified:s.verified};
}
export function sourceVersion(scope){return sessions.get(scope)?.revision??0}

