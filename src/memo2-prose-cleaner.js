/**
 * Memo 2.0 Lightweight Physical Prose Cleaner (Zero-Backtrack Linear Pass).
 *
 * Removes recurring AI clichés, Beijing-dialect erhua suffixes, archaic/folk
 * filler words, and engineering jargon from summary/persona narrative fields
 * while preserving all quoted dialogue (`「…」`, `『…』`, `“…”`) and raw story
 * excerpts verbatim.
 *
 * Performance: all regexes are statically precompiled with zero nested
 * lookaheads/backtracking (~0.2-0.5 ms per 10,000 chars).
 */

const QUOTE_SEGMENT_RE = /(「[^」\r\n]{1,500}」|『[^』\r\n]{1,500}』|“[^”\r\n]{1,500}”)/gu;
const HAS_QUOTE_RE = /[「『“]/u;

// 1. Northern/Beijing dialect erhua suffixes (preserves genuine nouns like 儿子/女儿/儿童/儿科/儿戏/儿歌/儿化)
const ERHUA_RE = /(玩意|眼神|心坎|门槛|命门|名堂|门道|把戏|花样|动静|声息|滋味|气味|香味|腥味|血味|药味|烟味|酒味|汗味|臭味|甜味|苦味|酸味|辣味|咸味|怪味|异味|人味|年味|一会|这会|那会|多会|待会|半会|没会|坐会|歇会|等会|一点|半点|一星|一丝|一缕|一块|一边|旁边|里边|外边|上边|下边|前边|后边|左边|右边|那边|这边|哪边|味|劲|事|声|影|缝|坎|槛|弯|圈|沫|渣|瓣|粒|滴|串|截)儿(?![子童女媳妇科戏歌时孙话茶化])/gu;

// 2. Linear replacement table (ordered from specific patterns to general patterns, with strict word boundaries)
const LINEAR_RULES = Object.freeze([
  // Four-char reduplicated emotion/state clichés (never swallow `地` before verbs)
  [/(散|褪|消|退)(?:得|了个)干干净净/gu, '$1尽'],
  [/(收|敛|藏)(?:得|了个)干干净净/gu, '$1起'],
  [/(隐|抽|卸|抹)(?:得|了个)干干净净/gu, '$1去'],
  [/(洗|擦|扫|刷|收拾|整理|打扫|清理|擦拭|弄|清|刮)(?:得|了个)干干净净/gu, '$1干净'],
  [/(?:得|了个)干干净净/gu, '得彻底'],
  [/干干净净(?=地|的|[，。！？；、\r\n]|$)/gu, '干净'],
  [/干干净净(?=[\u4e00-\u9fff])/gu, '干净地'],
  [/得严严实实/gu, '得严实'],
  [/严严实实(?=(?:地|的|[，。！？；、\r\n]|$))/gu, '严实'],
  [/得清清楚楚/gu, '得清楚'],
  [/清清楚楚(?=地|的|[，。！？；、\r\n]|$)/gu, '清楚'],
  [/清清楚楚(?=[\u4e00-\u9fff])/gu, '清楚地'],
  [/整整齐齐/gu, '整齐'],
  [/顺顺当当/gu, '顺当'],
  [/顺顺利利/gu, '顺利'],
  [/得明明白白/gu, '得明白'],
  [/明明白白(?=地|的|[，。！？；、\r\n]|$)/gu, '明白'],
  [/明明白白(?=[\u4e00-\u9fff])/gu, '明白地'],

  // Redundant 半点 / 半分 idioms (keeps 半点钟 / 半分钱 / 半分利, requires following Chinese noun/verb)
  [/((?:没有|没[\u4e00-\u9fff]?|不[\u4e00-\u9fff]?|毫无|并无|全无|未[\u4e00-\u9fff]?))(?:半点(?!钟)|半分(?!钟|钱|利))(?=[\u4e00-\u9fff])/gu, '$1'],
  [/(?:半点(?!钟)|半分(?!钟|钱|利))(?=[不没也都未])/gu, '一点'],
  [/毫无(?=波澜|动摇|反应|表情|变化|惧色|畏惧|迟疑|犹豫|情绪|涟漪|温度|感情|破绽|退意|惧意|防备|顾忌|诚意|保留|松动|波折)/gu, '没有'],

  // Engineering / bureaucratic hard words (with left boundary guards)
  [/信息差红线/gu, '未知事项'],
  [/演进脉络/gu, '前后经过'],
  [/严厉禁止|严禁/gu, '不许'],
  [/(?<![戒森])严守/gu, '守住'],
  [/(?<![一痛深])切忌/gu, '避免'],
  [/(?<![拒灭决断隔横])绝不(?=[\u4e00-\u9fff])/gu, '不'],
  [/兜底/gu, '善后'],

  // Archaic / melodramatic AI cliché wording (with strict cross-word boundary guards)
  [/(?<![对双各我彼官警校院军地南北东西前后己这那某多三四两单外内敌友贵本买卖甲乙丙资劳控辩原远八上下左右药秘配偏复土良妙处塌平立大一正守攻民中])方才/gu, '刚才'],
  [/(?<![之])诸人/gu, '众人'],
  [/诸事/gu, '杂事'],
  [/(?<![白面洁净光长短蓄美清下巴颌腮唇嘴眉])无须(?![发毛髯眉，。！？；、）\)」』”\r\n]|$|等)/gu, '不用'],
  [/攥紧/gu, '握紧'],
  [/慢半拍/gu, '略顿一下'],
  [/不动声色(?=地|的)/gu, '平静'],
  [/不动声色(?=[，。！？；、\r\n]|$)/gu, '神色平静'],
  [/滴水不漏/gu, '周密'],
  [/波澜不惊/gu, '平静'],
  [/深不可测/gu, '难以摸清'],
  [/骤然/gu, '突然'],
  [/陡然/gu, '突然'],
  [/眼底(?=闪|浮|掠|划|泛|沉|暗|冷|寒|微|一|藏|满|带|透|露|映)/gu, '眼里'],
  [/唇角/gu, '嘴角'],
  [/双眸/gu, '双眼'],
  [/眼眸/gu, '眼睛'],
  [/垂眸/gu, '低眼'],
  [/抬眸/gu, '抬眼'],
  [/敛眸/gu, '收起目光'],
  [/凝眸/gu, '注视'],
  [/([。！？：:；;，,])\s*——+/gu, '$1'],
  [/——+(?=[。！？：:；;，,\r\n]|$)/gu, ''],
  [/——+/gu, '，'],
]);

