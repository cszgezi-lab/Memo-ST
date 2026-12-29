/**
 * Memo 3.0 Zero-API Raw Floor Detail Sniper (`原文细节补录`).
 *
 * Bridges summary compression loss for legacy & long-running chats WITHOUT
 * re-summarizing old batches or running slow 10s+ external models.
 *
 */

import { sha256 } from './utils.js';
import { foldName } from './persona-identity.js';
import { dictionaryQuery, isScenePerson } from './product-dictionary.js';
import { stripSceneHud } from './product-recall-packing.js';
import { extractCleanNarrativeText, stripNonStoryRpgBlocks } from './memo2-summary.js';
import { stripProvenanceFloors } from './memo2-yaml.js';

const BOOK_OR_QUOTE_RE = /《([^《》\r\n]{2,18})》|【([^【】\r\n]{2,16})】|「([^「」\r\n]{2,14})」|『([^『』\r\n]{2,14})』|“([^“”\r\n]{2,14})”/gu;

// Universal high-frequency Chinese conversational words (100% genre-agnostic, zero card terms)
const SNIPER_STOP_WORDS = new Set([
  '关注', '修炼', '一边', '最新', '查看', '提醒', '等待', '观察',
  '询问', '搜索', '打听', '查询', '收集', '了解', '看看', '选择',
  '打开', '进行', '返回', '回答', '现场', '打算', '留意', '观看',
  '什么', '怎么', '怎样', '如何', '为什么', '为何', '现在', '刚才', '刚刚', '一下', '这个', '那个', '这些', '那些',
  '我们', '你们', '他们', '她们', '自己', '这里', '那里', '那边', '这边', '事情', '问题', '情况', '东西', '地方', '时候',
  '继续', '然后', '接着', '已经', '还是', '就是', '不是', '可以', '应该', '知道', '觉得', '以为', '看到', '听到', '听见',
  '回来', '回去', '过来', '过去', '之后', '之前', '以后', '以前', '后来', '目前', '开始', '结束', '说话', '说道', '起来', '下来',
  '出来', '进去', '一起', '没有', '不要', '不能', '不用', '不会', '可能', '那么', '这么', '所以', '因为', '但是', '不过',
  '如果', '虽然', '而且', '或者', '还有', '只是', '一直', '原来', '其实', '真的', '确实', '终于', '对了', '别让', '千万',
  '到底', '究竟', '说起', '提到', '区别', '一回事', '怎么回事', '那件', '件事', '一点', '多少', '随便', '记得', '记不记得',
  '今天', '昨天', '明天', '早上', '中午', '晚上', '昨晚', '今晚', '刚才', '上次', '下次', '以前', '当初', '当年', '那次',
  '准备', '决定', '离开', '看看', '突然', '原本', '果然', '慢慢', '轻轻', '微微', '渐渐', '低声', '轻声', '开口', '问道', '笑道',
  '点头', '摇头', '转身', '起身', '坐下', '抬头', '低头', '看着', '望着', '发现', '感觉', '希望', '担心', '害怕', '高兴', '开心',
  '难过', '生气', '满意', '同意', '拒绝', '答应', '感谢', '抱歉', '小心', '注意', '重要', '特别', '普通', '简单', '复杂', '奇怪',
  '熟悉', '陌生', '安静', '热闹', '天气', '时间', '世界', '身体', '眼睛', '声音', '笑容', '表情', '心情', '记忆', '故事', '消息',
  '计划', '办法', '原因', '结果', '条件', '机会', '代价', '危险', '安全', '秘密', '真相', '朋友', '家人', '帮我', '告诉我', '问一下',
  '剧情', '时间线', '人物', '重心', '原作', '设定', '主线', '发展', '回忆', '忘记', '忘了', '想起', '想到', '送你', '给你', '说过',
]);

// Incremental per-chat cleaned-floor LRU cache (max 3 chats in RAM)
const CLEAN_CHAT_LRU = new Map();
const MAX_CACHED_CHATS = 3;

function rawTextOfMsg(msg) {
  if (!msg || typeof msg !== 'object') return '';
  return String(msg.mes ?? msg.text ?? msg.content ?? '');
}

