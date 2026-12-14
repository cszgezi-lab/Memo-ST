import { ShiyiError, SummaryResponseError } from './errors.js';
import { clone, sha256 } from './utils.js';
import { diagnosticRequestId, errorDiagnostics, jsonFailure, contentType,upstreamErrorCode,upstreamErrorHint,upstreamErrorContext } from './diagnostics.js';
import {scheduleDeadline} from './request-deadline.js';
import {createChatEventStreamParser} from './provider-stream.js';
import {createGeminiEventStreamParser,geminiEndpoint} from './provider-gemini.js';
import {providerQueueScope} from './provider-scheduler.js';
import {createResponseExcerpt} from './response-excerpt.js';

// Scoped to this plugin's transport function, never a global fetch hook.
const observers=new WeakMap();
export function observeProviderRequests(fetchImpl,observer){observers.set(fetchImpl,observer);return()=>observers.delete(fetchImpl);}
const schedulers=new WeakMap();
export function scheduleProviderRequests(fetchImpl,scheduler){schedulers.set(fetchImpl,scheduler);return()=>{if(schedulers.get(fetchImpl)===scheduler)schedulers.delete(fetchImpl);scheduler.dispose();};}

export const PROVIDER_RESOURCES = Object.freeze({
  chat: '/chat/completions',
  embeddings: '/embeddings',
  models: '/models',
  rerank: '/rerank',
});
export const GOOGLE_AI_STUDIO_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';

function trimSlashes(value) {
  return String(value ?? '').replace(/^\/+|\/+$/gu, '');
}

function normalizeMode(profile) {
  const mode = profile?.endpointMode ?? profile?.mode ?? 'base';
  if (!['base','exact','gemini'].includes(mode)) throw new ShiyiError('unsupported endpoint mode', 'PROVIDER_PROFILE_INVALID');
  return mode;
}

function resourcePath(resource, profile = {}) {
  if (typeof resource === 'string' && resource.startsWith('/')) return resource;
  const name = resource === 'chatCompletions' ? 'chat' : resource;
  if (name === 'rerank') {
    const explicit = profile.rerankResource ?? profile.rerankPath;
    if (explicit) return String(explicit).startsWith('/') ? String(explicit) : `/${explicit}`;
  }
  if (!PROVIDER_RESOURCES[name]) throw new ShiyiError(`unknown provider resource: ${String(resource)}`, 'PROVIDER_RESOURCE_INVALID');
  return PROVIDER_RESOURCES[name];
}

function ensureUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new ShiyiError('provider URL is required', 'PROVIDER_PROFILE_INVALID');
  try { return new URL(value.trim()); } catch (error) { throw new ShiyiError('provider URL is invalid', 'PROVIDER_PROFILE_INVALID', { cause: error.message }); }
}

/**
 * Resolve only the resource selected by the caller.  In particular, `/v1` is
 * never added implicitly and exact mode does not attempt model-list guessing.
 */
export function resolveProviderEndpoint(profile = {}, resource = 'chat', payload = {}) {
  const mode = normalizeMode(profile);
  const input = profile.endpoint ?? profile.url ?? profile.baseUrl;
  const url = ensureUrl(input);
  if (mode === 'gemini') return geminiEndpoint(url.href,resource,{model:payload.model??profile.model,stream:payload.stream});
  if (mode === 'exact') return String(input).trim();
  const path = resourcePath(resource, profile);
  let existing = url.pathname.replace(/\/$/u, '');
  const googleBase = new URL(GOOGLE_AI_STUDIO_API_BASE);
  if (url.origin === googleBase.origin && !url.username && !url.password && !url.search && !url.hash &&
      (existing === '' || existing === '/v1beta') &&
      [PROVIDER_RESOURCES.chat, PROVIDER_RESOURCES.models, PROVIDER_RESOURCES.embeddings].includes(path)) {
    existing = googleBase.pathname;
  }
  if (existing === path || existing.endsWith(path)) return url.toString().replace(/\/$/u, '');
  url.pathname = `${existing}/${trimSlashes(path)}`;
  return url.toString().replace(/\/$/u, '');
}

export function normalizeProviderProfile(profile = {}) {
  const endpointMode = normalizeMode(profile);
  const url = profile.endpoint ?? profile.url ?? profile.baseUrl;
  ensureUrl(url);
  const authMode = profile.authMode ?? 'bearer';
  if (!['none', 'bearer', 'api-key', 'custom'].includes(authMode)) throw new ShiyiError('unsupported authMode', 'PROVIDER_PROFILE_INVALID');
  return {
    endpointMode,
    url: String(url).trim(),
    model: profile.model ? String(profile.model) : '',
    authMode,
    apiKey: profile.apiKey == null ? '' : String(profile.apiKey),
    apiKeyHeader: profile.apiKeyHeader ? String(profile.apiKeyHeader) : 'x-api-key',
    timeoutMs: Number.isFinite(profile.timeoutMs) ? profile.timeoutMs : 120000,
    rerankResource: profile.rerankResource,
  };
}

