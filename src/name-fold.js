import {nameFoldData} from './name-fold-data.js';
// Search keys only; source spelling, MVU paths and EJS are never rewritten.
const cache = new Map();
const bmp = new Array(65536);
for (const [key,value] of Object.entries(nameFoldData)) if (key.length===1) bmp[key.charCodeAt(0)] = value;
export function foldName(value) {
  const raw = String(value ?? '');
  const hit = cache.get(raw);
  if (hit !== undefined) return hit;
  const normalized = raw.normalize('NFKC').toLowerCase();
  let result = '';
  let start = 0;
  for (let i=0; i<normalized.length; i++) {
    const n = normalized.codePointAt(i);
    const mapped = n < bmp.length ? bmp[n] : nameFoldData[String.fromCodePoint(n)];
    if (mapped !== undefined) {
      result += normalized.slice(start,i) + mapped;
      start = i + (n < bmp.length ? 1 : 2);
    }
    if (n >= bmp.length) i++;
  }
  result += normalized.slice(start);
  if (raw.length <= 2048) {
    if (cache.size >= 8192) cache.clear();
    cache.set(raw,result);
  }
  return result;
}

// Explicit one-character names need word/context boundaries; “源” in “来源”
// must not turn a technical sentence into a character appearance.
export function nameMentionAt(text,word,at){
  const before=text.slice(0,at),after=text.slice(at+word.length);
  if(/^[a-z\d_ -]+$/i.test(word))return !/[a-z\d_]/i.test(before.at(-1)??'')&&!/[a-z\d_]/i.test(after[0]??'');
  if([...word].length!==1)return true;
  return (!before||/[\s，。！？、：；“”‘’「」『』（）()《》【】,.:;!?"']$/u.test(before)||/(?:看向|望着|看着|望向|递给|交给|送给|留给|的|把|将|被|对|向|和|与|跟|给|让|替|陪|叫|唤|喊|问|牵|吻|见|找|告诉|邀请|帮助|拜访|抱住)$/.test(before))&&(!after||/^[\s，。！？、：；“”‘’「」『』（）()《》【】,.:;!?"']/u.test(after)||/^(?:说|问|回答|笑|看|走|来|去|点头|摇头|想|将|接|拿|捧|收|写|画|是|在|有|没有|没|不|也|又|正|仍|便|就|却|还|都|已|一|很|的|和|与|对|把|被|让|给|会|能|今天|现在|这时|刚|已经|以前|喜欢|讨厌|吃|喝|听|穿|坐|站|躺|回|抬|低|伸|拉|抱|哭|睡|醒|红|羞|愣|歪|轻|微|悄|默)/.test(after));
}
