import { readViewState } from '../src/product-view-scheduling.js';
import { esc, field, button } from '../src/product-settings-ui.js';
import { recordDescription } from '../src/product-memory.js';
import { moduleBinding } from '../src/product-custom-modules.js';
import { makeId } from '../src/utils.js';

export function customModulesInnerHTML() {
  return `<section class="memo-diy-form" data-module-editor>
    <h4 data-module-editor-title>新增 DIY 记录项</h4>
    ${field('记录什么', '<input data-module-name maxlength="80" placeholder="例如：装备道具 / 势力声望 / 角色秘密">')}
    ${field('归属', '<select data-module-scope><option value="character">人物</option><option value="global">全局</option></select>')}
    ${field('怎么记', '<textarea data-module-description rows="3" maxlength="1600" placeholder="写明什么情况记录与怎么更新，例如：获得或消耗重要物品时记录，有变化时更新最新状态"></textarea>')}
    <details class="memo-diy-more" data-diy-more>
      <summary>更多选项（选填）</summary>
      <div class="memo-grid">
        ${field('指定对象（选填）', '<input data-module-subject maxlength="120" placeholder="留空表示任意出场人物">')}
        ${field('更新方式', '<select data-module-update-mode><option value="overwrite">覆盖式（保留最新）</option><option value="evolve">演进式（记录变化脉络）</option><option value="append">追加式（保留近期条目）</option></select>')}
      </div>
      <div class="memo-grid">
        ${field('召回方式', '<select data-module-recall-mode><option value="always">在场 / 提及常驻</option><option value="search">检索触发</option></select>')}
        ${field('来源', '<select data-module-mode><option value="summary">随日常总结自动记</option><option value="manual">仅手动填写</option><option value="mvu">MVU 变量（只读）</option></select>')}
      </div>
      <div class="memo-grid">
        ${field('启用', '<input data-module-enabled type="checkbox" checked>')}
        ${field('参与召回', '<input data-module-inject type="checkbox" checked>')}
      </div>
      <div data-module-fields></div>
      <div class="memo-actions">${button('add-module-field', '增加子字段')}</div>
    </details>
    <div class="memo-actions">
      ${button('save-module', '保存', true)}
      ${button('cancel-module', '重置')}
    </div>
  </section>
  <section class="memo-card" data-module-record-editor hidden>
    <h4>填写记录</h4>
    <p data-module-record-label></p>
    ${field('内容', '<textarea data-module-value rows="3"></textarea>')}
    <div class="memo-actions">${button('save-module-value', '保存记录', true)}${button('cancel-module-value', '取消')}</div>
  </section>
  <div class="memo-diy-list-head">
    <h4>已有 DIY <small data-module-count>0</small></h4>
  </div>
  <div data-module-list></div>`;
}

export function customModulesDialogHTML() {
  return `<div class="memo-diy-overlay" data-diy-dialog role="dialog" aria-modal="true" aria-label="新增与管理 DIY" hidden>
    <section class="memo-diy-sheet" data-custom-modules>
      <header class="memo-diy-header">
        <h3>DIY 记忆项</h3>
        <button type="button" data-diy-close aria-label="关闭 DIY 窗口">关闭</button>
      </header>
      <div class="memo-diy-body">${customModulesInnerHTML()}</div>
    </section>
  </div>`;
}

// Backward-compatible export for any tests or callers importing customModulesHTML directly.
export function customModulesHTML() {
  return customModulesDialogHTML();
}

export function moduleProposalHTML(p) {
  return `<p><strong>${esc(p.module.name)}</strong> · ${p.module.archived ? '删除（可恢复）' : p.before ? '修改区块' : '新增区块'}</p><p>${esc(({ manual: '手动记录', summary: '随总结记录', mvu: 'MVU 只读' })[p.module.mode])} · ${esc(p.module.subject || '未指定对象')}</p><p>${esc(p.module.description)}</p>${p.module.fields.map(f => `<p>${esc(f.label)} · ${esc(({ text: '文字', number: '数值', boolean: '开关' })[f.type])}${f.path ? `<br>MVU：${esc(f.path.join(' → '))}` : ''}</p>`).join('')}<p>参与召回：${p.module.inject ? '是' : '否'}；启用：${p.module.enabled ? '是' : '否'}。${p.before ? '修改前：' + esc(JSON.stringify(p.before)) : ''}</p>`;
}

