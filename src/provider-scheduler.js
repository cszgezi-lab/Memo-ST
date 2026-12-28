import {ShiyiError} from './errors.js';
import {sha256,stableStringify} from './utils.js';
import {scheduleDeadline} from './request-deadline.js';

// Plugin-local, not a hook on the host's chat or global fetch. Never persist
// the scope (which is a digest of the origin and credential headers).
export function providerQueueScope(url,headers){
  const auth=Object.entries(headers).map(([k,v])=>[k.toLowerCase(),v])
    .filter(([k])=>!['content-type','accept'].includes(k)).sort(([a],[b])=>a.localeCompare(b));
  return sha256(stableStringify([new URL(url).origin,auth]));
}

const canceled=()=>new ShiyiError('request canceled','CANCELED',{stage:'queue',reason:'canceled'});
const nativeNetworkCodes=new Set(['network.timeout','network.connect_failed','network.proxy_failed','network.dns_failed','network.tls_failed','network.body_interrupted','network.request_failed']);
const terminalProviderError=error=>{
  const d=error?.details??{},status=Number(d.status);
  return ['CANCELED','MODEL_OUTPUT_BLOCKED','PROVIDER_PERMISSION_DENIED'].includes(error?.code)||error?.name==='AbortError'||
    ['output_blocked','permission_denied'].includes(d.reason)||['permission_denied','auth_denied','quota_denied','content_blocked'].includes(d.errorCategory)||
    ['context_limit','content_blocked','permission_denied','invalid_api_key','insufficient_quota'].includes(d.upstreamHint)||
    ['insufficient_quota','invalid_api_key','api_key_missing','context_length_exceeded','model_not_found','invalid_request_error','outbound_host_denied','permission_denied','forbidden','access_denied','unauthorized'].includes(d.upstreamCode)||
    [400,401,403,404,413,422].includes(status);
};
const nativeNetworkFailure=error=>nativeNetworkCodes.has(error?.details?.nativeErrorCode);
const rateLimited=error=>Number(error?.details?.status)===429||error?.details?.upstreamCode==='rate_limit_exceeded';
const positive=value=>Number.isFinite(Number(value))&&Number(value)>0?Number(value):0;
// A logical task gets three retries, not three attempts. Safety/configuration
// failures require intervention; another model response may repair output shape.
export function backgroundRetryDelay(error, failures){
  if(!Number.isInteger(failures)||failures<1||failures>3||error?.details?.recoveryExhausted||terminalProviderError(error))return 0;
  const code=String(error?.code??'');
  if(!transientFault(error)&&!['PERSONA_RESPONSE_INVALID','PERSONA_STAGE_CHANGED','SUMMARY_RESPONSE_ERROR','VALIDATION_ERROR','MODEL_OUTPUT_TRUNCATED'].includes(code))return 0;
  return retryWait(error,failures);
}
function retryWait(error,failures){
  const base=[2000,6000,15000][Math.min(3,failures)-1];
  const wait=Math.round(base*(0.9+Math.random()*0.2));
  return Math.max(wait,positive(error?.details?.retryAfterMs),positive(error?.details?.retryDelayMs));
}
function transientFault(error){
  const status=Number(error?.details?.status),code=String(error?.code??'');
  if(!error||terminalProviderError(error))return false;
  return rateLimited(error)||status===408||status>=500&&status<600||nativeNetworkFailure(error)||
    code.startsWith('network.')||['TIMEOUT','PROVIDER_REQUEST_FAILED','PROVIDER_STREAM_ERROR','ETIMEDOUT','ECONNRESET','EPIPE'].includes(code)||
    error?.details?.protocolDrop===true||error?.details?.reason==='stream_invalid';
}
// A service outage is not a bad record. Optional batch consumers persist the
// failed item, then leave unattempted items pending instead of probing each one.
export function shouldPauseProviderBatch(error){
  const status=Number(error?.details?.status),code=error?.code??'';
  return [401,403,408,429].includes(status)||status>=500&&status<=599||rateLimited(error)||nativeNetworkFailure(error)||
    ['TIMEOUT','PROVIDER_REQUEST_FAILED','PROVIDER_FETCH_UNAVAILABLE','PROVIDER_PROFILE_INVALID','MODEL_UNAVAILABLE'].includes(code)||code.startsWith('network.');
}
export function createProviderScheduler({requestsPerMinute=()=>0,now=()=>Date.now(),schedule=scheduleDeadline}={}){
  const lanes=new Map();let disposed=false,foreground=false;
  function sweep(){for(const [key,lane] of lanes)if(!lane.active.size&&!lane.pending.length&&lane.cooldownUntil<=now()&&lane.starts.every(t=>t<=now()-60000)){lane.stop?.();lanes.delete(key);}}
  function pump(lane){
    lane.stop?.();lane.stop=null;
    lane.starts=lane.starts.filter(t=>t>now()-60000);
    if(disposed||!lane.pending.length)return;
    // Foreground host work is outside this plugin lane. Only explicitly
    // admitted work may pass that pause; it still shares active/RPM/cooldown.
    const selectedIndex=foreground?lane.pending.findIndex(item=>item.bypassForeground):0;
    const selected=lane.pending[Math.max(0,selectedIndex)];
    const limits=[Number(requestsPerMinute()),Number(selected?.rpmLimit)].filter(n=>Number.isFinite(n)&&n>0);
    const rpm=limits.length?Math.max(1,Math.floor(Math.min(...limits))):0;
    const rpmUntil=rpm&&lane.starts.length>=rpm?lane.starts[lane.starts.length-rpm]+60000:0;
    const minimumInterval=positive(selected?.minIntervalMs);
    const spacingUntil=lane.lastStart===null?0:lane.lastStart+minimumInterval;
    const rateUntil=Math.max(rpmUntil,spacingUntil);
    const until=Math.max(rateUntil,lane.cooldownUntil);
    const parallel=selected?.windowGroup&&[...lane.active].every(x=>x.windowGroup===selected.windowGroup);
    const busy=lane.active.size>=(parallel?3:1);
    const reason=selectedIndex<0?'queue_foreground':busy?'queue_busy':until>now()?(lane.cooldownUntil>=rateUntil?'queue_cooldown':'queue_rpm'):null;
    if(reason){
      lane.pending.forEach((item,i)=>{
        const itemReason=foreground&&!item.bypassForeground?'queue_foreground':reason;
        const details={stage:'queue',reason:itemReason,queuePosition:i+1,queueWaitMs:Math.max(0,now()-item.queuedAt),retryDelayMs:Math.max(0,until-now())};
        const signature=`${itemReason}:${i}:${until}`;
        if(item.notified!==signature){item.notified=signature;try{item.onWait?.(details);}catch{/* diagnostics cannot prevent dispatch */}}
      });
      if(selectedIndex>=0&&!busy)lane.stop=schedule(Math.max(1,until-now()),()=>pump(lane));
      return;
    }
    const [item]=lane.pending.splice(selectedIndex,1);item.signal?.removeEventListener('abort',item.abort);
    if(item.signal?.aborted){item.reject(canceled());pump(lane);return;}
    lane.active.add(item);lane.lastStart=now();lane.starts.push(lane.lastStart);let released=false;
    const finish=error=>{
      if(released)return {};
      released=true;
      item.signal?.removeEventListener('abort',item.abort);
      lane.active.delete(item);
      let retryDelayMs=0;
      if(transientFault(error)){
        lane.failures=Math.min(lane.failures+1,3);
        retryDelayMs=retryWait(error,lane.failures);
        lane.cooldownUntil=Math.max(lane.cooldownUntil,now()+retryDelayMs);
      }else if(!error)lane.failures=0;
      pump(lane);
      return retryDelayMs?{retryDelayMs}:{};
    };
    item.abort=()=>finish(canceled());
    item.signal?.addEventListener('abort',item.abort,{once:true});
    item.resolve({queueWaitMs:Math.max(0,now()-item.queuedAt),finish});
    pump(lane);
  }
  function cancelAll(){
    for(const lane of lanes.values()){
      lane.stop?.();
      lane.stop=null;
      for(const item of lane.pending.splice(0)){
        item.signal?.removeEventListener('abort',item.abort);
        item.reject(canceled());
      }
      for(const item of [...lane.active])item.abort();
    }
    sweep();
  }
  return {
    cancelAll,
    setForeground(value){foreground=Boolean(value);for(const lane of lanes.values())pump(lane);},
    acquire(key,{signal,onWait,rpmLimit=0,minIntervalMs=0,priority=0,bypassForeground=false,windowGroup}={}){
      if(disposed||signal?.aborted)return Promise.reject(canceled());
      sweep();
      let lane=lanes.get(key);
      if(!lane){lane={active:new Set(),pending:[],starts:[],lastStart:null,cooldownUntil:0,failures:0,stop:null};lanes.set(key,lane);}
      return new Promise((resolve,reject)=>{
        const item={signal,onWait,rpmLimit,minIntervalMs,priority,windowGroup,bypassForeground:bypassForeground===true,
          resolve,reject,queuedAt:now()};
        item.abort=()=>{const i=lane.pending.indexOf(item);if(i<0)return;lane.pending.splice(i,1);signal?.removeEventListener('abort',item.abort);reject(canceled());pump(lane);};
        signal?.addEventListener('abort',item.abort,{once:true});lane.pending.push(item);lane.pending.sort((a,b)=>b.priority-a.priority);pump(lane);
      });
    },
    dispose(){disposed=true;cancelAll();lanes.clear();},
  };
}
