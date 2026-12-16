import { PRODUCT_SETTING_REGISTRY as registry } from './product-settings.js';

export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const button = (action, label, primary = false) => `<button type="button" data-action="${action}" ${primary ? 'class="memo-primary"' : ''}>${label}</button>`;
export const field = (label, input) => `<label class="memo-field"><span>${label}</span>${input}</label>`;
const names = { base:'自动补接口路径', exact:'完整地址（不补路径）', none:'无需 Key', bearer:'标准 Key（默认）', 'api-key':'x-api-key（服务商要求时）', inherit:'沿用记录偏好', ask_manual:'手动总结时填写', ask_every:'每次总结前填写', disabled:'关闭', broadcast:'各类别均衡召回', leader_only:'仅指定通道', original:'原创', fanfiction:'同人', system:'系统', user:'用户', start:'系统资料区（请求开头）', depth_4:'近 4 条对话前（类 @D4 世界书位）', before_last:'本轮输入前（文风协议之上，省缓存 · 推荐）' };
const copy = {
  autoStripRpgBlocks:['自动过滤非正文标签','在标签管理规则之后补充过滤常见状态栏与思考链块。'],
  hotWindowFloors:['近期细节窗口（楼数）','默认 50 楼，优先保留近期事件完整细节。'],
  warmWindowFloors:['近期概况窗口（楼数）','默认 200 楼，保留近期主线与事件演进。'],
  recentBudgetUnits:['近期事件预算','\u8fd1\u671f\u4e8b\u4ef6\u5360\u603b\u9884\u7b97\u7684 32%\uff0c\u603b\u9884\u7b97\u4e3a 20000 \u65f6\u53ef\u7528 6400 \u5355\u4f4d\u3002'],
  activeStateBudgetUnits:['关系与长期伏笔预算','\u4eba\u7269\u8fd1\u51b5\u548c\u5173\u7cfb\u5360 26%\u3002\u6ca1\u6709\u91cd\u70b9\u4e8b\u4ef6\u65f6\uff0c\u8fd9\u90e8\u5206\u6700\u591a\u53ef\u7528\u603b\u9884\u7b97\u7684 36%\u3002'],
  coldRecallBudgetUnits:['远期关联召回预算','\u8fdc\u671f\u5173\u8054\u4e8b\u4ef6\u5360\u603b\u9884\u7b97\u7684 24%\uff0c\u603b\u9884\u7b97\u4e3a 20000 \u65f6\u53ef\u7528 4800 \u5355\u4f4d\u3002'],
  focusBudgetUnits:['重点事件优先预算','\u91cd\u70b9\u4e8b\u4ef6\u5360\u603b\u9884\u7b97\u7684 10%\uff0c\u603b\u9884\u7b97\u4e3a 20000 \u65f6\u53ef\u7528 2000 \u5355\u4f4d\u3002'],
  coldRecallLimit:['远期召回条数上限','\u6761\u6570\u968f\u8fdc\u671f\u9884\u7b97\u53d8\u5316\uff0c\u81ea\u52a8\u9009\u53d6 4 \u5230 16 \u6761\u3002\u9ed8\u8ba4\u4e0a\u9650\u4e3a 11 \u6761\u3002'],
  starButtonEnabled:['楼层重点标记','在聊天消息顶栏与最新楼层底部显示重点标记按钮。'],
  starRenderTailCount:['楼层标记挂载尾窗楼数','仅在最近可见消息挂载标记按钮。'],
  directoryInjectionEnabled:['远期速查目录','为较早历史生成单行事件速查目录。'],
  rawDetailSniperEnabled:['往期原文补漏',''],
  proseCleanEnabled:['记忆与人设去八股',''],
  directoryBudgetUnits:['远期速查预算','\u76ee\u5f55\u5360\u603b\u9884\u7b97\u7684 8%\uff0c\u603b\u9884\u7b97\u4e3a 20000 \u65f6\u53ef\u7528 1600 \u5355\u4f4d\u3002'],
 summaryCurrentOnly:['仅总结本批正文（不发送旧资料）','开启后只发送选定楼层提取的正文，不附旧记忆、衔接楼层或外部状态；跨批接续可能重复。仅对新建或重新生成的批次生效。'],
  dynamicPersonaEvery:['动态人设巡检周期（楼）','默认 40 楼巡检一次，按单角色对手戏水位线 1对1 深度演进。'],
  dynamicPersonaKeepRecent:['保留最近多少楼（默认 2）','保留近期楼层原文，给修改与重生成留出缓冲空间。'],
  dynamicPersonaShieldStatic:['安全接管原书纯静态人物条目','默认开启：仅在内存中替换经原书源码校验确认不含 EJS/变量脚本的纯静态人物条目；原卡文件与含 EJS/阶段脚本条目自动保护放行。'],
  dynamicPersonaInputUnits:['人设输入预算（估算）','推荐 24000；包含正文、原书和已有材料。超限会明确提示，不偷偷拆分你选的批次。'],
  dynamicPersonaOutputTokens:['人设回复上限（Token，0 为不设上限）','默认 0：不发送上限，跟随接口上限，避免浓缩人物输出。设数值则限制本次回复长度；不影响已保存的完整档案。'],
  dynamicPersonaJsonMode:['人设强制 JSON 输出','仅供支持 response_format 的接口按需开启。空响应可能触发一次不带此参数的重试；普通人设更新无需开启。'],
  dynamicPersonaDeadlineMs:['人设请求超时（毫秒）','推荐 60000，即 1 分钟；后台更新，不增加前台召回等待时间。初次生成与纠错请求均使用此上限。'],
  dynamicPersonaMvuMode:['人物演绎主次','推荐剧情主导：MVU 数值只作参考，不把人物锁在固定阶段。不会改写变量、阈值或脚本；旧卡也可选择严格阶段兼容。'],
  summaryRequestMode:['总结请求方式','推荐方式不强制服务端 JSON 模式；仍按预设输出、完整校验后保存。不支持流式的接口可选兼容非流式。'],
  autoQualityEnabled:['自动追加内容校对','每组疑点会额外调用一次模型。关闭时保留疑点，可手动校对。'],
  qualityBatchRecords:['每次校对条数','仅影响后台内容校对，推荐 6；每组一次请求，预览后固定，不拆主总结。'],
  messageCount:['默认总结楼数','手动总结的初始值；本次以范围选择中的输入为准。'],
  autoSummaryEnabled:['自动总结状态','启用和暂停只影响自动总结。'],
  autoKeepRecent:['保留最近多少楼不总结','给重生成和修改留出空间；只影响自动总结。'],
  autoMergeEnabled:['自动追加合并核对','每对候选额外调用一次模型，单次最多 10 对。关闭时仍保留候选和批内合并，可手动处理。'],
  autoSummaryEvery:['自动总结每批楼数','从连续已完成位置的下一楼开始。'],
  recordingRules:['长期记录偏好','告诉总结模型哪些内容值得记住。'],
  skillEvidenceEnabled:['习得依据与能力约束','默认关闭。复用人物属性与本轮候选，补充至多 4 条、900 估算单位的相关依据；无额外模型或向量调用。未提供依据不等于不会，合理程度仍由续写模型判断。'],
  focusMode:['总结侧重点','手动总结时可以临时补充要求。'],
    inputBudgetUnits:['总结输入预算','包括正文、提示词和相关记忆；直接按此预算规划请求，不再额外限制为 46,000。不是回复上限。'],
  outputBudgetUnits:['总结回复上限（Token）','0 表示沿用服务商默认值。'],
  excludedTags:['忽略的正文标签','标签中的内容不参与总结，用逗号分隔。'],
  injectionEnabled:['自动注入相关记忆','发送聊天时，把相关记忆加入本轮请求。'],
  injectionLogEnabled:['保存注入日志','本聊天保留最近 30 次结果及注入片段；不保存 Key 或完整 API 请求，导出默认不含剧情内容。'],
  retrievalLimit:['历史记忆最多注入几条','上限值，宁缺毋滥；不含人物当前记录。'],
  retrievalBudgetUnits:['历史记忆注入长度上限','\u9ed8\u8ba4 20000 \u5355\u4f4d\uff0c\u6700\u591a 60000\u3002\u8fd1\u671f\u4e8b\u4ef6\u5360 32%\uff0c\u4eba\u7269\u8fd1\u51b5\u548c\u5173\u7cfb\u5360 26%\u3002\u8fdc\u671f\u5173\u8054\u5360 24%\uff0c\u91cd\u70b9\u4e8b\u4ef6\u5360 10%\uff0c\u76ee\u5f55\u5360 8%\u3002\u8bbe\u4e3a 0 \u65f6\u4e0d\u6ce8\u5165\u5386\u53f2\u8bb0\u5fc6\u3002'],
  timeProtection:['注入日期参照','附带事件日期和时间关系。'],
  personaEnabled:['注入人物属性与关系','按在场/询问/顺带提及自动分级带入相关属性与知情。'],
  performanceEnabled:['注入演绎提示','使用有记录依据的变化，不编造内心。'],
  dialogueEnabled:['注入关键对话','仍重要的台词随相关人物带入；历史台词按需使用，不要求复读。'],
  journalEnabled:['注入角色心迹','当前阶段随人物带入，私密心迹不赋予他人知情；过去阶段在回顾时调用。'],
  injectionPosition:['记忆注入位置','默认在玩家本轮输入前，自动避开尾部文风协议。'], injectionRole:['记忆消息角色',''],
  vectorEnabled:['向量检索','按语义寻找记忆；需要配置向量 API。'],
  vectorAutoUpdate:['后台更新索引','启用向量后，记忆变化会自动调用向量 API 补建索引，不等待发送聊天时才处理。'],
  rerankEnabled:['重排筛选','再次比较候选记忆的相关性；需要配置重排 API。'],
  distributedEnabled:['分类检索','先从事件、人物、约定和资料等分类找候选，再统一筛选。'],
  distributedStrategy:['分类检索方式',''],
  retrievalTimeoutMs:['总检索超时（毫秒）','0 表示分别使用向量与重排的超时设置。'],
  vectorTimeoutMs:['向量超时（毫秒）',''], rerankTimeoutMs:['重排超时（毫秒）',''],
  worldMode:['故事类型','同人的原作设定不等于当前聊天已经发生的事实。'],
  knowledgeEnabled:['检索已导入资料','全局资料库作为原作参照，不会合并其他聊天的经历。'],
  aliases:['人物别名','每行填写：主名=别名,别名。'],
  dictionaryEnabled:['使用自动字典','总结和资料分析时生成；别称有歧义时不自动归并。'],
  tagRecallEnabled:['标签辅助召回','结合本轮相关主题补充候选，仍保留普通语义检索。'],
  externalStatePaths:['额外读取哪些变量','默认不额外读取：普通卡和动态人设都可正常使用。需要时填写 chatMetadata 或 lastMessageExtra 的具体路径；只读、不改 MVU。'],
  storyDate:['缺少正文日期时的参照','默认留空＝自动以正文日期为准。仅在剧情明确、正文没有日期时手填；不会用现实日期猜填，也不覆盖正文。'],
  deadlineMs:['模型请求超时（毫秒）','120000 即 2 分钟。'],
  summaryDeadlineMs:['后台总结与复核超时（毫秒）','600000 即单次最多等待 10 分钟，可修改；不延长召回的等待时间。'],
  chatRequestsPerMinute:['同一接口每分钟聊天请求上限','填服务商的 RPM；0 不猜测固定配额。总结、合并与助手按相同接口和 Key 共用队列，异常后自动等待；向量和重排不受此项限制。'],
  summaryBatchSize:['每多少楼记录一次','10 楼一批：1–300 楼会分成 30 批。'],
};
Object.assign(names,{'chat-stream':'流式接收（推荐）','chat-buffered':'非流式','legacy-json':'旧版 JSON 模式'});
Object.assign(names,{narrative:'剧情主导 · MVU作参考（推荐）',strict:'严格遵守 MVU 阶段（兼容）'});

