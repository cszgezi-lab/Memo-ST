/**
 * Memo Persona 2.0 — Per-Character Watermark Scheduler & 1-on-1 Sub-Agent Deep-Sculpt Controller.
 *
 * Replaces the legacy 1.x B/N/F/entryReview multi-character batch soup with:
 * - Zero-API Zero-Loss Adoption of existing `worldbook-character-craft` 3-module YAML entries
 * - Raw-source EJS/stage protection (never muting EJS/MVU/shared entries)
 * - Per-character interaction watermark gating (only `weight >= 3` lead/core/support characters)
 * - 1-Call-1-Character Sub-Agent deep sculpting using cleaned Scene Clips (`f - 1` + `f`)
 * - Non-destructive YAML subtree patching + 11-point local craft & write-time anti-bleed gate
 * - Two-stage KV-Cache-safe on-stage recall & target-attitude slicing
 * - Seamless non-destructive migration of v1 saves (`castingOverrides`, `autoCastings`, `directiveOverrides`)
 */

import { clone, sha256, stableStringify, makeId } from './utils.js';
import { failureText } from './product-feedback.js';
import { errorDiagnostics } from './diagnostics.js';
import { personaIdentity, personaAliases, foldName } from './persona-identity.js';
import { editPersonaCasting, rememberPersonaCasting, applyPersonaCasting, personaCasting } from './persona-casting.js';
import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';
import { personaValidationError } from './persona-validation.js';
import {
  parsePersona2Yaml,
  parsePersona2BatchYaml,
  renderFullPersonaYaml,
  renderPersonaEvolutionReferenceYaml,
  mergePersonaYamlPatch,
  capturePersonaBaselineCounts,
  roleTierForWeight,
} from './persona2-yaml.js';
import { auditAndCleanPersonaYaml } from './persona2-craft-gate.js';
import {
  DYNAMIC_PERSONA_PROMPT,
  extractCharacterSceneClips,
  buildPersonaBootstrapRequest,
  buildPersonaEvolutionRequest,
  buildPersonaBatchRequest,
} from './persona2-prompts.js';
import { buildPersonaInjection } from './persona2-recall.js';
import { nearEndInsertIndex } from './product-recall-packing.js';
import { PERSONA_SOURCE_REASONS, isPristineCanonProfile, textProbes, probesPresent } from './persona2-worldbook.js';

export { DYNAMIC_PERSONA_PROMPT };

