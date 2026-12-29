import { ShiyiError, SummaryResponseError, checkOutputEnvelope, incompleteOutput } from './errors.js';
import { clone, sha256 } from './utils.js';
import { diagnosticRequestId, errorDiagnostics, jsonFailure, contentType,upstreamErrorCode,upstreamErrorHint,upstreamErrorContext } from './diagnostics.js';
import {scheduleDeadline} from './request-deadline.js';
import {createChatEventStreamParser,normalizeChatResponse,rejectionHints} from './provider-stream.js';
import {createGeminiEventStreamParser,geminiEndpoint,buildGeminiChatRequestBody} from './provider-gemini.js';
import {providerQueueScope} from './provider-scheduler.js';
import {createResponseExcerpt} from './response-excerpt.js';

// Scoped to this plugin's transport function, never a global fetch hook.
const observers=new WeakMap();
export function observeProviderRequests(fetchImpl,observer){observers.set(fetchImpl,observer);return()=>observers.delete(fetchImpl);}
const schedulers=new WeakMap();
export function scheduleProviderRequests(fetchImpl,scheduler){schedulers.set(fetchImpl,scheduler);return()=>{if(schedulers.get(fetchImpl)===scheduler)schedulers.delete(fetchImpl);scheduler.dispose();};}

export const PROVIDER_RESOURCES = Object.freeze({
  chat: '/chat/completions',
  models: '/models',
  rerank: '/rerank',
});
export const GOOGLE_AI_STUDIO_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';

function trimSlashes(value) {
  return String(value ?? '').replace(/^\/+|\/+$/gu, '');
}

function normalizeMode(profile) {
  const mode = profile?.endpointMode ?? profile?.mode ?? 'base';
  if (!['base','exact','gemini','anthropic','responses'].includes(mode)) throw new ShiyiError('unsupported endpoint mode', 'PROVIDER_PROFILE_INVALID');
  return mode;
}

function protocolOf(profile){
  const mode=normalizeMode(profile);
  if(['gemini','anthropic','responses'].includes(mode))return mode;
  if(['anthropic','responses'].includes(profile.protocol))return profile.protocol;
  const path=ensureUrl(profile.endpoint??profile.url??profile.baseUrl).pathname.replace(/\/+$/,'');
  if(path.endsWith('/messages'))return 'anthropic';
  if(path.endsWith('/responses'))return 'responses';
  return 'chat';
}

function nativeEndpoint(url,protocol,resource){
  if(!['models','chat','chatCompletions'].includes(resource))throw new ShiyiError('unsupported native resource','PROVIDER_RESOURCE_INVALID');
  const base=url.pathname.replace(/\/+$/,'').replace(/\/(?:messages|responses|models)$/,'');
  const tail=resource==='models'?'models':protocol==='anthropic'?'messages':'responses';
  url.pathname=base+(/\/v\d+[a-z]*$/i.test(base)?'':'/v1')+'/'+tail;
  return url.href;
}

function nativeRequest(profile,payload){
  const protocol=protocolOf(profile);
  if(protocol!=='anthropic'&&protocol!=='responses')return payload;
  const model=payload.model??profile.model;
  const messages=[],system=[];
  const anthropic=protocol==='anthropic';
  for(const row of payload.messages??[]){
    const role=row.role;
    const text=Array.isArray(row.content)?row.content.map(part=>{
      if(typeof part==='string')return part;
      if(typeof part?.text==='string')return part.text;
      throw new ShiyiError('unsupported native message part','PROVIDER_PROFILE_INVALID');
    }).join(''):String(row.content??'');
    if(role==='system'||role==='developer')system.push(text);
    else messages.push({role:role==='assistant'?'assistant':'user',content:text});
  }
  const body={model,stream:payload.stream===true};
  for(const key of ['temperature','top_p'])if(Number.isFinite(payload[key]))body[key]=payload[key];
  const limit=payload.max_output_tokens??payload.max_completion_tokens??payload.max_tokens;
  if(anthropic){
    body.max_tokens=limit>0?Math.floor(limit):8192;
    body.messages=messages;
    if(system.length)body.system=system.join('\n\n');
    if(payload.stop)body.stop_sequences=Array.isArray(payload.stop)?payload.stop:[payload.stop];
  }else{
    body.input=payload.input??messages;
    if(system.length)body.instructions=system.join('\n\n');
    else if(payload.instructions)body.instructions=payload.instructions;
    if(limit>0)body.max_output_tokens=Math.floor(limit);
    if(payload.response_format?.type==='json_object')body.text={format:{type:'json_object'}};
    if(payload.response_format?.type==='json_schema')body.text={format:{type:'json_schema',...payload.response_format.json_schema}};
  }
  return body;
}