export function setting(key, label, help, placeholder = '') {
  if(key==='summaryPresets')return '<p class="memo-help">总提示词和各模块填写规则，可到“总结 → 主总结设置”修改。</p>';
  const d = registry[key]; if (!d || d.persisted === false) throw new Error(`未知设置：${key}`);
  const [name, hint] = [label ?? copy[key]?.[0] ?? d.label, help ?? copy[key]?.[1] ?? ''];
  let input;
  const attr = `data-setting="${key}"`;
  if (d.type === 'boolean') input = `<input type="checkbox" ${attr} ${d.defaultValue ? 'checked' : ''}>`;
  else if (d.type === 'enum') input = `<select ${attr}>${d.values.map(v => `<option ${v==='legacy-json'?'hidden':''} value="${esc(v)}" ${v === d.defaultValue ? 'selected' : ''}>${esc(names[v] ?? v)}</option>`).join('')}</select>`;
  else if (['recordingRules','aliases','externalStatePaths'].includes(key)) input = `<textarea rows="4" ${attr} maxlength="${d.maxLength}">${esc(d.defaultValue)}</textarea>`;
  else input = `<input ${attr} type="${['integer','number'].includes(d.type) ? 'number' : key === 'storyDate' ? 'date' : 'text'}" ${d.min !== undefined ? `min="${d.min}" max="${d.max}" step="${d.type === 'integer' ? 1 : 'any'}"` : `maxlength="${d.maxLength}"`} value="${esc(d.defaultValue)}" placeholder="${esc(placeholder)}" autocomplete="off">`;
  const html=`<label class="memo-field ${d.type === 'boolean' ? 'memo-toggle' : ''}"><span>${esc(name)}${hint ? `<small class="memo-help">${esc(hint)}</small>` : ''}</span>${input}</label>`;
  return key==='aliases'?`<details class="memo-option-group"><summary>手动字典文本（高级）</summary>${html}</details>`:html;
}
const fields = keys => keys.map(key => setting(key)).join('');
const chatFormats={base:'OpenAI 兼容',exact:'OpenAI 兼容 · 完整端点',anthropic:'Anthropic Messages',responses:'OpenAI Responses',gemini:'Gemini 原生'};
function chatFormatField(prefix){
  const key=prefix+'EndpointMode';
  const options=registry[key].values.map(value=>`<option value="${value}">${chatFormats[value]}</option>`).join('');
  return field('接口格式',`<select data-setting="${key}">${options}</select>`);
}
const advanced = (title, keys) => `<details class="memo-advanced memo-option-group"><summary>${title}</summary>${fields(keys)}</details>`;
const card = (title, body) => `<details class="memo-card memo-option-group"><summary><h4>${title}</h4></summary>${body}</details>`;

