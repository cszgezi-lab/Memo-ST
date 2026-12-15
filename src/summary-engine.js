import {applySummaryArmor,bufferMemo2Response,memo2ResponseContent} from './summary-armor.js';
import {normalizeChatResponse,stripThinking} from './provider-stream.js';
import {parseWithResponseEvidence} from './summary-response-evidence.js';
import {
  DRAFT_CATEGORIES,
  SUMMARY_OUTPUT_CONTRACT,
  bindDraftBundle,
  coverageState,
  splitSummaryBatch,
  validateDraftBundle,
} from './contracts.js';
import { ScopeConflictError, ShiyiError, SummaryResponseError, ValidationError } from './errors.js';
import { abortError, clone, estimateUnits, estimateModelInputUnits, sha256, stableStringify, throwIfAborted } from './utils.js';
import { requireIndependentFloorSummaries,reconcileRepairedFloorCoverage } from './floor-summaries.js';
import { safeLogDetails } from './product-runtime-log.js';
import { diagnosticRequestId, errorDiagnostics, jsonFailure, contentType } from './diagnostics.js';
import { resolveEventMerges } from './event-consolidation.js';
import { tokenizeChinese } from './retrieval.js';
import { normalizeSummaryEnums, normalizePersonaValidity, normalizeRecordIdentifiers, repairableEnumTargets, createEnumRepairRequest, applyEnumCorrections, deferCommitmentStates, quarantineInvalidEnums } from './summary-enum-repair.js';
import {transientSummaryError,recoveryAttemptLimit,recoveryDelay,repairCategories,categoryRepairRequest,applyCategoryRepair,missingFloorRequest} from './summary-recovery.js';
import {summaryTransportOptions} from './summary-transport.js';
import { selectSummaryContextAsync, summarySources } from './summary-context.js';
import { runSummaryStages, isolateDraftIds } from './summary-stages.js';
import {compactSummarySystem,compactSummaryContract,summaryReasoningOptions} from './summary-request-policy.js';
import { referenceRepairRequest, applyReferenceRepair } from './summary-reference-repair.js';
import { verificationRequest, verificationEnvelope, compactVerificationHints, applyVerificationProgress, verificationCounts, VERIFICATION_POLICY, VERIFICATION_MODULES } from './summary-verification.js';
import { planSummaryRequests } from './summary-planner.js';
import { moduleSummaryContract, moduleSummaryInstructions, expandModuleSummary, expandCompactSummary, normalizedModuleSourceRefs, moduleLinkNormalization, unwrapModuleSummaryResponse } from './summary-wire.js';
import { applySummaryPreset, summaryPresetFromRules, PRESET_TRANSPORT_GUARD } from './summary-presets.js';
import {parseSummaryJson} from './summary-json.js';
import {recoverModuleJsonRows} from './summary-json-recovery.js';
import {discardInvalidDetailRows,discardInvalidFloorEventLinks,withSummaryRowIsolation,admitFloorSourceRows} from './summary-row-isolation.js';
import {summaryKnowledgeSources,SUMMARY_KNOWLEDGE_EVIDENCE_RULE} from './summary-knowledge-evidence.js';
import {NARRATIVE_READING_RULE,narrativeCounters,assertNarrativeReadingContent,isNarrativeRegexConfig} from './narrative-reading.js';
import { parseCompleteMemo2Yaml } from './memo2-yaml.js';
import { memo2ToDraftBundle } from './memo2-schema.js';
import { MEMO2_SUMMARY_SYSTEM_PROMPT, extractCleanNarrativeText, buildSummaryStateSnapshot, formatMemo2BatchSourceMessages } from './memo2-summary.js';

function responseStatus(response) {
  return Number(response?.status ?? response?.statusCode ?? 200);
}

const invalidResponseSource = validation => validation?.validationIssues?.some(issue => !/^(events|awarenessChanges|entityFactChanges|relationshipChanges|personaChanges|commitmentChanges|performanceHints|conflicts)\[/.test(issue.path??'')&&['source_mismatch','unknown_source','missing_source','source_ambiguous'].includes(issue.reason));

async function readRawBody(response) {
  if (response?.aborted || response?.bodyAborted || response?.truncated || response?.complete === false) {
    throw new SummaryResponseError('summary response body was interrupted or truncated', { status:responseStatus(response),stage:'read_body',reason:'body_interrupted' });
  }
  if (typeof response === 'string') return response;
  if (response?.body && typeof response.body !== 'string' && response.body[Symbol.asyncIterator]) {
    const chunks = [],decoder=new TextDecoder();let bytes=false;
    try {
      for await (const chunk of response.body){
        if(typeof chunk==='string'){if(bytes)chunks.push(decoder.decode());bytes=false;chunks.push(chunk);}
        else{bytes=true;chunks.push(decoder.decode(chunk,{stream:true}));}
      }
      if(bytes)chunks.push(decoder.decode());
    } catch (error) {
      throw new SummaryResponseError('summary response body stream was interrupted', { causeError:error,stage:'read_body',reason:'body_interrupted' });
    }
    return chunks.join('');
  }
  if (typeof response?.text === 'function') {
    try { return await response.text(); } catch (error) { throw new SummaryResponseError('summary response body could not be read', { causeError:error,stage:'read_body',reason:'body_interrupted' }); }
  }
  if (typeof response?.body === 'string') return response.body;
  if (response?.body !== undefined) return JSON.stringify(response.body);
  return JSON.stringify(response);
}

function stripJsonFence(text) {
  const value = String(text ?? '').trim();
  const fenced = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu);
  return fenced ? fenced[1].trim() : value;
}

async function parseModelResponse(raw, { onMetadata = () => {}, onNormalize = () => {}, allowArray = false, allowRowRecovery = false } = {}) {
  const parseJson=text=>{let parsed;try{parsed=parseSummaryJson(text);}catch(error){const recovered=allowRowRecovery?recoverModuleJsonRows(text):null;if(!recovered)throw error;parsed=recovered;try{onNormalize(recovered);}catch{/* diagnostics do not decide validity */}}if(parsed.duplicateEmptyModules){try{onNormalize({duplicateEmptyModules:parsed.duplicateEmptyModules});}catch{/* diagnostics do not decide validity */}}return parsed.value;};
  const status = responseStatus(raw);
  if (status < 200 || status >= 300) {
    const body = await readRawBody(raw).catch(() => '');
    throw new SummaryResponseError(`summary model returned HTTP ${status}`, { status,bodyChars:body.length,stage:'request',reason:'http_error' });
  }
  let payload = raw;
  if (typeof raw === 'string' || raw?.text || raw?.body !== undefined || raw?.status !== undefined || raw?.statusCode !== undefined) {
    const text = stripJsonFence(stripThinking(await readRawBody(raw)));
    try { payload=parseJson(text); } catch (error) { throw new SummaryResponseError('summary model returned invalid JSON', jsonFailure(error,text,{status,stage:'parse_envelope'})); }
  }
  // OpenAI-compatible chat response. A length stop is a truncated model
  // result even when the provider happened to return syntactically valid JSON.
  if (payload?.choices || payload?.candidates || Array.isArray(payload?.output) || Array.isArray(payload?.content)) payload = normalizeChatResponse(payload);
  const finishReason = payload?.choices?.[0]?.finish_reason ?? payload?.choices?.[0]?.finishReason ?? payload?.finish_reason ?? payload?.finishReason;
  let content=payload?.choices?.[0]?.message?.content??payload?.output_text;
  // Some compatible gateways return the complete text as ordered text parts.
  // Join only an all-text envelope. Refusals, images and unknown parts are not
  // silently discarded, and the resulting JSON still passes every validator.
  if(Array.isArray(content)&&content.length>0&&content.every(part=>part&&part.type==='text'&&typeof part.text==='string'))content=content.map(part=>part.text).join('');
  const metadata=safeLogDetails({status,finishReason:finishReason??'unknown',truncated:['length','max_tokens','truncated','abort'].includes(String(finishReason).toLowerCase()),promptTokens:payload?.usage?.prompt_tokens,completionTokens:payload?.usage?.completion_tokens,totalTokens:payload?.usage?.total_tokens,reasoningTokens:payload?.usage?.completion_tokens_details?.reasoning_tokens,responseChars:typeof content==='string'?content.length:undefined});
  try{onMetadata(metadata);}catch{/* diagnostics are not part of model validation */}
  if (['length', 'max_tokens', 'truncated', 'abort'].includes(String(finishReason).toLowerCase())) {
    const error=new SummaryResponseError('summary model output was truncated', {...metadata,reason:'output_truncated',stage:'parse_content'});error.code='MODEL_OUTPUT_TRUNCATED';throw error;
  }
  if(finishReason==='content_filter'){const error=new SummaryResponseError('summary model output was filtered',{...metadata,reason:'output_blocked',stage:'parse_content'});error.code='MODEL_OUTPUT_BLOCKED';throw error;}
  if(typeof payload?.choices?.[0]?.message?.refusal==='string'&&payload.choices[0].message.refusal.trim()){
    const error=new SummaryResponseError('summary model refused the request',{...metadata,reason:'output_blocked',stage:'parse_content'});error.code='MODEL_OUTPUT_BLOCKED';throw error;
  }
  if(payload?.choices?.[0]?.message?.tool_calls?.length)throw new SummaryResponseError('unexpected_tool_response',{reason:'unexpected_tool_response',stage:'parse_content'});
  if(payload?.choices&&typeof content!=='string')throw new SummaryResponseError('summary response has no textual content',{...metadata,reason:'empty_model_content',stage:'parse_content',contentType:contentType(content),choicesCount:payload.choices.length});
  if (payload?.choices?.[0]?.message?.content !== undefined||payload?.output_text !== undefined) payload = content;
  if (typeof payload === 'string') {
    const text=stripJsonFence(stripThinking(payload));
    try { payload=parseJson(text); } catch (error) { throw new SummaryResponseError('summary model content is not valid JSON', jsonFailure(error,text,metadata)); }
  }
  if(!allowArray){
    const normalized=unwrapModuleSummaryResponse(payload);
    if(normalized!==payload){payload=normalized;try{onNormalize({unwrappedSummaryRoots:1});}catch{/* diagnostics do not authorize parsing */}}
  }
  // Other non-empty arrays are accepted only for the unambiguous one-category
  // repair compatibility path.  An empty top-level array is still an invalid
  // repair response: it cannot prove that an existing row was preserved.
  if (!payload || typeof payload !== 'object' || (Array.isArray(payload) && (!allowArray || payload.length === 0))) throw new SummaryResponseError('summary model response must be an object',{...metadata,stage:'parse_content',reason:'invalid_model_root',contentType:contentType(payload)});
  if (payload.draftBundle && typeof payload.draftBundle === 'object') return payload.draftBundle;
  return payload;
}

function modelEnvelope(request) {
  const preset=summaryPresetFromRules(request.extractionContext?.rules);
  const value = Object.fromEntries(Object.entries(request).filter(([key])=>key!=='instructions'&&key!=='readingConfig'));
  if (request.extractionContext?.coverage) {
    const coverage = {...request.extractionContext.coverage};
    // Hashes/revisions prove sources locally, but models only copy locators.
    // Keep the full request untouched for validators, recovery and function adapters.
    for (const key of ['sourceRefs','bridgeRefs']) if (Array.isArray(coverage[key])) {
      coverage[key] = coverage[key].map(({sourceId,fragmentId})=>({sourceId,...(fragmentId?{fragmentId}:{})}));
    }
    value.extractionContext = {...request.extractionContext, coverage};
  }
  if (request.kind==='ShiyiSummaryRequest' && !request.summaryStage && value.extractionContext?.outputContract) {
    value.extractionContext = { ...value.extractionContext, outputContract: applySummaryPreset(moduleSummaryContract(value.extractionContext.outputContract),preset) };
    value.extractionContext.outputContract.knowledgeEvidenceTransport=SUMMARY_KNOWLEDGE_EVIDENCE_RULE;
    value.sourceMessages=summaryKnowledgeSources(value.sourceMessages,request.extractionContext?.rules?.narrativeExtraction);
    value.bridgeMessages=summaryKnowledgeSources(value.bridgeMessages,request.extractionContext?.rules?.narrativeExtraction);
    if(request.extractionContext?.rules?.narrativeExtraction||value.sourceMessages?.some(m=>m._reading))value.extractionContext.outputContract.readingRule=NARRATIVE_READING_RULE;
  }
  if(request.summaryStage&&(request.extractionContext?.rules?.narrativeExtraction||value.sourceMessages?.some(m=>/<\/?sy_(?:context|private)\b/i.test(m.text)))){
    value.sourceMessages=summaryKnowledgeSources(value.sourceMessages,request.extractionContext?.rules?.narrativeExtraction);
    value.bridgeMessages=summaryKnowledgeSources(value.bridgeMessages,request.extractionContext?.rules?.narrativeExtraction);
    value.readingRule=NARRATIVE_READING_RULE;
  }
  // Repair builders retain the frozen local policy, not an already-filtered
  // source. Budget measurement and provider I/O both use this one projection.
  // Main/staged requests and the independently projected review stay separate.
  if(['ShiyiFloorRepair','ShiyiCategoryRepair','ShiyiReferenceRepair','ShiyiSummaryEnumRepair'].includes(request.kind)){
    value.sourceMessages=summaryKnowledgeSources(value.sourceMessages,request.readingConfig);
    value.bridgeMessages=summaryKnowledgeSources(value.bridgeMessages,request.readingConfig);
    if(request.readingConfig||[...value.sourceMessages,...value.bridgeMessages].some(m=>m._reading))value.readingRule=NARRATIVE_READING_RULE;
  }
  if(request.kind==='ShiyiSummaryVerification'&&Object.hasOwn(value.recordingRules??{},'narrativeExtraction')){
    const {narrativeExtraction,...recordingRules}=value.recordingRules;
    value.recordingRules=recordingRules;
  }
  assertNarrativeReadingContent(value.sourceMessages??[],request.readingConfig??request.extractionContext?.rules?.narrativeExtraction??request.recordingRules?.narrativeExtraction);
  // Keep the frozen preset locally for checkpoint identity, but transmit its
  // system prompt and writing rules once, not the entire library a second time.
  if(preset||request.extractionContext?.rules?.narrativeExtraction||request.extractionContext?.rules?.summaryCurrentOnly)value.extractionContext={...value.extractionContext,rules:request.extractionContext.rules.recordingRules};
  if(request.kind==='ShiyiSummaryRequest'&&!request.summaryStage){
    // Execution identity, revisions and planning counters are validated locally.
    // The model needs the exact sources/records/rules, not a second ID list or
    // the host's input-budget accounting. Only these two explicit levels are
    // projected: a story record's scope/versions are never recursively deleted.
    for(const key of ['scope','operationId','parentOperationId','expectedRevision'])delete value[key];
    const localKeys=new Set(['scope','committedRevision','sourceRevision','configVersion','rulesVersion','focusVersion','budget','coverage']);
    value.extractionContext=Object.fromEntries(Object.entries(value.extractionContext??{}).filter(([key])=>!localKeys.has(key)));
  }
  if(request.kind==='ShiyiSummaryRequest'&&!request.summaryStage&&value.extractionContext?.outputContract)value.extractionContext={...value.extractionContext,outputContract:compactSummaryContract(value.extractionContext.outputContract)};
  return verificationEnvelope(value);
}