const UNSAFE_RE = /\[\[(?:SHIYI|MEMO_(?:TT|ST))_PERSONA:|<%|%>|<\/?script\b|\{\{(?!\s*(?:user|char)\s*\}\})|@@/i;

function hasUnclosedYamlFence(rawText) {
  const s = String(rawText ?? '');
  const openIdx = s.search(/```(?:yaml|yml)?\s*(?:\r?\n|$)/i);
  if (openIdx < 0) return false;
  return !/```/.test(s.slice(openIdx + 3));
}

function isReplyTruncated(reply, rawText) {
  const rawReason = reply?.choices?.[0]?.finish_reason ?? reply?.candidates?.[0]?.finishReason ?? '';
  const reason = String(rawReason).trim().toLowerCase();
  if (['length', 'max_tokens', 'max_output_tokens', 'truncated', 'abort'].includes(reason)) {
    return { truncated: true, finishReason: reason };
  }
  if (hasUnclosedYamlFence(rawText)) {
    return { truncated: true, finishReason: reason || 'unclosed_fence' };
  }
  return { truncated: false, finishReason: reason };
}

function isSplittablePackError(error) {
  if (!error || error.code === 'CANCELED' || error.code === 'MODEL_OUTPUT_BLOCKED') return false;
  if ([401, 403, 429].includes(error.details?.status)) return false;
  if (error.code === 'MODEL_OUTPUT_TRUNCATED' || error.code === 'TIMEOUT') return true;
  if (['stream_incomplete', 'output_truncated', 'invalid_envelope_json'].includes(error.details?.reason)) return true;
  if (error.code === 'PERSONA_RESPONSE_INVALID' && error.details?.personaIssue === 'invalid_yaml') return true;
  return false;
}

function initial() {
  return {
    version: 1,
    engineVersion: 2,
    startFloor: 1,
    startFloorInitialized: false,
    paused: false,
    batches: [],
    profiles: [],
    characterProgress: {},
    unshieldedAddrs: [],
    castingOverrides: {},
    autoCastings: {},
    directiveOverrides: {},
    manualPlan: null,
    mirror: { status: 'not_created' },
    legacyV1Profiles: [],
  };
}

const canceled = () => Object.assign(new Error('人设任务已停止，已保存档案保留'), { code: 'CANCELED' });

function normalizeUserDirectives(value) {
  const lines = (Array.isArray(value) ? value : String(value ?? '').split(/\n/u))
    .map(item => String(item ?? '').trim())
    .filter(Boolean);
  if (lines.length > 8) throw new Error('当前要求最多 8 句');
  if (lines.some(item => item.length > 400 || UNSAFE_RE.test(item))) {
    throw new Error('请用普通句子写下要求，不要包含脚本');
  }
  return [...new Set(lines)];
}

export function currentPersonaProfiles(rows = []) {
  const selected = new Map();
  for (const p of rows ?? []) {
    if (!p || p.deleted) continue;
    const key = foldName(p.name);
    const old = selected.get(key);
    if (!old || (Boolean(p.locked) && !old.locked) || (Boolean(p.locked) === Boolean(old.locked) && (p.through ?? 0) >= (old.through ?? 0))) {
      selected.set(key, p);
    }
  }
  return [...selected.values()];
}

export function personaBatchKey(row, isCandidate = false) {
  if (!row) return '';
  if (isCandidate) return row.id ? `cand:${row.id}` : `cand:${row.name ?? ''}:${row.startIndex}:${row.endIndex}`;
  return row.id ? `saved:${row.id}` : `saved:${row.character ?? ''}:${row.startIndex}:${row.endIndex}`;
}

function extractLlmText(response) {
  if (!response) return '';
  if (typeof response === 'string') return response;
  if (typeof response.body === 'string') return response.body;
  const choice = response?.choices?.[0];
  if (choice?.finish_reason === 'content_filter' || (typeof choice?.message?.refusal === 'string' && choice.message.refusal.trim())) {
    throw Object.assign(new Error('人设接口拒绝生成或触发内容拦截，原档案已保留'), {
      code: 'MODEL_OUTPUT_BLOCKED',
      details: { stage: 'validate', reason: 'output_blocked', modelRole: 'dynamicPersona' },
    });
  }
  const content = choice?.message?.content ?? response.output_text;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('');
  if (Array.isArray(response?.candidates?.[0]?.content?.parts)) {
    return response.candidates[0].content.parts
      .filter(p => p?.thought !== true)
      .map(p => (typeof p?.text === 'string' ? p.text : ''))
      .join('');
  }
  return '';
}

function migrateLegacyV1Data(saved) {
  if (!saved || saved.engineVersion === 2) {
    return { ...initial(), ...(saved ?? {}), engineVersion: 2 };
  }
  const migrated = {
    ...initial(),
    startFloor: Number.isSafeInteger(saved.startFloor) && saved.startFloor >= 0 ? saved.startFloor : 1,
    startFloorInitialized: Boolean(saved.batches?.length || saved.profiles?.length),
    paused: Boolean(saved.paused),
    castingOverrides: clone(saved.castingOverrides ?? {}),
    autoCastings: clone(saved.autoCastings ?? {}),
    directiveOverrides: clone(saved.directiveOverrides ?? {}),
    mirror: clone(saved.mirror ?? { status: 'not_created' }),
  };

  // Lift manual casting & directives from legacy v1 profiles
  for (const p of saved.profiles ?? []) {
    if (!p?.name) continue;
    if (Object.values(p.casting?.manual ?? {}).some(Boolean)) {
      migrated.castingOverrides = rememberPersonaCasting(migrated.castingOverrides, p);
    }
    if (Array.isArray(p.userDirectives) && p.userDirectives.length && !migrated.directiveOverrides[foldName(p.name)]) {
      migrated.directiveOverrides[foldName(p.name)] = [...p.userDirectives];
    }
    if (p.deleted) continue;
    const parsed = parsePersona2Yaml(p.text ?? '');
    if (parsed && parsed.status !== 'unchanged') {
      migrated.profiles.push({
        id: p.id || sha256(['persona2', foldName(p.name)]).slice(0, 24),
        name: p.name,
        characterId: p.characterId ?? sha256(['persona-character', foldName(p.name)]).slice(0, 24),
        aliases: [...(p.aliases ?? [])],
        tier: 'T2',
        yaml: parsed,
        text: renderFullPersonaYaml(parsed),
        bindings: [],
        adoptedFromCanon: false,
        lockBackground: Boolean(p.bindings?.length),
        lockGlobal: false,
        locked: Boolean(p.locked),
        manual: Boolean(p.manual),
        through: Number.isInteger(p.through) ? p.through : 0,
        casting: personaCasting(p.casting),
        updatedAt: Date.now(),
      });
    } else {
      migrated.legacyV1Profiles.push(clone(p));
    }
  }
  return migrated;
}

function buildMemoryContextHint(cards = [], name = '', aliases = []) {
  const keys = new Set([name, ...(aliases ?? [])].map(foldName).filter(Boolean));
  const lines = [];
  const facts = [];
  const rels = [];
  for (const c of cards ?? []) {
    if (!c || c.customModuleId || ['retracted', 'superseded'].includes(c.lifecycleState)) continue;
    if (c.category === 'entityFactChanges' && keys.has(foldName(c.entity ?? c.entityId))) {
      const f = String(c.fieldLabel ?? c.field ?? '').trim();
      const v = String(c.to ?? c.value ?? '').trim();
      if (f && v && v !== '|') facts.push(`${f}：${v}`);
    } else if (c.category === 'relationshipChanges') {
      const a = String(c.from ?? c.subject ?? '').trim();
      const b = String(c.to ?? c.object ?? '').trim();
      if (keys.has(foldName(a)) || keys.has(foldName(b))) {
        const peer = keys.has(foldName(a)) ? b : a;
        const summary = String(c.description ?? c.stage ?? '').trim();
        if (peer && summary) rels.push(`与 ${peer}：${summary.slice(0, 120)}`);
      }
    }
  }
  if (facts.length) lines.push(`客观状态参照：${facts.slice(-5).join('；')}`);
  if (rels.length) lines.push(`近期关系参照：${rels.slice(-4).join('；')}`);
  return lines.join('\n');
}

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
    const work = serial.catch(() => {}).then(fn);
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
    const coveredThrough = Math.max(
      -1,
      ...data.batches.filter(b => b && b.status === 'saved' && Number.isInteger(b.endIndex)).map(b => b.endIndex),
      ...data.profiles.filter(p => !p.deleted && Number.isInteger(p.through)).map(p => p.through),
      ...Object.values(data.characterProgress ?? {}).map(c => c?.lastProcessedFloor ?? -1),
    );
    const nextStart = coveredThrough >= startFloor ? coveredThrough + 1 : startFloor;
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
    const { profiles: _profiles, legacyV1Profiles, ...rest } = data;
    return {
      ...clone(rest),
      legacyV1Count: Array.isArray(legacyV1Profiles) ? legacyV1Profiles.length : 0,
      profiles: publishedProfiles(),
      ...view,
      busy: Boolean(job),
      lastIndex,
      plan: planSummary(),
    };
  }

  const emit = () => notify(publishedState());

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
    await bound.write('dynamic-persona', next);
    check(bound);
    data = next;
    emit();
  }

  function stop({ preserveManual = false } = {}) {
    paused = true;
    clearTimeout(timer);
    timer = null;
    clearTimeout(followTimer);
    followTimer = null;
    job?.abort();
    if (!preserveManual && data.manualPlan?.status === 'running') {
      data = { ...data, manualPlan: { ...data.manualPlan, status: 'paused' } };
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

  function buildWorldbookViewMeta(wb) {
    if (!wb) return null;
    const audit = wb.audit ?? [];
    const pureStatic = audit.filter(a => a.status === 'pure_static_character');
    const ejsProtected = audit.filter(a => a.status === 'ejs_or_stage');
    const standardYamlCount = pureStatic.filter(a => a.standardYaml).length;
    return {
      status: wb.status ?? 'ready',
      cardName: wb.cardName ?? '当前角色卡',
      books: wb.books ?? [],
      entries: wb.entries?.length ?? 0,
      pureStaticCount: pureStatic.length,
      ejsProtectedCount: ejsProtected.length,
      standardYamlCount,
      audit,
      guide: {
        reason: wb.status === 'unavailable' ? 'host_unavailable' : (wb.books?.length || wb.entries?.length) ? 'ready' : 'no_book',
        message: PERSONA_SOURCE_REASONS[wb.status === 'unavailable' ? 'host_unavailable' : 'ready'],
      },
    };
  }

  function buildCanonProfile(item, roleMap) {
    const { data: cleanedYaml } = auditAndCleanPersonaYaml(item.yaml, {
      characterName: item.name,
      preserveCanonVerbatim: true,
    });
    if (!cleanedYaml) return null;
    const roleInfo = roleMap.get(item.ownerKey);
    const tier = cleanedYaml.canon_analysis ? (roleInfo?.weight >= 5 ? 'T1' : 'T2') : roleTierForWeight(roleInfo?.weight ?? 3);
    return applyPersonaCasting({
      id: sha256(['persona2', item.ownerKey]).slice(0, 24),
      name: item.name,
      characterId: sha256(['persona-character', item.ownerKey]).slice(0, 24),
      aliases: [],
      tier,
      yaml: cleanedYaml,
      text: renderFullPersonaYaml(cleanedYaml),
      bindings: item.bindings,
      adoptedFromCanon: true,
      baselineCounts: capturePersonaBaselineCounts(cleanedYaml),
      lockBackground: true,
      lockGlobal: false,
      locked: false,
      manual: false,
      through: 0,
      updatedAt: now(),
    }, data.castingOverrides);
  }

  // Characters this chat actually involves: present in memory, positioned by the
  // user, or given emphasis. Canon cards for everyone else stay in the book; their
  // original entries already carry the full persona and they are adopted the
  // moment they show up (or when the user sculpts them).
  function relevantOwnerKeys(roleMap) {
    return new Set([
      ...roleMap.keys(),
      ...Object.keys(data.castingOverrides ?? {}),
      ...Object.keys(data.autoCastings ?? {}),
      ...Object.keys(data.directiveOverrides ?? {}),
    ].map(k => foldName(k)).filter(Boolean));
  }

  async function adoptCanonFromWorld(wb, bound = currentWorkspace, { all = false } = {}) {
    const adoptable = worldbook.extractAdoptableCanonCards?.(wb) ?? [];
    if (!adoptable.length) return { added: 0, adoptable: 0, waiting: 0 };
    const roleMap = roleMapNow();
    const relevant = relevantOwnerKeys(roleMap);
    let next = null;
    let added = 0;
    let known = 0;
    for (const item of adoptable) {
      // Any profile with this name, including a deleted one, means the user already decided.
      const idx = data.profiles.findIndex(p => foldName(p.name) === item.ownerKey);
      if (idx >= 0) {
        known++;
        const p = data.profiles[idx];
        if (!p.deleted) {
          const bindingsChanged = stableStringify(p.bindings ?? []) !== stableStringify(item.bindings);
          const needsBaseline = !p.baselineCounts && Boolean(item.yaml);
          if (bindingsChanged || needsBaseline) {
            next ??= [...data.profiles];
            next[idx] = {
              ...p,
              ...(bindingsChanged ? { bindings: item.bindings } : {}),
              ...(needsBaseline ? { baselineCounts: capturePersonaBaselineCounts(item.yaml) } : {}),
            };
          }
        }
        continue;
      }
      if (!all && !relevant.has(item.ownerKey)) continue;
      const profile = buildCanonProfile(item, roleMap);
      if (!profile) continue;
      next ??= [...data.profiles];
      next.push(profile);
      added++;
    }
    if (next) await save({ ...data, profiles: next }, bound);
    return { added, adoptable: adoptable.length, waiting: Math.max(0, adoptable.length - known - added) };
  }

  async function inspectWorldbook({ silent = false, all = false } = {}) {
    const bound = currentWorkspace;
    if (silent && (!bound || !ready)) return null;
    check();
    const wb = await worldbook.read({ previous: data.profiles, dictionary: dictionary(), aliases: settings().aliases });
    check(bound);
    let result = { added: 0, adoptable: 0, waiting: 0 };
    await transact(async () => {
      check(bound);
      result = await adoptCanonFromWorld(wb, bound, { all });
    });
    const parts = [];
    if (result.added > 0) parts.push(`已接入 ${result.added} 份原书标准 YAML 角色卡（0 API）`);
    if (result.waiting > 0) parts.push(`另有 ${result.waiting} 位角色尚未在本聊天出场，原条目照常生效，出场后自动接入`);
    view = {
      ...view,
      worldbook: buildWorldbookViewMeta(wb),
      ...(parts.length && !silent ? { message: parts.join('；') } : {}),
    };
    emit();
    return { ...clone(view.worldbook), adoptedCount: result.added, adoptableCount: result.adoptable, waitingCount: result.waiting };
  }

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
    const saved = await bound.read('dynamic-persona', null);
    check(bound);
    if (saved && saved.version !== 1) throw new Error('人物档案版本无法读取，未覆盖');
    data = migrateLegacyV1Data(saved);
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
      lastIndex = await historyTail();
      check(bound);
      // PLAN B3: Smart auto startFloor on already-progressed long chats so enabling never triggers 100+ historical API calls
      if (!data.startFloorInitialized && Number.isInteger(lastIndex) && lastIndex > 60) {
        const smartStart = Math.max(1, lastIndex - 40);
        await transact(() => save({ ...data, startFloor: smartStart, startFloorInitialized: true }, bound));
      }
      await inspectWorldbook({ silent: true }).catch(() => {});
      view = {
        ...view,
        status: paused ? 'paused' : 'ready',
        message: paused ? '动态人设自动更新已暂停；已保存 YAML 档案照常生效' : `动态人设已就绪（${data.profiles.filter(p => !p.deleted).length} 份 YAML 档案）`,
      };
      emit();
      wake();
    } catch (error) {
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
      data = migrateLegacyV1Data(saved);
      paused = Boolean(data.paused);
      ready = true;
      view = { ...view, status: paused ? 'paused' : 'ready', message: '已重新读取动态人设档案' };
      emit();
    });
  }

  async function readFloorsMerged(startIndex, endIndex, guard) {
    const all = [];
    const step = 120;
    for (let s = startIndex; s <= endIndex; s += step) {
      const e = Math.min(endIndex, s + step - 1);
      const res = await readRange({ startIndex: s, endIndex: e });
      guard();
      for (const m of res?.messages ?? []) all.push(m);
    }
    return all;
  }

  function isPlayerCharacter(name) {
    const key = foldName(name);
    if (!key) return false;
    const pName = foldName(playerName());
    if (pName && pName === key) return true;
    if (data.castingOverrides?.[key]?.playerControlled) return true;
    return data.profiles.some(p => !p.deleted && foldName(p.name) === key && p.casting?.playerControlled);
  }

  /**
   * Core 1-on-1 Sub-Agent Deep Sculpt for ONE character (`1 Call = 1 Character`).
   */
  async function sculptCharacter(targetName, {
    startIndex,
    endIndex,
    force = false,
    preloadedMessages = null,
    recordStandaloneBatch = true,
    parentController = null,
    stepIndex = 0,
    stepTotal = 0,
    compactRetry = false,
  } = {}) {
    if (!ready && getWorkspace()?.isCurrent()) await load({ savedOnly: false });
    check();
    const bound = currentWorkspace;
    const cleanName = String(targetName ?? '').trim();
    if (!cleanName) throw new Error('请选择要深雕的角色');
    if (job && job !== parentController) throw new Error('已有动态人设任务正在运行，请稍候');

    const ownJob = !parentController;
    const controller = parentController ?? new AbortController();
    if (ownJob) job = controller;
    const guard = () => {
      check(bound);
      if (controller.signal.aborted) throw canceled();
    };

    try {
      const executeSculpt = async run => {
        const config = clone(settings());
        const apiClient = client(); // Verify API configured before work
        lastIndex = await historyTail();
        guard();

        // Ensure raw worldbook classification is fresh
        const wb = worldbook.getClassification?.() ?? await worldbook.read({ previous: data.profiles, dictionary: dictionary(), aliases: config.aliases });
        guard();
        if (!view.worldbook) view = { ...view, worldbook: buildWorldbookViewMeta(wb) };

        const identity = personaIdentity({ previous: data.profiles, dictionary: dictionary(), aliases: config.aliases });
        const resolved = identity.resolve(cleanName);
        const canonName = resolved?.name ?? cleanName;
        const canonKey = foldName(canonName);
        const aliases = [...new Set([...(resolved?.visibleAliases ?? []), ...(data.profiles.find(p => !p.deleted && foldName(p.name) === canonKey)?.aliases ?? [])])];

        const roleMap = roleMapNow();
        const roleInfo = roleMap.get(canonKey);
        const weight = roleInfo?.weight ?? 3;
        const tier = roleTierForWeight(weight);

        const skip = message => {
          view = { ...view, status: paused ? 'paused' : 'ready', message };
          emit();
          return { status: 'skipped', name: canonName, message };
        };

        const existing = data.profiles.find(p => !p.deleted && foldName(p.name) === canonKey) ?? null;
        // A user lock means "AI keeps its hands off" for every trigger, manual ones included.
        if (existing?.locked) {
          return skip(`「${canonName}」档案已锁定，解锁后再深雕`);
        }

        const keepRecent = Math.max(0, Number(config.dynamicPersonaKeepRecent ?? 2) || 0);
        const maxEnd = Number.isInteger(endIndex) ? Math.min(endIndex, lastIndex) : Math.max(0, lastIndex - keepRecent);
        const prevFloor = data.characterProgress?.[canonKey]?.lastProcessedFloor ?? existing?.through ?? (data.startFloor - 1);
        const minStart = Number.isInteger(startIndex)
          ? Math.max(0, startIndex)
          : Math.max(0, prevFloor >= 0 ? Math.max(data.startFloor, prevFloor + 1) : data.startFloor);

        if (maxEnd < minStart) {
          if (!Number.isInteger(startIndex)) {
            return skip(`「${canonName}」已演进至最新可处理楼层（第 ${maxEnd} 楼），暂无新增剧情；如需重雕历史区间请在手动深雕中指定起止楼层`);
          }
          if (!force) {
            return skip(`「${canonName}」暂无新增可读取楼层`);
          }
        }

        view = { ...view, status: 'running', message: `正在 1对1 深雕「${canonName}」（${minStart}–${maxEnd} 楼）…`, failureDetails: null };
        emit();

        const rawMessages = Array.isArray(preloadedMessages)
          ? preloadedMessages.filter(m => m && Number.isInteger(m.index) && m.index >= Math.max(0, minStart - 1) && m.index <= maxEnd)
          : (maxEnd >= minStart ? await readFloorsMerged(Math.max(0, minStart - 1), maxEnd, guard) : []);
        const excludedTags = String(config.excludedTags ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
        const maxClipChars = Math.min(28000, Math.max(8000, Math.floor((Number(config.dynamicPersonaInputUnits) || 24000) * 0.7)));
        const { clips, matchedFloors } = extractCharacterSceneClips(rawMessages, {
          characterName: canonName,
          aliases,
          starredFloors: starredFloors(),
          narrativeExtraction: config.narrativeExtraction ?? '',
          autoStripRpgBlocks: config.autoStripRpgBlocks !== false,
          excludedTags,
          maxChars: maxClipChars,
        });

        const wbOwner = wb?.byOwner?.get(canonKey) ?? null;
        const rawCanonText = wbOwner?.entries?.map(e => e.content).join('\n\n') ?? '';
        const bindings = (wbOwner?.entries ?? [])
          .filter(e => e.shieldEligible)
          .map(e => ({ book: e.book, uid: e.uid, addr: e.addr, title: e.title, rawHash: e.rawHash }));

        // Standard canon YAML not adopted yet: adopt it inline (0 API) and evolve it,
        // instead of re-deriving a character the author already wrote.
        let base = existing;
        const canonItem = (worldbook.extractAdoptableCanonCards?.(wb) ?? []).find(a => a.ownerKey === canonKey);
        if (!base && canonItem) base = buildCanonProfile(canonItem, roleMap);
        const effectiveBaselineCounts = base?.baselineCounts ?? (canonItem?.yaml ? capturePersonaBaselineCounts(canonItem.yaml) : null);

        if (!clips.length && (base?.yaml || !rawCanonText)) {
          return skip(`在 ${minStart}–${maxEnd} 楼中未检索到「${canonName}」的新增出场，未调用模型`);
        }

        const memoryContext = buildMemoryContextHint(cards(), canonName, aliases);
        const maxTokens = Number(config.dynamicPersonaOutputTokens) || 0;
        const useStream = config.summaryRequestMode !== 'chat-buffered';
        const canonLocked = profile => profile.lockBackground !== false && Boolean(profile.adoptedFromCanon || profile.bindings?.length);
        const hasRichBaseline = Boolean(base && (base.adoptedFromCanon || base.manual || (base.text?.length ?? 0) >= 420));
        const hasCanonAnalysis = Boolean(base?.yaml?.canon_analysis && Object.keys(base.yaml.canon_analysis).length > 0);
        const hasActingArchetype = Boolean(base?.yaml?.character_profile?.acting_archetype?.tags?.length);
        const buildSinglePayload = useCompact => (base?.yaml
          ? buildPersonaEvolutionRequest({
              name: canonName,
              tier,
              currentYamlText: renderPersonaEvolutionReferenceYaml(base.yaml, { maxChars: useCompact ? 1800 : 2800 }),
              previousThrough: base.through ?? 0,
              batchRange: { startIndex: minStart, endIndex: maxEnd },
              sceneClips: clips,
              memoryContext,
              lockBackground: canonLocked(base),
              lockGlobal: Boolean(base.lockGlobal),
              hasRichBaseline,
              hasCanonAnalysis,
              hasActingArchetype,
              customPrompt: config.dynamicPersonaPrompt ?? '',
              model: config.dynamicPersonaModel ?? '',
              maxTokens,
              compactRetry: useCompact,
              stream: useStream,
            })
          : buildPersonaBootstrapRequest({
              name: canonName,
              tier,
              rawCanonText: rawCanonText.slice(0, useCompact ? 3200 : 5000),
              sceneClips: clips,
              memoryContext,
              customPrompt: config.dynamicPersonaPrompt ?? '',
              model: config.dynamicPersonaModel ?? '',
              maxTokens,
              compactRetry: useCompact,
              stream: useStream,
            }));

        const reqStartedAt = now();
        let reply = null;
        let rawText = '';
        let useCompact = Boolean(compactRetry);
        for (let attempt = 0; attempt < 2; attempt++) {
          const payload = buildSinglePayload(useCompact);
          diagnostic({
            ...(run ? { run } : {}),
            task: 'persona',
            phase: 'request',
            level: 'info',
            details: {
              startIndex: minStart,
              endIndex: maxEnd,
              personaCharacter: canonName,
              personaTier: tier,
              personaMatchedFloors: matchedFloors.length,
              ...(useCompact ? { compactRetry: true } : {}),
              ...(stepIndex > 0 ? { personaStepIndex: stepIndex, personaStepTotal: stepTotal } : {}),
              modelRole: 'dynamicPersona',
            },
          });
          try {
            reply = await apiClient.chatCompletions(payload, { signal: controller.signal, allowUnmarkedJson: true });
          } catch (err) {
            if (!useCompact && attempt === 0 && (err?.details?.reason === 'stream_incomplete' || err?.code === 'TIMEOUT')) {
              useCompact = true;
              view = { ...view, status: 'running', message: `「${canonName}」流式连接中断，自动切换精炼模式重试…` };
              emit();
              continue;
            }
            throw err;
          }
          guard();
          rawText = extractLlmText(reply);
          if (UNSAFE_RE.test(rawText)) throw personaValidationError('unsafe_text', { character: canonName });
          const trunc = isReplyTruncated(reply, rawText);
          if (!trunc.truncated) break;
          if (!useCompact && attempt === 0) {
            useCompact = true;
            view = { ...view, status: 'running', message: `「${canonName}」输出触及上限，自动切换精炼模式重试…` };
            emit();
            continue;
          }
          throw Object.assign(
            new Error(`「${canonName}」输出达上限被截断，未写入半截内容；可调高动态人设回复上限或重试本批`),
            { code: 'MODEL_OUTPUT_TRUNCATED', details: { finishReason: trunc.finishReason, truncated: true, modelRole: 'dynamicPersona' } },
          );
        }
        const reqElapsedMs = Math.max(0, now() - reqStartedAt);
        const usage = reply?.usage ?? {};
        const usageFields = {
          ...(Number.isSafeInteger(usage.prompt_tokens) ? { promptTokens: usage.prompt_tokens } : {}),
          ...(Number.isSafeInteger(usage.completion_tokens) ? { completionTokens: usage.completion_tokens } : {}),
          ...(Number.isSafeInteger(usage.total_tokens) ? { totalTokens: usage.total_tokens } : {}),
        };

        const parsed = parsePersona2Yaml(rawText);
        if (!parsed) throw personaValidationError('invalid_yaml', { character: canonName });

        const finalThrough = Math.max(base?.through ?? 0, maxEnd, ...(matchedFloors.length ? matchedFloors : [0]));
        const id = base?.id ?? sha256(['persona2', canonKey]).slice(0, 24);
        // Replace a same-id row (including a deleted one) instead of appending a duplicate id.
        const upsert = (rows, row) => {
          const idx = rows.findIndex(p => p.id === row.id);
          return idx >= 0 ? rows.map((p, i) => (i === idx ? row : p)) : [...rows, row];
        };
        // The model call can take a minute; never overwrite a hand edit made meanwhile.
        const assertUnchangedSinceStart = () => {
          const current = data.profiles.find(p => p.id === id && !p.deleted);
          if (existing && current && current.updatedAt !== existing.updatedAt) {
            throw Object.assign(new Error(`「${canonName}」档案在生成期间被修改，已保留你的修改，本次结果未写入`), { code: 'OPERATION_FAILED', details: { reason: 'persona_edit_conflict', modelRequested: true } });
          }
        };

        if (parsed.status === 'unchanged' && base) {
          await transact(async () => {
            check(bound);
            assertUnchangedSinceStart();
            const nextProgress = {
              ...(data.characterProgress ?? {}),
              [canonKey]: { lastProcessedFloor: finalThrough, dirtyFloors: [], updatedAt: now(), status: 'unchanged' },
            };
            const batchRow = {
              id: makeId('p2-batch'),
              character: canonName,
              startIndex: minStart,
              endIndex: maxEnd,
              status: 'saved',
              unchanged: true,
              tier,
              updatedAt: now(),
            };
            // An inline canon adoption is still recorded even when nothing evolved.
            const profiles = existing ? data.profiles : upsert(data.profiles, base);
            const nextBatches = recordStandaloneBatch ? [...data.batches.slice(-49), batchRow] : data.batches;
            await save({ ...data, profiles, characterProgress: nextProgress, batches: nextBatches }, bound);
          });
          diagnostic({
            ...(run ? { run } : {}),
            task: 'persona',
            phase: 'skipped',
            level: 'info',
            details: {
              startIndex: minStart,
              endIndex: maxEnd,
              personaCharacter: canonName,
              personaTier: tier,
              personaOutcome: 'unchanged',
              personaMatchedFloors: matchedFloors.length,
              ...(stepIndex > 0 ? { personaStepIndex: stepIndex, personaStepTotal: stepTotal } : {}),
              elapsedMs: reqElapsedMs,
              ...usageFields,
            },
          });
          view = { ...view, status: 'saved', message: `「${canonName}」在 ${minStart}–${maxEnd} 楼无实质性格或态度转变，原 YAML 档案保持不动` };
          emit();
          return { status: 'unchanged', name: canonName, tier, through: finalThrough, matchedFloors: matchedFloors.length, targetCount: base?.yaml?.target_attitudes?.length ?? 0, message: view.message };
        }

        const knownNames = [
          playerName(),
          ...(dictionary()?.entries ?? []).filter(e => e?.kind === '人物' && !e.disabled).map(e => e.name),
          ...data.profiles.filter(p => !p.deleted).map(p => p.name),
        ].filter(Boolean);
        const { data: gatedYaml, report } = auditAndCleanPersonaYaml(parsed, { characterName: canonName, knownNames, proseCleanEnabled: settings().proseCleanEnabled !== false });
        if (!gatedYaml) throw personaValidationError('gate_rejected', { character: canonName });

        const mergedYaml = base?.yaml
          ? mergePersonaYamlPatch(base.yaml, gatedYaml, {
              dictionary: dictionary(),
              tier,
              lockBackground: canonLocked(base),
              lockGlobal: Boolean(base.lockGlobal),
              preserveBaseline: hasRichBaseline,
              baselineCounts: effectiveBaselineCounts,
            })
          : mergePersonaYamlPatch(null, gatedYaml, { dictionary: dictionary(), tier });

        const renderedText = renderFullPersonaYaml(mergedYaml);
        if (!renderedText.trim()) throw personaValidationError('empty_yaml', { character: canonName });

        const versionId = makeId('persona-v2-snap');
        const previousVersionId = existing?.versionId ?? null;
        await transact(async () => {
          check(bound);
          assertUnchangedSinceStart();
          // Snapshot only this character's previous version (empty = undo removes a new profile).
          await bound.write(versionId, { kind: 'persona2-snapshot', profiles: existing ? [clone(existing)] : [], character: canonName, at: now() });
          check(bound);
          const nextProfile = applyPersonaCasting({
            ...(base ?? {}),
            id,
            name: canonName,
            characterId: base?.characterId ?? sha256(['persona-character', canonKey]).slice(0, 24),
            aliases: [...new Set([...(base?.aliases ?? []), ...aliases])].filter(a => foldName(a) !== canonKey),
            tier,
            yaml: mergedYaml,
            text: renderedText,
            bindings: bindings.length ? bindings : (base?.bindings ?? []),
            adoptedFromCanon: base?.adoptedFromCanon ?? false,
            ...(effectiveBaselineCounts ? { baselineCounts: effectiveBaselineCounts } : {}),
            lockBackground: base?.lockBackground ?? Boolean(bindings.length),
            lockGlobal: base?.lockGlobal ?? false,
            locked: false,
            manual: false,
            deleted: false,
            through: finalThrough,
            versionId,
            evolvedAt: now(),
            gateReport: report,
            updatedAt: now(),
          }, data.castingOverrides);

          const profiles = upsert(data.profiles, nextProfile);
          const nextProgress = {
            ...(data.characterProgress ?? {}),
            [canonKey]: { lastProcessedFloor: finalThrough, dirtyFloors: [], updatedAt: now(), status: 'updated' },
          };
          const batchRow = {
            id: makeId('p2-batch'),
            character: canonName,
            startIndex: minStart,
            endIndex: maxEnd,
            status: 'saved',
            tier,
            matchedFloorsCount: matchedFloors.length,
            targetCount: mergedYaml.target_attitudes?.length ?? 0,
            updatedAt: now(),
          };
          const nextBatches = recordStandaloneBatch ? [...data.batches.slice(-49), batchRow] : data.batches;
          await save({
            ...data,
            profiles,
            characterProgress: nextProgress,
            batches: nextBatches,
          }, bound);
          await dropSnapshot(bound, previousVersionId);
        });

        diagnostic({
          ...(run ? { run } : {}),
          task: 'persona',
          phase: 'commit',
          level: 'success',
          details: {
            personaCharacter: canonName,
            personaTier: tier,
            personaOutcome: 'updated',
            startIndex: minStart,
            endIndex: maxEnd,
            personaMatchedFloors: matchedFloors.length,
            personaTargetCount: mergedYaml.target_attitudes?.length ?? 0,
            ...(stepIndex > 0 ? { personaStepIndex: stepIndex, personaStepTotal: stepTotal } : {}),
            gateFixes: report.fixes.length,
            bleedLifted: report.bleedLifted.length,
            elapsedMs: reqElapsedMs,
            ...usageFields,
          },
        });
        view = { ...view, status: 'saved', message: `已完成「${canonName}」（${tier}）YAML 深度演进（依据至第 ${finalThrough} 楼）` };
        emit();
        return {
          status: 'saved',
          name: canonName,
          tier,
          through: finalThrough,
          matchedFloors: matchedFloors.length,
          targetCount: mergedYaml.target_attitudes?.length ?? 0,
          gateReport: report,
          message: view.message,
        };
      };
      return recordStandaloneBatch ? await log('persona', executeSculpt) : await executeSculpt(null);
    } catch (error) {
      if (bound === currentWorkspace && bound?.isCurrent()) {
        view = {
          ...view,
          status: controller.signal.aborted ? 'paused' : 'failed',
          message: failureText(error),
          failureDetails: errorDiagnostics(error),
        };
        emit();
      }
      throw error;
    } finally {
      if (ownJob && job === controller) job = null;
      emit();
    }
  }

  function resolveBatchCharacters(rawMessages, {
    explicitCharacters = [],
    roles = roleMapNow(),
    wb = null,
    startIndex = 0,
    endIndex = Infinity,
    config = settings(),
  } = {}) {
    if (Array.isArray(explicitCharacters) && explicitCharacters.length) {
      return [...new Set(explicitCharacters.map(s => String(s ?? '').trim()).filter(Boolean))];
    }
    const excludedTags = String(config.excludedTags ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
    const pool = new Map();
    for (const r of roles.values()) {
      if (r.weight < 2 || isPlayerCharacter(r.name)) continue;
      pool.set(r.key, { name: r.name, key: r.key, weight: r.weight, latestFloor: r.latestFloor ?? 0, source: 'role' });
    }
    for (const p of data.profiles) {
      if (!p || p.deleted || p.locked || isPlayerCharacter(p.name)) continue;
      const k = foldName(p.name);
      if (!pool.has(k)) pool.set(k, { name: p.name, key: k, weight: p.tier === 'T1' ? 5 : p.tier === 'T2' ? 4 : 3, latestFloor: p.through ?? 0, source: 'profile' });
    }
    // Also consider classified worldbook cast members who haven't been indexed by memory summary yet
    for (const [k, group] of wb?.byOwner?.entries?.() ?? []) {
      if (!group?.name || pool.has(k) || isPlayerCharacter(group.name)) continue;
      pool.set(k, { name: group.name, key: k, weight: 2, latestFloor: 0, source: 'worldbook' });
    }

    const starSet = new Set(
      (starredFloors() ?? []).map(s => (typeof s === 'number' ? s : s?.floorIndex)).filter(Number.isInteger)
    );
    const inRangeMessages = rawMessages.filter(m => Number.isInteger(m?.index) && m.index >= startIndex && m.index <= endIndex);
    const spanFloors = inRangeMessages.length || rawMessages.length;
    const residentMinHits = spanFloors >= 15 ? 2 : 1;
    const breakoutMinHits = roles.size === 0 ? residentMinHits : Math.max(residentMinHits, spanFloors >= 15 ? 4 : 2);

    const ranked = [];
    for (const item of pool.values()) {
      const existing = data.profiles.find(p => !p.deleted && foldName(p.name) === item.key);
      if (existing?.locked) continue;
      const { matchedFloors } = extractCharacterSceneClips(inRangeMessages, {
        characterName: item.name,
        aliases: existing?.aliases ?? [],
        starredFloors: starredFloors(),
        narrativeExtraction: config.narrativeExtraction ?? '',
        autoStripRpgBlocks: config.autoStripRpgBlocks !== false,
        excludedTags,
        maxChars: 2400,
      });
      if (!matchedFloors.length) continue;
      const hasStar = matchedFloors.some(f => starSet.has(f));
      const requiredHits = item.weight >= 3 ? residentMinHits : breakoutMinHits;
      if (matchedFloors.length >= requiredHits || (item.weight >= 3 && hasStar)) {
        const batchScore = matchedFloors.length * 3 + item.weight * 2 + (hasStar ? 8 : 0);
        ranked.push({ ...item, hits: matchedFloors.length, batchScore });
      }
    }
    return ranked
      .sort((a, b) => b.batchScore - a.batchScore || b.hits - a.hits || b.weight - a.weight || b.latestFloor - a.latestFloor)
      .slice(0, 12)
      .map(x => x.name);
  }

  /**
   * Execute ONE floor-range batch (`[startIndex, endIndex]`) strictly 1-on-1 per active character,
   * reading live `data.profiles` so every character inherits all updates from preceding floor batches!
   */
  async function runFloorBatch(batchSpec, {
    bound = currentWorkspace,
    skipCompletedInBatch = true,
    onProgress = null,
  } = {}) {
    check(bound);
    if (job) throw new Error('已有动态人设任务正在运行，请稍候');
    const controller = new AbortController();
    job = controller;
    const guard = () => {
      check(bound);
      if (controller.signal.aborted) throw canceled();
    };
    const startIndex = Math.max(0, Number(batchSpec.startIndex) || 0);
    const endIndex = Math.max(startIndex, Number(batchSpec.endIndex) || startIndex);
    const batchId = batchSpec.id || makeId('p2-batch');
    const priorResults = skipCompletedInBatch && Array.isArray(batchSpec.characterResults)
      ? clone(batchSpec.characterResults)
      : [];
    let batchSnapshotId = batchSpec.batchSnapshotId || null;

    try {
      const config = clone(settings());
      const wb = worldbook.getClassification?.() ?? await worldbook.read({ previous: data.profiles, dictionary: dictionary(), aliases: config.aliases });
      guard();
      if (!view.worldbook) view = { ...view, worldbook: buildWorldbookViewMeta(wb) };

      view = { ...view, status: 'running', message: `正在读取 ${startIndex}–${endIndex} 楼正文并识别活跃角色…`, failureDetails: null };
      emit();

      const batchStartedAt = now();
      const rawMessages = await readFloorsMerged(Math.max(0, startIndex - 1), endIndex, guard);
      const targetNames = resolveBatchCharacters(rawMessages, {
        explicitCharacters: batchSpec.characters,
        roles: roleMapNow(),
        wb,
        startIndex,
        endIndex,
        config,
      });
      const resultByKey = new Map(priorResults.map(r => [foldName(r.name), r]));
      const pendingNames = targetNames.filter(name => {
        const already = resultByKey.get(foldName(name));
        return !(skipCompletedInBatch && already && ['saved', 'unchanged', 'skipped'].includes(already.status));
      });
      // Adaptive pack size tuned for ~16k–18k output-token models (including reasoning/thinking models):
      // - Heavy / full-bootstrap characters pack max 2/call (1/call when explicit maxTokens <= 10000).
      // - Sparse-patch evolution characters pack max 3/call (2/call when explicit maxTokens <= 10000).
      // If ANY pack still hits output truncation, it automatically salvages complete characters,
      // halves the remaining cast into smaller compact sub-packs, and finishes seamlessly!
      const roleMapForPack = roleMapNow();
      const adoptableByKey = new Map(
        (worldbook.extractAdoptableCanonCards?.(wb) ?? []).map(a => [a.ownerKey, a])
      );
      const isHeavyChar = name => {
        const k = foldName(name);
        const existing = data.profiles.find(p => !p.deleted && foldName(p.name) === k);
        const tier = roleTierForWeight(roleMapForPack.get(k)?.weight ?? 3);
        const yamlBase = existing?.yaml ?? adoptableByKey.get(k)?.yaml ?? null;
        if (!yamlBase) return true; // full bootstrap from scratch
        return tier !== 'T3' && !(yamlBase.canon_analysis && Object.keys(yamlBase.canon_analysis).length > 0);
      };
      const configuredMaxTokens = Number(config.dynamicPersonaOutputTokens) || 0;
      const tightOutputCap = configuredMaxTokens > 0 && configuredMaxTokens <= 10000;
      const heavyLimit = tightOutputCap ? 1 : 2;
      const sparseLimit = tightOutputCap ? 2 : 3;
      const packs = [];
      let curPack = [];
      let curLimit = sparseLimit;
      for (const name of pendingNames) {
        const heavy = isHeavyChar(name);
        const nextLimit = heavy ? heavyLimit : curLimit;
        if (curPack.length >= nextLimit) {
          packs.push(curPack);
          curPack = [name];
          curLimit = heavy ? heavyLimit : sparseLimit;
        } else {
          curPack.push(name);
          curLimit = nextLimit;
        }
      }
      if (curPack.length) packs.push(curPack);

      const expectedCalls = packs.length;
      diagnostic({
        task: 'persona',
        phase: 'plan',
        level: 'info',
        details: {
          startIndex,
          endIndex,
          personaPeople: targetNames.length,
          plannedRequests: expectedCalls,
          ...(targetNames.length ? { personaCharacters: targetNames.join('、') } : {}),
        },
      });

      // Capture pre-batch rollback snapshot once before any profile in this batch mutates
      if (!batchSnapshotId) {
        batchSnapshotId = makeId('persona-v2-batch-snap');
        await transact(async () => {
          check(bound);
          await bound.write(batchSnapshotId, {
            kind: 'persona2-batch-snapshot',
            batchId,
            startIndex,
            endIndex,
            profiles: clone(data.profiles),
            characterProgress: clone(data.characterProgress),
            at: now(),
          });
        });
      }

      if (!targetNames.length) {
        const emptyRow = {
          id: batchId,
          kind: 'floor_batch',
          startIndex,
          endIndex,
          status: 'saved',
          batchSnapshotId,
          characters: [],
          ...(batchSpec.explicitCharacters ? { explicitCharacters: true } : {}),
          characterResults: [],
          updatedCount: 0,
          unchangedCount: 0,
          skippedCount: 0,
          note: '本批区间无活跃常驻角色出场（0 API）',
          updatedAt: now(),
        };
        await transact(async () => {
          check(bound);
          const replaced = data.batches.filter(b => b.id === batchId || (b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
          const filtered = data.batches.filter(b => b.id !== batchId && !(b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
          await save({ ...data, batches: [...filtered, emptyRow].sort((a, b) => a.startIndex - b.startIndex) }, bound);
          for (const old of replaced) {
            if (old.batchSnapshotId && old.batchSnapshotId !== batchSnapshotId) await dropSnapshot(bound, old.batchSnapshotId);
          }
        });
        view = { ...view, status: 'saved', message: `${startIndex}–${endIndex} 楼无活跃常驻角色出场（0 API，已记录）` };
        emit();
        return emptyRow;
      }

      const recordBatchFailure = async (failedNames, error) => {
        const errText = failureText(error);
        for (const fn of failedNames) {
          const fk = foldName(fn);
          if (!['saved', 'unchanged', 'skipped'].includes(resultByKey.get(fk)?.status)) {
            resultByKey.set(fk, { name: fn, status: 'failed', error: errText });
          }
        }
        const partialResults = [...resultByKey.values()];
        if (onProgress) {
          await onProgress({ batchSnapshotId, characters: targetNames, characterResults: partialResults, error: errText });
        } else {
          const failedRow = {
            id: batchId,
            kind: 'floor_batch',
            startIndex,
            endIndex,
            status: 'failed',
            batchSnapshotId,
            characters: targetNames,
            characterResults: partialResults,
            updatedCount: partialResults.filter(r => r.status === 'saved').length,
            unchangedCount: partialResults.filter(r => r.status === 'unchanged').length,
            skippedCount: partialResults.filter(r => r.status === 'skipped').length,
            error: errText,
            updatedAt: now(),
          };
          await transact(async () => {
            check(bound);
            const filtered = data.batches.filter(b => b.id !== batchId && !(b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
            await save({ ...data, batches: [...filtered, failedRow].sort((a, b) => a.startIndex - b.startIndex) }, bound);
          }).catch(() => {});
        }
        const err = error instanceof Error ? error : new Error(String(error));
        err._personaBatchPartial = { batchSnapshotId, characters: targetNames, characterResults: partialResults };
        throw err;
      };

      // Execute pending characters in adaptive packed calls with automatic salvage + halving split-retry on truncation
      const packQueue = packs.map(names => ({ names, splitDepth: 0, compactRetry: false }));
      const enqueueSplitPacks = (missingNames, nextDepth) => {
        if (!missingNames.length) return;
        if (missingNames.length === 1) {
          packQueue.unshift({ names: missingNames, splitDepth: nextDepth, compactRetry: true });
          return;
        }
        const mid = Math.ceil(missingNames.length / 2);
        const left = missingNames.slice(0, mid);
        const right = missingNames.slice(mid);
        if (right.length) packQueue.unshift({ names: right, splitDepth: nextDepth, compactRetry: true });
        if (left.length) packQueue.unshift({ names: left, splitDepth: nextDepth, compactRetry: true });
      };

      let processedOffset = 0;
      while (packQueue.length) {
        guard();
        const currentPack = packQueue.shift();
        const packNames = currentPack.names;
        const packStart = processedOffset;
        processedOffset += packNames.length;

        // Single-character pack uses the direct single-character path (1 API call, with built-in compact retry)
        if (packNames.length === 1) {
          const charName = packNames[0];
          const charKey = foldName(charName);
          view = {
            ...view,
            status: 'running',
            message: `批次 ${startIndex}–${endIndex} 楼：正在深雕「${charName}」…`,
            failureDetails: null,
          };
          emit();
          try {
            const r = await sculptCharacter(charName, {
              startIndex,
              endIndex,
              force: true,
              preloadedMessages: rawMessages,
              recordStandaloneBatch: false,
              parentController: controller,
              stepIndex: packStart + 1,
              stepTotal: pendingNames.length,
              compactRetry: currentPack.compactRetry,
            });
            resultByKey.set(charKey, {
              name: r?.name ?? charName,
              status: r?.status ?? 'saved',
              tier: r?.tier ?? 'T2',
              through: r?.through ?? endIndex,
              matchedFloors: r?.matchedFloors ?? 0,
              targetCount: r?.targetCount ?? 0,
              message: r?.message ?? '',
            });
            await onProgress?.({ batchSnapshotId, characters: targetNames, characterResults: [...resultByKey.values()] });
          } catch (error) {
            if (error?.code === 'CANCELED') throw error;
            await recordBatchFailure([charName], error);
          }
          continue;
        }

        // Packed multi-character call (2..3 characters in ONE lean LLM request, auto-halves if truncated!)
        try {
          const apiClient = client();
          const roleMap = roleMapNow();
          const identity = personaIdentity({ previous: data.profiles, dictionary: dictionary(), aliases: config.aliases });
          const excludedTags = String(config.excludedTags ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
          const totalClipBudget = Math.max(8000, Math.min(24000, Math.floor((Number(config.dynamicPersonaInputUnits) || 20000) * 0.85)));
          const perCharClipCap = Math.max(2400, Math.floor(totalClipBudget / packNames.length));
          const canonLocked = profile => profile.lockBackground !== false && Boolean(profile.adoptedFromCanon || profile.bindings?.length);

          const prepared = [];
          for (const rawName of packNames) {
            const resolved = identity.resolve(rawName);
            const canonName = resolved?.name ?? rawName;
            const canonKey = foldName(canonName);
            const existing = data.profiles.find(p => !p.deleted && foldName(p.name) === canonKey) ?? null;
            if (existing?.locked) {
              resultByKey.set(canonKey, { name: canonName, status: 'skipped', message: '档案已锁定，已跳过' });
              continue;
            }
            const aliases = [...new Set([...(resolved?.visibleAliases ?? []), ...(existing?.aliases ?? [])])];
            const weight = roleMap.get(canonKey)?.weight ?? 3;
            const tier = roleTierForWeight(weight);
            const { clips, matchedFloors } = extractCharacterSceneClips(rawMessages, {
              characterName: canonName,
              aliases,
              starredFloors: starredFloors(),
              narrativeExtraction: config.narrativeExtraction ?? '',
              autoStripRpgBlocks: config.autoStripRpgBlocks !== false,
              excludedTags,
              maxChars: perCharClipCap,
            });
            const wbOwner = wb?.byOwner?.get(canonKey) ?? null;
            const rawCanonText = wbOwner?.entries?.map(e => e.content).join('\n\n') ?? '';
            const bindings = (wbOwner?.entries ?? [])
              .filter(e => e.shieldEligible)
              .map(e => ({ book: e.book, uid: e.uid, addr: e.addr, title: e.title, rawHash: e.rawHash }));
            let base = existing;
            const canonMatch = adoptableByKey.get(canonKey) ?? null;
            if (!base && canonMatch) base = buildCanonProfile(canonMatch, roleMap);
            const effectiveBaselineCounts = base?.baselineCounts ?? (canonMatch?.yaml ? capturePersonaBaselineCounts(canonMatch.yaml) : null);
            if (!clips.length && (base?.yaml || !rawCanonText)) {
              resultByKey.set(canonKey, { name: canonName, status: 'skipped', tier, message: '本批无出场，已跳过（0 API）' });
              continue;
            }
            const hasRichBaseline = Boolean(base && (base.adoptedFromCanon || base.manual || (base.text?.length ?? 0) >= 420));
            const hasCanonAnalysis = Boolean(base?.yaml?.canon_analysis && Object.keys(base.yaml.canon_analysis).length > 0);
            const hasActingArchetype = Boolean(base?.yaml?.character_profile?.acting_archetype?.tags?.length);
            prepared.push({
              name: canonName,
              canonKey,
              aliases,
              tier,
              existing,
              base,
              bindings,
              matchedFloors,
              isEvolution: Boolean(base?.yaml),
              currentYamlText: base?.yaml ? renderPersonaEvolutionReferenceYaml(base.yaml, { maxChars: currentPack.compactRetry ? 1800 : 2400 }) : '',
              previousThrough: base?.through ?? 0,
              rawCanonText: rawCanonText.slice(0, currentPack.compactRetry ? 3000 : 4500),
              sceneClips: clips,
              memoryContext: buildMemoryContextHint(cards(), canonName, aliases),
              lockBackground: base ? canonLocked(base) : false,
              lockGlobal: Boolean(base?.lockGlobal),
              hasRichBaseline,
              hasCanonAnalysis,
              hasActingArchetype,
              baselineCounts: effectiveBaselineCounts,
            });
          }

          if (!prepared.length) continue;

          // If filtering left only 1 character, delegate to single-character path cleanly
          if (prepared.length === 1) {
            const solo = prepared[0];
            const r = await sculptCharacter(solo.name, {
              startIndex,
              endIndex,
              force: true,
              preloadedMessages: rawMessages,
              recordStandaloneBatch: false,
              parentController: controller,
              stepIndex: packStart + 1,
              stepTotal: pendingNames.length,
              compactRetry: currentPack.compactRetry,
            });
            resultByKey.set(solo.canonKey, {
              name: r?.name ?? solo.name,
              status: r?.status ?? 'saved',
              tier: r?.tier ?? solo.tier,
              through: r?.through ?? endIndex,
              matchedFloors: r?.matchedFloors ?? 0,
              targetCount: r?.targetCount ?? 0,
              message: r?.message ?? '',
            });
            await onProgress?.({ batchSnapshotId, characters: targetNames, characterResults: [...resultByKey.values()] });
            continue;
          }

          const packLabel = prepared.map(p => p.name).join('、');
          view = {
            ...view,
            status: 'running',
            message: `批次 ${startIndex}–${endIndex} 楼：正在打包更新 ${prepared.length} 位角色（${packLabel}）…`,
            failureDetails: null,
          };
          emit();

          const reqStartedAt = now();
          diagnostic({
            task: 'persona',
            phase: 'request',
            level: 'info',
            details: {
              startIndex,
              endIndex,
              personaPeople: prepared.length,
              personaCharacters: packLabel,
              plannedRequests: 1,
              ...(currentPack.compactRetry ? { compactRetry: true, splitDepth: currentPack.splitDepth } : {}),
              modelRole: 'dynamicPersona',
            },
          });

          const payload = buildPersonaBatchRequest({
            items: prepared,
            batchRange: { startIndex, endIndex },
            customPrompt: config.dynamicPersonaPrompt ?? '',
            model: config.dynamicPersonaModel ?? '',
            maxTokens: Number(config.dynamicPersonaOutputTokens) || 0,
            compactRetry: currentPack.compactRetry,
            stream: config.summaryRequestMode !== 'chat-buffered',
          });
          const reply = await apiClient.chatCompletions(payload, { signal: controller.signal, allowUnmarkedJson: true });
          guard();
          const reqElapsedMs = Math.max(0, now() - reqStartedAt);
          const usage = reply?.usage ?? {};
          const usageFields = {
            ...(Number.isSafeInteger(usage.prompt_tokens) ? { promptTokens: usage.prompt_tokens } : {}),
            ...(Number.isSafeInteger(usage.completion_tokens) ? { completionTokens: usage.completion_tokens } : {}),
            ...(Number.isSafeInteger(usage.total_tokens) ? { totalTokens: usage.total_tokens } : {}),
          };
          const rawText = extractLlmText(reply);
          if (UNSAFE_RE.test(rawText)) throw personaValidationError('unsafe_text', { character: packLabel });

          const { truncated: isTruncated, finishReason } = isReplyTruncated(reply, rawText);
          let parsedList = parsePersona2BatchYaml(rawText);
          if (!parsedList || !parsedList.length) {
            if (isTruncated && currentPack.splitDepth < 3) {
              const retryNames = prepared.map(p => p.name);
              enqueueSplitPacks(retryNames, currentPack.splitDepth + 1);
              processedOffset = Math.max(0, processedOffset - retryNames.length);
              view = {
                ...view,
                status: 'running',
                message: `批次 ${startIndex}–${endIndex} 楼：输出在首位角色处触及上限，自动拆小为精炼子包续跑（${retryNames.join('、')}）…`,
              };
              emit();
              continue;
            }
            if (isTruncated) {
              throw Object.assign(
                new Error('模型输出达上限在首位角色处即被截断，未写入半截内容；可调高动态人设回复上限或重试本批'),
                { code: 'MODEL_OUTPUT_TRUNCATED', details: { finishReason, truncated: true, modelRole: 'dynamicPersona' } },
              );
            }
            throw personaValidationError('invalid_yaml', { character: packLabel });
          }
          // If the provider truncated the tail mid-character, ALWAYS drop the incomplete tail entry
          // (never commit a half-truncated YAML!) and salvage only complete preceding entries.
          if (isTruncated) {
            parsedList = parsedList.slice(0, -1);
            if (!parsedList.length) {
              if (currentPack.splitDepth < 3) {
                const retryNames = prepared.map(p => p.name);
                enqueueSplitPacks(retryNames, currentPack.splitDepth + 1);
                processedOffset = Math.max(0, processedOffset - retryNames.length);
                view = {
                  ...view,
                  status: 'running',
                  message: `批次 ${startIndex}–${endIndex} 楼：输出触及上限，自动拆小为精炼子包续跑（${retryNames.join('、')}）…`,
                };
                emit();
                continue;
              }
              throw Object.assign(
                new Error('模型输出达上限在首位角色处即被截断，未写入半截内容；可调高动态人设回复上限或重试本批'),
                { code: 'MODEL_OUTPUT_TRUNCATED', details: { finishReason, truncated: true, modelRole: 'dynamicPersona' } },
              );
            }
          }

          const parsedByKey = new Map();
          for (const entry of parsedList) {
            const resolvedName = identity.resolve(entry.name)?.name ?? entry.name;
            parsedByKey.set(foldName(resolvedName), entry.parsed);
            parsedByKey.set(foldName(entry.name), entry.parsed);
          }

          const truncatedMissing = isTruncated
            ? prepared.filter(item => !parsedByKey.has(item.canonKey)).map(item => item.name)
            : [];

          const knownNames = [
            playerName(),
            ...(dictionary()?.entries ?? []).filter(e => e?.kind === '人物' && !e.disabled).map(e => e.name),
            ...data.profiles.filter(p => !p.deleted).map(p => p.name),
            ...prepared.map(p => p.name),
          ].filter(Boolean);

          const upsert = (rows, row) => {
            const idx = rows.findIndex(p => p.id === row.id);
            return idx >= 0 ? rows.map((p, i) => (i === idx ? row : p)) : [...rows, row];
          };

          for (const item of prepared) {
            guard();
            const parsed = parsedByKey.get(item.canonKey);
            if (!parsed && isTruncated) continue;
            const finalThrough = Math.max(item.base?.through ?? 0, endIndex, ...(item.matchedFloors.length ? item.matchedFloors : [0]));
            if (!parsed || (parsed.status === 'unchanged' && item.base)) {
              await transact(async () => {
                check(bound);
                const nextProgress = {
                  ...(data.characterProgress ?? {}),
                  [item.canonKey]: { lastProcessedFloor: finalThrough, dirtyFloors: [], updatedAt: now(), status: 'unchanged' },
                };
                const profiles = item.existing || !item.base ? data.profiles : upsert(data.profiles, item.base);
                await save({ ...data, profiles, characterProgress: nextProgress }, bound);
              });
              resultByKey.set(item.canonKey, {
                name: item.name,
                status: 'unchanged',
                tier: item.tier,
                through: finalThrough,
                matchedFloors: item.matchedFloors.length,
                targetCount: item.base?.yaml?.target_attitudes?.length ?? 0,
                message: '无实质变化',
              });
              diagnostic({
                task: 'persona',
                phase: 'skipped',
                level: 'info',
                details: {
                  startIndex,
                  endIndex,
                  personaCharacter: item.name,
                  personaTier: item.tier,
                  personaOutcome: 'unchanged',
                  personaMatchedFloors: item.matchedFloors.length,
                },
              });
              continue;
            }

            const { data: gatedYaml, report } = auditAndCleanPersonaYaml(parsed, { characterName: item.name, knownNames, proseCleanEnabled: settings().proseCleanEnabled !== false });
            if (!gatedYaml) continue;
            const mergedYaml = item.base?.yaml
              ? mergePersonaYamlPatch(item.base.yaml, gatedYaml, {
                  dictionary: dictionary(),
                  tier: item.tier,
                  lockBackground: item.lockBackground,
                  lockGlobal: item.lockGlobal,
                  preserveBaseline: item.hasRichBaseline,
                  baselineCounts: item.baselineCounts ?? item.base.baselineCounts ?? null,
                })
              : mergePersonaYamlPatch(null, gatedYaml, { dictionary: dictionary(), tier: item.tier });
            const renderedText = renderFullPersonaYaml(mergedYaml);
            if (!renderedText.trim()) continue;

            const id = item.base?.id ?? sha256(['persona2', item.canonKey]).slice(0, 24);
            const liveCurrent = data.profiles.find(p => p.id === id && !p.deleted);
            if (item.existing && liveCurrent && liveCurrent.updatedAt !== item.existing.updatedAt) {
              resultByKey.set(item.canonKey, { name: item.name, status: 'skipped', tier: item.tier, message: '生成期间已手动修改，保留你的修改' });
              continue;
            }
            const versionId = makeId('persona-v2-snap');
            const previousVersionId = item.existing?.versionId ?? null;
            await transact(async () => {
              check(bound);
              const curNow = data.profiles.find(p => p.id === id && !p.deleted);
              if (item.existing && curNow && curNow.updatedAt !== item.existing.updatedAt) return;
              await bound.write(versionId, { kind: 'persona2-snapshot', profiles: item.existing ? [clone(item.existing)] : [], character: item.name, at: now() });
              check(bound);
              const nextProfile = applyPersonaCasting({
                ...(item.base ?? {}),
                id,
                name: item.name,
                characterId: item.base?.characterId ?? sha256(['persona-character', item.canonKey]).slice(0, 24),
                aliases: [...new Set([...(item.base?.aliases ?? []), ...item.aliases])].filter(a => foldName(a) !== item.canonKey),
                tier: item.tier,
                yaml: mergedYaml,
                text: renderedText,
                bindings: item.bindings.length ? item.bindings : (item.base?.bindings ?? []),
                adoptedFromCanon: item.base?.adoptedFromCanon ?? false,
                ...(item.baselineCounts ? { baselineCounts: item.baselineCounts } : {}),
                lockBackground: item.base?.lockBackground ?? Boolean(item.bindings.length),
                lockGlobal: item.base?.lockGlobal ?? false,
                locked: false,
                manual: Boolean(item.base?.manual),
                deleted: false,
                through: finalThrough,
                versionId,
                evolvedAt: now(),
                gateReport: report,
                updatedAt: now(),
              }, data.castingOverrides);
              const profiles = upsert(data.profiles, nextProfile);
              const nextProgress = {
                ...(data.characterProgress ?? {}),
                [item.canonKey]: { lastProcessedFloor: finalThrough, dirtyFloors: [], updatedAt: now(), status: 'updated' },
              };
              await save({ ...data, profiles, characterProgress: nextProgress }, bound);
              await dropSnapshot(bound, previousVersionId);
            });
            resultByKey.set(item.canonKey, {
              name: item.name,
              status: 'saved',
              tier: item.tier,
              through: finalThrough,
              matchedFloors: item.matchedFloors.length,
              targetCount: mergedYaml.target_attitudes?.length ?? 0,
              message: '已更新 YAML',
            });
            diagnostic({
              task: 'persona',
              phase: 'commit',
              level: 'success',
              details: {
                personaCharacter: item.name,
                personaTier: item.tier,
                personaOutcome: 'updated',
                startIndex,
                endIndex,
                personaMatchedFloors: item.matchedFloors.length,
                personaTargetCount: mergedYaml.target_attitudes?.length ?? 0,
                gateFixes: report.fixes.length,
                bleedLifted: report.bleedLifted.length,
                elapsedMs: reqElapsedMs,
                ...usageFields,
              },
            });
          }

          await onProgress?.({ batchSnapshotId, characters: targetNames, characterResults: [...resultByKey.values()] });
          if (truncatedMissing.length) {
            if (currentPack.splitDepth < 3) {
              const savedCount = prepared.length - truncatedMissing.length;
              enqueueSplitPacks(truncatedMissing, currentPack.splitDepth + 1);
              processedOffset = Math.max(0, processedOffset - truncatedMissing.length);
              view = {
                ...view,
                status: 'running',
                message: `批次 ${startIndex}–${endIndex} 楼：输出触及上限，已保存前 ${savedCount} 位完整角色，自动拆小续跑（${truncatedMissing.join('、')}）…`,
              };
              emit();
              continue;
            }
            throw Object.assign(
              new Error(`模型输出达上限被截断，已先保存前 ${prepared.length - truncatedMissing.length} 位完整角色；未完成角色（${truncatedMissing.join('、')}）可直接点击「重试本批」续跑`),
              { code: 'MODEL_OUTPUT_TRUNCATED', details: { finishReason, truncated: true, modelRole: 'dynamicPersona' } },
            );
          }
        } catch (error) {
          if (error?.code === 'CANCELED') throw error;
          // Auto-split multi-character pack if SSE stream cut off mid-flight (`stream_incomplete`),
          // timed out, or returned unparseable multi-char YAML (never splits auth/quota/content blocks).
          if (packNames.length > 1 && currentPack.splitDepth < 3 && isSplittablePackError(error)) {
            const remaining = packNames.filter(n => !['saved', 'unchanged', 'skipped'].includes(resultByKey.get(foldName(n))?.status));
            if (remaining.length) {
              enqueueSplitPacks(remaining, currentPack.splitDepth + 1);
              processedOffset = Math.max(0, processedOffset - remaining.length);
              view = {
                ...view,
                status: 'running',
                message: `批次 ${startIndex}–${endIndex} 楼：多角色包发生中断或截断，自动拆小续跑（${remaining.join('、')}）…`,
              };
              emit();
              continue;
            }
          }
          await recordBatchFailure(packNames, error);
        }
      }

      const finalResults = [...resultByKey.values()];
      const savedRow = {
        id: batchId,
        kind: 'floor_batch',
        startIndex,
        endIndex,
        status: 'saved',
        batchSnapshotId,
        characters: targetNames,
        ...(batchSpec.explicitCharacters ? { explicitCharacters: true } : {}),
        characterResults: finalResults,
        updatedCount: finalResults.filter(r => r.status === 'saved').length,
        unchangedCount: finalResults.filter(r => r.status === 'unchanged').length,
        skippedCount: finalResults.filter(r => r.status === 'skipped').length,
        updatedAt: now(),
      };
      await transact(async () => {
        check(bound);
        const replaced = data.batches.filter(b => b.id === batchId || (b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
        const filtered = data.batches.filter(b => b.id !== batchId && !(b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
        await save({ ...data, batches: [...filtered, savedRow].sort((a, b) => a.startIndex - b.startIndex) }, bound);
        for (const old of replaced) {
          if (old.batchSnapshotId && old.batchSnapshotId !== batchSnapshotId) await dropSnapshot(bound, old.batchSnapshotId);
        }
      });
      diagnostic({
        task: 'persona',
        phase: 'complete',
        level: 'success',
        details: {
          startIndex,
          endIndex,
          personaPeople: targetNames.length,
          personaUpdated: savedRow.updatedCount,
          personaUnchanged: savedRow.unchangedCount,
          personaSkipped: savedRow.skippedCount,
          elapsedMs: Math.max(0, now() - batchStartedAt),
        },
      });
      view = {
        ...view,
        status: 'saved',
        message: `已完成 ${startIndex}–${endIndex} 楼人设批次：更新 ${savedRow.updatedCount} 人、无变化 ${savedRow.unchangedCount} 人`,
      };
      emit();
      return savedRow;
    } finally {
      if (job === controller) job = null;
      emit();
    }
  }

  /**
   * Automatic & sync floor-batch runner:
   * Advances ONE floor batch (`dynamicPersonaEvery` floors) at a time, chaining anterior profiles forward.
   */
  async function process({ force = false, manual = false } = {}) {
    await ensureSources();
    if (job) return { message: '动态人设任务正在运行', level: 'info' };
    const gated = !force && !manual;
    if (gated && (paused || !settings().dynamicPersonaEnabled || !canRun())) return;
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
    const savedRow = await runFloorBatch({ startIndex: batchStart, endIndex: batchEnd }, { bound });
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
    if (disposed || !ready || paused || !settings().dynamicPersonaEnabled || !currentWorkspace?.isCurrent() || !canRun() || job) return;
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
    const startIndex = Math.max(0, Number.isInteger(options.startIndex) ? options.startIndex : data.startFloor);
    const endIndex = Math.min(lastIndex, Number.isInteger(options.endIndex) ? options.endIndex : lastIndex);
    if (endIndex < startIndex) throw new Error('结束楼层不能小于起始楼层');
    const batchSize = Math.max(1, Math.min(200, Number(options.batchSize ?? settings().dynamicPersonaEvery ?? 40) || 40));
    const explicitChars = Array.isArray(options.characters) && options.characters.length
      ? [...new Set(options.characters.map(s => String(s).trim()).filter(Boolean))]
      : [];
    const items = [];
    for (let s = startIndex; s <= endIndex; s += batchSize) {
      const e = Math.min(endIndex, s + batchSize - 1);
      items.push({
        id: makeId('p2-plan-item'),
        kind: 'floor_batch',
        startIndex: s,
        endIndex: e,
        characters: explicitChars,
        explicitCharacters: explicitChars.length > 0,
        status: 'pending',
        characterResults: [],
      });
    }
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
    if (job) throw new Error('请先暂停正在运行的人设任务');
    const preview = await previewManual(options);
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

  async function resumeManual() {
    check();
    const bound = currentWorkspace;
    if (!data.manualPlan || !['paused', 'failed', 'running'].includes(data.manualPlan.status)) {
      return drain();
    }
    await transact(() => save({ ...data, manualPlan: { ...data.manualPlan, status: 'running' } }, bound));
    let completedCount = 0;

    while (data.manualPlan?.status === 'running') {
      // Strictly ascending floor order so Batch k always inherits Batch k-1's evolved YAML!
      const nextItem = [...(data.manualPlan.items ?? [])]
        .sort((a, b) => (a.startIndex ?? 0) - (b.startIndex ?? 0))
        .find(it => it.status === 'pending' || it.status === 'failed');
      if (!nextItem) break;
      const matchItem = it => (nextItem.id ? it.id === nextItem.id : (it.name === nextItem.name && it.startIndex === nextItem.startIndex && it.endIndex === nextItem.endIndex));

      try {
        if (nextItem.kind === 'floor_batch' || !nextItem.name) {
          const savedRow = await runFloorBatch(nextItem, {
            bound,
            skipCompletedInBatch: true,
            onProgress: async patch => {
              await transact(() => save({
                ...data,
                manualPlan: data.manualPlan ? {
                  ...data.manualPlan,
                  items: data.manualPlan.items.map(it => (matchItem(it) ? { ...it, ...patch } : it)),
                } : null,
              }, bound));
            },
          });
          completedCount++;
          await transact(() => save({
            ...data,
            manualPlan: data.manualPlan ? {
              ...data.manualPlan,
              items: data.manualPlan.items.map(it => (matchItem(it)
                ? { ...it, status: 'saved', error: null, batchSnapshotId: savedRow.batchSnapshotId, characters: savedRow.characters, characterResults: savedRow.characterResults }
                : it)),
            } : null,
          }, bound));
        } else {
          // Legacy v2.2.0–2.2.2 single-character item compatibility
          const result = await sculptCharacter(nextItem.name, { startIndex: nextItem.startIndex, endIndex: nextItem.endIndex, force: true });
          const skipped = result?.status === 'skipped';
          completedCount++;
          await transact(() => save({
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
        if (error?.code === 'CANCELED') {
          await transact(() => save({
            ...data,
            manualPlan: data.manualPlan ? { ...data.manualPlan, status: 'paused' } : null,
          }, bound)).catch(() => {});
          throw error;
        }
        const partial = error?._personaBatchPartial ?? {};
        await transact(() => save({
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

    const allDone = data.manualPlan?.items?.every(it => ['saved', 'skipped'].includes(it.status));
    if (allDone && data.manualPlan) {
      const finishedEnd = data.manualPlan.endIndex;
      const doHandoff = data.manualPlan.handoff;
      await transact(() => save({
        ...data,
        ...(doHandoff && Number.isInteger(finishedEnd) ? { startFloor: Math.max(data.startFloor, finishedEnd + 1), startFloorInitialized: true } : {}),
        manualPlan: null,
      }, bound));
    }
    return { status: 'completed', count: completedCount, message: `已完成 ${completedCount} 个动态人设批次（前批结果已顺序传递至后批）` };
  }

  /**
   * Unified Memory-style batch management: `delete` | `retry` | `regenerate`
   * Works seamlessly across manualPlan items (both floor batches & legacy v2.2.2 char items) and saved data.batches!
   */
  function batchKeyOf(row, isCandidate = false) {
    return personaBatchKey(row, isCandidate);
  }

  async function manageBatches(keys = [], action = 'delete') {
    check();
    if (job) throw new Error('请先停止正在运行的人设任务，再管理批次');
    const bound = currentWorkspace;
    const keySet = new Set((Array.isArray(keys) ? keys : [keys]).map(String).filter(Boolean));
    if (!keySet.size) throw new Error('请先选择要操作的批次');

    if (action === 'delete') {
      let deletedCount = 0;
      let rolledBack = false;
      await transact(async () => {
        check(bound);
        let nextPlan = data.manualPlan ? clone(data.manualPlan) : null;
        const removedCandidateSnaps = [];
        if (nextPlan && Array.isArray(nextPlan.items)) {
          const before = nextPlan.items.length;
          for (const it of nextPlan.items) {
            if (keySet.has(batchKeyOf(it, true)) && it.batchSnapshotId) removedCandidateSnaps.push(it.batchSnapshotId);
          }
          nextPlan.items = nextPlan.items.filter(it => !keySet.has(batchKeyOf(it, true)));
          deletedCount += before - nextPlan.items.length;
          if (!nextPlan.items.length) nextPlan = null;
          else if (!nextPlan.items.some(it => ['pending', 'failed', 'running'].includes(it.status))) nextPlan = null;
        }

        const removedSaved = data.batches.filter(b => keySet.has(batchKeyOf(b, false)));
        const keptSaved = data.batches.filter(b => !keySet.has(batchKeyOf(b, false)));
        deletedCount += removedSaved.length;

        let nextProfiles = data.profiles;
        let nextProgress = data.characterProgress;
        let nextStartFloor = data.startFloor;

        if (removedSaved.length) {
          const earliestRemoved = [...removedSaved].sort((a, b) => (a.startIndex ?? 0) - (b.startIndex ?? 0))[0];
          const isTailDelete = keptSaved.every(b => (b.endIndex ?? -1) < (earliestRemoved.startIndex ?? 0));
          if (isTailDelete && earliestRemoved.batchSnapshotId) {
            const snap = await bound.read(earliestRemoved.batchSnapshotId, null);
            check(bound);
            if (snap && Array.isArray(snap.profiles)) {
              // Preserve hand-edited manual profiles & user locks when rolling back
              const manualNow = data.profiles.filter(p => p.manual && !p.deleted);
              nextProfiles = [
                ...snap.profiles.filter(p => !manualNow.some(m => m.id === p.id)),
                ...manualNow,
              ].map(p => applyPersonaCasting(p, data.castingOverrides));
              nextProgress = snap.characterProgress && typeof snap.characterProgress === 'object' ? clone(snap.characterProgress) : {};
              rolledBack = true;
            }
          }
          if (Number.isInteger(earliestRemoved.startIndex) && earliestRemoved.startIndex < nextStartFloor) {
            nextStartFloor = earliestRemoved.startIndex;
          }
        }

        await save({
          ...data,
          manualPlan: nextPlan,
          batches: keptSaved,
          profiles: nextProfiles,
          characterProgress: nextProgress,
          startFloor: nextStartFloor,
          paused: true,
        }, bound);

        for (const b of removedSaved) {
          if (b.batchSnapshotId) await dropSnapshot(bound, b.batchSnapshotId);
        }
        for (const snapId of removedCandidateSnaps) {
          await dropSnapshot(bound, snapId);
        }
      });
      view = {
        ...view,
        status: 'paused',
        message: `已删除 ${deletedCount} 个动态人设批次${rolledBack ? '并回滚至该批前状态' : ''}；自动接续已暂停`,
      };
      emit();
      return { status: 'deleted', count: deletedCount, rolledBack, message: view.message };
    }

    if (action === 'retry') {
      const candMatches = (data.manualPlan?.items ?? []).filter(it => keySet.has(batchKeyOf(it, true)));
      const savedMatches = data.batches.filter(b => keySet.has(batchKeyOf(b, false)));
      if (candMatches.length && data.manualPlan) {
        await transact(() => save({
          ...data,
          manualPlan: {
            ...data.manualPlan,
            status: 'paused',
            items: data.manualPlan.items.map(it => (keySet.has(batchKeyOf(it, true)) ? { ...it, status: 'pending', error: null } : it)),
          },
        }, bound));
        return resumeManual();
      }
      if (!savedMatches.length) throw new Error('未找到可重试的批次');
      const ordered = [...savedMatches].sort((a, b) => (a.startIndex ?? 0) - (b.startIndex ?? 0));
      for (const b of ordered) {
        await runFloorBatch(b, { bound, skipCompletedInBatch: true });
      }
      return { status: 'saved', count: ordered.length, message: `已重试完成 ${ordered.length} 个人设批次` };
    }

    if (action === 'regenerate') {
      const targets = [
        ...(data.manualPlan?.items ?? []).filter(it => keySet.has(batchKeyOf(it, true))),
        ...data.batches.filter(b => keySet.has(batchKeyOf(b, false))),
      ].sort((a, b) => (a.startIndex ?? 0) - (b.startIndex ?? 0));
      if (!targets.length) throw new Error('请选择要重新生成的批次');

      // Roll back to before the earliest regenerated batch so batch 1 -> batch 2 chains cleanly!
      const earliest = targets[0];
      if (earliest.batchSnapshotId) {
        const snap = await bound.read(earliest.batchSnapshotId, null);
        check(bound);
        if (snap && Array.isArray(snap.profiles)) {
          await transact(async () => {
            check(bound);
            const manualNow = data.profiles.filter(p => p.manual && !p.deleted);
            const restoredProfiles = [
              ...snap.profiles.filter(p => !manualNow.some(m => m.id === p.id)),
              ...manualNow,
            ].map(p => applyPersonaCasting(p, data.castingOverrides));
            await save({
              ...data,
              profiles: restoredProfiles,
              characterProgress: snap.characterProgress && typeof snap.characterProgress === 'object' ? clone(snap.characterProgress) : {},
            }, bound);
          });
        }
      }

      // Build sequential floor-batch queue from selected ranges
      const uniqueRanges = [];
      const seenRange = new Set();
      for (const t of targets) {
        const rk = `${t.startIndex}-${t.endIndex}`;
        if (seenRange.has(rk)) continue;
        seenRange.add(rk);
        uniqueRanges.push({
          id: makeId('p2-plan-item'),
          kind: 'floor_batch',
          startIndex: t.startIndex,
          endIndex: t.endIndex,
          characters: t.explicitCharacters && Array.isArray(t.characters) ? t.characters : [],
          explicitCharacters: Boolean(t.explicitCharacters && Array.isArray(t.characters) && t.characters.length),
          status: 'pending',
          characterResults: [],
        });
      }
      const regenPlan = {
        id: makeId('p2-manual'),
        kind: 'floor_batches',
        status: 'paused',
        startIndex: uniqueRanges[0].startIndex,
        endIndex: uniqueRanges.at(-1).endIndex,
        handoff: false,
        items: uniqueRanges,
        message: `按顺序重新生成 ${uniqueRanges.length} 个楼层人设批次`,
      };
      await transact(() => save({ ...data, manualPlan: regenPlan }, bound));
      return resumeManual();
    }

    throw new Error(`不支持的批次操作：${action}`);
  }

  async function pauseManual() {
    const bound = currentWorkspace;
    stop();
    if (!disposed && bound?.isCurrent()) {
      await transact(() => save({
        ...data,
        paused: true,
        ...(data.manualPlan ? { manualPlan: { ...data.manualPlan, status: 'paused' } } : {}),
      }, bound));
    }
  }

  async function discardManual() {
    check();
    if (job) throw new Error('请先停止正在运行的任务');
    const bound = currentWorkspace;
    await transact(async () => {
      check(bound);
      const staleSnaps = (data.manualPlan?.items ?? []).map(it => it.batchSnapshotId).filter(Boolean);
      await save({ ...data, manualPlan: null }, bound);
      for (const snapId of staleSnaps) await dropSnapshot(bound, snapId);
    });
    return { message: '已清除待执行深雕队列，已完成的角色 YAML 保留' };
  }

  async function pause() {
    const bound = currentWorkspace;
    stop({ preserveManual: disposed });
    if (!disposed && bound?.isCurrent()) {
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

  async function setEntryShield(addr, shielded) {
    check();
    const current = new Set(data.unshieldedAddrs ?? []);
    if (shielded) current.delete(addr);
    else current.add(addr);
    await transact(() => save({ ...data, unshieldedAddrs: [...current] }));
    return { addr, shielded: Boolean(shielded) };
  }

  async function toggleGlobalLock(id, locked) {
    check();
    const target = data.profiles.find(p => p.id === id && !p.deleted);
    if (!target) throw new Error('人物档案不存在');
    await transact(() => save({
      ...data,
      profiles: data.profiles.map(p => (p.id === id ? { ...p, lockGlobal: Boolean(locked) } : p)),
    }));
    return { id, lockGlobal: Boolean(locked) };
  }

  // Casting & Auto-Role Persistence (preserving 100% v2.1.6 connectivity!)
  async function setCasting(name, patch) {
    const live = getWorkspace();
    if (!disposed && live?.isCurrent() && (!ready || currentWorkspace !== live)) {
      await load({ savedOnly: true });
    }
    check();
    const bound = currentWorkspace;
    name = String(name ?? '').trim();
    personaAliases([name]);
    if (!name) throw new Error('请选择人物');
    const applyPatch = () => {
      const identity = personaIdentity({ previous: data.profiles, dictionary: dictionary(), aliases: settings().aliases });
      const resolvedName = identity.resolve(name)?.name ?? name;
      const prior = data.castingOverrides?.[foldName(resolvedName)] ?? data.profiles.find(p => foldName(p.name) === foldName(resolvedName))?.casting;
      const casting = editPersonaCasting(prior, patch);
      const castingOverrides = rememberPersonaCasting(data.castingOverrides, { name: resolvedName, casting });
      return { ...data, castingOverrides, profiles: data.profiles.map(p => applyPersonaCasting(p, castingOverrides)) };
    };
    data = applyPatch();
    emit();
    await transact(async () => {
      check(bound);
      const next = applyPatch();
      await save(next, bound);
    });
  }

  async function syncAutoCastings({ cards: incomingCards = [], dictionary: dictOverride = null, playerName: incomingPlayer = '' } = {}) {
    if (disposed) return;
    const live = getWorkspace();
    if (!live?.isCurrent()) return;
    if (!ready || currentWorkspace !== live) {
      try { await load({ savedOnly: true }); } catch { return; }
    }
    if (disposed || !ready || !currentWorkspace?.isCurrent()) return;
    const bound = currentWorkspace;
    const roleMap = analyzeCharacterAutoRoles(incomingCards, {
      dictionary: dictOverride ?? dictionary(),
      castingOverrides: data.castingOverrides,
      playerName: incomingPlayer || playerName(),
    });
    const nextAuto = {};
    for (const [k, info] of roleMap.entries()) {
      if (info.manualLocked) continue;
      nextAuto[k] = { name: info.name, role: info.role, weight: info.weight, latestFloor: info.latestFloor };
    }
    if (stableStringify(data.autoCastings ?? {}) === stableStringify(nextAuto)) return;
    data = { ...data, autoCastings: nextAuto };
    emit();
    await transact(async () => {
      if (disposed || bound !== currentWorkspace || !bound?.isCurrent()) return;
      await save({ ...data, autoCastings: nextAuto }, bound);
      // Newly positioned resident characters pick up their canon YAML (0 API).
      const wb = worldbook.getClassification?.();
      if (wb && settings().dynamicPersonaEnabled) await adoptCanonFromWorld(wb, bound);
    });
  }

  async function setDirectives(name, lines) {
    const live = getWorkspace();
    if (!disposed && live?.isCurrent() && (!ready || currentWorkspace !== live)) {
      await load({ savedOnly: true });
    }
    check();
    const bound = currentWorkspace;
    const normalized = normalizeUserDirectives(lines);
    const cleanName = String(name ?? '').trim();
    if (!cleanName) throw new Error('请选择人物');
    await transact(async () => {
      check(bound);
      const identity = personaIdentity({ previous: data.profiles, dictionary: dictionary(), aliases: settings().aliases });
      const canon = identity.resolve(cleanName)?.name ?? cleanName;
      await save({ ...data, directiveOverrides: { ...data.directiveOverrides, [foldName(canon)]: normalized } }, bound);
    });
  }

  async function edit(id, patch = {}) {
    check();
    const bound = currentWorkspace;
    await transact(async () => {
      check(bound);
      const old = data.profiles.find(p => p.id === id);
      if (!old) throw new Error('人物档案不存在');
      if (patch.text !== undefined && (typeof patch.text !== 'string' || !patch.text.trim() || UNSAFE_RE.test(patch.text))) {
        throw new Error('请输入有效的人物 YAML 文本，不要写入脚本代码');
      }
      const nextName = Object.hasOwn(patch, 'name') ? String(patch.name ?? '').trim() : old.name;
      if (!nextName || UNSAFE_RE.test(nextName)) throw new Error('请填写实际人物姓名');
      const nextKey = foldName(nextName);
      const versionId = makeId('persona-v2-edit');
      await bound.write(versionId, { kind: 'persona2-edit', profiles: [clone(old)] });
      check(bound);

      let nextYaml = old.yaml;
      let nextText = old.text;
      if (patch.text !== undefined) {
        nextText = patch.text.trim();
        const reparsed = parsePersona2Yaml(nextText);
        if (reparsed && reparsed.status !== 'unchanged') {
          nextYaml = reparsed;
          nextText = renderFullPersonaYaml(reparsed);
        }
      }
      const aliases = Object.hasOwn(patch, 'aliases')
        ? personaAliases(patch.aliases).filter(a => foldName(a) !== nextKey)
        : old.aliases ?? [];

      let directiveOverrides = { ...data.directiveOverrides };
      let castingOverrides = { ...data.castingOverrides };
      if (nextName !== old.name) {
        const oldKey = foldName(old.name);
        if (directiveOverrides[oldKey]) directiveOverrides[nextKey] = clone(directiveOverrides[oldKey]);
        if (castingOverrides[oldKey]) castingOverrides[nextKey] = clone(castingOverrides[oldKey]);
      }
      if (Object.hasOwn(patch, 'userDirectives')) {
        directiveOverrides[nextKey] = normalizeUserDirectives(patch.userDirectives);
      }

      const updated = {
        ...old,
        name: nextName,
        aliases,
        yaml: nextYaml,
        text: nextText,
        ...(Object.hasOwn(patch, 'locked') ? { locked: Boolean(patch.locked) } : {}),
        ...(Object.hasOwn(patch, 'lockGlobal') ? { lockGlobal: Boolean(patch.lockGlobal) } : {}),
        ...(Object.hasOwn(patch, 'lockBackground') ? { lockBackground: Boolean(patch.lockBackground) } : {}),
        ...(Object.hasOwn(patch, 'deleted') ? { deleted: Boolean(patch.deleted) } : {}),
        ...(patch.casting ? { casting: editPersonaCasting(old.casting, patch.casting) } : {}),
        versionId,
        manual: patch.text !== undefined ? true : old.manual,
        updatedAt: now(),
      };
      if (patch.casting) castingOverrides = rememberPersonaCasting(castingOverrides, updated);
      await save({
        ...data,
        directiveOverrides,
        castingOverrides,
        profiles: data.profiles.map(p => (p.id === id ? updated : p)),
      }, bound);
      await dropSnapshot(bound, old.versionId);
    });
  }

  async function add(name, text) {
    check();
    const bound = currentWorkspace;
    name = String(name ?? '').trim();
    const rawText = text === undefined ? '' : String(text).trim();
    if (!name || UNSAFE_RE.test(name) || UNSAFE_RE.test(rawText)) throw new Error('请填写合法的人物姓名与内容');
    const key = foldName(name);
    if (data.profiles.some(p => !p.deleted && foldName(p.name) === key)) {
      throw new Error('已有该角色的档案，请直接修改');
    }
    const parsed = rawText ? parsePersona2Yaml(rawText) : null;
    const defaultYaml = parsed && parsed.status !== 'unchanged'
      ? parsed
      : {
          character_profile: { basic: { name }, ...(rawText ? { core_traits: { 外在底色: rawText } } : {}) },
          expression_guide: {},
          canon_analysis: null,
          target_attitudes: [],
        };
    const through = await historyTail().catch(() => 0);
    check(bound);
    const id = sha256(['persona2', key]).slice(0, 24);
    await transact(() => save({
      ...data,
      profiles: [
        ...data.profiles.filter(p => p.id !== id),
        applyPersonaCasting({
          id,
          name,
          characterId: sha256(['persona-character', key]).slice(0, 24),
          aliases: [],
          tier: 'T2',
          yaml: defaultYaml,
          text: renderFullPersonaYaml(defaultYaml),
          bindings: [],
          adoptedFromCanon: false,
          lockBackground: false,
          lockGlobal: false,
          locked: false,
          manual: true,
          through,
          updatedAt: now(),
        }, data.castingOverrides),
      ],
    }, bound));
  }

  async function merge(sourceId, targetId) {
    check();
    if (!sourceId || !targetId || sourceId === targetId) throw new Error('请选择两个不同的人物档案');
    const bound = currentWorkspace;
    const source = data.profiles.find(p => p.id === sourceId && !p.deleted);
    const target = data.profiles.find(p => p.id === targetId && !p.deleted);
    if (!source || !target) throw new Error('人物档案不存在或已删除');
    const versionId = makeId('persona-v2-merge');
    await transact(async () => {
      check(bound);
      await bound.write(versionId, { kind: 'persona2-merge', profiles: [clone(target), clone(source)] });
      check(bound);
      const mergedYaml = mergePersonaYamlPatch(target.yaml, source.yaml, { dictionary: dictionary(), tier: target.tier ?? 'T2' });
      const aliases = [...new Set([...(target.aliases ?? []), source.name, ...(source.aliases ?? [])])].filter(a => foldName(a) !== foldName(target.name));
      const merged = {
        ...target,
        aliases,
        yaml: mergedYaml,
        text: renderFullPersonaYaml(mergedYaml),
        bindings: [...(target.bindings ?? []), ...(source.bindings ?? [])],
        through: Math.max(target.through ?? 0, source.through ?? 0),
        versionId,
        evolvedAt: now(),
        updatedAt: now(),
      };
      await save({
        ...data,
        profiles: data.profiles.map(p => (p.id === targetId ? merged : p.id === sourceId ? { ...p, deleted: true, versionId } : p)),
      }, bound);
      await dropSnapshot(bound, target.versionId);
      await dropSnapshot(bound, source.versionId);
    });
    return { status: 'merged', sourceId, targetId };
  }

  async function bind(name, targetId) {
    check();
    const alias = String(name ?? '').trim();
    const target = data.profiles.find(p => p.id === targetId && !p.deleted);
    if (!alias || !target) throw new Error('称呼或目标档案无效');
    const source = data.profiles.find(p => p.id !== targetId && !p.deleted && foldName(p.name) === foldName(alias));
    if (source) return merge(source.id, targetId);
    await edit(targetId, { aliases: [...(target.aliases ?? []), alias] });
    return { status: 'bound', alias, targetId, merged: false };
  }

  async function undo(id) {
    check();
    const bound = currentWorkspace;
    await transact(async () => {
      check(bound);
      const p = data.profiles.find(row => row.id === id);
      if (!p?.versionId) throw new Error('没有可恢复的上一版本快照');
      const snap = await bound.read(p.versionId, null);
      check(bound);
      // A missing snapshot must never be read as "profile did not exist" (that would delete it).
      if (!snap || !Array.isArray(snap.profiles)) throw new Error('上一版本快照已不可用，当前档案保持不变');
      const old = snap.profiles.find(row => row.id === id);
      const usedVersionId = p.versionId;
      await save({
        ...data,
        // Older snapshots are not kept, so the restored row has no further undo step.
        profiles: old ? data.profiles.map(row => (row.id === id ? { ...old, versionId: null } : row)) : data.profiles.filter(row => row.id !== id),
      }, bound);
      await dropSnapshot(bound, usedVersionId);
    });
  }

  async function deleteProfiles(requests, { checkRelated = () => {}, commitRelated = async () => {} } = {}) {
    check();
    const bound = currentWorkspace;
    const validate = () => {
      check(bound);
      if (job) throw Object.assign(new Error('人物任务正在运行'), { code: 'OPERATION_FAILED', details: { reason: 'person_delete_busy' } });
      const visible = publicData().profiles;
      for (const row of requests) {
        const profile = visible.find(p => p.id === row?.id && !p.deleted);
        if (!profile || sha256(profile) !== row.expected) {
          throw Object.assign(new Error('人物档案已变化，请刷新后重试'), { code: 'OPERATION_FAILED', details: { reason: 'person_delete_stale' } });
        }
      }
      checkRelated();
    };
    await transact(async () => {
      validate();
      const ids = new Set(requests.map(r => r.id));
      const versionId = makeId('persona-v2-delete');
      const previous = data.profiles.filter(p => ids.has(p.id));
      await bound.write(versionId, { kind: 'persona2-delete', profiles: clone(previous) });
      validate();
      await commitRelated();
      check(bound);
      await save({
        ...data,
        profiles: data.profiles.map(p => (ids.has(p.id) ? { ...p, deleted: true, locked: true, versionId } : p)),
      }, bound);
      for (const p of previous) await dropSnapshot(bound, p.versionId);
    });
  }

  async function syncMirror(cardName, bound = currentWorkspace) {
    return transact(async () => {
      check(bound);
      const name = cardName ?? view.worldbook?.cardName ?? '当前角色卡';
      const active = currentPersonaProfiles(data.profiles);
      const mirror = await worldbook.mirror(bound.scope, active, name);
      check(bound);
      await save({ ...data, mirror }, bound);
      return mirror;
    });
  }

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
      return new RegExp(`(?:character_profile|character_info|人物档案|角色档案|\\[人物\\]|【人物】)[\\s\\S]{0,260}(?:\\bname|姓名|角色名)\\s*[:：]\\s*["']?${escName}(?![\\u4e00-\\u9fffA-Za-z0-9])`, 'u').test(promptText);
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
      playerSpeaker: playerSpeaker || playerName(),
      replacedWorldbookIds,
      canonPresent,
      isPristine: isPristineCanonProfile,
      maxOnStage: 3,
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
  const noopAsync = async () => ({ status: 'retired', message: '旧版 1.x 功能已随动态人设 2.0 架构重构下线' });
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
