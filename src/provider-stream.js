import {SummaryResponseError,ShiyiError,checkOutputEnvelope,incompleteOutput} from './errors.js';
import {nativeStreamErrorCode} from './diagnostics.js';
import {providerEnvelopeFailure} from './product-feedback.js';

const invalid=(reason='stream_invalid',details={})=>{throw new SummaryResponseError('chat stream was not complete or valid',{reason,stage:'read_body',...details});};
// Relays may append an empty legacy placeholder alongside modern tool_calls.
// Accept only empty known fields; never consume an actual legacy tool call.
const emptyLegacyCall=value=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.entries(value).every(([key,part])=>(key==='name'||key==='arguments')&&part==='');
export function stripThinking(value){
  if(typeof value!=='string'||!/<\/?think\b/i.test(value))return value;
  let depth=0,cursor=0,text='';
  for(const match of value.matchAll(/<(\/?)think\b[^>]*>/gi)){
    if(match[1]){
      if(!depth)incompleteOutput();
      depth--;
      if(!depth)cursor=match.index+match[0].length;
    }else{
      if(!depth)text+=value.slice(cursor,match.index);
      depth++;
    }
  }
  if(depth||/<\/?think\b[^>]*$/i.test(value))incompleteOutput();
  return (text+value.slice(cursor)).replace(/^(?:[ \t]*\r?\n)+/,'');
}

const hidden=part=>part?.thought===true||/^(?:thinking(?:_delta)?|redacted_thinking|reasoning(?:_content|_text|_summary_text)?|thought|signature_delta)$/i.test(part?.type??'');
function visible(value){
  if(value==null)return '';
  if(typeof value==='string')return value;
  if(!Array.isArray(value))invalid();
  return value.map(part=>{
    checkOutputEnvelope(part);
    if(typeof part==='string')return part;
    if(!part||hidden(part))return '';
    if(typeof part.text==='string')return part.text;
    if(typeof part.text?.value==='string')return part.text.value;
    if(part.type==='text'||part.type==='output_text')invalid();
    return '';
  }).join('');
}

export function rejectionHints(value){
  const error=value?.error??value;
  const message=[typeof error==='string'?error:error?.message,error?.param,error?.code,value?.message].filter(v=>typeof v==='string').join(' ');
  return {
    ...(/\bmax_tokens\b/i.test(message)?{rejectMaxTokens:true}:{}),
    ...(/\btemperature\b/i.test(message)?{rejectTemperature:true}:{}),
    ...(/\b(?:stream(?:ing)?|non[-_ ]stream(?:ing)?|sse|event[-_ ]stream)\b/i.test(message)?{rejectStream:true}:{})
  };
}

function classifyStreamPermissionError(value, fallbackMessage = ''){
  const rawErr=typeof value?.error==='object'&&value.error?value.error:{};
  const rawStatus=Number(value?.status??rawErr.status??rawErr.code);
  const tokens=[rawErr.type,rawErr.status,rawErr.code,value?.status,typeof value?.error==='string'?value.error:'',rawErr.message,value?.message,fallbackMessage]
    .filter(v=>typeof v==='string'&&v.trim()).join(' ');
  const isPerm=rawStatus===403||/\b(?:permission[_\s-]?denied|permission_error|access[_\s-]?denied|forbidden)\b/i.test(tokens);
  const isAuth=!isPerm&&(rawStatus===401||/\b(?:unauthenticated|authentication_error|invalid_api_key|unauthorized)\b/i.test(tokens));
  const isQuota=/\b(?:insufficient_quota|resource_exhausted|quota_exceeded)\b/i.test(tokens);
  if(isPerm)return {code:'PROVIDER_PERMISSION_DENIED',status:403,upstreamCode:'permission_denied',upstreamHint:'permission_denied',errorCategory:'permission_denied'};
  if(isAuth)return {code:'PROVIDER_STREAM_ERROR',status:401,upstreamCode:'invalid_api_key',upstreamHint:'invalid_api_key',errorCategory:'auth_denied'};
  if(isQuota)return {code:'PROVIDER_STREAM_ERROR',status:Number.isFinite(rawStatus)&&rawStatus>=400?rawStatus:429,upstreamCode:'insufficient_quota',upstreamHint:'insufficient_quota',errorCategory:'quota_denied'};
  return null;
}