export const SETTING_GROUPS = Object.freeze({
  memo2: ['autoStripRpgBlocks'],
  recording: ['summaryCurrentOnly','recordingRules','focusMode','inputBudgetUnits','outputBudgetUnits','summaryBatchSize'],
  automatic: ['autoSummaryEnabled','autoSummaryEvery','autoKeepRecent'],
  injection: ['injectionEnabled','injectionPosition','retrievalLimit','retrievalBudgetUnits','starButtonEnabled','directoryInjectionEnabled','rawDetailSniperEnabled','proseCleanEnabled','timeProtection','personaEnabled','performanceEnabled','dialogueEnabled','journalEnabled','injectionRole','injectionLogEnabled','skillEvidenceEnabled'],
  vectors: ['vectorEnabled','vectorAutoUpdate'],
  retrieval: ['rerankEnabled','tagRecallEnabled','distributedEnabled','distributedStrategy','vectorTimeoutMs','rerankTimeoutMs'],
  world: ['knowledgeEnabled'],
  dictionary: ['dictionaryEnabled','aliases'],
  compatibility: ['externalStatePaths','storyDate'],
});
export function settingsSection(kind) {
  const keys = SETTING_GROUPS[kind];
  if (kind === 'memo2') return card('正文设置',fields(keys));
  if (kind === 'recording') return card('共同记录偏好',fields(keys));
  if (kind === 'automatic') return card('自动总结',setting('autoSummaryEnabled').replace('<input','<input disabled')+fields(['autoSummaryEvery','autoKeepRecent'])+field('当前聊天从哪楼起算','<input data-auto-start type="number" min="0" value="1">')+'<p class="memo-help">新聊天默认从第 1 楼；需要包含开场白可填 0。老聊天会接着已连续总结的楼层处理。改起点只改变后续处理范围，不伪造此前的总结。</p><div class="memo-packet" data-auto-progress role="status"></div><div class="memo-actions"><button type="button" data-action="auto-save">保存自动设置</button></div><div class="memo-actions"><button type="button" data-action="auto-start">启用自动</button><button type="button" data-action="auto-pause">暂停自动</button><button type="button" data-action="auto-process">处理下一批</button></div>');
  if (kind === 'injection') return card('注入内容',fields(['injectionEnabled','injectionPosition','retrievalLimit','retrievalBudgetUnits','starButtonEnabled','directoryInjectionEnabled','rawDetailSniperEnabled','proseCleanEnabled','timeProtection','personaEnabled','performanceEnabled','dialogueEnabled','journalEnabled','skillEvidenceEnabled'])+'<div hidden data-injection-internals>'+fields(['injectionRole','injectionLogEnabled'])+'</div>');
  if (kind === 'vectors') return card('向量索引',fields(keys));
  if (kind === 'retrieval') return card('召回策略',fields(['rerankEnabled','distributedEnabled','vectorTimeoutMs','rerankTimeoutMs']) + advanced('主题辅助',['tagRecallEnabled']) + advanced('分类检索',['distributedStrategy']));
  if(kind==='dictionary')return card('字典设置',fields(keys));
  if(kind==='compatibility')return card('剧情日期',`<p class="memo-help">推荐：自动读取聊天正文；没有日期就保持未知。这是有效默认值，不需要你设置今天的日期。</p>${setting('storyDate')}`)+card('变量读取',`<p class="memo-help">推荐：不额外读取。它不是 MVU 安装器，也不负责驱动阶段。若你的卡需要让总结模型参考少量变量，可选择下方模板，再把路径缩小到必要字段。</p>${field('可选路径模板','<select data-variable-template><option value="">不添加模板（推荐）</option><option value="lastMessageExtra.stat_data">最后一楼 MVU 数据 · lastMessageExtra.stat_data</option><option value="chatMetadata.stat_data">聊天元数据 · chatMetadata.stat_data</option></select>')}${button('variable-template','填入所选模板')}${setting('externalStatePaths')}<p class="memo-help">路径因卡而异，模板不保证存在；不要导入整个变量树。未知路径不会杜撰数值，已有自定义路径不会被更新重置。</p>`);
  return card('知识库参与召回', fields(keys));
}