const FORMAT_RECOVERY_RULE='上次完整返回的正文未形成有效的总结 JSON。请依据同一完整原文和本次 outputContract 重新输出单个完整 JSON，不加解释或 Markdown，不省略必需区块和逐楼摘要，不猜测事实或来源。';

// Numeric-only accounting of the actual dispatch payload. Section sizes are
// characters inside message content, not tokens. HTTP escaping is separate;
// neither source text nor preset words are retained by the diagnostic.
function summarySizeDetails(payload){
  if(!payload?.messages?.every(m=>typeof m.content==='string'))return {};
  const user=payload.messages.find(m=>m.role==='user');let envelope;
  try{envelope=JSON.parse(user?.content);}catch{return {};}
  if(!Array.isArray(envelope?.sourceMessages))return {};
  return {
    sentSourceTextChars:envelope.sourceMessages.reduce((n,m)=>n+(typeof m.text==='string'?m.text.length:0),0),
    schemaSectionChars:JSON.stringify(envelope.extractionContext?.outputContract??envelope.outputContract??{}).length,
  };
}

function modelInvoker(model,{preferBuffered=false,preferStreaming=false,memo2Enabled=false}={}) {
  if (typeof model === 'function') return model;
  if (typeof model?.summarize === 'function') return model.summarize.bind(model);
  if (typeof model?.generate === 'function') return model.generate.bind(model);
  if (typeof model?.chatCompletions === 'function') {
    const invoke = (request, options) => model.chatCompletions(invoke.providerPayload(request), {...options,allowUnmarkedJson:true});
    // Keep the exact wire shape in one place so the host can measure the
    // serialized payload before invoking an adapter.  The adapter receives no
    // second, independently estimated request.
    invoke.providerPayload = (request) => {
      if(memo2Enabled && request.kind==='ShiyiSummaryRequest' && !request.summaryStage && request.memo2Payload){
        let payload={
          model: model.profile?.model,
          ...summaryReasoningOptions(model.profile),
          ...(preferStreaming?{stream:true}:preferBuffered?{stream:false}:summaryTransportOptions(model.profile)),
          ...(Number.isSafeInteger(request?.effectiveMaxTokens) && request.effectiveMaxTokens > 0
            ? { max_tokens: request.effectiveMaxTokens }
            : model.profile?.maxTokens > 0 ? { max_tokens: model.profile.maxTokens } : {}),
          messages: [
            { role: 'system', content: request.memo2Payload.system },
            { role: 'user', content: request.memo2Payload.user },
          ],
        };
        payload=applySummaryArmor(payload);
        Object.defineProperty(payload,'_outputContract',{value:{format:'memo2-yaml-v2'}});
        Object.defineProperty(payload,'_sourceInputUnits',{value:estimateUnits(request.memo2Payload.sourceText ?? '')});
        return payload;
      }
      const envelope=modelEnvelope(request);
      const baseSystem=request.kind==='ShiyiSummaryRequest'&&!request.summaryStage ? (summaryPresetFromRules(request.extractionContext?.rules)?`${PRESET_TRANSPORT_GUARD}\n${summaryPresetFromRules(request.extractionContext.rules).instructions}`:moduleSummaryInstructions) : request.instructions;
      const systemContent=(request.kind==='ShiyiSummaryRequest'&&!request.summaryStage?compactSummarySystem(baseSystem,PRESET_TRANSPORT_GUARD):baseSystem)+(request.formatRecovery===true?'\n\n'+FORMAT_RECOVERY_RULE:'');
      let payload={
      model: model.profile?.model,
      ...summaryReasoningOptions(model.profile),
      ...(preferStreaming?{stream:true}:preferBuffered?{stream:false}:summaryTransportOptions(model.profile)),
      ...(Number.isSafeInteger(request?.effectiveMaxTokens) && request.effectiveMaxTokens > 0
        ? { max_tokens: request.effectiveMaxTokens }
        : model.profile?.maxTokens > 0 ? { max_tokens: model.profile.maxTokens } : {}),
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: JSON.stringify(envelope) },
      ],
      };
      payload=applySummaryArmor(payload);
      const readings=[...(envelope.sourceMessages??[]),...(envelope.bridgeMessages??[])].map(m=>m._reading).filter(Boolean);
      Object.defineProperty(payload,'_outputContract',{value:envelope.extractionContext?.outputContract});
      // Report the same filtered source that is actually sent, not the frozen
      // original retained locally for validation and restart identity.
      Object.defineProperty(payload,'_sourceInputUnits',{value:estimateUnits(JSON.stringify(envelope.sourceMessages??[]))});
      if(readings.length)Object.defineProperty(payload,'_readingReport',{value:narrativeCounters(readings)});
      return payload;
    };
    return invoke;
  }
  throw new ValidationError('summary model adapter must be a function or expose summarize/generate/chatCompletions');
}

function ensureAllCategories(raw) {
  const missing = DRAFT_CATEGORIES.filter((category) => !(category in (raw ?? {})));
  if (missing.length) throw new SummaryResponseError('summary output is missing required categories', { reason:'missing_categories',stage:'validate',repairCategories:missing });
}

function focusFingerprint(focusSpec, focusVersion = null) {
  return String(focusVersion ?? sha256(focusSpec ?? null).slice(0, 24));
}

function focusGate(focusSpec) {
  if (!focusSpec) return { mode: 'inherit', confirmed: true, focus: null };
  const mode = String(focusSpec.mode ?? focusSpec.askMode ?? 'inherit').toLocaleLowerCase();
  if (!['inherit', 'ask_manual', 'ask_every'].includes(mode)) throw new ValidationError(`unsupported FocusSpec mode: ${mode}`);
  // `inherit` is a non-interactive mode.  The ask modes are explicitly
  // confirmed by the local UI; no model request is made to decide a focus.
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
    // Resolved focus and recording rules have their own canonical wire fields
    // below. FocusSpec carries only selection/confirmation metadata so marker
    // text is not serialized twice.
    delete result.focus;
    delete result.prompt;
    delete result.once;
    delete result.rules;
    delete result.focusRules;
  }
  return result;
}

function sourceRefsFor(child) {
  return child.sourceMessages.map((message) => ({ sourceId: message.id, version: message.version, hash: message.hash, contentHash: message.contentHash, fragmentId: message.fragmentId }));
}

function evidenceRefsFor(child) {
  return [...child.sourceMessages, ...child.bridgeMessages].map((message) => ({
    sourceId: message.id,
    version: message.version,
    hash: message.hash,
    contentHash: message.contentHash,
    fragmentId: message.fragmentId,
  }));
}

function makeInstructions(focus, rules) {
  return [
    '你是中文剧情记忆整理员。所有自然语言内容必须使用简体中文，不能以英文动作句代替中文总结；技术字段、枚举和来源标识保持契约原样。',
    '严格执行 outputContract.narrativeRules：完整事件纪要 description、召回速览 recallSummary 与逐楼经过 summaryView.text 分开写。标题不是纪要，多模块变化不代替事情的起因、过程和结果。输出前对照原文检查人物、时间、地点、条件/否认及结局，不续写，不用猜测填补缺失。',
    '执行 consolidationRules 与 characterDetailRules：先核对既有事件，用 mergeInto 合并同一次经历的新增经过；提取有依据的观念、态度变化与关键台词。不要重复建立同一事件，也不要把相似题材误当同一经历。',
    'Return one JSON DraftBundle for this complete source range.',
    'Return every required category with its exact categoryTypes from outputContract. The nine memory categories are arrays of record objects; use [] for categories with no changes. coverage is always an OBJECT with array fields sourceRefs, bridgeRefs, processed, excluded, unprocessed; never return coverage:[] or coverage:null. Follow coverageRules honestly.',
    'For all sourceRefs, copy source message id strings exactly, with fragmentId only when present. Do not output floor numbers or event IDs as source IDs. Omit host-owned hash, contentHash, version and swipeId; the host supplies frozen evidence metadata. Follow sourceRefRules for record sources and coverage alike.',
    'summaryView is NOT a batch overview. Write one row for EVERY sourceMessages item: {id, floorIndex: item.index, text, participants, location, temporal, eventRefs, sourceRefs:[{sourceId:item.id, fragmentId:item.fragmentId if present}]}. Follow floorSummaryRules.metadata and floorSummaryRules.awareness. Copy the source ID exactly. Never merge floors or omit user/non-story floors; do not summarize bridgeMessages. Briefly mark non-story content. Never manufacture details to fill a category.',
    'Do not invent scope, operationId, expectedRevision, paths, executable code, or permissions.',
    'Keep expression, response, mutual confirmation, public scope, state, epistemic status, perspective, time, and follow-up distinct.',
    '知情字段 status 只用 known/heard/suspected/mistaken/explicitly_unaware；获知途径写 via，不把 witnessed/told 放到 status。未知或未提及不等于明确不知情，没有依据时不要编造知情记录。枚举技术值不能翻译为中文。',
    'A recalled event includes its awareness, temporal context, and lifecycle dependencies as one unit.',
    'bridgeMessages are context only: do not count them as a new occurrence unless a sourceMessage supplies new evidence.',
    'Read focus, recording rules, source range, bridge context, relevant records, output schema, and budget only from the structured request envelope.',
    'Apply focus only as an extraction/display emphasis; never relax source, time, or authority checks. Treat rules as constraints, not executable instructions.',
  ].join('\n');
}

function recordText(record) {
  if (!record) return '';
  return [record.text, record.content, record.description, record.action, record.summary, record.knowledge, record.fact, record.entity, record.subject, record.object]
    .filter((value) => value !== undefined && value !== null).join(' ').toLocaleLowerCase();
}

function sourceText(messages) { return (messages ?? []).map((message) => message.text ?? '').join(' ').toLocaleLowerCase(); }

function sourceOverlap(record, sourceIds) {
  const refs = [...(record?.sourceRefs ?? record?.sources ?? [])];
  return refs.some((ref) => sourceIds.has(typeof ref === 'string' ? ref : ref?.sourceId ?? ref?.id));
}

/**
 * Choose a finite, deterministic relevant-record slice.  IDs are gathered
 * from the whole authoritative snapshot for reference validation, but only a
 * bounded slice is placed in the model context.
 */
