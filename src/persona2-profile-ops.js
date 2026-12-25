/**
 * Memo Persona 2.0 — Batch Management, Casting/Directives Persistence, and Profile CRUD/Snapshot Operations.
 */

import { clone, sha256, stableStringify, makeId } from './utils.js';
import { personaIdentity, personaAliases, foldName } from './persona-identity.js';
import { editPersonaCasting, rememberPersonaCasting, applyPersonaCasting } from './persona-casting.js';
import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';
import { personaValidationError } from './persona-validation.js';
import {
  parsePersona2Yaml,
  renderFullPersonaYaml,
  mergePersonaYamlPatch,
} from './persona2-yaml.js';
import {
  UNSAFE_RE,
  personaRowId,
  normalizeUserDirectives,
  personaBatchKey,
} from './persona2-worldbook-sync.js';

export function createPersonaProfileOps(ctx) {
  const {
    state,
    settings,
    getWorkspace,
    historyTail,
    worldbook,
    dictionary,
    playerName,
    now,
    load,
    check,
    transact,
    save,
    dropSnapshot,
    emit,
    publicData,
    resumeManual,
    adoptCanonFromWorld,
  } = ctx;

  /**
   * Unified Memory-style batch management: `delete` | `retry` | `regenerate`
   * Works seamlessly across manualPlan items (both floor batches & legacy v2.2.2 char items) and saved data.batches!
   */
  function batchKeyOf(row, isCandidate = false) {
    return personaBatchKey(row, isCandidate);
  }

  async function manageBatches(keys = [], action = 'delete') {
    check();
    if (state.job || state.manualOwner) throw new Error('请先停止正在运行的人设任务，再管理批次');
    const bound = state.currentWorkspace;
    const keySet = new Set((Array.isArray(keys) ? keys : [keys]).map(String).filter(Boolean));
    if (!keySet.size) throw new Error('请先选择要操作的批次');

    if (action === 'delete') {
      let deletedCount = 0;
      let rolledBack = false;
      await transact(async () => {
        check(bound);
        let nextPlan = state.data.manualPlan ? clone(state.data.manualPlan) : null;
        const removedCandidateSnaps = [];
        if (nextPlan && Array.isArray(nextPlan.items)) {
          const before = nextPlan.items.length;
          for (const it of nextPlan.items) {
            if (keySet.has(batchKeyOf(it, true)) && it.batchSnapshotId) removedCandidateSnaps.push(it.batchSnapshotId);
          }
          nextPlan.items = nextPlan.items.filter(it => !keySet.has(batchKeyOf(it, true)));
          deletedCount += before - nextPlan.items.length;
          if (!nextPlan.items.length) nextPlan = null;
          else if (!nextPlan.items.some(it => ['interrupted', 'queued', 'pending', 'failed', 'running'].includes(it.status))) nextPlan = null;
        }

        const removedSaved = state.data.batches.filter(b => keySet.has(batchKeyOf(b, false)));
        const keptSaved = state.data.batches.filter(b => !keySet.has(batchKeyOf(b, false)));
        deletedCount += removedSaved.length;

        let nextProfiles = state.data.profiles;
        let nextProgress = state.data.characterProgress;
        let nextStartFloor = state.data.startFloor;

        if (removedSaved.length) {
          const earliestRemoved = [...removedSaved].sort((a, b) => (a.startIndex ?? 0) - (b.startIndex ?? 0))[0];
          const isTailDelete = keptSaved.every(b => (b.endIndex ?? -1) < (earliestRemoved.startIndex ?? 0));
          if (isTailDelete && earliestRemoved.batchSnapshotId) {
            const snap = await bound.read(earliestRemoved.batchSnapshotId, null);
            check(bound);
            if (snap && Array.isArray(snap.profiles)) {
              // Preserve hand-edited manual profiles & user locks when rolling back
              const manualNow = state.data.profiles.filter(p => p.manual && !p.deleted);
              nextProfiles = [
                ...snap.profiles.filter(p => !manualNow.some(m => m.id === p.id)),
                ...manualNow,
              ].map(p => applyPersonaCasting(p, state.data.castingOverrides));
              nextProgress = snap.characterProgress && typeof snap.characterProgress === 'object' ? clone(snap.characterProgress) : {};
              rolledBack = true;
            }
          }
          if (Number.isInteger(earliestRemoved.startIndex) && earliestRemoved.startIndex < nextStartFloor) {
            nextStartFloor = earliestRemoved.startIndex;
          }
        }

        await save({
          ...state.data,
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
      state.view = {
        ...state.view,
        status: 'paused',
        message: `已删除 ${deletedCount} 个动态人设批次${rolledBack ? '并回滚至该批前状态' : ''}；自动接续已暂停`,
      };
      emit();
      return { status: 'deleted', count: deletedCount, rolledBack, message: state.view.message };
    }

    if (action === 'retry' || action === 'regenerate') {
      const previous = state.data.manualPlan;
      const items = [...(previous?.items ?? [])];
      const selectedIds = [];
      const targets = [
        ...items.filter(it => keySet.has(batchKeyOf(it, true))),
        ...state.data.batches.filter(b => keySet.has(batchKeyOf(b, false))),
      ].sort((a,b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex);
      if (!targets.length) throw new Error('批次已变化，请重新选择');
      for (const source of targets) {
        if (action === 'retry' && ['saved','skipped'].includes(source.status)) continue;
        const i = items.findIndex(it => it.id === source.id ||
          (it.startIndex === source.startIndex && it.endIndex === source.endIndex && it.name === source.name));
        const retry = action === 'retry';
        const row = {
          ...source, id: source.id ?? makeId('p2-plan-item'), kind: source.kind ?? 'floor_batch',
          status: 'queued', error: null,
          characters: retry || source.explicitCharacters ? source.characters : [],
          characterResults: retry ? source.characterResults ?? [] : [],
          batchSnapshotId: retry ? source.batchSnapshotId : null,
        };
        if (i < 0) items.push(row);
        else items[i] = row;
        selectedIds.push(row.id);
      }
      if (!selectedIds.length) return { status: 'saved', count: 0 };
      items.sort((a,b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex);
      const manualPlan = {
        id: makeId('p2-manual'), kind: 'floor_batches', handoff: false,
        startIndex: items[0].startIndex, endIndex: items.at(-1).endIndex,
        ...previous, status: 'paused', selectedIds, items,
      };
      await transact(() => save({ ...state.data, manualPlan }, bound));
      return resumeManual({ selectedIds });
    }

    throw new Error(`不支持的批次操作：${action}`);
  }

  async function setEntryShield(addr, shielded) {
    check();
    const current = new Set(state.data.unshieldedAddrs ?? []);
    if (shielded) current.delete(addr);
    else current.add(addr);
    await transact(() => save({ ...state.data, unshieldedAddrs: [...current] }));
    return { addr, shielded: Boolean(shielded) };
  }

  async function toggleGlobalLock(id, locked) {
    check();
    const target = state.data.profiles.find(p => p.id === id && !p.deleted);
    if (!target) throw new Error('人物档案不存在');
    await transact(() => save({
      ...state.data,
      profiles: state.data.profiles.map(p => (p.id === id ? { ...p, lockGlobal: Boolean(locked) } : p)),
    }));
    return { id, lockGlobal: Boolean(locked) };
  }

  // Casting & Auto-Role Persistence (preserving 100% v2.1.6 connectivity!)
  async function setCasting(name, patch) {
    const live = getWorkspace();
    if (!state.disposed && live?.isCurrent() && (!state.ready || state.currentWorkspace !== live)) {
      await load({ savedOnly: true });
    }
    check();
    const bound = state.currentWorkspace;
    name = String(name ?? '').trim();
    personaAliases([name]);
    if (!name) throw new Error('请选择人物');
    const applyPatch = () => {
      const identity = personaIdentity({ previous: state.data.profiles, dictionary: dictionary(), aliases: settings().aliases });
      const resolvedName = identity.resolve(name)?.name ?? name;
      const prior = state.data.castingOverrides?.[foldName(resolvedName)] ?? state.data.profiles.find(p => foldName(p.name) === foldName(resolvedName))?.casting;
      const casting = editPersonaCasting(prior, patch);
      const castingOverrides = rememberPersonaCasting(state.data.castingOverrides, { name: resolvedName, casting });
      return { ...state.data, castingOverrides, profiles: state.data.profiles.map(p => applyPersonaCasting(p, castingOverrides)) };
    };
    state.data = applyPatch();
    emit();
    await transact(async () => {
      check(bound);
      const next = applyPatch();
      await save(next, bound);
    });
  }

  async function syncAutoCastings({ cards: incomingCards = [], dictionary: dictOverride = null, playerName: incomingPlayer = '' } = {}) {
    if (state.disposed) return;
    const live = getWorkspace();
    if (!live?.isCurrent()) return;
    if (!state.ready || state.currentWorkspace !== live) {
      try { await load({ savedOnly: true }); } catch { return; }
    }
    if (state.disposed || !state.ready || !state.currentWorkspace?.isCurrent()) return;
    const bound = state.currentWorkspace;
    const roleMap = analyzeCharacterAutoRoles(incomingCards, {
      dictionary: dictOverride ?? dictionary(),
      castingOverrides: state.data.castingOverrides,
      playerName: incomingPlayer || playerName(),
    });
    const nextAuto = {};
    for (const [k, info] of roleMap.entries()) {
      if (info.manualLocked) continue;
      nextAuto[k] = { name: info.name, role: info.role, weight: info.weight, latestFloor: info.latestFloor };
    }
    if (stableStringify(state.data.autoCastings ?? {}) === stableStringify(nextAuto)) return;
    state.data = { ...state.data, autoCastings: nextAuto };
    emit();
    await transact(async () => {
      if (state.disposed || bound !== state.currentWorkspace || !bound?.isCurrent()) return;
      await save({ ...state.data, autoCastings: nextAuto }, bound);
      // Newly positioned resident characters pick up their canon YAML (0 API).
      const wb = worldbook.getClassification?.();
      if (wb && settings().dynamicPersonaEnabled) await adoptCanonFromWorld(wb, bound);
    });
  }

  async function setDirectives(name, lines) {
    const live = getWorkspace();
    if (!state.disposed && live?.isCurrent() && (!state.ready || state.currentWorkspace !== live)) {
      await load({ savedOnly: true });
    }
    check();
    const bound = state.currentWorkspace;
    const normalized = normalizeUserDirectives(lines);
    const cleanName = String(name ?? '').trim();
    if (!cleanName) throw new Error('请选择人物');
    await transact(async () => {
      check(bound);
      const identity = personaIdentity({ previous: state.data.profiles, dictionary: dictionary(), aliases: settings().aliases });
      const canon = identity.resolve(cleanName)?.name ?? cleanName;
      await save({ ...state.data, directiveOverrides: { ...state.data.directiveOverrides, [foldName(canon)]: normalized } }, bound);
    });
  }

  async function edit(id, patch = {}) {
    check();
    const bound = state.currentWorkspace;
    await transact(async () => {
      check(bound);
      const old = state.data.profiles.find(p => p.id === id);
      if (!old) throw new Error('人物档案不存在');
      if (patch.text !== undefined && (typeof patch.text !== 'string' || !patch.text.trim() || UNSAFE_RE.test(patch.text))) {
        throw new Error('请输入有效的人物 YAML 文本，不要写入脚本代码');
      }
      const nextName = Object.hasOwn(patch, 'name') ? String(patch.name ?? '').trim() : old.name;
      if (!nextName || UNSAFE_RE.test(nextName)) throw new Error('请填写实际人物姓名');
      const nextKey = foldName(nextName);
      if (state.data.profiles.some(p => !p.deleted && p.id !== id && foldName(p.name) === nextKey)) {
        throw personaValidationError('duplicate_profile', { character: nextName });
      }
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

      let directiveOverrides = { ...state.data.directiveOverrides };
      let castingOverrides = { ...state.data.castingOverrides };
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
        ...state.data,
        directiveOverrides,
        castingOverrides,
        profiles: state.data.profiles.map(p => (p.id === id ? updated : p)),
      }, bound);
      await dropSnapshot(bound, old.versionId);
    });
  }

  async function add(name, text) {
    check();
    const bound = state.currentWorkspace;
    name = String(name ?? '').trim();
    const rawText = text === undefined ? '' : String(text).trim();
    if (!name || UNSAFE_RE.test(name) || UNSAFE_RE.test(rawText)) throw new Error('请填写合法的人物姓名与内容');
    const key = foldName(name);
    if (state.data.profiles.some(p => !p.deleted && foldName(p.name) === key)) {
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
    await transact(() => {
      check(bound);
      if (state.data.profiles.some(p => !p.deleted && foldName(p.name) === key)) {
        throw personaValidationError('duplicate_profile', { character: name });
      }
      const id = personaRowId(state.data.profiles, key);
      return save({
      ...state.data,
      profiles: [
        ...state.data.profiles.filter(p => p.id !== id),
        applyPersonaCasting({
          id,
          name,
          characterId: personaRowId(state.data.profiles, key, 'characterId'),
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
        }, state.data.castingOverrides),
      ],
      }, bound);
    });
  }

  async function merge(sourceId, targetId) {
    check();
    if (!sourceId || !targetId || sourceId === targetId) throw new Error('请选择两个不同的人物档案');
    const bound = state.currentWorkspace;
    const source = state.data.profiles.find(p => p.id === sourceId && !p.deleted);
    const target = state.data.profiles.find(p => p.id === targetId && !p.deleted);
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
        ...state.data,
        profiles: state.data.profiles.map(p => (p.id === targetId ? merged : p.id === sourceId ? { ...p, deleted: true, versionId } : p)),
      }, bound);
      await dropSnapshot(bound, target.versionId);
      await dropSnapshot(bound, source.versionId);
    });
    return { status: 'merged', sourceId, targetId };
  }

  async function bind(name, targetId) {
    check();
    const alias = String(name ?? '').trim();
    const target = state.data.profiles.find(p => p.id === targetId && !p.deleted);
    if (!alias || !target) throw new Error('称呼或目标档案无效');
    const source = state.data.profiles.find(p => p.id !== targetId && !p.deleted && foldName(p.name) === foldName(alias));
    if (source) return merge(source.id, targetId);
    await edit(targetId, { aliases: [...(target.aliases ?? []), alias] });
    return { status: 'bound', alias, targetId, merged: false };
  }

  async function undo(id) {
    check();
    const bound = state.currentWorkspace;
    await transact(async () => {
      check(bound);
      const p = state.data.profiles.find(row => row.id === id);
      if (!p?.versionId) throw new Error('没有可恢复的上一版本快照');
      const snap = await bound.read(p.versionId, null);
      check(bound);
      // A missing snapshot must never be read as "profile did not exist" (that would delete it).
      if (!snap || !Array.isArray(snap.profiles)) throw new Error('上一版本快照已不可用，当前档案保持不变');
      const old = snap.profiles.find(row => row.id === id);
      const usedVersionId = p.versionId;
      await save({
        ...state.data,
        // Older snapshots are not kept, so the restored row has no further undo step.
        profiles: old ? state.data.profiles.map(row => (row.id === id ? { ...old, versionId: null } : row)) : state.data.profiles.filter(row => row.id !== id),
      }, bound);
      await dropSnapshot(bound, usedVersionId);
    });
  }

  async function deleteProfiles(requests, { checkRelated = () => {}, commitRelated = async () => {} } = {}) {
    check();
    const bound = state.currentWorkspace;
    const validate = () => {
      check(bound);
      if (state.job || state.manualOwner) throw Object.assign(new Error('人物任务正在运行'), { code: 'OPERATION_FAILED', details: { reason: 'person_delete_busy' } });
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
      const previous = state.data.profiles.filter(p => ids.has(p.id));
      await bound.write(versionId, { kind: 'persona2-delete', profiles: clone(previous) });
      validate();
      await commitRelated();
      check(bound);
      await save({
        ...state.data,
        profiles: state.data.profiles.map(p => (ids.has(p.id) ? { ...p, deleted: true, locked: true, versionId } : p)),
      }, bound);
      for (const p of previous) await dropSnapshot(bound, p.versionId);
    });
  }

  return {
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
  };
}
