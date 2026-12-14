import {esc,field} from '../src/product-settings-ui.js';
import {normalizeNarrativeConfig,getNarrativeConfig,defaultNarrativeRegexConfig,parseXmlTagNames,buildXmlTagRegex,extractXmlRuleTags} from '../src/narrative-extraction.js';
import {failureText} from '../src/product-feedback.js';
import {validateNarrativeConfigEdit} from '../src/product-settings.js';

export const NARRATIVE_REGEX_EXAMPLES=Object.freeze({
  includeRegex:'/<content\\b[^>]*>([\\s\\S]*?)<\\/content\\s*>/gi',
  excludeRegex:'/<(thinking|status_bar|details)\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>/gi',
});

export const NARRATIVE_REGEX_QUICK_PRESETS=Object.freeze([
  Object.freeze({
    id:'common-exclude',
    label:'排除常见思维链/状态栏',
    kind:'exclude',
    tags:Object.freeze([
      'thinking','think','director_cot','rationality_review','draft','Analysis',
      'UpdateVariable','status_current_variable','system_dice_pool','check_report',
      'status_bar','mainline_status','pending_threads','action_choices','details',
    ]),
  }),
  Object.freeze({
    id:'foreign-lang-exclude',
    label:'排除多语种标签',
    kind:'exclude',
    tags:Object.freeze(['ja','en','de','fr','ru','es','ko']),
  }),
  Object.freeze({
    id:'content-include',
    label:'仅提取 <content> 正文',
    kind:'include',
    tags:Object.freeze(['content']),
  }),
]);

export function extractionHTML({embedded=false}={}){
  return `<section data-view="extraction" hidden>
${embedded?'':'<header class="memo-section-heading"><h3>标签管理</h3></header>'}
<p class="memo-help">总结选中楼层时，按标签或正则提取/排除正文；聊天原文与已有档案保留。</p>
<div data-extraction-rules></div>
<div class="memo-actions memo-extraction-toolbar">
  <button type="button" class="memo-primary" data-extraction-quick>按标签名快速添加</button>
  <button type="button" data-extraction-add>手写正则</button>
</div>
<div class="memo-extraction-presets" data-extraction-presets>
  <span class="memo-help">快捷模板：</span>
  <div class="memo-actions">${NARRATIVE_REGEX_QUICK_PRESETS.map(preset=>`<button type="button" data-extraction-preset="${esc(preset.id)}">${esc(preset.label)}</button>`).join('')}</div>
</div>
<p data-extraction-legacy class="memo-help" hidden></p>
<section class="memo-extraction-editor" data-extraction-editor hidden>
  <h4 data-extraction-editor-title>新增标签</h4><p class="memo-help">保存后用于下次总结选中的楼层；多个标签会自动合并为单条高速多标签正则。</p>
  ${field('用途','<select data-extraction-kind><option value="exclude" selected>排除</option><option value="include">提取</option></select>')}
  ${field('标签名（免写正则，逗号/空格/换行分隔）','<textarea rows="2" data-extraction-tags spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="例如：thinking, status_bar, details, ja, en（粘贴 &lt;tag&gt; 也会自动识别）"></textarea>')}
  <p data-extraction-tags-note class="memo-help" hidden></p>
  ${field('正则表达式','<textarea rows="3" data-extraction-expression spellcheck="false" autocapitalize="off" autocomplete="off" aria-describedby="memo-extraction-example" placeholder="填写一条完整正则，支持 /<(a|b|c)\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>/gi"></textarea>')}
  <p id="memo-extraction-example" class="memo-regex-example">示例：<code data-extraction-example></code><small data-extraction-example-help></small></p>
  <p data-extraction-replace-note class="memo-help" hidden>填写新正则替换这条旧规则，其他规则保留。</p>
  <div class="memo-actions"><button type="button" class="memo-primary" data-extraction-save>保存</button><button type="button" data-extraction-cancel>取消</button></div>
</section>
<p data-extraction-status role="status" class="memo-help"></p>
<p id="memo-extraction-error" data-extraction-error role="alert" class="memo-help" hidden></p>
<details class="memo-extraction-preview" data-extraction-preview-panel>
  <summary>预览</summary>
  <p class="memo-help">免费，不调用模型或保存测试正文；编辑中的正则可先预览，再保存。</p>
  ${field('粘贴原文','<textarea rows="5" data-extraction-source placeholder="粘贴一段聊天原文"></textarea>')}
  <button type="button" data-extraction-preview>预览粘贴内容</button>
  <div class="memo-actions">${field('或读取聊天楼号','<input type="number" min="1" inputmode="numeric" data-extraction-floor placeholder="例如 40">')}<button type="button" data-extraction-chat>读取并预览</button></div>
  <p data-extraction-metrics role="status" class="memo-help"></p>
  <p data-extraction-warnings class="memo-help"></p>
  <p data-extraction-empty class="memo-help" hidden>没有需要读取的正文；请检查表达式和测试原文。</p>
  <pre data-extraction-result class="memo-source-preview"></pre>
</details>
</section>`;
}