export const API_INFO = Object.freeze({
  summary: { prefix:'provider', title:'日常总结模型', help:'按事件归档与演进更新，同步维护关系演变与长期伏笔。', resource:'/chat/completions' },
  dynamicPersona: {prefix:'dynamicPersona',title:'动态人设模型',help:'负责 1对1 角色 YAML 深度演进与声口打磨。留空时沿用日常总结连接；也可单独配置。',resource:'/chat/completions'},
  embedding: { prefix:'embedding', title:'向量模型', help:'按意思寻找相关记忆。可点击补齐推荐值，再填写对应服务商的 Key；也可使用其他服务商。', resource:'/embeddings' },
  rerank: { prefix:'rerank', title:'重排模型', help:'配置后从候选记忆里挑出更相关的内容；未配置时使用本地检索。', resource:'/rerank' },
});
export function apiSettingsHTML() {
  const renderCard=([kind, {prefix, title, help, resource}]) => `<details class="memo-api-card memo-api-row memo-option-group" data-api-card="${kind}"><summary class="memo-api-channel"><span><strong>${title}</strong><small data-api-summary="${kind}">${esc(apiConnectionSummary(kind))}</small></span><span class="memo-api-edit-hint">编辑</span></summary><div class="memo-api-editor"><p class="memo-help">${help}</p>${kind==='summary'?`<div data-summary-api-presets><label class="memo-field"><span>连接预设</span><select data-api-preset-select><option value="">选择已保存的连接预设</option></select></label><label class="memo-field"><span>预设名称</span><input data-api-preset-name maxlength="60" placeholder="例如 Gemini 或 DeepSeek" autocomplete="off"></label><div class="memo-actions"><button type="button" data-api-preset-save>保存预设</button><button type="button" data-api-preset-load disabled>读取到日常总结</button></div><p class="memo-help" data-api-preset-status role="status">保存地址、模型、Key 和总结请求参数；仅存本机，不加入导出。同名保存会更新预设。</p></div>`:''}
    <div data-api-fields="${kind}">
    <div data-api-connection="${kind}">
    ${registry[`${prefix}EndpointMode`].values.includes('gemini')?chatFormatField(prefix):''}
    ${setting(`${prefix}Endpoint`, 'API 地址', registry[`${prefix}EndpointMode`].values.includes('gemini')?'填写服务提供的地址。Gemini 原生可填反代基础地址，例如 http://127.0.0.1:8080。':`基础地址只补 ${resource}，不自动添加 /v1。`, '填写你的服务商地址')}
    ${field('API Key', `<input type="password" autocomplete="new-password" data-key="${kind}" placeholder="无需认证的服务可以留空"><small class="memo-help">随 API 保存到本机酒馆数据，重启自动恢复；不加入助手消息或拾忆导出。${['embedding','rerank'].includes(kind) ? '硅基流动需要填写 Key。' : ''}</small>`)}
    <p class="memo-help" data-key-status="${kind}" role="status"></p>
    </div>
    <div class="memo-model-picker"><div class="memo-top"><span>选择模型</span>${button(`models-${kind}`, '拉取模型列表')}</div>
    <label class="memo-field"><span class="memo-sr-only">${title}模型列表</span><select data-model-list="${kind}" disabled><option value="">先拉取模型列表，也可以在下方直接输入</option></select></label>
    ${setting(`${prefix}Model`, '模型名称', '', '选择列表中的模型，或手动填写')}
    <p class="memo-help" role="status" data-model-status="${kind}"></p></div>
    <details hidden class="memo-advanced memo-option-group" data-api-internals><summary hidden>连接参数</summary>${registry[`${prefix}EndpointMode`].values.includes('gemini')?'':setting(`${prefix}EndpointMode`, '地址如何使用', `默认只补 ${resource}，绝不补 /v1。填完整接口地址时可选“不补路径”。`)}${setting(`${prefix}AuthMode`, 'Key 发送方式', '一般保持“标准 Key”；不需要 Key 可留空或选“无需 Key”。只有服务商明确要求时才改用 x-api-key。')}${field('模型列表地址（可选）', `<input data-models-url="${kind}" placeholder="留空时按 API 地址推导 /models" autocomplete="off">`)}${['embedding','rerank'].includes(kind) ? button(`recommend-${kind}`, '补齐推荐值') : ''}${button(`forget-key-${kind}`,'清除已保存 Key')}</details>
    </div><div class="memo-actions">${button(`save-api-${kind}`, '保存', true)}${button(`test-${kind}`, '测试连接')}</div></div></details>`;
  return `<div class="memo-connection-list" data-api-connections>${Object.entries(API_INFO).map(renderCard).join('')}</div><div hidden>${fields(['summaryRequestMode','chatRequestsPerMinute','summaryDeadlineMs','deadlineMs'])}</div>`;
}