function reportedFailure(value){
  const error=providerEnvelopeFailure({...value,...(typeof value.error==='object'?value.error:{message:value.error})});
  const status={authentication_error:401,permission_error:403,invalid_request_error:400,rate_limit_error:429,not_found_error:404,overloaded_error:529};
  const type=value.error?.type;
  if(!error.details?.status&&Object.hasOwn(status,type))error.details={...error.details,status:status[type]};
  const perm=classifyStreamPermissionError(value);
  if(perm){
    error.code=perm.code;
    error.details={...error.details,status:perm.status,upstreamCode:error.details?.upstreamCode??perm.upstreamCode,upstreamHint:error.details?.upstreamHint??perm.upstreamHint,errorCategory:perm.errorCategory};
  }
  return error;
}

function upstream(value){
  const error=reportedFailure(value);
  error.details={...error.details,...rejectionHints(value),stage:'parse_envelope',reason:'upstream_error'};
  if(error.details.upstreamHint==='content_blocked')incompleteOutput(true);
  throw error;
}

function tokenUsage(value){
  const u=value.usage??value.usageMetadata;
  if(!u)return {};
  const input=u.prompt_tokens??u.input_tokens??u.promptTokenCount;
  const output=u.completion_tokens??u.output_tokens??u.candidatesTokenCount;
  const total=u.total_tokens??u.totalTokenCount??(Number.isFinite(input)&&Number.isFinite(output)?input+output:undefined);
  return {usage:{...u,...(input!=null?{prompt_tokens:input}:{}),...(output!=null?{completion_tokens:output}:{}),...(total!=null?{total_tokens:total}:{})}};
}

function asChat(value,text,reason='stop',calls=[]){
  const message={role:'assistant',content:stripThinking(text),...(calls.length?{tool_calls:calls}:{})};
  return {object:'chat.completion',...(value.model?{model:value.model}:{}),choices:[{index:0,message,finish_reason:calls.length?'tool_calls':reason}],...tokenUsage(value)};
}

const isTokenLimit=reason=>/^(?:length|max_tokens|max_output_tokens)$/i.test(String(reason??'').trim());
export function checkSummaryEnvelope(value,summary){
  if(!summary||!value||typeof value!=='object')return checkOutputEnvelope(value);
  const copy={...value};
  for(const k of ['finish_reason','finishReason','stop_reason','stopReason'])if(isTokenLimit(copy[k]))copy[k]=null;
  if(copy.status==='incomplete'&&isTokenLimit(copy.incomplete_details?.reason)){copy.status=null;copy.incomplete_details=null;}
  return checkOutputEnvelope(copy);
}