function retryChatPayload(payload,error,protocol,switched){
  const d=error?.details??{};
  const status=Number(d.status);
  if(['CANCELED','MODEL_OUTPUT_BLOCKED'].includes(error?.code)||error?.name==='AbortError'||[401,403,429].includes(status)||
    ['context_limit','content_blocked'].includes(d.upstreamHint)||['invalid_api_key','insufficient_quota','api_key_missing'].includes(d.upstreamCode))return null;
  const next={...payload};
  let changed=false;
  const rejected=status===400||status===422||!status&&(d.upstreamHint==='unsupported_parameter'||d.reason==='upstream_error'||d.reason==='stream_error');
  if(rejected){
    if(d.rejectMaxTokens&&protocol==='chat'&&Object.hasOwn(next,'max_tokens')){
      next.max_completion_tokens??=next.max_tokens;
      delete next.max_tokens;
      changed=true;
    }
    if(d.rejectTemperature&&Object.hasOwn(next,'temperature')){
      delete next.temperature;
      changed=true;
    }
  }
  if(!switched&&(d.rejectStream&&rejected||[406,415].includes(status))){
    next.stream=payload.stream!==true;
    changed=true;
  }
  return changed?next:null;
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
  const protocol=protocolOf(profile);
  if(protocol==='anthropic'||protocol==='responses')return nativeEndpoint(url,protocol,resource);
  const path = resourcePath(resource, profile);
  let existing = url.pathname.replace(/\/$/u, '');
  const googleBase = new URL(GOOGLE_AI_STUDIO_API_BASE);
  if (url.origin === googleBase.origin && !url.username && !url.password && !url.search && !url.hash &&
      (existing === '' || existing === '/v1beta') &&
      [PROVIDER_RESOURCES.chat, PROVIDER_RESOURCES.models].includes(path)) {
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
    protocol:protocolOf(profile),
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
  const anthropic=normalized.protocol==='anthropic';
  if(anthropic)headers['anthropic-version']??='2023-06-01';
  if (normalized.authMode === 'none' || !key) return headers;
  if (anthropic)headers['x-api-key']=key;
  else if (normalized.endpointMode === 'gemini') headers['x-goog-api-key'] = key;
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

function strictDecode(decoder,...args){
  try{return decoder.decode(...args);}catch{incompleteOutput();}
}

async function readBody(response,onBody=()=>{},signal,{onText=()=>{},collect=true}={}) {
  if (response?.aborted || response?.bodyAborted || response?.truncated) throw new SummaryResponseError('provider response body was interrupted', { aborted: true,stage:'read_body',reason:'body_interrupted' });
  try {
    if (typeof response === 'string') {if(response.length)onBody(true);onText(response);return collect?response:'';}
    // Older mobile ReadableStreams support getReader but not async iteration.
    const stream=response?.body;
    if (stream && typeof stream !== 'string' && (stream[Symbol.asyncIterator]||typeof stream.getReader==='function')) {
      const chunks = [],decoder=new TextDecoder('utf-8',{fatal:true});let bytes=false;
      const append=text=>{onText(text);if(collect)chunks.push(text);};
      const consume=chunk=>{
        if(chunk?.length||chunk?.byteLength)onBody(false);
        if(typeof chunk==='string'){if(bytes)append(strictDecode(decoder));bytes=false;append(chunk);}
        else{bytes=true;append(strictDecode(decoder,chunk,{stream:true}));}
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
          if(done){if(bytes){bytes=false;append(strictDecode(decoder));}break;}consume(value);
        }
      }catch(error){cancel();throw error;}
      finally{signal?.removeEventListener('abort',onAbort);try{reader?.releaseLock();}catch{/* an adapter may already have released its lock */}}
      return chunks.join('');
    }
    let text;
    const data=response?.body??response;
    if(ArrayBuffer.isView(data)||data instanceof ArrayBuffer)text=strictDecode(new TextDecoder('utf-8',{fatal:true}),data);
    else if(typeof response?.arrayBuffer==='function')text=strictDecode(new TextDecoder('utf-8',{fatal:true}),await response.arrayBuffer());
    else if (typeof response?.text === 'function') text=await response.text();
    else if (typeof response?.body === 'string') text=response.body;
    else text=JSON.stringify(response?.body??response);
    if(text.length)onBody(true);onText(text);return collect?text:'';
  } catch (error) {
    if(error?.code && error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA')throw error;
    try{incompleteOutput();}catch(interrupted){interrupted.details.protocolDrop=true;throw interrupted;}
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

export async function parseProviderJson(response, { requireStatus = true, onMetadata=()=>{},onBody=()=>{},onResponseText=()=>{},allowStream=false,allowUnmarkedJson=false,summary=false,gemini=false,chat,signal } = {}) {
  const status = Number(response?.status ?? response?.statusCode ?? 200);
  const headerValue=key=>response?.headers?.get?.(key)??Object.entries(response?.headers??{}).find(([k])=>k.toLowerCase()===key)?.[1];
  const mime=headerValue('content-type')??'';
  const metadata={status,statusKnown:response?.status!==undefined||response?.statusCode!==undefined,responseType:/json/i.test(mime)?'json':/html/i.test(mime)?'html':/text/i.test(mime)?'text':mime?'other':'unknown'};
  onMetadata(metadata);
  if (requireStatus && (status < 200 || status >= 300)) {
    const body = await readErrorBody(response,onBody,signal);
    onResponseText(body);
    let errorBody;try{errorBody=JSON.parse(body);}catch{errorBody={message:body.slice(0,4096)};}
    const upstreamCode=upstreamErrorCode(errorBody),upstreamHint=upstreamErrorHint(errorBody);
    const header=headerValue('retry-after'),seconds=header&&Number(header);
    const retryAfterMs=header?(Number.isFinite(seconds)?Math.max(0,seconds*1000):Math.max(0,Date.parse(header)-Date.now())):0;
    throw new ShiyiError(`provider returned HTTP ${status}`, 'PROVIDER_HTTP_ERROR', { ...metadata,...upstreamErrorContext(errorBody),...rejectionHints(errorBody),stage:'request',reason:'http_error',bodyChars:body.length,upstreamDetailsProvided:Boolean(body.trim()),upstreamCode,upstreamHint,...(Number.isFinite(retryAfterMs)&&retryAfterMs>0?{retryAfterMs}: {}) });
  }
  checkOutputEnvelope(response);
  let text;
  if(chat!==false&&(allowStream||/event-stream/i.test(mime))){
    const parser=gemini?createGeminiEventStreamParser({summary}):createChatEventStreamParser({allowUnmarkedJson,summary}),json=[],declaredStream=/event-stream/i.test(mime),prefixes=['data:','event:','id:','retry:'];let mode=null,probe='';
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
    checkOutputEnvelope(response);
    if(mode==='sse')return parser.finish();
    text=json.join('')+probe;
  }else text=await readBody(response,onBody,signal,{onText:onResponseText});
  checkOutputEnvelope(response);
  let value;
  try { value=JSON.parse(text); } catch (error) {
    throw new SummaryResponseError('provider returned invalid JSON', {...jsonFailure(error,text,{...metadata,stage:'parse_envelope'}),...(allowStream?{protocolDrop:true}:{})});
  }
  if(chat!==false&&(chat||allowStream||gemini||value?.choices||value?.output_text!=null||Array.isArray(value?.output)||Array.isArray(value?.candidates)||value?.type==='message')){
    const normalized=normalizeChatResponse(value,{summary});
    if(allowStream&&(!normalized?.choices?.length||!normalized.choices.some(c=>c?.message?.content?.trim()||c?.message?.tool_calls?.length))){
      throw new SummaryResponseError('empty model response',{reason:'stream_invalid',stage:'parse_envelope',protocolDrop:true});
    }
    return normalized;
  }
  return value;
}

/** Shared transport for connection tests and real summary/rerank work. */
export class ProviderClient {
  constructor(profile, { fetchImpl, recordRequests = true,modelRole } = {}) {
    this.profile = normalizeProviderProfile(profile);
    const hasExplicit = fetchImpl !== undefined;
    if (hasExplicit ? typeof fetchImpl !== 'function' : typeof globalThis.fetch !== 'function') {
      throw new ShiyiError('fetch implementation is required', 'PROVIDER_FETCH_UNAVAILABLE');
    }
    this.fetch = hasExplicit ? fetchImpl : (...args) => globalThis.fetch(...args);
    this.requestLog = [];
    this.recordRequests = recordRequests;
    this.modelRole=modelRole;
  }

  async request(resource,payload,options={}){
    if(resource!=='chat')return this.requestOnce(resource,payload,options);
    const protocol=protocolOf(this.profile);
    let current=payload??{},switched=false;
    for(let attempt=0;;attempt++){
      try{return await this.requestOnce(resource,nativeRequest(this.profile,current),options);}
      catch(error){
        if(options.signal?.aborted||attempt>=3)throw error;
        const limitKey = ['max_tokens','max_completion_tokens','max_output_tokens'].find(key => Number.isFinite(current[key]));
        const details = error.details ?? {};
        if (options.purpose === 'summary' && [400,422].includes(Number(details.status)) &&
            details.upstreamHint === 'output_limit' && limitKey) {
          const reported = Number.isSafeInteger(details.upstreamLimit) && details.upstreamLimit >= 1024 && details.upstreamLimit < current[limitKey] ? details.upstreamLimit : null;
          const lower = reported ?? [32768,16384,8192].find(value => value < current[limitKey]);
          if (!lower) throw error;
          current = {...current, [limitKey]:lower};
          continue;
        }
        const next=retryChatPayload(current,error,protocol,switched);
        if(!next)throw error;
        switched||=!!current.stream!==!!next.stream;
        current=next;
      }
    }
  }

  async requestOnce(resource, payload, { signal, timeoutMs, headers = {}, method = 'POST', requestId=diagnosticRequestId(), purpose, onDiagnostic, rpmLimit=0, minIntervalMs=0,bypassForeground=false,windowGroup,allowUnmarkedJson=false } = {}) {
    const started=Date.now(),observer=onDiagnostic??observers.get(this.fetch);let finished=false;
    const emit=(phase,details={},level='info')=>{if(finished||purpose==='summary'&&level==='info'&&phase!=='request')return;try{observer?.({phase,level,details:{requestId,purpose:purpose??resource,modelRole:this.modelRole,elapsedMs:Date.now()-started,...details}});}catch{/* diagnostics never fail a request */}};
    const serialized=JSON.stringify(payload??{});
    const url=resolveProviderEndpoint(this.profile,resource,payload);
    const requestMeta={requestFingerprint:sha256(serialized),...(resource==='chat'?{streaming:payload?.stream===true,jsonMode:Boolean(payload?.response_format),messageCount:payload?.messages?.length??0}:{}),providerFingerprint:sha256({url,model:payload?.model??this.profile.model}),requestChars:serialized.length,requestBytes:new TextEncoder().encode(serialized).length};
    let lease,networkStarted;
    try {
      const scheduler=resource==='chat'?schedulers.get(this.fetch):null;
      if(scheduler){
        const limits=[Number(rpmLimit)].filter(value=>Number.isFinite(value)&&value>0);
        lease=await scheduler.acquire(providerQueueScope(url,buildProviderHeaders(this.profile,headers)),{signal,onWait:details=>emit('queued',details),rpmLimit:limits.length?Math.min(...limits):0,minIntervalMs,bypassForeground,windowGroup});
      }
      networkStarted=Date.now();
      emit('request',{streaming:payload?.stream===true,stage:'request',...requestMeta,queueWaitMs:lease?.queueWaitMs??0,maxTokens:payload?.max_tokens??payload?.max_completion_tokens??payload?.max_output_tokens??0,timeoutMs:timeoutMs??this.profile.timeoutMs});
      return await this.performRequest(resource,payload,{url,signal,timeoutMs,headers,method,emit,purpose,allowUnmarkedJson});
    }
    catch(thrown){const error=thrown instanceof Error?thrown:new ShiyiError('provider threw a non-Error value','PROVIDER_REQUEST_FAILED');error.details={stage:'prepare',...requestMeta,...error.details,...lease?.finish(error),queueWaitMs:lease?.queueWaitMs??(networkStarted===undefined?Math.max(0,Date.now()-started):0),requestElapsedMs:networkStarted===undefined?0:Math.max(0,Date.now()-networkStarted),requestId,purpose:purpose??resource};emit(error.code==='CANCELED'?'canceled':'failed',errorDiagnostics(error),error.code==='CANCELED'?'warning':'error');throw error;}
    finally{lease?.finish();finished=true;}
  }

  async performRequest(resource, payload, { url, signal, timeoutMs, headers, method, emit,purpose,allowUnmarkedJson }) {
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
    const hardCeilingMs = Number.isFinite(effectiveTimeout) && effectiveTimeout > 0 ? Math.max(effectiveTimeout * 2, resource === 'chat' ? 1200000 : effectiveTimeout) : 0;
    let timer = null, hardTimer = null;
    let timedOut = false;
    let timerLagMs = 0,backgroundSeen=false;
    const triggerTimeout = timing => {
      if (timedOut || controller.signal.aborted) return;
      timedOut = true;
      timerLagMs = Math.round(timing?.timerLagMs ?? 0);
      backgroundSeen = timing?.backgroundSeen === true;
      controller.abort('provider request timeout');
    };
    const armIdleTimer = () => {
      timer?.();
      timer = null;
      if (Number.isFinite(effectiveTimeout) && effectiveTimeout > 0 && !timedOut && !controller.signal.aborted) {
        timer = scheduleDeadline(effectiveTimeout, triggerTimeout);
      }
    };
    if (Number.isFinite(effectiveTimeout) && effectiveTimeout > 0) {
      armIdleTimer();
      if (hardCeilingMs > effectiveTimeout) hardTimer = scheduleDeadline(hardCeilingMs, triggerTimeout);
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
        const directGemini=gemini&&typeof this.fetch.gemini!=='function';
        if(directGemini&&resource==='chat')init.body=JSON.stringify(buildGeminiChatRequestBody(payload));
        const response=gemini&&!directGemini?await this.fetch.gemini(this.profile,resource,payload,init):await this.fetch(url,init);
        if(controller.signal.aborted){discardResponseBody(response);throw new ShiyiError('request canceled','CANCELED');}
        return parseProviderJson(response,{summary:purpose==='summary',chat:resource==='chat',allowStream:resource==='chat',allowUnmarkedJson,gemini:gemini&&resource==='chat',onResponseText:text=>{if(text)armIdleTimer();excerpt.push(text);},signal:controller.signal,onBody:buffered=>{armIdleTimer();onBody(buffered);},onMetadata:details=>{armIdleTimer();receiveMeta.responseHeadersMs=Date.now()-receivingStarted;emit('response',{...details,...receiveMeta,stage:'read_body'});}});
      })(), canceled]);
      const message=result?.choices?.[0]?.message;
      emit('complete',{streaming:payload?.stream===true||!!result?._shiyiStream,stage:'parse_envelope',...receiveMeta,...result?._shiyiStream,contentType:contentType(message?.content??result),responseChars:typeof message?.content==='string'?message.content.length:undefined,choicesCount:Array.isArray(result?.choices)?result.choices.length:undefined,toolCallsCount:message?.tool_calls?.length,finishReason:result?.choices?.[0]?.finish_reason,promptTokens:result?.usage?.prompt_tokens,completionTokens:result?.usage?.completion_tokens,totalTokens:result?.usage?.total_tokens},'success');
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
      hardTimer?.();
      controller.signal.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', relayAbort);
    }
  }

  async chatCompletions(payload, options = {}) { return this.request('chat', payload, options); }
  async rerank(payload, options = {}) { return this.request('rerank', payload, options); }
  async models(payload = {}, options = {}) { return this.request('models', payload, { ...options, method: options.method ?? 'GET' }); }

  /** Uses the exact same task adapter as the eventual operation. */
  async testConnection({ task = 'chat', payload = {}, ...options } = {}) {
    const method = task === 'rerank'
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
