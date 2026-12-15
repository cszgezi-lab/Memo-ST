import { readViewState } from '../src/product-view-scheduling.js';
import { esc,field } from '../src/product-settings-ui.js';
import { characterProfiles } from '../src/product-person-profiles.js';
import { sha256 } from '../src/utils.js';
import { sourceLabel } from '../src/product-narrative.js';
import { plainMemory } from './product-quick-memory.js';
import { parsePersona2Yaml } from '../src/persona2-yaml.js';

const displayNames = { name:'姓名', aliases:'别称', identity:'身份', role:'定位', background:'经历', personality:'性格', appearance:'外貌',
  speech_style:'语气', voice:'说话方式', boundaries:'边界', examples:'示例', values:'重视的事', goals:'目标', relationships:'关系',
  current_state:'近况', habits:'习惯', traits:'特质', core_traits:'主要特质', likes:'喜好', dislikes:'不喜好', address:'称呼',
  attitude_and_register:'态度', public_vs_private:'人前与私下', stance:'立场', voice_shift:'语气变化', quote:'原话', text:'内容' };

function personaValue(value) {
  if (Array.isArray(value)) return value.map(personaValue).filter(Boolean).join(' · ');
  if (value && typeof value==='object') return Object.values(value).map(personaValue).filter(Boolean).join(' · ');
  return plainMemory(value);
}

function profileBlock(data) {
  if (!data || typeof data!=='object') return '';
  const rows = Object.entries(data).map(([k,v])=>{
    if (['target','acting_archetype'].includes(k)) return '';
    const value = personaValue(v);
    if (!value) return '';
    const label = Object.hasOwn(displayNames,k) ? displayNames[k] : k.replace(/_/g,' ');
    const content = /(?:quote|example|dialogue)/i.test(k) ? '<blockquote class="memo-quote">'+esc(value)+'</blockquote>' : esc(value);
    return '<div><dt>'+esc(label)+'</dt><dd>'+content+'</dd></div>';
  }).join('');
  return rows ? '<dl class="memo-facts">'+rows+'</dl>' : '';
}

export function structuredProfileHTML(profile) {
  const source=String(profile?.text ?? '');
  const yaml=profile?.yaml ?? parsePersona2Yaml(source);
  const attitudes=Array.isArray(yaml?.target_attitudes) ? yaml.target_attitudes : [];
  const targets=attitudes.map(t=>'<article data-attitude="'+esc(t.target)+'" class="memo-attitude"><strong>'+esc(t.target)+'</strong>'+profileBlock(t)+'</article>').join('');
  const summary=profileBlock(yaml?.character_profile)+profileBlock(yaml?.expression_guide)+targets;
  const status=profile?.locked?'已锁定':Number.isInteger(profile?.through)?'更新至 #'+profile.through:'已保存';
  return '<section class="memo-memory-card" data-field-row data-field-category="dynamic-persona" data-field-id="'+esc(profile.id)+'">'
    +'<div class="memo-top"><strong>'+esc(profile.name)+'</strong><span class="memo-tag">'+status+'</span></div>'
    +(summary||'<p>'+esc(plainMemory(source).split('\n').find(Boolean) || '档案已保存')+'</p>')
    +'<details class="memo-source"><summary>高级 · 查看原文</summary><pre>'+esc(source)+'</pre>'
    +'<button type="button" data-field-edit>编辑原文</button><button type="button" data-field-remove>移除档案</button></details></section>';
}


export function mountPersonEditor({panel,app,run}){
  let editor=null,subject=null,scope=null,rows=[];
  const close=()=>{editor?.remove();editor=null;subject=null;rows=[];};
  function render(){
    editor.innerHTML=`<h4>修改人物 · ${esc(subject)}</h4><p class="memo-help">属性名称可自定义；勾选移除后，保存时移入回收站。</p><div data-profile-rows>${rows.map((r,i)=>`<section class="memo-profile-edit-row" data-profile-row="${i}">${field('属性名称',`<input data-profile-field value="${esc(r.field)}">`)}${field('格式',`<select data-profile-format><option value="text" ${r.format==='text'?'selected':''}>文字</option><option value="json" ${r.format==='json'?'selected':''}>数值 / JSON</option></select>`)}${field('内容',`<textarea rows="3" data-profile-text>${esc(r.text)}</textarea>`)}<p class="memo-help">${esc(r.source)}</p><label class="memo-toggle"><span>移除这项内容</span><input type="checkbox" data-profile-remove ${r.remove?'checked':''}></label></section>`).join('')}</div><div class="memo-actions"><button type="button" data-profile-add>新增属性</button><button type="button" data-profile-save class="memo-primary">保存人物</button><button type="button" data-profile-cancel>取消</button></div>`;
  }
  function capture(){for(const el of editor.querySelectorAll('[data-profile-row]')){const r=rows[Number(el.dataset.profileRow)];r.field=el.querySelector('[data-profile-field]').value;r.text=el.querySelector('[data-profile-text]').value;r.format=el.querySelector('[data-profile-format]').value;r.remove=el.querySelector('[data-profile-remove]').checked;}}
  function reattach(){
    if(!editor)return;
    if(scope!==JSON.stringify(readViewState(app).core?.scope)||!readViewState(app).chatReady){close();return;}
    const card=[...panel.querySelectorAll('[data-profile]')].find(el=>el.dataset.profile===subject);
    if(card&&!card.contains(editor))card.append(editor);
  }
  function open(name){
    close();const profile=characterProfiles(readViewState(app).cards).find(p=>p.subject===name);if(!profile)return;
    subject=name;scope=JSON.stringify(readViewState(app).core?.scope);
    rows=profile.fields.flatMap(f=>f.versions.map(v=>({field:f.key,text:typeof v.value==='string'?v.value:JSON.stringify(v.value,null,2),format:typeof v.value==='string'?'text':'json',source:sourceLabel({sourceRefs:v.records.flatMap(r=>r.sourceRefs??[])}),records:v.records.map(r=>({id:r.id,expected:sha256(r)})),remove:false})));
    editor=panel.ownerDocument.createElement('div');editor.className='memo-profile-editor';editor.dataset.personEditor=name;render();
    editor.addEventListener('input',capture);editor.addEventListener('change',capture);
    editor.addEventListener('click',e=>{
      if(e.target.closest('[data-profile-cancel]'))close();
      else if(e.target.closest('[data-profile-add]')){capture();rows.push({field:'',text:'',format:'text',source:'用户新增',records:[],remove:false});render();editor.querySelector('[data-profile-row]:last-child input').focus();}
      else if(e.target.closest('[data-profile-save]')){capture();const node=editor,person=subject,payload=rows.flatMap(r=>r.records.length?r.records.map(rec=>({...r,...rec})):r.remove?[]:[r]);run(async()=>{await app.editPersonProfile(person,payload);if(editor===node)close();});}
    });reattach();editor.scrollIntoView({block:'nearest'});
  }
  return {open,reattach,close};
}
