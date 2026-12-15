import { esc, field, setting } from '../src/product-settings-ui.js';
import { DYNAMIC_PERSONA_PROMPT, currentPersonaProfiles } from '../src/dynamic-persona.js';
import { PERSONA_SOURCE_LABELS, PERSONA_SOURCE_REASONS, isPristineCanonProfile } from '../src/persona2-worldbook.js';
import { failureText } from '../src/product-feedback.js';
import { readViewState } from '../src/product-view-scheduling.js';

export function personaSourceDetails(p, guide, sources) {
  const bindings = [...new Map((p.bindings ?? []).map(b => [JSON.stringify([b.book, b.uid]), { book: b.book, title: b.title ?? b.originalName ?? b.name ?? '未命名条目' }])).values()];
  const reason = sources?.length ? null : (PERSONA_SOURCE_REASONS[guide?.reason] ?? PERSONA_SOURCE_REASONS.no_book);
  const hint = sources?.length ? '' : `<p>${esc(reason)}</p>`;
  const gate = p.gateReport;
  const gateHTML = gate
    ? `<p class="memo-help">工艺门禁：自动清理 ${gate.fixes?.length ?? 0} 处；单对象串戏剥离 ${gate.bleedLifted?.length ?? 0} 处。</p>`
    : '';
  const originLabel = p.adoptedFromCanon
    ? (isPristineCanonProfile(p) ? '原书标准 YAML，尚未演进：原条目原样生效，不替换不重复注入' : '原书 YAML 已随剧情演进：纯静态原条目在内存中替换，含脚本的条目以补充覆盖')
    : p.manual
      ? '手动编写 / 编辑的 YAML 档案'
      : '剧情演进 YAML 档案';
  return `<details data-persona-sources><summary>来源与接管状态 · ${bindings.length} 个原书静态条目</summary><p>${esc(originLabel)}</p>${bindings.map(s => `<p>${esc(s.book)} · ${esc(s.title)}（原书只读）</p>`).join('')}${hint}${gateHTML}</details>`;
}

export function dynamicPersonaProgressText(d) {
  if (!d.plan) return '独立进度尚未读取';
  const p = d.plan;
  const activeCount = currentPersonaProfiles(d.profiles ?? []).length;
  return `已有 ${activeCount} 份 YAML 档案 · 起点第 ${p.startFloor} 楼 · 巡检周期 ${p.every} 楼 · 最新 ${d.lastIndex ?? '未读取'} 楼 · 保留 ${p.keepRecent} 楼。按楼层分批打包增量更新活跃常驻角色。`;
}

export function dynamicPersonaFailureText(d) {
  const f = d.failureDetails;
  return f
    ? [
        failureText({ code: f.code, details: f }),
        f.modelRequested === false ? '本次尚未请求模型' : f.modelRequested ? '本次已请求模型' : null,
        d.failureStorage ? '失败进度未保存；原有档案仍保留' : null,
      ].filter(Boolean).join(' · ')
    : '';
}

