import { apiSettingsHTML, field } from '../src/product-settings-ui.js';
import { runtimeLogHTML } from './product-runtime-log.js';

export function managementHTML(){
  return `<section data-view="settings" hidden>
    <h2>设置</h2>${apiSettingsHTML()}
    <h3>整理方式</h3>
    <div class="memo-grid">
      ${field('每批楼数','<input type="number" min="1" max="200" required data-setting="summaryBatchSize">')}
      ${field('起始楼层','<input type="number" min="0" required data-floor>')}
    </div>
    <div class="memo-options">
      <label><input type="checkbox" data-setting="autoSummaryEnabled"> 自动总结</label>
      <label><input type="checkbox" data-setting="injectionEnabled"> 回复时带上记忆</label>
      <label><input type="checkbox" data-setting="dynamicPersonaEnabled"> 动态人设</label>
    </div>
    <button type="button" data-save-options class="memo-primary">保存设置</button>
    <h3>备份与恢复</h3>
    <div class="memo-settings-directory"></div>
    <button type="button" data-save-backup>导出完整备份</button>
    <details data-diagnostics><summary>召回预览与运行日志</summary>
      ${field('试着输入一句话','<textarea data-preview-query rows="2"></textarea>')}
      <button type="button" data-preview-run>本地预览</button>
      <pre data-preview-text></pre>
      ${runtimeLogHTML()}
    </details>
  </section>`;
}
