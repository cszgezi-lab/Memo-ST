function contains(messages, role, value) {
  const expected = typeof value === 'string' ? value.trim() : '';
  return expected !== '' && messages.some(message => {
    if (message?.role !== role) return false;
    const content = message.content;
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '';
    return text.includes(expected);
  });
}

// Auto Rewrite 3.5.1 identifies the staged reply in live chat metadata. Also
// require the staged feedback in this payload: the marker alone can outlive a
// failed generation or be visible during an unrelated request.
export function rewriteContext(context, payload) {
  const chat = context?.chat;
  const messages = payload?.messages;
  if (!Array.isArray(chat) || !Array.isArray(messages)) return null;
  if (payload.dryRun || payload.dry_run || payload.previewOnly) return null;
  const type = payload.type ?? payload.generationType;
  const tail = chat.at(-1);
  const temporary = tail?.extra?.auto_rewrite_temporary;
  const feedbackAt = messages.findLastIndex(message => message?.role === 'user');
  if (feedbackAt < 0) return null;
  const feedback = messages.slice(feedbackAt, feedbackAt + 1);
  const preceding = messages.slice(0, feedbackAt);
  if ((!type || type === 'normal') && tail?.is_user === true && temporary?.id &&
      temporary.sourceIndex === chat.length - 2 && chat[temporary.sourceIndex]?.is_user === false &&
      contains(feedback, 'user', tail.mes) && contains(preceding, 'assistant', chat[temporary.sourceIndex].mes)) {
    return { chat, endExclusive: temporary.sourceIndex };
  }
  if ((type && type !== 'swipe') || tail?.is_user !== false) return null;
  const transaction = tail.extra?.auto_rewrite_inplace;
  if (!transaction?.id || transaction.index !== chat.length - 1) return null;
  const prompts = context.extensionPrompts;
  const key = `auto_rewrite_${transaction.id}`;
  if (!contains(preceding, 'assistant', prompts?.[key + '_draft']?.value) ||
      !contains(feedback, 'user', prompts?.[key + '_feedback']?.value)) return null;
  return { chat, endExclusive: transaction.index };
}
