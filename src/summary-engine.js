import { applySummaryArmor, bufferMemo2Response, memo2ResponseContent } from './summary-armor.js';
import { parseWithResponseEvidence } from './summary-response-evidence.js';
import {
  DRAFT_CATEGORIES,
  SUMMARY_OUTPUT_CONTRACT,
  bindDraftBundle,
  coverageState,
  splitSummaryBatch,
  validateDraftBundle,
} from './contracts.js';
import { ScopeConflictError, ShiyiError, SummaryResponseError, ValidationError } from './errors.js';
import { abortError, clone, estimateUnits, estimateModelInputUnits, isPlainObject, sha256, stableStringify, throwIfAborted } from './utils.js';
import { safeLogDetails } from './product-runtime-log.js';
import { diagnosticRequestId, errorDiagnostics } from './diagnostics.js';
import { resolveEventMerges } from './event-consolidation.js';
import { normalizeSummaryEnums, normalizePersonaValidity, normalizeRecordIdentifiers, deferCommitmentStates, quarantineInvalidEnums } from './summary-enum-repair.js';
import { transientSummaryError, recoveryAttemptLimit, recoveryDelay } from './summary-recovery.js';
import { summaryTransportOptions, summaryReasoningOptions } from './summary-transport.js';
import { selectSummaryContextAsync, summarySources } from './summary-context.js';
import { planSummaryRequests } from './summary-planner.js';
import { summaryPresetFromRules } from './summary-presets.js';
import { discardInvalidDetailRows, discardInvalidFloorEventLinks, withSummaryRowIsolation } from './summary-row-isolation.js';
import { summaryKnowledgeSources } from './summary-knowledge-evidence.js';
import { assertNarrativeReadingContent, isNarrativeRegexConfig } from './narrative-reading.js';
import { parseCompleteMemo2Yaml } from './memo2-yaml.js';
import { memo2ToDraftBundle } from './memo2-schema.js';
import { MEMO2_SUMMARY_SYSTEM_PROMPT, extractCleanNarrativeText, buildSummaryStateSnapshot, formatMemo2BatchSourceMessages } from './memo2-summary.js';

const invalidResponseSource = validation => validation?.validationIssues?.some(issue =>
  !/^(events|awarenessChanges|entityFactChanges|relationshipChanges|personaChanges|commitmentChanges|performanceHints|conflicts)\[/.test(issue.path ?? '')
  && ['source_mismatch', 'unknown_source', 'missing_source', 'source_ambiguous'].includes(issue.reason));

export function isolateDraftIds(output, scope, operationId, existingEvents = []) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return clone(output);
  const result = clone(output), map = new Map(), eventMap = new Map(), priorIds = new Set(existingEvents.map(e => e.id)), prefix = `tmp-${sha256([scope, operationId]).slice(0, 16)}-`;
  for (const category of DRAFT_CATEGORIES) {
    if (category === 'coverage' || !Array.isArray(result[category])) continue;
    for (const row of result[category]) if (typeof row?.id === 'string') {
      const originalId = row.id;
      const id = row.id.startsWith(prefix) ? row.id : `${prefix}${sha256([category, row.id]).slice(0, 20)}`;
      map.set(row.id, id); row.id = id;
      if (category === 'events') eventMap.set(originalId, id);
    }
  }
  for (const category of DRAFT_CATEGORIES) {
    if (!Array.isArray(result[category])) continue;
    for (const row of result[category]) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      for (const key of ['eventRef', 'eventId', 'sourceEventId']) if (eventMap.has(row[key])) row[key] = eventMap.get(row[key]);
      for (const key of ['recordRef', 'recordId', 'completionOf', 'correctionOf', 'supersedes']) if (map.has(row[key])) row[key] = map.get(row[key]);
      if (!priorIds.has(row.mergeInto) && eventMap.has(row.mergeInto)) row.mergeInto = eventMap.get(row.mergeInto);
      for (const key of ['eventRefs', 'eventIds']) if (Array.isArray(row[key])) row[key] = row[key].map(id => eventMap.get(id) ?? id);
      for (const key of ['recordRefs', 'recordIds']) if (Array.isArray(row[key])) row[key] = row[key].map(id => map.get(id) ?? id);
    }
  }
  return result;
}

function modelInvoker(model, { preferBuffered = false, preferStreaming = false } = {}) {
  if (typeof model === 'function') return model;
  if (typeof model?.summarize === 'function') return model.summarize.bind(model);
  if (typeof model?.generate === 'function') return model.generate.bind(model);
  if (typeof model?.chatCompletions === 'function') {
    const invoke = (request, options) => model.chatCompletions(invoke.providerPayload(request), { ...options, allowUnmarkedJson: true });
    invoke.providerPayload = request => {
      let payload = {
        model: model.profile?.model,
        ...summaryReasoningOptions(model.profile),
        ...(preferStreaming ? { stream: true } : preferBuffered ? { stream: false } : summaryTransportOptions(model.profile)),
        ...(Number.isSafeInteger(request?.effectiveMaxTokens) && request.effectiveMaxTokens > 0
          ? { max_tokens: request.effectiveMaxTokens }
          : model.profile?.maxTokens > 0 ? { max_tokens: model.profile.maxTokens } : {}),
        messages: [
          { role: 'system', content: request.memo2Payload?.system ?? request.instructions ?? MEMO2_SUMMARY_SYSTEM_PROMPT },
          { role: 'user', content: request.memo2Payload?.user ?? JSON.stringify(request) },
        ],
      };
      payload = applySummaryArmor(payload);
      Object.defineProperty(payload, '_outputContract', { value: { format: 'memo2-yaml-v2' } });
      Object.defineProperty(payload, '_sourceInputUnits', { value: estimateUnits(request.memo2Payload?.sourceText ?? '') });
      return payload;
    };
    return invoke;
  }
  throw new ValidationError('summary model adapter must be a function or expose summarize/generate/chatCompletions');
}

function ensureAllCategories(raw) {
  const missing = DRAFT_CATEGORIES.filter(category => !(category in (raw ?? {})));
  if (missing.length) throw new SummaryResponseError('summary output is missing required categories', { reason: 'missing_categories', stage: 'validate', repairCategories: missing });
}

function focusFingerprint(focusSpec, focusVersion = null) {
  return String(focusVersion ?? sha256(focusSpec ?? null).slice(0, 24));
}

function focusGate(focusSpec) {
  if (!focusSpec) return { mode: 'inherit', confirmed: true, focus: null };
  const mode = String(focusSpec.mode ?? focusSpec.askMode ?? 'inherit').toLocaleLowerCase();
  if (!['inherit', 'ask_manual', 'ask_every'].includes(mode)) throw new ValidationError(`unsupported FocusSpec mode: ${mode}`);
  if (mode !== 'inherit' && focusSpec.confirmed !== true) return { mode, confirmed: false, focus: null };
  return {
    mode,
    confirmed: true,
    focus: focusSpec.focus ?? focusSpec.prompt ?? focusSpec.once ?? null,
  };
}

function serializableFocusSpec(focusSpec) {
  const result = clone(focusSpec ?? null);
  if (result && typeof result === 'object') {
    delete result.focus;
    delete result.prompt;
    delete result.once;
    delete result.rules;
    delete result.focusRules;
  }
  return result;
}