function isSystemMsg(msg) {
  if (!msg || typeof msg !== 'object') return true;
  return msg.is_system === true || msg.is_system === 'true' || msg.role === 'system' || msg.is_hidden === true || msg.hidden === true;
}

function getCleanChatEntries(liveChat, {
  scopeKey = 'default',
  narrativeExtraction = '',
  autoStripRpgBlocks = true,
  stripBilingual = true,
  excludedTags = [],
} = {}) {
  if (!Array.isArray(liveChat) || !liveChat.length) return [];
  const tagHash = narrativeExtraction ? sha256(narrativeExtraction).slice(0, 12) : '0';
  const cacheKey = String(stripBilingual) + `${scopeKey}|${tagHash}|${autoStripRpgBlocks ? 1 : 0}|${excludedTags.join(',')}`;
  let bucket = CLEAN_CHAT_LRU.get(cacheKey);
  if (!bucket) {
    bucket = { rows: [] };
    CLEAN_CHAT_LRU.set(cacheKey, bucket);
    if (CLEAN_CHAT_LRU.size > MAX_CACHED_CHATS) {
      CLEAN_CHAT_LRU.delete(CLEAN_CHAT_LRU.keys().next().value);
    }
  } else {
    // Refresh LRU recency
    CLEAN_CHAT_LRU.delete(cacheKey);
    CLEAN_CHAT_LRU.set(cacheKey, bucket);
  }

  const rows = bucket.rows;
  if (rows.length > liveChat.length) rows.length = liveChat.length;

  for (let i = 0; i < liveChat.length; i++) {
    const msg = liveChat[i];
    const prev = rows[i];
    if (isSystemMsg(msg)) {
      if (prev) prev.visible = false;
      continue;
    }
    const raw = rawTextOfMsg(msg);
    const isUser = Boolean(msg.is_user || msg.role === 'user');
    const speaker = String(msg.name ?? msg.speaker ?? (isUser ? '玩家' : '剧情')).trim().slice(0, 24);
    const sourceId = msg.sourceId ?? msg.id ?? msg.message_id;
    const swipe = msg.swipe_id ?? msg.swipeId;
    if (prev && prev.fp === raw) {
      prev.visible = true;
      prev.speaker = speaker;
      prev.isUser = isUser;
      prev.role = msg.role;
      prev.sourceId = sourceId;
      prev.swipe = swipe;
      continue;
    }

    const cleaned = extractCleanNarrativeText(
      { id: msg.id ?? `raw-${i}`, index: i, text: raw },
      { narrativeExtraction, autoStripRpgBlocks, excludedTags, stripBilingual },
    );
    const clean = stripProvenanceFloors(stripSceneHud(cleaned))
      .replace(/【平行线剧情】/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    rows[i] = {
      fp: raw, floor: i, visible: true, speaker, isUser, role: msg.role, sourceId, swipe,
      clean: clean.length >= 4 ? clean : '',
      folded: clean.length >= 4 ? foldName(clean) : '',
    };
  }
  return rows;
}

/**
 * Extract a tight, sentence-aligned snippet (`<= maxLen` chars) around the first
 * match of `termFold` inside `entry.clean`.
 */
function extractTightSnippet(entry, termFold, maxLen = 175) {
  const clean = entry.clean;
  const folded = entry.folded;
  const hitAt = folded.indexOf(termFold);
  if (hitAt < 0) return '';

  // Map folded offset approximately to clean text (identical length for standard CJK/ASCII)
  const center = Math.min(clean.length - 1, hitAt);
  const half = Math.floor(maxLen / 2);
  let start = Math.max(0, center - half);
  let end = Math.min(clean.length, start + maxLen);
  if (end - start < maxLen && start > 0) start = Math.max(0, end - maxLen);

  // Snap start forward to sentence boundary if nearby (without crossing the matched term!)
  if (start > 0) {
    const leadSlice = clean.slice(start, Math.max(start, center - 6));
    const boundary = leadSlice.search(/[。！？；\n]/u);
    if (boundary >= 0 && boundary <= 42) {
      start += boundary + 1;
    }
  }
  // Snap end backward to sentence boundary if nearby (without clipping the matched term!)
  const termEnd = Math.min(clean.length, center + termFold.length + 6);
  if (end < clean.length) {
    const tailSlice = clean.slice(termEnd, end);
    const lastPunc = Math.max(tailSlice.lastIndexOf('。'), tailSlice.lastIndexOf('！'), tailSlice.lastIndexOf('？'), tailSlice.lastIndexOf('；'));
    if (lastPunc >= 0 && tailSlice.length - lastPunc <= 48) {
      end = termEnd + lastPunc + 1;
    }
  }

  let body = clean.slice(start, end).trim();
  if (start > 0 && !/^[“「『]/.test(body)) body = `…${body}`;
  if (end < clean.length && !/[。！？…”」』]$/.test(body)) body = `${body}…`;
  if (body.length > maxLen) body = `${body.slice(0, maxLen - 1).trimEnd()}…`;
  return stripProvenanceFloors(body);
}

/**
 * Extract rare, memory-missing concrete candidate terms strictly from `focusQuery`.
 */
function extractCandidateSniperTerms(cleanQuery, {
  lexicon = null,
  recalledFold = '',
  recalledCoverage = null,
  stageMatchers = [],
  blockedNames = new Set(),
  getSearchableRows,
} = {}) {
  const raw = String(cleanQuery ?? '').trim();
  if (!raw || raw.length < 2) return [];

  const candidates = new Map();
  const rawFold = foldName(raw);
  const entries = (lexicon?.entries ?? []).filter(e => !e.disabled);
  const mentions = new Map();
  for (const entry of entries) {
    for (const term of [entry.name, ...(entry.aliases ?? [])]) {
      const k = foldName(term);
      if (!k || !rawFold.includes(k)) continue;
      const owners = mentions.get(k) ?? new Set();
      owners.add(entry);
      mentions.set(k, owners);
    }
  }
  const hasCoverageList = Array.isArray(recalledCoverage) && recalledCoverage.length > 0;
  const maxCoveredWitnesses = forms => {
    if (!hasCoverageList) return recalledFold && forms.some(k => k && recalledFold.includes(k)) ? Infinity : -1;
    let best = -1;
    for (const item of recalledCoverage) {
      if (item?.text && forms.some(k => k && item.text.includes(k))) {
        if ((item.witnesses ?? 0) > best) best = item.witnesses ?? 0;
      }
    }
    return best;
  };
  const register = (display, priority, explicit = false) => {
    const clean = String(display ?? '').trim();
    const folded = foldName(clean);
    const len = [...folded].length;
    if (len < 2 || len > 18 || !rawFold.includes(folded) || !/\p{L}/u.test(folded)) return;
    const matches = mentions.get(folded);
    if (matches?.size > 1 || (!explicit && !matches?.size)) return;
    const entry = matches?.values().next().value;
    if (entry?.ambiguous?.some(a => foldName(a) === folded)) return;
    if (entry?.kind === '人物' && !isScenePerson(entry)) return;
    const allowWitnessedTerm = entry?.kind === '术语' && !entry.manual && !explicit && stageMatchers.length >= 2;
    if (entry?.kind === '术语' && !entry.manual && !explicit && !allowWitnessedTerm) return;
    const forms = entry ? [entry.name, ...(entry.aliases ?? [])].map(foldName) : [folded];
    if (forms.some(k => blockedNames.has(k))) return;
    if (SNIPER_STOP_WORDS.has(folded) || SNIPER_STOP_WORDS.has(foldName(entry?.name))) return;
    const coveredWitnesses = maxCoveredWitnesses(forms);
    if (coveredWitnesses >= 0 && (stageMatchers.length < 2 || coveredWitnesses >= stageMatchers.length)) return;
    if (allowWitnessedTerm && coveredWitnesses < 0 && stageMatchers.length < 2) return;
    const prev = candidates.get(folded);
    if (!prev || priority > prev.priority) {
      candidates.set(folded, { display: clean, folded, priority, forms, coveredWitnesses, allowWitnessedTerm });
    }
  };
  for (const m of raw.matchAll(BOOK_OR_QUOTE_RE)) {
    register(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5], 3, true);
  }
  if (entries.length) {
    const hit = dictionaryQuery(raw, lexicon, { expandTopics: false, entityLimit: 8 });
    for (const term of hit.terms) for (const spelling of term.matched) register(spelling, 2);
  }

  if (!candidates.size) return [];

  // Gate 2 (DF Rarity Ceiling): count historical floor frequency & reject common/noisy terms!
  const searchableRows = getSearchableRows();
  const totalFloors = searchableRows.length;
  const maxAllowedDf = Math.max(1, Math.min(40, Math.floor(totalFloors * 0.05)));
  const countWitnesses = textFold => {
    if (!stageMatchers.length) return 0;
    let count = 0;
    for (const matcher of stageMatchers) {
      if (matcher.forms.some(f => textFold.includes(f))) count++;
    }
    return count;
  };

  const scored = [];
  for (const cand of candidates.values()) {
    const hits = [];
    let df = 0;
    let maxWitnesses = 0;
    for (const row of searchableRows) {
      if (cand.forms.some(k => k && row.folded.includes(k))) df++;
      if (df > maxAllowedDf) break;
      if (row.folded.includes(cand.folded)) {
        const witnesses = countWitnesses(row.folded);
        if (witnesses > maxWitnesses) maxWitnesses = witnesses;
        hits.push({ row, witnesses });
      }
    }
    if (!hits.length || df > maxAllowedDf) continue;
    // If main memory already covers this term (e.g. via an off-stage event), only rescue
    // a historical floor when strictly more currently on-stage witnesses (>= 2) saw it.
    if (cand.coveredWitnesses >= 0 && (maxWitnesses < 2 || maxWitnesses <= cand.coveredWitnesses)) continue;
    if (cand.allowWitnessedTerm && maxWitnesses < 2) continue;
    let penalty = 0;
    if (df === 1) {
      const text = hits[0].row.folded;
      let at = 0, count = 0;
      while (count < 8 && (at = text.indexOf(cand.folded, at)) >= 0) {
        count++;
        at += cand.folded.length;
      }
      penalty = Math.max(0, count - 3);
    }
    scored.push({ ...cand, df, hits, maxWitnesses, penalty, score: cand.priority + (maxWitnesses >= 2 ? maxWitnesses * 2 : 0) - penalty });
  }

  // Deduplicate subsumed sub-terms (if "红绳手链" matched, drop shorter "红绳" / "手链")
  scored.sort((a, b) => [...b.folded].length - [...a.folded].length || b.score - a.score);
  const kept = [];
  for (const item of scored) {
    if (kept.some(k => k.folded.includes(item.folded))) continue;
    kept.push(item);
  }
  return kept.sort((a, b) => Number(b.maxWitnesses >= 2) - Number(a.maxWitnesses >= 2) || b.maxWitnesses - a.maxWitnesses || a.penalty - b.penalty || a.df - b.df || b.score - a.score || a.folded.localeCompare(b.folded)).slice(0, 3);
}

