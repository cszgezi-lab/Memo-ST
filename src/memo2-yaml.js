/**
 * Memo 3.0 tolerant Chinese YAML codec, recall YAML serializer,
 * and provenance floor-number sanitizer.
 * Zero external dependencies; designed for LLM output resilience.
 */

import { SummaryResponseError } from './errors.js';
import { cleanMemo2RenderedBlock } from './memo2-prose-cleaner.js';

const TOP_SECTION_ALIASES = new Map([
  ['事件更新', 'eventUpdates'],
  ['更新事件', 'eventUpdates'],
  ['已有事件更新', 'eventUpdates'],
  ['eventUpdates', 'eventUpdates'],
  ['新增事件', 'microSummaries'],
  ['事件', 'microSummaries'],
  ['事件记录', 'microSummaries'],
  ['events', 'microSummaries'],
  ['大总结', 'macroSummary'],
  ['批次大总结', 'macroSummary'],
  ['阶段大总结', 'macroSummary'],
  ['macroSummary', 'macroSummary'],
  ['batchSummary', 'macroSummary'],
  ['小总结', 'microSummaries'],
  ['场景小总结', 'microSummaries'],
  ['分段小总结', 'microSummaries'],
  ['microSummaries', 'microSummaries'],
  ['sceneSummaries', 'microSummaries'],
  ['人物更新', 'characterUpdates'],
  ['人物变化', 'characterUpdates'],
  ['角色更新', 'characterUpdates'],
  ['人物档案更新', 'characterUpdates'],
  ['characterUpdates', 'characterUpdates'],
  ['关系演变', 'relationshipShifts'],
  ['人物关系演变', 'relationshipShifts'],
  ['relationshipShifts', 'relationshipShifts'],
  ['长期伏笔', 'longThreads'],
  ['未了事项', 'longThreads'],
  ['伏笔与约定', 'longThreads'],
  ['长期线索', 'longThreads'],
  ['longThreads', 'longThreads'],
  ['新别称', 'newAliases'],
  ['别称', 'newAliases'],
  ['称呼映射', 'newAliases'],
  ['newAliases', 'newAliases'],
  ['DIY', 'diyUpdates'],
  ['diy', 'diyUpdates'],
  ['自定义字段', 'diyUpdates'],
  ['diyUpdates', 'diyUpdates'],
]);

const EVENT_FIELD_ALIASES = new Map([
  ['thread_ids', 'thread_ids'], ['threadIds', 'thread_ids'], ['importance', 'importance'], ['importanceLevel', 'importanceLevel'],
  ['proof_refs', 'proof_refs'], ['source_spans', 'source_spans'], ['source_refs', 'source_refs'], ['quote_refs', 'quote_refs'],
  ['salience', 'salience'], ['QUOTES', 'keyDialogues'], ['quotes', 'keyDialogues'],
  ['目标', 'targetEvent'], ['目标事件', 'targetEvent'], ['对应事件', 'targetEvent'], ['事件编号', 'targetEvent'], ['targetEvent', 'targetEvent'],
  ['标题', 'title'], ['事件', 'title'], ['事件名', 'title'], ['title', 'title'],
  ['状态', 'status'], ['事件状态', 'status'], ['进度', 'status'], ['status', 'status'],
  ['楼层', 'floors'], ['依据', 'floors'], ['依据楼层', 'floors'], ['来源楼层', 'floors'], ['floors', 'floors'],
  ['时间', 'time'], ['故事时间', 'time'], ['time', 'time'],
  ['地点', 'location'], ['location', 'location'],
  ['参与人', 'participants'], ['参与人物', 'participants'], ['人物', 'participants'], ['participants', 'participants'],
  ['涉及人物', 'subjects'], ['关联人物', 'subjects'], ['提及人物', 'subjects'], ['subjects', 'subjects'],
  ['检索线索', 'searchCues'], ['线索', 'searchCues'], ['标签', 'searchCues'], ['关键词', 'searchCues'], ['searchCues', 'searchCues'],
  ['演变', 'evolution'], ['演变过程', 'evolution'], ['经过要点', 'evolution'], ['前后经过', 'evolution'], ['脉络', 'evolution'], ['时间轴', 'evolution'], ['evolution', 'evolution'],
  ['经过', 'body'], ['完整经过', 'body'], ['详情', 'body'], ['内容', 'body'], ['概述', 'body'], ['现状', 'body'], ['body', 'body'],
  ['关键原话', 'keyDialogues'], ['原话', 'keyDialogues'], ['关键台词', 'keyDialogues'], ['关键对话', 'keyDialogues'], ['keyDialogues', 'keyDialogues'],
  ['知情', 'knownBy'], ['知情人', 'knownBy'], ['知情者', 'knownBy'], ['knownBy', 'knownBy'],
  ['信息差', 'infoGap'], ['隐瞒', 'infoGap'], ['隐瞒与偏差', 'infoGap'], ['infoGap', 'infoGap'],
  ['后续影响', 'aftermath'], ['影响', 'aftermath'], ['aftermath', 'aftermath'],
]);

const SECTION_FIELD_ALIASES = Object.freeze({
  eventUpdates: EVENT_FIELD_ALIASES,
  macroSummary: new Map([
    ['时间', 'time'], ['故事时间', 'time'], ['time', 'time'],
    ['地点', 'location'], ['主要地点', 'location'], ['location', 'location'],
    ['参与人', 'participants'], ['主要人物', 'participants'], ['参与人物', 'participants'], ['participants', 'participants'],
    ['概况', 'summary'], ['经过', 'summary'], ['大纲', 'summary'], ['内容', 'summary'], ['summary', 'summary'],
    ['楼层', 'floors'], ['依据楼层', 'floors'], ['来源楼层', 'floors'], ['floors', 'floors'],
    ['检索线索', 'searchCues'], ['关键词', 'searchCues'], ['searchCues', 'searchCues'],
  ]),
  microSummaries: EVENT_FIELD_ALIASES,
  characterUpdates: new Map([
    ['salience','salience'], ['proof_refs','proof_refs'],
    ['owner', 'owner'], ['quantity', 'quantity'],
    ...['item_id', 'skill_id', 'subkey', 'instance', 'instance_id', 'kind', 'expires_at', 'op', 'holder', 'from', 'recipient', 'tracked', 'thread_ref', 'epoch', 'rev'].map(k => [k, k]),
    ['姓名', 'name'], ['人物', 'name'], ['角色', 'name'], ['名称', 'name'], ['name', 'name'],
    ['定位', 'role'], ['当前定位', 'role'], ['角色定位', 'role'], ['剧情定位', 'role'], ['role', 'role'],
    ['属性', 'attributes'], ['人物属性', 'attributes'], ['核心属性', 'attributes'], ['状态', 'attributes'], ['近况', 'attributes'], ['外貌', 'attributes'], ['衣着', 'attributes'], ['物品', 'attributes'], ['持有物品', 'attributes'], ['能力', 'attributes'], ['身份', 'attributes'], ['attributes', 'attributes'],
    ['人设变化', 'personaShift'], ['态度变化', 'personaShift'], ['阶段变化', 'personaShift'], ['人设', 'personaShift'], ['personaShift', 'personaShift'],
    ['追加经历','chronicleAppend'], ['经历追加','chronicleAppend'], ['经历脉络追加','chronicleAppend'], ['chronicleAppend','chronicleAppend'],
    ['合并经历','chronicleCompact'], ['压缩经历','chronicleCompact'], ['chronicleCompact','chronicleCompact'], ['chronicleMode','chronicleMode'],
    ['说话习惯','voice'], ['说话方式','voice'], ['声口','voice'], ['口吻','voice'], ['语气变化','voice'], ['voice','voice'], ['K_VOICE','voice'],
    ['经历脉络', 'chronicle'], ['经历概括', 'chronicle'], ['人物经历', 'chronicle'], ['生平脉络', 'chronicle'], ['过往经历', 'chronicle'], ['chronicle', 'chronicle'], ['K_CHRONICLE','chronicle'], ['biography', 'chronicle'],
    ['心迹', 'innerLife'], ['角色心迹', 'innerLife'], ['内心', 'innerLife'], ['内心想法', 'innerLife'], ['内心独白', 'innerLife'], ['innerLife', 'innerLife'],
    ['关键台词', 'keyDialogues'], ['关键原话', 'keyDialogues'], ['台词', 'keyDialogues'], ['原话', 'keyDialogues'], ['keyDialogues', 'keyDialogues'],
    ['楼层', 'floors'], ['依据', 'floors'], ['依据楼层', 'floors'], ['来源楼层', 'floors'], ['floors', 'floors'],
    ['时间', 'time'], ['故事时间', 'time'], ['time', 'time'],
  ]),
  relationshipShifts: new Map([
    ['salience','salience'], ['proof_refs','proof_refs'],
    ['双方', 'pair'], ['人物', 'pair'], ['关系双方', 'pair'], ['pair', 'pair'],
    ['楼层', 'floors'], ['依据楼层', 'floors'], ['来源楼层', 'floors'], ['floors', 'floors'],
    ['时间', 'time'], ['time', 'time'],
    ['阶段', 'stage'], ['关系阶段', 'stage'], ['当前阶段', 'stage'], ['stage', 'stage'],
    ['变化', 'change'], ['演变', 'change'], ['经过', 'change'], ['完整经过', 'change'], ['详情', 'change'], ['内容', 'change'], ['概述', 'change'], ['现状', 'change'], ['说明', 'change'], ['原因', 'change'], ['change', 'change'],
    ['知情', 'knownBy'], ['知情人', 'knownBy'], ['knownBy', 'knownBy'],
  ]),
  longThreads: new Map([
    ['salience','salience'], ['proof_refs','proof_refs'],
    ...['immutable_anchor', 'mutable_progress', 'thread_id', 'thread_ids', 'prev_ref', 'epoch', 'op'].map(k => [k, k]),
    ['目标伏笔', 'targetThread'], ['对应伏笔', 'targetThread'], ['伏笔编号', 'targetThread'], ['编号', 'targetThread'], ['目标', 'targetThread'], ['targetThread', 'targetThread'],
    ['原始约定', 'immutable_anchor'], ['原始原话', 'immutable_anchor'], ['原约定', 'immutable_anchor'], ['原委', 'immutable_anchor'],
    ['最新动向', 'mutable_progress'], ['最新进展', 'mutable_progress'], ['动向', 'mutable_progress'],
    ['标题', 'title'], ['线索', 'title'], ['约定', 'title'], ['title', 'title'],
    ['状态', 'status'], ['进度', 'status'], ['status', 'status'],
    ['楼层', 'floors'], ['依据楼层', 'floors'], ['来源楼层', 'floors'], ['floors', 'floors'],
    ['时间', 'time'], ['时间点', 'time'], ['time', 'time'],
    ['相关人', 'participants'], ['参与人', 'participants'], ['人物', 'participants'], ['participants', 'participants'],
    ['内容', 'content'], ['详情', 'content'], ['说明', 'content'], ['进展', 'content'], ['content', 'content'],
    ['知情', 'knownBy'], ['知情人', 'knownBy'], ['knownBy', 'knownBy'],
  ]),
  diyUpdates: new Map([
    ['区块', 'module'], ['模块', 'module'], ['module', 'module'],
    ['对象', 'subject'], ['人物', 'subject'], ['归属', 'subject'], ['subject', 'subject'],
    ['字段', 'field'], ['字段名', 'field'], ['field', 'field'],
    ['更新方式', 'updateMode'], ['方式', 'updateMode'], ['updateMode', 'updateMode'],
    ['值', 'value'], ['内容', 'value'], ['结果', 'value'], ['value', 'value'],
    ['知情', 'knownBy'], ['知情人', 'knownBy'], ['knownBy', 'knownBy'],
    ['依据楼层', 'floors'], ['楼层', 'floors'], ['floors', 'floors'],
  ]),
});