export function normalizeChatResponse(value,{summary=false}={}){
  if(typeof value==='string')return stripThinking(value);
  if(!value||typeof value!=='object')return value;
  checkSummaryEnvelope(value,summary);
  if(value.error)upstream(value);
  if(Array.isArray(value.choices)&&value.choices.length){
    const choices=value.choices.map(choice=>{
      checkSummaryEnvelope(choice,summary);
      const m=choice?.message??(typeof choice?.text==='string'?{role:'assistant',content:choice.text}:null);
      if(!m||typeof m!=='object')return choice;
      checkOutputEnvelope(m);
      const {reasoning,reasoning_content,reasoning_details,thinking,...message}=m;
      return {...choice,message:{...message,content:stripThinking(visible(m.content))}};
    });
    return {...value,choices};
  }
  if(Array.isArray(value.candidates)){
    if(value.candidates.length!==1)invalid();
    const candidate=value.candidates[0];
    checkSummaryEnvelope(candidate,summary);
    checkOutputEnvelope(candidate?.content);
    const parts=candidate?.content?.parts??[];
    if(!Array.isArray(parts))invalid();
    const reason=candidate?.finishReason??candidate?.finish_reason;
    const truncated=summary&&isTokenLimit(reason);
    if(reason&&!/^stop$/i.test(reason)&&!truncated)incompleteOutput();
    const calls=parts.filter(part=>!hidden(part)&&part?.functionCall).map(({functionCall:f},index)=>{
      if(!f.name||!f.args||typeof f.args!=='object'||Array.isArray(f.args))invalid();
      return {index,id:f.id??'gemini-call-'+index,type:'function',function:{name:f.name,arguments:JSON.stringify(f.args)}};
    });
    return asChat(value,visible(parts),truncated?'length':reason?'stop':null,calls);
  }
  if(value.object==='response'||Array.isArray(value.output)||typeof value.output_text==='string'){
    const truncated=summary&&value.status==='incomplete'&&isTokenLimit(value.incomplete_details?.reason);
    if(value.status&&value.status!=='completed'&&!truncated)incompleteOutput();
    const parts=(value.output??[]).map(item=>{
      checkSummaryEnvelope(item,truncated);
      if(hidden(item))return '';
      if(item?.status&&item.status!=='completed'&&!(truncated&&item.status==='incomplete'))incompleteOutput();
      return visible(item?.content??(item?.type==='output_text'?[item]:[]));
    }).join('');
    const top=typeof value.output_text==='string'?value.output_text:'';
    if(top&&parts&&stripThinking(top).trim()!==stripThinking(parts).trim())incompleteOutput();
    return asChat(value,top||parts,truncated?'length':'stop');
  }
  if(Array.isArray(value.content)||value.type==='message'||value.stop_reason!=null){
    const truncated=summary&&isTokenLimit(value.stop_reason??value.stopReason);
    const calls=Array.isArray(value.content)?value.content.filter(p=>p?.type==='tool_use').map((p,index)=>{
      if(!p.name||!p.input||typeof p.input!=='object'||Array.isArray(p.input))invalid();
      return {index,id:p.id,type:'function',function:{name:p.name,arguments:JSON.stringify(p.input)}};
    }):[];
    return asChat(value,visible(value.content),truncated?'length':'stop',calls);
  }
  if(typeof value.body==='string')return {...value,body:stripThinking(value.body)};
  if(typeof value.content==='string')return {...value,content:stripThinking(value.content)};
  return value;
}

function dropped(){
  try{incompleteOutput();}catch(error){error.details.protocolDrop=true;throw error;}
}

