import { ShiyiError } from './errors.js';
import { providerEnvelopeFailure } from './product-feedback.js';
import { geminiEndpoint } from './provider-gemini.js';

const STATUS_TEXT = new Map([
  ['bad request', 400], ['unauthorized', 401], ['forbidden', 403],
  ['not found', 404], ['request timeout', 408], ['too many requests', 429],
  ['internal server error', 500], ['bad gateway', 502],
  ['service unavailable', 503], ['gateway timeout', 504],
]);

function requestHeaders(host) {
  const contextGetter = host?.SillyTavern?.getContext ?? host?.getContext;
  const context = typeof contextGetter === 'function'
    ? contextGetter.call(host?.SillyTavern ?? host) : null;
  const getter = context?.getRequestHeaders ?? host?.getRequestHeaders;
  if (typeof getter !== 'function') {
    // Non-host core fixtures and direct browser consumers remain usable. An
    // actual ST context must supply its public authenticated headers accessor.
    if (typeof contextGetter !== 'function') return null;
    throw new ShiyiError('酒馆未提供本地请求认证，请刷新页面后重试', 'ST_CSRF_UNAVAILABLE');
  }
  const headers = new Headers(getter.call(context ?? host));
  headers.set('Content-Type', 'application/json');
  return headers;
}

function upstreamHeaders(init) {
  const headers = new Headers(init.headers ?? {});
  const values = Object.fromEntries(headers.entries());
  // ST's CUSTOM route reads its saved secret before merging custom headers.
  // Always override the exact Authorization property, including unauthenticated
  // requests. An absent plugin key must never fall through to the host's key.
  values.Authorization = headers.get('authorization') ?? '';
  delete values.authorization;
  return values;
}

async function checkNativeEnvelope(response) {
  if (!response?.ok || typeof response.clone !== 'function') return response;
  let value;
  try { value = await response.clone().json(); } catch { return response; }
  if (!value?.error) return response;
  // ST 1.17.0 reports non-stream failures and failed model discovery as HTTP
  // 200 envelopes. Only recognized status text can recover a discarded status;
  // no Retry-After header is invented when the server did not forward it.
  const message = value?.error?.message;
  const recoveredStatus = typeof message === 'string'
    ? STATUS_TEXT.get(message.trim().toLowerCase()) : undefined;
  const normalized = { ...value, ...(recoveredStatus ? { status: recoveredStatus } : {}) };
  if (value.quota_error === true) normalized.error = { ...value.error, code: 'insufficient_quota' };
  const error = providerEnvelopeFailure(normalized);
  error.details = { ...error.details, stage: 'request', reason: 'http_error', transport: 'st_native', upstreamDetailsProvided: Boolean(message) };
  throw error;
}

const GEMINI_BLOCKED_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'MODEL_ARMOR']);

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function cleanGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(cleanGeminiSchema);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    out[k] = cleanGeminiSchema(v);
  }
  return out;
}

function buildGeminiChatRequestBody(payload = {}) {
  const systemParts = [];
  const contents = [];
  for (const msg of Array.isArray(payload.messages) ? payload.messages : []) {
    const text = textOfContent(msg?.content);
    if (!text) continue;
    if (msg.role === 'system') {
      systemParts.push({ text });
      continue;
    }
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const prev = contents.at(-1);
    if (prev && prev.role === role) prev.parts.push({ text });
    else contents.push({ role, parts: [{ text }] });
  }
  if (!contents.length) contents.push({ role: 'user', parts: [{ text: '' }] });

  const generationConfig = {};
  if (Number.isFinite(payload.max_tokens) && payload.max_tokens > 0) generationConfig.maxOutputTokens = Math.floor(payload.max_tokens);
  if (Number.isFinite(payload.temperature)) generationConfig.temperature = payload.temperature;
  if (Number.isFinite(payload.top_p)) generationConfig.topP = payload.top_p;
  if (Number.isFinite(payload.top_k)) generationConfig.topK = Math.floor(payload.top_k);
  if (Number.isFinite(payload.seed)) generationConfig.seed = Math.floor(payload.seed);
  if (typeof payload.stop === 'string' && payload.stop) generationConfig.stopSequences = [payload.stop];
  else if (Array.isArray(payload.stop) && payload.stop.length) generationConfig.stopSequences = payload.stop.map(String);

  const format = payload.response_format;
  if (format?.type === 'json_object' || format?.type === 'json_schema') {
    generationConfig.responseMimeType = 'application/json';
    if (format.type === 'json_schema' && format.json_schema?.schema) {
      generationConfig.responseSchema = cleanGeminiSchema(format.json_schema.schema);
    }
  }

  const body = { contents };
  if (systemParts.length) body.systemInstruction = { parts: systemParts };
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;

  if (Array.isArray(payload.tools) && payload.tools.length) {
    const declarations = payload.tools
      .filter(t => t?.type === 'function' && t.function?.name)
      .map(t => ({
        name: t.function.name,
        ...(t.function.description ? { description: t.function.description } : {}),
        ...(t.function.parameters ? { parameters: cleanGeminiSchema(t.function.parameters) } : {}),
      }));
    if (declarations.length) {
      body.tools = [{ functionDeclarations: declarations }];
      const choice = payload.tool_choice;
      if (choice === 'required') body.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
      else if (choice === 'none') body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
      else if (choice && typeof choice === 'object' && choice.function?.name) {
        body.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.function.name] } };
      }
    }
  }
  return body;
}