export function dynamicPersonaHTML() {
  return `<section data-persona-workflow data-view="dynamic-persona" hidden>
<div class="memo-top"><h3>动态人设 2.0 · YAML 声口演进</h3></div>
<p data-persona-status role="status"></p>
<details data-persona-failure hidden><summary>本次失败详情（不依赖日志导出）</summary><p data-persona-failure-text class="memo-help"></p></details>
<details class="memo-card memo-option-group" data-persona-controls><summary>更新人物 <small>自动分批 / 手动按批</small></summary>
<div class="memo-actions"><button type="button" data-persona-tab="auto" aria-pressed="true">自动分批</button><button type="button" data-persona-tab="manual" aria-pressed="false">手动按批</button></div>
<div class="memo-card" data-persona-auto>
<div class="memo-grid">${setting('dynamicPersonaEvery')}${setting('dynamicPersonaKeepRecent')}</div>
${setting('dynamicPersonaShieldStatic')}
${field('当前聊天自动起算楼层', '<input data-persona-start type="number" min="0" value="1">')}
<div class="memo-actions"><button type="button" data-persona-save>保存设置</button></div>
</div>
<div class="memo-card" data-persona-manual hidden>
<h4>按楼层分批手动更新（前批自动传后批）</h4><p class="memo-help">按「每批多少楼」顺序推进，前一批演进出的动态人设自动传给下一批作基线。每批内部将活跃常驻非玩家角色打包填表增量更新（默认 1 批 1 次请求）；也可手动勾选指定角色。</p>
<div class="memo-grid">${field('从哪一楼', '<input type="number" min="0" value="1" data-persona-manual-start>')}${field('到哪一楼', '<input type="number" min="0" data-persona-manual-end>')}${field('每批多少楼', '<input type="number" min="1" max="200" value="40" data-persona-manual-size>')}</div>
<div class="memo-p2-char-picker" data-persona-manual-chars></div>
<label><input type="checkbox" checked data-persona-manual-handoff> 完成后推进自动起算楼层</label>
<div class="memo-actions"><button type="button" data-persona-manual-start-run>开始按批更新</button></div>
<p role="status" data-persona-manual-status></p>
<div class="memo-actions"><button type="button" data-persona-manual-pause>暂停队列</button><button type="button" data-persona-manual-continue>继续未完成</button><button type="button" data-persona-manual-discard>清空队列</button></div>
<div data-persona-manual-items></div><div class="memo-actions"><button type="button" data-persona-manual-prev>上一页</button><span data-persona-manual-page></span><button type="button" data-persona-manual-next>下一页</button></div>
</div>
</details>
<details class="memo-card memo-option-group" data-persona-settings><summary>共用预设与请求预算</summary>
${setting('dynamicPersonaMvuMode')}${setting('dynamicPersonaInputUnits')}${setting('dynamicPersonaOutputTokens')}${setting('dynamicPersonaDeadlineMs')}${field('发给人设模型的补充指导词（留空使用内置 Persona 2.0 提示词）', `<textarea rows="12" data-persona-prompt>${esc(DYNAMIC_PERSONA_PROMPT)}</textarea>`)}<div class="memo-actions"><button type="button" data-persona-budget-save>保存预设与预算</button><button type="button" data-persona-default>恢复内置预设</button></div></details>
<details class="memo-card memo-option-group" data-persona-worldbook-management><summary>原书安全扫描、零损耗直采与屏蔽清单</summary>
<div class="memo-actions"><button type="button" class="memo-primary" data-persona-worldbook-adopt>扫描并直采原书 YAML（0 API）</button><button type="button" data-persona-worldbook-sync>导出到世界书镜像</button></div>
<p class="memo-help" data-persona-worldbook-read></p><p class="memo-help" data-persona-worldbook></p>
<details class="memo-card memo-option-group" data-persona-source-audit><summary>原书条目源码安全审计与单条屏蔽开关</summary><p class="memo-help">仅对源码不含 EJS/阶段脚本的纯静态单人条目允许内存接管；取消勾选可单独放行某一条目。所有含 EJS 或公共世界观条目永久保护放行，永不修改磁盘原卡。</p><div data-persona-source-audit-list></div></details></details>
<details class="memo-card"><summary>本轮动态人设注入</summary><p data-persona-injected-info></p><div class="memo-packet" data-persona-injected-text></div></details>
</section><section data-persona-library data-view="persona-profiles" hidden><div class="memo-top"><h3>角色 YAML 档案库</h3><button type="button" data-jump="people">返回人物</button></div>
<div class="memo-actions"><button type="button" data-persona-profile-prev>上一组人物</button><button type="button" data-persona-profile-next>下一组人物</button><span data-persona-profile-page></span></div><div data-persona-profiles></div>
</section>`;
}