const DIALOGUE_SUBFIELD_ALIASES = new Map([
  ['quote', 'text'], ['dialogue', 'text'], ['subkey', 'text'],
  ['说话人', 'speaker'], ['发言人', 'speaker'], ['角色', 'speaker'], ['speaker', 'speaker'],
  ['对谁', 'to'], ['对象', 'to'], ['受话人', 'to'], ['听者', 'to'], ['to', 'to'],
  ['原话', 'text'], ['台词', 'text'], ['内容', 'text'], ['句子', 'text'], ['text', 'text'],
  ['语境', 'context'], ['情境', 'context'], ['场景', 'context'], ['context', 'context'],
  ['意义', 'meaning'], ['重要之处', 'meaning'], ['作用', 'meaning'], ['meaning', 'meaning'],
  ['楼层', 'floors'], ['依据楼层', 'floors'], ['floors', 'floors'],
]);

const LIST_FIELDS = new Set(['participants', 'subjects', 'searchCues', 'knownBy', 'pair', 'keyDialogues', 'evolution', 'thread_ids', 'source_spans', 'source_refs', 'quote_refs', 'proof_refs']);

export function validThreadId(raw) {
  return typeof raw === 'string' && /^[\p{L}\p{N}_.:/-]{1,192}$/u.test(raw) ? raw : '';
}

export function threadIds(raw) {
  return parseInlineList(Array.isArray(raw) ? raw.filter(i => typeof i === 'string') : typeof raw === 'string' ? raw : '').filter(validThreadId);
}

export function priorityValue(raw, max = 5) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  return /^(?:[1-9]|10)$/u.test(String(raw)) && Number(raw) <= max ? Number(raw) : undefined;
}

function normalizeMetadata(node) {
  for (const k of ['salience', 'importance', 'importanceLevel']) {
    if (!Object.hasOwn(node, k)) continue;
    const n = priorityValue(node[k], k === 'importance' ? 10 : 5);
    if (n === undefined) delete node[k];
    else node[k] = n;
  }
  if (Object.hasOwn(node, 'thread_ids')) node.thread_ids = threadIds(node.thread_ids);
  for (const k of ['thread_id', 'prev_ref']) if (Object.hasOwn(node, k) && !validThreadId(node[k])) delete node[k];
}
const CHRONICLE_FIELDS = new Set(['chronicle','chronicleAppend']);
const OPTIONAL_LIST_FIELDS = new Set(['location', ...CHRONICLE_FIELDS]);
const PROSE_FIELDS = new Set(['summary', 'body', 'change', 'content', 'immutable_anchor', 'mutable_progress', 'infoGap', 'aftermath', 'value', 'personaShift', 'innerLife']);

function trimQuotes(text) {
  const s = String(text ?? '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function parseInlineList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(v => trimQuotes(v)).filter(Boolean))];
  }
  const s = String(raw ?? '').trim();
  if (!s || /^(?:无|空|null|none|\[\]|\{\}|-)$/i.test(s)) return [];
  if (s.startsWith('["') && s.endsWith(']')) {
    try {
      const values = JSON.parse(s);
      if (values.every(value => typeof value === 'string')) return parseInlineList(values);
    } catch {}
  }
  const inner = s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
  const parts = [];
  let buf = '', depth = 0, quote = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) { buf += inner[++i]; continue; }
      if ((quote === '“' && ch === '”') || (quote === '「' && ch === '」') || ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '“' || ch === '「') { quote = ch; buf += ch; continue; }
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【' || ch === '{') { depth++; buf += ch; continue; }
    if (ch === ')' || ch === '）' || ch === ']' || ch === '】' || ch === '}') { if (depth > 0) depth--; buf += ch; continue; }
    if (depth === 0 && /[,，、;；]/u.test(ch)) {
      if (buf.trim()) parts.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf);
  return [...new Set(
    parts
      .map(part => trimQuotes(part))
      .filter(part => part && !/^(?:无|null|none)$/i.test(part))
  )];
}

export function parseFloorSpan(raw) {
  if (Array.isArray(raw)) {
    const nums = raw.map(Number).filter(n => Number.isSafeInteger(n) && n >= 0);
    return [...new Set(nums)].sort((a, b) => a - b);
  }
  const s = String(raw ?? '').trim().replace(/^\[(.*)\]$/u, '$1');
  if (!s) return [];
  const floors = new Set();
  for (const part of s.split(/[,，、;；]+/u)) {
    const clean = part.trim().replace(/^第|楼$/gu, '').replace(/^#/u, '').trim();
    const range = /^(\d+)\s*[-–—~至到]\s*(\d+)$/u.exec(clean);
    if (range) {
      const a = Number(range[1]), b = Number(range[2]);
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) continue;
      const lo = Math.min(a, b), hi = Math.max(a, b);
      if (hi - lo <= 500) {
        for (let i = lo; i <= hi; i++) floors.add(i);
      } else {
        floors.add(lo);
        floors.add(hi);
      }
      continue;
    }
    const single = /^(\d+)$/u.exec(clean);
    if (single && Number.isSafeInteger(Number(single[1]))) floors.add(Number(single[1]));
  }
  return [...floors].sort((a, b) => a - b);
}

/**
 * Strip Memo-generated provenance floor/batch tags before injecting into chat.
 * Deliberately preserves natural in-story architectural floors ("三楼教室", "一楼厨房").
 */
