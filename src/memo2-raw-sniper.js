/**
 * Memo 2.0 Zero-API Raw Floor Detail Sniper (`原文细节补录`).
 *
 * Bridges summary compression loss for legacy & long-running chats WITHOUT
 * re-summarizing old batches or running slow 10s+ embedding models.
 *
 * Six Hard Anti-Over-Recall Gates:
 *  1. Memory-Gap Only: skips any term already present in the recalled Memo YAML.
 *  2. DF Rarity Ceiling: rejects terms appearing in > 8% of historical floors (or > 40 floors),
 *     common conversational words, glue particles, casual off-stage names, and on-stage cast.
 *  3. Live-Window Exclusion: skips the most recent ~12 floors already in live chat context.
 *  4. ±10-Floor Temporal Clustering: merges repeated mentions within the same scene into 1 hit.
 *  5. Origin-First + Jaccard Anti-Duplication: prefers the earliest origin cluster and only
 *     adds a 2nd snippet if > 30 floors later (or different term) with < 0.45 text overlap.
 *  6. Strict Volume Ceiling: max 2 snippets, <= 175 chars each, <= 420 chars total (~260 tokens);
 *     0 bytes on ordinary turns where memory already covers the query.
 */

import { sha256 } from './utils.js';
import { foldName } from './persona-identity.js';
import { dictionaryQuery } from './product-dictionary.js';
import { extractCleanNarrativeText, stripNonStoryRpgBlocks } from './memo2-summary.js';
import { stripProvenanceFloors } from './memo2-yaml.js';

const BOOK_OR_QUOTE_RE = /《([^《》\r\n]{2,18})》|「([^「」\r\n]{2,14})」|『([^『』\r\n]{2,14})』|“([^“”\r\n]{2,14})”/gu;