export function mountCustomModules({ panel, app, run, host, onAssistant, download }) {
  const $ = s => panel.querySelector?.(s);
  const dialog = $('[data-diy-dialog]');
  const root = $('[data-custom-modules]');
  if (!root) return { paint() {}, open() {}, close() {} };

  let editing = null;
  let recordEdit = null;
  let fieldDefs = [{ id: 'value', label: '', type: 'text' }];
  let customFieldsTouched = false;
  let lastList = '';
  let lastTrigger = null;
  let defaultScope = 'character';

  const action = (name, fn) => root.querySelector(`[data-action="${name}"]`)?.addEventListener('click', () => run(fn, { name: `custom-${name}` }));

  function fields() {
    const mode = root.querySelector('[data-module-mode]').value;
    const paths = readViewState(app).mvuPaths ?? [];
    root.querySelector('[data-module-fields]').innerHTML = fieldDefs.map((f, i) => `<div class="memo-card" data-field-row="${i}">
      ${field('子字段名称', `<input data-field-label value="${esc(f.label)}" maxlength="80" placeholder="留空默认同主名称">`)}
      ${field('类型', `<select data-field-type>${[['text', '文字'], ['number', '数值'], ['boolean', '开关']].map(([v, l]) => `<option value="${v}" ${f.type === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`)}
      ${mode !== 'mvu' ? field('更新方式', `<select data-field-update-mode>${[['', '跟随默认'], ['overwrite', '覆盖式'], ['evolve', '演进式'], ['append', '追加式']].map(([v, l]) => `<option value="${v}" ${(f.updateMode ?? '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`) : ''}
      ${mode === 'mvu' ? field('MVU 变量', `<select data-field-path><option value="">先读取变量，再选择</option>${[...(f.path && !paths.some(p => JSON.stringify(p.path) === JSON.stringify(f.path)) ? [{ path: f.path }] : []), ...paths].map(p => `<option value="${esc(JSON.stringify(p.path))}" ${JSON.stringify(f.path) === JSON.stringify(p.path) ? 'selected' : ''}>${esc(p.path.join(' → '))}</option>`).join('')}</select>`) : ''}
      ${fieldDefs.length > 1 ? `<button type="button" data-remove-field="${i}">移除子字段</button>` : ''}
    </div>`).join('');
    for (const row of root.querySelectorAll('[data-field-row]')) {
      row.addEventListener('input', () => { customFieldsTouched = true; });
      row.addEventListener('change', () => { customFieldsTouched = true; });
    }
    for (const b of root.querySelectorAll('[data-remove-field]')) {
      b.addEventListener('click', () => {
        captureFields();
        customFieldsTouched = true;
        fieldDefs.splice(Number(b.dataset.removeField), 1);
        fields();
      });
    }
  }

  function captureFields() {
    for (const row of root.querySelectorAll('[data-field-row]')) {
      const f = fieldDefs[Number(row.dataset.fieldRow)];
      if (!f) continue;
      f.label = row.querySelector('[data-field-label]').value;
      f.type = row.querySelector('[data-field-type]').value;
      const um = row.querySelector('[data-field-update-mode]')?.value;
      if (um) f.updateMode = um; else delete f.updateMode;
      const path = row.querySelector('[data-field-path]');
      if (path) f.path = path.value ? JSON.parse(path.value) : [];
    }
  }

  function edit(m = null, scopeOverride = defaultScope) {
    editing = m;
    customFieldsTouched = Boolean(m && (m.fields?.length > 1 || m.mode === 'mvu'));
    fieldDefs = structuredClone(m?.fields ?? [{ id: 'value', label: '', type: 'text' }]);
    const titleEl = root.querySelector('[data-module-editor-title]');
    if (titleEl) titleEl.textContent = m ? `编辑 DIY · ${m.name}` : '新增 DIY 记录项';
    const values = {
      name: m?.name ?? '',
      subject: m?.subject ?? '',
      description: m?.description ?? '',
      mode: m?.mode ?? 'summary',
      scope: m?.scope ?? (scopeOverride === 'global' ? 'global' : 'character'),
      'update-mode': m?.updateMode ?? 'overwrite',
      'recall-mode': m?.recallMode ?? (m?.inject === false ? 'search' : 'always'),
    };
    for (const [key, value] of Object.entries(values)) {
      const el = root.querySelector(`[data-module-${key}]`);
      if (el) el.value = value;
    }
    root.querySelector('[data-module-enabled]').checked = m?.enabled ?? true;
    root.querySelector('[data-module-inject]').checked = m?.inject ?? true;
    root.querySelector('[data-module-mode]').disabled = Boolean(m);
    const more = root.querySelector('[data-diy-more]');
    if (more) more.open = Boolean(m && (m.fields?.length > 1 || m.mode === 'mvu' || Boolean(m.subject)));
    fields();
    root.querySelector('[data-module-record-editor]').hidden = true;
  }

  function open(scope = 'character', trigger = null) {
    defaultScope = scope === 'global' ? 'global' : 'character';
    lastTrigger = trigger;
    edit(null, defaultScope);
    paint(readViewState(app));
    if (dialog) {
      dialog.hidden = false;
      const shell = panel.querySelector?.('.memo-shell');
      if (shell) shell.inert = true;
      root.querySelector('[data-module-name]')?.focus?.();
    }
  }

  function close() {
    if (!dialog || dialog.hidden) return;
    dialog.hidden = true;
    const shell = panel.querySelector?.('.memo-shell');
    if (shell) shell.inert = false;
    lastTrigger?.focus?.();
  }

  root.querySelector('[data-diy-close]')?.addEventListener('click', close);
  dialog?.addEventListener('click', e => { if (e.target === dialog) close(); });
  dialog?.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  action('cancel-module', () => edit(null, defaultScope));
  action('module-assistant', () => onAssistant('我想新增一个记忆区块，请先问我要记录什么、从哪里读取。'));
  action('add-module-field', () => {
    captureFields();
    customFieldsTouched = true;
    if (fieldDefs.length >= 16) throw new Error('每个 DIY 最多 16 个子字段');
    fieldDefs.push({ id: makeId('field'), label: '', type: 'text' });
    fields();
  });
  root.querySelector('[data-module-mode]')?.addEventListener('change', () => { captureFields(); fields(); });
  action('read-mvu', async () => {
    captureFields();
    const result = await app.inspectMvu();
    await app.syncModules();
    fields();
    if (result.status !== 'ready') throw new Error('尚未读取到 MVU 变量，请确认当前角色卡已初始化变量框架');
  });
  action('save-module', async () => {
    captureFields();
    const name = root.querySelector('[data-module-name]').value.trim();
    if (!name) throw new Error('请先填写要记录什么（名称）');
    const normalizedFields = fieldDefs.map((f, idx) => ({
      ...f,
      label: (f.label ?? '').trim() || (idx === 0 ? name : `${name}${idx + 1}`),
    }));
    await app.saveModule({
      id: editing?.id ?? makeId('module'),
      name,
      subject: root.querySelector('[data-module-subject]').value,
      description: root.querySelector('[data-module-description]').value,
      mode: root.querySelector('[data-module-mode]').value,
      scope: root.querySelector('[data-module-scope]')?.value ?? defaultScope,
      updateMode: root.querySelector('[data-module-update-mode]')?.value ?? 'overwrite',
      recallMode: root.querySelector('[data-module-recall-mode]')?.value ?? 'always',
      fields: normalizedFields,
      enabled: root.querySelector('[data-module-enabled]').checked,
      inject: root.querySelector('[data-module-inject]').checked,
      archived: false,
    }, { expected: editing });
    edit(null, defaultScope);
  });
  action('save-module-value', async () => {
    const raw = root.querySelector('[data-module-value]').value;
    let value = raw;
    if (recordEdit.field.type === 'number') {
      if (!raw.trim()) throw new Error('数值不能为空');
      value = Number(raw);
    }
    if (recordEdit.field.type === 'boolean') {
      if (!['true', 'false'].includes(raw.trim())) throw new Error('开关填写 true 或 false');
      value = raw.trim() === 'true';
    }
    if (recordEdit.card) await app.editModuleRecord(recordEdit.card.id, value);
    else await app.rememberModule(recordEdit.module.id, recordEdit.field.id, value);
    root.querySelector('[data-module-record-editor]').hidden = true;
  });
  action('cancel-module-value', () => { root.querySelector('[data-module-record-editor]').hidden = true; });
  action('export-modules', () => download(app.exportModules(), '拾忆-扩展区块.json'));
  action('import-modules', async () => {
    const file = root.querySelector('[data-module-import]')?.files?.[0];
    if (!file) throw new Error('请选择区块定义 JSON');
    if (file.size > 1024 * 1024) throw new Error('区块定义文件上限 1 MB');
    await app.importModules(JSON.parse(await file.text()));
  });

  function record(m, fieldDef, card = null) {
    recordEdit = { module: m, field: fieldDef, card };
    root.querySelector('[data-module-record-label]').textContent = `${m.name} · ${fieldDef.label}`;
    root.querySelector('[data-module-value]').value = card ? String(card.to ?? card.value ?? card.newValue) : '';
    root.querySelector('[data-module-record-editor]').hidden = false;
    root.querySelector('[data-module-record-editor]').scrollIntoView?.({ block: 'nearest' });
  }

  function paint(s) {
    const modules = (s.modules ?? []).filter(m => !m.archived);
    const countNode = root.querySelector('[data-module-count]');
    if (countNode) countNode.textContent = String(modules.length);
    const signature = JSON.stringify([modules.map(m => [m.id, m.name, m.description, m.enabled, m.inject, m.scope, m.updateMode, m.recallMode, m.fields?.length]), s.cardRevision ?? 0, s.moduleSnapshots?.length ?? 0, s.stale]);
    if (signature === lastList) return;
    lastList = signature;

    const expanded = new Set([...root.querySelectorAll('details[data-module-id][open]')].map(e => e.dataset.moduleId));
    const umLabels = { overwrite: '覆盖', evolve: '演进', append: '追加' };
    root.querySelector('[data-module-list]').innerHTML = modules.map(m => {
      const cards = (s.cards ?? []).filter(c => c.customModuleId === m.id);
      const history = (s.moduleSnapshots ?? []).filter(r => r.moduleId === m.id && r.definition === moduleBinding(m));
      const meta = `${m.scope === 'global' ? '全局' : '人物'} · ${umLabels[m.updateMode ?? 'overwrite'] ?? '覆盖'}${m.enabled ? '' : ' · 已停用'}`;
      return `<details class="memo-card memo-diy-item" data-module-id="${esc(m.id)}" ${expanded.has(m.id) ? 'open' : ''}>
        <summary><strong>${esc(m.name)}</strong><small>${esc(meta)} · ${cards.length} 条</small></summary>
        ${m.description ? `<p class="memo-help">${esc(m.description)}</p>` : ''}
        <div class="memo-actions">
          <button type="button" data-edit-module="${esc(m.id)}">编辑</button>
          ${m.mode !== 'mvu' ? m.fields.map(f => `<button type="button" data-add-module-record="${esc(m.id)}" data-module-field="${esc(f.id)}">手填${m.fields.length > 1 ? esc(f.label) : ''}</button>`).join('') : ''}
          <button type="button" data-archive-module="${esc(m.id)}">删除</button>
        </div>
        ${cards.map(c => `<div class="memo-card"><p>${esc(recordDescription(c))}</p>${!c.readonly ? `<div class="memo-actions"><button type="button" data-edit-module-record="${esc(c.id)}">修改</button><button type="button" data-delete-module-record="${esc(c.id)}">删除</button></div>` : ''}</div>`).join('')}
        ${m.mode === 'mvu' ? `<details><summary>变量历史 · ${history.length} 楼</summary>${history.slice(-100).reverse().map(r => `<p>#${r.floor} · ${m.fields.map(f => `${esc(f.label)}：${Object.hasOwn(r.values, f.id) ? esc(String(r.values[f.id])) : '未读取'}`).join('；')}</p>`).join('')}</details>` : ''}
      </details>`;
    }).join('') || '<p class="memo-help">暂无 DIY 记录项</p>';

    const bind = (selector, fn) => {
      for (const b of root.querySelectorAll(selector)) b.addEventListener('click', () => run(() => fn(b)));
    };
    bind('[data-edit-module]', b => {
      edit(modules.find(m => m.id === b.dataset.editModule));
      root.querySelector('[data-module-name]')?.focus?.();
    });
    bind('[data-archive-module]', async b => {
      if (await host.confirm?.('删除这个 DIY 项？已有记录不会被删除。')) await app.archiveModule(b.dataset.archiveModule);
    });
    bind('[data-add-module-record]', b => {
      const m = modules.find(m => m.id === b.dataset.addModuleRecord);
      record(m, m.fields.find(f => f.id === b.dataset.moduleField));
    });
    bind('[data-edit-module-record]', b => {
      const c = s.cards.find(c => c.id === b.dataset.editModuleRecord);
      const m = modules.find(m => m.id === c.customModuleId);
      record(m, m.fields.find(f => f.id === c.fieldId), c);
    });
    bind('[data-delete-module-record]', async b => {
      if (await host.confirm?.('删除这条记录？可从回收站恢复。')) await app.deleteRecord(b.dataset.deleteModuleRecord);
    });
  }

  edit(null, defaultScope);
  return { paint, open, close };
}
