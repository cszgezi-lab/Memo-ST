import { readViewState } from '../src/product-view-scheduling.js';
import { runtimeLogSummary } from './product-runtime-log.js';
import { esc, foldCardHTML, formatUnits, clipText } from './rpg-ui-helpers.js';

export function mountRpgRecallTab({ root, app, run, toast, download, host }) {
  const ui = {
    showYaml: false,
    folds: {},
    probeText: '',
    openInjIdx: null,
    dictSearch: '',
    dictEdit: null, // { isNew, origName, name, kind, aliases, disabled }
  };

  let lastSig = '';
  let budgetTimer = null;

  function renderDictGridHTML(s) {
    const entries = (s.dictionary?.entries ?? []).filter(e => !e.deleted);
    const q = ui.dictSearch.trim().toLocaleLowerCase();
    const filtered = q
      ? entries.filter(e => `${e.name} ${e.kind || ''} ${(e.aliases || []).join(' ')}`.toLocaleLowerCase().includes(q))
      : entries;
    const ed = ui.dictEdit;

    const dictEdHTML = () => `
      <div class="bubble-card is-editing">
        <div class="new-type-row">
          ${['人物', '地点', '物品', '组织', '术语'].map(k => `<button type="button" class="new-type-pill ${(ed.kind || '人物') === k ? 'active' : ''}" data-dict-kind="${k}">${k}</button>`).join('')}
        </div>
        <input class="inline-title" data-dict-name value="${esc(ed.name || '')}" placeholder="正式名称" />
        <textarea class="inline-body" data-dict-aliases rows="2" placeholder="别称（用逗号或顿号分隔）">${esc(ed.aliases || '')}</textarea>
        <div class="inline-foot">
          <div class="inline-foot-l">
            ${!ed.isNew ? `<button type="button" class="inject-pill ${ed.disabled ? 'off' : ''}" data-dict-toggle-dis><i></i>${ed.disabled ? '已停用' : '启用中'}</button>` : ''}
            ${!ed.isNew ? `<button type="button" class="inline-link-btn del" data-dict-del>删除</button>` : ''}
          </div>
          <div class="inline-foot-r">
            <button type="button" class="inline-link-btn" data-dict-cancel>取消</button>
            <button type="button" class="inline-save-btn" data-dict-save>保存</button>
          </div>
        </div>
      </div>`;

    return `
      ${ed?.isNew ? dictEdHTML() : ''}
      ${filtered.length ? filtered.slice(0, 60).map(e => (!ed?.isNew && ed?.origName === e.name) ? dictEdHTML() : `
        <div class="tile-card ${e.disabled ? 'warn' : ''}" data-dict-open="${esc(e.name)}">
          <span class="clue-tag" style="align-self:flex-start">${esc(e.kind || '词条')}</span>
          <span class="tile-title">${esc(e.name)}</span>
          ${(e.aliases || []).length ? `<span class="tile-sub">${esc(e.aliases.slice(0, 2).join('、'))}</span>` : ''}
        </div>`).join('') : '<div style="grid-column:1/-1;padding:14px;text-align:center;font-size:11.5px;color:#7e98b4">暂无词条</div>'}`;
  }

  function paint(s, force = false) {
    if (!root) return;
    const st = s.settings ?? {};
    const injOn = st.injectionEnabled !== false;
    const rerankOn = Boolean(st.rerankEnabled);
    const rerankReady = Boolean(String(st.rerankEndpoint ?? '').trim() && String(st.rerankModel ?? '').trim());
    const budget = Number(st.retrievalBudgetUnits) || 10000;
    const worldMode = st.worldEvolutionMode || 'opportunistic';
    const actual = s.actual;
    const rawInj = Array.isArray(s.injectionLog) ? s.injectionLog : (s.injectionLog?.entries ?? []);
    const injLogs = [...rawInj].reverse();
    const dictCount = (s.dictionary?.entries ?? []).filter(e => !e.deleted).length;

    const sig = `${injOn}|${rerankOn}|${rerankReady}|${budget}|${worldMode}|${actual?.usedUnits ?? ''}|${actual?.cards?.length ?? 0}|${s.preview?.usedUnits ?? ''}|${s.preview?.text?.length ?? 0}|${injLogs.length}|${injLogs[0]?.id ?? injLogs[0]?.at ?? ''}|${dictCount}|${st.aliases ?? ''}|${ui.showYaml}|${JSON.stringify(ui.folds)}|${ui.openInjIdx}|${JSON.stringify(ui.dictEdit)}`;
    if (!force && sig === lastSig) return;
    lastSig = sig;

    const used = Number(actual?.usedUnits ?? 0);
    const burst = Math.max(0, used - budget);
    const pct = Math.min(100, Math.round((used / Math.max(1000, budget)) * 100));
    const trace = actual?.trace ?? {};
    const v4 = trace.v4 ?? {};
    const recallMs = Number.isFinite(trace?.timings?.recallMs) ? `${Math.round(trace.timings.recallMs)} ms` : '—';
    const rerankStatus = trace?.rerank?.status || '';
    const rerankCount = Array.isArray(trace?.rerank?.scores) ? trace.rerank.scores.length : null;
    const rerankMs = Number.isFinite(trace?.timings?.rerankMs) ? `${Math.round(trace.timings.rerankMs)} ms` : '';
    const rerankNote = rerankStatus === 'fallback'
      ? ' / 重排已回退本地'
      : rerankStatus === 'passed'
        ? ` / 重排${rerankCount !== null ? ` ${rerankCount} 条` : ''}${rerankMs ? ` ${rerankMs}` : ''}`
        : (rerankMs ? ` / 重排 ${rerankMs}` : '');
    const cardCount = actual?.cards?.length ?? 0;

    const badges = [];
    const chronCnt = v4.chronicles?.length ?? trace.counts?.chronicles ?? 0;
    const voiceCnt = v4.voices?.length ?? trace.counts?.voices ?? 0;
    if (chronCnt) badges.push(`<span class="v4-pill"><i></i>经历脉络 ${chronCnt}</span>`);
    if (voiceCnt) badges.push(`<span class="v4-pill mint"><i></i>说话习惯 ${voiceCnt}</span>`);
    if (v4.reunion?.length) badges.push(`<span class="v4-pill"><i></i>重逢 ${esc(clipText(v4.reunion.map(r => r.actor || r).join('、'), 12))}</span>`);
    if (v4.sceneEcho?.length) badges.push(`<span class="v4-pill mint"><i></i>关联旧事 ${v4.sceneEcho.length}</span>`);
    if (v4.worldEvolution?.length || v4.worldSeeds?.length) badges.push(`<span class="v4-pill amber"><i></i>场外动向 ${(v4.worldEvolution || v4.worldSeeds).length}</span>`);
    if (v4.pairHistories?.length) badges.push(`<span class="v4-pill"><i></i>共同经历 ${v4.pairHistories.length}</span>`);

    const previewBox = s.preview ? `<pre class="yaml-box" style="margin-bottom:10px">${esc(s.preview.text || `命中 ${s.preview.cards?.length ?? 0} 条 / ${s.preview.usedUnits ?? 0} 单位`)}</pre>` : '';

    const probeBody = `
      <div class="field-row"><textarea class="rpg-textarea" data-probe-input rows="2" placeholder="输入测试句">${esc(ui.probeText)}</textarea></div>
      <div class="action-strip" style="margin-top:0;margin-bottom:11px">
        <button type="button" class="rpg-btn primary" data-run-probe>试召回</button>
      </div>
      ${previewBox}
      <div class="line-head">
        <span>注入日志</span><div class="line-rule"></div>
        <button type="button" class="head-act" data-inj-export>导出</button>
        <button type="button" class="head-act" style="color:#f29ca8" data-inj-clear>清空</button>
      </div>
      <div class="tile-grid">
        ${injLogs.length ? injLogs.slice(0, 18).map((l, idx) => {
          const isOpen = ui.openInjIdx === idx;
          const cnt = l.selectedCount ?? l.count ?? l.selected?.length ?? l.cards?.length ?? 0;
          const u = l.chars ? `${l.chars} 字` : formatUnits(l.usedUnits ?? l.units ?? l.budgetUnits ?? 0);
          const msVal = l.elapsedMs ?? l.recallMs ?? l.timings?.totalMs;
          const ms = Number.isFinite(msVal) ? `${Math.round(msVal)} ms` : '';
          const tStr = l.at ? new Date(l.at).toTimeString().slice(0, 5) : `#${injLogs.length - idx}`;
          const stCls = l.status === 'failed' ? 'err' : l.degraded ? 'warn' : (l.status === 'prepared' ? 'done' : '');
          const detailText = [l.query ? `查询：${l.query}` : '', l.text ? `注入：${l.text}` : (l.summary || '')].filter(Boolean).join('\n') || '已记录本轮注入';
          return `
            <div class="tile-card ${stCls} ${isOpen ? 'open' : ''}" data-open-inj="${idx}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                <span class="tile-title">${esc(tStr)}</span>
                <span class="clue-tag ${l.degraded ? 'amber' : 'ice'}">${esc(l.degraded ? '降级' : u)}</span>
              </div>
              <span class="tile-sub">${cnt} 条${ms ? ` / ${ms}` : ''}</span>
              ${isOpen ? `<div class="link-detail" style="margin-top:5px;padding-top:6px;white-space:pre-wrap">${esc(clipText(detailText, 360))}</div>` : ''}
            </div>`;
        }).join('') : '<div style="grid-column:1/-1;padding:12px;text-align:center;font-size:11.5px;color:#7e98b4">暂无注入记录</div>'}
      </div>`;

    const dictBody = `
      <div style="display:flex;gap:7px;margin-bottom:10px">
        <input class="glass-search" type="text" data-dict-search style="flex:1" value="${esc(ui.dictSearch)}" placeholder="搜索词条或别称" />
        <button type="button" class="tiny-btn accent" data-dict-add>新增</button>
      </div>
      <div class="tile-grid" data-dict-grid-host>${renderDictGridHTML(s)}</div>`;

    root.innerHTML = `
      <div class="sw-pair">
        <div class="sw-row">
          <strong>召回</strong>
          <button type="button" class="sw ${injOn ? '' : 'off'}" data-rec-toggle="injectionEnabled"></button>
        </div>
        <div class="sw-row">
          <div style="display:flex;align-items:center;gap:6px">
            <strong>重排</strong>
            ${!rerankReady ? `<button type="button" class="head-act" data-rpg-jump="rerank-api" style="font-size:10.5px">未配置</button>` : ''}
          </div>
          <button type="button" class="sw ${rerankOn ? '' : 'off'}" data-rec-toggle="rerankEnabled"></button>
        </div>
      </div>

      <div class="bubble-card" style="margin-bottom:8px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px">
          <strong style="margin:0">召回预算</strong>
          <span style="font-size:11px;color:#9be7f8;font-weight:600" data-budget-lbl>${budget > 0 ? `${budget.toLocaleString()} (+2k 弹性)` : '0（已关闭历史注入）'}</span>
        </div>
        <div class="budget-input-row">
          <input class="rpg-range" type="range" min="0" max="30000" step="1000" value="${Math.min(30000, Math.max(0, budget))}" data-budget-slider />
          <input class="budget-num" type="number" min="0" max="60000" step="500" value="${budget}" data-budget-num aria-label="召回预算数值" />
        </div>
      </div>

      <div class="bubble-card" style="margin-bottom:12px">
        <strong style="margin-bottom:6px">场外演化</strong>
        <div class="seg-3">
          ${[['off', '关闭'], ['opportunistic', '顺势'], ['proactive', '积极']].map(([k, l]) =>
            `<button type="button" class="seg-opt ${worldMode === k ? 'active' : ''}" data-world-mode="${k}">${l}</button>`
          ).join('')}
        </div>
      </div>

      <div class="line-head">
        <span>本轮召回</span><div class="line-rule"></div>
        <button type="button" class="head-act" data-toggle-yaml>${ui.showYaml ? '收起 YAML' : '查看 YAML'}</button>
        <button type="button" class="head-act" data-export-recent-recall>导出近 20 次</button>
      </div>
      <div class="bubble-card" style="margin-bottom:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:#cde4f8;gap:6px;flex-wrap:wrap">
          <span><b>${cardCount}</b> 条　<b>${used.toLocaleString()}</b> / ${budget.toLocaleString()}${burst > 0 ? ` <span style="color:#f8d784">(+${burst} 弹性)</span>` : ''}</span>
          <span style="color:${rerankStatus === 'fallback' ? '#f8d784' : '#8edcf0'}">${esc(recallMs + rerankNote)}</span>
        </div>
        <div class="load-bar">
          <div style="width:${Math.round(pct * 0.42)}%;background:#7ad8ef"></div>
          <div style="width:${Math.round(pct * 0.30)}%;background:#92e6c2"></div>
          <div style="width:${Math.round(pct * 0.28)}%;background:#f0ca78"></div>
        </div>
        ${badges.length ? `<div class="v4-badges-grid">${badges.join('')}</div>` : `<div style="font-size:11px;color:#7e98b4;margin-top:4px">${actual ? '已就绪' : '发送一轮对话后将在此显示召回实况'}</div>`}
        ${ui.showYaml ? `<pre class="yaml-box">${esc(actual?.text || '尚无已注入文本')}</pre>` : ''}
      </div>

      <div class="entry-list">
        ${foldCardHTML({ key: 'probe', num: '试', title: '试召回 / 注入日志', meta: injLogs.length ? `${injLogs.length} 条` : '', open: Boolean(ui.folds.probe), body: probeBody })}
        ${foldCardHTML({ key: 'dict', num: '词', title: '别名词典', meta: `${dictCount} 词条`, open: Boolean(ui.folds.dict), body: dictBody })}
      </div>`;
  }

  root.addEventListener('input', event => {
    const slider = event.target.closest?.('[data-budget-slider]');
    if (slider) {
      const val = Number(slider.value);
      const lbl = root.querySelector('[data-budget-lbl]');
      const numEl = root.querySelector('[data-budget-num]');
      if (lbl) lbl.textContent = val > 0 ? `${val.toLocaleString()} (+2k 弹性)` : '0（已关闭历史注入）';
      if (numEl) numEl.value = String(val);
      clearTimeout(budgetTimer);
      budgetTimer = setTimeout(() => {
        void run(async () => { await app.saveSettings({ retrievalBudgetUnits: val }); toast(`召回预算已设为 ${val.toLocaleString()}`); }, { name: 'save-settings' });
      }, 320);
      return;
    }
    const probe = event.target.closest?.('[data-probe-input]');
    if (probe) { ui.probeText = probe.value; return; }
    const dSearch = event.target.closest?.('[data-dict-search]');
    if (dSearch) {
      ui.dictSearch = dSearch.value;
      const hostEl = root.querySelector('[data-dict-grid-host]');
      if (hostEl) hostEl.innerHTML = renderDictGridHTML(readViewState(app));
    }
  });

  root.addEventListener('change', event => {
    const slider = event.target.closest?.('[data-budget-slider]');
    if (slider) {
      clearTimeout(budgetTimer);
      const val = Number(slider.value);
      void run(async () => { await app.saveSettings({ retrievalBudgetUnits: val }); toast(`召回预算已设为 ${val.toLocaleString()}`); }, { name: 'save-settings' });
      return;
    }
    const numEl = event.target.closest?.('[data-budget-num]');
    if (numEl) {
      clearTimeout(budgetTimer);
      const raw = parseInt(numEl.value, 10);
      const val = Number.isNaN(raw) ? 10000 : Math.min(60000, Math.max(0, raw));
      numEl.value = String(val);
      const sl = root.querySelector('[data-budget-slider]');
      if (sl) sl.value = String(Math.min(30000, val));
      const lbl = root.querySelector('[data-budget-lbl]');
      if (lbl) lbl.textContent = val > 0 ? `${val.toLocaleString()} (+2k 弹性)` : '0（已关闭历史注入）';
      void run(async () => { await app.saveSettings({ retrievalBudgetUnits: val }); toast(`召回预算已设为 ${val.toLocaleString()}`); }, { name: 'save-settings' });
    }
  });

  root.addEventListener('click', event => {
    const t = event.target.closest?.('button, [data-fold-toggle], [data-open-inj], [data-dict-open]');
    if (!t) return;
    const s = readViewState(app);

    if (t.dataset.recToggle) {
      const key = t.dataset.recToggle;
      const next = key === 'injectionEnabled' ? !(s.settings?.injectionEnabled !== false) : !s.settings?.rerankEnabled;
      const label = key === 'injectionEnabled' ? (next ? '已开启记忆召回注入' : '已关闭记忆召回注入') : (next ? '已开启重排' : '已关闭重排');
      void run(async () => { await app.saveSettings({ [key]: next }); toast(label); }, { name: 'save-settings', button: t });
      return;
    }
    if (t.dataset.worldMode) {
      const m = t.dataset.worldMode;
      const label = ({ off: '已关闭场外演化', opportunistic: '场外演化已切为顺势', proactive: '场外演化已切为积极' })[m] || '已更新';
      void run(async () => { await app.saveSettings({ worldEvolutionMode: m }); toast(label); }, { name: 'save-settings', button: t });
      return;
    }
    if (t.hasAttribute('data-toggle-yaml')) {
      ui.showYaml = !ui.showYaml;
      if (ui.showYaml && !s.actual?.text) toast('当前暂无已注入文本，发送一轮对话后即可查看');
      paint(s, true);
      return;
    }
    if (t.hasAttribute('data-export-recent-recall')) {
      toast('正在准备导出近 20 次召回…');
      void run(async () => {
        const data = await app.exportRecentRecall();
        await download(data, 'Memo-最近20次召回.json');
      }, { name: 'export-recall', button: t, busyText: '导出中…' });
      return;
    }
    if (t.dataset.foldToggle) {
      const k = t.dataset.foldToggle;
      ui.folds[k] = !ui.folds[k];
      paint(s, true);
      return;
    }
    if (t.hasAttribute('data-run-probe')) {
      const online = Boolean(s.settings?.rerankEnabled);
      toast(online ? '正在试召回（含重排）…' : '正在本地试召回…');
      void run(async () => {
        await app.preview(ui.probeText, { online });
        const after = readViewState(app);
        const pv = after.preview;
        paint(after, true);
        const cnt = pv?.cards?.length ?? 0;
        const units = pv?.usedUnits ?? 0;
        toast(cnt ? `试召回完成：命中 ${cnt} 条 / ${units} 单位` : '试召回完成：未命中相关记忆');
      }, { name: 'preview', button: t, busyText: '召回中…' });
      return;
    }
    if (t.hasAttribute('data-inj-export')) {
      void run(async () => {
        const data = await app.exportInjectionLog();
        await download(data, 'Memo-注入日志.json');
      }, { name: 'export-inj', button: t });
      return;
    }
    if (t.hasAttribute('data-inj-clear')) {
      void run(async () => {
        if (await host.confirm?.('清空注入日志？') !== true) return;
        await app.clearInjectionLog();
        toast('已清空注入日志');
      }, { name: 'clear-inj', button: t });
      return;
    }
    if (t.dataset.openInj !== undefined) {
      const idx = Number(t.dataset.openInj);
      ui.openInjIdx = ui.openInjIdx === idx ? null : idx;
      paint(s, true);
      return;
    }
    if (t.hasAttribute('data-dict-add')) {
      ui.dictEdit = { isNew: true, origName: '', name: '', kind: '人物', aliases: '', disabled: false };
      paint(s, true);
      root.querySelector('[data-dict-name]')?.focus({ preventScroll: true });
      return;
    }
    if (t.dataset.dictOpen) {
      const entry = (s.dictionary?.entries ?? []).find(e => e.name === t.dataset.dictOpen);
      if (!entry) return;
      ui.dictEdit = { isNew: false, origName: entry.name, name: entry.name, kind: entry.kind || '人物', aliases: (entry.aliases || []).join('、'), disabled: Boolean(entry.disabled), entry };
      paint(s, true);
      return;
    }
    if (t.dataset.dictKind && ui.dictEdit) {
      ui.dictEdit.kind = t.dataset.dictKind;
      paint(s, true);
      return;
    }
    if (t.hasAttribute('data-dict-toggle-dis') && ui.dictEdit) {
      const nEl = root.querySelector('[data-dict-name]');
      const aEl = root.querySelector('[data-dict-aliases]');
      if (nEl) ui.dictEdit.name = nEl.value;
      if (aEl) ui.dictEdit.aliases = aEl.value;
      ui.dictEdit.disabled = !ui.dictEdit.disabled;
      paint(s, true);
      return;
    }
    if (t.hasAttribute('data-dict-cancel')) {
      ui.dictEdit = null;
      paint(s, true);
      return;
    }
    if (t.hasAttribute('data-dict-del') && ui.dictEdit && !ui.dictEdit.isNew) {
      const ed = ui.dictEdit;
      void run(async () => {
        await app.saveDictionaryEntry({ ...(ed.entry || {}), name: ed.origName, deleted: true, disabled: false });
        ui.dictEdit = null;
        paint(readViewState(app), true);
        toast('已删除词条');
      }, { name: 'save-dictionary', button: t });
      return;
    }
    if (t.hasAttribute('data-dict-save') && ui.dictEdit) {
      const ed = ui.dictEdit;
      const name = (root.querySelector('[data-dict-name]')?.value || '').trim();
      const aliases = (root.querySelector('[data-dict-aliases]')?.value || '').trim();
      if (!name) { toast('请填写正式名称', true); return; }
      void run(async () => {
        const aliasList = aliases.split(/[,，、\n]+/).map(x => x.trim()).filter(Boolean);
        await app.saveDictionaryEntry({
          ...(ed.entry || {}),
          originalName: ed.isNew ? undefined : ed.origName,
          name,
          kind: ed.kind || '人物',
          aliases: aliasList,
          disabled: Boolean(ed.disabled),
        });
        ui.dictEdit = null;
        paint(readViewState(app), true);
        toast('词条已保存');
      }, { name: 'save-dictionary', button: t });
    }
  });

  return { paint, dispose() { clearTimeout(budgetTimer); } };
}

export function mountRpgLogTab({ root, app, run, toast, download, host }) {
  const ui = {
    filter: 'all', // 'all' | 'issues'
    page: 1,
    pageSize: 18,
    openIdx: null,
    copyBoxText: '',
  };

  let lastSig = '';
  let loadedOnce = false;

  function loadPage() {
    if (typeof app.loadRuntimeLog === 'function') {
      void Promise.resolve(app.loadRuntimeLog({ filter: ui.filter, page: ui.page, pageSize: ui.pageSize })).catch(() => {});
    }
  }

  function paint(s, force = false) {
    if (!root) return;
    if (!loadedOnce) { loadedOnce = true; loadPage(); }
    const log = s.runtimeLog ?? {};
    const rawEntries = log.items ?? log.entries ?? [];
    // Newest entries first (matching runtime-log newest-at-end storage)
    const allItems = [...rawEntries].reverse();
    const issueCount = allItems.filter(e => ['error', 'warning'].includes(e.level)).length;
    const items = ui.filter === 'issues'
      ? allItems.filter(e => ['error', 'warning'].includes(e.level))
      : allItems;
    const total = items.length;
    const pages = Math.max(1, Math.ceil(total / ui.pageSize));
    if (ui.page > pages) ui.page = pages;
    const pageSlice = items.slice((ui.page - 1) * ui.pageSize, ui.page * ui.pageSize);
    const sig = `${allItems.length}|${total}|${ui.filter}|${ui.page}|${ui.openIdx}|${Boolean(ui.copyBoxText)}|${allItems[0]?.id ?? allItems[0]?.at ?? ''}|${pageSlice[0]?.id ?? ''}`;
    if (!force && sig === lastSig) return;
    lastSig = sig;

    root.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;flex-wrap:wrap">
        <div class="sub-pills">
          <button type="button" class="s-pill ${ui.filter === 'all' ? 'active' : ''}" data-log-flt="all">全部 (${allItems.length})</button>
          <button type="button" class="s-pill ${ui.filter === 'issues' ? 'active' : ''}" data-log-flt="issues">异常 (${issueCount})</button>
        </div>
        <div style="display:flex;gap:5px">
          <button type="button" class="tiny-btn" data-log-copy40>复制 40 条</button>
          <button type="button" class="tiny-btn" data-log-export>导出</button>
          <button type="button" class="tiny-btn" style="color:#f29ca8" data-log-clear>清空</button>
        </div>
      </div>
      ${ui.copyBoxText ? `
        <div class="bubble-card is-editing" style="margin-bottom:10px">
          <textarea class="inline-body code" rows="5" readonly>${esc(ui.copyBoxText)}</textarea>
          <div class="inline-foot" style="margin-top:6px"><div class="inline-foot-l"></div><div class="inline-foot-r"><button type="button" class="inline-link-btn" data-log-close-copy>收起</button></div></div>
        </div>` : ''}
      <div class="tile-grid">
        ${pageSlice.length ? pageSlice.map((e, idx) => {
          const isErr = e.level === 'error';
          const isWarn = e.level === 'warning';
          const isBatch = e.phase === 'batch';
          const cls = isErr ? 'rose' : isWarn ? 'amber' : isBatch ? 'mint' : 'ice';
          const cardCls = isErr ? 'err' : isWarn ? 'warn' : isBatch ? 'done' : '';
          const tag = isErr ? '异常' : isWarn ? '提醒' : isBatch ? '批次已存' : (e.task === 'recall' ? '召回' : '记录');
          const time = e.at ? new Date(e.at).toTimeString().slice(0, 5) : '';
          const summary = runtimeLogSummary(e);
          const isOpen = ui.openIdx === idx;
          return `
            <div class="tile-card ${cardCls} ${isOpen ? 'open' : ''}" data-open-log="${idx}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:4px">
                <span class="clue-tag ${cls}">${esc(tag)}</span>
                <span style="font-size:10px;color:#86a4c2">${esc(time)}</span>
              </div>
              ${isOpen
                ? `<div class="link-detail" style="margin-top:4px;padding-top:6px;color:#e4effb">${esc(summary)}</div>`
                : `<span class="tile-sub" style="color:#cbd9ea">${esc(summary)}</span>`}
            </div>`;
        }).join('') : '<div style="grid-column:1/-1;padding:24px;text-align:center;font-size:12px;color:#7e98b4">暂无运行日志</div>'}
      </div>
      <div class="pager-bar">
        <button type="button" class="rpg-btn sm" data-log-page="-1" ${ui.page <= 1 ? 'disabled' : ''}>上一页</button>
        <span style="font-size:11px;color:#8fa3bc">${ui.page} / ${pages} 页（共 ${total} 条）</span>
        <button type="button" class="rpg-btn sm" data-log-page="1" ${ui.page >= pages ? 'disabled' : ''}>下一页</button>
      </div>`;
  }

  root.addEventListener('click', event => {
    const t = event.target.closest?.('button, [data-open-log]');
    if (!t) return;
    if (t.dataset.logFlt) {
      ui.filter = t.dataset.logFlt;
      ui.page = 1;
      ui.openIdx = null;
      loadPage();
      paint(readViewState(app), true);
      return;
    }
    if (t.dataset.openLog !== undefined) {
      const idx = Number(t.dataset.openLog);
      ui.openIdx = ui.openIdx === idx ? null : idx;
      paint(readViewState(app), true);
      return;
    }
    if (t.dataset.logPage) {
      ui.page = Math.max(1, ui.page + Number(t.dataset.logPage));
      ui.openIdx = null;
      loadPage();
      paint(readViewState(app), true);
      return;
    }
    if (t.hasAttribute('data-log-close-copy')) {
      ui.copyBoxText = '';
      paint(readViewState(app), true);
      return;
    }
    if (t.hasAttribute('data-log-copy40')) {
      void run(async () => {
        const s = readViewState(app);
        const raw = s.runtimeLog?.items ?? s.runtimeLog?.entries ?? [];
        const items = [...raw].reverse().slice(0, 40);
        const text = items.map(e => `[${e.at ? new Date(e.at).toLocaleTimeString() : ''}] ${runtimeLogSummary(e)}`).join('\n') || '暂无日志';
        ui.copyBoxText = text;
        paint(s, true);
        try { await host.navigator?.clipboard?.writeText(text); toast(`已复制最新 ${items.length} 条日志`); }
        catch { toast(`已展开最新 ${items.length} 条日志，可直接复制`); }
      }, { name: 'copy-log', button: t });
      return;
    }
    if (t.hasAttribute('data-log-export')) {
      void run(async () => {
        const data = await app.exportRuntimeLog();
        await download(data, 'Memo-运行日志.json');
      }, { name: 'export-log', button: t });
      return;
    }
    if (t.hasAttribute('data-log-clear')) {
      void run(async () => {
        if (await host.confirm?.('清空运行日志？') !== true) return;
        await app.clearRuntimeLog();
        toast('日志已清空');
      }, { name: 'clear-log', button: t });
    }
  });

  return { paint, refresh: loadPage, dispose() {} };
}
