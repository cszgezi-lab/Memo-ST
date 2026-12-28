export function summaryTransportOptions(profile = {}) {
  return { stream: profile.summaryRequestMode !== 'chat-buffered' && profile.summaryStreaming !== false };
}
