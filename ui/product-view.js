import { createProductApplication } from '../src/product-application.js';
import { frameScheduler, readViewState } from '../src/product-view-scheduling.js';
import { mountFloatingProduct } from '../src/product-floating.js';
import { PRODUCT_VERSION } from '../src/product-release.js';
import { createProductConfirmation, exportProductJson } from '../src/product-host-ui.js';
import { connections } from '../src/product-settings-ui.js';
import { failureText } from '../src/product-feedback.js';
import { phoneHomeHTML, paintPhoneHome, UI_PRODUCT_LABEL } from './product-phone-home.js';
import { mountBatchList } from './product-batch-list.js';
import { personaProfilesHTML, mountDynamicPersona } from './product-dynamic-persona.js';
import { peopleHTML, mountPeopleView } from './product-people-view.js';
import { quickMemoryHTML, mountQuickMemory } from './product-quick-memory.js';
import { memo2TimelineHTML, mountMemo2Timeline, longThreadsHTML, mountLongThreads } from './product-memo2-timeline.js';
import { managementHTML } from './product-management.js';
import { mountMemoryArchive } from './product-memory-archive.js';
import { mountRuntimeLog } from './product-runtime-log.js';
import { mountFloorStarButtons } from './product-floor-stars.js';

const pages = {home:'主页',memory:'记忆',people:'人物',settings:'设置'};

export function productShellHTML() {
  const tabs=Object.entries(pages).map(([k,label])=>
    `<button type="button" data-page="${k}" role="tab" aria-selected="${k==='home'}">${label}</button>`).join('');
  return `<nav class="memo-tabs" role="tablist" aria-label="拾忆">${tabs}</nav>
    <main class="memo-pages">${phoneHomeHTML()}
      <section data-view="memory" hidden>
        ${quickMemoryHTML()}${memo2TimelineHTML()}${longThreadsHTML()}
      </section>
      ${peopleHTML().replace(/<\/section>\s*$/,()=>personaProfilesHTML()+'</section>')}
      ${managementHTML()}
    </main>`;
}