const copy=value=>JSON.parse(JSON.stringify(value));
// Display persisted V2 expressions even when one no longer compiles. Validate
// the same container with inert expressions; never execute or save this copy.
export function editableNarrativeConfig(stored){
  try{return getNarrativeConfig(stored);}catch(error){
    let value;try{value=JSON.parse(stored);}catch{throw error;}
    if(value?.version!==2||!Array.isArray(value.rules)||value.rules.some(rule=>typeof rule?.expression!=='string'))throw error;
    getNarrativeConfig({...value,rules:value.rules.map(rule=>({...rule,expression:'x'}))});
    return copy(value);
  }
}
function regularRules(config){
  if(config.version!==2)return [];
  if(Array.isArray(config.rules))return config.rules.map(rule=>({...rule}));
  return ['includeRegex','excludeRegex'].filter(key=>config[key]?.trim()).map(key=>({id:key,kind:key==='includeRegex'?'include':'exclude',expression:config[key]}));
}
function legacyOf(config){return config.version===1?config:config.legacyConfig??null;}
function entriesOf(config){
  const legacy=legacyOf(config);
  return [...(legacy?.rules??[]).map(rule=>({key:`legacy:${rule.id}`,id:rule.id,kind:rule.kind,legacy:true,rule,
    expression:rule.tag!==undefined?`<${rule.tag}>…</${rule.tag}>`:`/${rule.pattern}/${rule.flags??'u'}`})),
    ...regularRules(config).map(rule=>({key:`regex:${rule.id}`,...rule,legacy:false}))];
}
// Only explicit CRUD creates the new container. Retained legacy rules and
// global options remain their complete original objects, never guessed regexes.
function updatedConfig(base,entry,newRule){
  if(base.version===1&&!newRule)return {...copy(base),rules:copy(base.rules.filter(rule=>rule.id!==entry.id))};
  const next={version:2,enabled:newRule?true:base.enabled!==false,rules:regularRules(base)};
  const legacy=legacyOf(base);
  if(legacy){
    const retained=copy(legacy);
    if(entry?.legacy)retained.rules=retained.rules.filter(rule=>rule.id!==entry.id);
    if(retained.rules.length)next.legacyConfig=retained;
  }
  if(entry&&!entry.legacy)next.rules=newRule?next.rules.map(rule=>rule.id===entry.id?newRule:rule):next.rules.filter(rule=>rule.id!==entry.id);
  if(newRule&&(!entry||entry.legacy))next.rules.push(newRule);
  return next;
}

