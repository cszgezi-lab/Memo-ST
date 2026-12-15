export function cleanMemo2Prose(text, {enabled=true, preserveQuotes=true}={}) {
  if (!enabled || typeof text !== 'string' || preserveQuotes) return text;
  return text.replace(/[ \t]+(?=\r?$)/gm,'');
}

export function cleanMemo2RenderedBlock(yamlText, {enabled=true}={}) {
  if (!enabled || typeof yamlText !== 'string') return yamlText;
  return yamlText.replace(/^[ \t]+(?=\r?$)/gm,'');
}
