export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const button = (action, label, primary = false) => `<button type="button" data-action="${action}" ${primary ? 'class="memo-primary"' : ''}>${label}</button>`;
export const field = (label, input) => `<label class="memo-field"><span>${label}</span>${input}</label>`;
export const connections = { summary:'provider', focusSummary:'focusSummary', dynamicPersona:'dynamicPersona' };

function connection(kind, label) {
  const prefix=connections[kind];
  const modes={base:'OpenAI 兼容',exact:'OpenAI 完整地址',gemini:'Gemini',anthropic:'Anthropic Messages',responses:'OpenAI Responses'};
  const choice=Object.entries(modes).map(([v,t])=>`<option value="${v}">${t}</option>`).join('');
  const input=(key,type='text')=>`<input type="${type}" data-setting="${prefix}${key}" autocomplete="off" spellcheck="false">`;
  return `<details data-connection="${kind}"${kind==='summary'?' open':''}><summary>${label}</summary>
    ${kind==='focusSummary'?'<label><input type="checkbox" data-setting="focusSummaryFollowSummary"> 沿用总结连接</label>':''}
    ${kind==='dynamicPersona'?'<p class="memo-help">地址与模型留空时沿用总结连接。</p>':''}
    <fieldset><div class="memo-grid">${field('接口',`<select data-setting="${prefix}EndpointMode">${choice}</select>`)}
    ${field('模型',input('Model'))}</div>${field('地址',input('Endpoint','url'))}
    ${field('密钥',`<input type="password" autocomplete="new-password" data-key="${kind}">`)}
    <div class="memo-actions"><button type="button" data-api-test>测试连接</button>
    <button type="button" data-api-forget>清除密钥</button></div></fieldset>
    <button type="button" data-api-save class="memo-primary">保存连接</button>
    <output aria-live="polite" data-api-result></output></details>`;
}

export function apiSettingsHTML() {
  return connection('summary','总结连接')+connection('focusSummary','重点整理')+connection('dynamicPersona','动态人设');
}
