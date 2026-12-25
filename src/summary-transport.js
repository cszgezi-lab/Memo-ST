// Transport preferences do not alter prompts, source coverage or reply limits.
// Direct SDK adapters without a product setting keep their historical mode.
export function summaryTransportOptions(profile={}){
  switch(profile.summaryRequestMode){
    case 'chat-stream': return {stream:true};
    case 'chat-buffered': return {stream:false};
    default: return {
      ...(profile.summaryStreaming?{stream:true,stream_options:{include_usage:true}}:{}),
      response_format:{type:'json_object'},
    };
  }
}

export function summaryReasoningOptions(profile = {}) {
  let url;
  try { url = new URL(profile.url ?? profile.endpoint); } catch { return {}; }
  // Custom relays can reject otherwise standard fields. Never probe or retry
  // just to detect capabilities, and never infer them from a model alias.
  return url.protocol === 'https:' && url.hostname === 'generativelanguage.googleapis.com'
    && /^\/v1(?:beta)?\/openai\//.test(url.pathname)
    && /^gemini-(?:2\.5|3(?:\.\d+)?)[-]/.test(profile.model ?? '')
    ? { reasoning_effort: 'low' } : {};
}