export function stripProvenanceFloors(text) {
  if (typeof text !== 'string' || !text) return '';
  if (!/\d|来源|楼层|批次|floorIndex|sourceFloors|[ \t]{2}|\n{3}/iu.test(text)) return text.trim();
  return text
    .replace(/[（(]\s*(?:来源[:：]?\s*)?(?:第\s*\d+(?:\s*[-–—~至]\s*\d+)?\s*楼|#\s*\d+(?:\s*[-–—~]\s*#?\d+)?|MVU\s*#\d+[^）)]*)\s*[）)]/gu, '')
    .replace(/\[\s*(?:来源[:：]?\s*)?(?:第\s*\d+(?:\s*[-–—~至]\s*\d+)?\s*楼|#\s*\d+(?:\s*[-–—~]\s*#?\d+)?|批次\s*\d+)\s*\]/gu, '')
    .replace(/(?:^|\n)\s*(?:来源(?:楼层)?|楼层|批次|floorIndex|sourceFloors)\s*[:：][^\n]*/giu, '')
    .replace(/第\s*\d{1,4}(?:\s*[-–—~至]\s*\d{1,4})?\s*楼(?:\s*[:：])?/gu, '')
    .replace(/(?<![0-9一二三四五六七八九十零第])[1-9]\d{1,3}\s*楼(?!梯|道|顶|下|上|层|房|宇|阁|栋|号)/gu, '')
    .replace(/\b(?:floor|floorIndex)\s*[:=]\s*\d+\b/giu, '')
    .replace(/(?<![一-鿿0-9])#\d{1,5}(?![一-鿿0-9])/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function unwrapCodeFence(rawText) {
  let text = String(rawText ?? '').replace(/\r\n?/g, '\n').trimStart();
  const fenced = /```(?:yaml|yml|json)?\s*\n([\s\S]*?)```/i.exec(text);
  if (fenced) text = fenced[1].trimStart();
  return text;
}

function splitKeyVal(line) {
  // Find first ASCII ':' or full-width '：'
  const idxAscii = line.indexOf(':');
  const idxFull = line.indexOf('：');
  let idx = -1;
  if (idxAscii >= 0 && idxFull >= 0) idx = Math.min(idxAscii, idxFull);
  else idx = Math.max(idxAscii, idxFull);
  if (idx <= 0) return null;
  const key = trimQuotes(line.slice(0, idx)).replace(/^[*_#`]+|[*_#`]+$/g, '').trim();
  const val = line.slice(idx + 1).trim();
  return key ? { key, val } : null;
}

const BOGUS_BLOCK_MARKER_RE = /^(?:\||\|-|\|\+|>|>-|>\+)$/u;

const BLOCK_HEADER = /^([|>])([1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?$/u;

function quoteScalar(raw) {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
  }
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
  return raw;
}

function dialogueList(raw) {
  if (/^(?:无|空|null|none|\[\]|\{\}|-)$/iu.test(raw)) return [];
  if (raw.startsWith('[') && raw.endsWith(']')) {
    try { return sanitizeKeyDialogues(JSON.parse(raw)); } catch { return parseInlineList(raw); }
  }
  const text = quoteScalar(raw);
  return [text !== raw && BLOCK_HEADER.test(text) ? { text, style: 'quoted' } : text];
}

function readListBlock(lines, headerRow, base, marker) {
  const format = marker[1], flags = marker[2] ?? '';
  const digit = Number(flags.match(/[1-9]/u)?.[0] ?? 0);
  let indent = digit ? base + digit : null;
  const parts = [];
  let next = headerRow + 1;
  for (; next < lines.length; next++) {
    const line = lines[next];
    const spaces = line.match(/^ */u)[0].length;
    if (line[spaces] === '\t' && (indent == null || spaces < indent)) throw new Error('INVALID_INDENT@' + (next + 1));
    if (line.trim()) {
      if (spaces <= base) break;
      indent ??= spaces;
      if (spaces < indent) throw new Error('INVALID_INDENT@' + (next + 1));
    }
    parts.push(line);
  }
  const body = parts.map(line => line.slice(indent ?? line.length));
  if (next < lines.length && body.length) body.push('');
  let text = body.join('\n');
  if (format === '>') text = text.replace(/([^\n]+)(\n+)(?=[^\s])/gu, (all, line, breaks) =>
    /^[ \t]/u.test(line) ? all : line + (breaks.length === 1 ? ' ' : breaks.slice(1)));
  if (!flags.includes('+')) {
    const keep = !flags.includes('-') && text.endsWith('\n') && text.trim();
    text = text.replace(/\n+$/u, '') + (keep ? '\n' : '');
  }
  return { next, text };
}

export function sanitizeKeyDialogues(input) {
  const seen = new Set();
  return (Array.isArray(input) ? input : [input]).filter(item => {
    const text = typeof item === 'string' ? item : item?.text;
    if (typeof text !== 'string' || !text.trim()) return false;
    if (BLOCK_HEADER.test(text.trim()) && item?.style !== 'quoted') return false;
    const id = JSON.stringify([item?.speaker ?? '', item?.to ?? '', text]);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function historicalFacts(people, { stripFloors = false } = {}) {
  const lines = [];
  for (const person of people) {
    for (const fact of person.facts ?? []) {
      if (!fact.historical || !Number.isSafeInteger(fact.floor)) continue;
      if (stripFloors) {
        const subj = stripProvenanceFloors(String(person.subject ?? '')).trim();
        const label = stripProvenanceFloors(String(fact.label ?? '')).trim();
        const val = stripProvenanceFloors(String(fact.value ?? '')).trim();
        if (subj && val) lines.push(`    - ${subj}（曾有${label || '记录'}）：${val}`);
      } else {
        lines.push('    - ' + JSON.stringify([person.subject, 'as_of=' + fact.floor, fact.label, fact.value]));
      }
    }
  }
  return lines.length ? [stripFloors ? '  过往记录:' : '  历史记录（仅截至所示时点）:', ...lines].join('\n') : '';
}

export function novelEvolutionSteps(steps, body) {
  const list = Array.isArray(steps)
    ? steps.map(q => stripProvenanceFloors(String(q ?? '')).trim()).filter(Boolean)
    : [];
  if (!list.length) return [];
  const cleanBody = stripProvenanceFloors(String(body ?? '')).replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  if (cleanBody.length < 16) return list;
  const bodyBigrams = new Set();
  for (let i = 0; i <= cleanBody.length - 2; i++) bodyBigrams.add(cleanBody.slice(i, i + 2));
  return list.filter(step => {
    const cleanStep = step.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
    if (cleanStep.length < 4) return false;
    if (cleanBody.includes(cleanStep)) return false;
    let total = 0, hits = 0;
    for (let i = 0; i <= cleanStep.length - 2; i++) {
      total++;
      if (bodyBigrams.has(cleanStep.slice(i, i + 2))) hits++;
    }
    return total > 0 && hits / total < 0.45;
  });
}

export function cleanStoredFactValue(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/^\s*(?:内容|文本|value)\s*[:：]\s*/iu, '')
    .replace(/(?:^|\n)\s*kind\s*[:：]\s*(?:durable|stationary|temporary|transient|ephemeral|static|keepsake|milestone)\b[^\n]*/giu, '')
    .trim();
}

export const BOGUS_META_ATTR_KEY_RE = /^(?:类别|内容|kind|类型)$/iu;

function appendQuotes(lines, input, indent) {
  const pad = ' '.repeat(indent);
  let values = sanitizeKeyDialogues(input);
  if (!values.length) return;
  const hasRichQuote = values.some(item => (typeof item === 'string' ? item : String(item?.text ?? '')).length >= 10);
  if (hasRichQuote && values.length > 1) {
    const filtered = values.filter(item => {
      if (typeof item !== 'string') return true;
      return item.length > 7 || /[，。！？：；,.!?:;]/u.test(item);
    });
    if (filtered.length) values = filtered;
  }
  lines.push(pad + '关键原话:');
  for (const item of values) {
    const text = typeof item === 'string' ? item : (item.speaker ? item.speaker + '：' : '') + item.text;
    lines.push(pad + '  - ' + JSON.stringify(text));
  }
}

function isValidAttributeKey(key, val = '') {
  const k = String(key ?? '').trim();
  if (!k || k.length > 18) return false;
  if (/[，。！？；、“”「」『』【】（）()\[\]]/u.test(k)) return false;
  // Guard against unkeyed prose containing timestamps like "12:55" or "16:40"
  if (/\d{1,2}$/u.test(k) && /^\d{2}(?:\D|$)/u.test(String(val ?? '').trim())) return false;
  return true;
}

function validAttributeValue(value) {
  if (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.delta !== undefined && !Number.isFinite(value.delta)) return false;
  if (value.item_id != null && !validThreadId(value.item_id)) return false;
  const scalar = value.name ?? value.value ?? value.to;
  if (scalar != null) return typeof scalar === 'string' || typeof scalar === 'boolean' || Number.isFinite(scalar);
  return Number.isFinite(value.delta) || !!validThreadId(value.item_id);
}

function parseInlineAttributeMap(raw, rejected = []) {
  const out = {};
  if (!raw) return out;
  if (typeof raw === 'string' && /^(?:\{\s*"|\[\s*\{)/u.test(raw.trim())) {
    try { raw = JSON.parse(raw); } catch {}
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') {
        Object.assign(out, parseInlineAttributeMap(entry, rejected));
        continue;
      }
      const key = entry?.field ?? entry?.key;
      if (typeof key !== 'string' || !key.trim()) { rejected.push({ value: entry }); continue; }
      const { field, key: alias, ...data } = entry;
      const value = Object.keys(data).length === 1 && ('value' in data || 'to' in data) ? data.value ?? data.to : data;
      if (value == null) { rejected.push({ field: key, value }); continue; }
      const parsed = parseInlineAttributeMap({ [key]: value }, rejected);
      for (const [k, v] of Object.entries(parsed)) {
        out[k] = Object.hasOwn(out, k) && typeof v === 'object' ? [out[k], v].flat() : v;
      }
    }
    return out;
  }
  if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const ck = trimQuotes(k);
      if (v && typeof v === 'object') {
        const values = Array.isArray(v) ? v : [v];
        const accepted = values.filter(value => {
          if (isValidAttributeKey(ck) && validAttributeValue(value)) return true;
          rejected.push({ field: ck, value });
          return false;
        });
        if (accepted.length) out[ck] = Array.isArray(v) ? accepted : accepted[0];
        continue;
      }
      const cv = trimQuotes(v);
      if (ck && cv && !BOGUS_BLOCK_MARKER_RE.test(cv) && !/^(?:无|空|null|none)$/i.test(cv)) {
        if (isValidAttributeKey(ck, cv)) out[ck] = cv;
        else out['阶段状态'] = out['阶段状态'] ? `${out['阶段状态']}；${ck}:${cv}` : `${ck}:${cv}`;
      }
    }
    return out;
  }
  const s = String(raw).trim();
  if (!s || BOGUS_BLOCK_MARKER_RE.test(s) || /^(?:无|空|null|none|\[\]|\{\}|-)$/i.test(s)) return out;
  const inner = (s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']')) ? s.slice(1, -1) : s;
  for (const part of inner.split(/[;；\n]+/u)) {
    const trimmedPart = part.trim();
    if (!trimmedPart) continue;
    const kv = splitKeyVal(trimmedPart) ?? (() => {
      const eq = trimmedPart.indexOf('=');
      return eq > 0 ? { key: trimQuotes(trimmedPart.slice(0, eq)), val: trimQuotes(trimmedPart.slice(eq + 1)) } : null;
    })();
    if (kv && kv.key && kv.val && !BOGUS_BLOCK_MARKER_RE.test(kv.val) && !/^(?:无|空|null|none)$/i.test(kv.val)) {
      if (isValidAttributeKey(kv.key, kv.val)) out[kv.key] = trimQuotes(kv.val);
      else out['阶段状态'] = out['阶段状态'] ? `${out['阶段状态']}；${trimmedPart}` : trimmedPart;
    }
  }
  return out;
}

function readAttributes(raw, target) {
  const rejected = [];
  const attributes = parseInlineAttributeMap(raw, rejected);
  if (rejected.length) (target.quarantinedAttributes ??= []).push(...rejected);
  return attributes;
}

function normalizeJsonResult(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {
    _format: 'memo2_json',
    eventUpdates: [],
    macroSummary: null,
    microSummaries: [],
    characterUpdates: [],
    relationshipShifts: [],
    longThreads: [],
    newAliases: {},
    diyUpdates: [],
  };
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const sec = TOP_SECTION_ALIASES.get(rawKey.trim());
    if (!sec || rawVal == null) continue;
    if (sec === 'macroSummary' && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
      out.macroSummary = normalizeObjectFields(rawVal, SECTION_FIELD_ALIASES.macroSummary);
    } else if (sec === 'newAliases') {
      if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
        for (const [k, v] of Object.entries(rawVal)) {
          const list = parseInlineList(v);
          if (k.trim() && list.length) out.newAliases[k.trim()] = list;
        }
      }
    } else if (Array.isArray(rawVal)) {
      const map = SECTION_FIELD_ALIASES[sec];
      out[sec] = rawVal.filter(x => x && typeof x === 'object').map(x => normalizeObjectFields(x, map));
    }
  }
  return out;
}

function normalizeObjectFields(obj, aliasMap) {
  const res = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    const field = aliasMap?.get(k.trim());
    if (!field || v == null) continue;
    if (field === 'attributes') {
      res.attributes = readAttributes(v, res);
    } else if (field === 'keyDialogues') {
      res.keyDialogues = sanitizeKeyDialogues((Array.isArray(v) ? v : [v]).map(item => {
        if (!item || typeof item !== 'object') return item;
        const mapped = {};
        for (const [sk, sv] of Object.entries(item)) {
          const sf = DIALOGUE_SUBFIELD_ALIASES.get(sk.trim());
          if (sf && sv != null) mapped[sf] = sf === 'text' ? sv : trimQuotes(sv);
        }
        return Object.keys(mapped).length ? mapped : null;
      }));
    } else if (field === 'thread_ids') res[field] = threadIds(v);
    else if (LIST_FIELDS.has(field)) res[field] = parseInlineList(v);
    else if (CHRONICLE_FIELDS.has(field)) res[field] = v;
    else if (OPTIONAL_LIST_FIELDS.has(field)) res[field] = Array.isArray(v) ? parseInlineList(v) : trimQuotes(v);
    else res[field] = typeof v === 'string' ? v.trim() : v;
  }
  normalizeMetadata(res);
  return res;
}

/**
 * Tolerant restricted Chinese YAML parser for Memo 3.0 routine & focus outputs.
 * Never crashes on Chinese colons, unquoted colons/quotes inside prose, minor
 * indent wobble, or JSON fallback.
 */
export function parseMemo2Yaml(rawText) {
  const unwrapped = unwrapCodeFence(rawText);
  if (!unwrapped) throw new Error('模型返回为空，无法解析 Memo 3.0 记忆');

  if (unwrapped.startsWith('{')) {
    try {
      const parsedJson = JSON.parse(unwrapped);
      const normalized = normalizeJsonResult(parsedJson);
      if (normalized) return normalized;
    } catch {
      // Fall through to YAML parser in case of leading brace text
    }
  }

  const result = {
    _format: 'memo2_yaml',
    eventUpdates: [],
    macroSummary: null,
    microSummaries: [],
    characterUpdates: [],
    relationshipShifts: [],
    longThreads: [],
    newAliases: {},
    diyUpdates: [],
  };

  const lines = unwrapped.split('\n');
  let section = null;
  let currentItem = null;
  let currentField = null;
  let itemFieldIndent = -1;
  let currentSubObject = null;
  let attrBlockKey = null;
  let attrBlockIndent = -1;
  let attrMetaLabel = null;
  let blockMode = false;
  let blockBaseIndent = -1;
  let matchedSections = 0;

  let i = 0;
  const readScalar = (raw, base, dialogue = false) => {
    const marker = BLOCK_HEADER.exec(raw);
    if (!marker) return dialogue ? quoteScalar(raw) : trimQuotes(raw);
    const block = readListBlock(lines, i, base, marker);
    i = block.next - 1;
    return block.text;
  };
  const setDialogueField = (obj, key, raw, base) => {
    const field = DIALOGUE_SUBFIELD_ALIASES.get(key);
    const value = readScalar(raw, base, field === 'text');
    obj[field] = value;
    if (field === 'text' && raw !== value && /^["']/u.test(raw) && BLOCK_HEADER.test(value)) obj.style = 'quoted';
  };
  const commitFieldValue = (target, field, rawVal, fieldIndent = -1) => {
    if (!target || !field) return;
    currentSubObject = null;
    attrBlockKey = null;
    attrBlockIndent = -1;
    attrMetaLabel = null;
    itemFieldIndent = fieldIndent;
    if (LIST_FIELDS.has(field) && BLOCK_HEADER.test(rawVal)) {
      currentField = field;
      blockMode = false;
      target[field] = [readScalar(rawVal, fieldIndent)];
      return;
    }
    if (rawVal === '|' || rawVal === '|-' || rawVal === '>' || rawVal === '>-') {
      target[field] = '';
      currentField = field;
      blockMode = true;
      blockBaseIndent = -1;
      return;
    }
    blockMode = false;
    blockBaseIndent = -1;
    currentField = field;
    if (field === 'attributes') {
      target.attributes = {
        ...(target.attributes && typeof target.attributes === 'object' && !Array.isArray(target.attributes) ? target.attributes : {}),
        ...readAttributes(rawVal, target),
      };
      return;
    }
    if (!rawVal) {
      if (LIST_FIELDS.has(field)) target[field] = target[field] ?? [];
      else target[field] = target[field] ?? '';
      return;
    }
    if (LIST_FIELDS.has(field)) {
      target[field] = field === 'keyDialogues' ? dialogueList(rawVal) : parseInlineList(rawVal);
    } else if (OPTIONAL_LIST_FIELDS.has(field)) {
      if (CHRONICLE_FIELDS.has(field)) {
        if (/^\[\s*(?:["'\[\{]|\]$)/u.test(rawVal) && rawVal.endsWith(']')) {
          try { target[field] = JSON.parse(rawVal); }
          catch { target[field] = rawVal.slice(1,-1).split(/,\s*(?=['"\[])/u).map(trimQuotes); }
        } else target[field] = trimQuotes(rawVal);
      } else target[field] = rawVal.startsWith('[') ? parseInlineList(rawVal) : trimQuotes(rawVal);
    } else {
      target[field] = trimQuotes(rawVal);
    }
  };

  const ensureCurrentItem = () => {
    if (section === 'macroSummary') {
      result.macroSummary ??= {};
      currentItem = result.macroSummary;
    } else if (Array.isArray(result[section]) && !currentItem) {
      currentItem = {};
      result[section].push(currentItem);
    }
    return currentItem;
  };

  for (; i < lines.length; i++) {
    const rawLine = lines[i];
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      if (blockMode && currentItem && currentField && typeof currentItem[currentField] === 'string' && currentItem[currentField]) {
        currentItem[currentField] += '\n';
      }
      continue;
    }
    if (trimmed.startsWith('#') && !blockMode) continue;

    // 1. Check top-level section heading (indent <= 1, no leading '-')
    if (indent <= 1 && !trimmed.startsWith('-')) {
      const kv = splitKeyVal(trimmed);
      if (kv && TOP_SECTION_ALIASES.has(kv.key)) {
        const nextSection = TOP_SECTION_ALIASES.get(kv.key);
        section = nextSection;
        matchedSections++;
        currentItem = null;
        currentField = null;
        itemFieldIndent = -1;
        currentSubObject = null;
        attrBlockKey = null;
        attrBlockIndent = -1;
        attrMetaLabel = null;
        blockMode = false;
        blockBaseIndent = -1;
        if (section === 'macroSummary') {
          result.macroSummary ??= {};
          currentItem = result.macroSummary;
          if (kv.val && !/^(?:\[\]|\{\}|无|空)$/u.test(kv.val)) commitFieldValue(currentItem, 'summary', kv.val);
        }
        continue;
      }
    }

    if (!section) continue;

    // 2. Special handling for newAliases map (and LLM object-list format `- 人物: X / 别称: [...]`)
    if (section === 'newAliases') {
      const clean = trimmed.replace(/^-\s*/, '');
      if (/^(?:无|无新别称|空|\[\]|\{\})$/u.test(clean)) continue;
      const kv = splitKeyVal(clean);
      if (kv && kv.key.length <= 40) {
        if (/^(?:人物|角色|姓名|标准名|正式名|名称|name|canonical)$/iu.test(kv.key)) {
          const owner = trimQuotes(kv.val);
          if (owner) {
            currentField = owner;
            result.newAliases[owner] ??= [];
          }
          continue;
        }
        if (/^(?:别称|别名|新别称|称呼|aliases|alias)$/iu.test(kv.key)) {
          if (currentField) {
            const aliases = parseInlineList(kv.val);
            if (aliases.length) result.newAliases[currentField] = [...new Set([...(result.newAliases[currentField] ?? []), ...aliases])];
          }
          continue;
        }
        if (/^(?:知情人|知情|依据楼层|楼层|说明|备注|来源|floors|knownBy|note)$/iu.test(kv.key)) {
          continue;
        }
        const aliases = parseInlineList(kv.val);
        if (aliases.length) {
          result.newAliases[kv.key] = [...new Set([...(result.newAliases[kv.key] ?? []), ...aliases])];
        } else {
          currentField = kv.key;
          result.newAliases[kv.key] ??= [];
        }
      } else if (trimmed.startsWith('-') && currentField) {
        const item = trimQuotes(trimmed.slice(1));
        if (item) result.newAliases[currentField] = [...new Set([...(result.newAliases[currentField] ?? []), item])];
      }
      continue;
    }

    const fieldMap = SECTION_FIELD_ALIASES[section];

    // 3. List item starter `- ...`
    if (trimmed.startsWith('- ') || trimmed === '-') {
      const afterDash = trimmed.slice(1).trim();
      if (currentItem && currentField === 'floors' && indent >= itemFieldIndent) {
        const span = trimQuotes(afterDash);
        if (parseFloorSpan(span).length) {
          currentItem.floors = currentItem.floors ? currentItem.floors + ',' + span : span;
          continue;
        }
      }
      // Nested attribute bullet `- 字段: 值` (or `- 字段: |`) under `属性:`
      if (currentItem && currentField === 'attributes' && (itemFieldIndent < 0 || indent >= itemFieldIndent)) {
        if (attrBlockKey && indent > attrBlockIndent) {
          if (afterDash && !/^(?:无|空|\[\]|\{\})$/u.test(afterDash)) {
            const val = trimQuotes(afterDash);
            const prev = currentItem.attributes[attrBlockKey];
            currentItem.attributes[attrBlockKey] = Array.isArray(prev)
              ? [...prev, val]
              : prev ? [prev, val] : [val];
          }
          continue;
        }
        const kv = splitKeyVal(afterDash);
        const isSiblingSectionField = kv && fieldMap?.has(kv.key) && itemFieldIndent >= 0 && indent < itemFieldIndent;
        if (!isSiblingSectionField) {
          if (/^(?:无|空|\[\]|\{\})$/u.test(afterDash)) continue;
          currentItem.attributes ??= {};
          if (kv && isValidAttributeKey(kv.key, kv.val)) {
            if (/^(?:类别|字段|字段名|属性名|label)$/iu.test(kv.key)) {
              attrMetaLabel = trimQuotes(kv.val) || null;
              attrBlockKey = null;
              attrBlockIndent = -1;
            } else if (/^(?:kind|类型)$/iu.test(kv.key)) {
              // metadata hint, do not store as attribute key
            } else if (/^(?:内容|value|文本)$/iu.test(kv.key)) {
              const targetKey = attrMetaLabel || '阶段状态';
              if (BOGUS_BLOCK_MARKER_RE.test(kv.val) || !kv.val) {
                currentItem.attributes[targetKey] = currentItem.attributes[targetKey] ?? '';
                attrBlockKey = targetKey;
                attrBlockIndent = indent;
              } else if (!/^(?:无|空|null|none|\[\]|\{\})$/i.test(kv.val)) {
                currentItem.attributes[targetKey] = trimQuotes(kv.val);
                attrBlockKey = null;
                attrBlockIndent = -1;
              }
            } else if (BOGUS_BLOCK_MARKER_RE.test(kv.val) || !kv.val) {
              currentItem.attributes[kv.key] = currentItem.attributes[kv.key] ?? '';
              attrBlockKey = kv.key;
              attrBlockIndent = indent;
              attrMetaLabel = null;
            } else if (!/^(?:无|空|null|none|\[\]|\{\})$/i.test(kv.val)) {
              attrBlockKey = null;
              attrBlockIndent = -1;
              attrMetaLabel = null;
              currentItem.attributes[kv.key] = trimQuotes(kv.val);
            }
          } else if (afterDash) {
            attrBlockKey = null;
            attrBlockIndent = -1;
            const prev = currentItem.attributes['阶段状态'];
            currentItem.attributes['阶段状态'] = prev ? `${prev}；${trimQuotes(afterDash)}` : trimQuotes(afterDash);
          }
          continue;
        }
      }
      // Could be a sub-list element under a list field (e.g. 关键原话 / 关键台词 / 参与人 / 检索线索 / 知情)
      if (currentItem && currentField && (LIST_FIELDS.has(currentField) || OPTIONAL_LIST_FIELDS.has(currentField))) {
        const kv = splitKeyVal(afterDash);
        const isDialogueSub = currentField === 'keyDialogues' && kv && DIALOGUE_SUBFIELD_ALIASES.has(kv.key) && indent >= itemFieldIndent;
        const isSectionField = !isDialogueSub && kv && fieldMap?.has(kv.key) && (itemFieldIndent < 0 || indent <= itemFieldIndent);
        if (!isSectionField && afterDash) {
          if (!Array.isArray(currentItem[currentField])) {
            currentItem[currentField] = currentItem[currentField] ? [currentItem[currentField]] : [];
          }
          if (isDialogueSub) {
            currentSubObject = {};
            setDialogueField(currentSubObject, kv.key, kv.val, indent + trimmed.indexOf(afterDash));
            currentItem[currentField].push(currentSubObject);
          } else {
            currentSubObject = null;
            if (!/^(?:无|空|\[\])$/u.test(afterDash)) {
              const isQuote = currentField === 'keyDialogues';
              const text = readScalar(afterDash, indent, isQuote);
              currentItem[currentField].push(isQuote && /^["']/u.test(afterDash) && BLOCK_HEADER.test(text) ? { text, style: 'quoted' } : text);
            }
          }
          blockMode = false;
          continue;
        }
      }
      // Otherwise starts a new object item in an array section
      if (Array.isArray(result[section])) {
        if (/^(?:无|空|\[\]|\{\})$/u.test(afterDash)) continue;
        currentItem = {};
        result[section].push(currentItem);
        currentField = null;
        itemFieldIndent = -1;
        currentSubObject = null;
        attrBlockKey = null;
        attrBlockIndent = -1;
        attrMetaLabel = null;
        blockMode = false;
        blockBaseIndent = -1;
        if (afterDash) {
          const kv = splitKeyVal(afterDash);
          if (kv && fieldMap?.has(kv.key)) {
            commitFieldValue(currentItem, fieldMap.get(kv.key), kv.val, indent + 2);
          } else {
            // Fallback single-line list entry
            const defaultField = section === 'microSummaries' ? 'body' : section === 'longThreads' ? 'content' : section === 'characterUpdates' ? 'name' : 'change';
            commitFieldValue(currentItem, defaultField, afterDash, indent + 2);
          }
        }
        continue;
      }
    }

    // 3b. Nested map lines & multiline block scalars inside `属性:` or structured `关键台词:` sub-object
    if (currentItem && currentField === 'attributes' && itemFieldIndent >= 0 && indent > itemFieldIndent) {
      currentItem.attributes ??= {};
      if (attrBlockKey && indent > attrBlockIndent) {
        const subKv = splitKeyVal(trimmed);
        if (subKv && /^(?:kind|类型)$/iu.test(subKv.key)) continue;
        if (subKv && /^(?:内容|value|文本)$/iu.test(subKv.key)) {
          if (BOGUS_BLOCK_MARKER_RE.test(subKv.val) || !subKv.val) continue;
          const unwrapped = trimQuotes(subKv.val);
          if (unwrapped) {
            const prev = currentItem.attributes[attrBlockKey] ?? '';
            currentItem.attributes[attrBlockKey] = prev ? `${prev}\n${unwrapped}` : unwrapped;
          }
          continue;
        }
        const prev = currentItem.attributes[attrBlockKey] ?? '';
        const cleanPiece = trimmed.replace(/^-\s+/, '').trim();
        if (cleanPiece) {
          if (Array.isArray(prev)) {
            if (prev.length) prev[prev.length - 1] = `${prev[prev.length - 1]}\n${cleanPiece}`;
            else prev.push(cleanPiece);
          } else {
            currentItem.attributes[attrBlockKey] = prev ? `${prev}\n${cleanPiece}` : cleanPiece;
          }
        }
        continue;
      }
      const kv = splitKeyVal(trimmed);
      if (kv && isValidAttributeKey(kv.key, kv.val)) {
        if (/^(?:类别|字段|字段名|属性名|label)$/iu.test(kv.key)) {
          attrMetaLabel = trimQuotes(kv.val) || null;
          attrBlockKey = null;
          attrBlockIndent = -1;
          continue;
        }
        if (/^(?:kind|类型)$/iu.test(kv.key)) continue;
        if (/^(?:内容|value|文本)$/iu.test(kv.key)) {
          const targetKey = attrMetaLabel || '阶段状态';
          if (BOGUS_BLOCK_MARKER_RE.test(kv.val) || !kv.val) {
            currentItem.attributes[targetKey] = currentItem.attributes[targetKey] ?? '';
            attrBlockKey = targetKey;
            attrBlockIndent = indent;
          } else if (!/^(?:无|空|null|none|\[\]|\{\})$/i.test(kv.val)) {
            currentItem.attributes[targetKey] = trimQuotes(kv.val);
            attrBlockKey = null;
            attrBlockIndent = -1;
          }
          continue;
        }
        if (BOGUS_BLOCK_MARKER_RE.test(kv.val) || !kv.val) {
          currentItem.attributes[kv.key] = currentItem.attributes[kv.key] ?? '';
          attrBlockKey = kv.key;
          attrBlockIndent = indent;
          attrMetaLabel = null;
        } else if (!/^(?:无|空|null|none|\[\]|\{\})$/i.test(kv.val)) {
          attrBlockKey = null;
          attrBlockIndent = -1;
          attrMetaLabel = null;
          currentItem.attributes[kv.key] = trimQuotes(kv.val);
        }
        continue;
      }
      if (trimmed && !/^(?:无|空|null|none|\[\]|\{\})$/i.test(trimmed)) {
        const targetKey = attrBlockKey || attrMetaLabel || '阶段状态';
        const prev = currentItem.attributes[targetKey] ?? '';
        currentItem.attributes[targetKey] = prev ? `${prev}；${trimQuotes(trimmed)}` : trimQuotes(trimmed);
        continue;
      }
    }
    if (currentItem && currentField === 'keyDialogues' && (itemFieldIndent < 0 || indent > itemFieldIndent)) {
      const kv = splitKeyVal(trimmed);
      if (kv && DIALOGUE_SUBFIELD_ALIASES.has(kv.key)) {
        if (!currentSubObject) {
          currentSubObject = {};
          currentItem[currentField].push(currentSubObject);
        }
        setDialogueField(currentSubObject, kv.key, kv.val, indent);
        continue;
      }
      if (kv && fieldMap?.has(kv.key) && itemFieldIndent >= 0 && indent <= itemFieldIndent) {
        currentSubObject = null;
      } else if (currentSubObject?.text) {
        currentSubObject.text = `${currentSubObject.text}\n${trimQuotes(trimmed)}`;
        continue;
      }
    }

    // 4. Inside multiline block scalar: check if dedented to a known field key
    if (blockMode && currentItem && currentField) {
      const kv = splitKeyVal(trimmed);
      const isKnownField = kv && fieldMap?.has(kv.key) && (blockBaseIndent < 0 ? indent <= 4 : indent < blockBaseIndent);
      if (!isKnownField) {
        if (blockBaseIndent < 0) blockBaseIndent = indent;
        const piece = rawLine.slice(Math.min(indent, blockBaseIndent)).trimEnd();
        currentItem[currentField] = currentItem[currentField]
          ? `${currentItem[currentField]}\n${piece}`
          : piece;
        continue;
      }
      blockMode = false;
      blockBaseIndent = -1;
    }

    // 5. Known field key in current section
    const kv = splitKeyVal(trimmed);
    if (kv && fieldMap?.has(kv.key)) {
      const item = ensureCurrentItem();
      commitFieldValue(item, fieldMap.get(kv.key), kv.val, indent);
      continue;
    }

    // 5b. Unwrapped attribute key directly under a `人物更新` item (e.g. `身份与外貌: |`)
    if (section === 'characterUpdates' && currentItem?.name && kv && isValidAttributeKey(kv.key, kv.val) && !BOGUS_META_ATTR_KEY_RE.test(kv.key)) {
      currentItem.attributes ??= {};
      currentField = 'attributes';
      itemFieldIndent = indent;
      attrMetaLabel = null;
      if (BOGUS_BLOCK_MARKER_RE.test(kv.val) || !kv.val) {
        currentItem.attributes[kv.key] = currentItem.attributes[kv.key] ?? '';
        attrBlockKey = kv.key;
        attrBlockIndent = indent;
      } else if (!/^(?:无|空|null|none|\[\]|\{\})$/i.test(kv.val)) {
        attrBlockKey = null;
        attrBlockIndent = -1;
        currentItem.attributes[kv.key] = trimQuotes(kv.val);
      }
      continue;
    }

    // 6. Prose continuation line (contains arbitrary colons/quotes safely; never append onto `name` or `role`!)
    if (currentItem && currentField && !['name', 'role'].includes(currentField) && (PROSE_FIELDS.has(currentField) || typeof currentItem[currentField] === 'string')) {
      currentItem[currentField] = currentItem[currentField]
        ? `${currentItem[currentField]}\n${trimmed}`
        : trimmed;
    }
  }

  // Final whitespace cleanup
  const cleanTree = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(cleanTree); return; }
    normalizeMetadata(node);
    for (const [k, v] of Object.entries(node)) {
      if (k === 'keyDialogues') node[k] = sanitizeKeyDialogues(v);
      else if (typeof v === 'string') node[k] = v.trim();
      else if (Array.isArray(v)) {
        const seenStr = new Set();
        node[k] = v.map(x => {
          if (typeof x === 'string') return x.trim();
          if (x && typeof x === 'object') { cleanTree(x); return x; }
          return x;
        }).filter(x => {
          if (!x) return false;
          if (typeof x === 'string') {
            if (seenStr.has(x)) return false;
            seenStr.add(x);
          }
          return true;
        });
      }
      else if (v && typeof v === 'object') cleanTree(v);
    }
  };
  cleanTree(result);
  for (const row of result.characterUpdates) {
    for (const [key, value] of Object.entries(row.attributes ?? {})) {
      if (typeof value !== 'string' || !/^(?:\{\s*"|\[\s*\{)/u.test(value)) continue;
      let structured;
      try { structured = JSON.parse(value); } catch { continue; }
      const parsed = readAttributes({ [key]: structured }, row);
      if (Object.hasOwn(parsed, key)) row.attributes[key] = parsed[key];
      else delete row.attributes[key];
    }
  }

  if (!matchedSections) {
    // One last attempt to find embedded JSON object inside prose
    const firstBrace = unwrapped.indexOf('{'), lastBrace = unwrapped.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const parsedJson = JSON.parse(unwrapped.slice(firstBrace, lastBrace + 1));
        const normalized = normalizeJsonResult(parsedJson);
        if (normalized) return normalized;
      } catch { /* fall through */ }
    }
    throw new Error('未识别到有效的 YAML 记忆区块（如 事件更新 / 新增事件）');
  }

  return result;
}

export function yamlInlineList(items) {
  const list = [...new Set((Array.isArray(items) ? items : [items]).map(v => String(v ?? '').trim()).filter(Boolean))];
  if (!list.length) return '[]';
  return `[${list.map(s => s.replace(/[\r\n]+/g, ' ').replace(/[\[\]]/g, '')).join(', ')}]`;
}

export function yamlField(key, value, indent = 2, { stripFloors = true } = {}) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    const clean = value.map(v => stripFloors ? stripProvenanceFloors(String(v ?? '')) : String(v ?? '')).filter(Boolean);
    if (!clean.length) return '';
    return `${pad}${key}: ${yamlInlineList(clean)}`;
  }
  const raw = stripFloors ? stripProvenanceFloors(String(value ?? '')) : String(value ?? '').trim();
  if (!raw) return '';
  if (raw.includes('\n') || raw.length > 90) {
    const bodyPad = ' '.repeat(indent + 2);
    return `${pad}${key}: |\n${raw.split('\n').map(line => `${bodyPad}${line}`).join('\n')}`;
  }
  return `${pad}${key}: ${raw}`;
}

/**
 * Render structured Memo 3.0 YAML prompt for chat injection.
 * Strictly omits all floor/batch metadata; calm objective epistemic note only.
 */
export function renderRecallYaml({
  sceneTime = '',
  ambiguities = [],
  hotMicros = [],
  warmMacros = [],
  relationships = [],
  pairHistories = [],
  characterChronicles = [],
  characterVoices = [],
  directives = [],
  diyItems = [],
  characterFacts = [],
  epistemicGuards = [],
  activeThreads = [],
  coldItems = [],
  worldSeeds = [],
  referenceItems = [],
  rawDetailSnippets = [],
  coldDirectoryLines = [],
  externalState = '',
  proseCleanEnabled = true,
} = {}) {
  const blocks = [];
  const metaLines = [
    '记忆说明: 以下只用来核对发生过的事和知情范围，写正文时按原本的文风自然往下写，不用照搬资料里的概括措辞。私密往事和关系变化看「知情」名单，没在名单里的人就当不知情；各人懂不懂某门语言、知不知道某件事也照记录走，标明「公开」的算在场或公开之事。',
  ];
  metaLines.push('人物如今的样子若和最初的角色卡有出入，按最近的经历来写。');
  if (sceneTime) metaLines.push(`当前时间参照: ${stripProvenanceFloors(sceneTime)}`);
  if (ambiguities.length) {
    metaLines.push(`同名待区分: ${ambiguities.map(a => `${a.name}（${(a.owners ?? []).join(' / ')}）`).join('；')}`);
  }
  blocks.push(metaLines.join('\n'));
  if (directives.length) blocks.push('玩家强调:\n' + directives.map(d=>'  - '+d.subject+'：'+JSON.stringify(d.text)).join('\n'));
  if (characterVoices.length) blocks.push('说话习惯:\n' + characterVoices.map(v=>'  - '+v.subject+'（'+v.sceneTag+'）：'+JSON.stringify(stripProvenanceFloors(v.text))).join('\n'));

  if (hotMicros.length || warmMacros.length) {
    const lines = ['近期事件:'];
    if (warmMacros.length) {
      lines.push('  阶段脉络:');
      for (const macro of warmMacros) {
        lines.push(`    - 时间: ${stripProvenanceFloors(macro.time || '近期阶段')}`);
        for (const [k, v] of [['地点', macro.location], ['参与人', macro.participants], ['概况', macro.summary], ['知情人', macro.knownBy?.length ? macro.knownBy : null], ['信息差', macro.infoGap]]) {
          const rendered = yamlField(k, v, 6);
          if (rendered) lines.push(rendered);
        }
        appendQuotes(lines, macro.keyDialogues, 6);
      }
    }
    if (hotMicros.length) {
      lines.push('  核心事件:');
      for (const micro of hotMicros) {
        if (micro.compact) {
          const cast = micro.participants?.join('、');
          const stamp = [micro.time,micro.location,micro.status].filter(value=>value && !/^(?:未说明|此前，具体时间不明|记录时已发生)$/u.test(value)).join('，');
          const steps = (micro.evolutionSteps ?? []).map(step=>String(step).replace(/^"|"$/gu,''));
          const account = [micro.title,micro.body,...steps].filter(Boolean).join('。').replace(/。{2,}/gu,'。');
          const scope = micro.knownBy?.length ? '知情：' + micro.knownBy.join('、') : '';
          const gap = micro.infoGap ? '信息差：' + micro.infoGap : '';
          const detail = [stamp,cast,account,scope,gap].filter(Boolean).join('；');
          lines.push('    - 前情: ' + JSON.stringify(stripProvenanceFloors(detail)));
          appendQuotes(lines, micro.keyDialogues, 6);
          continue;
        }
        lines.push(`    - 标题: ${stripProvenanceFloors(micro.title || '近期事件')}`);
        for (const [k, v] of [
          ['状态', micro.status],
          ['时间', micro.time],
          ['地点', micro.location],
          ['参与人', micro.participants],
          ['涉及人物', micro.subjects],
          ['经过要点', novelEvolutionSteps(micro.evolutionSteps, micro.body)],
          ['经过', micro.body],
          ['关键原话', micro.keyDialogues],
          ['知情人', micro.knownBy?.length ? micro.knownBy : null],
          ['信息差', micro.infoGap],
        ]) {
          if (!v || (Array.isArray(v) && !v.length)) continue;
          if (k === '关键原话') {
            appendQuotes(lines, v, 6);
          } else if (k === '经过要点' && Array.isArray(v)) {
            const cleanList = v.map(q => stripProvenanceFloors(String(q ?? '')).trim()).filter(Boolean);
            if (!cleanList.length) continue;
            lines.push(`      ${k}:`);
            for (const q of cleanList) lines.push(`        - ${q}`);
          } else {
            const rendered = yamlField(k, v, 6);
            if (rendered) lines.push(rendered);
          }
        }
      }
    }
    blocks.push(lines.join('\n'));
  }

  let guardBlock;
  if (relationships.length || pairHistories.length || characterChronicles.length || diyItems.length || characterFacts.length || epistemicGuards.length) {
    const lines = ['人物与关系:'];
    if (relationships.length) {
      lines.push('  关系演变:');
      for (const rel of relationships) {
        lines.push(`    - 双方: ${yamlInlineList(rel.pair.map(stripProvenanceFloors))}`);
        if (rel.chain) {
          const rendered = yamlField('前后经过', rel.chain, 6);
          if (rendered) lines.push(rendered);
        }
        const latest = stripProvenanceFloors(rel.latest);
        const time = stripProvenanceFloors(rel.latestTime);
        const stale = rel.isPreWarm ? '（早先记录，此后未再更新）' : '';
        if (latest) lines.push(yamlField('最新阶段', time ? latest : latest + stale, 6));
        if (time && (rel.isPreWarm || !latest.includes(time))) {
          lines.push(yamlField('记录时间', time + stale, 6));
        }
        if (rel.knownBy?.length) {
          const rendered = yamlField('知情', rel.knownBy, 6);
          if (rendered) lines.push(rendered);
        }
      }
    }
    if (pairHistories.length) {
      lines.push('  共同经历概览:');
      for (const ph of pairHistories) {
        lines.push(`    - 双方: ${yamlInlineList((ph.pair ?? []).map(stripProvenanceFloors))}`);
        const cleanMilestones = (ph.milestones ?? []).map(m => stripProvenanceFloors(String(m ?? '')).trim()).filter(Boolean);
        if (cleanMilestones.length) {
          lines.push('      过往脉络:');
          for (const m of cleanMilestones) lines.push(`        - ${m}`);
        }
      }
    }
    if (characterChronicles.length) {
      const hasParallel = characterChronicles.some(c => c.isParallel);
      lines.push(hasParallel
        ? '  人物经历脉络（各条只代表该人物本人亲历或知情的过往，未挑明前旁人不知情；标明平行线的人物眼下不在主场景）:'
        : '  人物经历脉络（各条只代表该人物本人亲历或知情的过往，未挑明前旁人不知情）:');
      for (const ch of characterChronicles) {
        const name = stripProvenanceFloors(String(ch.subject ?? '')).trim();
        const body = stripProvenanceFloors(String(ch.text ?? '')).trim();
        if (!name || !body) continue;
        const tags = [ch.roleLabel, ch.sceneTag].filter(Boolean).join('｜');
        lines.push(`    - 人物: ${tags ? `${name}（${tags}）` : name}`);
        lines.push('      脉络:');
        for (const item of body.split('\n').filter(Boolean)) lines.push('        - ' + JSON.stringify(item));
      }
    }
    if (diyItems.length) {
      lines.push('  DIY记录:');
      for (const diy of diyItems) {
        lines.push(`    - 对象: ${stripProvenanceFloors(diy.subject || '全局')}`);
        lines.push(`      字段: ${stripProvenanceFloors(diy.label || diy.field)}`);
        const valLine = yamlField('状态', diy.value, 6);
        if (valLine) lines.push(valLine);
        if (diy.knownBy?.length) {
          const kLine = yamlField('知情', diy.knownBy, 6);
          if (kLine) lines.push(kLine);
        }
      }
    }
    if (characterFacts.length) {
      const personBlocks = [];
      for (const person of characterFacts) {
        const factLines = [];
        for (const fact of person.facts ?? []) {
          if (BOGUS_META_ATTR_KEY_RE.test(String(fact?.label ?? '').trim())) continue;
          const cleanVal = cleanStoredFactValue(String(fact?.value ?? ''));
          if (!cleanVal || BOGUS_BLOCK_MARKER_RE.test(cleanVal)) continue;
          if (fact.historical) continue;
          const fLine = yamlField(stripProvenanceFloors(fact.label), cleanVal, 6);
          if (fLine) factLines.push(fLine);
        }
        if (factLines.length) {
          personBlocks.push(`    - 人物: ${stripProvenanceFloors(person.subject)}\n${factLines.join('\n')}`);
        }
      }
      if (personBlocks.length) {
        lines.push('  人物近况:');
        lines.push(...personBlocks);
      }
    }
    const past = historicalFacts(characterFacts, { stripFloors: true });
    if (past) lines.push(past);
    if (epistemicGuards.length) {
      lines.push('  在场人物未知事项:');
      guardBlock = blocks.length;
    }
    blocks.push(lines.join('\n'));
  }

  if (activeThreads.length) {
    const lines = ['未了事项:'];
    for (const thread of activeThreads) {
      const cleanTitle = stripProvenanceFloors(thread.title);
      const cleanOrigin = stripProvenanceFloors(thread.origin || '');
      const cleanProgress = stripProvenanceFloors(thread.progress || '');
      const cleanContent = stripProvenanceFloors(thread.content || '');
      if(thread.compact){
        const known=(thread.knownBy??[]).join('、')||'未明';
        const brief=cleanContent.startsWith(cleanTitle)?cleanContent:[cleanTitle,cleanContent].filter(Boolean).join(' · ');
        lines.push('  - '+JSON.stringify(brief+'（知情：'+known+'）'));
        continue;
      }
      const hasSplit = Boolean(cleanOrigin && cleanProgress && cleanOrigin !== cleanProgress);
      const titlePrefix = cleanTitle.replace(/…$/u, '');
      const redundantContent = !hasSplit && cleanContent && titlePrefix.length >= 12 && (cleanContent === cleanTitle || cleanContent.startsWith(titlePrefix));
      lines.push(`  - 标题: ${redundantContent ? cleanContent : cleanTitle}`);
      const rows = hasSplit
        ? [
            ['状态', thread.status],
            ['相关人', thread.participants],
            ['原始约定', cleanOrigin],
            ['过往进展', thread.history],
            ['最新动向', cleanProgress],
            ['知情', thread.knownBy?.length ? thread.knownBy : null],
          ]
        : [
            ['状态', thread.status],
            ['相关人', thread.participants],
            ['内容', redundantContent ? '' : cleanContent],
            ['知情', thread.knownBy?.length ? thread.knownBy : null],
          ];
      for (const [k, v] of rows) {
        const rendered = yamlField(k, v, 4);
        if (rendered) lines.push(rendered);
      }
    }
    blocks.push(lines.join('\n'));
  }

  if (coldItems.length) {
    const lines = ['早先相关事件:'];
    for (const item of coldItems) {
      lines.push(`  - 标题: ${stripProvenanceFloors(item.title || '历史事件')}`);
      for (const [k, v] of [
        ['状态', item.status],
        ['时间', item.time],
        ['地点', item.location],
        ['参与人', item.participants],
        ['涉及人物', item.subjects],
        ['经过要点', novelEvolutionSteps(item.evolutionSteps, item.body)],
        ['经过', item.body],
        ['关键原话', item.keyDialogues],
        ['知情人', item.knownBy?.length ? item.knownBy : null],
        ['信息差', item.infoGap],
      ]) {
        if (!v || (Array.isArray(v) && !v.length)) continue;
        if (k === '关键原话') {
          appendQuotes(lines, v, 4);
        } else if (k === '经过要点' && Array.isArray(v)) {
          const cleanList = v.map(q => stripProvenanceFloors(String(q ?? '')).trim()).filter(Boolean);
          if (!cleanList.length) continue;
          lines.push('    经过要点:');
          for (const q of cleanList) lines.push(`      - ${q}`);
        } else {
          const rendered = yamlField(k, v, 4);
          if (rendered) lines.push(rendered);
        }
      }
    }
    blocks.push(lines.join('\n'));
  }

  if (worldSeeds.length) {
    const lines = ['场外世界动向（以下人物当前不在场。契机合适时可顺势写出场外动向或传讯，也可安排入场，眼下气氛正紧就先不切入。没当面挑明的事，在场角色并不知情）:'];
    for (const seed of worldSeeds) {
      lines.push(`  - 关联人物: ${yamlInlineList((seed.actors ?? []).map(stripProvenanceFloors))}`);
      const hook = stripProvenanceFloors(String(seed.hook ?? '').trim());
      if (hook) lines.push(yamlField('触发契机', hook, 4));
      const detail = stripProvenanceFloors(String(seed.detail ?? '').trim());
      if (detail) lines.push(yamlField('过往线索与动向', detail, 4));
    }
    blocks.push(lines.join('\n'));
  }

  if(referenceItems.length){
    const lines=['资料参考（不是已发生的事件，不代表角色知情）:'];
    for(const x of referenceItems)lines.push('  - '+JSON.stringify({来源:x.name,摘录:x.body}));
    blocks.push(lines.join('\n'));
  }
  if (rawDetailSnippets.length) {
    const lines = ['往期原文片段（仅作事实核对，角色是否知情仍按上方知情名单为准）:'];
    for (const snip of rawDetailSnippets) {
      const cleanText = stripProvenanceFloors(String(snip?.text ?? '')).trim();
      if (!cleanText) continue;
      const term = stripProvenanceFloors(String(snip?.term ?? '')).trim();
      lines.push(`  - ${term ? `[${term}] ` : ''}${cleanText}`);
    }
    if (lines.length > 1) blocks.push(lines.join('\n'));
  }

  if (coldDirectoryLines.length) {
    const cleanLines = coldDirectoryLines
      .map(line => stripProvenanceFloors(String(line ?? '')).trim())
      .filter(Boolean);
    if (cleanLines.length) {
      const lines = ['早先事件简目:'];
      for (const line of cleanLines) {
        lines.push(`  - ${line}`);
      }
      blocks.push(lines.join('\n'));
    }
  }

  if (externalState) {
    blocks.push(`当前状态参照: ${stripProvenanceFloors(externalState)}`);
  }

  if (epistemicGuards.length) {
    const guards = epistemicGuards.map(g => stripProvenanceFloors(g.text));
    const rendered = [...blocks, ...guards].join('\n').replace(/\s+/gu, ' ');
    const seen = new Set();
    for (const [i, g] of epistemicGuards.entries()) {
      const proof = stripProvenanceFloors(g.clue?.proof).replace(/\s+/gu, ' ');
      const append = proof && !seen.has(proof) && !rendered.includes(proof);
      blocks[guardBlock] += `\n    - ${guards[i]}${append ? `（其已知表象：${proof}）` : ''}`;
      if (append) seen.add(proof);
    }
  }
  const rawOutput = blocks.filter(Boolean).join('\n\n');
  return cleanMemo2RenderedBlock(rawOutput, { enabled: proseCleanEnabled !== false });
}

/**
 * Compact YAML snapshot fed back to the summary LLM so it knows which active
 * threads closed, how relationships evolved, and what DIY fields hold now.
 */
export function renderSummaryStateSnapshot({
  existingEvents = [],
  recentMacros = [],
  historicalDirectory = [],
  activeThreads = [],
  relationships = [],
  existingCharacterFacts = [],
  existingChronicles = [],
  diyStates = [],
  diyDefinitions = [],
} = {}) {
  const parts = [];
  if (existingEvents.length) {
    const lines = ['已有事件:'];
    for (const ev of existingEvents) {
      if (ev.compact) {
        lines.push('  - {编号: ' + ev.code + ', 标题: ' + JSON.stringify(ev.title) + '}');
        continue;
      }
      lines.push(`  - 编号: ${ev.code}`);
      lines.push(`    标题: ${ev.title}`);
      if (ev.status) lines.push(`    状态: ${ev.status}`);
      if (ev.time) lines.push(`    时间: ${ev.time}`);
      if (ev.participants?.length) lines.push(`    参与人: ${yamlInlineList(ev.participants)}`);
      if (ev.subjects?.length) lines.push(`    涉及人物: ${yamlInlineList(ev.subjects)}`);
      if (ev.knownBy?.length) lines.push(`    知情人: ${yamlInlineList(ev.knownBy)}`);
      if (ev.summary) {
        const sLine = yamlField('现状概要', ev.summary, 4, { stripFloors: false });
        if (sLine) lines.push(sLine);
      }
    }
    parts.push(lines.join('\n'));
  }
  if (recentMacros.length && !existingEvents.length) {
    const lines = ['前情提要:'];
    for (const m of recentMacros) {
      lines.push(`  - 时间: ${m.time || '前一批次'}`);
      const sLine = yamlField('要点', m.summary, 4, { stripFloors: false });
      if (sLine) lines.push(sLine);
    }
    parts.push(lines.join('\n'));
  }
  if (historicalDirectory.length) {
    const lines = ['历史事件速查（供核对跨百楼呼应）:'];
    for (const row of historicalDirectory) {
      lines.push(`  - ${String(row ?? '').trim()}`);
    }
    parts.push(lines.join('\n'));
  }
  if (activeThreads.length) {
    const lines = ['当前进行中长期伏笔:'];
    let watching = false;
    for (const t of activeThreads) {
      if (t.compact) {
        if (!watching) lines.push('待留意的伏笔（编号 | 标题 | 相关人 | 当初的约定或触发条件 | thread_id）:');
        watching = true;
        const tid = validThreadId(t.thread_id);
        const head = t.code || tid;
        const actors = Array.isArray(t.participants) ? t.participants.filter(Boolean).join('、') : '';
        const trig = String(t.trigger ?? '').replace(/\s+/gu, ' ').trim().slice(0, 96);
        lines.push('  - ' + [head, t.title, actors, trig, tid && tid !== head ? tid : ''].filter(Boolean).join(' | '));
        continue;
      }
      if (t.code) lines.push(`  - 编号: ${t.code}`);
      lines.push(`${t.code ? '    ' : '  - '}标题: ${t.title}`);
      if (t.knownBy?.length) lines.push("    知情人: " + yamlInlineList(t.knownBy));
      if (validThreadId(t.thread_id)) lines.push('    thread_id: ' + t.thread_id);
      if (Number.isSafeInteger(t.epoch) && t.epoch > 0) lines.push('    epoch: ' + t.epoch);
      if (validThreadId(t.prev_ref)) lines.push('    prev_ref: ' + t.prev_ref);
      lines.push(`    状态: ${t.status || '进行中'}`);
      if (t.participants?.length) lines.push(`    相关人: ${yamlInlineList(t.participants)}`);
      if (t.record?.mutable_progress?.next_trigger) lines.push(yamlField('触发条件',t.record.mutable_progress.next_trigger,4,{stripFloors:false}));
      if (t.origin && t.progress && t.origin !== t.progress) {
        const oLine = yamlField('原始约定', t.origin, 4, { stripFloors: false });
        const pLine = yamlField('最新动向', t.progress, 4, { stripFloors: false });
        if (oLine) lines.push(oLine);
        if (t.history) lines.push(yamlField('过往进展', t.history, 4, { stripFloors: false }));
        if (pLine) lines.push(pLine);
      } else {
        const cLine = yamlField('内容', t.content, 4, { stripFloors: false });
        if (cLine) lines.push(cLine);
      }
    }
    parts.push(lines.join('\n'));
  }
  if (relationships.length) {
    const lines = ['相关人物既有关系脉络:'];
    for (const r of relationships) {
      lines.push(`  - 双方: ${yamlInlineList(r.pair)}`);
      const cLine = yamlField('演进', r.chain, 4, { stripFloors: false });
      if (cLine) lines.push(cLine);
    }
    parts.push(lines.join('\n'));
  }
  if (existingCharacterFacts.length) {
    const lines = ['既有主要人物属性（更新同一属性时请沿用原字段名覆盖）:'];
    for (const p of existingCharacterFacts) {
      const attrLines = [];
      for (const f of p.facts ?? []) {
        if (f.historical || BOGUS_META_ATTR_KEY_RE.test(String(f?.label ?? '').trim())) continue;
        const cleanVal = cleanStoredFactValue(String(f?.value ?? ''));
        if (!cleanVal) continue;
        const fLine = yamlField(f.label, cleanVal, 6, { stripFloors: false });
        if (fLine) attrLines.push(fLine);
      }
      if (!attrLines.length) continue;
      lines.push(`  - 姓名: ${String(p.subject ?? '').split('\n')[0].trim()}`);
      if (p.roleLabel) lines.push(`    定位: ${p.roleLabel}`);
      lines.push('    属性:');
      lines.push(...attrLines);
    }
    if (lines.length > 1) parts.push(lines.join('\n'));
  }
  if (existingChronicles.length) {
    const lines = ['既有主要人物经历脉络（有新进展只写追加经历，尚无脉络时请从早到晚写出经历脉络）:'];
    for (const ch of existingChronicles) {
      lines.push(`  - 姓名: ${String(ch.subject ?? '').split('\n')[0].trim()}`);
      if (ch.roleHint) lines.push(`    定位与篇幅参考: ${ch.roleHint}`);
      if (ch.voice) lines.push(yamlField('说话习惯', ch.voice, 4, { stripFloors: false }));
      if (ch.chronicle) {
        lines.push('    现有经历脉络:');
        for (const item of String(ch.chronicle).split('\n').filter(Boolean)) lines.push('      - ' + JSON.stringify(item));
      }
      if (ch.pendingUpdates?.length) {
        lines.push('    待并入的过往要点与已结伏笔:');
        for (const item of ch.pendingUpdates) {
          const clean = String(item ?? '').replace(/\s+/gu, ' ').trim();
          if (clean) lines.push(`      - ${clean}`);
        }
      }
    }
    parts.push(lines.join('\n'));
  }
  if (diyStates.length) {
    const lines = ['既有DIY字段状态:'];
    for (const d of diyStates) {
      lines.push(`  - 区块: ${d.module}`);
      lines.push(`    对象: ${d.subject || '全局'}`);
      lines.push(`    字段: ${d.field}`);
      lines.push(`    更新方式: ${d.updateModeLabel}`);
      const vLine = yamlField('当前值', d.value, 4, { stripFloors: false });
      if (vLine) lines.push(vLine);
    }
    parts.push(lines.join('\n'));
  }
  if (diyDefinitions.length) {
    const lines = ['已启用的DIY固定字段定义:'];
    for (const def of diyDefinitions) {
      lines.push(`  - 区块: ${def.moduleName}`);
      lines.push(`    归属: ${def.scope === 'global' ? '全局' : (def.subject || '对应人物')}`);
      lines.push(`    更新方式: ${def.updateModeLabel}`);
      if (def.description) {
        const dLine = yamlField('说明', def.description, 4, { stripFloors: false });
        if (dLine) lines.push(dLine);
      }
      lines.push(`    字段列表: ${yamlInlineList(def.fields.map(f => f.label))}`);
    }
    parts.push(lines.join('\n'));
  }
  return parts.join('\n\n') || '当前暂无前序长期状态，按本批正文直接建立。';
}

function memo2StructureError(yamlReason = 'incomplete_yaml') {
  const error = new SummaryResponseError('incomplete_yaml', { stage: 'parse_content', reason: 'output_truncated', yamlReason });
  error.code = 'MODEL_OUTPUT_TRUNCATED';
  throw error;
}

function closedMemo2Scalar(value, requireWholeContainer = false) {
  if (!/^[\[{'"]/.test(value)) return true;
  const isContainer = value[0] === '[' || value[0] === '{';
  const stack = [];
  let quote = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i++; continue; }
      if (c !== quote) continue;
      if (c === "'" && value[i + 1] === "'") { i++; continue; }
      quote = '';
      // Unquoted prose that happens to start with a quoted term (e.g. "遗迹"之谜)
      // is valid once the opening quote closes cleanly.
      if (!isContainer && !stack.length) return true;
    } else if ((c === "'" || c === '"') && (!i || /[\s[:,{]/.test(value[i - 1]))) quote = c;
    else if (c === '[' || c === '{') stack.push(c === '[' ? ']' : '}');
    else if ((c === ']' || c === '}') && stack.pop() !== c) return false;
    if (isContainer && requireWholeContainer && !quote && !stack.length) return /^\s*(?:#.*)?$/.test(value.slice(i + 1));
  }
  return !quote && !stack.length;
}

function completeMemo2Text(input) {
  const fail = memo2StructureError;
  let text = String(input ?? '').replace(/\r\n?/g, '\n').trim();
  const openFence = /(?:^|\n)([~\x60]{3,})(?:ya?ml|json)?[ \t]*\n/i.exec(text);
  if (openFence) {
    const startIdx = openFence.index + openFence[0].length;
    const afterOpen = text.slice(startIdx);
    const closeRe = new RegExp('(^|\n)' + openFence[1].replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&') + '[ \t]*(?=\n|$)', 'g');
    let lastClose = null;
    for (const m of afterOpen.matchAll(closeRe)) lastClose = m;
    if (!lastClose) fail('unclosed_fence');
    text = afterOpen.slice(0, lastClose.index + (lastClose[1] ? lastClose[1].length : 0));
  }
  if (!text.trim() || /^(?:\x60{3,}|~{3,})/m.test(text)) fail('dangling_fence');
  let section, row, rowIndent, pending, literal, dialogue, listIndent, lastField, lastDepth;
  const finish = () => {
    if (dialogue && !dialogue.text) fail();
    dialogue = null;
    if (!row) return;
    const has = (...names) => names.some(k => row.has(k));
    if (['eventUpdates','microSummaries'].includes(section) &&
        (!has('title','targetEvent') || !has('body'))) fail();
    if (['eventUpdates','microSummaries'].includes(section) &&
        has('status') && has('salience') && has('thread_ids') && !has('floors')) fail();
    if (section === 'characterUpdates' && (!has('name') || !has('attributes','personaShift','innerLife','keyDialogues','chronicle','chronicleAppend','voice','role','op','item_id','holder','kind'))) fail();
    if (section === 'relationshipShifts' && (!has('pair') || !has('change','stage'))) fail();
    if (section === 'longThreads' && (!has('title','targetThread','thread_id','prev_ref') || (!has('immutable_anchor','mutable_progress','content') && !(has('status','op') && has('floors'))))) fail();
    if (section === 'diyUpdates' && !has('value')) fail();
    if (section === 'macroSummary' && !has('summary')) fail();
    row = null;
  };
  if (text.startsWith('{')) {
    let obj;
    try { obj = JSON.parse(text); } catch { fail(); }
    const result = normalizeJsonResult(obj);
    if (!result) fail();
    for (const [name, rows] of Object.entries(result)) {
      if (!SECTION_FIELD_ALIASES[name] || !rows) continue;
      section = name;
      for (const item of Array.isArray(rows) ? rows : [rows]) {
        row = new Set(Object.keys(item).filter(key => String(item[key] ?? '').trim()));
        finish();
      }
    }
    return text;
  }
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    if (!line) continue;
    const indent = raw.length - raw.trimStart().length;
    if (literal != null) {
      if (indent > literal) { pending = null; continue; }
      literal = null;
    }
    if (/^#|^(?:---|\.\.\.)$/.test(line)) continue;
    const dash = /^-(?:\s|$)/.test(line);
    if (pending && indent <= pending.indent && !(dash && pending.list && indent === pending.indent)) fail();
    pending = null;
    if (dash) line = line.slice(1).trimStart();
    if (!line) fail();
    const kv = splitKeyVal(line);
    const top = !dash && !indent && kv && TOP_SECTION_ALIASES.get(kv.key);
    if (top) {
      finish();
      section = top;
      rowIndent = null;
      listIndent = null;
      if (section === 'macroSummary') row = new Set();
    } else if (dash && (rowIndent == null || indent <= rowIndent) && !['macroSummary'].includes(section)) {
      finish();
      row = new Set();
      rowIndent = indent;
      listIndent = null;
    }
    if (!section) fail();
    const depth = indent + (dash ? 2 : 0);
    if (dialogue && (indent < dialogue.indent || (dash && indent === dialogue.indent))) {
      if (!dialogue.text) fail();
      dialogue = null;
    }
    if (!top && lastField === 'keyDialogues' && dash && indent > listIndent && kv && DIALOGUE_SUBFIELD_ALIASES.has(kv.key)) {
      dialogue = { indent, text: false };
    }
    const key = kv && (dialogue ? DIALOGUE_SUBFIELD_ALIASES : SECTION_FIELD_ALIASES[section])?.get(kv.key);
    if (!top && key && !dialogue) {
      row?.add(key);
      lastField = key;
      lastDepth = depth;
      listIndent = LIST_FIELDS.has(key) ? depth : null;
    }
    if (dialogue && key === 'text') dialogue.text = true;
    const val = kv ? kv.val : line;
    if (!kv && !dash && !(depth > lastDepth && ['body','summary','content','immutable_anchor','mutable_progress','text','infoGap','personaShift','innerLife','voice','chronicle','chronicleAppend','change','title','context','value','attributes','stage'].includes(lastField))) fail('unexpected_continuation');
    if (!val || /^#(?:\s|$)/.test(val) || BLOCK_HEADER.test(val)) {
      const isLiteralHeader = BLOCK_HEADER.test(val);
      const mustHaveValue = isLiteralHeader || ['body','title','text','summary','name','targetEvent','targetThread','pair','immutable_anchor','mutable_progress','content'].includes(key);
      if (!isLiteralHeader && !mustHaveValue) continue;
      pending = { indent: depth, list: Boolean(top || LIST_FIELDS.has(key)) };
      if (isLiteralHeader) literal = depth;
    } else if (!closedMemo2Scalar(val, LIST_FIELDS.has(key))) fail('unclosed_scalar');
    else if (key === 'floors' && /[-,~、，]\s*$/.test(val)) fail();
    else if (['body','title','text','summary','name','targetEvent','targetThread'].includes(key) && /^(?:""|'')$/.test(val)) fail();
  }
  if (pending || !section) fail();
  finish();
  return text;
}

export function parseCompleteMemo2Yaml(input) {
  const parsed = parseMemo2Yaml(completeMemo2Text(input));
  return parsed;
}