// Presentation only. A configured model is not a successful connection test.
// Only public settings and credential-presence metadata are inspected here.
export function apiConnectionSummary(kind, state = {}, readSetting) {
  const settings=state.settings??state;
  const value=key=>readSetting?readSetting(key):settings[key]??registry[key]?.defaultValue;
  const text=key=>String(value(key)??'').trim();
  const provider=()=>text('providerModel');
  let model=text(`${API_INFO[kind].prefix}Model`), context='';
  if(kind==='dynamicPersona'&&!text('dynamicPersonaEndpoint')&&!model&&!state.credentialPresent?.dynamicPersona){model=provider();context='沿用总结';}
  const enabledKey={dynamicPersona:'dynamicPersonaEnabled',embedding:'vectorEnabled',rerank:'rerankEnabled'}[kind];
  if(enabledKey&&!value(enabledKey))context=context?'未启用 · '+context:'未启用';
  return [context,model||'未设置模型'].filter(Boolean).join(' · ');
}

// Call after the owning view fills saved settings or changes a draft. This never
// replaces inputs, expands groups, reads Key values, saves settings or requests
// models. Current DOM values win so dirty drafts stay visible in the row.
export function paintApiConnectionSummaries(panel, state = {}) {
  const settings=state.settings??state;
  const read=key=>{const field=panel.querySelector(`[data-setting="${key}"]`);return field?(field.type==='checkbox'?field.checked:field.value):settings[key]??registry[key]?.defaultValue;};
  for(const [kind,{prefix}]of Object.entries(API_INFO)){
    const summary=panel.querySelector(`[data-api-summary="${kind}"]`);if(!summary)continue;
    const enabledKey={dynamicPersona:'dynamicPersonaEnabled',embedding:'vectorEnabled',rerank:'rerankEnabled'}[kind];
    const keys=[`${prefix}Endpoint`,`${prefix}Model`,`${prefix}EndpointMode`,`${prefix}AuthMode`,...(enabledKey?[enabledKey]:[])];
    const dirty=keys.some(key=>Object.hasOwn(settings,key)&&String(read(key))!==String(settings[key]));
    summary.textContent=apiConnectionSummary(kind,state,read)+(dirty?' · 未保存':'');
  }
}

// Upgrade opt-in: never replace a custom endpoint, model, or a deliberate zero/false.
export function missingRecommendations(settings, kind) {
  if (!['embedding','rerank'].includes(kind)) return {};
  const endpointKey = `${kind}Endpoint`, modelKey = `${kind}Model`;
  const endpoint = String(settings[endpointKey] ?? '').trim();
  const model = String(settings[modelKey] ?? '').trim();
  const recommendedEndpoint = 'https://api.siliconflow.cn/v1';
  const recommendedModel=kind==='embedding'?'BAAI/bge-m3':'BAAI/bge-reranker-v2-m3';
  if (!endpoint && !model) return { [endpointKey]: recommendedEndpoint, [modelKey]: recommendedModel };
  if (endpoint === recommendedEndpoint && !model) return { [modelKey]: recommendedModel };
  return {};
}
