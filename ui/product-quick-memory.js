import { esc } from '../src/product-settings-ui.js';
import { readViewState } from '../src/product-view-scheduling.js';
import { factValue } from '../src/product-person-profiles.js';
import { sha256 } from '../src/utils.js';

export function plainMemory(value) {
  return String(value ?? '').replace(/^\s*```[^\n]*$/gm,'').replace(/^\s{0,8}(?:#{1,6}\s+|[-*+>]\s+)/gm,'')
    .replace(/^\s*(?:character_profile|expression_guide|target_attitudes|canon_analysis)\s*:\s*$/gmi,'')
    .replace(/^\s*([\w-]+)\s*:\s*[|>][+-]?\s*$/gm,'').replace(/^\s*[\w-]+\s*:\s+/gm,'')
    .replace(/(\*\*|__|~~)([^\n]*?)\1/g,'$2').trim();
}

function cardKey(node) {
  for (const key of ['memoryId','fieldId','peopleKey','personCategory','peopleModule','attitude']) {
    if (node.dataset?.[key]) return key + ':' + node.dataset[key];
  }
}

export function patchMemoryList(root, html) {
  if (!root) return;
  const template = root.ownerDocument.createElement('template');
  template.innerHTML = html;
  const scroll = [];
  for (let p=root; p; p=p.parentElement) scroll.push([p,p.scrollTop,p.scrollLeft]);
  function patch(parent, fresh) {
    const keys = new Map();
    for (const old of parent.children) if (cardKey(old)) keys.set(cardKey(old),old);
    let current = parent.firstChild;
    for (const next of Array.from(fresh.childNodes)) {
      while (current?.hasAttribute?.('data-memory-draft')) current=current.nextSibling;
      const key = cardKey(next);
      let node = key ? keys.get(key) : current;
      if (!node || node.nodeName !== next.nodeName || cardKey(node) !== key) {
        parent.insertBefore(next,current);
        continue;
      }
      if (node !== current) parent.insertBefore(node,current);
      current = node.nextSibling;
      if (node.isEqualNode(next)) continue;
      if (node.nodeType === 3) { node.nodeValue=next.nodeValue; continue; }
      const keep = attr => (node.nodeName==='DETAILS' && attr==='open') || attr==='data-open'
        || (node.classList?.contains('memo-field-open') && attr==='hidden') || attr==='data-people-dirty';
      for (const a of [...node.attributes]) if (!keep(a.name) && !next.hasAttribute(a.name)) node.removeAttribute(a.name);
      for (const a of next.attributes) if (!keep(a.name) && node.getAttribute(a.name)!==a.value) node.setAttribute(a.name,a.value);
      if (!node.hasAttribute('data-people-dirty')) patch(node,next);
    }
    while (current) { const old=current; current=current.nextSibling; if(!old.hasAttribute?.('data-memory-draft'))old.remove(); }
  }
  patch(root,template.content);
  for (const [p,top,left] of scroll) { p.scrollTop=top; p.scrollLeft=left; }
}

export function memoryActions(id) {
  return '<div class="memo-actions"><button type="button" data-memory-edit="'+esc(id)+'">编辑</button><button type="button" data-memory-delete="'+esc(id)+'">删除</button></div>';
}

export function quickMemoryHTML() {
  return '<section class="memo-card memo-quick" data-quick-memory><div class="memo-actions"><button type="button" class="memo-primary" data-memory-add>新增记忆</button><span role="status" data-memory-status></span></div><div data-memory-composer hidden></div><div class="memo-memory-list" data-memory-notes></div></section>';
}

const kinds = {event:'事件',thread:'约定',fact:'人物属性',keepsake:'信物',relationship:'关系变化'};
const categoryKinds = {events:'event',commitmentChanges:'thread',entityFactChanges:'fact',relationshipChanges:'relationship'};
const layouts = {event:['title','people'],thread:['title','people'],fact:['subject','field'],keepsake:['subject'],relationship:['subject','target']};
const fields = {title:'标题',people:'人物（可选，逗号分隔）',subject:'人物',target:'对方',field:'属性名称'};

export function memoryFormHTML(kind = 'event', card = null) {
  const values={title:card?.threadTitle || card?.title || '',subject:card?.entity ?? card?.from,field:card?.field,target:card?.to};
  const names=card ? (layouts[kind] ?? []).filter(k=>['title','field'].includes(k)) : layouts[kind];
  const body=card ? kind==='fact'||kind==='keepsake' ? factValue(card) : card.stage ?? card.content ?? card.knowledge ?? card.description : '';
  return '<form class="memo-memory-form" data-memory-form>'+(card ? '<strong>编辑记忆</strong>' :
    '<label class="memo-field">类型<select name="kind">'+Object.entries(kinds).map(([key,label])=>'<option value="'+key+'"'+(key===kind?' selected':'')+'>'+label+'</option>').join('')+'</select></label>')
    +names.map(k=>'<label class="memo-field">'+fields[k]+'<input maxlength="160" name="'+k+'" value="'+esc(values[k] ?? '')+'"'+(k==='people'?'':' required')+'></label>').join('')
    +'<label class="memo-field">内容<textarea name="text" rows="3" maxlength="12000" required>'+esc(typeof body==='object'?JSON.stringify(body):body??'')+'</textarea></label>'
    +'<div class="memo-actions"><button type="submit" class="memo-primary">保存</button><button type="button" data-memory-cancel>取消</button></div><small role="alert"></small></form>';
}

export function mountQuickMemory({ panel, app, host }) {
  const root=panel.querySelector('[data-quick-memory]');
  if (!root) return {paint(){}};
  const box=root.querySelector('[data-memory-composer]');
  const status=root.querySelector('[data-memory-status]');
  const state=()=>readViewState(app);
  let draft, scope, last;
  function close() {
    if (draft && draft.node!==box) draft.node.remove();
    draft=null;
    box.hidden=true;
    box.replaceChildren();
  }
  function show(card, anchor) {
    close();
    const node=card && anchor ? panel.ownerDocument.createElement('div') : box;
    if (node!==box) { node.setAttribute('data-memory-draft',''); anchor.after(node); }
    const kind=card?.kind==='keepsake'?'keepsake':categoryKinds[card?.category] ?? 'event';
    draft={node,card,scope:JSON.stringify(state().core?.scope),expected:card?sha256(card):null};
    node.hidden=false;
    node.innerHTML=memoryFormHTML(kind,card);
    node.querySelector('input,textarea')?.focus({preventScroll:true});
  }
  function paint(s) {
    const key=JSON.stringify(s.core?.scope);
    if (key!==scope) { close(); scope=key; last=null; status.textContent=''; }
    if (last===s.cards) return;
    if (draft?.card && !(s.cards??[]).some(c=>c.id===draft.card.id)) close();
    last=s.cards;
    const notes=(s.cards??[]).filter(c=>c.user_authored && ['entityFactChanges','relationshipChanges'].includes(c.category));
    patchMemoryList(root.querySelector('[data-memory-notes]'),notes.map(c=>'<details data-memory-id="'+esc(c.id)+'" class="memo-card memo-memory-card"><summary><span class="memo-tag">'+kinds[c.kind==='keepsake'?'keepsake':categoryKinds[c.category]]+'</span> '+esc(c.entity??c.from)+' · '+esc(c.field??c.to)+'</summary><p>'+esc(plainMemory(c.category==='entityFactChanges'?factValue(c):c.stage??c.description))+'</p>'+memoryActions(c.id)+'</details>').join(''));
  }
  const edit = (id, anchor) => {
    const card=state().cards.find(c=>c.id===id);
    if (card && !card.readonly && !card.isFocusArchive) show(card,anchor);
  };
  const legacy=e=>edit(e.detail);
  const change=e=>{
    if (!draft || !draft.node.contains(e.target) || e.target.name!=='kind') return;
    const old=e.target.form;
    draft.node.innerHTML=memoryFormHTML(e.target.value);
    for (const input of draft.node.querySelectorAll('textarea,input')) if (old.elements[input.name]) input.value=old.elements[input.name].value;
  };
  const click=async e=>{
    const b=e.target.closest?.('button');
    if (!b) return;
    if (b.hasAttribute('data-memory-add')) { show(null); return; }
    if (b.hasAttribute('data-memory-cancel')) { close(); return; }
    if (b.dataset.memoryEdit) { edit(b.dataset.memoryEdit,b.closest('.memo-actions')??b); return; }
    if (!b.dataset.memoryDelete || b.disabled) return;
    const id=b.dataset.memoryDelete, card=state().cards.find(c=>c.id===id);
    if (!card || card.readonly || card.isFocusArchive) return;
    b.disabled=true;
    try {
      if (await host?.confirm?.('删除这条记忆？')===false) return;
      if (sha256(state().cards.find(c=>c.id===id))!==sha256(card)) throw Error('记录已变化，请重新选择');
      await app.deleteRecord(id);
      status.textContent='已删除';
    } catch (err) { status.textContent=err.message; }
    finally { b.disabled=false; }
  };
  const submit=async e=>{
    if (!e.target.hasAttribute('data-memory-form')) return;
    e.preventDefault();
    const action=draft, form=e.target;
    if (!action || action.busy || !action.node.contains(form)) return;
    const values=Object.fromEntries(Array.from(form.elements).filter(x=>x.name).map(x=>[x.name,x.value.trim()]));
    const card=action.card;
    action.busy=true;
    try {
      if (action.scope!==JSON.stringify(state().core?.scope)) throw Error('聊天已切换');
      if (!card) await app.quickAddMemory(values);
      else await app.editRecord(card.id,values.text,{...values,expected:action.expected});
      if (action===draft) {close();status.textContent='已保存';}
    } catch (err) { form.querySelector('[role="alert"]').textContent=err.message; }
    finally { action.busy=false; }
  };
  const hooks=[['click',click],['change',change],['submit',submit],['shiyi-edit-memory',legacy]];
  for(const [type,fn] of hooks)panel.addEventListener(type,fn);
  const off=app.subscribeMemoryPatch?.(patch=>{
    if (!patch?.categories?.length || patch.categories.some(k=>k==='entityFactChanges'||k==='relationshipChanges')) paint(state());
  });
  return {paint,edit,dispose(){off?.();close();for(const [type,fn] of hooks)panel.removeEventListener(type,fn);}};
}
