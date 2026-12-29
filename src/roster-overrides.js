import { foldName } from './persona-identity.js';
import { applyPersonaCasting, editPersonaCasting, rememberPersonaCasting } from './persona-casting.js';
import { clone } from './utils.js';

export const ROSTER_KEY = 'dynamic-persona';

function cleanName(value) {
  const name = String(value ?? '').trim();
  if (!foldName(name) || name.length > 120 || /[\r\n<>]/u.test(name)) throw new Error('请填写有效姓名');
  return name;
}

export function rosterData(raw = {}) {
  if (raw.version != null && raw.version !== 1) throw new Error('无法读取人物记录版本');
  const directiveOverrides = {};
  for (const [k, v] of Object.entries(raw.directiveOverrides ?? {})) {
    const key = foldName(k);
    if (!key) continue;
    const list = [...new Set((Array.isArray(v) ? v : typeof v === 'string' ? v.split('\n') : []).map(s => String(s ?? '').trim()).filter(Boolean))];
    if (list.length) directiveOverrides[key] = [...new Set([...(directiveOverrides[key] ?? []), ...list])];
  }
  let castingOverrides = {};
  for (const [k, v] of Object.entries(raw.castingOverrides ?? {})) {
    const key = foldName(k);
    if (!key || !v) continue;
    castingOverrides[key] = castingOverrides[key] ? applyPersonaCasting({ name: k, casting: v }, castingOverrides).casting : v;
  }
  const people = [];
  for (const p of raw.people ?? raw.profiles ?? []) {
    if (!p?.name || p.deleted) continue;
    const key = foldName(p.name);
    if (!Object.hasOwn(directiveOverrides,key) && p.userDirectives?.length) directiveOverrides[key] = p.userDirectives;
    if (!Object.hasOwn(castingOverrides,key) && p.casting) castingOverrides = rememberPersonaCasting(castingOverrides,p);
    people.push({ id:p.id || key, name:p.name, aliases:p.aliases ?? [], aliasPolicy:'manual' });
  }
  return clone({version:1,people,castingOverrides,directiveOverrides});
}

export function withRoster(dictionary, people = []) {
  if (!people.length) return dictionary;
  const owners = new Map();
  for (const p of people) for (const alias of p.aliases) {
    const key = foldName(alias);
    owners.set(key, owners.has(key) && owners.get(key) !== p.name ? null : p.name);
  }
  const entries = new Map(dictionary.entries.map(e=>[foldName(e.name),e]));
  for (const p of people) {
    const key = foldName(p.name), prev = entries.get(key);
    entries.set(key,{...prev,name:p.name,kind:'人物',manual:true,disabled:false,
      aliases:[...new Set([...(prev?.aliases??[]),...p.aliases])]});
  }
  const visible = (alias,e) => !owners.get(foldName(alias)) || owners.get(foldName(alias)) === e.name;
  return {...dictionary,entries:[...entries.values()].filter(e=>visible(e.name,e)).map(e=>({...e,
    aliases:(e.aliases??[]).filter(a=>visible(a,e)),ambiguous:(e.ambiguous??[]).filter(a=>!owners.get(foldName(a)))}))};
}

export function renameRoster(data, oldName, newName, aliases = []) {
  const name = cleanName(newName), from = foldName(cleanName(oldName)), to = foldName(name);
  const source = data.people.find(p=>foldName(p.name)===from);
  const target = data.people.find(p=>foldName(p.name)===to);
  const names = new Set([oldName,...aliases,...(source?.aliases??[]),...(target?.aliases??[])]);
  const people = data.people.filter(p=>p!==source && p!==target).map(p=>({...p,aliases:p.aliases.filter(a=>foldName(a)!==from)}));
  people.push({id:target?.id ?? source?.id ?? to,name,aliases:[...names].filter(a=>foldName(a)!==to),aliasPolicy:'manual'});
  const castingOverrides = {...data.castingOverrides}, directiveOverrides = {...data.directiveOverrides};
  const hasCasting = Object.hasOwn(castingOverrides, from) || Object.hasOwn(castingOverrides, to);
  const casting = hasCasting ? applyPersonaCasting({name,casting:castingOverrides[from]},castingOverrides).casting : null;
  const lines = [...new Set([...(directiveOverrides[to]??[]),...(directiveOverrides[from]??[])])];
  delete castingOverrides[from];
  delete directiveOverrides[from];
  if (casting) castingOverrides[to] = casting;
  if (lines.length) directiveOverrides[to] = lines;
  return {...data,people,castingOverrides,directiveOverrides};
}