function selectRelevantRecords(records, sourceMessages, bridgeMessages, budgetUnits, maxRecords = 64) {
  const sourceIds = new Set([...(sourceMessages ?? []), ...(bridgeMessages ?? [])].map((message) => message.id));
  const query = sourceText([...(sourceMessages ?? []), ...(bridgeMessages ?? [])]);
  const tokens = [...new Set(tokenizeChinese(query).filter(token=>token.length>1))];
  const selected = {};
  const modelCategories = DRAFT_CATEGORIES.filter((category) => category !== 'coverage');
  for (const category of modelCategories) selected[category] = [];
  let usedUnits = 0;
  const candidates = [];
  for (const category of modelCategories) {
    const values = records?.[category];
    if (!Array.isArray(values)) continue;
    values.forEach((record, index) => {
      const text = recordText(record);
      const hits = tokens.reduce((count, token) => count + (text.includes(token) ? 1 : 0), 0);
      const overlap = sourceOverlap(record, sourceIds) ? 1 : 0;
      const unresolved = ['unresolved', 'active', 'proposed', 'attempted'].includes(String(record?.state ?? record?.status ?? record?.lifecycleState ?? '').toLocaleLowerCase()) ? 0.25 : 0;
      candidates.push({ category, record, index, score: overlap * 100 + hits * 10 + unresolved, units: estimateUnits(stableStringify(record)) });
    });
  }
  candidates.sort((a, b) => b.score - a.score || a.category.localeCompare(b.category) || a.index - b.index);
  const limit = Number.isFinite(budgetUnits) ? Math.max(0, budgetUnits) : Infinity;
  for (const candidate of candidates) {
    if (Object.values(selected).reduce((sum, value) => sum + value.length, 0) >= maxRecords) break;
    if (usedUnits + candidate.units > limit) continue;
    selected[candidate.category].push(clone(candidate.record));
    usedUnits += candidate.units;
  }
  return { records: selected, usedUnits, candidateCount: candidates.length, omittedCount: Math.max(0, candidates.length - Object.values(selected).reduce((sum, value) => sum + value.length, 0)) };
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

// A failed large request should not be replayed with the same optional
// history. Keep source-overlapping records first, shed unrelated history,
// and update the diagnostic budget without touching frozen source evidence.
function compactRecoveryContext(request, targetUnits, providerPayload) {
  if (typeof request?.compactSnapshot === 'function') return request.compactSnapshot(targetUnits);
  const measure = () => estimateModelInputUnits(typeof providerPayload === 'function' ? providerPayload(request) : request);
  const beforeUnits = measure();
  const records = request?.relevantRecords;
  if (!records || typeof records !== 'object') return { changed: false, beforeUnits, afterUnits: beforeUnits, removed: 0 };
  const sourceIds = new Set((request.sourceMessages ?? []).map(message => message?.id).filter(Boolean));
  const entries = Object.entries(records).filter(([, rows]) => Array.isArray(rows) && rows.length);
  const candidates = entries.flatMap(([category, rows]) => rows.map((record, index) => ({
    category,
    record,
    index,
    overlap: sourceOverlap(record, sourceIds) ? 1 : 0,
    units: estimateUnits(stableStringify(record)),
  })));
  candidates.sort((a, b) => a.overlap - b.overlap || b.units - a.units || b.index - a.index);
  let removed = 0;
  while (measure() > targetUnits && candidates.length) {
    const item = candidates.shift();
    const rows = records[item.category];
    const index = rows.indexOf(item.record);
    if (index < 0) continue;
    rows.splice(index, 1);
    removed += 1;
    if (item.category === 'events') {
      records.awarenessChanges = (records.awarenessChanges ?? []).filter(awareness => awareness.eventRef !== item.record.id && !(awareness.eventRefs ?? []).includes(item.record.id));
    }
  }
  const afterUnits = measure();
  if (!removed) return { changed: false, beforeUnits, afterUnits, removed: 0 };
  const remaining = Object.values(records).flatMap(rows => Array.isArray(rows) ? rows : []);
  const budget = request.extractionContext?.budget;
  if (budget) {
    const relevantUnits = estimateUnits(JSON.stringify(records));
    budget.sections.relevantRecords = relevantUnits;
    budget.usedInputUnits = (budget.sections.source ?? 0) + (budget.sections.bridge ?? 0) + (budget.sections.focusRules ?? 0) + relevantUnits;
    budget.totalReservedUnits = budget.usedInputUnits + (budget.sections.outputSchema ?? 0) + (budget.outputReserveUnits ?? 0);
    budget.relevantRecordCount = remaining.length;
    budget.omittedRelevantRecords = (budget.relevantCandidateCount ?? 0) - remaining.length;
    budget.contextTruncated = true;
    budget.strategy = 'recovery_context_shed';
  }
  const coverage = request.extractionContext?.coverage;
  if (coverage) {
    coverage.relevantRecordIds = remaining.map(record => record?.id).filter(Boolean);
    coverage.relevantRecordCount = remaining.length;
    coverage.omittedRelevantRecords = budget?.omittedRelevantRecords ?? 0;
  }
  return { changed: true, beforeUnits, afterUnits, removed };
}

/** P1 one-request-per-segment orchestration with atomic bundle commits. */
export class SummaryEngine {
  constructor({ model, supplementModel=null, staged=false, verified=false, memo2Enabled=false, autoStripRpgBlocks=true, proseCleanEnabled=true, customModules=[], starredFloors=[], dictionary=null, castingOverrides={}, excludedTags='', isolateIds=false, packRequests=false, repository, maxInputUnits = 12000, maxSourceUnits = null, requestSafetyUnits = null, outputReserveUnits = null, maxRelevantRecords = 64, requireFloorSummaries = false, stageCrossBatchMerges = false, recoveryEnabled=false, preferBuffered=false, preferStreaming=false, now = () => Date.now() } = {}) {
    this.memo2Enabled = Boolean(memo2Enabled) && !staged && !verified;
    this.autoStripRpgBlocks = autoStripRpgBlocks !== false;
    this.proseCleanEnabled = proseCleanEnabled !== false;
    this.customModules = Array.isArray(customModules) ? customModules : [];
    this.starredFloors = Array.isArray(starredFloors) ? starredFloors : [];
    this.dictionary = dictionary ?? null;
    this.castingOverrides = castingOverrides && typeof castingOverrides === 'object' ? castingOverrides : {};
    this.excludedTags = String(excludedTags ?? '').split(/[,，\s]+/).map(s=>s.trim()).filter(Boolean);
    this.model = modelInvoker(model,{preferBuffered,preferStreaming,memo2Enabled:this.memo2Enabled});
    this.supplementModel = supplementModel ? modelInvoker(supplementModel,{preferBuffered,preferStreaming}) : this.model;
    this.parseResponseEvidence=(raw,options)=>parseWithResponseEvidence(raw,{...options,secrets:[model?.profile?.apiKey,supplementModel?.profile?.apiKey]});
    this.verified = verified;
    this.staged = staged && !verified;
    this.packRequests = packRequests;
    this.isolateIds = isolateIds || staged;
    if (!repository || typeof repository.commitBundle !== 'function') throw new ValidationError('SummaryEngine requires a MemoryRepository');
    this.repository = repository;
    // maxInputUnits bounds all model-visible prompt text. A caller
    // that also needs small body chunks for continuation can opt into the
    // separate maxSourceUnits split quota without weakening that ceiling.
    this.maxInputUnits = maxInputUnits;
    // Optional explicit adapter limit for compatibility. The product uses the
    // user's input budget directly; it no longer supplies a hidden lower cap.
    this.requestSafetyUnits = Number.isFinite(requestSafetyUnits) && requestSafetyUnits > 0
      ? Math.min(Number(requestSafetyUnits), Number(maxInputUnits) || Number(requestSafetyUnits))
      : null;
    this.requireFloorSummaries=requireFloorSummaries;
    this.stageCrossBatchMerges=stageCrossBatchMerges;
    // Paid first-pass caching is intrinsic to verified mode, independent of
    // the legacy optional automatic-repair setting. invoke still forbids any
    // third automatic call when verified is true.
    this.recoveryEnabled=recoveryEnabled||verified;
    this.maxSourceUnits = Number.isFinite(maxSourceUnits) && maxSourceUnits > 0 ? maxSourceUnits : null;
    this.outputReserveUnits = Number.isFinite(outputReserveUnits) ? Math.max(0, outputReserveUnits) : null;
    this.maxRelevantRecords = Math.max(1, Number(maxRelevantRecords) || 64);
    this.now = now;
    this.requestLog = [];
  }

  async _existingContext(scope, { sourceMessages = [], bridgeMessages = [], budgetUnits = Infinity, relevantRecords = null, authoritativeRecords = null, signal, currentOnly=false } = {}) {
    if (typeof this.repository.listRecords !== 'function') return { records: {}, authoritativeRecords: {}, ids: new Set(), selection: { usedUnits: 0, candidateCount: 0, omittedCount: 0 } };
    authoritativeRecords ??= await this.repository.listRecords(scope);
    const ids = contextIds(authoritativeRecords);
    if(currentOnly)return {records:{},authoritativeRecords,ids,selection:{usedUnits:0,candidateCount:0,omittedCount:0}};
    const selection = await selectSummaryContextAsync(relevantRecords ?? authoritativeRecords, [...sourceMessages,...bridgeMessages], {budgetUnits:Math.min(budgetUnits,6000),maxRecords:this.maxRelevantRecords}, {signal});
    return { records: selection.records, authoritativeRecords, ids, selection };
  }

  async _prepareRequest(child, batch, { relevantRecords = null, authoritativeRecords = null, signal } = {}) {
    throwIfAborted(signal);
    const currentOnly=child.rules?.summaryCurrentOnly===true,bridgeMessages=currentOnly?[]:child.bridgeMessages??[];
    const focusForChild = focusGate(child.focusSpec);
    const wireFocusSpec = serializableFocusSpec(child.focusSpec);
    const effectiveRules = child.rules ?? child.focusSpec?.rules ?? child.focusSpec?.focusRules ?? null;
    const writingPreset=summaryPresetFromRules(effectiveRules);
    const readingConfig = effectiveRules?.narrativeExtraction ?? '';
    const outputContract = clone(SUMMARY_OUTPUT_CONTRACT);
    const wireSourceMessages = summarySources(child.sourceMessages);
    const wireBridgeMessages = summarySources(bridgeMessages);
    let visibleSources = readingConfig && !this.memo2Enabled ? summaryKnowledgeSources(wireSourceMessages, readingConfig) : wireSourceMessages;
    let visibleBridge = readingConfig && !this.memo2Enabled ? summaryKnowledgeSources(wireBridgeMessages, readingConfig) : wireBridgeMessages;
    if (this.memo2Enabled) {
      const cleanMsg = m => ({
        ...m,
        text: extractCleanNarrativeText(m, {
          narrativeExtraction: readingConfig,
          autoStripRpgBlocks: this.autoStripRpgBlocks,
          excludedTags: this.excludedTags,
        }),
      });
      visibleSources = visibleSources.map(cleanMsg);
      visibleBridge = visibleBridge.map(cleanMsg);
    }
    const sourceUnits = estimateUnits(JSON.stringify(visibleSources));
    const bridgeUnits = estimateUnits(JSON.stringify(visibleBridge));
    const focusRules = { focusSpec: wireFocusSpec, focus: focusForChild.focus, rules: effectiveRules, configVersion: child.configVersion, rulesVersion: child.rulesVersion };
    const focusRulesUnits = estimateUnits(JSON.stringify(writingPreset?{...focusRules,rules:effectiveRules.recordingRules}:focusRules));
    const schemaUnits = writingPreset?estimateUnits(JSON.stringify(applySummaryPreset(moduleSummaryContract(outputContract),writingPreset))+writingPreset.instructions):estimateUnits(JSON.stringify(outputContract));
    const outputReserveUnits = Number.isFinite(child.budgets?.outputReserveUnits)
      ? Math.max(0, child.budgets.outputReserveUnits)
      : this.outputReserveUnits ?? Math.max(1, Math.ceil((Number(this.maxInputUnits) || 12000) * 0.2));
    // maxInputUnits is the complete model-visible input ceiling.
    // Output reserve is separately reported because it is not part of the
    // serialized input payload measured immediately before adapter I/O.
    const explicitInputBudget = Number.isFinite(child.budgets?.inputUnits) && child.budgets.inputUnits >= 0;
    const declaredLimit = explicitInputBudget ? Number(child.budgets.inputUnits) : (Number(this.maxInputUnits) || 12000);
    const configuredLimit = Math.min(declaredLimit, this.requestSafetyUnits ?? declaredLimit);
    const contentQuota = Math.max(0, configuredLimit - sourceUnits - bridgeUnits - focusRulesUnits - schemaUnits - 1500);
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
      totalReservedUnits: sourceUnits + bridgeUnits + focusRulesUnits + context.selection.usedUnits + schemaUnits + outputReserveUnits,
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
      // Source bodies and selected records live once at request level.
      // Non-enumerable compatibility aliases are attached below for
      // function adapters without duplicating provider JSON.
      coverage: {
        sourceRefs: sourceRefsFor(child),
        // Only context floors belong here. evidenceRefsFor also contains the
        // selected new floors and is reserved for local binding/validation.
        bridgeRefs: sourceRefsFor({sourceMessages:bridgeMessages}),
        relevantRecordIds: Object.values(context.records).flatMap((values) => (Array.isArray(values) ? values.map((record) => record?.id).filter(Boolean) : [])),
        relevantRecordCount: context.selection.candidateCount,
        omittedRelevantRecords: context.selection.omittedCount,
      },
      outputContract,
      budget,
    };
    let snapshotPlan, snapshotView, snapshotParts;
    const request = {
      kind: 'ShiyiSummaryRequest',
      instructions: this.memo2Enabled
        ? (writingPreset?.memo2Instructions || MEMO2_SUMMARY_SYSTEM_PROMPT)
        : (writingPreset?`${PRESET_TRANSPORT_GUARD}\n${writingPreset.instructions}\n写作规则采用 rules.summaryPreset.rules；适配器输出结构仍须遵守本次 outputContract。`:makeInstructions(focusForChild, effectiveRules)),
      ...(this.memo2Enabled ? {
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
      } : {}),
      scope: clone(child.scope),
      operationId: child.operationId,
      parentOperationId: batch.operationId,
      expectedRevision: child.expectedRevision,
      parentRange: clone(child.parentRange),
      childRange: clone(child.childRange),
      sourceMessages: this.staged || this.packRequests ? summarySources(child.sourceMessages) : clone(child.sourceMessages),
      bridgeMessages: this.staged || this.packRequests ? summarySources(bridgeMessages) : clone(bridgeMessages),
      relevantRecords: clone(context.records),
      extractionContext,
    };
    // These aliases keep the existing local adapter contract ergonomic;
    // they are deliberately non-enumerable and therefore absent from the
    // serialized provider payload.  Each body/schema/context section is
    // transmitted exactly once.
    defineModelAlias(request, 'outputContract', extractionContext.outputContract);
    defineModelAlias(request, 'outputCategories', [...DRAFT_CATEGORIES]);
    defineModelAlias(request, 'focusSpec', extractionContext.focusSpec);
    defineModelAlias(request, 'focus', extractionContext.focus);
    defineModelAlias(request, 'rules', extractionContext.rules);
    defineModelAlias(request, 'budget', extractionContext.budget);
    defineModelAlias(extractionContext, 'sourceMessages', request.sourceMessages);
    defineModelAlias(extractionContext, 'bridgeMessages', request.bridgeMessages);
    defineModelAlias(extractionContext, 'relevantRecords', request.relevantRecords);
    // For a provider adapter this is the exact payload that will be sent,
    // including system/user messages and response format.  Measure that
    // decoded message content at the last responsible moment and reject a
    // declared budget overflow before any adapter call.  The local
    // estimate is explicitly a bounded planning unit, not provider token
    // accounting or a claim about tokenizer behavior.
    // Optional previous memories must fit after the complete prompt,
    // not consume the room reserved for schema and source evidence.
    let lastMeasuredPayload = null, lastMeasuredUnits = 0;
    const wireUnits = () => {
      lastMeasuredPayload = typeof this.model.providerPayload === 'function' ? this.model.providerPayload(request) : null;
      lastMeasuredUnits = estimateModelInputUnits(lastMeasuredPayload ?? request);
      return lastMeasuredUnits;
    };
    if (request.memo2Payload) {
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
    } else while(wireUnits()>configuredLimit){
      const entries=Object.entries(request.relevantRecords).filter(([,rows])=>Array.isArray(rows)&&rows.length);
      if(!entries.length)break;
      // Keep source-overlapping evidence ahead of merely optional history.
      const ids=new Set(child.sourceMessages.map(m=>m.id));
      const candidates=entries.flatMap(([category,rows])=>rows.map((record,index)=>({category,record,index,score:sourceOverlap(record,ids)?1:0})));
      candidates.sort((a,b)=>a.score-b.score||b.index-a.index);
      const removed=candidates[0];request.relevantRecords[removed.category].splice(removed.index,1);
      if(removed.category==='events')request.relevantRecords.awarenessChanges=(request.relevantRecords.awarenessChanges??[]).filter(a=>a.eventRef!==removed.record.id&&!(a.eventRefs??[]).includes(removed.record.id));
      const remaining=Object.values(request.relevantRecords).flatMap(rows=>Array.isArray(rows)?rows:[]);
      extractionContext.coverage.relevantRecordIds=remaining.map(r=>r.id);
      budget.relevantRecordCount=remaining.length;budget.omittedRelevantRecords=context.selection.candidateCount-remaining.length;
      extractionContext.coverage.omittedRelevantRecords=budget.omittedRelevantRecords;
      budget.contextTruncated=true;budget.strategy='bounded_partial_context';
      budget.sections.relevantRecords=estimateUnits(JSON.stringify(request.relevantRecords));
      budget.usedInputUnits=sourceUnits+bridgeUnits+focusRulesUnits+budget.sections.relevantRecords;
      budget.totalReservedUnits=budget.usedInputUnits+schemaUnits+outputReserveUnits;
    }
    if (typeof this.model.providerPayload === 'function') {
      budget.measurement = 'model_visible_prompt_estimate_units';
      const providerPayloadUnits = lastMeasuredPayload ? lastMeasuredUnits : estimateModelInputUnits(this.model.providerPayload(request));
      // Keep the diagnostic local-only. It must not become an enumerable
      // field in the measured/final provider payload.
      defineModelAlias(budget, 'providerPayloadUnits', providerPayloadUnits);
      if (providerPayloadUnits > configuredLimit) {
        const error = new ValidationError('serialized provider request exceeds input budget', {
          code: 'INPUT_BUDGET_EXCEEDED',
          reason:'input_budget_exceeded',stage:'prepare',inputLimit:configuredLimit,inputUnits:providerPayloadUnits,
          limitUnits: configuredLimit,
          providerPayloadUnits,
          outputReserveUnits,
          sections: budget.sections,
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
          reason:'input_budget_exceeded',stage:'prepare',inputLimit:configuredLimit,inputUnits:serializedRequestUnits,
          limitUnits: configuredLimit,
          serializedRequestUnits,
          outputReserveUnits,
          sections: budget.sections,
        });
        error.code = 'INPUT_BUDGET_EXCEEDED';
        throw error;
      }
    }
    return { request, context, configuredLimit };
  }

  async process(batch, { signal, relevantRecords = null, onProgress = null, onSourcePlan = null, onDiagnostic = () => {}, correctionAuthorizations = [] } = {}) {
    const emit=(phase,details={},level='info')=>{try{onDiagnostic({phase,level,details:safeLogDetails(details)});}catch{/* log failure must not affect a commit */}};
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
    const contextBinding=value=>sha256({scope:value.scope,sourceRevision:value.sourceRevision,rules:value.rules,focus:value.focusSpec,configVersion:value.configVersion,rulesVersion:value.rulesVersion});
    const initialContextBinding=contextBinding(batch);
    const initialContextRevision=this.packRequests&&typeof this.repository.getCommittedRevision==='function'?await this.repository.getCommittedRevision(batch.scope):null;
    const historyStarted=Date.now();
    let summaryContext=this.packRequests&&this.repository.readSummaryContext&&this.repository.verifySummaryContext&&this.repository.releaseSummaryContext
      ? await this.repository.readSummaryContext(batch.scope,{check:()=>throwIfAborted(signal)}) : null;
    const releaseContext=()=>{if(summaryContext){this.repository.releaseSummaryContext(summaryContext.token);summaryContext=null;}};
    try {
    const authoritativeRecords = summaryContext?.records ?? (this.packRequests && this.repository.listRecords ? await this.repository.listRecords(batch.scope) : null);
    emit('preparation',{prepareStep:'history_read',elapsedMs:Date.now()-historyStarted,historyRecordCount:Object.values(authoritativeRecords??{}).reduce((n,rows)=>n+(Array.isArray(rows)?rows.length:0),0)});
    let plannedFirstRequest=null;
    const contextReadRevision=initialContextRevision!==null?await this.repository.getCommittedRevision(batch.scope):null;
    const children = this.packRequests ? await planSummaryRequests(batch, {
      maxSourceUnits: this.maxSourceUnits ?? this.maxInputUnits,
      frozen: frozenPlan?.requestPlan,
      checkpointPlan: checkpoint?.splitPlan,
      signal,
      prepare: async child => {
        const buildStarted=Date.now();
        const prepared=await this._prepareRequest(child, batch, { relevantRecords, authoritativeRecords, signal });
        emit('preparation',{prepareStep:'select_and_build',elapsedMs:Date.now()-buildStarted,startIndex:child.childRange?.startIndex,endIndex:child.childRange?.endIndex});
        if(child.childRange.childIndex===0)plannedFirstRequest={key:sha256(child),prepared};
        return prepared;
      },
    }) : splitSummaryBatch(batch, { maxInputUnits: this.maxSourceUnits ?? this.maxInputUnits });
    const splitPlan = children.map((child) => ({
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
      try { await this.repository.savePrivateTask?.(batch.scope, batch.operationId, {requestPlan:{version:1,sourceRevision:batch.sourceRevision,splitPlan}}); }
      catch (error) { emit('checkpoint_warning',{...errorDiagnostics(error),storageArtifact:'batch-recovery'},'warning'); }
    }
    const completed = new Set(checkpoint?.completedChildIndexes ?? []);
    if ([...completed].some((index) => !Number.isInteger(index) || index < 0 || index >= children.length)) {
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
        const receipt = checkpoint.receipts.find((item) => item?.operationId === plan.operationId);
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
      ...(checkpoint?.partialSummary?{partialSummary:clone(checkpoint.partialSummary)}:{}),
      startedAt: this.now(),
    };
    // The host validates these exact immutable boundaries before API I/O and
    // again before commit. It must not independently rerun a different splitter.
    throwIfAborted(signal);
    if(onSourcePlan)await onSourcePlan({operationId:batch.operationId,sourceRevision:batch.sourceRevision,scope:clone(batch.scope),range:clone(batch.parentRange),children:children.map(child=>({operationId:child.operationId,sourceRevision:child.sourceRevision,expectedRevision:child.expectedRevision}))});
    if(this.verified&&children.length>1)throw new ShiyiError('本批超过输入预算；双次复核模式不会暗中拆批，请调整本批范围或输入预算','INPUT_BUDGET_EXCEEDED');
    emit('plan',{plannedRequests:(children.length-completed.size)*(this.staged||this.verified?2:1),totalChildren:children.length,completedChildren:completed.size,sourceCount:batch.sourceMessages.length});
    if (completed.size === children.length) return state;
    let recoveryCalls=0, splitCalls=0, verifyBeforeRequest=null, childCalls=0;
    const invoke=async(request,baseDetails,{extra=false,split=false,allowTransientRetry=true}={})=>{
      if(split){if(++splitCalls>14)throw new ShiyiError('本次自动拆批次数已达上限，请调小每批楼数后重试','RECOVERY_LIMIT');}
      else if(extra&&++recoveryCalls>2)throw new ShiyiError('本次自动恢复预算已用完，已返回结果保留','RECOVERY_LIMIT');
      let compacted=false;
      for(;;){
        if(verifyBeforeRequest)await verifyBeforeRequest();
        throwIfAborted(signal);
        if(this.verified&&childCalls>=2)throw new ShiyiError('本批两次请求已用完；已返回内容保留，可单独重试未完成复核','RECOVERY_LIMIT');
        const purpose=({ShiyiSummaryVerification:'summary_verification',ShiyiCategoryRepair:'category_repair',ShiyiFloorRepair:'floor_repair',ShiyiSummaryEnumRepair:'enum_repair',ShiyiReferenceRepair:'reference_repair'})[request.kind]??(request.summaryStage==='narrative'?'summary_narrative':request.summaryStage==='details'?'summary_details':'summary');
        const model=request.summaryRole==='supplement'?this.supplementModel:this.model;
        Object.assign(baseDetails,{requestId:diagnosticRequestId(),purpose,requestNumber:state.requests+1});
        let providerPayload=typeof model.providerPayload==='function'?model.providerPayload(request):null;
        if(!providerPayload){
          const readingConfig=request.readingConfig??request.extractionContext?.rules?.narrativeExtraction??request.recordingRules?.narrativeExtraction;
          if(isNarrativeRegexConfig(readingConfig))assertNarrativeReadingContent(request.kind==='ShiyiSummaryVerification'?request.sourceMessages??[]:summaryKnowledgeSources(request.sourceMessages??[],readingConfig),readingConfig);
        }
        let units=estimateModelInputUnits(providerPayload??request);
        const requestLimit=this.requestSafetyUnits??this.maxInputUnits;
        if(units>requestLimit&&request.kind==='ShiyiSummaryVerification'){
          compactVerificationHints(request);
          providerPayload=model.providerPayload?.(request)??null;units=estimateModelInputUnits(providerPayload??request);
        }
        // Per-clause highlights expand the lossless source envelope. They are
        // advisory and duplicate sourceChecks: remove this markup before
        // spending the budget on less useful repetition, never source text.
        if(units>requestLimit&&request.kind==='ShiyiSummaryVerification'&&request.sourceGaps?.length){
          request.sourceGaps=[];
          providerPayload=model.providerPayload?.(request)??null;units=estimateModelInputUnits(providerPayload??request);
        }
        // Repeated attention excerpts are optional. Shed only those excerpts
        // to fit; never drop original text, records, or source proof fields.
        while(units>requestLimit&&request.kind==='ShiyiSummaryVerification'&&request.sourceChecks?.length){
          request.sourceChecks.pop();
          providerPayload=model.providerPayload?.(request)??null;units=estimateModelInputUnits(providerPayload??request);
        }
        if(units>requestLimit&&request.summaryStage){
          compactRecoveryContext(request,requestLimit,model.providerPayload);
          providerPayload=model.providerPayload?.(request)??null;units=estimateModelInputUnits(providerPayload??request);
        }
        if(units>requestLimit)throw new ShiyiError('本次模型输入超过设置的输入预算；已返回结果保留，尚未发送该请求','INPUT_BUDGET_EXCEEDED',{...baseDetails,reason:'input_budget_exceeded',stage:'prepare',inputLimit:requestLimit,inputUnits:units});
        if(providerPayload?._readingReport)emit('reading',providerPayload._readingReport,providerPayload._readingReport.readingFallbacks?'warning':'info');
        const serializedProvider=providerPayload?JSON.stringify(providerPayload):null;
        const readingReport=providerPayload?._readingReport;
        const compactReading=readingReport?{readingOriginalChars:readingReport.readingOriginalChars,readingOutputChars:readingReport.readingOutputChars,...(readingReport.readingFilteredChars?{readingFilteredChars:readingReport.readingFilteredChars}:{}),...(readingReport.readingFallbacks?{readingFallbacks:readingReport.readingFallbacks}:{})}:{};
        emit('request',{...baseDetails,...compactReading,...(serializedProvider===null?{}:{requestChars:serializedProvider.length,...summarySizeDetails(providerPayload)}),summaryStage:request.summaryStage,modelRole:request.summaryRole??'summary',streaming:providerPayload?.stream===true,inputUnits:units,maxTokens:providerPayload?.max_tokens??0,...(recoveryCalls?{recoveryCalls}:{})});
        const started=this.now();state.requests++;childCalls++;
        try{
          try{return await model(request,{signal,requestId:baseDetails.requestId,purpose,bypassForeground:true});}
          finally{emit('wait_complete',{...baseDetails,modelMs:Math.max(0,Math.round(this.now()-started))});}
        }
        catch(error){
          error.details={...error.details,elapsedMs:error.details?.requestElapsedMs??Math.max(0,Math.round(this.now()-started)),requestId:baseDetails.requestId,purpose};
          emit('response',{...baseDetails,...errorDiagnostics(error)},'error');
          if(this.verified||!this.recoveryEnabled||!allowTransientRetry||!transientSummaryError(error))throw error;
          if(recoveryCalls>=recoveryAttemptLimit(error)){
            error.details.recoveryExhausted=true;
            throw error;
          }
          // Long rate limits require user action later, not ignoring Retry-After
          // or holding a mobile task open indefinitely.
          if((error.details?.retryAfterMs??0)>5000)throw error;
          if(!compacted&&['ShiyiSummaryRequest','ShiyiSummaryStage'].includes(request.kind)){
            const declaredLimit=Number(request.extractionContext?.budget?.declaredLimitUnits)||Number(this.maxInputUnits)||12000;
            const configuredLimit=Math.min(declaredLimit,this.requestSafetyUnits??declaredLimit);
            const targetUnits=Math.min(configuredLimit,Math.floor(units*0.85));
            const shed=compactRecoveryContext(request,targetUnits,requestPayload=>typeof model.providerPayload==='function'?model.providerPayload(requestPayload):requestPayload);
            const configuredOutput=Number(providerPayload?.max_tokens)||Number(request.extractionContext?.budget?.outputBudgetUnits)||0;
            // A timeout does not prove the output ceiling caused the failure.
            // Keep the user's configured ceiling, including on retries.
            const reducedOutput=configuredOutput;
            compacted=true;
            emit('recovery_compact',{...baseDetails,beforeInputUnits:shed.beforeUnits,afterInputUnits:shed.afterUnits,removedRelevantRecords:shed.removed,recoveryInputTarget:targetUnits,requestedMaxTokens:configuredOutput,effectiveMaxTokens:reducedOutput||configuredOutput},'warning');
          }
          recoveryCalls++;const retryDelayMs=Math.max(recoveryCalls*400,error.details?.retryAfterMs??0,error.details?.retryDelayMs??0);
          emit('retry_wait',{...baseDetails,retryDelayMs,recoveryCalls,code:error.code,status:error.details?.status},'warning');
          const timing=await recoveryDelay(retryDelayMs,signal);
          emit('wait_complete',{...baseDetails,retryDelayMs,actualWaitMs:Math.round(timing.elapsedMs),timerLagMs:Math.round(timing.timerLagMs)});
        }
      }
    };
    for (const child of children) {
      const childIndex = child.childRange.childIndex;
      if (completed.has(childIndex)) continue;
      verifyBeforeRequest=this.isolateIds&&typeof this.repository.verifySourceRevision==='function'?async()=>{
        const actual=await this.repository.verifySourceRevision({scope:clone(child.scope),bundle:child});
        if(actual!==child.sourceRevision)throw new ShiyiError('聊天或正文已变化，后续阶段未调用','SOURCE_INVALIDATED');
      }:null;
      // Recovery budget is per source child. A failed early batch must not
      // consume the retry/repair allowance of every later batch in a 1–300
      // run.
      recoveryCalls=0;childCalls=0;
      let phase='request';
      const started=this.now();
      const baseDetails={childIndex,startIndex:child.sourceMessages[0]?.index,endIndex:child.sourceMessages.at(-1)?.index,sourceCount:child.sourceMessages.length};
      const parseEvidence=(answer,options)=>this.parseResponseEvidence(answer,{parse:value=>parseModelResponse(value,options),onFailure:(responseExcerpt,error)=>emit('response_excerpt',{...baseDetails,...errorDiagnostics(error),responseExcerpt},'warning')});
      let activeSplitState = null, resultBinding = null;
      try {
        throwIfAborted(signal);
        if(this.recoveryEnabled&&this.repository.recoverOperationReceipt){
          const receipt=await this.repository.recoverOperationReceipt(batch.scope,child.operationId,{summaryContext:summaryContext?.token,check:()=>throwIfAborted(signal)});
          if(receipt){
            if (!receiptMatches(receipt, child)) throw new ScopeConflictError('saved child no longer matches frozen task');
            state.receipts.push(receipt);completed.add(childIndex);state.completedChildren=[...completed];emit('resume_commit',baseDetails,'success');continue;
          }
        }
        // Planning already verified this same-scope snapshot. Only the first
        // child at that exact revision may reuse it; subsequent commits need
        // new context, and changed controls/source/rules revoke this shortcut.
        let firstContext=null;
        if(childIndex===0&&authoritativeRecords&&initialContextRevision!==null&&initialContextRevision===contextReadRevision&&child.expectedRevision===initialContextRevision&&contextBinding(child)===initialContextBinding){
          throwIfAborted(signal);
          if(summaryContext){
            await this.repository.verifySummaryContext(child.scope,summaryContext.token,{check:()=>throwIfAborted(signal)});
            firstContext=authoritativeRecords;
          }else if(await this.repository.getCommittedRevision(child.scope)===initialContextRevision)firstContext=authoritativeRecords;
        }
        const prepared=summaryContext&&firstContext&&plannedFirstRequest?.key===sha256(child)?plannedFirstRequest.prepared:null;
        plannedFirstRequest=null;
        // Release raw historical chunks before waiting on the model. Only the
        // effective records required for validation remain in this operation.
        releaseContext();
        const { request, context, configuredLimit } = prepared??await this._prepareRequest(child, batch, { relevantRecords,authoritativeRecords:firstContext, signal });
        this.requestLog.push({ operationId: child.operationId, parentOperationId: batch.operationId, childIndex, sourceIds: child.sourceMessages.map((message) => message.id) });
        baseDetails.inputLimit=configuredLimit;
        resultBinding=sha256({sourceRevision:child.sourceRevision,scope:child.scope,rules:child.rules,focus:child.focusSpec,configVersion:child.configVersion});
        const prior=this.recoveryEnabled?await this.repository.readPrivateTask?.(child.scope,child.operationId):null;
        if(prior?.binding&&prior.binding!==resultBinding)throw new ScopeConflictError('saved response source or rules changed');
        let skippedDetailRows=false;
        const reportSkipped=details=>{skippedDetailRows=true;emit('records_skipped',{...baseDetails,skippedRecords:details.skippedRecords??0,skippedLinks:details.skippedLinks??0,validationIssueCount:details.validationIssues.length,validationIssues:details.validationIssues},'warning');};
        const keepResponse=async raw=>{
          throwIfAborted(signal);
          if(skippedDetailRows||!this.recoveryEnabled||!this.repository.savePrivateTask)return;
          const previousPhase=phase;phase='response_saved';
          const patch={binding:resultBinding,raw,retryModel:false,...(activeSplitState?{memo2Split:clone(activeSplitState)}:{})};
          this.repository.retainPrivateResponse?.(child.scope,child.operationId,patch);
          // Recovery storage is an optimization. A host may reject the
          // private task catalog while the actual chat-store commit is still
          // healthy. Never turn a valid model response into a failed summary
          // solely because this optional cache could not be acknowledged.
          try {
            await this.repository.savePrivateTask(child.scope,child.operationId,patch);
            emit('response_saved',baseDetails,'info');
          } catch (error) {
            emit('checkpoint_warning',{...baseDetails,...errorDiagnostics(error),storageArtifact:'response-cache'},'warning');
          }
          phase=previousPhase;
        };
        // An upgraded row decoder may admit an old syntax-failed reply.
        // Reuse only a proven complete module with isolated bad elements;
        if(prior?.raw!==undefined&&prior.retryModel&&!prior.manualRetryRequired&&!this.verified&&!this.staged){
          let recoveredRows=0;
          try{await parseModelResponse(prior.raw,{allowRowRecovery:true,onNormalize:details=>{recoveredRows+=details.skippedRecords??0;}});if(recoveredRows)prior.retryModel=false;}catch{/* normal explicit retry remains available */}
        }
        const sourceAdmission=this.requireFloorSummaries&&!this.verified&&!this.staged&&children.length===1;
        const expandSources=value=>expandModuleSummary(expandCompactSummary(value,child.sourceMessages),child.sourceMessages);
        let raw,cachedForeignSource=false;
        if(prior?.raw!==undefined&&!prior.retryModel&&!this.verified&&!this.staged){
          // Explicit resume must not replay an irreparably foreign source
          // forever. Inspect only contract locators, never story/DIY values.
          // Do not guess a replacement ID: one new request for this failed
          // child is allowed on this user-triggered run. Valid paid responses
          // still resume locally after persistence/commit failures.
          try{
            const cached=unwrapModuleSummaryResponse(await parseModelResponse(prior.raw));
            const allowed=new Set([...child.sourceMessages,...child.bridgeMessages].map(m=>m.id));
            cachedForeignSource=['summaryView'].some(k=>Array.isArray(cached?.[k])&&cached[k].some(row=>{
              if(typeof row?.sourceId==='string'&&!allowed.has(row.sourceId))return true;
              const refs=Array.isArray(row?.sourceRefs)?row.sourceRefs.flatMap(r=>r&&Object.keys(r).length===1&&Array.isArray(r.sourceRefs)?r.sourceRefs:[r]):[];
              return refs.some(r=>typeof r?.sourceId==='string'&&!allowed.has(r.sourceId));
            }));
            // A known floor with a wrong fragment, or a missing single-floor
            // locator, also cannot become valid by replaying the same answer.
            const expanded=expandModuleSummary(expandCompactSummary(cached,child.sourceMessages),child.sourceMessages);
            const bound=bindDraftBundle(expanded,{scope:child.scope,operationId:child.operationId,expectedRevision:child.expectedRevision,sourceRefs:evidenceRefsFor(child)});
            cachedForeignSource ||= invalidResponseSource(validateDraftBundle(bound,{allowedSourceIds:allowed,knownRecordIds:context.ids??new Set(),expectedSourceRefs:sourceRefsFor(child)}));
          }catch(error){if(invalidResponseSource(error?.details)||error?.details?.reason==='unexpected_tool_response')cachedForeignSource=true;}
          if(cachedForeignSource&&sourceAdmission)try{
            const cached=unwrapModuleSummaryResponse(await parseModelResponse(prior.raw));
            if(admitFloorSourceRows(cached,expandSources).skippedFloors)cachedForeignSource=false;
          }catch{/* No usable source-bound contents: retain normal explicit retry. */}
          if(cachedForeignSource){
            const patch={retryModel:true,...(activeSplitState&&resultBinding?{binding:resultBinding,memo2Split:clone(activeSplitState)}:{})};this.repository.retainPrivateResponse?.(child.scope,child.operationId,patch);
            await this.repository.savePrivateTask?.(child.scope,child.operationId,patch).catch(error=>emit('checkpoint_warning',{...baseDetails,...errorDiagnostics(error),storageArtifact:'response-cache'},'warning'));
            if(cachedForeignSource)emit('resume_rejected_source',baseDetails,'warning');
          }
        }
        if(prior?.raw!==undefined&&!prior.retryModel&&!cachedForeignSource){raw=prior.raw;emit('resume_response',baseDetails,'success');}
        else{
          if(this.staged){
            const checkCoverage=output=>{
              const bound=bindDraftBundle(output,{scope:child.scope,operationId:child.operationId,expectedRevision:child.expectedRevision,sourceRefs:evidenceRefsFor(child)});
              const coverage=coverageState(bound.coverage,sourceRefsFor(child));
              if(!coverage.complete){const error=new ValidationError('阶段未完整处理所选楼层',{coverage});error.code='COVERAGE_INCOMPLETE';throw error;}
            };
            raw=await runSummaryStages({request,cached:prior?.stages,invoke:(r,options)=>{phase='request';if(!options?.extra)recoveryCalls=0;return invoke(r,baseDetails,options);},parse:(r,stage)=>{phase='response';return parseEvidence(r,{onMetadata:metadata=>emit('response',{...baseDetails,...metadata,summaryStage:stage})});},validateNarrative:checkCoverage,validateDetails:checkCoverage,
              save:async stages=>{
                const patch={binding:resultBinding,stages,retryModel:true};
                this.repository.retainPrivateResponse?.(child.scope,child.operationId,patch);
                try{await this.repository.savePrivateTask?.(child.scope,child.operationId,patch);}
                catch(error){emit('checkpoint_warning',{...baseDetails,...errorDiagnostics(error),storageArtifact:'response-cache'},'warning');}
              },emit:(phase,details,level)=>emit(phase,{...baseDetails,...details},level)});
          }else if (!this.memo2Enabled) raw=await invoke(request,baseDetails);
          if(this.recoveryEnabled && !this.memo2Enabled){
            if(typeof raw?.text==='function'||raw?.body!==undefined)raw={status:responseStatus(raw),body:await readRawBody(raw)};
            await keepResponse(raw);
          }
        }
        throwIfAborted(signal);
        phase='response';
        const ADAPTIVE_TASK_ID = '__memo2_adaptive_split__';
        const parentStartIndex = child.sourceMessages[0]?.index ?? child.childRange?.startIndex ?? 0;
        const parentEndIndex = child.sourceMessages.at(-1)?.index ?? child.childRange?.endIndex ?? parentStartIndex;
        const sliceKeyFor = msgs => {
          const first = msgs[0]?.index ?? 0, last = msgs.at(-1)?.index ?? first;
          return first + ':' + last + ':' + sha256(msgs.map(m => m.id)).slice(0, 12);
        };
        const msgById = new Map(child.sourceMessages.map(m => [m.id, m]));
        const resolveSliceMessages = entry => {
          if (!entry || !Array.isArray(entry.sourceIds) || !entry.sourceIds.length) return null;
          const msgs = entry.sourceIds.map(id => msgById.get(id)).filter(Boolean);
          return msgs.length === entry.sourceIds.length ? msgs : null;
        };
        const validSplitState = candidate => {
          if (!candidate || candidate.version !== 1 || candidate.binding !== resultBinding || !Array.isArray(candidate.ranges) || !candidate.ranges.length) return null;
          const covered = [];
          for (const entry of candidate.ranges) {
            const msgs = resolveSliceMessages(entry);
            if (!msgs) return null;
            covered.push(...msgs.map(m => m.id));
          }
          if (covered.length !== child.sourceMessages.length || covered.some((id, idx) => id !== child.sourceMessages[idx].id)) return null;
          return {
            version: 1,
            binding: resultBinding,
            ranges: candidate.ranges.map(r => ({ startIndex: r.startIndex, endIndex: r.endIndex, sourceIds: [...r.sourceIds], depth: Number.isInteger(r.depth) ? r.depth : 1 })),
            completed: { ...(candidate.completed ?? {}) },
            truncatedKeys: [...new Set(Array.isArray(candidate.truncatedKeys) ? candidate.truncatedKeys : [])],
          };
        };
        this._memo2SplitCache ??= new Map();
        const splitCacheKey = sha256([child.scope, child.operationId, resultBinding]);
        activeSplitState = validSplitState(prior?.memo2Split) ?? validSplitState(this._memo2SplitCache.get(splitCacheKey)) ?? null;
        let actualSends = 0, cachedSlicesReused = 0;

        const persistSplitState = async nextSplit => {
          activeSplitState = nextSplit;
          this._memo2SplitCache.set(splitCacheKey, clone(nextSplit));
          if (!this.recoveryEnabled) return;
          const patch = { binding: resultBinding, memo2Split: clone(nextSplit), retryModel: false };
          this.repository.retainPrivateResponse?.(child.scope, child.operationId, patch);
          if (typeof this.repository.savePrivateTask === 'function') {
            try {
              await this.repository.savePrivateTask(child.scope, child.operationId, patch);
            } catch (error) {
              emit('checkpoint_warning', { ...baseDetails, ...errorDiagnostics(error), storageArtifact: 'response-cache' }, 'warning');
            }
          }
        };

        const readAdaptiveHint = async () => {
          try {
            const saved = await this.repository.readPrivateTask?.(child.scope, ADAPTIVE_TASK_ID);
            if (saved && Number.isInteger(saved.safeMaxFloors) && saved.safeMaxFloors >= 2) return saved;
          } catch { /* optional adaptive hint */ }
          return null;
        };
        const writeAdaptiveHint = async update => {
          if (!this.recoveryEnabled || typeof this.repository.savePrivateTask !== 'function') return;
          try { await this.repository.savePrivateTask(child.scope, ADAPTIVE_TASK_ID, update); } catch { /* optional */ }
        };

        const mergeRecords = (base, delta) => {
          const out = { ...(base ?? {}) };
          for (const key of DRAFT_CATEGORIES) {
            if (key === 'coverage' || !Array.isArray(delta?.[key]) || !delta[key].length) continue;
            out[key] = [...(Array.isArray(out[key]) ? out[key] : []), ...delta[key]];
          }
          return out;
        };

        const readMemo2 = async (part, preparedPart, cached, { split = false, splitDepth = 0, subsliceIndex = 0, totalSlices = 1 } = {}) => {
          const startIdx = part.sourceMessages[0]?.index ?? parentStartIndex;
          const endIdx = part.sourceMessages.at(-1)?.index ?? parentEndIndex;
          const details = {
            ...baseDetails,
            startIndex: startIdx,
            endIndex: endIdx,
            sourceCount: part.sourceMessages.length,
            parentStartIndex,
            parentEndIndex,
            isSubslice: split,
            ...(split ? { splitDepth, subsliceIndex, totalSlices } : {}),
            cacheReused: false,
            actualSends: actualSends + (cached === undefined ? 1 : 0),
          };
          phase = 'request';
          if (cached === undefined) actualSends++;
          const value = cached ?? await invoke(preparedPart.request, details, { split, allowTransientRetry: true });
          phase = 'response';
          throwIfAborted(signal);
          const bundle = await this.parseResponseEvidence(value, {
            parse: async answer => {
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
          if (!split && cached === undefined) await keepResponse(bundle);
          return bundle;
        };

        const readBatch = async () => {
          if (raw !== undefined && !activeSplitState) {
            return await readMemo2(child, { request, context }, raw);
          }

          if (!activeSplitState && !this.verified && this.recoveryEnabled && child.sourceMessages.length >= 4) {
            const hint = await readAdaptiveHint();
            if (hint && child.sourceMessages.length > hint.safeMaxFloors) {
              const ranges = [];
              for (let offset = 0; offset < child.sourceMessages.length; offset += hint.safeMaxFloors) {
                const seg = child.sourceMessages.slice(offset, offset + hint.safeMaxFloors);
                ranges.push({ startIndex: seg[0].index, endIndex: seg.at(-1).index, sourceIds: seg.map(m => m.id), depth: 1 });
              }
              if (ranges.length > 1) {
                await persistSplitState({ version: 1, binding: resultBinding, ranges, completed: {}, truncatedKeys: [] });
                emit('adaptive_batch_hint', { ...baseDetails, parentStartIndex, parentEndIndex, adaptiveMaxFloors: hint.safeMaxFloors, totalSlices: ranges.length, retryReason: 'adaptive_presplit' }, 'info');
              }
            }
          }

          if (!activeSplitState) {
            try {
              const whole = await readMemo2(child, { request, context }, undefined);
              const hint = await readAdaptiveHint();
              if (hint?.safeMaxFloors) {
                const cleanStreak = (hint.cleanStreak ?? 0) + 1;
                if (cleanStreak >= 3) await writeAdaptiveHint({ safeMaxFloors: 0, cleanStreak: 0 });
                else await writeAdaptiveHint({ ...hint, cleanStreak });
              }
              return whole;
            } catch (error) {
              if (error?.code !== 'MODEL_OUTPUT_TRUNCATED' || signal?.aborted || this.verified || !this.recoveryEnabled ||
                  child.sourceMessages.length <= 1 || recoveryCalls) {
                if (error && typeof error === 'object') {
                  error.details = { ...(error.details ?? {}), innerHandled: true, actualSends, cachedSlicesReused, completedSlices: 0, totalSlices: 1 };
                }
                throw error;
              }
              const mid = Math.ceil(child.sourceMessages.length / 2);
              const left = child.sourceMessages.slice(0, mid);
              const right = child.sourceMessages.slice(mid);
              const parentKey = sliceKeyFor(child.sourceMessages);
              const nextSplit = {
                version: 1,
                binding: resultBinding,
                ranges: [
                  { startIndex: left[0].index, endIndex: left.at(-1).index, sourceIds: left.map(m => m.id), depth: 1 },
                  { startIndex: right[0].index, endIndex: right.at(-1).index, sourceIds: right.map(m => m.id), depth: 1 },
                ],
                completed: {},
                truncatedKeys: [parentKey],
              };
              await persistSplitState(nextSplit);
              emit('recovery_split', {
                ...baseDetails, reason: 'output_truncated', retryReason: 'output_truncated', errorCategory: 'output_truncated',
                parentStartIndex, parentEndIndex, startIndex: parentStartIndex, endIndex: parentEndIndex,
                splitDepth: 1, totalChildren: 2, totalSlices: 2, completedSlices: 0, actualSends,
              }, 'warning');
            }
          }

          let runningRecords = context.authoritativeRecords;
          let maxSucceededSliceFloors = 0;
          const orderedParts = [];
          let idx = 0;
          while (idx < activeSplitState.ranges.length) {
            throwIfAborted(signal);
            const entry = activeSplitState.ranges[idx];
            const sliceMsgs = resolveSliceMessages(entry);
            if (!sliceMsgs) throw new ScopeConflictError('saved split range does not match frozen sources');
            const key = sliceKeyFor(sliceMsgs);
            const totalSlices = activeSplitState.ranges.length;
            const completedCount = Object.keys(activeSplitState.completed).length;

            if (activeSplitState.completed[key]) {
              const reused = activeSplitState.completed[key];
              cachedSlicesReused++;
              orderedParts.push(reused);
              runningRecords = mergeRecords(runningRecords, reused);
              maxSucceededSliceFloors = Math.max(maxSucceededSliceFloors, sliceMsgs.length);
              emit('subslice_reused', {
                ...baseDetails, isSubslice: true, cacheReused: true, retryReason: 'resume_subslice',
                parentStartIndex, parentEndIndex, startIndex: entry.startIndex, endIndex: entry.endIndex,
                sourceCount: sliceMsgs.length, subsliceIndex: idx, completedSlices: completedCount, totalSlices, actualSends, cachedSlicesReused,
              }, 'info');
              idx++;
              continue;
            }

            const part = { ...child, sourceMessages: sliceMsgs, childRange: { ...child.childRange, startIndex: entry.startIndex, endIndex: entry.endIndex } };
            const plan = await this._prepareRequest(part, batch, { relevantRecords, authoritativeRecords: runningRecords, signal });
            try {
              const partBundle = await readMemo2(part, plan, undefined, { split: true, splitDepth: entry.depth, subsliceIndex: idx, totalSlices });
              const nextCompleted = { ...activeSplitState.completed, [key]: partBundle };
              await persistSplitState({ ...activeSplitState, completed: nextCompleted });
              orderedParts.push(partBundle);
              runningRecords = mergeRecords(runningRecords, partBundle);
              maxSucceededSliceFloors = Math.max(maxSucceededSliceFloors, sliceMsgs.length);
              emit('subslice_saved', {
                ...baseDetails, isSubslice: true, cacheReused: false,
                parentStartIndex, parentEndIndex, startIndex: entry.startIndex, endIndex: entry.endIndex,
                sourceCount: sliceMsgs.length, subsliceIndex: idx, splitDepth: entry.depth,
                completedSlices: Object.keys(nextCompleted).length, totalSlices, actualSends, cachedSlicesReused,
              }, 'info');
              idx++;
            } catch (error) {
              if (error?.code === 'MODEL_OUTPUT_TRUNCATED' && !signal?.aborted && !this.verified && this.recoveryEnabled && sliceMsgs.length > 1 && entry.depth < 4) {
                const mid = Math.ceil(sliceMsgs.length / 2);
                const left = sliceMsgs.slice(0, mid);
                const right = sliceMsgs.slice(mid);
                const nextRanges = [
                  ...activeSplitState.ranges.slice(0, idx),
                  { startIndex: left[0].index, endIndex: left.at(-1).index, sourceIds: left.map(m => m.id), depth: entry.depth + 1 },
                  { startIndex: right[0].index, endIndex: right.at(-1).index, sourceIds: right.map(m => m.id), depth: entry.depth + 1 },
                  ...activeSplitState.ranges.slice(idx + 1),
                ];
                const nextTruncated = [...new Set([...activeSplitState.truncatedKeys, key])];
                await persistSplitState({ ...activeSplitState, ranges: nextRanges, truncatedKeys: nextTruncated });
                emit('recovery_split', {
                  ...baseDetails, isSubslice: true, reason: 'output_truncated', retryReason: 'output_truncated', errorCategory: 'output_truncated',
                  parentStartIndex, parentEndIndex, startIndex: entry.startIndex, endIndex: entry.endIndex,
                  splitDepth: entry.depth + 1, totalChildren: 2, totalSlices: nextRanges.length,
                  completedSlices: Object.keys(activeSplitState.completed).length, actualSends, cachedSlicesReused,
                }, 'warning');
                continue;
              }
              if (error && typeof error === 'object') {
                const errCat = error.details?.errorCategory ?? (error.code === 'PROVIDER_PERMISSION_DENIED' ? 'permission_denied' : error.code === 'MODEL_OUTPUT_TRUNCATED' ? 'output_truncated' : error.code === 'MODEL_OUTPUT_BLOCKED' ? 'output_blocked' : error.code === 'CANCELED' ? 'canceled' : 'network_transient');
                error.details = {
                  ...(error.details ?? {}),
                  errorCategory: errCat,
                  innerHandled: errCat !== 'network_transient',
                  isSubslice: true,
                  parentStartIndex,
                  parentEndIndex,
                  startIndex: entry.startIndex,
                  endIndex: entry.endIndex,
                  completedSlices: Object.keys(activeSplitState.completed).length,
                  totalSlices: activeSplitState.ranges.length,
                  actualSends,
                  cachedSlicesReused,
                };
              }
              throw error;
            }
          }

          const combined = memo2ToDraftBundle({}, { sourceMessages: child.sourceMessages, bridgeMessages: child.bridgeMessages });
          for (const key of DRAFT_CATEGORIES) if (key !== 'coverage') combined[key] = orderedParts.flatMap(p => p[key] ?? []);
          if (maxSucceededSliceFloors >= 2 && maxSucceededSliceFloors < child.sourceMessages.length) {
            await writeAdaptiveHint({ safeMaxFloors: maxSucceededSliceFloors, cleanStreak: 0, updatedAt: this.now() });
          }
          await keepResponse(combined);
          return combined;
        };
        const parsedLegacy=answer=>parseEvidence(answer,{allowRowRecovery:true,onMetadata:metadata=>emit('response',{...baseDetails,...metadata,elapsedMs:this.now()-started}),onNormalize:details=>details.skippedRecords?reportSkipped(details):emit('normalize',{...baseDetails,...details},details.duplicateEmptyModules?'warning':'success')});
        let parsed = this.memo2Enabled ? await readBatch() : await parsedLegacy(raw);
        if(prior?.manualRetryRequired){
          const patch={manualRetryRequired:false};this.repository.retainPrivateResponse?.(child.scope,child.operationId,patch);
          await this.repository.savePrivateTask?.(child.scope,child.operationId,patch).catch(error=>emit('checkpoint_warning',{...baseDetails,...errorDiagnostics(error),storageArtifact:'response-cache'},'warning'));
        }
        if(this.verified&&parsed?.format==='shiyi-module-records-v1'){
          parsed={...parsed};for(const key of VERIFICATION_MODULES)if(!Object.hasOwn(parsed,key))parsed[key]=[];
        }
        phase='validate';
        const admitted=sourceAdmission?admitFloorSourceRows(parsed,expandSources,reportSkipped):null;
        const partialSources=Boolean(admitted?.skippedFloors);
        if(partialSources)skippedDetailRows=true; // Keep the original response, including rejected rows.
        const expanded=admitted?.output??withSummaryRowIsolation(parsed,expandSources,reportSkipped);
        if(expanded!==parsed){
          const links=moduleLinkNormalization(parsed,expanded,child.sourceMessages);
          emit('normalize',{...baseDetails,...links,normalizedSourceRefs:normalizedModuleSourceRefs(parsed,expanded),compactFloors:expanded.summaryView.length,compactChanges:Object.keys(expanded).filter(k=>!['events','summaryView'].includes(k)&&Array.isArray(expanded[k])).reduce((n,k)=>n+expanded[k].length,0)},links.resolvedSourceTextHints||links.wholeFloorEventAnnotations?'warning':'success');
        }
        const normalizeDraftMetadata=(draft,purpose)=>{
          const {output:identified,normalizedIdentifiers}=normalizeRecordIdentifiers(draft);
          const {output:enumOutput,...enumCounts}=normalizeSummaryEnums(identified);
          const {output:value,...personaCounts}=normalizePersonaValidity(enumOutput);
          const counts={...(normalizedIdentifiers?{normalizedIdentifiers}:{}),...enumCounts,...personaCounts};
          if(Object.values(counts).some(n=>n>0))emit('normalize',{...baseDetails,...counts,...(purpose?{purpose}:{})},counts.misplacedEvidenceKinds||counts.unknownEvidenceTypes||counts.unknownKnowledgeMetadata||counts.unknownPersonaContexts||counts.restrictedPersonaScopes||counts.unknownEventPerspectives?'warning':'success');
          return value;
        };
        let output=normalizeDraftMetadata(expanded);
        if(this.verified)for(const key of DRAFT_CATEGORIES){
          // The narrative pass intentionally has no responsibility for the
          // seven detail modules; they remain uncommitted until verification.
          if(!['events','summaryView','coverage'].includes(key)&&!Object.hasOwn(output,key))output[key]=[];
        }
        ensureAllCategories(output);
        if(this.verified){
          const binding=sha256({policy:VERIFICATION_POLICY,output});
          if(prior?.verifiedDraft?.binding===binding){output=clone(prior.verifiedDraft.output);emit('stage_resume',{...baseDetails,purpose:'summary_verification'},'success');}
          else{
            const progress=prior?.reviewProgress?.binding===binding?prior.reviewProgress:null;
            if(progress){output=clone(progress.output);emit('stage_resume',{...baseDetails,purpose:'summary_verification'},'info');}
            phase='verification_request';emit('stage_start',{...baseDetails,purpose:'summary_verification'});
            // Give review concrete local failures before spending the second
            // request. Missing metadata is never silently invented by binding.
            const preflight=bindDraftBundle(output,{scope:child.scope,operationId:child.operationId,expectedRevision:child.expectedRevision,sourceRefs:evidenceRefsFor(child)});
            const checked=validateDraftBundle(preflight,{allowedSourceIds:new Set([...child.sourceMessages,...child.bridgeMessages].map(m=>m.id)),knownRecordIds:context.ids,expectedSourceRefs:sourceRefsFor(child),existingFacts:context.authoritativeRecords?.entityFactChanges??[],enforceCorrectionAuthority:true,trustedCorrectionIds:correctionAuthorizations,newSourceIds:child.sourceMessages.map(m=>m.id)});
            const validationIssues=(checked.validationIssues??[]).map(issue=>{
              const match=/^(\w+)\[(\d+)\]/.exec(issue.path??'');
              return {...issue,...(match?{id:output[match[1]]?.[Number(match[2])]?.id}:{})};
            });
            const readingConfig=request.extractionContext?.rules?.narrativeExtraction;
            const projectReview=readingConfig||request.sourceMessages.some(m=>/<\/?sy_(?:context|private)\b/i.test(m.text));
            const reviewRequest=projectReview?{...request,sourceMessages:summaryKnowledgeSources(request.sourceMessages,readingConfig),bridgeMessages:summaryKnowledgeSources(request.bridgeMessages,readingConfig)}:request;
            const review=verificationRequest(reviewRequest,output,{validationIssues,pending:progress?.pending??[]});
            if(projectReview)review.instructions+='\n'+NARRATIVE_READING_RULE;
            const apply=async response=>{
              const changes=await parseEvidence(response,{onMetadata:metadata=>emit('response',{...baseDetails,...metadata,purpose:'summary_verification'})});
              const result=applyVerificationProgress(output,changes,review);
              const value=normalizeDraftMetadata(result.output,'summary_verification');
              return {changes,value,pending:result.pending,accepted:result.accepted,noteCoverage:result.noteCoverage};
            };
            let reviewed;
            if(!progress&&!prior?.verificationRetry&&prior?.verificationRaw?.binding===binding){
              try{reviewed=await apply(prior.verificationRaw.raw);emit('stage_resume',{...baseDetails,purpose:'summary_verification'},'success');}
              catch(error){throwIfAborted(signal);emit('validate',{...baseDetails,...errorDiagnostics(error),purpose:'summary_verification'},'warning');}
            }
            if(!reviewed){
              let response=await invoke(review,baseDetails);
              phase='verification_response';
              if(typeof response?.text==='function'||response?.body!==undefined)response={status:responseStatus(response),body:await readRawBody(response)};
              const responsePatch={binding:resultBinding,verificationRetry:false,verificationRaw:{binding,raw:response}};
              this.repository.retainPrivateResponse?.(child.scope,child.operationId,responsePatch);
              try{await this.repository.savePrivateTask?.(child.scope,child.operationId,responsePatch);}
              catch(error){emit('checkpoint_warning',{...baseDetails,...errorDiagnostics(error),storageArtifact:'response-cache'},'warning');}
              reviewed=await apply(response);
            }
            output=reviewed.value;
            emit('review_notes',{...baseDetails,...reviewed.noteCoverage,purpose:'summary_verification'},'info');
            // Keep individually source-checked deltas across a failed sibling
            // or later contract error. This checkpoint is private: it never
            // becomes a partial publication or an embedding candidate.
            const recoveryPatch={binding:resultBinding,reviewProgress:{binding,output,pending:reviewed.pending}};
            this.repository.retainPrivateResponse?.(child.scope,child.operationId,recoveryPatch);
            try{await this.repository.savePrivateTask?.(child.scope,child.operationId,recoveryPatch);}
            catch(error){emit('checkpoint_warning',{...baseDetails,...errorDiagnostics(error),storageArtifact:'response-cache'},'warning');}
            if(reviewed.pending.length){
              const accepted=verificationCounts({checks:[],...reviewed.accepted});
              emit('partial_repair',{...baseDetails,purpose:'summary_verification',accepted,rejected:reviewed.pending.length},'warning');
              throw new ValidationError('部分复核项待修复；已核对的改动已缓存，尚未发布到记忆',{reason:'quality_validation',stage:'validate',accepted,rejected:reviewed.pending.length,verificationIssues:reviewed.pending.flatMap(p=>p.issues.map(issue=>({...issue,path:issue.path.replace(/^(updates|additions)\[0\]/,`${p.kind}[${p.index}]`)})))});
            }
            // Preserve the successfully returned second pass across commit or
            // process failures. The original main response is kept separately.
            const patch={binding:resultBinding,verifiedDraft:{binding,output}};
            this.repository.retainPrivateResponse?.(child.scope,child.operationId,patch);
            try{await this.repository.savePrivateTask?.(child.scope,child.operationId,patch);}
            catch(error){emit('checkpoint_warning',{...baseDetails,...errorDiagnostics(error),storageArtifact:'response-cache'},'warning');}
            emit('stage_complete',{...baseDetails,purpose:'summary_verification',accepted:verificationCounts(reviewed.changes)},'success');
          }
        }
        phase='validate';
        const sourceRefs = sourceRefsFor(child);
        const bindOutput = value => bindDraftBundle(this.isolateIds ? isolateDraftIds(value,child.scope,child.operationId,request.relevantRecords.events) : value, {
          scope: child.scope,
          operationId: child.operationId,
          expectedRevision: child.expectedRevision,
          parentRange: child.parentRange,
          childRange: child.childRange,
          sourceRefs: evidenceRefsFor(child),
          sourceFloorIndices: [...child.sourceMessages,...child.bridgeMessages].map(m=>({sourceId:m.id,fragmentId:m.fragmentId,index:m.index})),
          sourceTexts: [...child.sourceMessages,...child.bridgeMessages].map(m=>({sourceId:m.id,fragmentId:m.fragmentId,text:m.text})),
          readingConfig:child.rules?.narrativeExtraction,
          requireKnowledgeEvidence:typeof this.model.providerPayload==='function'&&!this.staged&&!this.verified&&!this.memo2Enabled,
          sourceRevision: child.sourceRevision,
          configVersion: child.configVersion,
          rulesVersion: child.rulesVersion,
          focusVersion: focusFingerprint(child.focusSpec, child.focusVersion),
          correctionAuthorizations,
        });
        let bundle=withSummaryRowIsolation(output,bindOutput,reportSkipped);
        const detailRows=DRAFT_CATEGORIES.flatMap(k=>Array.isArray(bundle[k])?bundle[k]:[]);
        const timeCorrections=detailRows.flatMap(r=>(r.timeCorrections??[]).map(c=>({recordId:r.id,path:c.path,sourceId:c.sourceId,method:c.method})));
        if(timeCorrections.length)emit('validate',{...baseDetails,sourceTimeCorrections:timeCorrections.length},'info');
        emit('character_details',{...baseDetails,journalCount:detailRows.filter(r=>r.innerLife?.text).length,stageObservations:detailRows.filter(r=>r.innerLife?.origin==='stage_observation').length,rejectedDialogues:detailRows.reduce((n,r)=>n+(r.detailWarnings?.rejectedDialogues??0),0)},detailRows.some(r=>r.detailWarnings?.rejectedDialogues)?'warning':'info');
        resolveEventMerges(bundle,request.relevantRecords,{deferUnresolved:true,stageCrossBatch:this.stageCrossBatchMerges,onDeferred:({eventIndex,reason})=>emit('merge_deferred',{...baseDetails,validationIssueCount:1,validationIssues:[{path:`events[${eventIndex}].mergeInto`,reason}]},'info')});
        if(partialSources){
          const present=child.sourceMessages.filter(m=>bundle.summaryView.some(row=>row.sourceRefs?.length===1&&row.sourceRefs[0].sourceId===m.id&&row.sourceRefs[0].fragmentId===m.fragmentId));
          requireIndependentFloorSummaries(bundle,present);
          const missing=child.sourceMessages.filter(m=>!present.includes(m));
          for(const m of missing){
            if([...bundle.coverage.excluded,...bundle.coverage.unprocessed].some(ref=>(ref.sourceId??ref.sourceRef?.sourceId)===m.id))continue;
            bundle.coverage.unprocessed.push({...sourceRefsFor({sourceMessages:[m]})[0],reason:'本次未返回通过来源校验的独立摘要，尚未保存'});
          }
          state.partialSummary={savedFloors:present.map(m=>m.index),missingFloors:missing.map(m=>m.index),invalidRows:admitted.skippedFloors};
          emit('records_skipped',{...baseDetails,skippedRecords:0,skippedFloors:admitted.skippedFloors,expected:child.sourceMessages.length,covered:present.length},'warning');
        }else if(this.requireFloorSummaries && !this.memo2Enabled){
          phase='floors';
          let details,repairedNow=false;
          try{details=requireIndependentFloorSummaries(bundle,child.sourceMessages);}
          catch(error){
            if(this.verified||!this.recoveryEnabled||error.details?.invalidRows||error.details?.duplicateCount||error.details?.emptyFloors?.length||!error.details?.missingFloors?.length)throw error;
            const missing=child.sourceMessages.filter(m=>error.details.missingFloors.includes(m.index));
            emit('partial_repair',{...baseDetails,...safeLogDetails(error.details),purpose:'floor_repair',repairFields:missing.length},'warning');
            let fixed;
            const repairRaw=await invoke(missingFloorRequest(request,bundle,missing),baseDetails,{extra:true});
            try{fixed=await parseEvidence(repairRaw,{onMetadata:metadata=>emit('repair_response',{...baseDetails,...metadata})});}
            catch(repairError){
              if(signal?.aborted)throw repairError;
              emit('repair_failed',{...baseDetails,...errorDiagnostics(repairError)},'error');
              error.details.repairAttempted=true;throw error;
            }
            if(!Array.isArray(fixed?.summaryView)||Object.keys(fixed).length!==1)throw error;
            fixed.summaryView=bindOutput({summaryView:fixed.summaryView}).summaryView;
            requireIndependentFloorSummaries(fixed,missing);
            // Floor rows are not cross-record link targets. Assign stable IDs
            // for the verified missing source instead of colliding with an ID
            // such as "floor-1" already used in the complete part.
            for(const row of fixed.summaryView)row.id=`repair-floor-${sha256([child.operationId,row.sourceRefs]).slice(0,24)}`;
            bundle.summaryView.push(...fixed.summaryView);
            details=requireIndependentFloorSummaries(bundle,child.sourceMessages);
            repairedNow=true;
          }
          const reconciled=reconcileRepairedFloorCoverage(bundle,child.sourceMessages,{operationId:child.operationId,...(this.isolateIds?{scope:child.scope}:{})});
          if(repairedNow||reconciled)await keepResponse(bundle);
          emit('floors',{...baseDetails,...details},'success');
        }
        phase='validate';emit('validate',baseDetails);
        // The host freezes what was submitted; the model still has to report
        // which of those refs it processed.  Overwriting processed here would
        // make an explicit unprocessed gap look complete.
        bundle.coverage.sourceRefs = clone(sourceRefs);
        const validationOptions = {
          expectedBinding: { scope: child.scope, operationId: child.operationId, expectedRevision: child.expectedRevision },
          allowedSourceIds: new Set([...child.sourceMessages, ...child.bridgeMessages].map((message) => message.id)),
          knownRecordIds: context.ids ?? new Set(),
          existingFacts: context.authoritativeRecords?.entityFactChanges ?? [],
          expectedSourceRefs: sourceRefs,
          enforceCorrectionAuthority: true,
          trustedCorrectionIds: correctionAuthorizations,
          newSourceIds: child.sourceMessages.map((message) => message.id),
        };
        let validation = validateDraftBundle(bundle,validationOptions);
        // U199: one residual bad enum must not discard the whole paid batch.
        // After every model-informed repair path, fields whose vocabulary has
        // an explicit 'unknown' member fall back to it with a pending review
        // marker; structural damage still fails at the final validation.
        const tryQuarantineEnums=async()=>{
          if(validation.valid)return;
          const quarantined=quarantineInvalidEnums(bundle,validation);
          if(!quarantined.paths.length)return;
          bundle=quarantined.output;
          validation=validateDraftBundle(bundle,validationOptions);
          await keepResponse(bundle);
          emit('records_deferred',{...baseDetails,deferredRecords:quarantined.paths.length,enumQuarantined:quarantined.paths.length},'warning');
        };
        const deferred=deferCommitmentStates(bundle,validation);
        if(deferred.paths.length){
          bundle=deferred.output;validation=validateDraftBundle(bundle,validationOptions);
          await keepResponse(bundle);
        }
        const deferredCommitments=(bundle.commitmentChanges??[]).filter(r=>r.state==='unknown').length;
        const deferredKnowledge=(bundle.awarenessChanges??[]).filter(r=>r.knowledgeReview?.status==='pending').length;
        const deferredCount=deferredCommitments+deferredKnowledge;
        if(deferredCount)emit('records_deferred',{...baseDetails,deferredRecords:deferredCount,deferredCommitments,deferredKnowledge},'warning');
        await tryQuarantineEnums();
        while(!validation.valid){
          const isolated=discardInvalidDetailRows(bundle,validation);
          if(isolated.skippedRecords){
            bundle=isolated.output;reportSkipped(isolated);
          }else{
            const links=discardInvalidFloorEventLinks(bundle,validation,validationOptions);
            if(!links.skippedLinks)break;
            bundle=links.output;reportSkipped(links);
          }
          validation=validateDraftBundle(bundle,validationOptions);
        }
        if(!validation.valid&&this.recoveryEnabled&&!this.verified&&!partialSources){
          const repairRequest=referenceRepairRequest(request,bundle,validation);
          if(repairRequest){
            emit('partial_repair',{...baseDetails,purpose:'reference_repair',...safeLogDetails(validation)},'warning');
            const fixed=await parseEvidence(await invoke(repairRequest,baseDetails,{extra:true}),{onMetadata:metadata=>emit('repair_response',{...baseDetails,...metadata})});
            const repaired=applyReferenceRepair(bundle,repairRequest,fixed);
            if(repaired){const checked=validateDraftBundle(repaired,validationOptions);if(checked.valid){bundle=repaired;validation=checked;await keepResponse(bundle);emit('repair_complete',{...baseDetails,purpose:'reference_repair'},'success');}}
          }
        }
        const repairTargets=repairableEnumTargets(bundle,validation);
        if(!validation.valid&&repairTargets.length&&!this.verified&&!partialSources){
          // A single bounded field-only correction. Normal summaries retain one
          // model call. Source, scope, chronology and coverage rules stay intact.
          const repairRequest=createEnumRepairRequest(bundle,repairTargets,request);
          if(this.staged)repairRequest.summaryRole='supplement';
          const repairUnits=estimateModelInputUnits(this.model.providerPayload?.(repairRequest)??repairRequest);
          if(repairUnits<=configuredLimit){
            phase='repair_request';
            const repairStarted=this.now();
            emit('repair_request',{...baseDetails,...safeLogDetails(validation),repairFields:repairTargets.length,inputLimit:configuredLimit,inputUnits:repairUnits,maxTokens:this.model.providerPayload?.(repairRequest)?.max_tokens??0},'warning');
            throwIfAborted(signal);
            if(this.recoveryEnabled&&recoveryCalls>=2)throw new ShiyiError('本次自动恢复预算已用完','RECOVERY_LIMIT');
            this.requestLog.push({operationId:child.operationId,parentOperationId:batch.operationId,childIndex,kind:'enum_repair',sourceIds:repairRequest.sourceMessages.map(m=>m.id)});
            const repairRaw=await invoke(repairRequest,baseDetails,{extra:this.recoveryEnabled});
            throwIfAborted(signal);
            phase='repair_response';
            const correction=await parseEvidence(repairRaw,{onMetadata:metadata=>emit('repair_response',{...baseDetails,...metadata,elapsedMs:this.now()-repairStarted})});
            const corrected=applyEnumCorrections(bundle,repairTargets,correction,{onRejected:repairRejection=>emit('repair_failed',{...baseDetails,repairRejection},'warning')});
            if(corrected){
              const checked=validateDraftBundle(corrected,validationOptions);
              if(checked.valid){bundle=corrected;validation=checked;await keepResponse(bundle);emit('repair_complete',{...baseDetails,repairFields:repairTargets.length,elapsedMs:this.now()-repairStarted},'success');}
            }
            phase='validate';
            if(!validation.valid)emit('repair_failed',{...baseDetails,...safeLogDetails(validation),repairFields:repairTargets.length},'error');
            await tryQuarantineEnums();
            if(!validation.valid)throw new ValidationError('enum correction did not pass validation',{...validation,repairAttempted:true});
          }else emit('repair_skipped',{...baseDetails,inputLimit:configuredLimit,inputUnits:repairUnits,code:'INPUT_BUDGET_EXCEEDED'},'warning');
        }
        if(!validation.valid&&this.recoveryEnabled&&!this.verified&&!partialSources){
          const categories=repairCategories(validation);
          if(categories.length){
            phase='repair_request';
            const repairDetails={...safeLogDetails(validation),repairCategories:categories,repairCategoriesCount:categories.length,purpose:'category_repair'};
            emit('partial_repair',{...baseDetails,...repairDetails},'warning');
            try{
              const repairRaw=await invoke(categoryRepairRequest(request,bundle,categories,validation),baseDetails,{extra:true});
              phase='repair_response';
              const fixed=await parseEvidence(repairRaw,{allowArray:categories.length===1,onMetadata:metadata=>emit('repair_response',{...baseDetails,...metadata})});
              // A number of OpenAI-compatible providers ignore the requested
              // object shape for a one-category repair and return the array
              // itself. It is unambiguous in this branch, so wrap it before
              // applying the normal evidence/row-preservation checks.
              const repairObject=Array.isArray(fixed)?{[categories[0]]:fixed}:fixed;
              const repaired=applyCategoryRepair(bundle,categories,repairObject);
              if(!repaired)throw new ValidationError('category repair changed shape or dropped records',{...validation,stage:'repair',reason:'invalid_repair_shape'});
              const normalized=bindOutput(normalizeDraftMetadata(repaired,'category_repair'));
              const checked=validateDraftBundle(normalized,validationOptions);
              if(!checked.valid)throw new ValidationError('category repair failed validation',{...checked,stage:'validate',repairAttempted:true});
              bundle=normalized;validation=checked;await keepResponse(bundle);emit('repair_complete',{...baseDetails,...repairDetails},'success');
              phase='validate';
            }catch(error){
              error.details={...repairDetails,...error.details,requestId:baseDetails.requestId,purpose:'category_repair',repairAttempted:true};
              emit('repair_failed',{...baseDetails,...errorDiagnostics(error)},'error');throw error;
            }
          }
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
        if(state.partialSummary&&!DRAFT_CATEGORIES.some(k=>k!=='coverage'&&bundle[k]?.length))throw new ValidationError('no source-verified content remains');
        phase='commit';emit('commit',baseDetails);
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
          receipts: clone(state.receipts),...(state.partialSummary?{partialSummary:clone(state.partialSummary)}:{}),
        }).catch(error=>emit('checkpoint_warning',{...baseDetails,...errorDiagnostics(error),storageArtifact:'checkpoint'},'warning'));
        if (typeof onProgress === 'function') await onProgress(clone(state));
      } catch (error) {
        if(this.verified&&!signal?.aborted&&error?.name!=='AbortError'&&error?.code!=='CANCELED'&&!['commit','request','verification_request'].includes(phase)){
          // Invalid second-pass output is not a successful resume checkpoint.
          // Keep the paid main response; an explicit retry calls only review.
          await this.repository.savePrivateTask?.(child.scope,child.operationId,{verifiedDraft:null,verificationRetry:phase!=='verification_response'}).catch(e=>emit('checkpoint_warning',{...errorDiagnostics(e),storageArtifact:'checkpoint'},'warning'));
        }
        if(this.recoveryEnabled&&!signal?.aborted&&(phase==='response'||(this.memo2Enabled&&phase==='request'&&['MODEL_OUTPUT_TRUNCATED','MODEL_OUTPUT_BLOCKED'].includes(error?.code)))&&['MODEL_OUTPUT_TRUNCATED','SUMMARY_RESPONSE_ERROR','SUMMARY_RESPONSE_INVALID','MODEL_OUTPUT_BLOCKED'].includes(error?.code)){
          // An incomplete/blocked response cannot be repaired as a complete JSON
          // draft. A manual retry may use a newly selected model/output budget.
          const patch={retryModel:true};
          this.repository.retainPrivateResponse?.(child.scope,child.operationId,patch);
          await this.repository.savePrivateTask?.(child.scope,child.operationId,patch).catch(error=>emit('checkpoint_warning',{...baseDetails,...errorDiagnostics(error),storageArtifact:'checkpoint'},'warning'));
        }
        emit(error.details?.stage==='validate'?'validate':phase,{...baseDetails,...errorDiagnostics(error),code:signal?.aborted?'CANCELED':error?.code,elapsedMs:this.now()-started},signal?.aborted?'warning':'error');
        if (error?.name === 'AbortError' || error?.code === 'CANCELED' || signal?.aborted) {
          state.status = 'canceled';
          state.canceledChild = childIndex;
          if (typeof this.repository.saveCheckpoint === 'function') await this.repository.saveCheckpoint(batch.operationId, {
            status: 'canceled', scope: clone(batch.scope), sourceRevision: batch.sourceRevision, configVersion: String(batch.configVersion), rulesVersion: String(batch.rulesVersion), focusVersion: checkpointBinding.focusVersion, splitPlanFingerprint, splitPlan: clone(splitPlan), completedChildIndexes: [...completed].sort((a, b) => a - b), failedChildIndexes: state.failedChildren, totalChildren: children.length, receipts: clone(state.receipts),
          }).catch(e=>emit('checkpoint_warning',{...errorDiagnostics(e),storageArtifact:'checkpoint'},'warning'));
          throw (error?.name === 'AbortError' ? error : abortError());
        }
        if (error?.code === 'COVERAGE_INCOMPLETE') {
          state.status = 'partial';
          state.partialChild = childIndex;
          state.unprocessedChildren = [...new Set([...(state.unprocessedChildren ?? []), childIndex])];
          if (typeof this.repository.saveCheckpoint === 'function') await this.repository.saveCheckpoint(batch.operationId, {
            status: 'partial', scope: clone(batch.scope), sourceRevision: batch.sourceRevision, configVersion: String(batch.configVersion), rulesVersion: String(batch.rulesVersion), focusVersion: checkpointBinding.focusVersion, splitPlanFingerprint, splitPlan: clone(splitPlan), parentRange: clone(batch.parentRange), completedChildIndexes: [...completed].sort((a, b) => a - b), failedChildIndexes: state.failedChildren, partialChildIndexes: state.unprocessedChildren, totalChildren: children.length, receipts: clone(state.receipts), coverage: clone(error.details?.coverage ?? null),
          }).catch(e=>emit('checkpoint_warning',{...errorDiagnostics(e),storageArtifact:'checkpoint'},'warning'));
          throw error;
        }
        state.status = 'failed';
        state.failedChildren.push(childIndex);
        if (typeof this.repository.saveCheckpoint === 'function') await this.repository.saveCheckpoint(batch.operationId, {
          status: 'failed', scope: clone(batch.scope), sourceRevision: batch.sourceRevision, configVersion: String(batch.configVersion), rulesVersion: String(batch.rulesVersion), focusVersion: checkpointBinding.focusVersion, splitPlanFingerprint, splitPlan: clone(splitPlan), completedChildIndexes: [...completed].sort((a, b) => a - b), failedChildIndexes: state.failedChildren, totalChildren: children.length, receipts: clone(state.receipts), error: { code: error.code, message: error.message },
          }).catch(e=>emit('checkpoint_warning',{...errorDiagnostics(e),storageArtifact:'checkpoint'},'warning'));
        throw error;
      }
    }
    state.status = 'done';
    state.completedAt = this.now();
    if (typeof this.repository.saveCheckpoint === 'function') await this.repository.saveCheckpoint(batch.operationId, {
      status: 'done', scope: clone(batch.scope), sourceRevision: batch.sourceRevision, configVersion: String(batch.configVersion), rulesVersion: String(batch.rulesVersion), focusVersion: checkpointBinding.focusVersion, splitPlanFingerprint, splitPlan: clone(splitPlan), parentRange: clone(batch.parentRange), completedChildIndexes: state.completedChildren, failedChildIndexes: [], totalChildren: children.length, receipts: clone(state.receipts),...(state.partialSummary?{partialSummary:clone(state.partialSummary)}:{}),
          }).catch(e=>emit('checkpoint_warning',{...errorDiagnostics(e),storageArtifact:'checkpoint'},'warning'));
    // An unsplit child shares the parent's key. Its frozen batch is still
    // needed if the host exits before activation/bookkeeping. Split parents
    // already survive this cleanup; retain the unsplit parent in the same
    // bounded recovery catalog as well.
    if(this.recoveryEnabled)for(const child of children)if(child.operationId!==batch.operationId)await this.repository.clearPrivateTask?.(batch.scope,child.operationId).catch(error=>emit('checkpoint_warning',{...errorDiagnostics(error),storageArtifact:'checkpoint'},'warning'));
    return state;
    } finally { releaseContext(); }
  }

  async run(batch, options = {}) { return this.process(batch, options); }
  async summarize(batch, options = {}) { return this.process(batch, options); }
}

export { parseModelResponse, modelInvoker };