function normalizeGeminiJsonResponse(value) {
  if (!value || typeof value !== 'object' || value.error || Array.isArray(value.choices)) return value;
  const candidate = Array.isArray(value.candidates) ? value.candidates[0] : null;
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const visible = parts.filter(part => part?.thought !== true);
  const text = visible.map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
  const calls = visible
    .filter(part => Object.hasOwn(part ?? {}, 'functionCall'))
    .map((part, idx) => ({
      index: idx,
      id: part.functionCall.id ?? `gemini-call-${idx}`,
      type: 'function',
      function: {
        name: String(part.functionCall.name ?? ''),
        arguments: JSON.stringify(part.functionCall.args ?? {}),
      },
    }));
  const reason = candidate?.finishReason;
  const blockReason = value.promptFeedback?.blockReason;
  const finish_reason = blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED'
    ? 'content_filter'
    : reason === 'STOP' ? (calls.length ? 'tool_calls' : 'stop')
    : reason === 'MAX_TOKENS' ? 'length'
    : GEMINI_BLOCKED_REASONS.has(reason) ? 'content_filter'
    : null;
  const usage = value.usageMetadata;
  const counts = usage && Object.fromEntries([
    ['prompt_tokens', usage.promptTokenCount],
    ['completion_tokens', usage.candidatesTokenCount],
    ['total_tokens', usage.totalTokenCount],
  ].filter(([, count]) => Number.isSafeInteger(count) && count >= 0));
  return {
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: text,
        ...(calls.length ? { tool_calls: calls } : {}),
      },
      finish_reason,
    }],
    ...(counts && Object.keys(counts).length ? { usage: counts } : {}),
  };
}

/** Original SillyTavern 1.17/1.19 public routes; no host connection or secret writes. */
export function createSTProductFetch(host, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw new ShiyiError('fetch implementation is required', 'PROVIDER_FETCH_UNAVAILABLE');
  const productFetch = async (url, init = {}) => {
    let transport = 'browser_direct';
    try {
      const target = new URL(url);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password)
        throw new ShiyiError('API 地址必须是不含内嵌凭据的 HTTP(S) 地址', 'PROVIDER_PROFILE_INVALID');
      const method = (init.method ?? 'POST').toUpperCase();
      const resource = !target.search && !target.hash && (
        method === 'GET' && target.pathname.endsWith('/models') ? 'models' :
        method === 'POST' && target.pathname.endsWith('/chat/completions') ? 'chat' : null);
      if (!resource) {
        // ST's vector routes use its saved API secrets, and have no independent
        // rerank route. Keep plugin-owned embeddings/rerank/exact custom paths
        // direct: those servers must allow browser CORS. Do not enable or depend
        // on ST's optional, disabled-by-default generic /proxy route.
        return await fetchImpl.call(host, url, init);
      }
      transport = 'st_native';
      const headers = requestHeaders(host);
      if (!headers) {
        transport = 'browser_direct';
        return await fetchImpl.call(host, url, init);
      }
      const suffix = resource === 'models' ? '/models' : '/chat/completions';
      const base = target.href.slice(0, -suffix.length);
      const payload = resource === 'chat' ? JSON.parse(init.body ?? '{}') : {};
      const upstream = upstreamHeaders(init);
      const body = {
        ...payload,
        chat_completion_source: 'custom', custom_url: base,
        custom_include_headers: JSON.stringify(upstream),
        ...(resource === 'chat' ? {
          custom_include_body: JSON.stringify(payload),
          custom_exclude_body: '', custom_prompt_post_processing: '',
          stream: payload.stream === true,
        } : {}),
      };
      const response = await fetchImpl.call(host, `/api/backends/chat-completions/${resource === 'models' ? 'status' : 'generate'}`, {
        method: 'POST', headers, credentials: 'same-origin', signal: init.signal,
        body: JSON.stringify(body),
      });
      // Stream failures retain the server's HTTP status and original body.
      return resource === 'chat' && payload.stream === true ? response : await checkNativeEnvelope(response);
    } catch (error) {
      if (error && typeof error === 'object') error.details = { ...error.details, transport };
      throw error;
    }
  };
  // Original ST's makersuite route hardcodes Google's host and reads ST's own
  // MAKERSUITE secret. Call Gemini's REST endpoint directly with this plugin's
  // isolated key/URL (both official Google AI Studio and Gemini proxies support
  // CORS; users needing ST server-side proxy can use OpenAI-compatible mode).
  productFetch.gemini = async (profile, resource, payload, init = {}) => {
    const transport = 'browser_direct';
    try {
      const list = resource === 'models';
      const stream = !list && payload?.stream === true;
      const endpoint = geminiEndpoint(profile.url, list ? 'models' : 'chat', {
        model: payload?.model ?? profile.model,
        stream,
      });
      const headers = new Headers(init.headers ?? {});
      if (profile.apiKey) headers.set('x-goog-api-key', String(profile.apiKey).trim());
      if (list) headers.delete('content-type');
      else headers.set('content-type', 'application/json');
      const requestInit = {
        method: list ? 'GET' : 'POST',
        headers: Object.fromEntries(headers.entries()),
        signal: init.signal,
        ...(list ? {} : { body: JSON.stringify(buildGeminiChatRequestBody(payload)) }),
      };
      const response = await fetchImpl.call(host, endpoint, requestInit);
      if (list || stream || !response?.ok) return response;
      const raw = await response.json();
      const normalized = normalizeGeminiJsonResponse(raw);
      return new Response(JSON.stringify(normalized), {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    } catch (error) {
      if (error && typeof error === 'object') error.details = { ...error.details, transport };
      throw error;
    }
  };
  return productFetch;
}
