import { defaultSummaryPreset, readSummaryPresets, validateSummaryPreset, summaryPresetPreview } from '../src/summary-presets.js';
import { MEMO2_SUMMARY_SYSTEM_PROMPT } from '../src/memo2-summary.js';
import { clone } from '../src/utils.js';
import { esc } from '../src/product-settings-ui.js';

export function summaryPresetsHTML() {
  return `<div data-preset-root><p data-preset-active hidden role="status"></p><div class="memo-preset-toolbar"><label class="memo-field"><span>预设</span><select data-preset-select></select></label><div class="memo-actions"><button type="button" data-preset-action="copy">复制</button><button type="button" data-preset-action="rename" aria-expanded="false">重命名</button><button type="button" data-preset-action="delete">删除</button></div></div><div data-preset-editor></div><div class="memo-actions"><button type="button" data-preset-action="save">保存并启用</button><button type="button" data-preset-action="reset">恢复默认</button><button type="button" data-preset-action="revert">放弃修改</button><button type="button" data-preset-tab="transfer" aria-expanded="false">导入 / 导出</button><button type="button" data-preset-tab="preview" aria-expanded="false">发送预览</button></div><p data-preset-status role="status"></p><section data-preset-panel="transfer" hidden><input type="file" accept=".json,application/json" data-preset-file aria-label="导入预设 JSON"><div class="memo-actions"><button type="button" data-preset-action="import">导入</button><button type="button" data-preset-action="export">导出</button></div></section><section data-preset-panel="preview" hidden><button type="button" data-preset-action="preview">刷新预览</button><pre class="memo-packet" data-preset-preview></pre></section></div>`;
}