export function buildProviderHeaders(profile = {}, extra = {}) {
  const normalized = normalizeProviderProfile(profile);
  const headers = { 'content-type': 'application/json', ...extra };
  const key = normalized.apiKey.trim();
  if (normalized.authMode === 'none' || !key) return headers;
  if (normalized.endpointMode === 'gemini') headers['x-goog-api-key'] = key;
  else if (normalized.authMode === 'api-key') headers[normalized.apiKeyHeader] = key;
  else if (normalized.authMode === 'custom') headers[normalized.apiKeyHeader] = key;
  else headers.authorization = `Bearer ${key}`;
  return headers;
}

function discardResponseBody(response){
  let reader;
  try{
    const stream=response?.body;
    const cancellation=typeof stream?.cancel==='function'?stream.cancel():
      typeof stream?.getReader==='function'?(reader=stream.getReader()).cancel?.():
        stream?.[Symbol.asyncIterator]?.().return?.();
    Promise.resolve(cancellation).catch(()=>{});
  }catch{/* late transport cleanup cannot change the settled request */}
  finally{try{reader?.releaseLock();}catch{/* already released */}}
}

async function readBody(response,onBody=()=>{},signal,{onText=()=>{},collect=true}={}) {
  if (response?.aborted || response?.bodyAborted || response?.truncated) throw new SummaryResponseError('provider response body was interrupted', { aborted: true,stage:'read_body',reason:'body_interrupted' });
  try {
    if (typeof response === 'string') {if(response.length)onBody(true);onText(response);return collect?response:'';}
    // Older mobile ReadableStreams support getReader but not async iteration.
    const stream=response?.body;
    if (stream && typeof stream !== 'string' && (stream[Symbol.asyncIterator]||typeof stream.getReader==='function')) {
      const chunks = [],decoder=new TextDecoder();let bytes=false;
      const append=text=>{onText(text);if(collect)chunks.push(text);};
      const consume=chunk=>{
        if(chunk?.length||chunk?.byteLength)onBody(false);
        if(typeof chunk==='string'){if(bytes)append(decoder.decode());bytes=false;append(chunk);}
        else{bytes=true;append(decoder.decode(chunk,{stream:true}));}
      };
      const reader=typeof stream.getReader==='function'?stream.getReader():null;
      const iterator=reader?null:stream[Symbol.asyncIterator]();
      let stopped=false,rejectAbort;
      const aborted=new Promise((_,reject)=>{rejectAbort=reject;});
      // A late response can arrive with an already-aborted signal, before the
      // first read installs its race handler.
      void aborted.catch(()=>{});
      const cancel=()=>{
        if(stopped)return;stopped=true;
        // A misbehaving adapter may never settle cancellation. Request exit
        // and lock release must not wait on that promise or the pending read.
        try{Promise.resolve(reader?reader.cancel?.():iterator.return?.()).catch(()=>{});}catch{/* cleanup must not replace the original failure */}
      };
      const onAbort=()=>{cancel();rejectAbort(new ShiyiError('request canceled','CANCELED'));};
      signal?.addEventListener('abort',onAbort,{once:true});
      try{
        if(signal?.aborted)onAbort();
        while(true){
          if(signal?.aborted)throw new ShiyiError('request canceled','CANCELED');
          const read=reader?reader.read():iterator.next();
          const {done,value}=await(signal?Promise.race([read,aborted]):read);
          if(signal?.aborted)throw new ShiyiError('request canceled','CANCELED');
          if(done){if(bytes){bytes=false;append(decoder.decode());}break;}consume(value);
        }
      }catch(error){cancel();throw error;}
      finally{signal?.removeEventListener('abort',onAbort);try{reader?.releaseLock();}catch{/* an adapter may already have released its lock */}}
      return chunks.join('');
    }
    let text;
    if (typeof response?.text === 'function') text=await response.text();
    else if (typeof response?.body === 'string') text=response.body;
    else text=JSON.stringify(response?.body??response);
    if(text.length)onBody(true);onText(text);return collect?text:'';
  } catch (error) {
    if(error?.code)throw error;
    throw new SummaryResponseError('provider response body could not be read', { causeError:error, aborted: true,stage:'read_body',reason:'body_interrupted' });
  }
}

