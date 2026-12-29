import { normalizeChatResponse, stripThinking, checkSummaryEnvelope } from './provider-stream.js';
import {SummaryResponseError,checkOutputEnvelope as checkMemo2Envelope,incompleteOutput as incompleteMemo2} from './errors.js';
export const applySummaryArmor = payload => payload;
const EXTERNAL_CARRIER_TOOLS = new Set([
  'submit_story_output',
  'output_everything_here',
  'transam_content',
  'hulu_content',
]);
function extractCarrierToolText(toolCalls, finishReason) {
  if (!Array.isArray(toolCalls) || toolCalls.length !== 1) return null;
  if (finishReason && !/^(?:stop|tool_calls|function_call|end_turn)$/i.test(String(finishReason).trim())) return null;
  const call = toolCalls[0];
  const name = String(call?.function?.name ?? call?.name ?? '').trim();
  if (!EXTERNAL_CARRIER_TOOLS.has(name)) return null;
  const rawArgs = call?.function?.arguments ?? call?.arguments;
  let parsed = rawArgs;
  if (typeof rawArgs === 'string') {
    try { parsed = JSON.parse(rawArgs); } catch { return null; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const carried = typeof parsed.content === 'string' ? parsed.content
    : (typeof parsed.response === 'string' ? parsed.response : null);
  return typeof carried === 'string' && carried.trim() ? carried : null;
}
export async function bufferMemo2Response(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const stream = raw.body?.[Symbol.asyncIterator];
  const bytes = ArrayBuffer.isView(raw.body) || raw.body instanceof ArrayBuffer;
  if (!stream && !bytes && typeof raw.arrayBuffer !== 'function' && typeof raw.text !== 'function') return raw;
  checkMemo2Envelope(raw);
  let body = '';
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    if (bytes) body = decoder.decode(raw.body);
    else if (typeof raw.arrayBuffer === 'function') body = decoder.decode(await raw.arrayBuffer());
    else if (!stream) body = await raw.text();
    else {
      for await (const chunk of raw.body) body += typeof chunk === 'string' ? decoder.decode() + chunk : decoder.decode(chunk, { stream: true });
      body += decoder.decode();
    }
  } catch { incompleteMemo2(); }
  checkMemo2Envelope(raw);
  return { status: raw.status ?? raw.statusCode, body };
}

export function memo2ResponseContent(raw, { summary = false } = {}) {
  let value = raw;
  for (let level = 0; level < 8; level++) {
    if (typeof value === 'string') {
      const trimmed = value.trimStart();
      if (!trimmed.startsWith('{')) return stripThinking(value);
      try { value = JSON.parse(trimmed); } catch { incompleteMemo2(); }
    }
    if (!value || typeof value !== 'object') incompleteMemo2();
    checkSummaryEnvelope(value, summary);
    if (value.body != null) {
      if (value.ok === false || Number(value.status ?? value.statusCode) >= 400 || value.error) {
        throw new SummaryResponseError('provider_error', { stage: 'read_body', status: value.status ?? value.statusCode });
      }
      value = value.body;
      continue;
    }
    if (value.output || value.choices || value.candidates || Array.isArray(value.content)) value = normalizeChatResponse(value, { summary });
    const choice = value.choices?.[0], candidate = value.candidates?.[0];
    const message = choice?.message ?? value.message;
    if (message?.tool_calls?.length) {
      const carried = extractCarrierToolText(message.tool_calls, choice?.finish_reason ?? value?.finish_reason);
      if (carried != null) return stripThinking(carried);
      incompleteMemo2();
    }
    const content = message?.content ?? candidate?.content?.parts ?? choice?.text ?? value.output_text ?? value.content;
    for (const part of [value, choice, candidate, message]) checkSummaryEnvelope(part, summary);
    if (Array.isArray(content)) for (const part of content) checkMemo2Envelope(part);
    if (value.ok === false || Number(value.status ?? value.statusCode) >= 400 || value.error) {
      throw new SummaryResponseError('provider_error', { stage: 'read_body', status: value.status ?? value.statusCode });
    }
    if (Array.isArray(content)) return stripThinking(content.filter(p => !p?.thought && !['thinking','reasoning'].includes(p?.type)).map(p => typeof p === 'string' ? p : p?.text ?? '').join(''));
    if (typeof content === 'string') return stripThinking(content);
    if (choice || candidate || value.choices || value.candidates) incompleteMemo2();
    return JSON.stringify(value);
  }
  incompleteMemo2();
}
