import { normalizeText } from './utils.js';

export const CJK_RE = /[\u3400-鿿\u3040-\u30ff\uac00-\ud7af]/u;
const WORD_RE = /[\p{L}\p{N}_-]+/gu;

export function tokenizeChinese(value) {
  return [...chineseTokens(value)];
}

export function* iterateChineseTokens(value) { yield* chineseTokens(value); }

function* chineseTokens(value) {
  const text = normalizeText(value).toLocaleLowerCase();
  const words = text.match(WORD_RE) ?? [];
  for (const word of words) {
    if ([...word].some((ch) => CJK_RE.test(ch))) {
      for(const part of word.match(/[\u3400-鿿\u3040-\u30ff\uac00-\ud7af]+|[^\u3400-鿿\u3040-\u30ff\uac00-\ud7af]+/gu)??[]){
        if(!CJK_RE.test(part)){yield part;continue;}
        const chars = [...part];
        yield* chars;
        for(let i=0;i<chars.length-1;i++)yield chars[i]+chars[i+1];
        for(let i=0;i<chars.length-2;i++)yield chars[i]+chars[i+1]+chars[i+2];
      }
    } else {
      yield word;
    }
  }
}