// Pure Chinese grammar glue & structural particles used to split natural phrases into concrete noun spans.
const PHRASE_SPLIT_RE = /[，,。！？；：、\s“”"‘’'「」『』（）()【】\[\]《》<>—\-…·~～!?.,;:\/\\]+|[的了着过得是在有把被给对向从和与跟让叫替于之以而及或但也都被就还又再才只很太最更蛮这那我你他她它谁怎哪么呢吗吧啊呀哦嗯嘛哈别没不]+/gu;
// Leading Chinese numeral / classifier prefixes ("一串红绳手链" -> "红绳手链", "枚桂花酥" -> "桂花酥")
const LEADING_CLASSIFIER_RE = /^(?:[一二两三四五六七八九十百千几多少半每某另]+)?[个件把条串张枚块盘碗杯封本只副双盒瓶份段句场次遍名位座栋间辆艘架支根颗粒朵片瓣幅套批组群堆缕丝抹股阵道声顿番匣盏壶]+/u;

// Universal high-frequency Chinese conversational words (100% genre-agnostic, zero card terms)
const SNIPER_STOP_WORDS = new Set([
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
  return msg.is_system === true || msg.is_system === 'true' || msg.role === 'system';
}

function rawFingerprint(raw) {
  const len = raw.length;
  if (len <= 64) return `${len}:${raw}`;
  const mid = Math.floor(len / 2);
  return `${len}:${raw.slice(0, 24)}|${raw.slice(mid, mid + 16)}|${raw.slice(-24)}`;
}

function getCleanChatEntries(liveChat, {
  scopeKey = 'default',
  narrativeExtraction = '',
  autoStripRpgBlocks = true,
  excludedTags = [],
} = {}) {
  if (!Array.isArray(liveChat) || !liveChat.length) return [];
  const tagHash = narrativeExtraction ? sha256(narrativeExtraction).slice(0, 12) : '0';
  const cacheKey = `${scopeKey}|${tagHash}|${autoStripRpgBlocks ? 1 : 0}|${excludedTags.join(',')}`;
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
    if (isSystemMsg(msg)) {
      rows[i] = null;
      continue;
    }
    const raw = rawTextOfMsg(msg);
    const fp = rawFingerprint(raw);
    const prev = rows[i];
    if (prev && prev.fp === fp) continue;

    const cleaned = extractCleanNarrativeText(
      { id: msg.id ?? `raw-${i}`, index: i, text: raw },
      { narrativeExtraction, autoStripRpgBlocks, excludedTags, stripBilingual: true },
    );
    const clean = stripProvenanceFloors(cleaned)
      .replace(/【平行线剧情】/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || clean.length < 4) {
      rows[i] = { fp, floor: i, speaker: '', isUser: Boolean(msg.is_user || msg.role === 'user'), clean: '', folded: '' };
      continue;
    }
    const speaker = String(msg.name ?? msg.speaker ?? (msg.is_user || msg.role === 'user' ? '玩家' : '剧情')).trim().slice(0, 24);
    rows[i] = {
      fp,
      floor: i,
      speaker,
      isUser: Boolean(msg.is_user || msg.role === 'user'),
      clean,
      folded: foldName(clean),
    };
  }
  return rows;
}

function bigramSet(text) {
  const clean = foldName(String(text ?? '')).replace(/[^\u4e00-\u9fffa-z0-9]/gu, '');
  const set = new Set();
  for (let i = 0; i <= clean.length - 2; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function jaccardSimilarity(a, b) {
  const sa = bigramSet(a);
  const sb = bigramSet(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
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
  blockedNames = new Set(),
  searchableRows = [],
} = {}) {
  const raw = String(cleanQuery ?? '').trim();
  if (!raw || raw.length < 2 || !searchableRows.length) return [];

  const candidates = new Map(); // folded -> { display, priority }
  const register = (display, priority) => {
    const clean = String(display ?? '').trim();
    const folded = foldName(clean);
    const len = [...folded].length;
    if (len < 2 || len > 14) return;
    if (/^\d+$/u.test(folded)) return;
    if (SNIPER_STOP_WORDS.has(folded)) return;
    if (blockedNames.has(folded)) return;
    // Gate 1 (Memory-Gap Gate): if recalled Memo YAML ALREADY contains this exact term -> skip!
    if (recalledFold && recalledFold.includes(folded)) return;
    const prev = candidates.get(folded);
    if (!prev || priority > prev.priority) candidates.set(folded, { display: clean, folded, priority });
  };

  // A. Explicit 《titles》 and short quoted phrases (highest precision!)
  for (const m of raw.matchAll(BOOK_OR_QUOTE_RE)) {
    const inner = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (inner && [...inner].length >= 2 && [...inner].length <= 12) {
      register(inner, 3.0);
    }
  }

  // B. Dictionary entities (prefer non-person items/places/orgs; rare persons allowed if not blocked)
  if (lexicon?.entries?.length) {
    const dictHit = dictionaryQuery(raw, lexicon, { expandTopics: false, entityLimit: 8 });
    for (const term of dictHit.terms ?? []) {
      const entry = lexicon.entries.find(e => !e.disabled && e.name === term.name);
      if (!entry) continue;
      register(entry.name, entry.kind === '人物' ? 1.8 : 2.6);
    }
  }

  // C. Concrete non-glue Chinese noun/object phrases split cleanly from query
  // Mask blocked person names out first so 2-char fragments of protagonist names never become sniper terms!
  let masked = raw;
  for (const bn of [...blockedNames].sort((a, b) => b.length - a.length)) {
    if (bn.length >= 2) masked = masked.split(bn).join(' ');
  }
  for (const sw of [...SNIPER_STOP_WORDS].sort((a, b) => b.length - a.length)) {
    if (masked.includes(sw)) masked = masked.split(sw).join(' ');
  }
  const spans = masked.split(PHRASE_SPLIT_RE).map(s => s.trim()).filter(Boolean);
  for (const rawSpan of spans) {
    const span = rawSpan.replace(LEADING_CLASSIFIER_RE, '').trim() || rawSpan;
    const chars = [...span];
    if (chars.length < 2) continue;
    if (chars.length <= 6) {
      register(span, chars.length >= 3 ? 2.2 : 1.5);
      // If a 4..6-char span still has an unusual 1-char verb/classifier prefix, also register its right-aligned noun core at lower priority
      if (chars.length >= 4) {
        register(chars.slice(1).join(''), 1.85);
      }
    } else {
      // Longer unbroken phrase (e.g. verb+object): take tail 2..4 char concrete noun windows
      for (const n of [4, 3, 2]) {
        const tail = chars.slice(-n).join('');
        register(tail, n >= 3 ? 1.7 : 1.2);
      }
    }
  }

  if (!candidates.size) return [];

  // Gate 2 (DF Rarity Ceiling): count historical floor frequency & reject common/noisy terms!
  const totalFloors = searchableRows.length;
  const maxAllowedDf = Math.min(40, Math.max(8, Math.floor(totalFloors * 0.08)));

  const scored = [];
  for (const cand of candidates.values()) {
    const hits = [];
    for (const row of searchableRows) {
      if (row.folded.includes(cand.folded)) hits.push(row);
    }
    const df = hits.length;
    if (df === 0 || df > maxAllowedDf) continue;
    // Extra strictness for short 2-char non-dictionary terms: require even tighter rarity (<= 5% or <= 18 floors)
    const isShortNonDict = [...cand.folded].length === 2 && cand.priority < 2.0;
    if (isShortNonDict && df > Math.min(18, Math.max(5, Math.floor(totalFloors * 0.05)))) continue;

    const idf = Math.log(1 + totalFloors / (df + 1));
    const score = cand.priority * 2.0 + idf + ([...cand.folded].length >= 3 ? 1.1 : 0);
    scored.push({ ...cand, df, hits, score });
  }

  // Deduplicate subsumed sub-terms (if "红绳手链" matched, drop shorter "红绳" / "手链")
  scored.sort((a, b) => [...b.folded].length - [...a.folded].length || b.score - a.score);
  const kept = [];
  for (const item of scored) {
    if (kept.some(k => k.folded.includes(item.folded))) continue;
    kept.push(item);
  }
  return kept.sort((a, b) => b.score - a.score).slice(0, 3);
}

/**
 * Run 0-API Raw Floor Detail Sniper over historical chat floors (`liveChat`) to
 * rescue fine-grained details dropped by summary compression.
 */
export function snipeRawFloorDetails({
  liveChat = null,
  focusQuery = '',
  recalledYamlText = '',
  lexicon = null,
  activePeople = new Set(),
  casualPeople = new Set(),
  excludedFloors = new Set(),
  scopeKey = 'default',
  narrativeExtraction = '',
  autoStripRpgBlocks = true,
  excludedTags = [],
  recentSkipFloors = 12,
  maxSnippets = 2,
  maxSnippetChars = 175,
  maxTotalChars = 420,
} = {}) {
  if (!Array.isArray(liveChat) || liveChat.length <= recentSkipFloors) return [];
  const cleanQuery = stripNonStoryRpgBlocks(String(focusQuery ?? ''), { stripBilingual: true }).trim();
  if (!cleanQuery || cleanQuery.length < 2) return [];

  const allEntries = getCleanChatEntries(liveChat, {
    scopeKey,
    narrativeExtraction,
    autoStripRpgBlocks,
    excludedTags,
  });
  const cutoffFloor = Math.max(0, liveChat.length - recentSkipFloors);
  const searchableRows = [];
  for (let i = 0; i < cutoffFloor; i++) {
    const row = allEntries[i];
    if (!row || !row.clean || excludedFloors.has(row.floor)) continue;
    searchableRows.push(row);
  }
  if (!searchableRows.length) return [];

  // Block high-frequency cast names, on-stage active people, and casual off-stage people
  // from triggering raw sniping on their own name alone.
  const blockedNames = new Set([...activePeople, ...casualPeople]);
  for (const entry of lexicon?.entries ?? []) {
    if (entry.disabled || entry.kind !== '人物') continue;
    const k = foldName(entry.name);
    if (activePeople.has(k) || casualPeople.has(k)) {
      blockedNames.add(k);
      for (const a of entry.aliases ?? []) if (a.length >= 2) blockedNames.add(foldName(a));
    }
  }

  const recalledFold = foldName(String(recalledYamlText ?? ''));
  const rareTerms = extractCandidateSniperTerms(cleanQuery, {
    lexicon,
    recalledFold,
    blockedNames,
    searchableRows,
  });
  if (!rareTerms.length) return [];

  // Cluster hits per term within ±10 floors, pick the richest representative per cluster
  const clusterGap = 10;
  const candidateSnippets = [];

  for (const term of rareTerms) {
    const clusters = [];
    for (const row of term.hits) {
      const last = clusters.at(-1);
      if (last && row.floor - last.maxFloor <= clusterGap) {
        last.rows.push(row);
        last.maxFloor = row.floor;
      } else {
        clusters.push({ minFloor: row.floor, maxFloor: row.floor, rows: [row] });
      }
    }
    if (!clusters.length) continue;

    // Pick best representative row in a cluster: prefer assistant prose + multi-term co-hit + earliest
    const pickBestRow = cluster => {
      let best = cluster.rows[0];
      let bestScore = -1;
      for (const r of cluster.rows) {
        const coHits = rareTerms.filter(t => r.folded.includes(t.folded)).length;
        const sc = coHits * 5 + (r.isUser ? 0 : 1.5) + Math.min(1.5, r.clean.length / 400);
        if (sc > bestScore) { bestScore = sc; best = r; }
      }
      return best;
    };

    // Always consider the earliest ORIGIN cluster first
    const originRow = pickBestRow(clusters[0]);
    const originText = extractTightSnippet(originRow, term.folded, maxSnippetChars);
    if (originText) {
      candidateSnippets.push({
        term: term.display,
        termFold: term.folded,
        floor: originRow.floor,
        speaker: originRow.speaker,
        text: originText,
        kind: 'origin',
        priority: term.score + 3.0,
      });
    }

    // Consider at most 1 latest follow-up cluster ONLY if > 30 floors later
    if (clusters.length >= 2) {
      const latestCluster = clusters.at(-1);
      if (latestCluster.minFloor - clusters[0].maxFloor > 30) {
        const latestRow = pickBestRow(latestCluster);
        const latestText = extractTightSnippet(latestRow, term.folded, maxSnippetChars);
        if (latestText && jaccardSimilarity(originText, latestText) < 0.45) {
          candidateSnippets.push({
            term: term.display,
            termFold: term.folded,
            floor: latestRow.floor,
            speaker: latestRow.speaker,
            text: latestText,
            kind: 'later',
            priority: term.score,
          });
        }
      }
    }
  }

  candidateSnippets.sort((a, b) => b.priority - a.priority || a.floor - b.floor);

  const chosen = [];
  let totalChars = 0;
  for (const snip of candidateSnippets) {
    if (chosen.length >= maxSnippets) break;
    if (chosen.some(c => Math.abs(c.floor - snip.floor) <= clusterGap)) continue;
    if (chosen.some(c => jaccardSimilarity(c.text, snip.text) >= 0.45)) continue;
    if (totalChars + snip.text.length > maxTotalChars && chosen.length >= 1) continue;
    chosen.push(snip);
    totalChars += snip.text.length;
  }

  return chosen.sort((a, b) => a.floor - b.floor);
}

/** Clear cached cleaned floors (used on chat switch/dispose or tests). */
export function clearRawSniperCache() {
  CLEAN_CHAT_LRU.clear();
}