// Status already proves failure. Retain a small, promptly available error body
// for quota/auth diagnosis, but never wait the model deadline for its EOF.
async function readErrorBody(response,onBody,signal){
  const controller=new AbortController();let prefix='',closed=false,timer;
  const relay=()=>controller.abort();signal?.addEventListener('abort',relay,{once:true});if(signal?.aborted)relay();
  const deadline=new Promise(resolve=>{timer=setTimeout(()=>{closed=true;controller.abort();resolve(prefix);},250);});
  const reading=readBody(response,buffered=>{if(!closed)onBody(buffered);},controller.signal,{collect:false,onText:text=>{
    if(closed)return;prefix+=text.slice(0,16384-prefix.length);
    if(prefix.length>=16384)throw new ShiyiError('error body limit reached','ERROR_BODY_LIMIT');
  }}).then(()=>prefix,()=>prefix);
  try{return await Promise.race([reading,deadline]);}
  finally{closed=true;clearTimeout(timer);controller.abort();signal?.removeEventListener('abort',relay);}
}

export async function parseProviderJson(response, { requireStatus = true, onMetadata=()=>{},onBody=()=>{},onResponseText=()=>{},allowStream=false,allowUnmarkedJson=false,gemini=false,signal } = {}) {
  const status = Number(response?.status ?? response?.statusCode ?? 200);
  const mime=response?.headers?.get?.('content-type')??'';
  const metadata={status,statusKnown:response?.status!==undefined||response?.statusCode!==undefined,responseType:/json/i.test(mime)?'json':/html/i.test(mime)?'html':/text/i.test(mime)?'text':mime?'other':'unknown'};
  onMetadata(metadata);
  if (requireStatus && (status < 200 || status >= 300)) {
    const body = await readErrorBody(response,onBody,signal);
    onResponseText(body);
    let errorBody;try{errorBody=JSON.parse(body);}catch{errorBody={message:body.slice(0,4096)};}
    const upstreamCode=upstreamErrorCode(errorBody),upstreamHint=upstreamErrorHint(errorBody);
    const header=response?.headers?.get?.('retry-after'),seconds=header&&Number(header);
    const retryAfterMs=header?(Number.isFinite(seconds)?Math.max(0,seconds*1000):Math.max(0,Date.parse(header)-Date.now())):0;
    throw new ShiyiError(`provider returned HTTP ${status}`, 'PROVIDER_HTTP_ERROR', { ...metadata,...upstreamErrorContext(errorBody),stage:'request',reason:'http_error',bodyChars:body.length,upstreamDetailsProvided:Boolean(body.trim()),upstreamCode,upstreamHint,...(Number.isFinite(retryAfterMs)&&retryAfterMs>0?{retryAfterMs}: {}) });
  }
  let text;
  if(allowStream){
    const parser=gemini?createGeminiEventStreamParser():createChatEventStreamParser({allowUnmarkedJson}),json=[],declaredStream=/event-stream/i.test(mime),prefixes=['data:','event:','id:','retry:'];let mode=null,probe='';
    await readBody(response,onBody,signal,{collect:false,onText:chunk=>{
      onResponseText(chunk);
      if(mode==='sse'){parser.push(chunk);return;}
      if(mode==='json'){json.push(chunk);return;}
      probe+=chunk;const start=probe.trimStart();
      // Keep SSE metadata/extension lines in the SSE decoder. Some native
      // adapters label a complete JSON envelope as SSE: only a JSON container
      // prefix selects that compatibility path, never a guessed repaired body.
      if(declaredStream&&start){mode=['{','['].includes(start[0])?'json':'sse';}
      else if(/^(:|data:|event:|id:|retry:)/.test(start))mode='sse';
      else if(start&&!prefixes.some(prefix=>prefix.startsWith(start)))mode='json';
      if(mode==='sse'){parser.push(probe);probe='';}
      else if(mode==='json'){json.push(probe);probe='';}
    }});
    if(mode==='sse')return parser.finish();
    text=json.join('')+probe;
  }else text=await readBody(response,onBody,signal,{onText:onResponseText});
  try { return JSON.parse(text); } catch (error) {
    throw new SummaryResponseError('provider returned invalid JSON', jsonFailure(error,text,{...metadata,stage:'parse_envelope'}));
  }
}

/** Shared transport for connection tests and real summary/vector/rerank work. */
export class ProviderClient {
  constructor(profile, { fetchImpl = globalThis.fetch, recordRequests = true,modelRole } = {}) {
    this.profile = normalizeProviderProfile(profile);
    if (typeof fetchImpl !== 'function') throw new ShiyiError('fetch implementation is required', 'PROVIDER_FETCH_UNAVAILABLE');
    this.fetch = fetchImpl;
    this.requestLog = [];
    this.recordRequests = recordRequests;
    this.modelRole=modelRole;
  }