export function createEventStreamFraming(onData){
  let pending='',trailingCR='',first=true;
  function consume(event){
    const data=event.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).replace(/^ /,'')).join('\n');
    if(data.trim())onData(data);
  }
  function push(text){
    text=trailingCR+String(text);trailingCR='';
    if(first&&text.length){text=text.replace(/^\uFEFF/,'');first=false;}
    if(text.endsWith('\r')){trailingCR='\r';text=text.slice(0,-1);}
    pending+=text.replace(/\r\n?/g,'\n');
    let boundary;while((boundary=pending.indexOf('\n\n'))>=0){const event=pending.slice(0,boundary);pending=pending.slice(boundary+2);consume(event);}
  }
  return {push,end(){if(trailingCR){trailingCR='';push('\n');}if(pending.trim())consume(pending);}};
}
// One decoder for byte streams and native buffered SSE. No partial answer is
// exposed to the business layer; errors can terminate an open connection early.
export function createChatEventStreamParser({allowUnmarkedJson=false,summary=false}={}){
  let firstTokenAt;
  let done=false,finish=null,usage,model,chunks=0,refusal='',tool=null;
  const content=[];
  let native='',nativeStop=false,chat=false;
  const blocks=new Map(), responseParts=new Map();
  function nativeFrame(value){
    const type=String(value?.type??'');
    if(type==='ping'||type==='keepalive')return true;
    const protocol=type.startsWith('response.')?'responses':/^(?:message_(?:start|delta|stop)|content_block_(?:start|delta|stop))$/.test(type)?'anthropic':'';
    if(!protocol)return false;
    if(chat||nativeStop||native&&native!==protocol)invalid();
    native=protocol;
    checkSummaryEnvelope(value.delta,summary);
    if(protocol==='responses'){
      const response=value.response;
      checkSummaryEnvelope(response,summary);
      if(Array.isArray(value.item?.content))for(const part of value.item.content)checkOutputEnvelope(part);
      checkOutputEnvelope(value.item);
      checkOutputEnvelope(value.part);
      if(response?.error)upstream(response);
      if(type==='response.incomplete'){
        if(summary&&isTokenLimit(response?.incomplete_details?.reason)){
          const result=response?.output||response?.output_text?normalizeChatResponse({...response,object:'response'},{summary:true}):null;
          const full=result?.choices?.[0]?.message?.content??'';
          const seen=stripThinking([...responseParts.values()].join(''));
          if(full||seen)content.push(full||seen);
          usage=result?.usage??response?.usage??usage;
          model=response?.model??model;
          nativeStop=true;finish='length';
          return true;
        }
        incompleteOutput();
      }
      if(type==='response.failed'||type==='response.cancelled')incompleteOutput();
      if(type.startsWith('response.refusal.'))incompleteOutput(true);
      const key=(value.output_index??0)+':'+(value.content_index??0);
      if(type==='response.output_text.delta'){
        if(typeof value.delta!=='string')invalid();
        responseParts.set(key,(responseParts.get(key)??'')+value.delta);
      }else if(type==='response.output_text.done'){
        if(typeof value.text!=='string'||responseParts.has(key)&&value.text!==responseParts.get(key))invalid();
        responseParts.set(key,value.text);
      }else if(type==='response.completed'){
        const result=normalizeChatResponse({...response,object:'response'});
        const full=result.choices[0].message.content;
        const seen=stripThinking([...responseParts.values()].join(''));
        if(seen&&full&&seen!==full)invalid();
        content.push(full||seen);
        usage=result.usage;
        model=response?.model??model;
        nativeStop=true;finish='stop';
      }
      return true;
    }
    const index=value.index??0;
    if(type==='message_start'){
      checkOutputEnvelope(value.message);
      model=value.message?.model;
      usage=value.message?.usage;
    }else if(type==='content_block_start'){
      if(finish||blocks.has(index))invalid();
      const part=value.content_block;
      checkOutputEnvelope(part);
      if(part?.type==='tool_use')invalid();
      blocks.set(index,hidden(part));
      if(!hidden(part)&&part?.text)content.push(visible(part.text));
    }else if(type==='content_block_delta'){
      if(finish)invalid();
      const delta=value.delta;
      if(!delta||typeof delta!=='object')invalid();
      if(!hidden(delta)&&!blocks.get(index)){
        if(delta.type!=='text_delta'&&delta.text===undefined)invalid();
        content.push(visible(delta.text));
      }
    }else if(type==='content_block_stop'){
      blocks.delete(index);
    }else if(type==='message_delta'){
      const reason=value.delta?.stop_reason;
      if(reason){
        if(summary&&isTokenLimit(reason)){
          finish='length';
        }else{
          if(!['end_turn','stop_sequence','stop'].includes(reason)||blocks.size)invalid();
          finish='stop';
        }
      }
      if(value.usage)usage={...usage,...value.usage};
    }else if(type==='message_stop'){
      if(blocks.size&&finish!=='length')dropped();
      nativeStop=true;
      if(!finish)finish='stop';
    }
    return true;
  }
  function consume(data){
    if(done)invalid('stream_invalid',{streamChunks:chunks});
    if(data.trim()==='[DONE]'){done=true;return;}
    if(/^(?:ping|keep[-_ ]?alive)$/i.test(data.trim()))return;
    let value;try{value=JSON.parse(data);}catch{invalid('stream_invalid',{streamChunks:chunks});}
    chunks++;
    checkOutputEnvelope(value);
    if(/^tauritavern-error-chunk-\d+$/.test(value?.id??'')){
      const error=providerEnvelopeFailure({message:value?.choices?.[0]?.delta?.content});
      const nativeErrorCode=nativeStreamErrorCode(value?.choices?.[0]?.delta?.content);
      throw new ShiyiError('native chat stream returned an error','PROVIDER_STREAM_ERROR',{...error.details,...(nativeErrorCode?{nativeErrorCode}:{}),reason:'stream_error',stage:'read_body',streamChunks:chunks,upstreamDetailsProvided:true});
    }
    if(value?.error){
      const reported=reportedFailure(value);
      const errCode=reported.code==='PROVIDER_PERMISSION_DENIED'?'PROVIDER_PERMISSION_DENIED':'PROVIDER_STREAM_ERROR';
      throw new ShiyiError(errCode==='PROVIDER_PERMISSION_DENIED'?'chat stream returned permission denied':'chat stream returned an error',errCode,{...reported.details,...rejectionHints(value),reason:errCode==='PROVIDER_PERMISSION_DENIED'?'permission_denied':'stream_error',stage:'read_body',streamChunks:chunks,upstreamDetailsProvided:true});
    }
    if(!value||typeof value!=='object'||Array.isArray(value))invalid();
    if(nativeFrame(value))return;
    if(value.usage)usage=value.usage;
    if(typeof value.model==='string')model=value.model;
    if(value.choices==null){
      if(!value.error)return;
      invalid();
    }
    if(!Array.isArray(value.choices)||value.choices.length>1)invalid();
    if(!value.choices.length)return;
    if(native)invalid();
    chat=true;
    const choice=value.choices[0];
    if(!choice||typeof choice!=='object'||choice.index!==undefined&&choice.index!==0)invalid();
    if (summary && /^(?:length|max_tokens|max_output_tokens)$/i.test(choice.finish_reason ?? choice.finishReason)) {
      checkOutputEnvelope({ ...choice, finish_reason: null, finishReason: null });
    } else checkOutputEnvelope(choice);
    const rawReason=choice.finish_reason??choice.finishReason;
    const reason=typeof rawReason==='string'&&(!rawReason.trim()||/^(?:null|none)$/i.test(rawReason.trim()))?null:rawReason;
    const delta=choice.delta??choice.message??(reason!=null||value.usage||Object.keys(choice).every(k=>['index','delta','finish_reason','finishReason','logprobs'].includes(k))?{}:null);
    checkOutputEnvelope(delta);
    if(!delta||typeof delta!=='object'||Array.isArray(delta)||delta.function_call!=null&&!emptyLegacyCall(delta.function_call))invalid();
    const text=visible(delta.content);
    if(finish&&text)invalid();
    if (text) { firstTokenAt ??= Date.now(); content.push(text); }
    if(delta.tool_calls!=null){
      if(!Array.isArray(delta.tool_calls)||delta.tool_calls.length>1)invalid('stream_invalid',{streamChunks:chunks});
      for(const part of delta.tool_calls){
        if(finish||part?.index!==0||part.type!==undefined&&part.type!=='function'||part.function!==undefined&&(!part.function||typeof part.function!=='object'||Array.isArray(part.function)))invalid('stream_invalid',{streamChunks:chunks});
        tool??={id:'',type:'function',function:{name:'',arguments:''}};
        for(const [key,target] of [['id',tool],['name',tool.function],['arguments',tool.function]]){
          const fragment=key==='id'?part.id:part.function?.[key];
          if(fragment!==undefined){if(typeof fragment!=='string')invalid('stream_invalid',{streamChunks:chunks});target[key]+=fragment;}
        }
      }
    }
    // Reasoning stays outside stored memory and diagnostics.
    if(typeof delta.refusal==='string')refusal+=delta.refusal;
    if(reason!=null){
      if(typeof reason!=='string'||!reason.trim()||finish&&finish!==reason||choice.finish_reason&&choice.finishReason&&choice.finish_reason!==choice.finishReason)invalid();
      finish=reason;
    }
  }
  const framing=createEventStreamFraming(consume);
  return {push:framing.push,finish(){
    framing.end();
    if(native&&!nativeStop)dropped();
    const text=stripThinking(content.join(''));
    // Some relays put a standalone prompt-rejection notice in delta.content,
    // then send usage and DONE without finish_reason. Match this observed
    // notice at the start, not policy words quoted inside valid summary JSON.
    if(!tool&&text.length<=4096&&/^The prompt could not be submitted\.\s+The prompt contains sensitive words that violate Google's \[Generative AI Prohibited Use policy\]\(https:\/\/policies\.google\.com\/terms\/generative-ai\/use-policy\)\./.test(text.trim())){
      throw new ShiyiError('provider rejected the prompt','PROVIDER_STREAM_ERROR',{reason:'output_blocked',upstreamHint:'content_blocked',stage:'read_body',streamChunks:chunks,responseChars:text.length,finishReason:finish??'missing',streamDone:done});
    }
    let json;
    if(!tool&&text.trim().startsWith('{'))try{json=JSON.parse(text);}catch{/* normal content validation handles syntax */}
    if(json?.error){
      const error=reportedFailure(json);
      const errCode=error.code==='PROVIDER_PERMISSION_DENIED'?'PROVIDER_PERMISSION_DENIED':'PROVIDER_STREAM_ERROR';
      throw new ShiyiError(errCode==='PROVIDER_PERMISSION_DENIED'?'chat stream contained permission denied':'chat stream contained an error response',errCode,{...error.details,reason:errCode==='PROVIDER_PERMISSION_DENIED'?'permission_denied':'stream_error',stage:'read_body',streamChunks:chunks,responseChars:text.length});
    }
    if(!tool&&text.length<=1024&&!finish){
      const plainPerm=classifyStreamPermissionError({},text.trim());
      if(plainPerm&&plainPerm.errorCategory==='permission_denied'){
        throw new ShiyiError('chat stream returned permission denied','PROVIDER_PERMISSION_DENIED',{...plainPerm,reason:'permission_denied',stage:'read_body',streamChunks:chunks,responseChars:text.length});
      }
    }
    if(refusal.trim())throw new ShiyiError('chat stream refused the request','PROVIDER_STREAM_ERROR',{reason:'output_blocked',upstreamHint:'content_blocked',stage:'read_body',streamChunks:chunks,responseChars:text.length});
    // EOF plus the provider's finish frame is sufficient. Some relays omit
    // DONE, including after length/content_filter; preserve that actual reason.
    // Summary callers may pass a complete JSON object onward without inventing
    // a finish reason. Their normal source, floor and schema validators decide
    // whether it can be saved. Never close brackets or recover a partial object.
    const jsonComplete=done&&allowUnmarkedJson&&!tool&&json&&typeof json==='object'&&!Array.isArray(json)&&Object.keys(json).length>0;
    const yamlFenceComplete=done&&allowUnmarkedJson&&!tool&&/(?:^|\n)([~\x60]{3,})(?:ya?ml)?[ \t]*\n[\s\S]+?\n\1[ \t]*(?:\n|$)/i.test(text);
    if((typeof finish!=='string'||!finish.trim())&&!jsonComplete&&!yamlFenceComplete)dropped();
    if(!text.trim()&&!tool)dropped();
    if(tool&&finish!=='tool_calls'&&finish!=='function_call'&&finish!=='stop'&&finish!=='length'&&finish!=='content_filter')invalid('stream_invalid',{streamChunks:chunks});
    return {object:'chat.completion',...(model?{model}:{}),choices:[{index:0,message:{role:'assistant',content:text,...(tool?{tool_calls:[tool]}:{}),...(refusal?{refusal}:{})},finish_reason:finish}],...tokenUsage({usage}),_shiyiStream:{streaming:true,streamChunks:chunks,firstTokenAt}};
  }};
}
export function parseChatEventStream(text){const parser=createChatEventStreamParser();parser.push(text);return parser.finish();}