export function mountSummaryPresets({ panel, app, run, host, download }) {
  const root = panel.querySelector?.('[data-preset-root]'), $ = selector => root?.querySelector?.(selector);
  if (!root) return { paint() {} };
  let library = readSummaryPresets(), selected = 'default', raw = null, dirty = false, drafts = new Map();
  const status = text => { $('[data-preset-status]').textContent = text; };
  function current() {
    const preset = clone(drafts.get(selected) ?? library.items.find(p => p.id === selected));
    preset.name = $('[data-preset-name]').value;
    const m2 = $('[data-preset-memo2-instructions]');
    if (m2) preset.memo2Instructions = m2.value;
    return preset;
  }
  function draw() {
    const preset = drafts.get(selected) ?? library.items.find(p => p.id === selected);
    $('[data-preset-select]').innerHTML = library.items.map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.id === library.activeId ? ' · 已启用' : ''}</option>`).join('');
    $('[data-preset-select]').value = selected;
    $('[data-preset-active]').textContent = `当前启用：${library.items.find(p => p.id === library.activeId).name}`;
    const m2Prompt = preset.memo2Instructions ?? MEMO2_SUMMARY_SYSTEM_PROMPT;
    $('[data-preset-editor]').innerHTML = `<label class="memo-field" data-preset-rename hidden><span>新名称</span><input data-preset-name maxlength="80" value="${esc(preset.name)}"></label><section class="memo-preset-memo2-body"><h4 class="memo-preset-heading">事件总结系统提示词</h4><p class="memo-help">用于事件更新、新增事件、知情人与信息差、关系演变、长期伏笔及新别称的整理规范。</p><textarea rows="12" aria-label="事件总结系统提示词" data-preset-memo2-instructions maxlength="24000">${esc(m2Prompt)}</textarea></section>`;
    $('[data-preset-action="rename"]').setAttribute('aria-expanded', 'false');
    for (const n of root.querySelectorAll('[data-preset-panel]')) n.hidden = true;
    for (const n of root.querySelectorAll('[data-preset-tab]')) n.setAttribute('aria-expanded', 'false');
    $('[data-preset-preview]').textContent = '点击刷新预览，查看当前编辑稿。';
  }
  function paint(state) {
    const next = state.settings.summaryPresets ?? '';
    if (next === raw) return;
    if (dirty) { status('检测到外部配置变化，编辑稿已保留；请先导出编辑稿或放弃修改后加载最新配置。'); return; }
    library = readSummaryPresets(next); raw = next; drafts.clear();
    if (!library.items.some(p => p.id === selected)) selected = library.activeId;
    draw();
  }
  root.addEventListener('input', event => { if (event.target.closest('[data-preset-editor]')) { dirty = true; status('有未保存修改；尚未用于总结。'); } });
  $('[data-preset-select]')?.addEventListener('change', () => { drafts.set(selected, current()); selected = $('[data-preset-select]').value; draw(); });
  const freshId = () => `preset-${globalThis.crypto.randomUUID()}`;
  async function persist(next) {
    await app.loadApiSettings?.();
    const live = app.readViewState?.().settings ?? app.state.settings;
    if ((live.summaryPresets ?? '') !== raw) throw new Error('预设已被其他设置操作修改；请先导出编辑稿，再放弃修改加载最新版本');
    const text = JSON.stringify(readSummaryPresets(JSON.stringify(next)));
    await app.saveSettings({ summaryPresets: text }); library = next; raw = text; dirty = false; drafts.clear(); draw();
  }
  const actions = {
    rename: () => { const field = $('[data-preset-rename]'); field.hidden = !field.hidden; $('[data-preset-action="rename"]').setAttribute('aria-expanded', String(!field.hidden)); if (!field.hidden) $('[data-preset-name]').focus(); },
    copy: () => { const preset = current(); validateSummaryPreset(preset); if (library.items.length >= 12) throw new Error('最多保存 12 份预设'); drafts.set(selected, preset); const copy = { ...preset, id: freshId(), name: `${preset.name.slice(0, 70)} · 副本` }; library.items.push(copy); selected = copy.id; dirty = true; draw(); status('新副本尚未保存，修改后点“保存并启用”。'); },
    save: async () => { const preset = validateSummaryPreset(current()), next = clone(library); drafts.set(selected, preset); next.items = next.items.map(p => validateSummaryPreset(drafts.get(p.id) ?? p)); next.activeId = selected; await persist(next); status('预设已全局保存并启用；下一次手动或自动总结生效。'); },
    reset: async () => { if (!await host.confirm?.('把当前编辑稿恢复为推荐内容？保存后才生效，其他预设不变。')) return; const preset = { ...defaultSummaryPreset(), id: selected, name: current().name }; drafts.set(selected, preset); dirty = true; draw(); status('已填回推荐内容；保存并启用后生效。'); },
    revert: async () => { if (dirty && !await host.confirm?.('放弃当前预设库中所有未保存修改？')) return; dirty = false; raw = null; paint(app.readViewState?.() ?? app.state); status('已重新加载保存的预设。'); },
    delete: async () => { if (library.items.length === 1) throw new Error('至少保留一份预设'); if (!await host.confirm?.('删除选中预设？不会删除记忆。请先保存其他编辑稿。')) return; const next = clone(library); next.items = next.items.filter(p => p.id !== selected); if (next.activeId === selected) next.activeId = next.items[0].id; const previous = selected; selected = next.activeId; try { await persist(next); } catch (e) { selected = previous; throw e; } status('预设已删除；其他已保存预设与记忆保留。'); },
    export: () => download({ version: 1, activeId: selected, items: [validateSummaryPreset(current())] }, '拾忆-总结预设.json'),
    import: async () => { const file = $('[data-preset-file]').files?.[0]; if (!file) throw new Error('先选择预设 JSON'); if (file.size > 2400000) throw new Error('文件过大'); const incoming = readSummaryPresets(await file.text()); if (library.items.length + incoming.items.length > 12) throw new Error('导入后超过 12 份，请先删除不用的预设'); drafts.set(selected, current()); const imported = incoming.items.map(p => ({ ...p, id: freshId() })); library.items.push(...imported); selected = imported[0].id; dirty = true; draw(); status('已载入编辑稿，尚未启用；检查后点“保存并启用”。'); },
    preview: () => { $('[data-preset-preview]').textContent = JSON.stringify(summaryPresetPreview(current()), null, 2); },
  };
  root.addEventListener('click', event => {
    const tab = event.target.closest('[data-preset-tab]');
    if (tab) {
      const target = $('[data-preset-panel="' + tab.dataset.presetTab + '"]'), opening = target.hidden;
      for (const n of root.querySelectorAll('[data-preset-panel]')) n.hidden = true;
      for (const n of root.querySelectorAll('[data-preset-tab]')) n.setAttribute('aria-expanded', 'false');
      target.hidden = !opening; tab.setAttribute('aria-expanded', String(opening)); return;
    }
    const button = event.target.closest('[data-preset-action]');
    if (button) {
      const action = actions[button.dataset.presetAction];
      if (action) void run(async () => { button.disabled = true; try { await action(); } finally { button.disabled = false; } }, { name: 'summary-preset' });
    }
  });
  return { paint };
}
