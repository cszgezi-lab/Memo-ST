export class ShiyiError extends Error {
  constructor(message, code = 'SHIYI_ERROR', details = undefined) {
    super(message);
    this.name = 'ShiyiError';
    this.code = code;
    if (details !== undefined) this.details = details;
    if (details?.causeError instanceof Error) this.cause = details.causeError;
  }
}

export class ValidationError extends ShiyiError {
  constructor(message, details = undefined) {
    super(message, 'VALIDATION_ERROR', details);
    this.name = 'ValidationError';
  }
}

export class ScopeConflictError extends ShiyiError {
  constructor(message = 'operation scope does not match the frozen scope', details = undefined) {
    super(message, 'SCOPE_CONFLICT', details);
    this.name = 'ScopeConflictError';
  }
}

export class RevisionConflictError extends ShiyiError {
  constructor(message = 'expected revision does not match committed revision', details = undefined) {
    super(message, 'REVISION_CONFLICT', details);
    this.name = 'RevisionConflictError';
  }
}

export class PersistenceError extends ShiyiError {
  constructor(message, details = undefined) {
    super(message, 'PERSISTENCE_ERROR', details);
    this.name = 'PersistenceError';
  }
}

export class SummaryResponseError extends ShiyiError {
  constructor(message, details = undefined) {
    super(message, 'SUMMARY_RESPONSE_ERROR', details);
    this.name = 'SummaryResponseError';
  }
}

export class ProbeWriteError extends ShiyiError {
  constructor(message, details = undefined) {
    super(message, 'PROBE_WRITE_FORBIDDEN', details);
    this.name = 'ProbeWriteError';
  }
}

export function incompleteOutput(blocked = false) {
  const reason = blocked ? 'output_blocked' : 'output_truncated';
  const err = new SummaryResponseError(reason, { stage: 'parse_content', reason });
  err.code = blocked ? 'MODEL_OUTPUT_BLOCKED' : 'MODEL_OUTPUT_TRUNCATED';
  throw err;
}

export function checkOutputEnvelope(value) {
  if (!value || typeof value !== 'object') return;
  const reason = [value.finish_reason, value.finishReason, value.stop_reason, value.stopReason, value.incomplete_details?.reason, value.error?.code]
    .filter(Boolean).map(r => String(r).trim().toLowerCase());
  const blocked = value.promptFeedback?.blockReason ?? value.prompt_feedback?.block_reason;
  if (value.refusal || value.type === 'refusal' || value.blocked === true ||
      (blocked && blocked !== 'BLOCK_REASON_UNSPECIFIED') ||
      reason.some(r => /^(content_filter|safety|refusal|blocked|blocklist|prohibited_content|recitation|image_safety|spii|model_armor)$/.test(r))) incompleteOutput(true);
  if (value.aborted || value.bodyAborted || value.truncated || value.complete === false ||
      ['incomplete','cancelled','canceled','aborted','failed'].includes(value.status) || reason.some(r => /^(length|max_tokens|max_output_tokens|model_context_window_exceeded|truncated|abort|aborted|pause_turn|error|failed|failure|canceled|cancelled|timeout|incomplete|interrupted)$/.test(r))) incompleteOutput();
}