export function initProductShell({documentRef=globalThis.document,host=globalThis,application=null,controller=null,controllerOptions={}}={}) {
  if(!documentRef||documentRef.getElementById?.('memo-product-shell'))return null;
  const panel=documentRef.createElement('section');
  panel.id='memo-product-shell';
  panel.className='memo-root';
  panel.innerHTML=productShellHTML();
  const $=s=>panel.querySelector(s), all=s=>[...panel.querySelectorAll(s)];
  const win=documentRef.defaultView??host;
  const confirmation=createProductConfirmation({host,documentRef});
  let floating,visible=false,disposed=false,page='home',lane='summary',scope='',feedbackId;
  const dirty=new Set(),positions=new Map(),cleanup=[];
  const listen=(el,type,fn)=>{el.addEventListener(type,fn);cleanup.push(()=>el.removeEventListener(type,fn));};
  const painting=frameScheduler(win,()=>{if(visible&&!disposed)paint();});
  const invalidate=()=>{if(visible&&!disposed)painting.request();};
  const app=application??createProductApplication({host,controller,...controllerOptions,onInvalidate:invalidate});
  const notice=(text,level='info')=>{if(!disposed&&text)floating?.setNotice(text,level);};
  const run=async(fn,{button}={})=>{
    if(disposed||button?.getAttribute?.('aria-busy')==='true')return;
    if(button){button.disabled=true;button.setAttribute('aria-busy','true');}
    try{
      const result=await fn();
      if(result?.message)notice(result.message,result.level);
      return result;
    }catch(error){notice(failureText(error),'error');}
    finally{if(button){button.removeAttribute('aria-busy');button.disabled=false;}}
  };
  const download=async(data,name,options={})=>{
    const result=await exportProductJson(data,name,{host,documentRef,...options});
    notice(result?.saved?'文件已保存':'已请求下载，请在设备上检查文件。');
    return result;
  };
  const forPage=key=>Object.create(app,{
    subscribeMemoryPatch:{value:fn=>app.subscribeMemoryPatch?.(patch=>{
      if(visible&&!disposed&&page===key)fn(patch);
    })}
  });
  const ctx={panel,app,run,host:confirmation.host,download};
  const memoryCtx={...ctx,app:forPage('memory')};
  const batches=mountBatchList(ctx),persona=mountDynamicPersona(ctx);
  const quick=mountQuickMemory(memoryCtx),timeline=mountMemo2Timeline(memoryCtx),threads=mountLongThreads(memoryCtx);
  const people=mountPeopleView({...ctx,app:forPage('people')});
  const logs=mountRuntimeLog(ctx),archive=mountMemoryArchive(ctx);
  const stars=mountFloorStarButtons({documentRef,host,app});
  const diagnostics=$('[data-diagnostics]');
  function fill(s){
    for(const input of all('[data-setting]')){
      if(dirty.has(input)||documentRef.activeElement===input)continue;
      const value=s.settings?.[input.dataset.setting];
      if(input.type==='checkbox')input.checked=!!value;
      else input.value=value??'';
    }
    const floor=$('[data-floor]');
    if(!dirty.has(floor))floor.value=s.autoStartFloor??1;
    for(const input of all('[data-key]'))input.placeholder=s.credentialPresent?.[input.dataset.key]?'已保存，留空可沿用':'按服务商要求填写';
    $('[data-connection="focusSummary"] fieldset').disabled=$('[data-setting="focusSummaryFollowSummary"]').checked;
  }
  function paint(){
    const s=readViewState(app),key=JSON.stringify(s.core?.scope??null);
    if(key!==scope){
      scope=key;
      dirty.delete($('[data-floor]'));
      $('[data-preview-text]').textContent='';
      positions.clear();
    }
    floating?.setBusy(!!(s.busy||s.dynamicPersona?.busy));
    if(s.taskMonitor)floating?.setTaskMonitor(s.taskMonitor);
    if(s.feedback&&s.feedback.id!==feedbackId){feedbackId=s.feedback.id;notice(s.feedback.text,s.feedback.level);}
    if(page==='home'){
      paintPhoneHome(panel,s);
      if(lane==='summary')batches.paint(s);else persona.paint(s);
    }else if(page==='memory'){
      quick.paint(s);timeline.paint(s);threads.paint(s);
    }else if(page==='people'){
      people.paint(s);persona.paint(s);
    }else{
      fill(s);
      if(diagnostics.open)logs.paint(s);
    }
  }
  function setPage(next){
    if(!Object.hasOwn(pages,next)||disposed)return false;
    const scroller=$('.memo-pages');
    positions.set(page,scroller.scrollTop);
    page=next;
    for(const v of all('[data-view]'))v.hidden=v.dataset.view!==page;
    for(const b of all('[data-page]')){
      const selected=b.dataset.page===page;
      b.setAttribute('aria-selected',String(selected));
      b.tabIndex=selected?0:-1;
    }
    if(visible)painting.flush();
    scroller.scrollTop=positions.get(page)??0;
    return true;
  }
  function showLogs(){setPage('settings');diagnostics.open=true;diagnostics.scrollIntoView?.({block:'nearest'});}
  listen(diagnostics,'toggle',()=>{if(diagnostics.open)void run(async()=>{await app.loadRuntimeLog?.();invalidate();});});
  listen(panel,'input',e=>{
    const input=e.target;
    if(input.matches('[data-setting],[data-floor]'))dirty.add(input);
    if(input.dataset.setting==='focusSummaryFollowSummary')$('[data-connection="focusSummary"] fieldset').disabled=input.checked;
  });
  listen($('.memo-tabs'),'keydown',e=>{
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
    const keys=Object.keys(pages),i=keys.indexOf(page),dir=e.key==='ArrowRight'?1:-1;
    e.preventDefault();
    setPage(e.key==='Home'?keys[0]:e.key==='End'?keys.at(-1):keys[(i+dir+keys.length)%keys.length]);
    $('[data-page="'+page+'"]').focus();
  });
  async function api(button){
    const box=button.closest('[data-connection]'),kind=box.dataset.connection;
    const secret=box.querySelector('[data-key]'),result=box.querySelector('[data-api-result]');
    result.textContent='';
    if(button.hasAttribute('data-api-forget')){
      if(await confirmation.confirm('清除此连接的密钥？')){await app.forgetKey(kind);secret.value='';result.textContent='密钥已清除';}
      return;
    }
    const fields=[...box.querySelectorAll('[data-setting]')];
    const patch=Object.fromEntries(fields.map(f=>[f.dataset.setting,f.type==='checkbox'?f.checked:f.value.trim()]));
    const key=secret.value.trim();
    if(key)app.setKey(kind,key,patch[connections[kind]+'Endpoint']);
    if(button.hasAttribute('data-api-test')){
      const report=await app.testConnection(kind,patch);
      result.textContent=report.message;
      return report;
    }
    await app.saveApi(kind,patch,{keyValue:key});
    if(secret.value.trim()===key)secret.value='';
    for(const f of fields)if((f.type==='checkbox'?f.checked:f.value.trim())===patch[f.dataset.setting])dirty.delete(f);
    result.textContent='连接已保存';
    invalidate();
  }
  async function options(){
    const number=$('[data-setting="summaryBatchSize"]'),floor=$('[data-floor]');
    if(!number.reportValidity()||!floor.reportValidity())return;
    const start=Number(floor.value),state=readViewState(app),target=state.core?.scope;
    const patch={},touched=[...dirty].filter(f=>!f.closest('[data-connection]'));
    for(const f of touched)if(f.dataset.setting&&f.dataset.setting!=='autoSummaryEnabled')patch[f.dataset.setting]=f.type==='checkbox'?f.checked:Number(f.value);
    if(patch.summaryBatchSize)patch.autoSummaryEvery=patch.summaryBatchSize;
    const auto=$('[data-setting="autoSummaryEnabled"]'),enabled=auto.checked;
    if(touched.includes(floor))await app.setAutoStartFloor(start,target);
    if(Object.keys(patch).length)await app.saveSettings(patch);
    if(touched.includes(auto))await app.setAutomatic(enabled);
    for(const f of touched)dirty.delete(f);
    invalidate();
    notice('设置已保存','success');
  }
  listen(panel,'click',e=>{
    const b=e.target.closest?.('button');
    if(!b||b.disabled)return;
    if(b.dataset.page)return setPage(b.dataset.page);
    if(b.dataset.queue){
      lane=b.dataset.queue;
      for(const v of all('[data-lane]'))v.hidden=v.dataset.lane!==lane;
      for(const v of all('[data-queue]'))v.setAttribute('aria-pressed',String(v===b));
      return painting.flush();
    }
    const invoke=fn=>void run(fn,{button:b});
    if(b.matches('[data-api-save],[data-api-test],[data-api-forget]'))return invoke(()=>api(b));
    if(b.hasAttribute('data-save-options'))return invoke(options);
    if(b.hasAttribute('data-save-backup'))return invoke(async()=>download(await app.exportBackup(),'Memo-backup.json'));
    if(b.hasAttribute('data-preview-run'))return invoke(async()=>{
      const r=await app.preview($('[data-preview-query]').value,{online:false,publish:false});
      $('[data-preview-text]').textContent=r.text||'暂无相关记忆';
    });
    if(b.hasAttribute('data-focus-run'))return invoke(()=>app.runFocusSummary({
      startIndex:$('[data-focus-from]').value||undefined,endIndex:$('[data-focus-to]').value||undefined,topic:$('[data-focus-topic]').value.trim()
    }));
  });
  floating=mountFloatingProduct({panel,documentRef,host,version:PRODUCT_VERSION,displayName:UI_PRODUCT_LABEL,presentation:'theatre',
    onSettings:()=>setPage('settings'),onSearch:()=>{setPage('memory');$('[data-timeline-search]').focus();},
    onHome:()=>setPage('home'),onBack:()=>setPage('home'),onLogs:showLogs,onTaskDetails:()=>setPage('home'),
    onOpen:()=>{visible=true;painting.flush();void run(()=>app.followCurrentChat?.({returnState:false}));},
    onClose:()=>{visible=false;painting.cancel();},onStop:()=>run(()=>app.stop())});
  setPage('home');
  void run(async()=>{await app.loadApiSettings?.();if(!disposed){invalidate();await app.startChatTracking?.();}});
  function openMemoryRecord(id){
    if(!readViewState(app).cards?.some(c=>c.id===id))return false;
    if(!visible)floating.show();
    setPage('memory');
    panel.dispatchEvent(new win.CustomEvent('shiyi-edit-memory',{detail:id}));
    return true;
  }
  return {panel,application:app,controller:controller??app.core,setPage,floating,openMemoryRecord,
    async destroy(){
      if(disposed)return;
      disposed=true;painting.dispose();
      for(const off of cleanup)off();
      for(const part of [stars,archive,quick,timeline,threads,people,batches,persona,logs,confirmation])part?.dispose?.();
      floating.destroy();
      await app.dispose?.();
    }
  };
}