  async request(resource, payload, { signal, timeoutMs, headers = {}, method = 'POST', requestId=diagnosticRequestId(), purpose, onDiagnostic, rpmLimit=0, minIntervalMs=0,bypassForeground=false,allowUnmarkedJson=false,parallelGroup,parallelLimit } = {}) {
    const started=Date.now(),observer=onDiagnostic??observers.get(this.fetch);let finished=false;
    const emit=(phase,details={},level='info')=>{if(finished)return;try{observer?.({phase,level,details:{requestId,purpose:purpose??resource,modelRole:this.modelRole,elapsedMs:Date.now()-started,...details}});}catch{/* diagnostics never fail a request */}};
    const serialized=JSON.stringify(payload??{});
    const url=resolveProviderEndpoint(this.profile,resource,payload);
    const requestMeta={requestFingerprint:sha256(serialized),...(resource==='chat'?{streaming:payload?.stream===true,jsonMode:Boolean(payload?.response_format),messageCount:payload?.messages?.length??0}:{}),providerFingerprint:sha256({url,model:payload?.model??this.profile.model}),requestChars:serialized.length,requestBytes:new TextEncoder().encode(serialized).length};
    let lease,networkStarted;
    try {
      const scheduler=resource==='chat'?schedulers.get(this.fetch):null;
      if(scheduler){
        const limits=[Number(rpmLimit),...(this.modelRole==='personaReview'?[5]:[])].filter(value=>Number.isFinite(value)&&value>0);
        lease=await scheduler.acquire(providerQueueScope(url,buildProviderHeaders(this.profile,headers)),{signal,onWait:details=>emit('queued',details),rpmLimit:limits.length?Math.min(...limits):0,minIntervalMs,bypassForeground,...(this.modelRole==='summary'&&purpose==='summary'?{parallelGroup,parallelLimit}:{}),...(this.modelRole==='personaReview'?{priority:-1}:{})});
      }
      networkStarted=Date.now();
      emit('request',{stage:'request',...requestMeta,queueWaitMs:lease?.queueWaitMs??0,maxTokens:payload?.max_tokens??0,timeoutMs:timeoutMs??this.profile.timeoutMs});
      return await this.performRequest(resource,payload,{url,signal,timeoutMs,headers,method,emit,allowUnmarkedJson});
    }
    catch(thrown){const error=thrown instanceof Error?thrown:new ShiyiError('provider threw a non-Error value','PROVIDER_REQUEST_FAILED');error.details={stage:'prepare',...requestMeta,...error.details,...lease?.finish(error),queueWaitMs:lease?.queueWaitMs??(networkStarted===undefined?Math.max(0,Date.now()-started):0),requestElapsedMs:networkStarted===undefined?0:Math.max(0,Date.now()-networkStarted),requestId,purpose:purpose??resource};emit(error.code==='CANCELED'?'canceled':'failed',errorDiagnostics(error),error.code==='CANCELED'?'warning':'error');throw error;}
    finally{lease?.finish();finished=true;}
  }

