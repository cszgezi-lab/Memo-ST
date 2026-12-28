/**
 * Memo Persona 2.0 — Stateless Shared Helpers & Worldbook Zero-API Canon Sync.
 */

import { clone, sha256, stableStringify } from './utils.js';
import { foldName } from './persona-identity.js';
import { applyPersonaCasting } from './persona-casting.js';
import {
  renderFullPersonaYaml,
  capturePersonaBaselineCounts,
  roleTierForWeight,
} from './persona2-yaml.js';
import { memo2ResponseContent } from './summary-armor.js';
import { auditAndCleanPersonaYaml } from './persona2-craft-gate.js';
import { PERSONA_SOURCE_REASONS } from './persona2-worldbook.js';

export const UNSAFE_RE = /\[\[(?:SHIYI|MEMO_(?:TT|ST))_PERSONA:|<%|%>|<\/?script\b|\{\{(?!\s*(?:user|char)\s*\}\})|@@/i;

export function isReplyTruncated(reply, rawText) {
  const reason = String(reply?.choices?.[0]?.finish_reason ?? reply?.candidates?.[0]?.finishReason ?? '').trim().toLowerCase();
  const text = String(rawText ?? '').trim();
  const fences = text.match(/^[ \t]*\x60{3}(?:ya?ml)?[ \t]*\r?$/gim) ?? [];
  const lines = text.split(/\r?\n/).filter(l => !/^\s*(?:#.*|\x60{3}(?:ya?ml)?|---|\.\.\.)?\s*$/i.test(l));
  const last = lines.at(-1)?.trim() ?? '';
  const scalar = last.replace(/^(?:-\s+)?[^:\n]+:\s*|^-\s+/, '');
  const dangling = !last || /^(?:-\s*)?(?:[^:\n]+:\s*)?(?:[-|>][+-]?)?(?:\s+#.*)?$/.test(last) ||
    /[,\\，、\uFFFD]$/u.test(last) ||
    (/^["']/.test(scalar) && (scalar.length < 2 || !scalar.endsWith(scalar[0]))) ||
    (/^\[/.test(scalar) && !scalar.endsWith(']')) || (/^\{/.test(scalar) && !scalar.endsWith('}')) ||
    (/^(?:-\s+)?(?:name|target|status|characters|character_profile|expression_guide|target_attitudes|boundaries)\s*$/i.test(last)) ||
    (/^-\s+target:\s*\S+$/i.test(last)) ||
    (!/^(?:-\s+|.*:)/.test(last) && !lines.some(l => /:\s*[|>][+-]?\s*$/.test(l)));
  const truncated = fences.length % 2 !== 0 || dangling || ['length', 'max_tokens', 'max_output_tokens', 'truncated', 'abort'].includes(reason);
  return { truncated, finishReason: dangling ? 'incomplete_yaml' : fences.length % 2 ? 'unclosed_fence' : reason };
}

export function personaInput(config) {
  return Math.max(1000, Number(config.dynamicPersonaInputUnits) || 24000);
}

export function referenceCap(config, count, clips, compact = false) {
  const share = personaInput(config) / count;
  const used = clips.reduce((n, clip) => n + clip.length + 2, 0);
  return Math.floor(Math.max(share * 0.18, Math.min(share * (compact ? 0.35 : 0.7), share * 0.9 - used)));
}

export function personaRowId(profiles, key, field = 'id') {
  const seed = field === 'id' ? 'persona2' : 'persona-character';
  let id = sha256([seed, key]).slice(0, 24);
  for (let i = 1; profiles.some(p => p[field] === id && foldName(p.name) !== key); i++) {
    id = sha256([seed, key, i]).slice(0, 24);
  }
  return id;
}

export function verifyPersonaSnapshot(profiles, before, key, id) {
  const current = profiles.find(p => !p.deleted && (p.id === id || foldName(p.name) === key));
  if (!before && !current) return;
  if (before && current && before.id === current.id && before.updatedAt === current.updatedAt && before.versionId === current.versionId && !current.locked) return;
  throw Object.assign(new Error('persona_edit_conflict'), { code: 'OPERATION_FAILED', details: { reason: 'persona_edit_conflict', modelRequested: true } });
}

export function isSplittablePackError(error) {
  if (!error || error.code === 'CANCELED' || error.code === 'MODEL_OUTPUT_BLOCKED') return false;
  if ([401, 403, 429].includes(error.details?.status)) return false;
  if (error.code === 'MODEL_OUTPUT_TRUNCATED' || error.code === 'TIMEOUT') return true;
  if (['stream_incomplete', 'output_truncated', 'invalid_envelope_json'].includes(error.details?.reason)) return true;
  if (error.code === 'PERSONA_RESPONSE_INVALID' && error.details?.personaIssue === 'invalid_yaml') return true;
  return false;
}

export function initial() {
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
  };
}

export const canceled = () => Object.assign(new Error('人设任务已停止，已保存档案保留'), { code: 'CANCELED' });

export function normalizeUserDirectives(value) {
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

export function extractLlmText(response, allowPrefix = false) {
  if (allowPrefix && /^(?:length|max_tokens|max_output_tokens|truncated)$/i.test(response?.choices?.[0]?.finish_reason ?? '')) {
    return memo2ResponseContent({ ...response, choices: [{ ...response.choices[0], finish_reason: null }] });
  }
  return memo2ResponseContent(response);
}

export function restorePersonaState(saved) {
  if (saved && saved.engineVersion !== 2) throw new TypeError('请重新生成动态人设');
  return { ...initial(), ...(saved ?? {}), engineVersion: 2 };
}

export function buildMemoryContextHint(cards = [], name = '', aliases = []) {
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

export function createPersonaWorldbookSync(ctx) {
  const {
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
  } = ctx;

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
      id: personaRowId(state.data.profiles, item.ownerKey),
      name: item.name,
      characterId: personaRowId(state.data.profiles, item.ownerKey, 'characterId'),
      aliases: [],
      tier,
      yaml: cleanedYaml,
      text: renderFullPersonaYaml(cleanedYaml),
      bindings: item.bindings,
      canonSourceHash: item.canonSourceHash,
      adoptedFromCanon: true,
      baselineCounts: capturePersonaBaselineCounts(cleanedYaml),
      lockBackground: true,
      lockGlobal: false,
      locked: false,
      manual: false,
      through: 0,
      updatedAt: now(),
    }, state.data.castingOverrides);
  }

  // Characters this chat actually involves: present in memory, positioned by the
  // user, or given emphasis. Canon cards for everyone else stay in the book; their
  // original entries already carry the full persona and they are adopted the
  // moment they show up (or when the user sculpts them).
  function relevantOwnerKeys(roleMap) {
    return new Set([
      ...roleMap.keys(),
      ...Object.keys(state.data.castingOverrides ?? {}),
      ...Object.keys(state.data.autoCastings ?? {}),
      ...Object.keys(state.data.directiveOverrides ?? {}),
    ].map(k => foldName(k)).filter(Boolean));
  }

  async function adoptCanonFromWorld(wb, bound = state.currentWorkspace, { all = false } = {}) {
    const adoptable = worldbook.extractAdoptableCanonCards?.(wb) ?? [];
    if (!adoptable.length) return { added: 0, adoptable: 0, waiting: 0 };
    const roleMap = roleMapNow();
    const relevant = relevantOwnerKeys(roleMap);
    let next = null;
    let added = 0;
    let known = 0;
    for (const item of adoptable) {
      // Any profile with this name, including a deleted one, means the user already decided.
      const idx = state.data.profiles.findIndex(p => foldName(p.name) === item.ownerKey);
      if (idx >= 0) {
        known++;
        const p = state.data.profiles[idx];
        if (!p.deleted) {
          const bindingsChanged = stableStringify(p.bindings ?? []) !== stableStringify(item.bindings);
          const needsBaseline = !p.baselineCounts && Boolean(item.yaml);
          if (bindingsChanged || needsBaseline) {
            next ??= [...state.data.profiles];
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
      next ??= [...state.data.profiles];
      next.push(profile);
      added++;
    }
    if (next) await save({ ...state.data, profiles: next }, bound);
    return { added, adoptable: adoptable.length, waiting: Math.max(0, adoptable.length - known - added) };
  }

  async function inspectWorldbook({ silent = false, all = false } = {}) {
    const bound = state.currentWorkspace;
    if (silent && (!bound || !state.ready)) return null;
    check();
    const wb = await worldbook.read({ previous: state.data.profiles, dictionary: dictionary(), aliases: settings().aliases });
    check(bound);
    let result = { added: 0, adoptable: 0, waiting: 0 };
    await transact(async () => {
      check(bound);
      result = await adoptCanonFromWorld(wb, bound, { all });
    });
    const parts = [];
    if (result.added > 0) parts.push(`已接入 ${result.added} 份原书标准 YAML 角色卡（0 API）`);
    if (result.waiting > 0) parts.push(`另有 ${result.waiting} 位角色尚未在本聊天出场，原条目照常生效，出场后自动接入`);
    state.view = {
      ...state.view,
      worldbook: buildWorldbookViewMeta(wb),
      ...(parts.length && !silent ? { message: parts.join('；') } : {}),
    };
    emit();
    return { ...clone(state.view.worldbook), adoptedCount: result.added, adoptableCount: result.adoptable, waitingCount: result.waiting };
  }

  async function syncMirror(cardName, bound = state.currentWorkspace) {
    return transact(async () => {
      check(bound);
      const name = cardName ?? state.view.worldbook?.cardName ?? '当前角色卡';
      const active = currentPersonaProfiles(state.data.profiles);
      const mirror = await worldbook.mirror(bound.scope, active, name);
      check(bound);
      await save({ ...state.data, mirror }, bound);
      return mirror;
    });
  }

  return {
    buildWorldbookViewMeta,
    buildCanonProfile,
    relevantOwnerKeys,
    adoptCanonFromWorld,
    inspectWorldbook,
    syncMirror,
  };
}