// Collapse duplicate punctuation introduced by cleanup (e.g. "没有，，" -> "没有，")
const DOUBLE_PUNCT_RE = /([，,；;])\1+/gu;

function cleanPlainSegment(segment) {
  if (!segment) return segment;
  let out = segment.replace(ERHUA_RE, '$1');
  for (let i = 0; i < LINEAR_RULES.length; i++) {
    const [re, repl] = LINEAR_RULES[i];
    out = out.replace(re, repl);
  }
  return out.replace(DOUBLE_PUNCT_RE, '$1');
}

/**
 * Clean a single narrative string while leaving quoted dialogue untouched.
 */
export function cleanMemo2Prose(text, { enabled = true, preserveQuotes = true } = {}) {
  if (!enabled || typeof text !== 'string' || text.length < 2) return text;
  if (!preserveQuotes || !HAS_QUOTE_RE.test(text)) {
    return cleanPlainSegment(text);
  }
  const parts = text.split(QUOTE_SEGMENT_RE);
  if (parts.length === 1) return cleanPlainSegment(text);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const next = cleanPlainSegment(parts[i]);
    if (next !== parts[i]) {
      parts[i] = next;
      changed = true;
    }
  }
  return changed ? parts.join('') : text;
}

// YAML block headings whose nested list/lines carry verbatim original quotes or raw story text
const VERBATIM_SECTION_RE = /^\s*(?:-\s*)?(?:关键原话|关键台词|原话|往期原文片段|positive_examples|voice_examples)\b/u;
const TOP_OR_SUB_KEY_RE = /^([ \t]*(?:-\s*)?[^:\n]{1,36}?[:：])(.*)$/u;

const renderCache = new Map();
const MAX_CACHE = 16;

function cacheKeyOf(text) {
  const len = text.length;
  if (len <= 160) return text;
  const mid = len >> 1;
  return `${len}|${text.slice(0, 64)}|${text.slice(mid - 32, mid + 32)}|${text.slice(-64)}`;
}

/**
 * Clean a rendered multi-line YAML recall or persona block before injecting it
 * into the main chat prompt. Automatically skips verbatim quote/raw-excerpt
 * sections and YAML keys so structure and original dialogue remain intact.
 */
export function cleanMemo2RenderedBlock(yamlText, { enabled = true } = {}) {
  if (!enabled || typeof yamlText !== 'string' || yamlText.length < 2) return yamlText;
  const key = cacheKeyOf(yamlText);
  if (renderCache.has(key)) return renderCache.get(key);

  const lines = yamlText.split('\n');
  let verbatimIndent = -1;
  const out = new Array(lines.length);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      out[i] = line;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (verbatimIndent >= 0) {
      if (indent > verbatimIndent) {
        out[i] = line;
        continue;
      }
      verbatimIndent = -1;
    }
    if (VERBATIM_SECTION_RE.test(line)) {
      verbatimIndent = indent;
      out[i] = line;
      continue;
    }
    const kv = TOP_OR_SUB_KEY_RE.exec(line);
    if (kv && kv[2]) {
      out[i] = kv[1] + cleanMemo2Prose(kv[2], { enabled: true, preserveQuotes: true });
    } else if (kv && !kv[2]) {
      out[i] = line;
    } else {
      out[i] = cleanMemo2Prose(line, { enabled: true, preserveQuotes: true });
    }
  }

  const result = out.join('\n');
  renderCache.set(key, result);
  if (renderCache.size > MAX_CACHE) renderCache.delete(renderCache.keys().next().value);
  return result;
}
