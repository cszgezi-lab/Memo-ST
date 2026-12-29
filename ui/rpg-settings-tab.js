import { readViewState } from '../src/product-view-scheduling.js';
import { missingRecommendations } from '../src/product-settings-ui.js';
import { getNarrativeConfig, defaultNarrativeRegexConfig, parseXmlTagNames, buildXmlTagRegex, extractXmlRuleTags, normalizeNarrativeConfig } from '../src/narrative-extraction.js';
import { defaultSummaryPreset, readSummaryPresets, validateSummaryPreset, summaryPresetPreview } from '../src/summary-presets.js';
import { MEMO2_SUMMARY_SYSTEM_PROMPT } from '../src/memo2-summary.js';
import { resolveProviderEndpoint } from '../src/provider.js';
import { credentialOrigin } from '../src/product-credentials.js';
import { failureText } from '../src/product-feedback.js';
import { clone } from '../src/utils.js';
import { esc, foldCardHTML, clipText } from './rpg-ui-helpers.js';

function resolvedTargetPreview(kind, st, d) {
  const prefix = kind === 'summary' ? 'provider' : 'rerank';
  const endpoint = String((Object.hasOwn(d, `${prefix}Endpoint`) ? d[`${prefix}Endpoint`] : st[`${prefix}Endpoint`]) ?? '').trim();
  if (!endpoint) return '';
  const endpointMode = (Object.hasOwn(d, `${prefix}EndpointMode`) ? d[`${prefix}EndpointMode`] : st[`${prefix}EndpointMode`]) || 'base';
  const model = String((Object.hasOwn(d, `${prefix}Model`) ? d[`${prefix}Model`] : st[`${prefix}Model`]) ?? '').trim();
  try {
    return resolveProviderEndpoint({ endpoint, endpointMode, model }, kind === 'rerank' ? 'rerank' : 'chat');
  } catch {
    return '';
  }
}

function diagnoseApiTestError(kind, error, targetUrl) {
  const status = Number(error?.details?.status ?? error?.status ?? error?.statusCode ?? 0);
  const transport = error?.details?.transport || '';
  const baseMsg = failureText(error);
  if (status === 401 || status === 403) {
    return `HTTP ${status} 认证失败，请核对 Key 或展开「连接参数」切换鉴权方式`;
  }
  if (status === 404) {
    return `HTTP 404 地址不存在${targetUrl ? `（实际请求 ${targetUrl}）` : ''}，请检查是否漏填 /v1，或展开「连接参数」改为完整地址`;
  }
  if (kind === 'rerank' && (error?.code === 'network.request_failed' || transport === 'browser_direct' && !status && error?.code !== 'MODEL_UNAVAILABLE' && error?.code !== 'PROVIDER_PROFILE_INVALID')) {
    return `${baseMsg} 重排走浏览器直连，需要接口支持跨域 CORS（如硅基流动 https://api.siliconflow.cn/v1）；若填了自建反代请确认已开启 CORS${targetUrl ? `（目标 ${targetUrl}）` : ''}`;
  }
  return targetUrl && status ? `HTTP ${status}：${baseMsg}` : baseMsg;
}

function safeNarrativeConfig(raw) {
  try { return getNarrativeConfig(raw); }
  catch { return defaultNarrativeRegexConfig(); }
}

function rulesFromConfig(cfg) {
  if (!cfg || cfg.version !== 2) return [];
  if (Array.isArray(cfg.rules)) return cfg.rules.map(r => ({ ...r }));
  return ['includeRegex', 'excludeRegex']
    .filter(k => cfg[k]?.trim())
    .map(k => ({ id: k, kind: k === 'includeRegex' ? 'include' : 'exclude', expression: cfg[k] }));
}