  async performRequest(resource, payload, { url, signal, timeoutMs, headers, method, emit,allowUnmarkedJson }) {
    const receivingStarted=Date.now(),receiveMeta={};
    const excerpt=createResponseExcerpt({secrets:[this.profile.apiKey]});
    const onBody=buffered=>{
      if(receiveMeta.firstBodyMs!==undefined)return;
      receiveMeta.firstBodyMs=Date.now()-receivingStarted;receiveMeta.bufferedBody=buffered;
      emit('body_start',{stage:'read_body',...receiveMeta});
    };
    const gemini=this.profile.endpointMode==='gemini';
    const requestHeaders = buildProviderHeaders(this.profile, headers);
    const body=method !== 'GET' && method !== 'HEAD'?JSON.stringify(payload??{}):undefined;
    const controller = new AbortController();
    const relayAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) relayAbort();
    else signal?.addEventListener('abort', relayAbort, { once: true });
    const effectiveTimeout = timeoutMs ?? this.profile.timeoutMs;
    let timer = null;
    let timedOut = false;
    let timerLagMs = 0,backgroundSeen=false;
    if (Number.isFinite(effectiveTimeout) && effectiveTimeout > 0) {
      timer = scheduleDeadline(effectiveTimeout, timing => { timedOut = true; timerLagMs=Math.round(timing.timerLagMs); backgroundSeen=timing.backgroundSeen===true;controller.abort('provider request timeout'); });
    }
    const init = {
      method,
      headers: requestHeaders,
      signal: controller.signal,
    };
    if (body!==undefined) init.body = body;
    if (this.recordRequests) this.requestLog.push({ resource, url, payload: clone(payload), headers: clone(requestHeaders) });
    let onAbort;
    const canceled = new Promise((_, reject) => {
      // A caller's bounded recall lane timing out is not a user pressing Stop.
      // Only propagate our typed timeout; never log arbitrary signal reasons.
      onAbort = () => reject(signal?.reason instanceof ShiyiError && signal.reason.code==='TIMEOUT' && signal.reason.details?.reason==='timeout'
        ? signal.reason : new ShiyiError('request canceled', 'CANCELED'));
      if (controller.signal.aborted) onAbort(); else controller.signal.addEventListener('abort', onAbort, { once:true });
    });
    try {
      const result=await Promise.race([(async () => {
        if(controller.signal.aborted)throw new ShiyiError('request canceled','CANCELED');
        if(gemini&&typeof this.fetch.gemini!=='function')throw new ShiyiError('Gemini 原生需要酒馆的模型连接通道','PROVIDER_PROFILE_INVALID');
        const response=gemini?await this.fetch.gemini(this.profile,resource,payload,init):await this.fetch(url,init);
        if(controller.signal.aborted){discardResponseBody(response);throw new ShiyiError('request canceled','CANCELED');}
        return parseProviderJson(response,{allowStream:resource==='chat'&&payload?.stream===true,allowUnmarkedJson,gemini,onResponseText:text=>excerpt.push(text),signal:controller.signal,onBody,onMetadata:details=>{receiveMeta.responseHeadersMs=Date.now()-receivingStarted;emit('response',{...details,...receiveMeta,stage:'read_body'});}});
      })(), canceled]);
      const message=result?.choices?.[0]?.message;
      emit('complete',{stage:'parse_envelope',...receiveMeta,...result?._shiyiStream,contentType:contentType(message?.content??result),responseChars:typeof message?.content==='string'?message.content.length:undefined,choicesCount:Array.isArray(result?.choices)?result.choices.length:undefined,toolCallsCount:message?.tool_calls?.length,finishReason:result?.choices?.[0]?.finish_reason,promptTokens:result?.usage?.prompt_tokens,completionTokens:result?.usage?.completion_tokens,totalTokens:result?.usage?.total_tokens},'success');
      return result;
    } catch (error) {
      const sample=excerpt.snapshot(error?.details);
      if(sample.totalChars&&(timedOut||error?.code!=='CANCELED'&&error?.name!=='AbortError'))emit('response_excerpt',{responseExcerpt:sample},'warning');
      if(['PROVIDER_HTTP_ERROR','PROVIDER_STREAM_ERROR'].includes(error?.code))controller.abort();
      if(error&&typeof error==='object')error.details={...receiveMeta,...error.details};
      if (timedOut) {
        const timeoutError = new ShiyiError(`${resource} request timed out`, 'TIMEOUT', { ...receiveMeta,timeoutMs: effectiveTimeout,timerLagMs,backgroundSeen,stage:'request',reason:'timeout',causeError:error });
        throw timeoutError;
      }
      if(error?.code||error?.name==='AbortError'){if(error?.code==='CANCELED'||error?.name==='AbortError')error.details={...error.details,stage:'request',reason:'canceled'};throw error;}
      throw new ShiyiError('provider network request failed', 'network.request_failed', {...error?.details,stage:'request',reason:'network_unclassified',upstreamDetailsProvided:false,causeError:error});
    } finally {
      timer?.();
      controller.signal.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', relayAbort);
    }
  }

  async chatCompletions(payload, options = {}) { return this.request('chat', payload, options); }
  async embeddings(payload, options = {}) { return this.request('embeddings', payload, options); }
  async rerank(payload, options = {}) { return this.request('rerank', payload, options); }
  async models(payload = {}, options = {}) { return this.request('models', payload, { ...options, method: options.method ?? 'GET' }); }

  /** Uses the exact same task adapter as the eventual operation. */
  async testConnection({ task = 'chat', payload = {}, ...options } = {}) {
    const method = task === 'embedding' || task === 'embeddings'
      ? this.embeddings.bind(this)
      : task === 'rerank'
        ? this.rerank.bind(this)
        : task === 'models'
          ? this.models.bind(this)
          : this.chatCompletions.bind(this);
    const result = await method(payload, options);
    return { ok: true, task, result };
  }
}

export function createProviderClient(profile, options = {}) {
  return new ProviderClient(profile, options);
}
