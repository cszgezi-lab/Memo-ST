/**
 * Memo Persona 2.0 — 1-on-1 Sub-Agent Deep Sculptor & Multi-Character Floor-Batch Pack Runner.
 */

import { clone, makeId } from './utils.js';
import { failureText } from './product-feedback.js';
import { errorDiagnostics } from './diagnostics.js';
import { personaIdentity, foldName } from './persona-identity.js';
import { applyPersonaCasting } from './persona-casting.js';
import { personaValidationError } from './persona-validation.js';
import {
  budgetPersonaCanon,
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
  extractCharacterSceneClips,
  buildPersonaBootstrapRequest,
  buildPersonaEvolutionRequest,
  buildPersonaBatchRequest,
} from './persona2-prompts.js';
import {
  UNSAFE_RE,
  isReplyTruncated,
  personaInput,
  referenceCap,
  personaRowId,
  verifyPersonaSnapshot,
  isSplittablePackError,
  canceled,
  extractLlmText,
  buildMemoryContextHint,
} from './persona2-worldbook-sync.js';

export function createPersonaSculptor(ctx) {
  const {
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
    load,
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
  } = ctx;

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
    if (state.data.castingOverrides?.[key]?.playerControlled) return true;
    return state.data.profiles.some(p => !p.deleted && foldName(p.name) === key && p.casting?.playerControlled);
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
    if (!state.ready && getWorkspace()?.isCurrent()) await load({ savedOnly: false });
    check();
    const bound = state.currentWorkspace;
    const cleanName = String(targetName ?? '').trim();
    if (!cleanName) throw new Error('请选择要深雕的角色');
    if (state.job && state.job !== parentController) throw new Error('已有动态人设任务正在运行，请稍候');

    const ownJob = !parentController;
    const controller = parentController ?? new AbortController();
    if (ownJob) state.job = controller;
    const guard = () => {
      check(bound);
      if (controller.signal.aborted) throw canceled();
    };

    try {
      const executeSculpt = async run => {
        const config = clone(settings());
        const apiClient = client(); // Verify API configured before work
        state.lastIndex = await historyTail();
        guard();

        // Ensure raw worldbook classification is fresh
        const wb = worldbook.getClassification?.() ?? await worldbook.read({ previous: state.data.profiles, dictionary: dictionary(), aliases: config.aliases });
        guard();
        if (!state.view.worldbook) state.view = { ...state.view, worldbook: buildWorldbookViewMeta(wb) };

        const identity = personaIdentity({ previous: state.data.profiles, dictionary: dictionary(), aliases: config.aliases });
        const resolved = identity.resolve(cleanName);
        const canonName = resolved?.name ?? cleanName;
        const canonKey = foldName(canonName);
        const aliases = [...new Set([...(resolved?.visibleAliases ?? []), ...(state.data.profiles.find(p => !p.deleted && foldName(p.name) === canonKey)?.aliases ?? [])])];

        const roleMap = roleMapNow();
        const roleInfo = roleMap.get(canonKey);
        const weight = roleInfo?.weight ?? 3;
        const tier = roleTierForWeight(weight);

        const skip = message => {
          state.view = { ...state.view, status: state.paused ? 'paused' : 'ready', message };
          emit();
          return { status: 'skipped', name: canonName, message };
        };

        const existing = state.data.profiles.find(p => !p.deleted && foldName(p.name) === canonKey) ?? null;
        // A user lock means "AI keeps its hands off" for every trigger, manual ones included.
        if (existing?.locked) {
          return skip(`「${canonName}」档案已锁定，解锁后再深雕`);
        }

        const keepRecent = Math.max(0, Number(config.dynamicPersonaKeepRecent ?? 2) || 0);
        const maxEnd = Number.isInteger(endIndex) ? Math.min(endIndex, state.lastIndex) : Math.max(0, state.lastIndex - keepRecent);
        const prevFloor = state.data.characterProgress?.[canonKey]?.lastProcessedFloor ?? existing?.through ?? (state.data.startFloor - 1);
        const minStart = Number.isInteger(startIndex)
          ? Math.max(0, startIndex)
          : Math.max(0, prevFloor >= 0 ? Math.max(state.data.startFloor, prevFloor + 1) : state.data.startFloor);

        if (maxEnd < minStart) {
          if (!Number.isInteger(startIndex)) {
            return skip(`「${canonName}」已演进至最新可处理楼层（第 ${maxEnd} 楼），暂无新增剧情；如需重雕历史区间请在手动深雕中指定起止楼层`);
          }
          if (!force) {
            return skip(`「${canonName}」暂无新增可读取楼层`);
          }
        }

        state.view = { ...state.view, status: 'running', message: `正在 1对1 深雕「${canonName}」（${minStart}–${maxEnd} 楼）…`, failureDetails: null };
        emit();

        const rawMessages = Array.isArray(preloadedMessages)
          ? preloadedMessages.filter(m => m && Number.isInteger(m.index) && m.index >= Math.max(0, minStart - 1) && m.index <= maxEnd)
          : (maxEnd >= minStart ? await readFloorsMerged(Math.max(0, minStart - 1), maxEnd, guard) : []);
        const excludedTags = String(config.excludedTags ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
        const maxClipChars = Math.floor(personaInput(config) * 0.55);
        const { clips, matchedFloors } = extractCharacterSceneClips(rawMessages, {
          characterName: canonName,
          aliases,
          starredFloors: starredFloors(),
          narrativeExtraction: config.narrativeExtraction ?? '',
          autoStripRpgBlocks: config.autoStripRpgBlocks !== false, stripBilingual: config.stripBilingual !== false,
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
              currentYamlText: renderPersonaEvolutionReferenceYaml(base.yaml, { maxChars: referenceCap(config, 1, clips, useCompact) }),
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
              rawCanonText: budgetPersonaCanon(rawCanonText, referenceCap(config, 1, clips, useCompact)),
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
              personaReferenceCap: referenceCap(config, 1, clips, useCompact),
              personaCanonChars: rawCanonText.length,
              ...(useCompact ? { compactRetry: true } : {}),
              ...(stepIndex > 0 ? { personaStepIndex: stepIndex, personaStepTotal: stepTotal } : {}),
              modelRole: 'dynamicPersona',
            },
          });
          try {
            reply = await personaRequest(apiClient, payload, controller, guard);
            guard();
            rawText = extractLlmText(reply);
          } catch (err) {
            if (!useCompact && attempt === 0 && isSplittablePackError(err)) {
              useCompact = true;
              state.view = { ...state.view, status: 'running', message: `「${canonName}」流式连接中断，自动切换精炼模式重试…` };
              emit();
              continue;
            }
            throw err;
          }
          guard();
          if (UNSAFE_RE.test(rawText)) throw personaValidationError('unsafe_text', { character: canonName });
          const trunc = isReplyTruncated(reply, rawText);
          if (!trunc.truncated) break;
          if (!useCompact && attempt === 0) {
            useCompact = true;
            state.view = { ...state.view, status: 'running', message: `「${canonName}」输出触及上限，自动切换精炼模式重试…` };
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
        const returnedName = parsePersona2BatchYaml(rawText)?.[0]?.name;
        if (returnedName && foldName(identity.resolve(returnedName)?.name ?? returnedName) !== canonKey) {
          throw personaValidationError('ambiguous_name', { character: canonName });
        }
        if (parsed.status === 'unchanged' && !base) throw personaValidationError('empty_yaml', { character: canonName });

        const finalThrough = Math.max(base?.through ?? 0, maxEnd, ...(matchedFloors.length ? matchedFloors : [0]));
        const id = base?.id ?? personaRowId(state.data.profiles, canonKey);
        // Replace a same-id row (including a deleted one) instead of appending a duplicate id.
        const upsert = (rows, row) => {
          const idx = rows.findIndex(p => p.id === row.id);
          return idx >= 0 ? rows.map((p, i) => (i === idx ? row : p)) : [...rows, row];
        };
        // The model call can take a minute; never overwrite a hand edit made meanwhile.
        const assertUnchangedSinceStart = () => verifyPersonaSnapshot(state.data.profiles, existing, canonKey, id);

        if (parsed.status === 'unchanged' && base) {
          await transact(async () => {
            check(bound);
            assertUnchangedSinceStart();
            const nextProgress = {
              ...(state.data.characterProgress ?? {}),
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
            const profiles = existing ? state.data.profiles : upsert(state.data.profiles, base);
            const nextBatches = recordStandaloneBatch ? [...state.data.batches, batchRow] : state.data.batches;
            await save({ ...state.data, profiles, characterProgress: nextProgress, batches: nextBatches }, bound);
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
          state.view = { ...state.view, status: 'saved', message: `「${canonName}」在 ${minStart}–${maxEnd} 楼无实质性格或态度转变，原 YAML 档案保持不动` };
          emit();
          return { status: 'unchanged', name: canonName, tier, through: finalThrough, matchedFloors: matchedFloors.length, targetCount: base?.yaml?.target_attitudes?.length ?? 0, message: state.view.message };
        }

        const knownNames = [
          playerName(),
          ...(dictionary()?.entries ?? []).filter(e => e?.kind === '人物' && !e.disabled).map(e => e.name),
          ...state.data.profiles.filter(p => !p.deleted).map(p => p.name),
        ].filter(Boolean);
        const { data: gatedYaml, report } = auditAndCleanPersonaYaml(parsed, { characterName: canonName, knownNames, proseCleanEnabled: settings().proseCleanEnabled !== false }) ?? {};
        if (!gatedYaml || !renderFullPersonaYaml(gatedYaml).trim()) throw personaValidationError('gate_rejected', { character: canonName });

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
            characterId: base?.characterId ?? personaRowId(state.data.profiles, canonKey, 'characterId'),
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
          }, state.data.castingOverrides);

          const profiles = upsert(state.data.profiles, nextProfile);
          const nextProgress = {
            ...(state.data.characterProgress ?? {}),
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
          const nextBatches = recordStandaloneBatch ? [...state.data.batches, batchRow] : state.data.batches;
          await save({
            ...state.data,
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
        state.view = { ...state.view, status: 'saved', message: `已完成「${canonName}」（${tier}）YAML 深度演进（依据至第 ${finalThrough} 楼）` };
        emit();
        return {
          status: 'saved',
          name: canonName,
          tier,
          through: finalThrough,
          matchedFloors: matchedFloors.length,
          targetCount: mergedYaml.target_attitudes?.length ?? 0,
          gateReport: report,
          message: state.view.message,
        };
      };
      return recordStandaloneBatch ? await log('persona', executeSculpt) : await executeSculpt(null);
    } catch (error) {
      if (state.job === controller && bound === state.currentWorkspace && bound?.isCurrent()) {
        state.view = {
          ...state.view,
          status: controller.signal.aborted ? 'paused' : 'failed',
          message: failureText(error),
          failureDetails: errorDiagnostics(error),
        };
        emit();
      }
      throw error;
    } finally {
      if (ownJob && state.job === controller) state.job = null;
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
    for (const p of state.data.profiles) {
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
      const existing = state.data.profiles.find(p => !p.deleted && foldName(p.name) === item.key);
      if (existing?.locked) continue;
      const { matchedFloors } = extractCharacterSceneClips(inRangeMessages, {
        characterName: item.name,
        aliases: existing?.aliases ?? [],
        starredFloors: starredFloors(),
        narrativeExtraction: config.narrativeExtraction ?? '',
        autoStripRpgBlocks: config.autoStripRpgBlocks !== false, stripBilingual: config.stripBilingual !== false,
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
      .map(x => x.name);
  }

  /**
   * Execute ONE floor-range batch (`[startIndex, endIndex]`) strictly 1-on-1 per active character,
   * reading live `data.profiles` so every character inherits all updates from preceding floor batches!
   */
  async function runFloorBatch(batchSpec, {
    bound = state.currentWorkspace,
    skipCompletedInBatch = true,
    onProgress = null,
  } = {}) {
    check(bound);
    if (state.job) throw new Error('已有动态人设任务正在运行，请稍候');
    const controller = new AbortController();
    state.job = controller;
    const guard = () => {
      check(bound);
      if (controller.signal.aborted) throw canceled();
    };
    const commitBatch = (row, filtered) => {
      guard();
      const plan = state.data.manualPlan;
      const manualPlan = !onProgress || !plan ? plan : { ...plan,
        items: plan.items.map(it => (it.id ? it.id === batchId : it.startIndex === startIndex && it.endIndex === endIndex)
          ? { ...it, status: 'saved', error: null, batchSnapshotId: row.batchSnapshotId, characters: row.characters, characterResults: row.characterResults }
          : it) };
      const next = { ...state.data, manualPlan, batches: [...filtered, row].sort((a,b) => a.startIndex - b.startIndex) };
      return save(onProgress ? finishManualState(next) : next, bound);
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
      const wb = worldbook.getClassification?.() ?? await worldbook.read({ previous: state.data.profiles, dictionary: dictionary(), aliases: config.aliases });
      guard();
      if (!state.view.worldbook) state.view = { ...state.view, worldbook: buildWorldbookViewMeta(wb) };

      state.view = { ...state.view, status: 'running', message: `正在读取 ${startIndex}–${endIndex} 楼正文并识别活跃角色…`, failureDetails: null };
      emit();

      const batchStartedAt = now();
      const rawMessages = await readFloorsMerged(Math.max(0, startIndex - 1), endIndex, guard);
      const requestedNames = resolveBatchCharacters(rawMessages, {
        explicitCharacters: batchSpec.characters,
        roles: roleMapNow(),
        wb,
        startIndex,
        endIndex,
        config,
      });
      const resolver = personaIdentity({ previous: state.data.profiles, dictionary: dictionary(), aliases: config.aliases });
      const targetNames = [...new Set(requestedNames.map(name => resolver.resolve(name)?.name ?? name))];
      const resultByKey = new Map(priorResults.map(r => [foldName(r.name), r]));
      const pendingNames = targetNames.filter(name => {
        const already = resultByKey.get(foldName(name));
        return !(skipCompletedInBatch && already && ['saved', 'unchanged', 'skipped'].includes(already.status));
      });
      const roleMapForPack = roleMapNow();
      const adoptableByKey = new Map(
        (worldbook.extractAdoptableCanonCards?.(wb) ?? []).map(a => [a.ownerKey, a])
      );
      const configuredMaxTokens = Number(config.dynamicPersonaOutputTokens) || 0;
      const tight = configuredMaxTokens <= 10000;
      const packs = [];
      let curPack = [];
      let curLimit = tight ? 2 : 3;
      let curCost = 0;
      const input = personaInput(config);
      const excludedTags = String(config.excludedTags ?? '').split(/[,，\s]+/).filter(Boolean);
      for (const name of pendingNames) {
        const key = foldName(name);
        const existing = state.data.profiles.find(p => !p.deleted && foldName(p.name) === key);
        const base = existing?.yaml ?? adoptableByKey.get(key)?.yaml;
        const canonCost = (wb?.byOwner?.get(key)?.entries ?? []).reduce((sum, e) => sum + String(e.content ?? '').length, 0);
        const baselineCost = Math.max(canonCost, existing?.text?.length ?? 0, base ? renderFullPersonaYaml(base).length : 0);
        const { totalChars = 0 } = extractCharacterSceneClips(rawMessages, {
          characterName: name, aliases: existing?.aliases ?? [], starredFloors: starredFloors(), excludedTags,
          narrativeExtraction: config.narrativeExtraction ?? '', autoStripRpgBlocks: config.autoStripRpgBlocks !== false, stripBilingual: config.stripBilingual !== false,
          maxChars: input,
        });
        const tier = roleTierForWeight(roleMapForPack.get(key)?.weight ?? 3);
        const heavy = !base || baselineCost >= 3000 || (tier !== 'T3' && !Object.keys(base.canon_analysis ?? {}).length);
        const cost = baselineCost + totalChars;
        const limit = cost > Math.min(input * 0.4, 8000) ? 1 : (heavy ? 2 : 3) - Number(tight);
        if (curPack.length && (curPack.length >= Math.min(curLimit, limit) || curCost + cost > input * 0.8)) {
          packs.push(curPack);
          curPack = [];
          curCost = 0;
          curLimit = tight ? 2 : 3;
        }
        curPack.push(name);
        curCost += cost;
        curLimit = Math.min(curLimit, limit);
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
            profiles: clone(state.data.profiles),
            characterProgress: clone(state.data.characterProgress),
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
          const replaced = state.data.batches.filter(b => b.id === batchId || (b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
          const filtered = state.data.batches.filter(b => b.id !== batchId && !(b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
          await commitBatch(emptyRow, filtered);
          for (const old of replaced) {
            if (old.batchSnapshotId && old.batchSnapshotId !== batchSnapshotId) await dropSnapshot(bound, old.batchSnapshotId);
          }
        });
        guard();
        state.view = { ...state.view, status: 'saved', message: `${startIndex}–${endIndex} 楼无活跃常驻角色出场（0 API，已记录）` };
        emit();
        return emptyRow;
      }

      const recordBatchFailure = async (failedNames, error) => {
        guard();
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
            const filtered = state.data.batches.filter(b => b.id !== batchId && !(b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
            await save({ ...state.data, batches: [...filtered, failedRow].sort((a, b) => a.startIndex - b.startIndex) }, bound);
          }).catch(() => {});
        }
        const err = error instanceof Error ? error : new Error(String(error));
        err._personaBatchPartial = { batchSnapshotId, characters: targetNames, characterResults: partialResults };
        throw err;
      };

      const packQueue = packs.map(names => ({ names }));
      const enqueueSplitPacks = names => {
        packQueue.unshift(...names.map(name => ({ names: [name] })));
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
          state.view = {
            ...state.view,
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

        let delegatedSolo = false;
        try {
          const apiClient = client();
          const roleMap = roleMapNow();
          const identity = personaIdentity({ previous: state.data.profiles, dictionary: dictionary(), aliases: config.aliases });
          const excludedTags = String(config.excludedTags ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
          const perCharClipCap = Math.floor(personaInput(config) * 0.55 / packNames.length);
          const canonLocked = profile => profile.lockBackground !== false && Boolean(profile.adoptedFromCanon || profile.bindings?.length);

          const prepared = [];
          for (const rawName of packNames) {
            const resolved = identity.resolve(rawName);
            const canonName = resolved?.name ?? rawName;
            const canonKey = foldName(canonName);
            const existing = state.data.profiles.find(p => !p.deleted && foldName(p.name) === canonKey) ?? null;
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
              autoStripRpgBlocks: config.autoStripRpgBlocks !== false, stripBilingual: config.stripBilingual !== false,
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
              currentYamlText: base?.yaml ? renderPersonaEvolutionReferenceYaml(base.yaml, { maxChars: referenceCap(config, packNames.length, clips) }) : '',
              previousThrough: base?.through ?? 0,
              rawCanonText: budgetPersonaCanon(rawCanonText, referenceCap(config, packNames.length, clips)),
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
            delegatedSolo = true;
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
          state.view = {
            ...state.view,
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
              personaReferenceChars: prepared.map(p => (p.currentYamlText || p.rawCanonText).length),
              modelRole: 'dynamicPersona',
            },
          });

          const payload = buildPersonaBatchRequest({
            items: prepared,
            batchRange: { startIndex, endIndex },
            customPrompt: config.dynamicPersonaPrompt ?? '',
            model: config.dynamicPersonaModel ?? '',
            maxTokens: Number(config.dynamicPersonaOutputTokens) || 0,
            stream: config.summaryRequestMode !== 'chat-buffered',
          });
          const reply = await personaRequest(apiClient, payload, controller, guard);
          guard();
          const reqElapsedMs = Math.max(0, now() - reqStartedAt);
          const usage = reply?.usage ?? {};
          const usageFields = {
            ...(Number.isSafeInteger(usage.prompt_tokens) ? { promptTokens: usage.prompt_tokens } : {}),
            ...(Number.isSafeInteger(usage.completion_tokens) ? { completionTokens: usage.completion_tokens } : {}),
            ...(Number.isSafeInteger(usage.total_tokens) ? { totalTokens: usage.total_tokens } : {}),
          };
          const rawText = extractLlmText(reply, true);
          if (UNSAFE_RE.test(rawText)) throw personaValidationError('unsafe_text', { character: packLabel });

          const { truncated: isTruncated } = isReplyTruncated(reply, rawText);
          const parsedList = parsePersona2BatchYaml(rawText, { retainIncomplete: true }) ?? [];
          if (isTruncated) parsedList.pop();
          const parsedByKey = new Map();
          for (const entry of parsedList) {
            const key = foldName(identity.resolve(entry.name)?.name ?? entry.name);
            parsedByKey.set(key, parsedByKey.has(key) ? null : entry.parsed);
          }
          const retry = [];
          const incomplete = (item, reason) => {
            retry.push(item.name);
            diagnostic({ task: 'persona', phase: 'retry', level: 'warning', details: {
              personaCharacter: item.name, personaIssue: reason, startIndex, endIndex,
            } });
          };

          const knownNames = [
            playerName(),
            ...(dictionary()?.entries ?? []).filter(e => e?.kind === '人物' && !e.disabled).map(e => e.name),
            ...state.data.profiles.filter(p => !p.deleted).map(p => p.name),
            ...prepared.map(p => p.name),
          ].filter(Boolean);

          const upsert = (rows, row) => {
            const idx = rows.findIndex(p => p.id === row.id);
            return idx >= 0 ? rows.map((p, i) => (i === idx ? row : p)) : [...rows, row];
          };

          for (const item of prepared) {
            guard();
            const parsed = parsedByKey.get(item.canonKey);
            if (!parsed || (parsed.status === 'unchanged' && !item.base)) {
              incomplete(item, parsedByKey.has(item.canonKey) ? 'invalid_yaml' : 'missing_profiles');
              continue;
            }
            const id = item.base?.id ?? personaRowId(state.data.profiles, item.canonKey);
            const finalThrough = Math.max(item.base?.through ?? 0, endIndex, ...(item.matchedFloors.length ? item.matchedFloors : [0]));
            if (parsed.status === 'unchanged' && item.base) {
              await transact(async () => {
                check(bound);
                verifyPersonaSnapshot(state.data.profiles, item.existing, item.canonKey, id);
                const nextProgress = {
                  ...(state.data.characterProgress ?? {}),
                  [item.canonKey]: { lastProcessedFloor: finalThrough, dirtyFloors: [], updatedAt: now(), status: 'unchanged' },
                };
                const profiles = item.existing || !item.base ? state.data.profiles : upsert(state.data.profiles, item.base);
                await save({ ...state.data, profiles, characterProgress: nextProgress }, bound);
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

            const { data: gatedYaml, report } = auditAndCleanPersonaYaml(parsed, { characterName: item.name, knownNames, proseCleanEnabled: settings().proseCleanEnabled !== false }) ?? {};
            if (!gatedYaml || !renderFullPersonaYaml(gatedYaml).trim()) {
              incomplete(item, 'gate_rejected');
              continue;
            }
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
            if (!renderedText.trim()) {
              incomplete(item, 'empty_yaml');
              continue;
            }
            const liveCurrent = state.data.profiles.find(p => p.id === id && !p.deleted);
            if (item.existing && liveCurrent && liveCurrent.updatedAt !== item.existing.updatedAt) {
              resultByKey.set(item.canonKey, { name: item.name, status: 'skipped', tier: item.tier, message: '生成期间已手动修改，保留你的修改' });
              continue;
            }
            const versionId = makeId('persona-v2-snap');
            const previousVersionId = item.existing?.versionId ?? null;
            await transact(async () => {
              check(bound);
              verifyPersonaSnapshot(state.data.profiles, item.existing, item.canonKey, id);
              await bound.write(versionId, { kind: 'persona2-snapshot', profiles: item.existing ? [clone(item.existing)] : [], character: item.name, at: now() });
              check(bound);
              const nextProfile = applyPersonaCasting({
                ...(item.base ?? {}),
                id,
                name: item.name,
                characterId: item.base?.characterId ?? personaRowId(state.data.profiles, item.canonKey, 'characterId'),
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
              }, state.data.castingOverrides);
              const profiles = upsert(state.data.profiles, nextProfile);
              const nextProgress = {
                ...(state.data.characterProgress ?? {}),
                [item.canonKey]: { lastProcessedFloor: finalThrough, dirtyFloors: [], updatedAt: now(), status: 'updated' },
              };
              await save({ ...state.data, profiles, characterProgress: nextProgress }, bound);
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
          if (retry.length) {
            if (onProgress) throw personaValidationError('missing_profiles');
            enqueueSplitPacks(retry);
            processedOffset = Math.max(0, processedOffset - retry.length);
          }
        } catch (error) {
          if (error?.code === 'CANCELED') throw error;
          // Auto-split multi-character pack if SSE stream cut off mid-flight (`stream_incomplete`),
          // timed out, or returned unparseable multi-char YAML (never splits auth/quota/content blocks).
          if (!onProgress && !delegatedSolo && packNames.length > 1 && isSplittablePackError(error)) {
            const remaining = packNames.filter(n => !['saved', 'unchanged', 'skipped'].includes(resultByKey.get(foldName(n))?.status));
            if (remaining.length) {
              enqueueSplitPacks(remaining);
              processedOffset = Math.max(0, processedOffset - remaining.length);
              state.view = {
                ...state.view,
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

      const incomplete = targetNames.filter(name => !['saved', 'unchanged', 'skipped'].includes(resultByKey.get(foldName(name))?.status));
      if (incomplete.length) await recordBatchFailure(incomplete, personaValidationError('missing_profiles'));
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
        const replaced = state.data.batches.filter(b => b.id === batchId || (b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
        const filtered = state.data.batches.filter(b => b.id !== batchId && !(b.kind === 'floor_batch' && b.startIndex === startIndex && b.endIndex === endIndex));
        await commitBatch(savedRow, filtered);
        for (const old of replaced) {
          if (old.batchSnapshotId && old.batchSnapshotId !== batchSnapshotId) await dropSnapshot(bound, old.batchSnapshotId);
        }
      });
      guard();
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
      state.view = {
        ...state.view,
        status: 'saved',
        message: `已完成 ${startIndex}–${endIndex} 楼人设批次：更新 ${savedRow.updatedCount} 人、无变化 ${savedRow.unchangedCount} 人`,
      };
      emit();
      return savedRow;
    } finally {
      if (state.job === controller) state.job = null;
      emit();
    }
  }

  return {
    readFloorsMerged,
    isPlayerCharacter,
    sculptCharacter,
    resolveBatchCharacters,
    runFloorBatch,
  };
}
