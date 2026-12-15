import { batchManagementHTML } from './product-batch-list.js';
import { dynamicPersonaHTML } from './product-dynamic-persona.js';

export const UI_PRODUCT_LABEL='Memo';

export function phoneHomeHTML() {
  return `<section data-view="home">
    <div class="memo-heading"><h2>整理聊天</h2><span data-summary-progress></span></div>
    <div class="memo-actions memo-toggle">
      <button type="button" data-queue="summary" aria-pressed="true">记忆</button>
      <button type="button" data-queue="persona" aria-pressed="false">动态人设</button>
    </div>
    <div data-lane="summary">${batchManagementHTML()}
      <details><summary>重点整理</summary>
        <p class="memo-help">留空时整理已标星的内容。</p>
        <div class="memo-grid"><label>起始楼层<input type="number" min="0" data-focus-from></label>
        <label>结束楼层<input type="number" min="0" data-focus-to></label></div>
        <label>主题<input data-focus-topic></label>
        <button type="button" data-focus-run>整理重点</button>
      </details>
    </div>
    <div data-lane="persona" hidden>${dynamicPersonaHTML()}</div>
  </section>`;
}

export function paintPhoneHome(panel,s) {
  const n=(s.batches??[]).filter(b=>b.status==='saved').length;
  panel.querySelector('[data-summary-progress]').textContent=s.stale?'正在切换聊天':`已保存 ${n} 批${s.autoLastIndex>=0?' · 共 '+(s.autoLastIndex+1)+' 楼':''}`;
}
