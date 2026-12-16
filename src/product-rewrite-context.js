function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
  }
  return '';
}

function matchesValue(body, value) {
  const expected = typeof value === 'string' ? value.trim() : '';
  if (!expected) return false;
  if (body.includes(expected)) return true;
  if (expected.length < 120) return false;
  const compactBody = body.replace(/\s+/gu, ' ').trim();
  const compactExpected = expected.replace(/\s+/gu, ' ').trim();
  if (compactExpected.length < 80) return false;
  if (compactBody.includes(compactExpected)) return true;
  const head = compactExpected.slice(0, 72);
  const tail = compactExpected.slice(-72);
  const headAt = compactBody.indexOf(head);
  return headAt >= 0 && compactBody.indexOf(tail, headAt) >= headAt;
}

function findLastMatch(messages, role, value, endExclusive = messages.length) {
  const limit = Math.min(messages.length, endExclusive);
  for (let i = limit - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== role) continue;
    if (matchesValue(messageText(message), value)) return i;
  }
  return -1;
}

function inplaceTransaction(message) {
  const direct = message?.extra?.auto_rewrite_inplace;
  if (direct?.id) return direct;
  if (Array.isArray(message?.swipe_info)) {
    for (let i = message.swipe_info.length - 1; i >= 0; i--) {
      const record = message.swipe_info[i]?.extra?.auto_rewrite_inplace;
      if (record?.id) return record;
    }
  }
  return null;
}

// Auto Rewrite 3.5.1 identifies the staged reply in live chat metadata (either
// directly on tail.extra or preserved on tail.swipe_info after native swipe
// switching). Also require both staged draft and feedback in this payload so
// stale markers never hijack an unrelated request, while tolerating trailing
// preset user/assistant prompts appended after depth-0 history.
export function rewriteContext(context, payload) {
  const chat = context?.chat;
  const messages = payload?.messages;
  if (!Array.isArray(chat) || !Array.isArray(messages)) return null;
  if (payload.dryRun || payload.dry_run || payload.previewOnly) return null;
  const type = payload.type ?? payload.generationType;
  const tail = chat.at(-1);
  const temporary = tail?.extra?.auto_rewrite_temporary;
  if ((!type || type === 'normal') && tail?.is_user === true && temporary?.id &&
      temporary.sourceIndex === chat.length - 2 && chat[temporary.sourceIndex]?.is_user === false) {
    const feedbackAt = findLastMatch(messages, 'user', tail.mes);
    if (feedbackAt >= 0) {
      const draftAt = findLastMatch(messages, 'assistant', chat[temporary.sourceIndex].mes, feedbackAt);
      if (draftAt >= 0) return { chat, endExclusive: temporary.sourceIndex, draftAt, feedbackAt };
    }
    return null;
  }
  if ((type && type !== 'swipe') || tail?.is_user !== false) return null;
  const transaction = inplaceTransaction(tail);
  if (!transaction?.id || transaction.index !== chat.length - 1) return null;
  const prompts = context.extensionPrompts;
  const key = `auto_rewrite_${transaction.id}`;
  const feedbackValue = prompts?.[key + '_feedback']?.value;
  const draftValue = prompts?.[key + '_draft']?.value || transaction.draft?.mes;
  const feedbackAt = findLastMatch(messages, 'user', feedbackValue);
  if (feedbackAt < 0) return null;
  const draftAt = findLastMatch(messages, 'assistant', draftValue, feedbackAt);
  if (draftAt < 0) return null;
  return { chat, endExclusive: transaction.index, draftAt, feedbackAt };
}