export function mountExtractionView({panel,app,run}){
  const root=panel.querySelector?.('[data-view="extraction"]'),$=s=>root?.querySelector?.(s);
  if(!root)return {paint(){}};
  let loaded=null,config=defaultNarrativeRegexConfig(),editing=null,dirty=false,previewSequence=0,sequence=0,lastGeneratedExpr='';
  const message=text=>{$('[data-extraction-status]').textContent=text;};
  const expression=()=> $('[data-extraction-expression]');
  const tagsField=()=> $('[data-extraction-tags]');
  const setTagsNote=text=>{const note=$('[data-extraction-tags-note]');if(!note)return;note.textContent=text;note.hidden=!text;};
  function clearError(){
    expression().removeAttribute('aria-invalid');expression().setAttribute('aria-describedby','memo-extraction-example');
    const note=$('[data-extraction-error]');note.textContent='';note.hidden=true;
  }
  function showError(error){
    const note=$('[data-extraction-error]');note.textContent=failureText(error);note.hidden=false;
    if(editing){expression().setAttribute('aria-invalid','true');expression().setAttribute('aria-describedby','memo-extraction-example memo-extraction-error');expression().focus();}
  }
  function validated(value){
    clearError();
    try{return normalizeNarrativeConfig(value);}catch(error){showError(error);throw error;}
  }
  function drawList(){
    const entries=entriesOf(config);
    $('[data-extraction-rules]').innerHTML=entries.length?entries.map(entry=>{
      const xml=!entry.legacy?extractXmlRuleTags(entry.expression):null;
      const baseType=`${entry.legacy?'旧':''}${entry.kind==='include'?'提取':'排除'}`;
      const tagBadge=xml?xml.tags.length>1?` · ${xml.tags.length} 个标签`:` · <${xml.tags[0]}>`:'';
      const type=`${baseType}${tagBadge}${entry.rule?.enabled===false?' · 未启用':''}`;
      const preview=xml&&xml.tags.length>1
        ?`${xml.tags.slice(0,6).join(', ')}${xml.tags.length>6?` …等 ${xml.tags.length} 个标签`:''}`
        :entry.expression.length>100?`${entry.expression.slice(0,100)}…`:entry.expression;
      return `<div class="memo-extraction-item" data-extraction-rule="${esc(entry.key)}"><div class="memo-extraction-rule-copy"><strong>${esc(type)}</strong><span title="${esc(entry.expression)}" data-extraction-rule-expression>${esc(preview)}</span></div><div class="memo-actions"><button type="button" data-extraction-edit="${esc(entry.key)}">编辑</button><button type="button" data-extraction-delete="${esc(entry.key)}">删除</button></div></div>`;
    }).join(''):'<p class="memo-help" data-extraction-no-rules>还没有标签；默认读取全部安全正文。可用下方“按标签名快速添加”或“快捷模板”一键配置。</p>';
    const legacy=legacyOf(config),note=$('[data-extraction-legacy]');note.hidden=!legacy;
    note.textContent=legacy?'旧规则完整保留，未自动转换；编辑只替换选中的一条。':'';
  }
  function showExample(){
    const include=$('[data-extraction-kind]').value==='include';
    $('[data-extraction-example]').textContent=NARRATIVE_REGEX_EXAMPLES[include?'includeRegex':'excludeRegex'];
    $('[data-extraction-example-help]').textContent=include?'提取 content 里的正文；有捕获组就取组内内容，没有就取整个匹配。':'支持单标签或多标签（用 | 和 \\1 配对），整个标签块一起排除。';
  }
  function changed(){
    dirty=true;previewSequence++;clearError();
    message('有未保存的修改；预览使用编辑草稿。'+($('[data-extraction-metrics]').textContent?'下方为上次预览，请重新预览。':''));
  }
  function syncFromTags({markDirty=true}={}){
    const kind=$('[data-extraction-kind]').value;
    const {tags,invalid}=parseXmlTagNames(tagsField().value);
    if(tags.length){
      const generated=buildXmlTagRegex(tags,{kind});
      expression().value=generated;lastGeneratedExpr=generated;
      setTagsNote(invalid.length
        ?`已生成 ${tags.length} 个标签的${kind==='include'?'提取':'排除'}正则；已忽略无效标签名：${invalid.slice(0,5).join('、')}。`
        :`已自动生成 ${tags.length} 个标签的${kind==='include'?'提取':'排除'}正则。`);
    }else{
      if(expression().value===lastGeneratedExpr)expression().value='';
      lastGeneratedExpr='';
      setTagsNote(invalid.length?`未识别到有效标签名（须以字母开头，仅含字母、数字、_、-、:）：${invalid.slice(0,5).join('、')}`:'');
    }
    if(markDirty)changed();
  }
  function syncFromExpression(){
    const raw=expression().value,kind=$('[data-extraction-kind]').value;
    const extracted=extractXmlRuleTags(raw);
    if(extracted){
      tagsField().value=extracted.tags.join(', ');
      lastGeneratedExpr=raw.trim()===buildXmlTagRegex(extracted.tags,{kind})?raw:'';
      setTagsNote(`已识别为 ${extracted.tags.length} 个 XML 标签；也可直接在上方增删标签名。`);
    }else{
      tagsField().value='';lastGeneratedExpr='';setTagsNote('');
    }
  }
  function openEditor(entry=null,{focus='expression',preset=null}={}){
    editing=entry?{...entry,...(entry.legacy?{replacementId:`rule-${Date.now()}-${++sequence}`}:{})}: {key:null,id:`rule-${Date.now()}-${++sequence}`,kind:preset?.kind??'exclude',legacy:false};
    dirty=Boolean(preset);previewSequence++;clearError();
    $('[data-extraction-kind]').value=editing.kind;
    $('[data-extraction-editor-title]').textContent=entry?'编辑标签':preset?`套用模板：${preset.label}`:focus==='tags'?'按标签名快速添加':'新增标签';
    $('[data-extraction-replace-note]').hidden=!entry?.legacy;
    $('[data-extraction-editor]').hidden=false;showExample();
    if(preset){
      tagsField().value=preset.tags.join(', ');
      syncFromTags({markDirty:false});
      dirty=true;
      tagsField().focus();
      message(`已填入“${preset.label}”（共 ${preset.tags.length} 个标签）；可直接点“保存”，或增删标签名并先“预览”。`);
      return;
    }
    expression().value=entry&&!entry.legacy?entry.expression:'';
    syncFromExpression();
    (focus==='tags'?tagsField():expression()).focus();
    message(entry?.legacy?'旧规则还未改变；填写标签名或正则后保存才替换这一条。':focus==='tags'?'填写要过滤的标签名即可自动生成多标签正则；保存后生效。':'填写正则或标签名后保存；取消不会改动已保存的标签。');
  }
  function applyQuickPreset(presetId){
    const preset=NARRATIVE_REGEX_QUICK_PRESETS.find(item=>item.id===presetId);
    if(!preset)return;
    const presetExpr=buildXmlTagRegex(preset.tags,{kind:preset.kind});
    if(editing&&!editing.legacy&&$('[data-extraction-kind]').value===preset.kind){
      const current=parseXmlTagNames(tagsField().value);
      if(current.tags.length||!expression().value.trim()){
        const merged=parseXmlTagNames([...current.tags,...preset.tags].join(', '));
        const added=merged.tags.length-current.tags.length;
        tagsField().value=merged.tags.join(', ');
        syncFromTags({markDirty:true});
        tagsField().focus();
        message(added>0
          ?`已合并“${preset.label}”新增 ${added} 个标签（当前共 ${merged.tags.length} 个）；可直接保存或继续编辑。`
          :`当前草稿已包含“${preset.label}”的全部标签（共 ${merged.tags.length} 个）。`);
        return;
      }
    }
    const existing=entriesOf(config).find(entry=>!entry.legacy&&entry.kind===preset.kind&&entry.expression.trim()===presetExpr);
    if(existing){
      openEditor(existing,{focus:'tags'});
      message(`已有相同规则“${preset.label}”，已为你打开编辑；可继续增删标签名后保存。`);
      return;
    }
    openEditor(null,{focus:'tags',preset});
  }
  function closeEditor(){
    editing=null;dirty=false;lastGeneratedExpr='';previewSequence++;clearError();setTagsNote('');$('[data-extraction-editor]').hidden=true;
  }
  function draftRule(){
    return {id:editing.replacementId??editing.id,kind:$('[data-extraction-kind]').value,expression:expression().value};
  }
  function candidateConfig(){
    return validated(editing&&dirty?updatedConfig(config,editing.key?editing:null,draftRule()):config);
  }
  function output(result){
    const s=result.stats;
    $('[data-extraction-metrics]').textContent=`原文 ${s.inputChars} 字符 → 读取 ${s.outputChars} 字符；额外过滤 ${s.removedChars} 字符。不是 Token 计数。`;
    $('[data-extraction-warnings]').textContent=result.warnings.join('\n');
    $('[data-extraction-result]').textContent=result.text;$('[data-extraction-empty]').hidden=Boolean(result.text);
    message(dirty?'预览已更新；编辑草稿尚未保存。':config.enabled===false?'预览已更新；已保存的规则未启用，因此未额外过滤。':'预览已更新；使用当前保存的标签。');
  }
  function clearOutput(){
    $('[data-extraction-metrics]').textContent='';$('[data-extraction-warnings]').textContent='';
    $('[data-extraction-result]').textContent='';$('[data-extraction-empty]').hidden=true;
  }
  async function saveConfig(next,revision){
    let normalized;clearError();try{normalized=validateNarrativeConfigEdit(next,config);}catch(error){showError(error);throw error;}
    const serialized=JSON.stringify(normalized);
    await app.saveSettings({narrativeExtraction:serialized});
    loaded=serialized;config=normalized;drawList();
    if(revision!==previewSequence){message('已保存；随后编辑的草稿尚未保存。');return false;}
    return true;
  }
  root.addEventListener('input',e=>{
    if(e.target.matches('[data-extraction-source],[data-extraction-floor]')){previewSequence++;if($('[data-extraction-metrics]').textContent)message('测试原文或楼号已修改；下方为上次预览，请重新预览。');return;}
    if(e.target.matches('[data-extraction-tags]')){syncFromTags({markDirty:true});return;}
    if(e.target.matches('[data-extraction-expression]')){syncFromExpression();changed();}
  });
  root.addEventListener('change',e=>{
    if(e.target.matches('[data-extraction-kind]')){
      showExample();
      if(tagsField().value.trim()&&(!expression().value.trim()||expression().value===lastGeneratedExpr))syncFromTags({markDirty:true});
      else changed();
    }
  });
  const actions=new Map();
  actions.set('[data-extraction-quick]',()=>openEditor(null,{focus:'tags'}));
  actions.set('[data-extraction-add]',()=>openEditor(null,{focus:'expression'}));
  actions.set('[data-extraction-preset]',target=>applyQuickPreset(target.dataset.extractionPreset));
  actions.set('[data-extraction-edit]',target=>{const entry=entriesOf(config).find(entry=>entry.key===target.dataset.extractionEdit);if(entry)openEditor(entry);});
  actions.set('[data-extraction-cancel]',()=>{closeEditor();message('已取消编辑；保存的标签保留。'+($('[data-extraction-metrics]').textContent?'下方为上次预览，可重新预览已保存的标签。':''));});
  actions.set('[data-extraction-save]',async()=>{
    if(!editing)return;
    const revision=previewSequence,next=updatedConfig(config,editing.key?editing:null,draftRule());
    if(await saveConfig(next,revision)){closeEditor();message('已保存；下次总结选中楼层时使用。聊天原文和已有结果保留。');}
  });
  actions.set('[data-extraction-delete]',async target=>{
    const entry=entriesOf(config).find(entry=>entry.key===target.dataset.extractionDelete);if(!entry)return;
    const revision=++previewSequence;
    if(await saveConfig(updatedConfig(config,entry,null),revision)){
      if(editing?.key===entry.key)closeEditor();
      message('已删除这条标签；其他规则、聊天原文和已有结果保留。'+($('[data-extraction-metrics]').textContent?'下方为上次预览，请重新预览。':''));
    }
  });
  actions.set('[data-extraction-preview]',async()=>{
    const id=++previewSequence;
    try{const next=candidateConfig(),result=await app.previewNarrativeExtraction({text:$('[data-extraction-source]').value,config:next});if(id===previewSequence)output(result);}catch(error){if(id===previewSequence){clearOutput();showError(error);message('本次规则未完成预览；测试原文保留，可编辑规则后再预览。');}throw error;}
  });
  actions.set('[data-extraction-chat]',async()=>{
    const floor=Number($('[data-extraction-floor]').value);
    if(!Number.isSafeInteger(floor)||floor<1)throw Error('请填写聊天楼号');
    const id=++previewSequence;
    try{
      const source=await app.readNarrativeSource({floor});if(id!==previewSequence)return;
      $('[data-extraction-source]').value=source.text;
      const next=candidateConfig(),result=await app.previewNarrativeExtraction({text:source.text,config:next});
      if(id===previewSequence)output(result);
    }catch(error){if(id===previewSequence){clearOutput();showError(error);message('本次未完成预览；已读取的原文保留，可编辑规则后再预览。');}throw error;}
  });
  root.addEventListener('click',e=>{
    for(const [selector,fn] of actions){const target=e.target.closest(selector);if(target&&root.contains(target)){run(()=>fn(target),{name:'extraction',...(['[data-extraction-preview]','[data-extraction-chat]'].includes(selector)?{action:'previewNarrativeExtraction'}:{}),button:target});return;}}
  });
  return {paint(s){
    const stored=s.settings.narrativeExtraction??'';
    if(loaded===stored)return;
    loaded=stored;
    try{
      config=stored?editableNarrativeConfig(stored):defaultNarrativeRegexConfig();drawList();
      if(editing){message('保存的标签列表已更新；编辑草稿保留。');return;}
      clearError();
      try{getNarrativeConfig(config);}catch(error){showError(error);message('已保留原标签；可编辑或删除出错的一条，再预览。');return;}
      message(legacyOf(config)?'已保留旧规则；可直接预览，或选择一条编辑。':config.enabled===false?'已保存的规则未启用；预览沿用该状态。':stored?'已加载保存的标签。':'还没有标签；可新增一条正则。');
    }catch{message('保存的规则暂时无法读取；原设置未改，请检查后重试。');}
  }};
}