export function renameRecord(row, category, oldName, newName) {
  const key = foldName(oldName);
  const rename = v => typeof v==='string' && foldName(v)===key ? newName : v;
  const patch = {};
  const fields = ['entity','entityId','subject','who','actor','person','speaker','holder','recipient','owner','custodian','target','observer','knower'];
  if (['relationshipChanges','personaChanges','dialogue','awarenessChanges'].includes(category)) fields.push('from','to','object');
  for (const field of fields) if (rename(row[field])!==row[field]) patch[field]=newName;
  for (const field of ['participants','subjects','knownBy','involvedPeople','informed','unaware','unknownBy','pair','people','relatedPeople','witnesses','actors']) {
    const list = row[field];
    if (Array.isArray(list) && list.some(v=>rename(v)!==v)) patch[field]=[...new Set(list.map(rename))];
  }
  for (const field of ['entities','keyDialogues','focusDialogues','diaries','beats']) {
    if (!Array.isArray(row[field])) continue;
    const list = row[field].map(v=>{
      if (!v || typeof v!=='object') return field==='entities'?rename(v):v;
      const changes = renameRecord(v,/Dialogues$/.test(field)?'dialogue':category,oldName,newName);
      if (rename(v.name)!==v.name) changes.name=newName;
      return Object.keys(changes).length ? {...v,...changes} : v;
    });
    if (list.some((v,i)=>v!==row[field][i])) patch[field]=list;
  }
  if (row.newAliases) {
    const map = {};
    for (const [subject,list] of Object.entries(row.newAliases)) {
      const next=rename(subject);
      map[next]=[...new Set([...(map[next]??[]),...(Array.isArray(list)?list:[list]),...(next!==subject?[subject]:[])])];
    }
    if (Object.keys(row.newAliases).some(k=>rename(k)!==k)) patch.newAliases=map;
  }
  return patch;
}

export function projectPersonNames(row,category,renames) {
  for (const [from,to] of renames?.[row.id] ?? []) {
    const patch=renameRecord(row,category,from,to);
    if (Object.keys(patch).length) row={...row,...patch};
  }
  return row;
}

export function createRosterStore(workspace, publish) {
  let generation=0, queue=Promise.resolve();
  function update(change) {
    const bound=workspace(), token=generation;
    const check=()=>{
      if (!bound?.isCurrent() || bound!==workspace() || token!==generation) throw Object.assign(new Error('聊天已切换'),{code:'CANCELED'});
    };
    const task=queue.then(async()=>{
      check();
      const raw=await bound.read(ROSTER_KEY,null) ?? {};
      check();
      const value=rosterData(raw);
      const next=change ? change(value) : value;
      if (change) await bound.write(ROSTER_KEY,{...raw,...next},{check});
      check();
      publish(clone(next));
    });
    queue=task.catch(()=>{});
    return task;
  }
  return {
    load:()=>update(),
    clear(){generation++;publish(rosterData());},
    add(value){
      const name=cleanName(value), key=foldName(name);
      return update(data=>{
        if (data.people.some(p=>foldName(p.name)===key)) throw new Error('已有同名人物');
        data.people.push({id:key,name,aliases:[],aliasPolicy:'manual'});
        return data;
      });
    },
    setCasting(value,patch){
      const name=cleanName(value);
      return update(data=>({...data,castingOverrides:rememberPersonaCasting(data.castingOverrides,
        {name,casting:editPersonaCasting(data.castingOverrides[foldName(name)],patch)})}));
    },
    setDirectives(value,lines){
      const key=foldName(cleanName(value));
      const list=[...new Set((Array.isArray(lines)?lines:String(lines).split('\n')).map(s=>String(s).trim()).filter(Boolean))];
      if (list.some(s=>s.length>400 || /<%|%>|<\/?script\b|\{\{(?!\s*(?:user|char)\s*\}\})|@@|\[\[.*_PERSONA:/i.test(s))) throw new Error('请用普通句子写下要求');
      return update(data=>{
        const directiveOverrides={...data.directiveOverrides};
        if (list.length) directiveOverrides[key]=list;
        else delete directiveOverrides[key];
        return {...data,directiveOverrides};
      });
    },
    rename:(from,to,aliases)=>update(data=>renameRoster(data,from,to,aliases)),
    remove(value){
      const key=foldName(cleanName(value));
      return update(data=>{
        delete data.castingOverrides[key];
        delete data.directiveOverrides[key];
        return {...data,people:data.people.filter(p=>foldName(p.name)!==key)};
      });
    }
  };
}