/**
 * Run 0-API Raw Floor Detail Sniper over historical chat floors (`liveChat`) to
 * rescue fine-grained details dropped by summary compression.
 */
export function snipeRawFloorDetails({
  liveChat = null,
  focusQuery = '',
  recalledYamlText = '',
  recalledCoverage = null,
  stagePeople = [],
  lexicon = null,
  activePeople = new Set(),
  casualPeople = new Set(),
  excludedFloors = new Set(),
  scopeKey = 'default',
  narrativeExtraction = '',
  autoStripRpgBlocks = true,
  stripBilingual = true,
  excludedTags = [],
  recentSkipFloors = 12,
  maxSnippets = 1,
  maxSnippetChars = 175,
  maxTotalChars = 420,
} = {}) {
  if (!Array.isArray(liveChat) || liveChat.length <= recentSkipFloors || !(maxSnippets >= 1 && maxTotalChars > 0 && maxSnippetChars > 0)) return [];
  const cleanQuery = stripNonStoryRpgBlocks(stripSceneHud(focusQuery), { stripBilingual }).trim();
  if (!cleanQuery || cleanQuery.length < 2) return [];

  const getSearchableRows = () => {
    const allEntries = getCleanChatEntries(liveChat, {
      scopeKey,
      narrativeExtraction,
      autoStripRpgBlocks, stripBilingual,
      excludedTags,
    });
    const cutoffFloor = Math.max(0, liveChat.length - recentSkipFloors);
    const searchableRows = [];
    for (let i = 0; i < cutoffFloor; i++) {
      const row = allEntries[i];
      if (!row?.visible || !row.clean || excludedFloors.has(row.floor)) continue;
      searchableRows.push(row);
    }
    return searchableRows;
  };

  // Block high-frequency cast names, on-stage active people, and casual off-stage people
  // from triggering raw sniping on their own name alone.
  const blockedNames = new Set([...activePeople, ...casualPeople].map(foldName));
  for (const entry of lexicon?.entries ?? []) {
    if (entry.disabled || entry.kind !== '人物') continue;
    const k = foldName(entry.name);
    if (activePeople.has(k) || casualPeople.has(k)) {
      blockedNames.add(k);
      for (const a of entry.aliases ?? []) if (a.length >= 2) blockedNames.add(foldName(a));
    }
  }

  const stageKeys = new Set([...(stagePeople ?? [])].map(foldName).filter(Boolean));
  const stageMatchers = [];
  if (stageKeys.size) {
    const matchedKeys = new Set();
    for (const entry of lexicon?.entries ?? []) {
      if (entry.disabled || entry.kind !== '人物') continue;
      const k = foldName(entry.name);
      if (!stageKeys.has(k)) continue;
      const forms = [...new Set([entry.name, ...(entry.aliases ?? [])].map(foldName).filter(f => f.length >= 2 && !(entry.ambiguous ?? []).some(a => foldName(a) === f)))];
      if (forms.length) {
        stageMatchers.push({ key: k, forms });
        matchedKeys.add(k);
      }
    }
    for (const k of stageKeys) {
      if (!matchedKeys.has(k) && k.length >= 2) stageMatchers.push({ key: k, forms: [k] });
    }
  }

  const recalledFold = foldName(String(recalledYamlText ?? ''));
  const rareTerms = extractCandidateSniperTerms(cleanQuery, {
    lexicon,
    recalledFold,
    recalledCoverage,
    stageMatchers,
    blockedNames,
    getSearchableRows,
  });
  if (!rareTerms.length) return [];

  for (const term of rareTerms) {
    const needsMoreWitnesses = term.coveredWitnesses >= 0 || term.allowWitnessedTerm;
    let pool;
    if (term.maxWitnesses >= 2 && (needsMoreWitnesses || term.hits.some(h => h.witnesses > term.hits[0].witnesses))) {
      pool = term.hits.filter(h => h.witnesses === term.maxWitnesses && (!needsMoreWitnesses || h.witnesses > term.coveredWitnesses));
    } else {
      const start = term.hits[0].row.floor;
      pool = term.hits.filter(h => h.row.floor - start <= 10);
    }
    const rank = h => h.witnesses * 10 + rareTerms.filter(t => h.row.folded.includes(t.folded)).length * 5 +
      (h.row.isUser ? 0 : 1.5) + Math.min(1.5, h.row.clean.length / 400);
    pool.sort((a, b) => rank(b) - rank(a) || (term.maxWitnesses >= 2 ? b.row.floor - a.row.floor : a.row.floor - b.row.floor));
    const limit = Math.floor(Math.min(175, maxSnippetChars, maxTotalChars - term.display.length - 3));
    if (limit < term.display.length) continue;
    for (const { row } of pool) {
      const text = extractTightSnippet(row, term.folded, limit);
      if (text && text.length <= limit && foldName(text).includes(term.folded)) {
        return [{ term: term.display, termFold: term.folded, floor: row.floor, speaker: row.speaker, text, kind: 'origin', priority: term.score + 3 }];
      }
    }
  }
  return [];
}

/** Clear cached cleaned floors (used on chat switch/dispose or tests). */
export function clearRawSniperCache() {
  CLEAN_CHAT_LRU.clear();
}