export function mountRpgSettingsTab({ root, app, run, toast, download, host }) {
  const ui = {
    folds: { 'set-api': false, 'set-tags': false, 'set-archive': false, 'set-backup': false, 'set-preset': false },
    apiCard: 'summary', // 'summary' | 'rerank'
    apiDraft: { summary: {}, rerank: {} },
    apiTestResult: { summary: null, rerank: null },
    apiConnOpen: {},
    modelsList: { summary: [], rerank: [] },
    presetsApi: [],
    selectedApiPreset: '',
    tagEdit: null, // { isNew, id, kind, tags, expression }
    tagPreviewFloor: '',
    tagPreviewOut: '',
    archiveFileObj: null,
    archivePlan: null,
    archiveStatus: '',
    presetOpen: false,
    presetSelected: '',
    presetPreviewText: '',
    compatOpen: false,
  };

  let lastSig = '';
  let apiPresetsLoaded = false;

  async function refreshApiPresets() {
    if (typeof app.listSummaryApiPresets !== 'function') return;
    try {
      const list = await app.listSummaryApiPresets();
      ui.presetsApi = Array.isArray(list) ? list : (list?.items ?? []);
      if (!ui.selectedApiPreset && ui.presetsApi.length) ui.selectedApiPreset = ui.presetsApi[0].id || ui.presetsApi[0].name || '';
      paint(readViewState(app), true);
    } catch {}
  }

  function renderApiBody(s) {
    const st = s.settings ?? {};
    const k = ui.apiCard;
    const isSummary = k === 'summary';
    const d = ui.apiDraft[k] || {};
    const val = (field, fallback = '') => (Object.hasOwn(d, field) ? d[field] : (st[field] ?? fallback));
    const connOpen = Boolean(ui.apiConnOpen[k]);
    const reqMode = st.summaryRequestMode || (st.summaryStreaming === false ? 'chat-buffered' : 'chat-stream');
    const fetchedModels = ui.modelsList[k] || [];
    const epField = isSummary ? 'providerEndpoint' : 'rerankEndpoint';
    const curEp = String(val(epField, '')).trim();
    const savedEp = String(st[epField] ?? '').trim();
    const originChanged = Boolean(s.credentialPresent?.[k] && curEp && savedEp && credentialOrigin(curEp) !== credentialOrigin(savedEp) && !(d._key || '').trim());
    const keyStatusText = originChanged ? '地址已变，请重填 Key' : (s.credentialPresent?.[k] ? '已保存' : '未填');
    const keyStatusColor = originChanged ? '#f3c870' : (s.credentialPresent?.[k] ? '#98eec6' : '#8ea5be');
    const targetPreview = resolvedTargetPreview(k, st, d);
    const testRes = ui.apiTestResult[k];
    const testBanner = testRes ? `
      <div class="bubble-card" style="margin-top:8px;border-color:${testRes.ok ? 'rgba(126,226,184,.48)' : 'rgba(242,156,168,.55)'};background:${testRes.ok ? 'rgba(30,72,62,.36)' : 'rgba(92,28,42,.38)'}">
        <p style="font-size:11.5px;color:${testRes.ok ? '#a8f2d4' : '#ffb8c4'};line-height:1.5">${esc(testRes.text)}</p>
      </div>` : '';

    const connFold = `
      <div class="mini-fold ${connOpen ? 'open' : ''}">
        <div class="mini-fold-head" data-api-conn-toggle="${k}">
          <span>连接参数</span>
          <span>${connOpen ? '收起' : '展开'}</span>
        </div>
        ${connOpen ? `
          <div class="mini-fold-body">
            ${!isSummary ? `
              <div class="field-row">
                <label>地址模式</label>
                <select class="rpg-select" data-api-f="rerankEndpointMode">
                  ${[['base', '自动补 /rerank'], ['exact', '完整地址（不补路径）']].map(([v, l]) => `<option value="${v}" ${(val('rerankEndpointMode', 'base') || 'base') === v ? 'selected' : ''}>${l}</option>`).join('')}
                </select>
              </div>` : ''}
            <div class="field-row" style="margin-bottom:0">
              <label>鉴权方式</label>
              <select class="rpg-select" data-api-f="${isSummary ? 'providerAuthMode' : 'rerankAuthMode'}">
                ${[['bearer', '标准 Bearer'], ['api-key', 'x-api-key'], ['none', '无需 Key']].map(([v, l]) => `<option value="${v}" ${(val(isSummary ? 'providerAuthMode' : 'rerankAuthMode', 'bearer') || 'bearer') === v ? 'selected' : ''}>${l}</option>`).join('')}
              </select>
            </div>
          </div>` : ''}
      </div>`;

    return `
      <div class="sub-pills" style="margin-bottom:11px">
        <button type="button" class="s-pill ${isSummary ? 'active' : ''}" data-api-tab="summary">总结 API</button>
        <button type="button" class="s-pill ${!isSummary ? 'active' : ''}" data-api-tab="rerank">重排 API</button>
      </div>
      ${isSummary ? `
        <div class="field-grid-2">
          <div class="field-row">
            <label>连接预设</label>
            <select class="rpg-select" data-api-preset-select>
              ${ui.presetsApi.length
                ? ui.presetsApi.map(p => `<option value="${esc(p.id || p.name)}" ${(p.id || p.name) === ui.selectedApiPreset ? 'selected' : ''}>${esc(p.name || p.id)}</option>`).join('')
                : '<option value="">尚未保存预设</option>'}
            </select>
          </div>
          <div class="field-row">
            <label>渠道</label>
            <select class="rpg-select" data-api-f="providerEndpointMode">
              ${[['base', 'OpenAI 兼容'], ['gemini', 'Gemini 原生'], ['anthropic', 'Claude'], ['responses', 'Responses'], ['exact', '完整端点']].map(([v, l]) => `<option value="${v}" ${(val('providerEndpointMode', 'base') || 'base') === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="action-strip" style="margin-top:0;margin-bottom:10px">
          <button type="button" class="rpg-btn sm" data-api-preset-load ${!ui.presetsApi.length ? 'disabled' : ''}>读取预设</button>
          <button type="button" class="rpg-btn sm" data-api-preset-save>保存预设</button>
        </div>
        <div class="field-row"><label>反代 / URL</label><input class="rpg-input" data-api-f="providerEndpoint" value="${esc(val('providerEndpoint', ''))}" placeholder="https://api.example.com/v1" /></div>
        <div class="field-row"><label>API Key <span style="font-size:10.5px;color:${keyStatusColor}">${keyStatusText}</span></label><input class="rpg-input" type="password" data-api-key="summary" value="${esc(d._key || '')}" placeholder="${s.credentialPresent?.summary && !originChanged ? '留空保持已保存 Key' : '输入 API Key'}" /></div>
        <div class="field-row">
          <label>模型 <button type="button" class="head-act" data-api-models="summary">拉取模型</button></label>
          <input class="rpg-input" data-api-f="providerModel" value="${esc(val('providerModel', ''))}" placeholder="输入模型名称" />
          ${fetchedModels.length ? `<select class="rpg-select" style="margin-top:5px" data-api-model-pick="providerModel"><option value="">从已拉取列表选择（${fetchedModels.length}）</option>${fetchedModels.map(m => `<option value="${esc(m)}" ${m === val('providerModel', '') ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select>` : ''}
        </div>
        <div class="field-row">
          <label>请求方式</label>
          <div class="seg-3" style="grid-template-columns:repeat(2,1fr)">
            <button type="button" class="seg-opt ${reqMode === 'chat-stream' ? 'active' : ''}" data-req-mode="chat-stream">流式</button>
            <button type="button" class="seg-opt ${reqMode === 'chat-buffered' ? 'active' : ''}" data-req-mode="chat-buffered">非流式</button>
          </div>
        </div>
        <div class="action-strip">
          <button type="button" class="rpg-btn primary" data-api-save="summary">保存</button>
          <button type="button" class="rpg-btn" data-api-test="summary">测试</button>
          <button type="button" class="rpg-btn sm" data-api-forget="summary">清除 Key</button>
        </div>
        ${testBanner}
        ${connFold}` : `
        <div class="field-row">
          <label>重排 URL <button type="button" class="head-act" data-api-recommend="rerank">填硅基推荐</button></label>
          <input class="rpg-input" data-api-f="rerankEndpoint" value="${esc(val('rerankEndpoint', ''))}" placeholder="https://api.siliconflow.cn/v1" />
          ${targetPreview ? `<div style="font-size:10.5px;color:#7fa2c2;margin-top:3px;word-break:break-all">请求地址：${esc(targetPreview)}</div>` : ''}
        </div>
        <div class="field-row"><label>API Key <span style="font-size:10.5px;color:${keyStatusColor}">${keyStatusText}</span></label><input class="rpg-input" type="password" data-api-key="rerank" value="${esc(d._key || '')}" placeholder="${s.credentialPresent?.rerank && !originChanged ? '留空保持已保存 Key' : '输入重排 Key'}" /></div>
        <div class="field-row">
          <label>模型 <button type="button" class="head-act" data-api-models="rerank">拉取</button></label>
          <input class="rpg-input" data-api-f="rerankModel" value="${esc(val('rerankModel', ''))}" placeholder="BAAI/bge-reranker-v2-m3" />
          ${fetchedModels.length ? `<select class="rpg-select" style="margin-top:5px" data-api-model-pick="rerankModel"><option value="">从已拉取列表选择（${fetchedModels.length}）</option>${fetchedModels.map(m => `<option value="${esc(m)}" ${m === val('rerankModel', '') ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select>` : ''}
        </div>
        <div class="action-strip">
          <button type="button" class="rpg-btn primary" data-api-save="rerank">保存</button>
          <button type="button" class="rpg-btn" data-api-test="rerank">测试</button>
          <button type="button" class="rpg-btn sm" data-api-forget="rerank">清除 Key</button>
        </div>
        ${testBanner}
        ${connFold}`}`;
  }

  function renderTagsBody(s) {
    const st = s.settings ?? {};
    const cfg = safeNarrativeConfig(st.narrativeExtraction);
    const rules = rulesFromConfig(cfg);
    const ed = ui.tagEdit;

    const ruleEdHTML = () => `
      <div class="bubble-card is-editing">
        <div class="new-type-row">
          <button type="button" class="new-type-pill ${ed.kind !== 'include' ? 'active' : ''}" data-tag-kind="exclude">排除</button>
          <button type="button" class="new-type-pill ${ed.kind === 'include' ? 'active' : ''}" data-tag-kind="include">提取</button>
        </div>
        <input class="inline-title" data-tag-names value="${esc(ed.tags || '')}" placeholder="输入标签名（多个用逗号或空格分隔）" />
        <div style="font-size:10.5px;color:#7fa2c2;margin-bottom:4px">自动生成正则（可直接手改）</div>
        <textarea class="inline-body code" data-tag-expr rows="2" placeholder="输入标签后自动生成正则">${esc(ed.expression || '')}</textarea>
        <div class="inline-foot">
          <div class="inline-foot-l">${!ed.isNew ? `<button type="button" class="inline-link-btn del" data-tag-del="${esc(ed.id)}">删除</button>` : ''}</div>
          <div class="inline-foot-r">
            <button type="button" class="inline-link-btn" data-tag-cancel>取消</button>
            <button type="button" class="inline-save-btn" data-tag-save>保存</button>
          </div>
        </div>
      </div>`;

    return `
      <div class="sw-pair" style="margin-bottom:10px">
        <div class="sw-row">
          <strong style="font-size:12px">过滤非正文块</strong>
          <button type="button" class="sw ${st.autoStripRpgBlocks !== false ? '' : 'off'}" data-set-toggle="autoStripRpgBlocks"></button>
        </div>
        <div class="sw-row">
          <strong style="font-size:12px">过滤重复双语</strong>
          <button type="button" class="sw ${st.stripBilingual !== false ? '' : 'off'}" data-set-toggle="stripBilingual"></button>
        </div>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px">
        <button type="button" class="rpg-btn sm primary" data-tag-add>新增标签</button>
        <div style="display:flex;align-items:center;gap:6px">
          <input class="rpg-input" type="number" min="0" style="width:76px;padding:5px 8px" data-tag-prev-floor value="${esc(ui.tagPreviewFloor)}" placeholder="楼层" />
          <button type="button" class="rpg-btn sm" data-tag-prev-run>预览</button>
        </div>
      </div>
      ${ui.tagPreviewOut ? `<pre class="yaml-box" style="margin:0 0 10px">${esc(ui.tagPreviewOut)}</pre>` : ''}
      <div class="entry-list">
        ${ed?.isNew ? ruleEdHTML() : ''}
        ${rules.length ? rules.map(r => (!ed?.isNew && ed?.id === r.id) ? ruleEdHTML() : (() => {
          const xml = extractXmlRuleTags(r.expression);
          const label = xml?.tags?.length ? xml.tags.join(', ') : clipText(r.expression, 32);
          const modeLabel = r.kind === 'include' ? '提取' : '排除';
          return `
            <div class="tag-rule-row" data-tag-open="${esc(r.id)}">
              <div class="tag-rule-l">
                <span class="clue-tag ${r.kind === 'include' ? 'mint' : 'amber'}">${modeLabel}</span>
                <strong>${esc(label)}</strong>
              </div>
              <button type="button" class="inline-link-btn del" data-tag-del="${esc(r.id)}">删除</button>
            </div>`;
        })()).join('') : '<div style="padding:12px;text-align:center;font-size:11.5px;color:#7e98b4">默认读取全部干净正文，可点「新增标签」自定义过滤</div>'}
      </div>`;
  }

  function renderArchiveBody() {
    return `
      <div class="entry-list">
        <div class="bubble-card">
          <strong>导出记忆档</strong>
          <div class="action-strip"><button type="button" class="rpg-btn sm primary" data-arc-export>导出 JSON</button></div>
        </div>
        <div class="bubble-card">
          <strong>导入存档（不消耗额度）</strong>
          ${ui.archiveStatus ? `<p style="margin-top:5px;color:#9be7f8">${esc(ui.archiveStatus)}</p>` : ''}
          <div class="action-strip">
            <button type="button" class="rpg-btn sm" data-arc-select>选择存档比对</button>
            ${ui.archivePlan && ui.archivePlan.matchedThrough >= 0 ? `<button type="button" class="rpg-btn sm primary" data-arc-apply>覆盖导入</button>` : ''}
          </div>
          <input type="file" accept="application/json,.json" data-arc-file hidden />
        </div>
      </div>`;
  }

  function renderBackupBody(s) {
    const delBatches = (s.batches ?? []).filter(b => b.status === 'deleted');
    const delRecs = s.deletedRecords ?? [];
    return `
      <div class="action-strip" style="margin-top:0;margin-bottom:10px">
        <button type="button" class="rpg-btn" data-bk-settings>导出纯配置</button>
        <button type="button" class="rpg-btn primary" data-bk-chat>导出聊天备份</button>
        <button type="button" class="rpg-btn sm" data-bk-diag>排障包</button>
      </div>
      <div class="line-head"><span>回收站</span><div class="line-rule"></div><span class="sec-count">${delBatches.length + delRecs.length}</span></div>
      <div class="entry-list">
        ${delBatches.map(b => `
          <div class="bubble-card">
            <div class="clue-meta" style="margin:0">
              <strong style="margin:0;color:#eef6ff">批次 ${Number.isInteger(b.startIndex) ? `${b.startIndex}–${b.endIndex} 楼` : b.id}</strong>
              <button type="button" class="rpg-btn sm" data-restore-batch="${esc(b.id)}">恢复</button>
            </div>
          </div>`).join('')}
        ${delRecs.slice(0, 20).map(r => `
          <div class="bubble-card">
            <div class="clue-meta" style="margin:0">
              <strong style="margin:0;color:#eef6ff">${esc(clipText(r.title || r.description || r.text || r.id, 32))}</strong>
              <button type="button" class="rpg-btn sm" data-restore-rec="${esc(r.id)}">恢复</button>
            </div>
          </div>`).join('')}
        ${!delBatches.length && !delRecs.length ? '<div style="padding:10px;text-align:center;font-size:11.5px;color:#7e98b4">回收站为空</div>' : ''}
      </div>`;
  }

  function renderPresetBody(s) {
    const st = s.settings ?? {};
    const lib = readSummaryPresets(st.summaryPresets ?? '');
    if (!ui.presetSelected || !lib.items.some(p => p.id === ui.presetSelected)) ui.presetSelected = lib.activeId;
    const curPreset = lib.items.find(p => p.id === ui.presetSelected) || lib.items[0];
    const m2Prompt = curPreset?.memo2Instructions ?? MEMO2_SUMMARY_SYSTEM_PROMPT;

    return `
      <div class="sw-row"><strong>楼层打星按钮</strong><button type="button" class="sw ${st.starButtonEnabled !== false ? '' : 'off'}" data-set-toggle="starButtonEnabled"></button></div>
      <div class="field-row"><label>记录偏好</label><textarea class="rpg-textarea" data-set-recording-rules rows="2" placeholder="长期记录偏好">${esc(st.recordingRules || '')}</textarea></div>
      <div class="action-strip" style="margin-top:4px">
        <button type="button" class="rpg-btn sm ${ui.presetOpen ? 'active' : ''}" data-preset-toggle>总结预设库</button>
        <button type="button" class="rpg-btn sm primary" data-save-recording-rules>保存</button>
      </div>
      ${ui.presetOpen ? `
        <div class="wb-drawer">
          <div class="field-row">
            <label>选择预设</label>
            <select class="rpg-select" data-preset-sel>
              ${lib.items.map(p => `<option value="${esc(p.id)}" ${p.id === ui.presetSelected ? 'selected' : ''}>${esc(p.name)}${p.id === lib.activeId ? '（当前）' : ''}</option>`).join('')}
            </select>
          </div>
          <div class="action-strip" style="margin-top:0;margin-bottom:8px">
            <button type="button" class="rpg-btn sm" data-preset-act="new">新建</button>
            <button type="button" class="rpg-btn sm" data-preset-act="copy">复制</button>
            <button type="button" class="rpg-btn sm" data-preset-act="rename">重命名</button>
            <button type="button" class="rpg-btn sm" data-preset-act="export">导出</button>
            <button type="button" class="rpg-btn sm" data-preset-act="import">导入</button>
            <button type="button" class="rpg-btn sm" data-preset-act="preview">预览</button>
            <button type="button" class="rpg-btn sm danger" data-preset-act="delete">删除</button>
            <input type="file" accept=".json,application/json" data-preset-file hidden />
          </div>
          <textarea class="rpg-textarea" data-preset-prompt rows="6">${esc(m2Prompt)}</textarea>
          ${ui.presetPreviewText ? `<pre class="yaml-box">${esc(ui.presetPreviewText)}</pre>` : ''}
          <div class="action-strip" style="margin-top:7px">
            <button type="button" class="rpg-btn sm primary" data-preset-act="save">保存并启用</button>
            <button type="button" class="rpg-btn sm" data-preset-act="reset">恢复默认</button>
          </div>
        </div>` : ''}
      <div class="mini-fold ${ui.compatOpen ? 'open' : ''}">
        <div class="mini-fold-head" data-compat-toggle>
          <span>高级与兼容</span>
          <span>${ui.compatOpen ? '收起' : '展开'}</span>
        </div>
        ${ui.compatOpen ? `
          <div class="mini-fold-body">
            <div class="sw-row"><strong>人物属性与声口注入</strong><button type="button" class="sw ${st.personaEnabled !== false ? '' : 'off'}" data-set-toggle="personaEnabled"></button></div>
            <div class="field-row">
              <label>注入位置</label>
              <select class="rpg-select" data-compat-f="injectionPosition">
                ${[['before_last', '最后一条前（推荐）'], ['depth_4', '@D4'], ['start', '顶部']].map(([v, l]) => `<option value="${v}" ${(st.injectionPosition || 'before_last') === v ? 'selected' : ''}>${l}</option>`).join('')}
              </select>
            </div>
            <div class="field-grid-2">
              <div class="field-row"><label>输入上限</label><input class="rpg-input" type="number" data-compat-f="inputBudgetUnits" value="${esc(st.inputBudgetUnits ?? 250000)}" /></div>
              <div class="field-row"><label>回复上限</label><input class="rpg-input" type="number" data-compat-f="outputBudgetUnits" value="${esc(st.outputBudgetUnits ?? 65536)}" /></div>
            </div>
            <div class="field-grid-2">
              <div class="field-row" style="margin-bottom:0"><label>剧情日期参照</label><input class="rpg-input" data-compat-f="storyDate" value="${esc(st.storyDate || '')}" placeholder="留空自动" /></div>
              <div class="field-row" style="margin-bottom:0"><label>MVU 变量路径</label><input class="rpg-input" data-compat-f="externalStatePaths" value="${esc(st.externalStatePaths || '')}" placeholder="留空" /></div>
            </div>
            <div class="action-strip"><button type="button" class="rpg-btn sm primary" data-compat-save>保存高级设置</button></div>
          </div>` : ''}
      </div>`;
  }

  function paint(s, force = false) {
    if (!root) return;
    if (!apiPresetsLoaded) { apiPresetsLoaded = true; void refreshApiPresets(); }
    const st = s.settings ?? {};
    const rulesCount = rulesFromConfig(safeNarrativeConfig(st.narrativeExtraction)).length;
    const trashCount = ((s.batches ?? []).filter(b => b.status === 'deleted').length) + ((s.deletedRecords ?? []).length);
    const sig = `${JSON.stringify(ui.folds)}|${ui.apiCard}|${JSON.stringify(ui.apiConnOpen)}|${JSON.stringify(ui.apiTestResult[ui.apiCard])}|${ui.modelsList[ui.apiCard].length}|${ui.presetsApi.length}|${ui.selectedApiPreset}|${JSON.stringify(ui.tagEdit)}|${Boolean(ui.tagPreviewOut)}|${ui.archiveStatus}|${ui.presetOpen}|${ui.presetSelected}|${Boolean(ui.presetPreviewText)}|${ui.compatOpen}|${st.providerModel}|${st.rerankModel}|${st.summaryRequestMode}|${st.autoStripRpgBlocks}|${st.stripBilingual}|${st.starButtonEnabled}|${st.personaEnabled}|${rulesCount}|${trashCount}|${s.credentialPresent?.summary}|${s.credentialPresent?.rerank}`;
    if (!force && sig === lastSig) return;
    lastSig = sig;

    root.innerHTML = `
      <div class="entry-list">
        ${foldCardHTML({ key: 'set-api', num: '01', title: 'API 设置', meta: '2 接口', open: Boolean(ui.folds['set-api']), body: renderApiBody(s) })}
        ${foldCardHTML({ key: 'set-tags', num: '02', title: '标签过滤', meta: `${rulesCount} 规则`, open: Boolean(ui.folds['set-tags']), body: renderTagsBody(s) })}
        ${foldCardHTML({ key: 'set-archive', num: '03', title: '存档迁移', meta: '3.0 独立库', open: Boolean(ui.folds['set-archive']), body: renderArchiveBody() })}
        ${foldCardHTML({ key: 'set-backup', num: '04', title: '备份 / 回收站', meta: `${trashCount} 项`, open: Boolean(ui.folds['set-backup']), body: renderBackupBody(s) })}
        ${foldCardHTML({ key: 'set-preset', num: '05', title: '提示词预设', open: Boolean(ui.folds['set-preset']), body: renderPresetBody(s) })}
      </div>`;
  }

  function collectApiFields(kind) {
    const prefix = kind === 'summary' ? 'provider' : 'rerank';
    const patch = {};
    // Preserve edits made inside collapsed 连接参数 (e.g. rerankEndpointMode / rerankAuthMode)
    for (const [k, v] of Object.entries(ui.apiDraft[kind] || {})) {
      if (k.startsWith(prefix) && typeof v === 'string') patch[k] = v.trim();
    }
    for (const el of root.querySelectorAll('[data-api-f]')) {
      const k = el.dataset.apiF;
      if (k && k.startsWith(prefix)) patch[k] = el.value.trim();
    }
    return patch;
  }

  root.addEventListener('input', event => {
    const apiF = event.target.closest?.('[data-api-f]');
    if (apiF) {
      const k = ui.apiCard;
      ui.apiDraft[k][apiF.dataset.apiF] = apiF.value;
      ui.apiTestResult[k] = null;
      const draftKey = (ui.apiDraft[k]._key || '').trim();
      if (draftKey && (apiF.dataset.apiF === 'providerEndpoint' || apiF.dataset.apiF === 'rerankEndpoint')) {
        try { app.setKey(k, draftKey, apiF.value.trim()); } catch {}
      }
      return;
    }
    const apiK = event.target.closest?.('[data-api-key]');
    if (apiK) {
      const k = apiK.dataset.apiKey;
      ui.apiDraft[k]._key = apiK.value;
      ui.apiTestResult[k] = null;
      const ep = collectApiFields(k)[k === 'summary' ? 'providerEndpoint' : 'rerankEndpoint'] || readViewState(app).settings?.[k === 'summary' ? 'providerEndpoint' : 'rerankEndpoint'] || '';
      try { app.setKey(k, apiK.value.trim(), ep); } catch {}
      return;
    }
    const tagNames = event.target.closest?.('[data-tag-names]');
    if (tagNames && ui.tagEdit) {
      ui.tagEdit.tags = tagNames.value;
      const { tags } = parseXmlTagNames(tagNames.value);
      if (tags.length) {
        const expr = buildXmlTagRegex(tags, { kind: ui.tagEdit.kind || 'exclude' });
        ui.tagEdit.expression = expr;
        const box = root.querySelector('[data-tag-expr]');
        if (box) box.value = expr;
      }
      return;
    }
    const tagExpr = event.target.closest?.('[data-tag-expr]');
    if (tagExpr && ui.tagEdit) { ui.tagEdit.expression = tagExpr.value; return; }
    const pf = event.target.closest?.('[data-tag-prev-floor]');
    if (pf) { ui.tagPreviewFloor = pf.value; }
  });

  root.addEventListener('change', event => {
    const apiF = event.target.closest?.('[data-api-f]');
    if (apiF) { ui.apiDraft[ui.apiCard][apiF.dataset.apiF] = apiF.value; return; }
    const pick = event.target.closest?.('[data-api-model-pick]');
    if (pick && pick.value) {
      const target = root.querySelector(`[data-api-f="${pick.dataset.apiModelPick}"]`);
      if (target) target.value = pick.value;
      ui.apiDraft[ui.apiCard][pick.dataset.apiModelPick] = pick.value;
      return;
    }
    const apiSel = event.target.closest?.('[data-api-preset-select]');
    if (apiSel) { ui.selectedApiPreset = apiSel.value; return; }
    const pSel = event.target.closest?.('[data-preset-sel]');
    if (pSel) { ui.presetSelected = pSel.value; ui.presetPreviewText = ''; paint(readViewState(app), true); return; }

    const arcFile = event.target.closest?.('[data-arc-file]');
    if (arcFile) {
      const file = arcFile.files?.[0];
      arcFile.value = '';
      if (!file) return;
      void run(async () => {
        ui.archiveStatus = '正在本地比对原文…';
        paint(readViewState(app), true);
        const parsed = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
        const plan = await app.previewMemoryArchive(parsed);
        ui.archiveFileObj = parsed;
        ui.archivePlan = plan;
        ui.archiveStatus = plan.matchedThrough < 0
          ? '没有可继承的相同前缀'
          : `可继承 0–${plan.matchedThrough} 楼共 ${plan.summaryBatches} 批（0 次模型调用）`;
        paint(readViewState(app), true);
      }, { name: 'archive-preview' });
      return;
    }

    const presetFile = event.target.closest?.('[data-preset-file]');
    if (presetFile) {
      const file = presetFile.files?.[0];
      presetFile.value = '';
      if (!file) return;
      void run(async () => {
        const incoming = readSummaryPresets(await file.text());
        const s = readViewState(app);
        const lib = readSummaryPresets(s.settings?.summaryPresets ?? '');
        const imported = incoming.items.map(p => ({ ...p, id: `preset-${Date.now()}-${Math.random().toString(16).slice(2, 6)}` }));
        lib.items.push(...imported);
        lib.activeId = imported[0].id;
        await app.saveSettings({ summaryPresets: JSON.stringify(readSummaryPresets(JSON.stringify(lib))) });
        ui.presetSelected = imported[0].id;
        toast('预设已导入并启用');
      }, { name: 'summary-preset' });
    }
  });

  root.addEventListener('click', event => {
    const t = event.target.closest?.('button, [data-fold-toggle], [data-api-conn-toggle], [data-tag-open], [data-compat-toggle]');
    if (!t) return;
    const s = readViewState(app);

    if (t.dataset.foldToggle) {
      const k = t.dataset.foldToggle;
      ui.folds[k] = !ui.folds[k];
      paint(s, true);
      return;
    }
    if (t.dataset.apiTab) { ui.apiCard = t.dataset.apiTab; paint(s, true); return; }
    if (t.dataset.apiConnToggle) { const k = t.dataset.apiConnToggle; ui.apiConnOpen[k] = !ui.apiConnOpen[k]; paint(s, true); return; }

    if (t.dataset.reqMode) {
      void run(() => app.saveSettings({ summaryRequestMode: t.dataset.reqMode, summaryStreaming: t.dataset.reqMode === 'chat-stream' }), { name: 'save-settings', button: t });
      return;
    }

    if (t.dataset.apiSave) {
      const kind = t.dataset.apiSave;
      const patch = collectApiFields(kind);
      const keyVal = ((root.querySelector(`[data-api-key="${kind}"]`)?.value ?? ui.apiDraft[kind]._key) || '').trim();
      void run(async () => {
        if (keyVal) app.setKey(kind, keyVal, patch[kind === 'summary' ? 'providerEndpoint' : 'rerankEndpoint']);
        await app.saveApi(kind, patch, { keyValue: keyVal });
        ui.apiDraft[kind] = {};
        ui.apiTestResult[kind] = null;
        paint(readViewState(app), true);
        toast('API 设置已保存');
      }, { name: `save-api-${kind}`, button: t });
      return;
    }

    if (t.dataset.apiTest) {
      const kind = t.dataset.apiTest;
      const patch = collectApiFields(kind);
      const keyVal = ((root.querySelector(`[data-api-key="${kind}"]`)?.value ?? ui.apiDraft[kind]._key) || '').trim();
      const targetUrl = resolvedTargetPreview(kind, readViewState(app).settings ?? {}, { ...ui.apiDraft[kind], ...patch });
      void run(async () => {
        if (keyVal) app.setKey(kind, keyVal, patch[kind === 'summary' ? 'providerEndpoint' : 'rerankEndpoint']);
        try {
          const res = await app.testConnection(kind, patch);
          const msg = res?.message || '连接测试成功';
          ui.apiTestResult[kind] = { ok: true, text: targetUrl ? `${msg}（${targetUrl}）` : msg };
          paint(readViewState(app), true);
          toast(msg);
        } catch (err) {
          ui.apiTestResult[kind] = { ok: false, text: diagnoseApiTestError(kind, err, targetUrl) };
          paint(readViewState(app), true);
          throw err;
        }
      }, { name: `test-${kind}`, button: t });
      return;
    }

    if (t.dataset.apiModels) {
      const kind = t.dataset.apiModels;
      const patch = collectApiFields(kind);
      const keyVal = ((root.querySelector(`[data-api-key="${kind}"]`)?.value ?? ui.apiDraft[kind]._key) || '').trim();
      void run(async () => {
        if (keyVal) app.setKey(kind, keyVal, patch[kind === 'summary' ? 'providerEndpoint' : 'rerankEndpoint']);
        const models = await app.listModels(kind, { patch });
        ui.modelsList[kind] = Array.isArray(models) ? models : [];
        toast(ui.modelsList[kind].length ? `已获取 ${ui.modelsList[kind].length} 个模型` : '服务返回空列表');
        paint(readViewState(app), true);
      }, { name: `models-${kind}`, button: t });
      return;
    }

    if (t.dataset.apiRecommend) {
      const kind = t.dataset.apiRecommend;
      const cur = collectApiFields(kind);
      const patch = { ...missingRecommendations(cur, kind) };
      if (kind === 'rerank') {
        if (!cur.rerankEndpoint) patch.rerankEndpoint = 'https://api.siliconflow.cn/v1';
        if (!cur.rerankModel) patch.rerankModel = 'BAAI/bge-reranker-v2-m3';
      }
      for (const [k, v] of Object.entries(patch)) {
        const el = root.querySelector(`[data-api-f="${k}"]`);
        if (el) el.value = v;
        ui.apiDraft[kind][k] = v;
      }
      ui.apiTestResult[kind] = null;
      paint(readViewState(app), true);
      toast(Object.keys(patch).length ? '已填入硅基流动推荐配置，填好 Key 点保存或测试' : '已有配置保持不变');
      return;
    }

    if (t.dataset.apiForget) {
      const kind = t.dataset.apiForget;
      void run(async () => {
        if (await host.confirm?.('清除保存的 API Key？') !== true) return;
        await app.forgetKey(kind);
        delete ui.apiDraft[kind]._key;
        toast('已清除 Key');
      }, { name: `forget-key-${kind}`, button: t });
      return;
    }

    if (t.hasAttribute('data-api-preset-load') && ui.selectedApiPreset) {
      void run(async () => {
        await app.loadSummaryApiPreset(ui.selectedApiPreset);
        ui.apiDraft.summary = {};
        toast('已读取连接预设');
      }, { name: 'load-api-preset', button: t });
      return;
    }

    if (t.hasAttribute('data-api-preset-save')) {
      void run(async () => {
        const name = await host.prompt?.('连接预设名称', ui.selectedApiPreset || '常用总结接口');
        if (!name?.trim()) return;
        const st = readViewState(app).settings ?? {};
        const keyVal = (root.querySelector('[data-api-key="summary"]')?.value || '').trim();
        await app.saveSummaryApiPreset(name.trim(), { ...collectApiFields('summary'), summaryRequestMode: st.summaryRequestMode || 'chat-stream' }, keyVal ? { keyValue: keyVal } : {});
        await refreshApiPresets();
        toast('已保存连接预设');
      }, { name: 'save-api-preset', button: t });
      return;
    }

    if (t.dataset.setToggle) {
      const key = t.dataset.setToggle;
      const cur = s.settings?.[key] !== false;
      void run(() => app.saveSettings({ [key]: !cur }), { name: 'save-settings', button: t });
      return;
    }

    if (t.hasAttribute('data-tag-add')) {
      ui.tagEdit = { isNew: true, id: '', kind: 'exclude', tags: '', expression: '' };
      paint(s, true);
      root.querySelector('[data-tag-names]')?.focus({ preventScroll: true });
      return;
    }

    if (t.dataset.tagDel) {
      event.stopPropagation();
      const id = t.dataset.tagDel;
      void run(async () => {
        const cfg = safeNarrativeConfig(readViewState(app).settings?.narrativeExtraction);
        const next = { version: 2, enabled: cfg.enabled !== false, rules: rulesFromConfig(cfg).filter(r => r.id !== id) };
        await app.saveSettings({ narrativeExtraction: JSON.stringify(normalizeNarrativeConfig(next)) });
        if (ui.tagEdit?.id === id) ui.tagEdit = null;
        toast('已删除规则');
      }, { name: 'extraction', button: t });
      return;
    }

    if (t.dataset.tagOpen) {
      const cfg = safeNarrativeConfig(s.settings?.narrativeExtraction);
      const r = rulesFromConfig(cfg).find(x => x.id === t.dataset.tagOpen);
      if (!r) return;
      const xml = extractXmlRuleTags(r.expression);
      ui.tagEdit = { isNew: false, id: r.id, kind: r.kind, tags: xml?.tags?.join(', ') || '', expression: r.expression };
      paint(s, true);
      return;
    }

    if (t.dataset.tagKind && ui.tagEdit) {
      ui.tagEdit.kind = t.dataset.tagKind;
      const { tags } = parseXmlTagNames(ui.tagEdit.tags || '');
      if (tags.length) ui.tagEdit.expression = buildXmlTagRegex(tags, { kind: ui.tagEdit.kind });
      paint(s, true);
      return;
    }

    if (t.hasAttribute('data-tag-cancel')) { ui.tagEdit = null; paint(s, true); return; }

    if (t.hasAttribute('data-tag-save') && ui.tagEdit) {
      const ed = ui.tagEdit;
      const expr = (root.querySelector('[data-tag-expr]')?.value || '').trim();
      if (!expr) { toast('请填写标签名或正则', true); return; }
      void run(async () => {
        const cfg = safeNarrativeConfig(readViewState(app).settings?.narrativeExtraction);
        const rules = rulesFromConfig(cfg);
        const rule = { id: ed.isNew ? `rule-${Date.now()}` : ed.id, kind: ed.kind || 'exclude', expression: expr };
        const nextRules = ed.isNew ? [...rules, rule] : rules.map(r => r.id === ed.id ? rule : r);
        const next = normalizeNarrativeConfig({ version: 2, enabled: true, rules: nextRules });
        await app.saveSettings({ narrativeExtraction: JSON.stringify(next) });
        ui.tagEdit = null;
        toast('标签规则已保存');
      }, { name: 'extraction', button: t });
      return;
    }

    if (t.hasAttribute('data-tag-prev-run')) {
      const fl = Number(ui.tagPreviewFloor);
      if (ui.tagPreviewFloor === '' || !Number.isInteger(fl) || fl < 0) { toast('请输入有效楼层号', true); return; }
      void run(async () => {
        const src = await app.readNarrativeSource({ floor: fl });
        const res = await app.previewNarrativeExtraction({ text: src?.text ?? (typeof src === 'string' ? src : ''), config: readViewState(app).settings?.narrativeExtraction });
        ui.tagPreviewOut = clipText(res?.text ?? res?.output ?? '过滤后无正文', 600);
        paint(readViewState(app), true);
      }, { name: 'extraction', button: t });
      return;
    }

    if (t.hasAttribute('data-arc-export')) {
      void run(async () => {
        const data = await app.exportMemoryArchive();
        await download(data, 'Memo-记忆档案.json');
      }, { name: 'export-archive', button: t });
      return;
    }
    if (t.hasAttribute('data-arc-select')) { root.querySelector('[data-arc-file]')?.click(); return; }
    if (t.hasAttribute('data-arc-apply') && ui.archiveFileObj && ui.archivePlan) {
      void run(async () => {
        const res = await app.importMemoryArchive(ui.archiveFileObj, { previewHash: ui.archivePlan.previewHash });
        ui.archiveFileObj = null;
        ui.archivePlan = null;
        ui.archiveStatus = `已继承 ${res.summaryBatches} 批，可从 ${res.nextSummaryFloor} 楼继续`;
        toast('档案导入成功');
        paint(readViewState(app), true);
      }, { name: 'import-archive', button: t });
      return;
    }

    if (t.hasAttribute('data-bk-settings')) { void run(() => download(app.exportSettings(), '拾忆-配置.json'), { name: 'export', button: t }); return; }
    if (t.hasAttribute('data-bk-chat')) { void run(async () => download(await app.exportBackup(), '拾忆-聊天备份.json'), { name: 'export', button: t }); return; }
    if (t.hasAttribute('data-bk-diag')) { void run(async () => download(await app.exportProjectDiagnostics(), 'Memo-排障包.json'), { name: 'export', button: t }); return; }
    if (t.dataset.restoreBatch) { void run(() => app.restoreBatch(t.dataset.restoreBatch), { name: 'batch-management', button: t }); return; }
    if (t.dataset.restoreRec) { void run(() => app.restoreRecord(t.dataset.restoreRec), { name: 'restore', button: t }); return; }

    if (t.hasAttribute('data-preset-toggle')) { ui.presetOpen = !ui.presetOpen; paint(s, true); return; }
    if (t.hasAttribute('data-compat-toggle')) { ui.compatOpen = !ui.compatOpen; paint(s, true); return; }

    if (t.hasAttribute('data-save-recording-rules')) {
      const rules = (root.querySelector('[data-set-recording-rules]')?.value || '').trim();
      void run(async () => { await app.saveSettings({ recordingRules: rules }); toast('记录偏好已保存'); }, { name: 'save-settings', button: t });
      return;
    }

    if (t.hasAttribute('data-compat-save')) {
      const patch = {};
      for (const el of root.querySelectorAll('[data-compat-f]')) {
        const k = el.dataset.compatF;
        patch[k] = ['inputBudgetUnits', 'outputBudgetUnits'].includes(k) ? Number(el.value) : el.value.trim();
      }
      void run(async () => { await app.saveSettings(patch); toast('高级设置已保存'); }, { name: 'save-settings', button: t });
      return;
    }

    if (t.dataset.presetAct) {
      const act = t.dataset.presetAct;
      const lib = readSummaryPresets(s.settings?.summaryPresets ?? '');
      const cur = clone(lib.items.find(p => p.id === ui.presetSelected) || lib.items[0]);
      const promptBox = root.querySelector('[data-preset-prompt]');
      if (promptBox) cur.memo2Instructions = promptBox.value;

      if (act === 'import') { root.querySelector('[data-preset-file]')?.click(); return; }
      if (act === 'preview') {
        ui.presetPreviewText = ui.presetPreviewText ? '' : JSON.stringify(summaryPresetPreview(cur), null, 2);
        paint(s, true);
        return;
      }
      void run(async () => {
        if (act === 'export') {
          await download({ version: 1, activeId: cur.id, items: [validateSummaryPreset(cur)] }, '拾忆-总结预设.json');
          return;
        }
        const next = clone(lib);
        if (act === 'new') {
          const newName = await host.prompt?.('输入新预设名称', `自定义预设 ${next.items.length + 1}`);
          if (!newName?.trim()) return;
          const item = { ...defaultSummaryPreset(), id: `preset-${Date.now()}`, name: newName.trim() };
          next.items.push(item);
          next.activeId = item.id;
          ui.presetSelected = item.id;
        } else if (act === 'copy') {
          const copyItem = { ...validateSummaryPreset(cur), id: `preset-${Date.now()}`, name: `${cur.name.slice(0, 60)} 副本` };
          next.items.push(copyItem);
          next.activeId = copyItem.id;
          ui.presetSelected = copyItem.id;
        } else if (act === 'rename') {
          const nextName = await host.prompt?.('输入新预设名称', cur.name);
          if (!nextName?.trim()) return;
          next.items = next.items.map(p => p.id === cur.id ? { ...cur, name: nextName.trim() } : p);
        } else if (act === 'reset') {
          if (await host.confirm?.('恢复为默认总结提示词？') !== true) return;
          const def = { ...defaultSummaryPreset(), id: cur.id, name: cur.name };
          next.items = next.items.map(p => p.id === cur.id ? def : p);
        } else if (act === 'delete') {
          if (next.items.length <= 1) throw new Error('至少保留一份预设');
          if (await host.confirm?.(`删除预设“${cur.name}”？`) !== true) return;
          next.items = next.items.filter(p => p.id !== cur.id);
          next.activeId = next.items[0].id;
          ui.presetSelected = next.activeId;
        } else if (act === 'save') {
          const valid = validateSummaryPreset(cur);
          next.items = next.items.map(p => p.id === valid.id ? valid : p);
          next.activeId = valid.id;
        }
        await app.saveSettings({ summaryPresets: JSON.stringify(readSummaryPresets(JSON.stringify(next))) });
        toast('预设已更新');
      }, { name: 'summary-preset', button: t });
    }
  });

  return {
    paint,
    openApi(kind = 'summary') {
      ui.folds['set-api'] = true;
      ui.apiCard = kind;
      paint(readViewState(app), true);
    },
    dispose() {},
  };
}