function sourceRefsFor(child) {
  return child.sourceMessages.map(message => ({
    sourceId: message.id,
    version: message.version,
    hash: message.hash,
    contentHash: message.contentHash,
    fragmentId: message.fragmentId,
  }));
}

function evidenceRefsFor(child) {
  return [...child.sourceMessages, ...child.bridgeMessages].map(message => ({
    sourceId: message.id,
    version: message.version,
    hash: message.hash,
    contentHash: message.contentHash,
    fragmentId: message.fragmentId,
  }));
}

function contextIds(records) {
  const ids = new Set();
  for (const category of Object.keys(records ?? {})) {
    if (!Array.isArray(records[category])) continue;
    for (const record of records[category]) if (record?.id) ids.add(record.id);
  }
  for (const [from, to] of Object.entries(records?.idAliases ?? {})) { ids.add(from); ids.add(to); }
  return ids;
}

function defineModelAlias(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: false,
    configurable: false,
    writable: false,
  });
}

function isSavedDraftBundle(value) {
  return isPlainObject(value) && Array.isArray(value.events) && isPlainObject(value.coverage);
}

/** Memo 2.0 single-request-per-segment YAML summary orchestration with atomic bundle commits. */
export class SummaryEngine {
  constructor({
    model,
    supplementModel = null,
    autoStripRpgBlocks = true,
    proseCleanEnabled = true,
    customModules = [],
    starredFloors = [],
    dictionary = null,
    castingOverrides = {},
    excludedTags = '',
    isolateIds = false,
    packRequests = false,
    repository,
    maxInputUnits = 12000,
    maxSourceUnits = null,
    requestSafetyUnits = null,
    outputReserveUnits = null,
    maxRelevantRecords = 64,
    stageCrossBatchMerges = false,
    recoveryEnabled = false,
    preferBuffered = false,
    preferStreaming = false,
    now = () => Date.now(),
  } = {}) {
    this.memo2Enabled = true;
    this.autoStripRpgBlocks = autoStripRpgBlocks !== false;
    this.proseCleanEnabled = proseCleanEnabled !== false;
    this.customModules = Array.isArray(customModules) ? customModules : [];
    this.starredFloors = Array.isArray(starredFloors) ? starredFloors : [];
    this.dictionary = dictionary ?? null;
    this.castingOverrides = castingOverrides && typeof castingOverrides === 'object' ? castingOverrides : {};
    this.excludedTags = String(excludedTags ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
    this.model = modelInvoker(model, { preferBuffered, preferStreaming });
    this.parseResponseEvidence = (raw, options) => parseWithResponseEvidence(raw, { ...options, secrets: [model?.profile?.apiKey, supplementModel?.profile?.apiKey] });
    this.packRequests = packRequests;
    this.isolateIds = Boolean(isolateIds);
    if (!repository || typeof repository.commitBundle !== 'function') throw new ValidationError('SummaryEngine requires a MemoryRepository');
    this.repository = repository;
    this.maxInputUnits = maxInputUnits;
    this.requestSafetyUnits = Number.isFinite(requestSafetyUnits) && requestSafetyUnits > 0
      ? Math.min(Number(requestSafetyUnits), Number(maxInputUnits) || Number(requestSafetyUnits))
      : null;
    this.stageCrossBatchMerges = stageCrossBatchMerges;
    this.recoveryEnabled = Boolean(recoveryEnabled);
    this.maxSourceUnits = Number.isFinite(maxSourceUnits) && maxSourceUnits > 0 ? maxSourceUnits : null;
    this.outputReserveUnits = Number.isFinite(outputReserveUnits) ? Math.max(0, outputReserveUnits) : null;
    this.maxRelevantRecords = Math.max(1, Number(maxRelevantRecords) || 64);
    this.now = now;
    this.requestLog = [];
  }

  async _existingContext(scope, { sourceMessages = [], bridgeMessages = [], budgetUnits = Infinity, relevantRecords = null, authoritativeRecords = null, signal, currentOnly = false } = {}) {
    if (typeof this.repository.listRecords !== 'function') return { records: {}, authoritativeRecords: {}, ids: new Set(), selection: { usedUnits: 0, candidateCount: 0, omittedCount: 0 } };
    authoritativeRecords ??= await this.repository.listRecords(scope);
    const ids = contextIds(authoritativeRecords);
    if (currentOnly) return { records: {}, authoritativeRecords, ids, selection: { usedUnits: 0, candidateCount: 0, omittedCount: 0 } };
    const selection = await selectSummaryContextAsync(relevantRecords ?? authoritativeRecords, [...sourceMessages, ...bridgeMessages], { budgetUnits: Math.min(budgetUnits, 6000), maxRecords: this.maxRelevantRecords }, { signal });
    return { records: selection.records, authoritativeRecords, ids, selection };
  }

  async _prepareRequest(child, batch, { relevantRecords = null, authoritativeRecords = null, signal } = {}) {
    throwIfAborted(signal);
    const currentOnly = child.rules?.summaryCurrentOnly === true, bridgeMessages = currentOnly ? [] : child.bridgeMessages ?? [];
    const focusForChild = focusGate(child.focusSpec);
    const wireFocusSpec = serializableFocusSpec(child.focusSpec);
    const effectiveRules = child.rules ?? child.focusSpec?.rules ?? child.focusSpec?.focusRules ?? null;
    const writingPreset = summaryPresetFromRules(effectiveRules);
    const readingConfig = effectiveRules?.narrativeExtraction ?? '';
    const outputContract = clone(SUMMARY_OUTPUT_CONTRACT);
    const cleanMsg = m => ({
      ...m,
      text: extractCleanNarrativeText(m, {
        narrativeExtraction: readingConfig,
        autoStripRpgBlocks: this.autoStripRpgBlocks,
        excludedTags: this.excludedTags,
      }),
    });
    const visibleSources = summarySources(child.sourceMessages).map(cleanMsg);
    const visibleBridge = summarySources(bridgeMessages).map(cleanMsg);
    const sourceUnits = estimateUnits(JSON.stringify(visibleSources));
    const bridgeUnits = estimateUnits(JSON.stringify(visibleBridge));
    const focusRules = { focusSpec: wireFocusSpec, focus: focusForChild.focus, rules: effectiveRules, configVersion: child.configVersion, rulesVersion: child.rulesVersion };
    const focusRulesUnits = estimateUnits(JSON.stringify(writingPreset ? { ...focusRules, rules: effectiveRules.recordingRules } : focusRules));
    const schemaUnits = 0;
    const outputReserveUnits = Number.isFinite(child.budgets?.outputReserveUnits)
      ? Math.max(0, child.budgets.outputReserveUnits)
      : this.outputReserveUnits ?? Math.max(1, Math.ceil((Number(this.maxInputUnits) || 12000) * 0.2));
    const explicitInputBudget = Number.isFinite(child.budgets?.inputUnits) && child.budgets.inputUnits >= 0;
    const declaredLimit = explicitInputBudget ? Number(child.budgets.inputUnits) : (Number(this.maxInputUnits) || 12000);
    const configuredLimit = Math.min(declaredLimit, this.requestSafetyUnits ?? declaredLimit);
    const contentQuota = Math.max(0, configuredLimit - sourceUnits - bridgeUnits - focusRulesUnits - 1500);
    const context = relevantRecords
      ? await this._existingContext(child.scope, { sourceMessages: visibleSources, bridgeMessages: visibleBridge, budgetUnits: contentQuota, currentOnly, relevantRecords, authoritativeRecords, signal })
      : await this._existingContext(child.scope, { sourceMessages: visibleSources, bridgeMessages: visibleBridge, budgetUnits: contentQuota, currentOnly, authoritativeRecords, signal });
    const committedRevision = typeof this.repository.getCommittedRevision === 'function' ? await this.repository.getCommittedRevision(child.scope) : child.expectedRevision;
    const budget = {
      limitUnits: configuredLimit,
      declaredLimitUnits: declaredLimit,
      measurement: 'conservative_estimate_of_serialized_sections',
      strategy: context.selection.omittedCount > 0 ? 'bounded_partial_context' : 'bounded_context',
      status: sourceUnits + bridgeUnits + focusRulesUnits > configuredLimit ? 'fixed_sections_exceed_content_quota' : 'within_content_quota',
      overflowUnits: Math.max(0, sourceUnits + bridgeUnits + focusRulesUnits - configuredLimit),
      outputReserveUnits,
      sections: {
        source: sourceUnits,
        bridge: bridgeUnits,
        focusRules: focusRulesUnits,
        relevantRecords: context.selection.usedUnits,
        outputSchema: schemaUnits,
        outputReserve: outputReserveUnits,
      },
      usedInputUnits: sourceUnits + bridgeUnits + focusRulesUnits + context.selection.usedUnits,
      totalReservedUnits: sourceUnits + bridgeUnits + focusRulesUnits + context.selection.usedUnits + outputReserveUnits,
      relevantRecordCount: Object.values(context.records).reduce((sum, values) => sum + (Array.isArray(values) ? values.length : 0), 0),
      relevantCandidateCount: context.selection.candidateCount,
      omittedRelevantRecords: context.selection.omittedCount,
      contextTruncated: context.selection.omittedCount > 0,
      outputBudgetUnits: Number.isFinite(child.budgets?.outputUnits) ? Math.max(0, child.budgets.outputUnits) : 0,
    };
    const extractionContext = {
      kind: 'ExtractionContext',
      schemaVersion: 1,
      scope: clone(child.scope),
      committedRevision,
      sourceRevision: child.sourceRevision,
      configVersion: String(child.configVersion),
      rulesVersion: String(child.rulesVersion),
      focusVersion: focusFingerprint(child.focusSpec, child.focusVersion),
      focusSpec: clone(wireFocusSpec),
      focus: clone(focusForChild),
      rules: clone(effectiveRules),
      coverage: {
        sourceRefs: sourceRefsFor(child),
        bridgeRefs: sourceRefsFor({ sourceMessages: bridgeMessages }),
        relevantRecordIds: Object.values(context.records).flatMap(values => (Array.isArray(values) ? values.map(record => record?.id).filter(Boolean) : [])),
        relevantRecordCount: context.selection.candidateCount,
        omittedRelevantRecords: context.selection.omittedCount,
      },
      outputContract,
      budget,
    };
    let snapshotPlan, snapshotView, snapshotParts;
    const request = {
      kind: 'ShiyiSummaryRequest',
      instructions: writingPreset?.memo2Instructions || MEMO2_SUMMARY_SYSTEM_PROMPT,
      memo2Payload: (() => {
        if (!currentOnly) {
          snapshotPlan = buildSummaryStateSnapshot(context.authoritativeRecords ?? {}, visibleSources, this.customModules, this.dictionary, {
            starredFloors: this.starredFloors, castingOverrides: this.castingOverrides, returnPlan: true,
          });
          snapshotView = snapshotPlan.at(snapshotPlan.max);
        }
        const existingEventIndex = snapshotView?.existingEventIndex ?? { items: [], byCode: new Map(), byTitle: new Map() };
        const stateSnapshot = currentOnly
          ? '本次为独立本批正文整理，不附带旧状态快照。'
          : snapshotView.text;
        const customRuleText = typeof effectiveRules === 'string'
          ? effectiveRules
          : (typeof effectiveRules?.recordingRules === 'string' ? effectiveRules.recordingRules : '');
        const { sourceText, starGuidance, starSalienceBlock } = formatMemo2BatchSourceMessages(visibleSources, this.starredFloors);
        const system = [
          writingPreset?.memo2Instructions || MEMO2_SUMMARY_SYSTEM_PROMPT,
          focusForChild.focus ? `本批关注侧重点：${focusForChild.focus}` : '',
          customRuleText && !customRuleText.startsWith('保存有来源的事实和细节') ? `补充记录偏好：${customRuleText}` : '',
        ].filter(Boolean).join('\n\n');
        snapshotParts = [
          '## 已有事件与当前状态（请先对照已有事件，延续的走「事件更新」，新的走「新增事件」）',
          stateSnapshot,
          '## 本批待整理剧情正文',
          sourceText,
          ...(starGuidance ? ['## 重点关注提示', starGuidance] : []),
          ...(starSalienceBlock ? ['## 重点关注楼层（请优先精读并保留关键细节与原话）', starSalienceBlock] : []),
          '提示：叙述字段用平常直白的现代白话记事，顺手把原文里的叠词套话和儿化尾音改顺；引号里的原话照录。',
        ];
        const user = snapshotParts.join('\n\n');
        return { system, user, sourceText, existingEventIndex };
      })(),
      scope: clone(child.scope),
      operationId: child.operationId,
      parentOperationId: batch.operationId,
      expectedRevision: child.expectedRevision,
      parentRange: clone(child.parentRange),
      childRange: clone(child.childRange),
      sourceMessages: this.packRequests ? summarySources(child.sourceMessages) : clone(child.sourceMessages),
      bridgeMessages: this.packRequests ? summarySources(bridgeMessages) : clone(bridgeMessages),
      relevantRecords: clone(context.records),
      extractionContext,
    };
    defineModelAlias(request, 'outputContract', extractionContext.outputContract);
    defineModelAlias(request, 'outputCategories', [...DRAFT_CATEGORIES]);
    defineModelAlias(request, 'focusSpec', extractionContext.focusSpec);
    defineModelAlias(request, 'focus', extractionContext.focus);
    defineModelAlias(request, 'rules', extractionContext.rules);
    defineModelAlias(request, 'budget', extractionContext.budget);
    defineModelAlias(extractionContext, 'sourceMessages', request.sourceMessages);
    defineModelAlias(extractionContext, 'bridgeMessages', request.bridgeMessages);
    defineModelAlias(extractionContext, 'relevantRecords', request.relevantRecords);

    let lastMeasuredPayload = null, lastMeasuredUnits = 0;
    const wireUnits = () => {
      lastMeasuredPayload = typeof this.model.providerPayload === 'function' ? this.model.providerPayload(request) : null;
      lastMeasuredUnits = estimateModelInputUnits(lastMeasuredPayload ?? request);
      return lastMeasuredUnits;
    };
    if (typeof this.model.providerPayload !== 'function') budget.measurement = 'serialized_model_request_estimate_units';
    const initialUnits = wireUnits();
    const trace = {};
    const compactSnapshot = (target, beforeUnits = wireUnits()) => {
      const previous = snapshotView?.trace.level ?? 0;
      if (beforeUnits > target && previous) {
        budget.contextTruncated = true;
        budget.strategy = 'bounded_partial_context';
        const applyLevel = level => {
          snapshotView = snapshotPlan.at(level);
          snapshotParts[1] = snapshotView.text;
          request.memo2Payload.user = snapshotParts.join('\n\n');
          request.memo2Payload.existingEventIndex = snapshotView.existingEventIndex;
          return wireUnits();
        };
        let low = 0, high = previous;
        while (low + 1 < high) {
          const mid = Math.floor((low + high) / 2);
          if (applyLevel(mid) > target) high = mid;
          else low = mid;
        }
        if (snapshotView.trace.level !== low) applyLevel(low);
      }
      const removed = previous - (snapshotView?.trace.level ?? 0);
      Object.assign(trace, snapshotView?.trace, { initialUnits, finalUnits: lastMeasuredUnits });
      return { changed: removed > 0, beforeUnits, afterUnits: lastMeasuredUnits, removed };
    };
    compactSnapshot(configuredLimit, initialUnits);
    defineModelAlias(request, 'compactSnapshot', compactSnapshot);
    if (snapshotView) defineModelAlias(budget, 'snapshotTrace', trace);

    if (typeof this.model.providerPayload === 'function') {
      budget.measurement = 'model_visible_prompt_estimate_units';
      const providerPayloadUnits = lastMeasuredPayload ? lastMeasuredUnits : estimateModelInputUnits(this.model.providerPayload(request));
      defineModelAlias(budget, 'providerPayloadUnits', providerPayloadUnits);
      if (providerPayloadUnits > configuredLimit) {
        const error = new ValidationError('serialized provider request exceeds input budget', {
          code: 'INPUT_BUDGET_EXCEEDED',
          reason: 'input_budget_exceeded', stage: 'prepare', inputLimit: configuredLimit, inputUnits: providerPayloadUnits,
          limitUnits: configuredLimit, providerPayloadUnits, outputReserveUnits, sections: budget.sections,
        });
        error.code = 'INPUT_BUDGET_EXCEEDED';
        throw error;
      }
    } else {
      budget.measurement = 'serialized_model_request_estimate_units';
      const serializedRequestUnits = estimateUnits(JSON.stringify(request));
      defineModelAlias(budget, 'serializedRequestUnits', serializedRequestUnits);
      if (serializedRequestUnits > configuredLimit) {
        const error = new ValidationError('serialized model request exceeds input budget', {
          code: 'INPUT_BUDGET_EXCEEDED',
          reason: 'input_budget_exceeded', stage: 'prepare', inputLimit: configuredLimit, inputUnits: serializedRequestUnits,
          limitUnits: configuredLimit, serializedRequestUnits, outputReserveUnits, sections: budget.sections,
        });
        error.code = 'INPUT_BUDGET_EXCEEDED';
        throw error;
      }
    }
    return { request, context, configuredLimit };
  }

  async process(batch, { signal, relevantRecords = null, onProgress = null, onSourcePlan = null, onDiagnostic = () => {}, correctionAuthorizations = [] } = {}) {
    const emit = (phase, details = {}, level = 'info') => { try { onDiagnostic({ phase, level, details: safeLogDetails(details) }); } catch { /* log failure must not affect a commit */ } };
    const focus = focusGate(batch?.focusSpec);
    if (!focus.confirmed) {
      return {
        kind: 'SummaryJob',
        operationId: batch?.operationId,
        status: 'awaiting_focus',
        reason: 'focus_confirmation_required',
        focusSpec: clone(batch?.focusSpec),
        requests: 0,
        receipts: [],
        startedAt: this.now(),
      };
    }
    const checkpoint = typeof this.repository.getCheckpoint === 'function' ? await this.repository.getCheckpoint(batch.operationId, batch.scope) : null;
    const frozenPlan = this.packRequests ? await this.repository.readPrivateTask?.(batch.scope, batch.operationId) : null;
    const contextBinding = value => sha256({ scope: value.scope, sourceRevision: value.sourceRevision, rules: value.rules, focus: value.focusSpec, configVersion: value.configVersion, rulesVersion: value.rulesVersion });
    const initialContextBinding = contextBinding(batch);
    const initialContextRevision = this.packRequests && typeof this.repository.getCommittedRevision === 'function' ? await this.repository.getCommittedRevision(batch.scope) : null;
    const historyStarted = Date.now();
    let summaryContext = this.packRequests && this.repository.readSummaryContext && this.repository.verifySummaryContext && this.repository.releaseSummaryContext
      ? await this.repository.readSummaryContext(batch.scope, { check: () => throwIfAborted(signal) }) : null;
    const releaseContext = () => { if (summaryContext) { this.repository.releaseSummaryContext(summaryContext.token); summaryContext = null; } };
    try {
      const authoritativeRecords = summaryContext?.records ?? (this.packRequests && this.repository.listRecords ? await this.repository.listRecords(batch.scope) : null);
      emit('preparation', { prepareStep: 'history_read', elapsedMs: Date.now() - historyStarted, historyRecordCount: Object.values(authoritativeRecords ?? {}).reduce((n, rows) => n + (Array.isArray(rows) ? rows.length : 0), 0) });
      let plannedFirstRequest = null;
      const contextReadRevision = initialContextRevision !== null ? await this.repository.getCommittedRevision(batch.scope) : null;
      const children = this.packRequests ? await planSummaryRequests(batch, {
        maxSourceUnits: this.maxSourceUnits ?? this.maxInputUnits,
        frozen: frozenPlan?.requestPlan,
        checkpointPlan: checkpoint?.splitPlan,
        signal,
        prepare: async child => {
          const buildStarted = Date.now();
          const prepared = await this._prepareRequest(child, batch, { relevantRecords, authoritativeRecords, signal });
          emit('preparation', { prepareStep: 'select_and_build', elapsedMs: Date.now() - buildStarted, startIndex: child.childRange?.startIndex, endIndex: child.childRange?.endIndex });
          if (child.childRange.childIndex === 0) plannedFirstRequest = { key: sha256(child), prepared };
          return prepared;
        },
      }) : splitSummaryBatch(batch, { maxInputUnits: this.maxSourceUnits ?? this.maxInputUnits });
      const splitPlan = children.map(child => ({
        childIndex: child.childRange.childIndex,
        operationId: child.operationId,
        expectedRevision: child.expectedRevision,
        sourceRefs: sourceRefsFor(child),
        childRange: child.childRange,
      }));
      const splitPlanFingerprint = sha256(splitPlan);
      const checkpointBinding = {
        scopeKey: stableStringify(batch.scope),
        sourceRevision: batch.sourceRevision,
        configVersion: String(batch.configVersion),
        rulesVersion: String(batch.rulesVersion),
        focusVersion: focusFingerprint(batch.focusSpec, batch.focusVersion),
        splitPlanFingerprint,
      };
      if (checkpoint && checkpointBinding.scopeKey !== checkpoint.scopeKey) {
        throw new ScopeConflictError('summary checkpoint scope differs from requested scope', { expected: checkpointBinding.scopeKey, actual: checkpoint.scopeKey });
      }
      if (checkpoint) {
        const mismatches = Object.entries(checkpointBinding).filter(([key, expected]) => checkpoint[key] !== undefined && checkpoint[key] !== expected).map(([key, expected]) => ({ key, expected, actual: checkpoint[key] }));
        if (mismatches.length) throw new ScopeConflictError('summary checkpoint binding does not match frozen batch', { mismatches });
      }
      if (this.packRequests && !frozenPlan?.requestPlan) {
        try { await this.repository.savePrivateTask?.(batch.scope, batch.operationId, { requestPlan: { version: 1, sourceRevision: batch.sourceRevision, splitPlan } }); }
        catch (error) { emit('checkpoint_warning', { ...errorDiagnostics(error), storageArtifact: 'batch-recovery' }, 'warning'); }
      }
      const completed = new Set(checkpoint?.completedChildIndexes ?? []);
      if ([...completed].some(index => !Number.isInteger(index) || index < 0 || index >= children.length)) {
        throw new ScopeConflictError('summary checkpoint contains an invalid child index', { completedChildIndexes: [...completed], totalChildren: children.length });
      }
      const receiptMatches = (receipt, child) => receipt?.operationId === child.operationId
        && receipt.scopeKey === checkpointBinding.scopeKey && stableStringify(receipt.scope) === checkpointBinding.scopeKey
        && receipt.sourceRevision === child.sourceRevision && receipt.committedRevision === child.expectedRevision + 1
        && (receipt.expectedRevision === undefined || receipt.expectedRevision === child.expectedRevision)
        && receipt.readbackVerified === true && typeof receipt.bundleHash === 'string' && !!receipt.bundleHash;
      if (checkpoint && completed.size) {
        const recover = typeof this.repository.recoverOperationReceipt === 'function';
        if (!Array.isArray(checkpoint.receipts) || checkpoint.receipts.length !== completed.size
          || (!recover && typeof this.repository.getOperationReceipt !== 'function')) {
          throw new ScopeConflictError('summary checkpoint completed children have no commit credentials');
        }
        for (const childIndex of completed) {
          const plan = children[childIndex];
          const receipt = checkpoint.receipts.find(item => item?.operationId === plan.operationId);
          const persisted = recover ? await this.repository.recoverOperationReceipt(batch.scope, plan.operationId,
            { summaryContext: summaryContext?.token, check: () => throwIfAborted(signal) }) : await this.repository.getOperationReceipt(plan.operationId);
          if (!receiptMatches(receipt, plan) || !receiptMatches(persisted, plan) || persisted.bundleHash !== receipt.bundleHash) {
            throw new ScopeConflictError('summary checkpoint completed child lacks a matching committed receipt', { childIndex, operationId: plan.operationId });
          }
        }
      }
      const state = {
        kind: 'SummaryJob',
        operationId: batch.operationId,
        status: completed.size === children.length ? 'done' : 'running',
        parentRange: clone(batch.parentRange),
        totalChildren: children.length,
        completedChildren: [...completed].sort((a, b) => a - b),
        failedChildren: [],
        requests: 0,
        receipts: clone(checkpoint?.receipts ?? []),
        ...(checkpoint?.partialSummary ? { partialSummary: clone(checkpoint.partialSummary) } : {}),
        startedAt: this.now(),
      };
      throwIfAborted(signal);
      if (onSourcePlan) await onSourcePlan({ operationId: batch.operationId, sourceRevision: batch.sourceRevision, scope: clone(batch.scope), range: clone(batch.parentRange), children: children.map(child => ({ operationId: child.operationId, sourceRevision: child.sourceRevision, expectedRevision: child.expectedRevision })) });
      emit('plan', { plannedRequests: children.length - completed.size, totalChildren: children.length, completedChildren: completed.size, sourceCount: batch.sourceMessages.length });
      if (completed.size === children.length) return state;

      let recoveryCalls = 0, verifyBeforeRequest = null;
      const invoke = async (request, baseDetails, { allowTransientRetry = true } = {}) => {
        let compacted = false;
        for (;;) {
          if (verifyBeforeRequest) await verifyBeforeRequest();
          throwIfAborted(signal);
          Object.assign(baseDetails, { requestId: diagnosticRequestId(), purpose: 'summary', requestNumber: state.requests + 1 });
          const providerPayload = typeof this.model.providerPayload === 'function' ? this.model.providerPayload(request) : null;
          if (!providerPayload) {
            const readingConfig = request.readingConfig ?? request.extractionContext?.rules?.narrativeExtraction ?? request.recordingRules?.narrativeExtraction;
            if (isNarrativeRegexConfig(readingConfig)) assertNarrativeReadingContent(summaryKnowledgeSources(request.sourceMessages ?? [], readingConfig), readingConfig);
          }
          const units = estimateModelInputUnits(providerPayload ?? request);
          const requestLimit = this.requestSafetyUnits ?? this.maxInputUnits;
          if (units > requestLimit) throw new ShiyiError('本次模型输入超过设置的输入预算；已返回结果保留，尚未发送该请求', 'INPUT_BUDGET_EXCEEDED', { ...baseDetails, reason: 'input_budget_exceeded', stage: 'prepare', inputLimit: requestLimit, inputUnits: units });
          const serializedProvider = providerPayload ? JSON.stringify(providerPayload) : null;
          emit('request', { ...baseDetails, ...(serializedProvider === null ? {} : { requestChars: serializedProvider.length }), modelRole: 'summary', streaming: providerPayload?.stream === true, inputUnits: units, maxTokens: providerPayload?.max_tokens ?? 0, ...(recoveryCalls ? { recoveryCalls } : {}) });
          const started = this.now(); state.requests++;
          try {
            try { return await this.model(request, { signal, requestId: baseDetails.requestId, purpose: 'summary', bypassForeground: true }); }
            finally { emit('wait_complete', { ...baseDetails, modelMs: Math.max(0, Math.round(this.now() - started)) }); }
          } catch (error) {
            error.details = { ...error.details, elapsedMs: error.details?.requestElapsedMs ?? Math.max(0, Math.round(this.now() - started)), requestId: baseDetails.requestId, purpose: 'summary' };
            emit('response', { ...baseDetails, ...errorDiagnostics(error) }, 'error');
            if (!this.recoveryEnabled || !allowTransientRetry || !transientSummaryError(error)) throw error;
            if (recoveryCalls >= recoveryAttemptLimit(error)) {
              error.details.recoveryExhausted = true;
              throw error;
            }
            if ((error.details?.retryAfterMs ?? 0) > 5000) throw error;
            if (!compacted && typeof request.compactSnapshot === 'function') {
              const declaredLimit = Number(request.extractionContext?.budget?.declaredLimitUnits) || Number(this.maxInputUnits) || 12000;
              const configuredLimit = Math.min(declaredLimit, this.requestSafetyUnits ?? declaredLimit);
              const targetUnits = Math.min(configuredLimit, Math.floor(units * 0.85));
              const shed = request.compactSnapshot(targetUnits);
              const configuredOutput = Number(providerPayload?.max_tokens) || Number(request.extractionContext?.budget?.outputBudgetUnits) || 0;
              compacted = true;
              emit('recovery_compact', { ...baseDetails, beforeInputUnits: shed.beforeUnits, afterInputUnits: shed.afterUnits, removedRelevantRecords: shed.removed, recoveryInputTarget: targetUnits, requestedMaxTokens: configuredOutput, effectiveMaxTokens: configuredOutput }, 'warning');
            }
            recoveryCalls++;
            const retryDelayMs = Math.max(recoveryCalls * 400, error.details?.retryAfterMs ?? 0, error.details?.retryDelayMs ?? 0);
            emit('retry_wait', { ...baseDetails, retryDelayMs, recoveryCalls, code: error.code, status: error.details?.status }, 'warning');
            const timing = await recoveryDelay(retryDelayMs, signal);
            emit('wait_complete', { ...baseDetails, retryDelayMs, actualWaitMs: Math.round(timing.elapsedMs), timerLagMs: Math.round(timing.timerLagMs) });
          }
        }
      };

      for (const child of children) {
        const childIndex = child.childRange.childIndex;
        if (completed.has(childIndex)) continue;
        verifyBeforeRequest = this.isolateIds && typeof this.repository.verifySourceRevision === 'function' ? async () => {
          const actual = await this.repository.verifySourceRevision({ scope: clone(child.scope), bundle: child });
          if (actual !== child.sourceRevision) throw new ShiyiError('聊天或正文已变化，后续阶段未调用', 'SOURCE_INVALIDATED');
        } : null;
        recoveryCalls = 0;
        let phase = 'request';
        const started = this.now();
        const baseDetails = { childIndex, startIndex: child.sourceMessages[0]?.index, endIndex: child.sourceMessages.at(-1)?.index, sourceCount: child.sourceMessages.length };
        let resultBinding = null;
        try {
          throwIfAborted(signal);
          if (this.recoveryEnabled && this.repository.recoverOperationReceipt) {
            const receipt = await this.repository.recoverOperationReceipt(batch.scope, child.operationId, { summaryContext: summaryContext?.token, check: () => throwIfAborted(signal) });
            if (receipt) {
              if (!receiptMatches(receipt, child)) throw new ScopeConflictError('saved child no longer matches frozen task');
              state.receipts.push(receipt); completed.add(childIndex); state.completedChildren = [...completed]; emit('resume_commit', baseDetails, 'success'); continue;
            }
          }
          let firstContext = null;
          if (childIndex === 0 && authoritativeRecords && initialContextRevision !== null && initialContextRevision === contextReadRevision && child.expectedRevision === initialContextRevision && contextBinding(child) === initialContextBinding) {
            throwIfAborted(signal);
            if (summaryContext) {
              await this.repository.verifySummaryContext(child.scope, summaryContext.token, { check: () => throwIfAborted(signal) });
              firstContext = authoritativeRecords;
            } else if (await this.repository.getCommittedRevision(child.scope) === initialContextRevision) firstContext = authoritativeRecords;
          }
          const prepared = summaryContext && firstContext && plannedFirstRequest?.key === sha256(child) ? plannedFirstRequest.prepared : null;
          plannedFirstRequest = null;
          releaseContext();
          const { request, context, configuredLimit } = prepared ?? await this._prepareRequest(child, batch, { relevantRecords, authoritativeRecords: firstContext, signal });
          this.requestLog.push({ operationId: child.operationId, parentOperationId: batch.operationId, childIndex, sourceIds: child.sourceMessages.map(message => message.id) });
          baseDetails.inputLimit = configuredLimit;
          resultBinding = sha256({ sourceRevision: child.sourceRevision, scope: child.scope, rules: child.rules, focus: child.focusSpec, configVersion: child.configVersion });
          const prior = this.recoveryEnabled ? await this.repository.readPrivateTask?.(child.scope, child.operationId) : null;
          if (prior?.binding && prior.binding !== resultBinding) throw new ScopeConflictError('saved response source or rules changed');
          let skippedDetailRows = false;
          const reportSkipped = details => { skippedDetailRows = true; emit('records_skipped', { ...baseDetails, skippedRecords: details.skippedRecords ?? 0, skippedLinks: details.skippedLinks ?? 0, validationIssueCount: details.validationIssues.length, validationIssues: details.validationIssues }, 'warning'); };
          const keepResponse = async raw => {
            throwIfAborted(signal);
            if (skippedDetailRows || !this.recoveryEnabled || !this.repository.savePrivateTask) return;
            const previousPhase = phase; phase = 'response_saved';
            const patch = { binding: resultBinding, raw, retryModel: false };
            this.repository.retainPrivateResponse?.(child.scope, child.operationId, patch);
            try {
              await this.repository.savePrivateTask(child.scope, child.operationId, patch);
              emit('response_saved', baseDetails, 'info');
            } catch (error) {
              emit('checkpoint_warning', { ...baseDetails, ...errorDiagnostics(error), storageArtifact: 'response-cache' }, 'warning');
            }
            phase = previousPhase;
          };

          let raw, cachedForeignSource = false;
          if (prior?.raw !== undefined && !prior.retryModel) {
            if (isSavedDraftBundle(prior.raw)) {
              try {
                const allowed = new Set([...child.sourceMessages, ...child.bridgeMessages].map(m => m.id));
                const bound = bindDraftBundle(clone(prior.raw), { scope: child.scope, operationId: child.operationId, expectedRevision: child.expectedRevision, sourceRefs: evidenceRefsFor(child) });
                cachedForeignSource = invalidResponseSource(validateDraftBundle(bound, { allowedSourceIds: allowed, knownRecordIds: context.ids ?? new Set(), expectedSourceRefs: sourceRefsFor(child) }));
              } catch (error) {
                if (invalidResponseSource(error?.details)) cachedForeignSource = true;
              }
            }
            if (cachedForeignSource) {
              const patch = { retryModel: true };
              this.repository.retainPrivateResponse?.(child.scope, child.operationId, patch);
              await this.repository.savePrivateTask?.(child.scope, child.operationId, patch).catch(error => emit('checkpoint_warning', { ...baseDetails, ...errorDiagnostics(error), storageArtifact: 'response-cache' }, 'warning'));
              emit('resume_rejected_source', baseDetails, 'warning');
            } else {
              raw = prior.raw;
              emit('resume_response', baseDetails, 'success');
            }
          }

          throwIfAborted(signal);
          phase = 'response';
          const parentStartIndex = child.sourceMessages[0]?.index ?? child.childRange?.startIndex ?? 0;
          const parentEndIndex = child.sourceMessages.at(-1)?.index ?? child.childRange?.endIndex ?? parentStartIndex;
          let actualSends = 0;

          const readMemo2 = async (part, preparedPart, cached) => {
            if (cached !== undefined && isSavedDraftBundle(cached)) return clone(cached);
            const details = {
              ...baseDetails,
              startIndex: parentStartIndex,
              endIndex: parentEndIndex,
              sourceCount: part.sourceMessages.length,
              isSubslice: false,
              cacheReused: cached !== undefined,
              actualSends: actualSends + (cached === undefined ? 1 : 0),
            };
            phase = 'request';
            if (cached === undefined) actualSends++;
            const value = cached ?? await invoke(preparedPart.request, details, { allowTransientRetry: false });
            phase = 'response';
            throwIfAborted(signal);
            const bundle = await this.parseResponseEvidence(value, {
              parse: async answer => {
                if (isSavedDraftBundle(answer)) return clone(answer);
                const buffered = await bufferMemo2Response(answer);
                const text = memo2ResponseContent(buffered);
                const parsed = parseCompleteMemo2Yaml(text);
                return memo2ToDraftBundle(parsed, {
                  sourceMessages: part.sourceMessages, bridgeMessages: part.bridgeMessages,
                  customModules: this.customModules, starredFloors: this.starredFloors,
                  existingEventIndex: preparedPart.request.memo2Payload?.existingEventIndex ?? null,
                  existingFacts: preparedPart.context.authoritativeRecords?.entityFactChanges ?? [], proseCleanEnabled: this.proseCleanEnabled,
                });
              },
              onFailure: (responseExcerpt, error) => emit('response_excerpt', { ...details, ...errorDiagnostics(error), responseExcerpt }, 'warning'),
            });
            if (cached === undefined) await keepResponse(bundle);
            return bundle;
          };

          let parsed;
          try {
            parsed = await readMemo2(child, { request, context }, raw);
          } catch (error) {
            if (error && typeof error === 'object') {
              const errCat = error.details?.errorCategory ?? (
                error.code === 'PROVIDER_PERMISSION_DENIED' ? 'permission_denied' :
                error.code === 'MODEL_OUTPUT_TRUNCATED' ? 'output_truncated' :
                error.code === 'MODEL_OUTPUT_BLOCKED' ? 'output_blocked' :
                error.code === 'CANCELED' || error.name === 'AbortError' ? 'canceled' :
                error.code === 'TIMEOUT' ? 'network_transient' : 'unknown'
              );
              error.details = { ...(error.details ?? {}), errorCategory: errCat, innerHandled: true, isSubslice: false, actualSends };
            }
            throw error;
          }

          if (prior?.manualRetryRequired) {
            const patch = { manualRetryRequired: false };
            this.repository.retainPrivateResponse?.(child.scope, child.operationId, patch);
            await this.repository.savePrivateTask?.(child.scope, child.operationId, patch).catch(error => emit('checkpoint_warning', { ...baseDetails, ...errorDiagnostics(error), storageArtifact: 'response-cache' }, 'warning'));
          }

          phase = 'validate';
          const { output: identified, normalizedIdentifiers } = normalizeRecordIdentifiers(parsed);
          const { output: enumOutput, ...enumCounts } = normalizeSummaryEnums(identified);
          const { output, ...personaCounts } = normalizePersonaValidity(enumOutput);
          const counts = { ...(normalizedIdentifiers ? { normalizedIdentifiers } : {}), ...enumCounts, ...personaCounts };
          if (Object.values(counts).some(n => n > 0)) emit('normalize', { ...baseDetails, ...counts }, counts.misplacedEvidenceKinds || counts.unknownEvidenceTypes || counts.unknownKnowledgeMetadata || counts.unknownPersonaContexts || counts.restrictedPersonaScopes || counts.unknownEventPerspectives ? 'warning' : 'success');
          ensureAllCategories(output);

          const sourceRefs = sourceRefsFor(child);
          const bindOutput = value => bindDraftBundle(this.isolateIds ? isolateDraftIds(value, child.scope, child.operationId, request.relevantRecords.events) : value, {
            scope: child.scope,
            operationId: child.operationId,
            expectedRevision: child.expectedRevision,
            parentRange: child.parentRange,
            childRange: child.childRange,
            sourceRefs: evidenceRefsFor(child),
            sourceFloorIndices: [...child.sourceMessages, ...child.bridgeMessages].map(m => ({ sourceId: m.id, fragmentId: m.fragmentId, index: m.index })),
            sourceTexts: [...child.sourceMessages, ...child.bridgeMessages].map(m => ({ sourceId: m.id, fragmentId: m.fragmentId, text: m.text })),
            readingConfig: child.rules?.narrativeExtraction,
            requireKnowledgeEvidence: false,
            sourceRevision: child.sourceRevision,
            configVersion: child.configVersion,
            rulesVersion: child.rulesVersion,
            focusVersion: focusFingerprint(child.focusSpec, child.focusVersion),
            correctionAuthorizations,
          });
          let bundle = withSummaryRowIsolation(output, bindOutput, reportSkipped);
          const detailRows = DRAFT_CATEGORIES.flatMap(k => Array.isArray(bundle[k]) ? bundle[k] : []);
          const timeCorrections = detailRows.flatMap(r => (r.timeCorrections ?? []).map(c => ({ recordId: r.id, path: c.path, sourceId: c.sourceId, method: c.method })));
          if (timeCorrections.length) emit('validate', { ...baseDetails, sourceTimeCorrections: timeCorrections.length }, 'info');
          emit('character_details', { ...baseDetails, journalCount: detailRows.filter(r => r.innerLife?.text).length, stageObservations: detailRows.filter(r => r.innerLife?.origin === 'stage_observation').length, rejectedDialogues: detailRows.reduce((n, r) => n + (r.detailWarnings?.rejectedDialogues ?? 0), 0) }, detailRows.some(r => r.detailWarnings?.rejectedDialogues) ? 'warning' : 'info');
          resolveEventMerges(bundle, request.relevantRecords, { deferUnresolved: true, stageCrossBatch: this.stageCrossBatchMerges, onDeferred: ({ eventIndex, reason }) => emit('merge_deferred', { ...baseDetails, validationIssueCount: 1, validationIssues: [{ path: `events[${eventIndex}].mergeInto`, reason }] }, 'info') });

          emit('validate', baseDetails);
          bundle.coverage.sourceRefs = clone(sourceRefs);
          const validationOptions = {
            expectedBinding: { scope: child.scope, operationId: child.operationId, expectedRevision: child.expectedRevision },
            allowedSourceIds: new Set([...child.sourceMessages, ...child.bridgeMessages].map(message => message.id)),
            knownRecordIds: context.ids ?? new Set(),
            existingFacts: context.authoritativeRecords?.entityFactChanges ?? [],
            expectedSourceRefs: sourceRefs,
            enforceCorrectionAuthority: true,
            trustedCorrectionIds: correctionAuthorizations,
            newSourceIds: child.sourceMessages.map(message => message.id),
          };
          let validation = validateDraftBundle(bundle, validationOptions);
          const tryQuarantineEnums = async () => {
            if (validation.valid) return;
            const quarantined = quarantineInvalidEnums(bundle, validation);
            if (!quarantined.paths.length) return;
            bundle = quarantined.output;
            validation = validateDraftBundle(bundle, validationOptions);
            await keepResponse(bundle);
            emit('records_deferred', { ...baseDetails, deferredRecords: quarantined.paths.length, enumQuarantined: quarantined.paths.length }, 'warning');
          };
          const deferred = deferCommitmentStates(bundle, validation);
          if (deferred.paths.length) {
            bundle = deferred.output;
            validation = validateDraftBundle(bundle, validationOptions);
            await keepResponse(bundle);
          }
          const deferredCommitments = (bundle.commitmentChanges ?? []).filter(r => r.state === 'unknown').length;
          const deferredKnowledge = (bundle.awarenessChanges ?? []).filter(r => r.knowledgeReview?.status === 'pending').length;
          const deferredCount = deferredCommitments + deferredKnowledge;
          if (deferredCount) emit('records_deferred', { ...baseDetails, deferredRecords: deferredCount, deferredCommitments, deferredKnowledge }, 'warning');
          await tryQuarantineEnums();
          while (!validation.valid) {
            const isolated = discardInvalidDetailRows(bundle, validation);
            if (isolated.skippedRecords) {
              bundle = isolated.output; reportSkipped(isolated);
            } else {
              const links = discardInvalidFloorEventLinks(bundle, validation, validationOptions);
              if (!links.skippedLinks) break;
              bundle = links.output; reportSkipped(links);
            }
            validation = validateDraftBundle(bundle, validationOptions);
          }
          await tryQuarantineEnums();
          if (!validation.valid) throw new ValidationError('summary DraftBundle failed validation', validation);
          const coverage = coverageState(bundle.coverage, sourceRefs);
          if (!coverage.complete && !state.partialSummary) {
            const incomplete = new ValidationError('summary coverage is incomplete; unprocessed source range must be resumed', { coverage });
            incomplete.code = 'COVERAGE_INCOMPLETE';
            throw incomplete;
          }
          throwIfAborted(signal);
          if (state.partialSummary && !DRAFT_CATEGORIES.some(k => k !== 'coverage' && bundle[k]?.length)) throw new ValidationError('no source-verified content remains');

          phase = 'commit'; emit('commit', baseDetails);
          const receipt = await this.repository.commitBundle(bundle, { scope: child.scope, expectedRevision: child.expectedRevision, sourceRevision: child.sourceRevision });
          state.receipts.push(receipt);
          completed.add(childIndex);
          state.completedChildren = [...completed].sort((a, b) => a - b);
          if (typeof this.repository.saveCheckpoint === 'function') await this.repository.saveCheckpoint(batch.operationId, {
            status: 'running',
            scope: clone(batch.scope),
            sourceRevision: batch.sourceRevision,
            configVersion: String(batch.configVersion),
            rulesVersion: String(batch.rulesVersion),
            focusVersion: checkpointBinding.focusVersion,
            splitPlanFingerprint,
            splitPlan: clone(splitPlan),
            parentRange: clone(batch.parentRange),
            completedChildIndexes: state.completedChildren,
            failedChildIndexes: state.failedChildren,
            totalChildren: children.length,
            receipts: clone(state.receipts), ...(state.partialSummary ? { partialSummary: clone(state.partialSummary) } : {}),
          }).catch(error => emit('checkpoint_warning', { ...baseDetails, ...errorDiagnostics(error), storageArtifact: 'checkpoint' }, 'warning'));
          if (typeof onProgress === 'function') await onProgress(clone(state));
        } catch (error) {
          if (this.recoveryEnabled && !signal?.aborted && (phase === 'response' || (phase === 'request' && ['MODEL_OUTPUT_TRUNCATED', 'MODEL_OUTPUT_BLOCKED'].includes(error?.code))) && ['MODEL_OUTPUT_TRUNCATED', 'SUMMARY_RESPONSE_ERROR', 'SUMMARY_RESPONSE_INVALID', 'MODEL_OUTPUT_BLOCKED'].includes(error?.code)) {
            const patch = { retryModel: true };
            this.repository.retainPrivateResponse?.(child.scope, child.operationId, patch);
            await this.repository.savePrivateTask?.(child.scope, child.operationId, patch).catch(err => emit('checkpoint_warning', { ...baseDetails, ...errorDiagnostics(err), storageArtifact: 'checkpoint' }, 'warning'));
          }
          emit(error.details?.stage === 'validate' ? 'validate' : phase, { ...baseDetails, ...errorDiagnostics(error), code: signal?.aborted ? 'CANCELED' : error?.code, elapsedMs: this.now() - started }, signal?.aborted ? 'warning' : 'error');
          if (error?.name === 'AbortError' || error?.code === 'CANCELED' || signal?.aborted) {
            state.status = 'canceled';
            state.canceledChild = childIndex;
            if (typeof this.repository.saveCheckpoint === 'function') await this.repository.saveCheckpoint(batch.operationId, {
              status: 'canceled', scope: clone(batch.scope), sourceRevision: batch.sourceRevision, configVersion: String(batch.configVersion), rulesVersion: String(batch.rulesVersion), focusVersion: checkpointBinding.focusVersion, splitPlanFingerprint, splitPlan: clone(splitPlan), completedChildIndexes: [...completed].sort((a, b) => a - b), failedChildIndexes: state.failedChildren, totalChildren: children.length, receipts: clone(state.receipts),
            }).catch(e => emit('checkpoint_warning', { ...errorDiagnostics(e), storageArtifact: 'checkpoint' }, 'warning'));
            throw (error?.name === 'AbortError' ? error : abortError());
          }
          if (error?.code === 'COVERAGE_INCOMPLETE') {
            state.status = 'partial';
            state.partialChild = childIndex;
            state.unprocessedChildren = [...new Set([...(state.unprocessedChildren ?? []), childIndex])];
            if (typeof this.repository.saveCheckpoint === 'function') await this.repository.saveCheckpoint(batch.operationId, {
              status: 'partial', scope: clone(batch.scope), sourceRevision: batch.sourceRevision, configVersion: String(batch.configVersion), rulesVersion: String(batch.rulesVersion), focusVersion: checkpointBinding.focusVersion, splitPlanFingerprint, splitPlan: clone(splitPlan), parentRange: clone(batch.parentRange), completedChildIndexes: [...completed].sort((a, b) => a - b), failedChildIndexes: state.failedChildren, partialChildIndexes: state.unprocessedChildren, totalChildren: children.length, receipts: clone(state.receipts), coverage: clone(error.details?.coverage ?? null),
            }).catch(e => emit('checkpoint_warning', { ...errorDiagnostics(e), storageArtifact: 'checkpoint' }, 'warning'));
            throw error;
          }
          state.status = 'failed';
          state.failedChildren.push(childIndex);
          if (typeof this.repository.saveCheckpoint === 'function') await this.repository.saveCheckpoint(batch.operationId, {
            status: 'failed', scope: clone(batch.scope), sourceRevision: batch.sourceRevision, configVersion: String(batch.configVersion), rulesVersion: String(batch.rulesVersion), focusVersion: checkpointBinding.focusVersion, splitPlanFingerprint, splitPlan: clone(splitPlan), completedChildIndexes: [...completed].sort((a, b) => a - b), failedChildIndexes: state.failedChildren, totalChildren: children.length, receipts: clone(state.receipts), error: { code: error.code, message: error.message },
          }).catch(e => emit('checkpoint_warning', { ...errorDiagnostics(e), storageArtifact: 'checkpoint' }, 'warning'));
          throw error;
        }
      }
      state.status = 'done';
      state.completedAt = this.now();
      if (typeof this.repository.saveCheckpoint === 'function') await this.repository.saveCheckpoint(batch.operationId, {
        status: 'done', scope: clone(batch.scope), sourceRevision: batch.sourceRevision, configVersion: String(batch.configVersion), rulesVersion: String(batch.rulesVersion), focusVersion: checkpointBinding.focusVersion, splitPlanFingerprint, splitPlan: clone(splitPlan), parentRange: clone(batch.parentRange), completedChildIndexes: state.completedChildren, failedChildIndexes: [], totalChildren: children.length, receipts: clone(state.receipts), ...(state.partialSummary ? { partialSummary: clone(state.partialSummary) } : {}),
      }).catch(e => emit('checkpoint_warning', { ...errorDiagnostics(e), storageArtifact: 'checkpoint' }, 'warning'));
      if (this.recoveryEnabled) for (const child of children) if (child.operationId !== batch.operationId) await this.repository.clearPrivateTask?.(batch.scope, child.operationId).catch(error => emit('checkpoint_warning', { ...errorDiagnostics(error), storageArtifact: 'checkpoint' }, 'warning'));
      return state;
    } finally { releaseContext(); }
  }

  async run(batch, options = {}) { return this.process(batch, options); }
  async summarize(batch, options = {}) { return this.process(batch, options); }
}

export { modelInvoker };
