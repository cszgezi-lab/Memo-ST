/**
 * Memo Persona 2.0 — Lifecycle, Concurrency Lock, Manual Queue Planner & On-Stage Injection Controller.
 *
 * Sub-modules:
 * - `./persona2-worldbook-sync.js`: Stateless helpers & zero-API worldbook canon adoption / mirror sync
 * - `./persona2-sculptor.js`: 1-on-1 Sub-Agent deep sculpting & multi-character floor-batch pack runner
 * - `./persona2-profile-ops.js`: Batch management, casting/directives persistence, and profile CRUD/undo
 */

import { clone, sha256, makeId } from './utils.js';
import { failureText } from './product-feedback.js';
import { errorDiagnostics } from './diagnostics.js';
import { personaIdentity, foldName } from './persona-identity.js';
import { applyPersonaCasting } from './persona-casting.js';
import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';
import { bufferMemo2Response } from './summary-armor.js';
import { planSummaryRanges, retrySequentialRequest } from './product-batches.js';
import { DYNAMIC_PERSONA_PROMPT } from './persona2-prompts.js';
import { buildPersonaInjection } from './persona2-recall.js';
import { nearEndInsertIndex } from './product-recall-packing.js';
import { isPristineCanonProfile, textProbes, probesPresent } from './persona2-worldbook.js';
import {
  personaInput,
  initial,
  canceled,
  currentPersonaProfiles,
  personaBatchKey,
  restorePersonaState,
  createPersonaWorldbookSync,
} from './persona2-worldbook-sync.js';
import { createPersonaSculptor } from './persona2-sculptor.js';
import { createPersonaProfileOps } from './persona2-profile-ops.js';

export { DYNAMIC_PERSONA_PROMPT, currentPersonaProfiles, personaBatchKey };