export function personaCardSections(p) {
  const doc = p.yaml ?? {};
  const profile = doc.character_profile ?? {};
  const guide = doc.expression_guide ?? {};
  const value = x => Array.isArray(x) ? x.map(value).filter(Boolean).join(' · ')
    : x && typeof x === 'object' ? Object.values(x).map(value).filter(Boolean).join(' · ')
      : String(x ?? '').replace(/^[ \t]*(?:#{1,6}|[-*])\s+/gm, '').replace(/\*\*|__|\x60/g,'').trim();
  const section = (title, body) => body ? `<section class="memo-p2-value"><h5>${title}</h5>${body}</section>` : '';
  const paragraph = x => value(x) ? `<p>${esc(value(x))}</p>` : '';
  const basic = profile.basic;
  const identity = basic && typeof basic === 'object' ? Object.entries(basic).filter(([k])=>k!=='name').map(([,v])=>v) : basic;
  const examples = [guide.positive_examples, guide.voice_examples].flat().filter(Boolean);
  const attitudes = Array.isArray(doc.target_attitudes) ? doc.target_attitudes : [];
  const aliases = value(p.aliases);
  return [
    aliases ? `<p class="memo-help">又名 ${esc(aliases)}</p>` : '',
    section('身份',paragraph(identity)),
    section('性格与动机',paragraph(profile.core_traits)+paragraph(profile.motivation)),
    section('经历与物品',paragraph(profile.keepsakes ?? p.keepsakes)+paragraph(profile.facts ?? p.facts)),
    section('说话方式',paragraph(guide.speaking_habits)+paragraph(guide.voice_and_mannerisms)),
    section('相处边界',paragraph(guide.boundaries)),
    section('对不同人物的态度',attitudes.filter(t=>t?.target).map(t=>`<div class="memo-p2-target"><strong>${esc(value(t.target))}</strong>${paragraph([t.address,t.attitude_and_register])}${paragraph(t.public_vs_private)}</div>`).join('')),
    section('说话示例',examples.map(q=>`<blockquote>${esc(value(q))}</blockquote>`).join('')),
    profile.background || profile.appearance || doc.canon_analysis ? `<details><summary>背景与外貌</summary>${paragraph(profile.appearance)}${paragraph(profile.background)}${paragraph(doc.canon_analysis)}</details>` : '',
  ].join('');
}

export function mountDynamicPersona({ panel, app, run, host = globalThis }) {
  const $ = s => panel.querySelector?.(s);
  const root = $('[data-view="dynamic-persona"]');
  const drafts = new Map();
  let scope = '';
  let profilePage = 0;
  let startDirty = false;
  let promptDirty = false;
  let manualDirty = false;
  let manualPage = 0;
  let manualStamp = '';
  let auditStamp = '';
  let charPickerStamp = '';
  let profilesRef = null;
  let renderedPage = -1;
  const view = () => readViewState(app);

  if (!root) return { paint() {}, focus() {}, select() {}, tab() {}, dispose() {} };

  $('[data-persona-source-audit]')?.addEventListener('toggle', () => { auditStamp = ''; paint(view()); });
  const bind = (s, fn) => $(s)?.addEventListener('click', e => run(fn, { name: 'dynamic-persona', button: e.currentTarget }));

  $('[data-persona-start]')?.addEventListener('input', () => { startDirty = true; });
  $('[data-persona-prompt]')?.addEventListener('input', () => { promptDirty = true; });

  const save = async () => {
    const patch = {
      dynamicPersonaEvery: Number($('[data-setting="dynamicPersonaEvery"]')?.value),
      dynamicPersonaKeepRecent: Number($('[data-setting="dynamicPersonaKeepRecent"]')?.value),
      dynamicPersonaShieldStatic: Boolean($('[data-setting="dynamicPersonaShieldStatic"]')?.checked),
    };
    await app.saveSettings(patch);
    await app.setDynamicPersonaStart(Number($('[data-persona-start]').value));
    startDirty = false;
  };
  bind('[data-persona-save]', save);
  bind('[data-persona-default]', () => {
    $('[data-persona-prompt]').value = DYNAMIC_PERSONA_PROMPT;
    promptDirty = true;
  });
  bind('[data-persona-budget-save]', async () => {
    await app.saveSettings({ dynamicPersonaPrompt: $('[data-persona-prompt]').value });
    promptDirty = false;
  });

  const selectedManualChars = () =>
    [...(panel.querySelectorAll?.('[data-persona-manual-char]:checked') ?? [])]
      .map(el => el.value)
      .filter(Boolean);

  const manualOptions = () => {
    const rawSize = Number($('[data-persona-manual-size]')?.value);
    return {
      startIndex: Number($('[data-persona-manual-start]').value),
      endIndex: Number($('[data-persona-manual-end]').value),
      ...(Number.isFinite(rawSize) && rawSize >= 1 ? { batchSize: Math.min(200, Math.floor(rawSize)) } : {}),
      characters: selectedManualChars(),
      handoff: $('[data-persona-manual-handoff]').checked,
    };
  };

  for (const sel of ['start', 'end', 'size', 'handoff']) {
    $('[data-persona-manual-' + sel + ']')?.addEventListener('input', () => { manualDirty = true; });
  }

  for (const tab of root.querySelectorAll('[data-persona-tab]')) {
    tab.addEventListener('click', () => {
      const manual = tab.dataset.personaTab === 'manual';
      $('[data-persona-auto]').hidden = manual;
      $('[data-persona-manual]').hidden = !manual;
      for (const button of root.querySelectorAll('[data-persona-tab]')) {
        button.setAttribute('aria-pressed', String(button === tab));
      }
      if (manual) run(() => app.inspectDynamicPersona(), { name: 'dynamic-persona' });
    });
  }

  bind('[data-persona-manual-start-run]', async () => {
    if (['start', 'end'].some(k => $('[data-persona-manual-' + k + ']').value === '')) {
      throw Error('请填写起止楼层');
    }
    return app.startDynamicPersonaManual(manualOptions());
  });
  bind('[data-persona-manual-pause]', () => app.pauseDynamicPersonaManual());
  bind('[data-persona-manual-continue]', () => app.continueDynamicPersonaManual());
  bind('[data-persona-manual-discard]', async () => {
    if (await host.confirm?.('清空待执行的人设更新队列？已完成的角色 YAML 档案保留。')) {
      await app.discardDynamicPersonaManual();
    }
  });
  bind('[data-persona-manual-prev]', () => { manualPage = Math.max(0, manualPage - 1); manualStamp = ''; paint(view()); });
  bind('[data-persona-manual-next]', () => { manualPage++; manualStamp = ''; paint(view()); });
  bind('[data-persona-worldbook-adopt]', async () => { const r = await app.adoptCanonWorldbook(); auditStamp = ''; return { message: r?.adoptedCount || r?.waitingCount ? `已接入 ${r.adoptedCount ?? 0} 份；${r.waitingCount ?? 0} 位尚未出场的角色沿用原条目，出场后自动接入` : '已完成原书安全扫描，无新增可接入角色', level: 'success' }; });
  bind('[data-persona-worldbook-sync]', () => app.syncDynamicPersonaWorldbook());
  bind('[data-persona-profile-prev]', () => { profilePage = Math.max(0, profilePage - 1); paint(view()); });
  bind('[data-persona-profile-next]', () => { profilePage++; paint(view()); });

  // Event delegation for per-entry worldbook shield checkboxes
  $('[data-persona-source-audit-list]')?.addEventListener('change', event => {
    const input = event.target?.closest?.('[data-persona-shield-addr]');
    if (!input) return;
    const addr = input.dataset.personaShieldAddr;
    const shielded = Boolean(input.checked);
    run(() => app.setDynamicPersonaEntryShield(addr, shielded), { name: 'dynamic-persona', button: input });
  });

  function candidateRolesList(d) {
    const map = new Map();
    for (const [k, info] of Object.entries(d.autoCastings ?? {})) {
      if (info?.name && (info.weight ?? 0) >= 3) {
        map.set(k, { name: info.name, weight: info.weight, playerControlled: Boolean(info.playerControlled) });
      }
    }
    for (const [k, ov] of Object.entries(d.castingOverrides ?? {})) {
      if (ov?.name && ['lead', 'core', 'support'].includes(ov.role)) {
        const w = ov.role === 'lead' ? 5 : ov.role === 'core' ? 4 : 3;
        map.set(k, { name: ov.name, weight: w, playerControlled: Boolean(ov.playerControlled) });
      }
    }
    for (const p of currentPersonaProfiles(d.profiles ?? [])) {
      // Untouched canon adoptions are the whole card cast; only list characters this chat has shaped.
      if (isPristineCanonProfile(p)) continue;
      const k = p.name.toLocaleLowerCase();
      if (!map.has(k)) {
        map.set(k, {
          name: p.name,
          weight: p.tier === 'T1' ? 5 : p.tier === 'T2' ? 4 : 3,
          playerControlled: Boolean(p.casting?.playerControlled),
        });
      }
    }
    return [...map.values()].sort((a, b) => Number(a.playerControlled) - Number(b.playerControlled) || b.weight - a.weight || a.name.localeCompare(b.name, 'zh-CN')).slice(0, 16);
  }

  function paint(s) {
    const d = s.dynamicPersona ?? { profiles: [], batches: [] };
    const nextScope = JSON.stringify(s.core?.scope);
    if (scope !== nextScope) {
      scope = nextScope;
      manualStamp = auditStamp = charPickerStamp = '';
      profilesRef = null;
      startDirty = promptDirty = manualDirty = false;
      profilePage = manualPage = 0;
      drafts.clear();
      $('[data-persona-profiles]')?.replaceChildren();
      if ($('[data-persona-manual-start]')) $('[data-persona-manual-start]').value = 1;
      if ($('[data-persona-manual-end]')) $('[data-persona-manual-end]').value = '';
      if ($('[data-persona-manual-size]')) $('[data-persona-manual-size]').value = s.settings?.dynamicPersonaEvery ?? 40;
      if ($('[data-persona-manual-handoff]')) $('[data-persona-manual-handoff]').checked = true;
    }

    $('[data-persona-status]').textContent = `${s.settings.dynamicPersonaEnabled ? '已启用' : '未启用'} · ${d.message ?? '打开聊天后读取动态人设档案'}`;
    $('[data-persona-failure]').hidden = !d.failureDetails;
    if (d.failureDetails) $('[data-persona-failure-text]').textContent = dynamicPersonaFailureText(d);
    if (!startDirty && $('[data-persona-start]')) $('[data-persona-start]').value = d.startFloor ?? 1;
    if (!promptDirty && $('[data-persona-prompt]')) $('[data-persona-prompt]').value = s.settings.dynamicPersonaPrompt || DYNAMIC_PERSONA_PROMPT;
    if (!manualDirty) {
      $('[data-persona-manual-start]').value = d.startFloor ?? 1;
      $('[data-persona-manual-end]').value = s.autoLastIndex ?? d.lastIndex ?? '';
    }
    if (!manualDirty && $('[data-persona-manual-size]')) {
      $('[data-persona-manual-size]').value = s.settings?.dynamicPersonaEvery ?? 40;
    }
    // The shield checkbox is a normal [data-setting] field: product-view fill() owns it with dirty tracking.

    // Render 1-on-1 character checkboxes
    const picker = $('[data-persona-manual-chars]');
    if (picker) {
      const candidates = candidateRolesList(d);
      const nextPickerStamp = JSON.stringify(candidates);
      if (charPickerStamp !== nextPickerStamp) {
        charPickerStamp = nextPickerStamp;
        picker.innerHTML = candidates.length
          ? `<span class="memo-help">指定要更新的角色（不勾选则每批自动处理本批出场的常驻非玩家角色）：</span><div class="memo-p2-badges">${candidates.map(c => `<label class="memo-p2-char-chip"><input type="checkbox" data-persona-manual-char value="${esc(c.name)}"><span>${esc(c.name)}${c.playerControlled ? '（玩家·默认跳过）' : ''}</span></label>`).join('')}</div>`
          : '<p class="memo-help">暂无常驻主配角名单，留空即可按楼层自动扫描，或先完成一批记忆总结 / 直采原书 YAML。</p>';
      }
    }

    const manual = d.manualPlan;
    const items = manual?.items ?? [];
    const unfinished = ['paused', 'running', 'failed'].includes(manual?.status);
    const isFloorPlan = manual?.kind === 'floor_batches' || items.every(b => b.kind === 'floor_batch' || !b.name);
    const statusMap = { paused: '已暂停', running: '正在按批顺序深雕', failed: '当前批次未完成，可继续', completed: '队列已完成', discarded: '已清空' };
    const handled = items.filter(b => ['saved', 'skipped'].includes(b.status)).length;
    $('[data-persona-manual-status]').textContent = manual
      ? `${manual.startIndex}–${manual.endIndex} 楼${manual.batchSize ? `（每批 ${manual.batchSize} 楼）` : ''} · ${statusMap[manual.status] ?? manual.status} · ${handled}/${items.length} ${isFloorPlan ? '批' : '项'}。${manual.message ?? ''}`
      : '还没有手动更新批次队列。';
    $('[data-persona-manual-continue]').disabled = !unfinished || Boolean(d.busy) || (manual?.status === 'running' && !items.some(b => b.status === 'failed'));
    $('[data-persona-manual-continue]').hidden = !unfinished;
    $('[data-persona-manual-pause]').disabled = manual?.status !== 'running';
    $('[data-persona-manual-pause]').hidden = manual?.status !== 'running';
    $('[data-persona-manual-discard]').disabled = !unfinished || Boolean(d.busy);
    $('[data-persona-manual-discard]').hidden = !unfinished;
    $('[data-persona-manual-start-run]').disabled=Boolean(d.busy||unfinished);
    const manualPages = Math.max(1, Math.ceil(items.length / 10));
    manualPage = Math.min(manualPage, manualPages - 1);
    $('[data-persona-manual-page]').textContent = items.length ? `${manualPage + 1}/${manualPages} 页` : '';
    $('[data-persona-manual-prev]').disabled = manualPage === 0;
    $('[data-persona-manual-next]').disabled = manualPage >= manualPages - 1;

    const nextManualStamp = JSON.stringify([manual?.id, manual?.status, items.slice(manualPage * 10, manualPage * 10 + 10), manualPage]);
    if (manualStamp !== nextManualStamp) {
      manualStamp = nextManualStamp;
      $('[data-persona-manual-items]').innerHTML = items.slice(manualPage * 10, manualPage * 10 + 10)
        .map(b => {
          if (b.kind === 'floor_batch' || !b.name) {
            const doneChars = (b.characterResults ?? []).filter(r => r.status === 'saved').length;
            const totalChars = b.characters?.length ?? b.characterResults?.length ?? 0;
            const state = b.status === 'saved'
              ? (totalChars ? `已完成（更新 ${doneChars}/${totalChars} 人）` : '已完成（本批无新增出场，0 API）')
              : b.status === 'failed'
                ? '未完成：' + esc(b.error ?? '可重试')
                : b.status === 'running'
                  ? '正在处理'
                  : '等待按序处理';
            return `<p>${b.startIndex}–${b.endIndex} 楼 · ${state}</p>`;
          }
          return `<p>${esc(b.name ?? '角色')}（${b.startIndex}–${b.endIndex} 楼）· ${b.status === 'saved' ? (b.unchanged ? '无实质变化' : '已更新 YAML') : b.status === 'skipped' ? '无新增出场，已跳过（未调用模型）' : b.status === 'failed' ? '未完成：' + esc(b.error ?? '可继续重试') : '等待深雕'}</p>`;
        })
        .join('');
    }

    const wb = d.worldbook;
    $('[data-persona-worldbook-read]').textContent = wb
      ? wb.status === 'unavailable'
        ? '当前宿主未提供世界书读取接口；动态人设将以独立在场演绎块注入。'
        : `已扫描 ${wb.books?.length ?? 0} 本世界书、${wb.entries ?? 0} 个条目：纯静态可接管人物条目 ${wb.pureStaticCount ?? 0} 条（含标准 YAML ${wb.standardYamlCount ?? 0} 条），EJS/阶段脚本保护放行 ${wb.ejsProtectedCount ?? 0} 条。`
      : '点击「扫描并直采原书 YAML」以 0 API 消耗吸收原卡已有的标准角色 YAML 并完成 EJS 安全审计。';

    const unshielded = new Set(d.unshieldedAddrs ?? []);
    const nextAudit = `${(d.unshieldedAddrs ?? []).join('|')}#${wb?.entries ?? 0}#${wb?.pureStaticCount ?? 0}`;
    if ($('[data-persona-source-audit]')?.open && nextAudit !== auditStamp) {
      auditStamp = nextAudit;
      const rows = wb?.audit ?? [];
      const renderRow = e => {
        const label = PERSONA_SOURCE_LABELS[e.status] ?? '未确认';
        const toggle = e.shieldEligible
          ? `<label class="memo-p2-audit-toggle"><input type="checkbox" data-persona-shield-addr="${esc(e.addr)}" ${!unshielded.has(e.addr) ? 'checked' : ''}><span>屏蔽原条目</span></label>`
          : '';
        return `<div class="memo-p2-audit-row"><span><strong>${esc(e.title)}</strong> <small>${esc(e.book)}${e.owner ? ' · ' + esc(e.owner) : ''} · ${esc(label)}${e.standardYaml ? ' · 标准 YAML' : ''}</small></span>${toggle}</div>`;
      };
      const pureStaticRows = rows.filter(e => e.status === 'pure_static_character');
      const ejsRows = rows.filter(e => e.status === 'ejs_or_stage');
      const otherRows = rows.filter(e => e.status !== 'pure_static_character' && e.status !== 'ejs_or_stage');
      const sections = [];
      if (pureStaticRows.length) {
        sections.push(`<details open><summary>可安全接管纯静态人物条目（${pureStaticRows.length} 条）</summary>${pureStaticRows.map(renderRow).join('')}</details>`);
      }
      if (ejsRows.length) {
        sections.push(`<details><summary>已自动保护放行的 EJS / 阶段 / 系统条目（${ejsRows.length} 条）</summary>${ejsRows.map(renderRow).join('')}</details>`);
      }
      if (otherRows.length) {
        sections.push(`<details><summary>其余停用 / 公共设定条目（${otherRows.length} 条）</summary>${otherRows.map(renderRow).join('')}</details>`);
      }
      $('[data-persona-source-audit-list]').innerHTML = sections.join('') || '<p>请点击「扫描并直采原书 YAML（0 API）」。</p>';
    }

    $('[data-persona-worldbook]').textContent = d.mirror?.status === 'saved'
      ? `世界书只读镜像：${d.mirror.name}（默认停用，仅供在世界书编辑器内翻阅，不参与重复注入）。`
      : d.mirror?.status === 'failed'
        ? '档案已保存，世界书镜像未同步；可单独重试导出。'
        : '可选功能：可将角色 YAML 导出为停用状态的镜像世界书便于浏览。';

    $('[data-persona-injected-info]').textContent = d.lastInjection
      ? `原书位就地替换 ${d.lastInjection.replaced ?? 0} 份（不打断前缀缓存）、原样保留 ${d.lastInjection.canonKept ?? 0} 份、补充注入 ${d.lastInjection.supplemental ?? 0} 份、在场对象态度切片 ${d.lastInjection.targetSlices ?? 0} 条。`
      : '还没有本轮动态人设注入记录。';
    $('[data-persona-injected-text]').textContent = d.lastInjection?.text ?? '';

    const visible = currentPersonaProfiles((d.profiles ?? []).filter(p => !p.deleted));
    const pages = Math.max(1, Math.ceil(visible.length / 6));
    profilePage = Math.min(profilePage, pages - 1);
    $('[data-persona-profile-page]').textContent = `${profilePage + 1}/${pages} · ${visible.length} 份 YAML 档案`;

    // Reference check: profiles are re-published only when they really change
    // (set profilesRef = null to force a redraw after a local action).
    if (profilesRef === d.profiles && renderedPage === profilePage) return;
    profilesRef = d.profiles;
    renderedPage = profilePage;

    const list = $('[data-persona-profiles]');
    for (const e of list.querySelectorAll('[data-persona-id]')) {
      if (e.querySelector('[data-persona-editor][open]')) drafts.set(e.dataset.personaId, e);
      else drafts.delete(e.dataset.personaId);
    }
    for (const id of drafts.keys()) {
      if (!visible.some(p => p.id === id)) drafts.delete(id);
    }

    const cards = [];
    for (const p of visible.slice(profilePage * 6, profilePage * 6 + 6)) {
      if (p.deleted) continue;
      if (drafts.has(p.id)) {
        cards.push(drafts.get(p.id));
        continue;
      }
      const card = panel.ownerDocument.createElement('article');
      card.className = 'memo-card';
      card.dataset.personaId = p.id;
      const targets = visible
        .filter(other => other.id !== p.id)
        .sort((a, b) => b.name.length - a.name.length || a.name.localeCompare(b.name, 'zh-CN'));
      const suggested = targets[0]?.id ?? '';
      const mergeEditor = targets.length
        ? `<details data-persona-merge><summary>合并到其他人物档案</summary><p class="memo-help">适合同人异名或简称重复档案。合并会保留可恢复快照，不调用模型。</p><select data-persona-merge-target aria-label="合并目标">${targets.map(other => `<option value="${esc(other.id)}" ${other.id === suggested ? 'selected' : ''}>保留“${esc(other.name)}”${other.bindings?.length ? ' · 已关联原书' : ''}</option>`).join('')}</select><button type="button" data-persona-merge-commit>确认合并</button></details>`
        : '';

      const targetCount = p.yaml?.target_attitudes?.length ?? 0;
      const archetype = p.yaml?.character_profile?.acting_archetype;
      const archetypeTags = Array.isArray(archetype?.tags) ? archetype.tags.filter(Boolean) : [];
      const archetypeHTML = archetypeTags.length
        ? `<div class="memo-p2-archetype-bar"><span class="memo-help">演绎参考气韵（仅作戏路参考，避免脸谱化）：</span><div class="memo-p2-badges">${archetypeTags.map(t => `<span class="memo-p2-archetype-chip">${esc(t)}</span>`).join('')}</div>${archetype?.flavor ? `<small class="memo-p2-archetype-flavor">${esc(archetype.flavor)}</small>` : ''}</div>`
        : '';
      const pristine = isPristineCanonProfile(p);
      const badges = [
        `<span class="memo-p2-badge">${esc(p.tier ?? 'T2')}</span>`,
        `<span class="memo-p2-badge">${pristine ? '原书原样' : p.adoptedFromCanon ? '原书·已演进' : p.manual ? '手工编辑' : '剧情演进'}</span>`,
        targetCount ? `<span class="memo-p2-badge">对象态度 ×${targetCount}</span>` : '',
        p.lockGlobal ? '<span class="memo-p2-badge is-locked">底色已锁</span>' : '',
        p.locked ? '<span class="memo-p2-badge is-locked">全档已锁</span>' : '',
      ].filter(Boolean).join('');

      card.innerHTML = `<div class="memo-top"><h4>${esc(p.name)}</h4><div class="memo-p2-badges">${badges}</div></div>${archetypeHTML}<p class="memo-help">依据至 #${p.through ?? 0} 楼 · ${p.bindings?.length ? `已绑定 ${p.bindings.length} 条原书纯静态条目` : '独立档案'}</p>${personaCardSections(p)}<details data-persona-editor><summary>高级编辑 · YAML 源文与锁定选项</summary><textarea rows="12" data-persona-edit>${esc(p.text ?? '')}</textarea><label>别称与简称（逗号分隔）<input data-persona-aliases value="${esc((p.aliases ?? []).join('，'))}"></label><label><input type="checkbox" data-persona-lock-global-input ${p.lockGlobal ? 'checked' : ''}> 锁定全局底色（仅允许更新对特定对象态度）</label><label><input type="checkbox" data-persona-lock ${p.locked ? 'checked' : ''}> 锁定整份档案（不让 AI 自动更新）</label><button type="button" data-persona-commit>保存 YAML</button></details>${mergeEditor}${personaSourceDetails(p, d.worldbook?.guide, p.bindings ?? [])}<div class="memo-actions"><button type="button" class="memo-primary" data-persona-sculpt-now>单独更新</button><button type="button" data-persona-toggle-global-lock>${p.lockGlobal ? '解锁全局底色' : '锁定全局底色'}</button><button type="button" data-persona-undo>恢复上一版</button><button type="button" data-persona-delete>删除档案</button></div>`;

      const action = (sel, fn) => card.querySelector(sel)?.addEventListener('click', e => run(fn, { name: 'dynamic-persona', button: e.currentTarget }));
      action('[data-persona-commit]', async () => {
        await app.editDynamicPersona(p.id, {
          text: card.querySelector('[data-persona-edit]').value,
          aliases: card.querySelector('[data-persona-aliases]').value,
          lockGlobal: card.querySelector('[data-persona-lock-global-input]').checked,
          locked: card.querySelector('[data-persona-lock]').checked,
        });
        card.querySelector('[data-persona-editor]').open = false;
        profilesRef = null;
        paint(view());
      });
      action('[data-persona-sculpt-now]', () => app.sculptDynamicPersona(p.name, { force: true }));
      action('[data-persona-toggle-global-lock]', () => app.toggleDynamicPersonaGlobalLock(p.id, !p.lockGlobal));
      action('[data-persona-delete]', () => app.editDynamicPersona(p.id, { deleted: true, locked: true }));
      action('[data-persona-undo]', () => app.undoDynamicPersona(p.id));
      if (targets.length) {
        action('[data-persona-merge-commit]', async () => {
          const targetId = card.querySelector('[data-persona-merge-target]').value;
          const target = targets.find(row => row.id === targetId);
          if (!target) throw new Error('请选择合并目标');
          if (await host.confirm?.(`将“${p.name}”并入“${target.name}”？原档案会保留在可恢复快照中。`) !== true) return;
          await app.mergeDynamicPersona(p.id, targetId);
          profilesRef = null;
          paint(view());
        });
      }
      cards.push(card);
    }
    list.replaceChildren(...cards);
  }

  return {
    paint,
    focus(idOrName) {
      const s = view();
      const visible = currentPersonaProfiles((s.dynamicPersona?.profiles ?? []).filter(p => !p.deleted));
      const index = visible.findIndex(p => p.id === idOrName || p.name === idOrName);
      if (index < 0) return;
      profilePage = Math.floor(index / 6);
      profilesRef = null;
      paint(s);
      const card = [...panel.querySelectorAll('[data-persona-id]')].find(e => e.dataset.personaId === visible[index].id);
      card?.scrollIntoView?.({ block: 'start' });
    },
  };
}