export function createDynamicPersona({
  settings,
  getWorkspace,
  readRange,
  historyTail,
  historyState,
  worldbook,
  client,
  dictionary = () => ({ entries: [] }),
  cards = () => [],
  starredFloors = () => [],
  playerName = () => '',
  notify = () => {},
  log = async (_fn, fn) => fn(),
  diagnostic = () => {},
  canRun = () => true,
  now = Date.now,
}) {
  let data = initial();
  let currentWorkspace = null;
  let job = null;
  let timer = null;
  let disposed = false;
  let paused = false;
  let ready = false;
  let serial = Promise.resolve();
  let generation = 0;
  let manualOwner = null;
  function checkGeneration(token) {
    if (token !== generation) throw canceled();
  }
  let lastIndex = null;
  let view = { status: 'unbound', message: '动态人设尚未启用', worldbook: null, lastInjection: null };
  // Hot-path caches (all keyed by object identity, so any save invalidates them)
  let publishCache = null;
  let identityCache = null;
  let lastScanEnd = -1;
  let followTimer = null;

  const check = (bound = currentWorkspace) => {
    if (disposed || bound !== currentWorkspace || !bound?.isCurrent()) throw canceled();
  };

  function transact(fn) {
    const token = generation;
    const work = serial.catch(() => {}).then(() => {
      checkGeneration(token);
      return fn();
    });
    serial = work;
    return work;
  }

  const withDirectives = p =>
    Object.hasOwn(data.directiveOverrides ?? {}, foldName(p.name))
      ? { ...p, userDirectives: data.directiveOverrides[foldName(p.name)] }
      : p;

  function roleMapNow() {
    return analyzeCharacterAutoRoles(cards(), {
      dictionary: dictionary(),
      castingOverrides: data.castingOverrides,
      playerName: playerName(),
    });
  }

  function planSummary() {
    const keepRecent = Math.max(0, Number(settings().dynamicPersonaKeepRecent ?? 2) || 0);
    const every = Math.max(1, Math.min(200, Number(settings().dynamicPersonaEvery ?? 40) || 40));
    const eligibleEnd = Number.isInteger(lastIndex) ? Math.max(-1, lastIndex - keepRecent) : -1;
    const startFloor = Number.isSafeInteger(data.startFloor) ? data.startFloor : 1;
    let coveredThrough = startFloor - 1;
    const complete = data.batches.filter(b => b?.kind === 'floor_batch' && b.status === 'saved' && !b.explicitCharacters)
      .sort((a, b) => a.startIndex - b.startIndex);
    for (const b of complete) {
      if (b.startIndex > coveredThrough + 1) break;
      if (Number.isSafeInteger(b.endIndex)) coveredThrough = Math.max(coveredThrough, b.endIndex);
    }
    const nextStart = coveredThrough + 1;
    const nextEnd = nextStart + every - 1;
    const readyToScan = eligibleEnd >= nextStart && (eligibleEnd - nextStart + 1) >= every;
    return {
      startFloor,
      keepRecent,
      every,
      lastIndex,
      eligibleEnd,
      coveredThrough,
      nextStart,
      nextEnd: Math.min(nextEnd, Math.max(nextStart, eligibleEnd)),
      ready: readyToScan,
      pendingBatches: eligibleEnd >= nextStart ? Math.ceil((eligibleEnd - nextStart + 1) / every) : 0,
    };
  }

  const publicData = () => ({
    ...data,
    profiles: data.profiles.map(p => applyPersonaCasting(withDirectives(p), data.castingOverrides)),
  });

  // Profiles are by far the largest part of the published state. Clone them only
  // when they (or casting/directives) actually changed, not on every turn.
  function publishedProfiles() {
    const key = [data.profiles, data.castingOverrides, data.directiveOverrides];
    if (publishCache && key.every((v, i) => v === publishCache.key[i])) return publishCache.value;
    const value = clone(data.profiles.map(p => applyPersonaCasting(withDirectives(p), data.castingOverrides)));
    publishCache = { key, value };
    return value;
  }

  function publishedState() {
    const { profiles: _profiles, ...rest } = data;
    return {
      ...clone(rest),
      profiles: publishedProfiles(),
      ...view,
      busy: Boolean(job || manualOwner),
      lastIndex,
      plan: planSummary(),
    };
  }

  const emit = () => notify(publishedState());

  function personaRequest(api, payload, controller, guard) {
    return retrySequentialRequest(async () => {
      const response = await api.chatCompletions(payload, { signal: controller.signal, allowUnmarkedJson: true });
      guard();
      return bufferMemo2Response(response);
    }, {
      signal: controller.signal, check: guard, retryTruncated: false,
      onRetry: details => diagnostic({ task: 'persona', phase: 'retry_wait', level: 'warning', details }),
    });
  }

  function recallIdentity(activeProfiles, dict, aliases) {
    if (identityCache && identityCache.profiles === data.profiles && identityCache.dict === dict && identityCache.aliases === aliases) {
      return identityCache.value;
    }
    const value = personaIdentity({ previous: activeProfiles, dictionary: dict, aliases });
    identityCache = { profiles: data.profiles, dict, aliases, value };
    return value;
  }

  // Snapshots hold only the profiles a change touched; the superseded snapshot
  // is removed so storage stays bounded no matter how many evolutions happen.
  async function dropSnapshot(bound, versionId) {
    if (!versionId || typeof bound?.remove !== 'function') return;
    if (data.profiles.some(p => p.versionId === versionId)) return;
    if ((data.batches ?? []).some(b => b.versionId === versionId || b.batchSnapshotId === versionId)) return;
    if ((data.manualPlan?.items ?? []).some(it => it.batchSnapshotId === versionId)) return;
    try { await bound.remove(versionId); } catch { /* best effort cleanup */ }
  }

  async function save(next, bound = currentWorkspace) {
    check(bound);
    const token = generation;
    await bound.write('dynamic-persona', next, { check: () => checkGeneration(token) });
    checkGeneration(token);
    check(bound);
    data = next;
    emit();
  }

  function planComplete(plan) {
    return plan?.items?.length > 0 && plan.items.every(it => ['saved','skipped'].includes(it.status));
  }

  function finishManualState(next) {
    const plan = next.manualPlan;
    if (!planComplete(plan)) return next;
    const advance = plan.handoff && Number.isInteger(plan.endIndex);
    return { ...next, manualPlan: null,
      ...(advance ? { startFloor: Math.max(next.startFloor, plan.endIndex + 1), startFloorInitialized: true } : {}) };
  }

  function interruptedPlan(plan) {
    return { ...plan, status: 'paused', selectedIds: null,
      items: plan.items.map(it => {
        if (it.status !== 'running') return it;
        const saved = it.id && it.batchSnapshotId && data.batches.find(row =>
          row.id === it.id && row.batchSnapshotId === it.batchSnapshotId && row.status === 'saved' &&
          row.startIndex === it.startIndex && row.endIndex === it.endIndex);
        return saved ? { ...it, ...saved, error: null } : { ...it, status: 'interrupted' };
      }) };
  }

  function stop({ preserveManual = false } = {}) {
    paused = true;
    clearTimeout(timer);
    timer = null;
    clearTimeout(followTimer);
    followTimer = null;
    generation++;
    serial = Promise.resolve();
    manualOwner = null;
    job?.abort();
    job = null;
    if (!preserveManual && data.manualPlan?.status === 'running') {
      data = { ...data, manualPlan: interruptedPlan(data.manualPlan) };
    }
    view = { ...view, status: 'paused', message: '动态人设任务已暂停，主总结不受影响' };
    emit();
  }

  function clear() {
    stop({ preserveManual: true });
    ready = false;
    currentWorkspace = null;
    data = initial();
    lastIndex = null;
    worldbook?.resetTurnState?.();
    view = { status: 'unbound', message: '打开聊天后读取动态人设', worldbook: null, lastInjection: null };
    emit();
  }


  const state = {
    get data() { return data; },
    set data(v) { data = v; },
    get currentWorkspace() { return currentWorkspace; },
    get job() { return job; },
    set job(v) { job = v; },
    get disposed() { return disposed; },
    get paused() { return paused; },
    get ready() { return ready; },
    get manualOwner() { return manualOwner; },
    get lastIndex() { return lastIndex; },
    set lastIndex(v) { lastIndex = v; },
    get view() { return view; },
    set view(v) { view = v; },
  };

  const {
    buildWorldbookViewMeta,
    buildCanonProfile,
    adoptCanonFromWorld,
    inspectWorldbook,
    syncMirror,
  } = createPersonaWorldbookSync({
    state,
    settings,
    worldbook,
    dictionary,
    now,
    check,
    transact,
    save,
    emit,
    roleMapNow,
  });

  async function load({ savedOnly = false, force = false } = {}) {
    const bound = getWorkspace();
    if (!bound) return clear();
    if (bound === currentWorkspace && ready && !force) return;
    stop({ preserveManual: true });
    ready = false;
    if (bound !== currentWorkspace) {
      // New chat: never reuse the previous card's safe-entry map or caches.
      worldbook?.reset?.();
      publishCache = null;
      identityCache = null;
      lastScanEnd = -1;
    }
    currentWorkspace = bound;
    const token = generation;
    const saved = await bound.read('dynamic-persona', null);
    checkGeneration(token);
    check(bound);
    if (saved && saved.version !== 1) throw new Error('人物档案版本无法读取，未覆盖');
    data = restorePersonaState(saved);
    if (data.manualPlan?.status === 'running') data.manualPlan = interruptedPlan(data.manualPlan);
    data = finishManualState(data);
    paused = Boolean(data.paused);
    ready = true;

    if (!settings().dynamicPersonaEnabled) {
      view = { ...view, status: 'ready', message: '动态人设尚未启用（角色定位与强调照常可用）' };
      emit();
      return;
    }

    if (savedOnly) {
      view = { ...view, status: paused ? 'paused' : 'ready', message: '已加载本地动态人设 YAML 档案' };
      emit();
      return;
    }

    try {
      const tail = await historyTail();
      checkGeneration(token);
      check(bound);
      lastIndex = tail;
      // PLAN B3: Smart auto startFloor on already-progressed long chats so enabling never triggers 100+ historical API calls
      if (!data.startFloorInitialized && Number.isInteger(lastIndex) && lastIndex > 60) {
        const smartStart = Math.max(1, lastIndex - 40);
        await transact(() => save({ ...data, startFloor: smartStart, startFloorInitialized: true }, bound));
      }
      await inspectWorldbook({ silent: true }).catch(() => {});
      checkGeneration(token);
      view = {
        ...view,
        status: paused ? 'paused' : 'ready',
        message: paused ? '动态人设自动更新已暂停；已保存 YAML 档案照常生效' : `动态人设已就绪（${data.profiles.filter(p => !p.deleted).length} 份 YAML 档案）`,
      };
      emit();
      wake();
    } catch (error) {
      checkGeneration(token);
      check(bound);
      view = { ...view, failureDetails: errorDiagnostics(error) };
      emit();
      throw error;
    }
  }

  async function ensureSources() {
    if (!ready && getWorkspace()?.isCurrent()) {
      await load({ savedOnly: true });
    }
    if (ready && settings().dynamicPersonaEnabled && !worldbook.getClassification?.()) {
      await inspectWorldbook({ silent: true }).catch(() => {});
    }
  }

  async function reconcileSaved() {
    const bound = currentWorkspace;
    check(bound);
    return transact(async () => {
      check(bound);
      const saved = await bound.read('dynamic-persona', null);
      check(bound);
      data = restorePersonaState(saved);
      paused = Boolean(data.paused);
      ready = true;
      view = { ...view, status: paused ? 'paused' : 'ready', message: '已重新读取动态人设档案' };
      emit();
    });
  }

  const {
    sculptCharacter,
    runFloorBatch,
  } = createPersonaSculptor({
    state,
    settings,
    getWorkspace,
    readRange,
    historyTail,
    worldbook,
    client,
    dictionary,
    cards,
    starredFloors,
    playerName,
    log,
    diagnostic,
    now,
    load: opts => load(opts),
    check,
    transact,
    save,
    dropSnapshot,
    emit,
    roleMapNow,
    finishManualState,
    personaRequest,
    buildWorldbookViewMeta,
    buildCanonProfile,
  });

  /**
   * Automatic & sync floor-batch runner:
   * Advances ONE floor batch (`dynamicPersonaEvery` floors) at a time, chaining anterior profiles forward.
   */
  async function process({ force = false, manual = false } = {}) {
    await ensureSources();
    if (job || manualOwner) return { message: '动态人设任务正在运行', level: 'info' };
    const gated = !force && !manual;
    if (gated && (data.manualPlan || paused || !settings().dynamicPersonaEnabled || !canRun())) return;
    check();
    const bound = currentWorkspace;
    lastIndex = await historyTail();
    check(bound);

    const plan = planSummary();
    if (gated && !plan.ready) {
      view = { ...view, status: 'waiting', message: `等待累计新剧情（当前至 #${lastIndex} 楼）` };
      emit();
      return { status: 'waiting', message: view.message };
    }
    if (plan.eligibleEnd < plan.nextStart) {
      view = { ...view, status: 'waiting', message: '暂无新增可处理楼层' };
      emit();
      return { status: 'waiting', message: view.message };
    }
    if (gated && lastScanEnd >= 0 && plan.eligibleEnd < lastScanEnd + 4) {
      return { status: 'waiting', message: view.message };
    }
    lastScanEnd = plan.eligibleEnd;

    const batchStart = plan.nextStart;
    const batchEnd = Math.min(plan.eligibleEnd, batchStart + plan.every - 1);
    const failed = data.batches.find(b => b.kind === 'floor_batch' && b.status === 'failed' && !b.explicitCharacters && b.startIndex === batchStart && b.endIndex === batchEnd);
    const savedRow = await runFloorBatch(failed ?? { startIndex: batchStart, endIndex: batchEnd }, { bound });
    if (gated && savedRow?.status === 'saved' && batchEnd < plan.eligibleEnd) {
      lastScanEnd = -1;
      clearTimeout(followTimer);
      followTimer = setTimeout(() => { followTimer = null; wake(); }, 2500);
      followTimer.unref?.();
    }
    return savedRow;
  }

  /** User "sync": advance floor batches sequentially (each batch passes latest YAML to the next). */
  async function drain({ maxBatches = 4 } = {}) {
    let done = 0;
    let last = null;
    for (let i = 0; i < maxBatches; i++) {
      lastScanEnd = -1;
      last = await process({ manual: true });
      if (last?.status !== 'saved') break;
      done++;
    }
    return done
      ? { status: 'saved', count: done, message: `已按顺序完成 ${done} 个楼层人设批次`, level: 'success' }
      : { status: last?.status ?? 'idle', count: 0, message: last?.message ?? '当前暂无可处理的新增楼层', level: 'info' };
  }

  function wake({ resume = false } = {}) {
    if (resume) paused = false;
    if (disposed || !ready || paused || data.manualPlan || !settings().dynamicPersonaEnabled || !currentWorkspace?.isCurrent() || !canRun() || job) return;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void process().catch(() => {});
    }, 350);
    timer.unref?.();
  }

  // Floor-Batch Manual Planner (`startIndex..endIndex` split by `batchSize`, matching Memory batch UX!)
  async function previewManual(options = {}) {
    await ensureSources();
    check();
    lastIndex = await historyTail();
    const startIndex = options.startIndex ?? data.startFloor;
    const endIndex = options.endIndex ?? lastIndex;
    const batchSize = options.batchSize ?? settings().dynamicPersonaEvery ?? 40;
    const explicitChars = Array.isArray(options.characters) && options.characters.length
      ? [...new Set(options.characters.map(s => String(s).trim()).filter(Boolean))]
      : [];
    const items = planSummaryRanges({ startIndex, endIndex, lastIndex, batchSize }).map(range => ({
      id: makeId('p2-plan-item'), kind: 'floor_batch', ...range,
      characters: explicitChars, explicitCharacters: explicitChars.length > 0,
      status: 'queued', characterResults: [],
    }));
    return {
      startIndex,
      endIndex,
      batchSize,
      characters: explicitChars,
      items,
      handoff: options.handoff !== false,
      previewHash: sha256([startIndex, endIndex, batchSize, explicitChars]),
    };
  }

  async function createManual(options = {}) {
    check();
    if (job || manualOwner) throw new Error('请先暂停正在运行的人设任务');
    if (data.manualPlan?.items?.some(it => !['saved','skipped'].includes(it.status))) throw new Error('请先继续或取消当前人物队列');
    const token = generation;
    const preview = await previewManual(options);
    checkGeneration(token);
    if (!preview.items.length) throw new Error('没有可规划的楼层批次');
    const manualPlan = {
      id: makeId('p2-manual'),
      kind: 'floor_batches',
      status: 'paused',
      startIndex: preview.startIndex,
      endIndex: preview.endIndex,
      batchSize: preview.batchSize,
      characters: preview.characters,
      handoff: preview.handoff,
      items: preview.items,
      message: `已按每批 ${preview.batchSize} 楼规划 ${preview.items.length} 个顺序人设批次（前批结果自动传给后批）`,
    };
    await transact(() => save({ ...data, manualPlan }));
    return manualPlan;
  }

  async function resumeManual({ selectedIds = null } = {}) {
    check();
    const bound = currentWorkspace;
    if (!data.manualPlan || !['paused', 'failed', 'running'].includes(data.manualPlan.status)) {
      return drain();
    }
    if (job || manualOwner) throw new Error('人物队列运行中');
    const owner = manualOwner = {};
    const verify = () => {
      if (manualOwner !== owner) throw canceled();
      check(bound);
    };
    const step = async fn => {
      verify();
      await transact(() => { verify(); return fn(); });
      verify();
    };
    try {
      return await runManual(bound, selectedIds, step, verify);
    } finally {
      if (manualOwner === owner) {
        manualOwner = null;
        emit();
      }
    }
  }

  async function runManual(bound, selectedIds, step, verify) {
    const planId = data.manualPlan.id;
    const selection = selectedIds?.length ? new Set(selectedIds) : null;
    const savedPause = data.manualPlan.pausedBefore ?? data.paused;
    paused = Boolean(savedPause);
    await step(() => save({ ...data, paused, manualPlan: { ...data.manualPlan, selectedIds: null, pausedBefore: savedPause, status: 'running' } }, bound));
    let completedCount = 0;

    while (data.manualPlan?.id === planId && data.manualPlan?.status === 'running') {
      // Strictly ascending floor order so Batch k always inherits Batch k-1's evolved YAML!
      const nextItem = [...(data.manualPlan.items ?? [])]
        .sort((a, b) => (a.startIndex ?? 0) - (b.startIndex ?? 0))
        .find(it => (!selection || selection.has(it.id)) && ['queued','pending','failed','running','interrupted'].includes(it.status));
      if (!nextItem) break;
      const matchItem = it => (nextItem.id ? it.id === nextItem.id : (it.name === nextItem.name && it.startIndex === nextItem.startIndex && it.endIndex === nextItem.endIndex));

      await step(() => save({
        ...data, manualPlan: data.manualPlan ? { ...data.manualPlan,
          items: data.manualPlan.items.map(it => matchItem(it) ? { ...it, status: 'running' } : it),
        } : null,
      }, bound));
      if (data.manualPlan?.status !== 'running') break;
      try {
        if (nextItem.kind === 'floor_batch' || !nextItem.name) {
          await runFloorBatch(nextItem, {
            bound,
            skipCompletedInBatch: true,
            onProgress: async patch => {
              await step(() => save({
                ...data,
                manualPlan: data.manualPlan ? {
                  ...data.manualPlan,
                  items: data.manualPlan.items.map(it => (matchItem(it) ? { ...it, ...patch } : it)),
                } : null,
              }, bound));
            },
          });
          verify();
          completedCount++;
        } else {
          // Legacy v2.2.0–2.2.2 single-character item compatibility
          const result = await sculptCharacter(nextItem.name, { startIndex: nextItem.startIndex, endIndex: nextItem.endIndex, force: true });
          const skipped = result?.status === 'skipped';
          completedCount++;
          await step(() => save({
            ...data,
            manualPlan: data.manualPlan ? {
              ...data.manualPlan,
              items: data.manualPlan.items.map(it => (matchItem(it)
                ? { ...it, status: skipped ? 'skipped' : 'saved', unchanged: result?.status === 'unchanged', error: skipped ? (result.message ?? null) : null }
                : it)),
            } : null,
          }, bound));
        }
      } catch (error) {
        verify();
        if (error?.code === 'CANCELED' || error?.name === 'AbortError' || data.manualPlan?.status === 'paused') {
          await step(() => save({
            ...data,
            manualPlan: data.manualPlan ? { ...data.manualPlan, status: 'paused',
              items: data.manualPlan.items.map(it => matchItem(it) ? { ...it, status: 'interrupted' } : it),
            } : null,
          }, bound)).catch(() => {});
          throw error;
        }
        const partial = error?._personaBatchPartial ?? {};
        await step(() => save({
          ...data,
          manualPlan: data.manualPlan ? {
            ...data.manualPlan,
            status: 'failed',
            items: data.manualPlan.items.map(it => (matchItem(it)
              ? { ...it, ...partial, status: 'failed', error: failureText(error) }
              : it)),
          } : null,
        }, bound));
        throw error;
      }
    }

    if (data.manualPlan?.status === 'paused') return { status: 'paused', count: completedCount };
    if (data.manualPlan && !planComplete(data.manualPlan)) {
      const failed = data.manualPlan.items.filter(it => it.status === 'failed').length;
      const status = failed ? 'failed' : 'paused';
      await step(() => save({ ...data, manualPlan: { ...data.manualPlan, selectedIds: null, status } }, bound));
      return { status, count: completedCount, failed,
        message: `完成 ${completedCount} 批，${failed} 批待重试`, level: failed ? 'warning' : 'info' };
    }
    if (data.manualPlan) await step(() => save(finishManualState(data), bound));
    return { status: 'completed', count: completedCount, message: `已完成 ${completedCount} 个动态人设批次（前批结果已顺序传递至后批）` };
  }


  async function pauseManual() {
    const bound = currentWorkspace;
    stop();
    if (ready && !disposed && bound?.isCurrent()) {
      await transact(() => save({
        ...data,
        paused: true,
        ...(data.manualPlan ? { manualPlan: { ...data.manualPlan, status: 'paused' } } : {}),
      }, bound));
    }
  }

  async function discardManual() {
    check();
    if (job || manualOwner) stop();
    const bound = currentWorkspace;
    await transact(async () => {
      check(bound);
      const staleSnaps = (data.manualPlan?.items ?? []).map(it => it.batchSnapshotId).filter(id => id && !data.batches.some(row => row.batchSnapshotId === id));
      await save({ ...data, manualPlan: null }, bound);
      for (const snapId of staleSnaps) await dropSnapshot(bound, snapId);
    });
    return { message: '已清除待执行深雕队列，已完成的角色 YAML 保留' };
  }

  async function pause() {
    const bound = currentWorkspace;
    stop({ preserveManual: disposed });
    if (ready && !disposed && bound?.isCurrent()) {
      await transact(() => save({ ...data, paused: true }, bound));
    }
  }

  async function resume() {
    check();
    if (data.manualPlan && ['paused', 'failed', 'running'].includes(data.manualPlan.status)) {
      return resumeManual();
    }
    await transact(() => save({ ...data, paused: false }));
    paused = false;
    if (!ready) await load();
    view = { ...view, status: 'ready', message: '已启用当前聊天的动态人设自动演进' };
    emit();
    wake();
  }

  async function setStart(floor) {
    check();
    if (!Number.isSafeInteger(floor) || floor < 0) throw new Error('起算楼层必须是非负整数');
    await transact(() => save({ ...data, startFloor: floor, startFloorInitialized: true }));
    emit();
  }

  const {
    batchKeyOf,
    manageBatches,
    setEntryShield,
    toggleGlobalLock,
    setCasting,
    syncAutoCastings,
    setDirectives,
    edit,
    add,
    merge,
    bind,
    undo,
    deleteProfiles,
  } = createPersonaProfileOps({
    state,
    settings,
    getWorkspace,
    historyTail,
    worldbook,
    dictionary,
    playerName,
    now,
    load: opts => load(opts),
    check,
    transact,
    save,
    dropSnapshot,
    emit,
    publicData,
    resumeManual: opts => resumeManual(opts),
    adoptCanonFromWorld,
  });

  function profiles() {
    if (!ready || !settings().dynamicPersonaEnabled || !currentWorkspace?.isCurrent()) return [];
    return currentPersonaProfiles(data.profiles).map(p => applyPersonaCasting(withDirectives(p), data.castingOverrides));
  }

  /**
   * Stage 2 KV-Cache-Safe On-Stage Precision Injection (`CHAT_COMPLETION_SETTINGS_READY`).
   */
  async function inject(payload, { enabled = true, sceneQuery, playerSpeaker = '', anchorIndex = -1 } = {}) {
    if (!Array.isArray(payload?.messages)) return;
    if (!enabled || !settings().dynamicPersonaEnabled) {
      worldbook?.resetTurnState?.();
      return { replaced: 0, supplemental: 0, people: [], profiles: [], text: '' };
    }
    await ensureSources();
    const bound = currentWorkspace;
    if (bound !== currentWorkspace || !bound?.isCurrent()) return;

    const available = profiles();
    const contentText = m => (typeof m?.content === 'string'
      ? m.content
      : Array.isArray(m?.content) ? m.content.map(part => part?.text ?? '').join('\n') : '');
    let query;
    if (typeof sceneQuery === 'string') {
      query = sceneQuery;
    } else {
      // Never look 2-3 scenes back (`.slice(-4)`): inspect ONLY the latest 1 assistant turn + latest 1 user turn!
      const nonSys = payload.messages.filter(m => m.role !== 'system');
      const lastAssist = nonSys.filter(m => m.role === 'assistant').at(-1);
      const lastUser = nonSys.filter(m => m.role === 'user').at(-1);
      query = [lastAssist ? contentText(lastAssist) : '', lastUser ? contentText(lastUser) : ''].filter(Boolean).join('\n');
    }

    // Replacement flags are turn-scoped: consume them now so a later turn without
    // WORLDINFO_ENTRIES_LOADED can never inherit them.
    const replaced = worldbook.getLastReplaced?.() ?? { ids: new Set(), texts: new Map() };
    worldbook.resetTurnState?.();

    // Decide from the assembled prompt itself. A replaced entry only counts if its
    // keyword actually fired; an EJS-routed or unshielded original counts wherever
    // it landed. This prevents both "nothing injected" and "same persona twice".
    const promptText = payload.messages.map(contentText).join('\n').replace(/\r\n?/g, '\n');
    const replacedWorldbookIds = new Set([...replaced.ids].filter(id => probesPresent(promptText, textProbes(replaced.texts?.get(id) ?? ''))));
    // Robust canon-presence detection: checks raw worldbook probes, distinctive baseline lines
    // (stripped of any dynamic `；本局微调：` suffix so evolved fields still match original cards!),
    // locked background lines, AND structural YAML/header markers in promptText so entries injected
    // via EJS, custom scripts, or @D4 worldbook slots are NEVER double-stacked!
    const stripEvol = s => String(s ?? '').split('；本局微调：')[0].trim();
    const canonPresent = p => {
      if (probesPresent(promptText, worldbook.canonProbes?.(foldName(p.name)) ?? [])) return true;
      const profileProbes = textProbes([
        stripEvol(p.yaml?.character_profile?.basic?.identify),
        stripEvol(p.yaml?.character_profile?.appearance?.face),
        stripEvol(p.yaml?.character_profile?.background),
        stripEvol(p.yaml?.character_profile?.core_traits?.外在底色),
        stripEvol(p.yaml?.character_profile?.core_traits?.内在底色),
      ].filter(Boolean).join('\n'), 4);
      if (probesPresent(promptText, profileProbes)) return true;
      const escName = String(p.name ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!escName) return false;
      return new RegExp(`(?:character_profile|character_info|人物档案|角色档案|\\[人物\\]|【人物】)[\\s\\S]{0,260}(?:\\bname|姓名|角色名)\\s*[:：]\\s*["']?${escName}(?![\一-\鿿A-Za-z0-9])`, 'u').test(promptText);
    };
    const dict = dictionary();
    const aliasText = settings().aliases ?? '';

    const packed = buildPersonaInjection({
      profiles: available,
      directiveOverrides: data.directiveOverrides,
      castingOverrides: data.castingOverrides,
      autoRoles: roleMapNow(),
      dictionary: dict,
      aliases: aliasText,
      identity: recallIdentity(available, dict, aliasText),
      sceneQuery: query,
      cleaning: {autoStripRpgBlocks:settings().autoStripRpgBlocks, stripBilingual:settings().stripBilingual, extraExcludedTags:settings().excludedTags},
      playerSpeaker: playerSpeaker || playerName(),
      replacedWorldbookIds,
      canonPresent,
      isPristine: isPristineCanonProfile,
      dynamicPersonaInputUnits: personaInput(settings()),
      proseCleanEnabled: settings().proseCleanEnabled !== false,
    });

    const insertedTexts = [];
    // Everything here depends on who is on stage this turn, so it goes to the
    // near-end slot (strictly above `<output_contract>` / post-history rules):
    // a varying block placed before the chat history would invalidate the
    // provider's prefix cache for the whole history every time the cast changes.
    const turnBlocks = [packed.globalBlockText, packed.nearEndText].filter(Boolean);
    if (turnBlocks.length) {
      const joined = turnBlocks.join('\n\n');
      const content = worldbook.renderText ? worldbook.renderText(joined) : joined;
      const alreadyInserted = payload.messages.some(m => m?.role === 'system' && m?.content === content);
      if (!alreadyInserted) {
        payload.messages.splice(nearEndInsertIndex(payload.messages, { anchorIndex }), 0, { role: 'system', content });
      }
      insertedTexts.push(content);
    }

    view = {
      ...view,
      lastInjection: {
        replaced: packed.replacedCount,
        supplemental: packed.supplementalCount,
        canonKept: packed.canonKeptCount,
        targetSlices: packed.targetSlicesCount,
        budgetTrace: packed.budgetTrace,
        people: packed.people,
        profiles: packed.profiles,
        text: insertedTexts.join('\n\n'),
        at: now(),
      },
    };
    emit();

    return {
      replaced: packed.replacedCount,
      supplemental: packed.supplementalCount,
      canonKept: packed.canonKeptCount,
      targetSlices: packed.targetSlicesCount,
      budgetTrace: packed.budgetTrace,
      people: packed.people,
      profiles: packed.profiles,
      text: insertedTexts.join('\n\n'),
    };
  }

  async function inspect() {
    check();
    lastIndex = await historyTail();
    check();
    emit();
    return planSummary();
  }

  async function dispose() {
    disposed = true;
    stop({ preserveManual: true });
    await serial.catch(() => {});
  }

  // Harmless no-op shims for retired v1 refinement/factualReview/legacy batch APIs
  const noopAsync = async () => ({ status: 'retired', message: '请在动态人设 2.0 中管理人物' });
  const noop = () => {};

  return {
    get state() { return publishedState(); },
    load,
    ensureSources,
    reconcileSaved,
    clear,
    inspect,
    inspectWorldbook,
    adoptCanonWorldbook: () => inspectWorldbook({ silent: false }),
    drain,
    manageBatches,
    batchKeyOf,
    setEntryShield,
    toggleGlobalLock,
    sculptCharacter,
    previewManual,
    createManual,
    resumeManual,
    pauseManual,
    discardManual,
    wake,
    process,
    pause,
    resume,
    setStart,
    syncMirror,
    merge,
    bind,
    setCasting,
    syncAutoCastings,
    setDirectives,
    edit,
    deleteProfiles,
    undo,
    add,
    profiles,
    inject,
    stop,
    dispose,
    export: () => clone(data),
    // Retired v1 compatibility no-ops
    interruptReview: noop,
    interruptFactReview: noop,
    retryReview: noopAsync,
    previewReview: noopAsync,
    startReview: noopAsync,
    manageReview: noopAsync,
    applyReview: noopAsync,
    reviewMarkdown: () => '',
    setPartHistorical: noopAsync,
    previewDeleteBatch: noopAsync,
    deletePersonaBatch: noopAsync,
    restorePersonaBatch: noopAsync,
    resumeManualBatch: noopAsync,
    splitManualBatch: noopAsync,
    previewApplyManualPrefix: noopAsync,
    applyManualPrefix: noopAsync,
    draftDirectives: noopAsync,
    draftPersonDirectives: noopAsync,
  };
}
