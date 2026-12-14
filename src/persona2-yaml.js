/**
 * Memo Persona 2.0 — Tolerant YAML Parser, Canonical Renderer & Non-Destructive Subtree Merger.
 *
 * Aligns 100% with the 3-module character-craft YAML layout:
 *   1. `character_profile` (also accepts `character_info` alias on read)
 *   2. `expression_guide`
 *   3. `canon_analysis` (enabled for T1/T2 roles or canon-adopted cards; omitted for T3)
 * Plus isolated Cabin 2:
 *   4. `target_attitudes` (per-interlocutor demeanor & public_vs_private register; NEVER embedded
 *      inside the invariant Global Cabin YAML so Prefix KV-Cache remains 100% stable across turns).
 */

import { foldName } from './persona-identity.js';
import { clone } from './utils.js';

const BLOCK_SCALAR_RE = /^([|>])([+-])?\s*$/;
const FENCE_RE = /^```(?:ya?ml)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/iu;

function stripWrappers(raw) {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  // Remove leading/trailing HTML comments like <!--dw-final:145:core-->
  text = text.replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/u, '').trim();
  const fenced = FENCE_RE.exec(text);
  if (fenced) text = fenced[1].trim();
  else {
    const inner = /```(?:ya?ml)?\s*\r?\n([\s\S]*?)\r?\n```/iu.exec(text);
    if (inner) text = inner[1].trim();
    else {
      // Handle unclosed truncated fence (e.g. finish_reason=length cut off before closing ```)
      const unclosed = /```(?:ya?ml)?\s*\r?\n([\s\S]*)$/iu.exec(text);
      if (unclosed) text = unclosed[1].trim();
    }
  }
  text = text.replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/u, '').trim();
  return text;
}

function unquoteScalar(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"')
      ? inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      : inner.replace(/''/g, "'");
  }
  return s;
}

function parseInlineArray(raw) {
  const s = String(raw ?? '').trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let buf = '';
  let quote = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote && inner[i - 1] !== '\\') quote = '';
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === ',' || ch === '，' || ch === '、') {
      const val = unquoteScalar(buf);
      if (val) items.push(val);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const tail = unquoteScalar(buf);
  if (tail) items.push(tail);
  return items;
}

/**
 * Split a YAML mapping line `key: value` safely without splitting inside quotes
 * or splitting natural Chinese prose sentences like `“别管什么家规：先保住性命再说。”`.
 */
function splitKeyValue(trimmed) {
  if (!trimmed || trimmed.startsWith('-') || trimmed.startsWith('“') || trimmed.startsWith('「') || trimmed.startsWith('"')) {
    return null;
  }
  let inQuote = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inQuote) {
      if (ch === inQuote && trimmed[i - 1] !== '\\') inQuote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '“' || ch === '「') {
      inQuote = ch === '“' ? '”' : ch === '「' ? '」' : ch;
      continue;
    }
    if (ch === ':' || ch === '：') {
      const next = trimmed[i + 1];
      if (next !== undefined && next !== ' ' && next !== '\t') continue;
      const key = unquoteScalar(trimmed.slice(0, i));
      if (!key || key.length > 48 || /[。！？!?]/u.test(key)) return null;
      let rest = trimmed.slice(i + 1).trim();
      if (rest.startsWith('#')) rest = '';
      return { key, rest };
    }
  }
  return null;
}

function parseScalarValue(rest) {
  const s = String(rest ?? '').trim();
  if (!s) return '';
  if (s === '[]') return [];
  if (s === '{}') return {};
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (s.startsWith('[') && s.endsWith(']')) {
    const arr = parseInlineArray(s);
    if (arr) return arr;
  }
  return unquoteScalar(s);
}

/**
 * Indentation-aware general-purpose tolerant YAML parser preserving arbitrary nested maps,
 * lists of objects/scalars, and folded (`>`) / literal (`|`) block scalars.
 */
export function parseLooseYamlDocument(rawText, { allowRootArray = false } = {}) {
  const cleaned = stripWrappers(rawText);
  if (!cleaned) return null;
  const rawLines = cleaned.split('\n');
  const lines = rawLines.map(line => {
    const expanded = line.replace(/\t/g, '  ');
    const indent = expanded.length - expanded.trimStart().length;
    return { raw: expanded, indent, trimmed: expanded.trim() };
  });

  let idx = 0;
  const skipBlankAndComments = () => {
    while (idx < lines.length && (!lines[idx].trimmed || lines[idx].trimmed.startsWith('#') || lines[idx].trimmed.startsWith('<!--'))) {
      idx++;
    }
  };

  function readBlockScalar(parentIndent, style) {
    const fold = style === '>';
    const collected = [];
    let blockIndent = null;
    while (idx < lines.length) {
      const cur = lines[idx];
      if (!cur.trimmed) {
        collected.push('');
        idx++;
        continue;
      }
      if (cur.indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = cur.indent;
      collected.push(cur.raw.slice(Math.min(blockIndent, cur.indent)));
      idx++;
    }
    while (collected.length && collected[collected.length - 1] === '') collected.pop();
    if (!fold) return collected.join('\n').trim();
    // Fold single newlines into paragraph continuations; preserve blank-line paragraph breaks.
    const paragraphs = [];
    let current = [];
    for (const part of collected) {
      if (!part.trim()) {
        if (current.length) {
          paragraphs.push(current.join(''));
          current = [];
        }
      } else {
        const piece = part.trim();
        if (current.length) {
          const prev = current[current.length - 1];
          const asciiJoin = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(piece);
          current.push((asciiJoin ? ' ' : '') + piece);
        } else {
          current.push(piece);
        }
      }
    }
    if (current.length) paragraphs.push(current.join(''));
    return paragraphs.join('\n\n').trim();
  }

  function parseNode(minIndent) {
    skipBlankAndComments();
    if (idx >= lines.length || lines[idx].indent < minIndent) return null;
    const baseIndent = lines[idx].indent;
    if (lines[idx].trimmed.startsWith('- ') || lines[idx].trimmed === '-') {
      return parseList(baseIndent);
    }
    return parseMap(baseIndent);
  }

  function parseList(listIndent) {
    const out = [];
    while (idx < lines.length) {
      skipBlankAndComments();
      if (idx >= lines.length || lines[idx].indent < listIndent) break;
      const cur = lines[idx];
      if (cur.indent !== listIndent) {
        if (cur.indent > listIndent && out.length && typeof out[out.length - 1] === 'string') {
          out[out.length - 1] = `${out[out.length - 1]}\n${cur.trimmed}`;
          idx++;
          continue;
        }
        break;
      }
      if (!(cur.trimmed.startsWith('- ') || cur.trimmed === '-')) break;
      const afterDash = cur.trimmed === '-' ? '' : cur.trimmed.slice(2).trim();
      idx++;
      if (!afterDash) {
        const child = parseNode(listIndent + 1);
        if (child !== null) out.push(child);
        continue;
      }
      const blockMatch = BLOCK_SCALAR_RE.exec(afterDash);
      if (blockMatch) {
        out.push(readBlockScalar(listIndent, blockMatch[1]));
        continue;
      }
      const kv = splitKeyValue(afterDash);
      // Distinguish `- 场景标签：自然动作“对白”` (example string) from `- target: 名字\n  address: ...` (object item)
      const isExampleLine = kv && !/^[a-zA-Z0-9_]+$/.test(kv.key) &&
        !/^(?:姓名|名称|名字|对象|目标|称呼|称谓|标签|阶段|关系|详情|态度|语域|分寸|人前人后|标题|内容)$/u.test(kv.key);
      if (kv && !isExampleLine) {
        const obj = {};
        const itemChildIndent = listIndent + 2;
        if (!kv.rest) {
          obj[kv.key] = parseNode(itemChildIndent) ?? '';
        } else {
          const bm = BLOCK_SCALAR_RE.exec(kv.rest);
          obj[kv.key] = bm ? readBlockScalar(listIndent, bm[1]) : parseScalarValue(kv.rest);
        }
        // Read sibling keys belonging to this list-object
        while (idx < lines.length) {
          skipBlankAndComments();
          if (idx >= lines.length || lines[idx].indent <= listIndent) break;
          const next = lines[idx];
          if (next.trimmed.startsWith('- ') && next.indent === listIndent) break;
          const nextKv = splitKeyValue(next.trimmed);
          if (!nextKv) {
            idx++;
            continue;
          }
          const keyIndent = next.indent;
          idx++;
          if (!nextKv.rest) {
            obj[nextKv.key] = parseNode(keyIndent + 1) ?? '';
          } else {
            const bm = BLOCK_SCALAR_RE.exec(nextKv.rest);
            obj[nextKv.key] = bm ? readBlockScalar(keyIndent, bm[1]) : parseScalarValue(nextKv.rest);
          }
        }
        out.push(obj);
      } else {
        // Plain list scalar (may continue on indented lines)
        let val = parseScalarValue(afterDash);
        if (typeof val === 'string') {
          while (idx < lines.length) {
            const peek = lines[idx];
            if (!peek.trimmed) break;
            if (peek.indent <= listIndent) break;
            if (peek.trimmed.startsWith('- ') && peek.indent === listIndent) break;
            val += `\n${peek.trimmed}`;
            idx++;
          }
        }
        out.push(val);
      }
    }
    return out;
  }

  function parseMap(mapIndent) {
    const obj = {};
    while (idx < lines.length) {
      skipBlankAndComments();
      if (idx >= lines.length || lines[idx].indent < mapIndent) break;
      const cur = lines[idx];
      if (cur.indent !== mapIndent) {
        if (cur.indent > mapIndent) {
          idx++;
          continue;
        }
        break;
      }
      const kv = splitKeyValue(cur.trimmed);
      if (!kv) {
        idx++;
        continue;
      }
      idx++;
      if (!kv.rest) {
        const nextIdx = idx;
        skipBlankAndComments();
        if (idx < lines.length && lines[idx].indent > mapIndent) {
          obj[kv.key] = parseNode(mapIndent + 1);
        } else if (idx < lines.length && lines[idx].indent === mapIndent && (lines[idx].trimmed.startsWith('- ') || lines[idx].trimmed === '-')) {
          // Tolerate zero-indented YAML sequence directly under a key
          obj[kv.key] = parseList(mapIndent);
        } else {
          idx = nextIdx;
          obj[kv.key] = '';
        }
      } else {
        const bm = BLOCK_SCALAR_RE.exec(kv.rest);
        if (bm) {
          obj[kv.key] = readBlockScalar(mapIndent, bm[1]);
        } else {
          let val = parseScalarValue(kv.rest);
          if (typeof val === 'string') {
            while (idx < lines.length) {
              const peek = lines[idx];
              if (!peek.trimmed || peek.indent <= mapIndent) break;
              if (splitKeyValue(peek.trimmed)) break;
              val += peek.trimmed;
              idx++;
            }
          }
          obj[kv.key] = val;
        }
      }
    }
    return obj;
  }

  const root = parseNode(0);
  if (allowRootArray && Array.isArray(root)) return root;
  return root && typeof root === 'object' && !Array.isArray(root) ? root : null;
}

function normalizeTargetAttitudeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const target = String(raw.target ?? raw.对象 ?? raw.name ?? raw.姓名 ?? '').trim();
  if (!target) return null;
  const address = String(raw.address ?? raw.称呼 ?? raw.称谓 ?? '').trim();
  const stanceAndVoice = [raw.stance, raw.voice_shift].map(s => String(s ?? '').trim()).filter(Boolean).join('；');
  const attitude = String(
    raw.attitude_and_register ?? raw.register ?? raw.态度与语域 ?? (stanceAndVoice || raw.态度 || raw.表现 || raw.detail || '')
  ).trim();
  const pubPriv = String(
    raw.public_vs_private ?? raw.人前人后 ?? raw.人前分寸 ?? raw.公开与私下 ?? ''
  ).trim();
  if (!address && !attitude && !pubPriv) return null;
  return {
    target,
    ...(address ? { address } : {}),
    ...(attitude ? { attitude_and_register: attitude } : {}),
    ...(pubPriv ? { public_vs_private: pubPriv } : {}),
  };
}

function normalizeStringList(val) {
  if (Array.isArray(val)) {
    return val.map(x => (typeof x === 'string' ? x.trim() : x && typeof x === 'object' ? Object.entries(x).map(([k, v]) => `${k}：${v}`).join('；') : '')).filter(Boolean);
  }
  if (typeof val === 'string' && val.trim()) {
    return val.split(/\n+/).map(s => s.replace(/^[-*•]\s*/, '').trim()).filter(Boolean);
  }
  return [];
}

const DEFAULT_ARCHETYPE_NOTE = '仅作气韵与戏路参考，避免脸谱化套路，具体言行仍以性格底色与声口为准';

export function normalizeActingArchetype(raw) {
  if (!raw) return null;
  if (typeof raw === 'string' && raw.trim()) {
    const tags = raw.split(/[、，,/|]+/u).map(s => s.trim()).filter(Boolean).slice(0, 4);
    return tags.length ? { tags, note: DEFAULT_ARCHETYPE_NOTE } : null;
  }
  if (Array.isArray(raw)) {
    const tags = normalizeStringList(raw).slice(0, 4);
    return tags.length ? { tags, note: DEFAULT_ARCHETYPE_NOTE } : null;
  }
  if (typeof raw === 'object') {
    const rawTags = raw.tags ?? raw.标签 ?? raw.软标签 ?? raw.气韵标签 ?? [];
    const tags = (Array.isArray(rawTags)
      ? normalizeStringList(rawTags)
      : String(rawTags ?? '').split(/[、，,/|]+/u).map(s => s.trim()).filter(Boolean)
    ).slice(0, 4);
    const flavor = String(raw.flavor ?? raw.气韵 ?? raw.气质落点 ?? raw.风味 ?? raw.说明白描 ?? '').trim();
    const note = String(raw.note ?? raw.说明 ?? raw.提示 ?? '').trim() || (tags.length ? DEFAULT_ARCHETYPE_NOTE : '');
    if (!tags.length && !flavor) return null;
    return {
      ...(tags.length ? { tags } : {}),
      ...(note ? { note } : {}),
      ...(flavor ? { flavor } : {}),
    };
  }
  return null;
}

/**
 * Normalize parsed YAML into Persona 2.0 canonical document shape:
 *   { status?, character_profile, expression_guide, canon_analysis?, target_attitudes }
 */
// Worldbook scans parse the same 100+ canon entries several times per pass
// (classification, owner resolution, adoption). Cache by exact source text and
// hand out clones so callers can still mutate their copy freely.
const PARSE_CACHE = new Map();
const PARSE_CACHE_LIMIT = 400;

export function parsePersona2Yaml(rawText) {
  const key = typeof rawText === 'string' ? rawText : null;
  if (key !== null && key.length >= 120 && PARSE_CACHE.has(key)) {
    const hit = PARSE_CACHE.get(key);
    return hit ? clone(hit) : null;
  }
  const result = parsePersona2YamlUncached(rawText);
  if (key !== null && key.length >= 120) {
    if (PARSE_CACHE.size >= PARSE_CACHE_LIMIT) PARSE_CACHE.delete(PARSE_CACHE.keys().next().value);
    PARSE_CACHE.set(key, result ? clone(result) : null);
  }
  return result;
}

function normalizePersonaDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;

  const statusVal = String(doc.status ?? doc.状态 ?? '').trim().toLowerCase();
  if (statusVal === 'unchanged' || statusVal === 'skip' || statusVal === '无变化') {
    return {
      status: 'unchanged',
      reason: String(doc.reason ?? doc.说明 ?? '').trim(),
      character_profile: null,
      expression_guide: null,
      canon_analysis: null,
      target_attitudes: [],
    };
  }

  const profileRaw = doc.character_profile ?? doc.character_info ?? doc.人物档案 ?? null;
  const personalityRaw = doc.character_personality ?? null;
  let exprRaw = doc.expression_guide ?? doc.表现指导 ?? null;
  let canonRaw = doc.canon_analysis ?? doc.persona_analysis ?? doc.原作解析 ?? doc.人物解析 ?? null;
  const targetsRaw = doc.target_attitudes ?? doc.relational_registers ?? doc.对象态度 ?? doc.分对象表现 ?? [];

  let profile = profileRaw && typeof profileRaw === 'object' && !Array.isArray(profileRaw)
    ? clone(profileRaw)
    : null;

  // Support ultra-compact sparse form-patch keys (填表式增量补丁: 只输出改动槽位，防多角色截断)
  const ensureProfile = () => (profile ??= {});
  const ensureExpr = () => (exprRaw = (exprRaw && typeof exprRaw === 'object' && !Array.isArray(exprRaw)) ? clone(exprRaw) : {});
  const ensureCanon = () => (canonRaw = (canonRaw && typeof canonRaw === 'object' && !Array.isArray(canonRaw)) ? clone(canonRaw) : {});

  const sparseArch = doc.acting_archetype ?? doc.演绎软标签 ?? doc.气韵标签;
  if (sparseArch !== undefined) {
    const p = ensureProfile();
    if (p.acting_archetype === undefined) p.acting_archetype = clone(sparseArch);
  }
  const addCore = doc.add_core_traits ?? doc.core_traits_patch ?? doc.性格演进;
  if (addCore && typeof addCore === 'object' && !Array.isArray(addCore)) {
    const p = ensureProfile();
    p.core_traits = { ...(p.core_traits && typeof p.core_traits === 'object' ? p.core_traits : {}), ...clone(addCore) };
  } else if (typeof addCore === 'string' && addCore.trim()) {
    const p = ensureProfile();
    p.core_traits = { ...(p.core_traits && typeof p.core_traits === 'object' ? p.core_traits : {}), 本局演进: addCore.trim() };
  }
  const addMotivation = doc.add_motivation ?? doc.motivation_patch ?? doc.动机演进;
  if (typeof addMotivation === 'string' && addMotivation.trim()) {
    ensureProfile().motivation = addMotivation.trim();
  }
  const addSpeak = doc.add_speaking_habits ?? doc.speaking_habits_patch ?? doc.声口微调;
  if (addSpeak && typeof addSpeak === 'object' && !Array.isArray(addSpeak)) {
    const e = ensureExpr();
    e.speaking_habits = { ...(e.speaking_habits && typeof e.speaking_habits === 'object' ? e.speaking_habits : {}), ...clone(addSpeak) };
  } else if (typeof addSpeak === 'string' && addSpeak.trim()) {
    const e = ensureExpr();
    e.speaking_habits = { ...(e.speaking_habits && typeof e.speaking_habits === 'object' ? e.speaking_habits : {}), 本局微调: addSpeak.trim() };
  }
  const addSocial = doc.add_social_and_inner_habits ?? doc.微动作与内心微调;
  if (addSocial && typeof addSocial === 'object' && !Array.isArray(addSocial)) {
    const e = ensureExpr();
    e.social_and_inner_habits = { ...(e.social_and_inner_habits && typeof e.social_and_inner_habits === 'object' ? e.social_and_inner_habits : {}), ...clone(addSocial) };
  }
  const addExamples = doc.add_positive_examples ?? doc.add_voice_examples ?? doc.新增示范切片;
  if (addExamples !== undefined) {
    const list = normalizeStringList(addExamples);
    if (list.length) {
      const e = ensureExpr();
      e.positive_examples = [...normalizeStringList(e.positive_examples), ...list];
    }
  }
  const addBounds = doc.add_boundaries ?? doc.新增边界;
  if (addBounds !== undefined) {
    const list = normalizeStringList(addBounds);
    if (list.length) {
      const e = ensureExpr();
      e.boundaries = [...normalizeStringList(e.boundaries), ...list];
    }
  }
  const addCanon = doc.add_canon_analysis ?? doc.canon_analysis_patch ?? doc.新增解析;
  if (addCanon && typeof addCanon === 'object' && !Array.isArray(addCanon)) {
    Object.assign(ensureCanon(), clone(addCanon));
  } else if (typeof addCanon === 'string' && addCanon.trim()) {
    ensureCanon().本局心理演进 = addCanon.trim();
  }
  // Support sister handcrafted YAML cards (`character_info:` + `character_personality:`)
  if (!exprRaw && personalityRaw && typeof personalityRaw === 'object' && !Array.isArray(personalityRaw)) {
    const derivedExpr = {};
    if (personalityRaw.speech_style !== undefined) derivedExpr.speaking_habits = clone(personalityRaw.speech_style);
    if (personalityRaw.voice_and_mannerisms !== undefined) derivedExpr.voice_and_mannerisms = clone(personalityRaw.voice_and_mannerisms);
    if (personalityRaw.positive_examples !== undefined) derivedExpr.positive_examples = clone(personalityRaw.positive_examples);
    if (personalityRaw.negative_examples !== undefined) derivedExpr.boundaries = clone(personalityRaw.negative_examples);
    if (personalityRaw.boundaries !== undefined) derivedExpr.boundaries = clone(personalityRaw.boundaries);
    if (Object.keys(derivedExpr).length) exprRaw = derivedExpr;
    if (profile) {
      if (personalityRaw.likes !== undefined && profile.likes === undefined) profile.likes = clone(personalityRaw.likes);
      if (personalityRaw.dislikes !== undefined && profile.dislikes === undefined) profile.dislikes = clone(personalityRaw.dislikes);
      if (personalityRaw.motivation !== undefined && profile.motivation === undefined) profile.motivation = clone(personalityRaw.motivation);
    }
  }
  const expr = exprRaw && typeof exprRaw === 'object' && !Array.isArray(exprRaw)
    ? clone(exprRaw)
    : null;
  const canon = canonRaw && typeof canonRaw === 'object' && !Array.isArray(canonRaw)
    ? clone(canonRaw)
    : null;

  if (expr) {
    if (expr.positive_examples !== undefined) expr.positive_examples = normalizeStringList(expr.positive_examples);
    if (expr.voice_examples !== undefined) expr.voice_examples = normalizeStringList(expr.voice_examples);
    if (expr.boundaries !== undefined) expr.boundaries = normalizeStringList(expr.boundaries);
  }
  if (profile) {
    if (profile.likes !== undefined) profile.likes = normalizeStringList(profile.likes);
    if (profile.dislikes !== undefined) profile.dislikes = normalizeStringList(profile.dislikes);
    const rawArch = profile.acting_archetype ?? profile.演绎软标签 ?? profile.气韵标签 ?? doc.acting_archetype ?? doc.演绎软标签;
    if (rawArch !== undefined) {
      const normArch = normalizeActingArchetype(rawArch);
      if (normArch) profile.acting_archetype = normArch;
      else delete profile.acting_archetype;
      delete profile.演绎软标签;
      delete profile.气韵标签;
    }
  }

  const targetList = [];
  if (Array.isArray(targetsRaw)) {
    for (const item of targetsRaw) {
      const norm = normalizeTargetAttitudeItem(item);
      if (norm) targetList.push(norm);
    }
  } else if (targetsRaw && typeof targetsRaw === 'object') {
    for (const [k, v] of Object.entries(targetsRaw)) {
      if (typeof v === 'string' && v.trim()) {
        targetList.push({ target: k.trim(), attitude_and_register: v.trim() });
      } else if (v && typeof v === 'object') {
        const norm = normalizeTargetAttitudeItem({ target: k, ...v });
        if (norm) targetList.push(norm);
      }
    }
  }

  if (!profile && !expr && !canon && !targetList.length) return null;

  return {
    status: 'updated',
    character_profile: profile,
    expression_guide: expr,
    canon_analysis: canon,
    target_attitudes: targetList,
  };
}

function parsePersona2YamlUncached(rawText) {
  const doc = parseLooseYamlDocument(rawText);
  return normalizePersonaDoc(doc);
}

/**
 * Parse a packed multi-character YAML batch response (`characters: [ { name, status, ... }, ... ]`).
 * Also tolerates map-keyed `characters: { 角色A: { ... } }` or single-character fallback.
 */
export function parsePersona2BatchYaml(rawText) {
  const doc = parseLooseYamlDocument(rawText, { allowRootArray: true });
  if (!doc) return null;
  const rawList = Array.isArray(doc) ? doc : (doc.characters ?? doc.角色 ?? doc.人物 ?? null);
  const results = [];

  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name ?? item.姓名 ?? item.角色 ?? item.character_profile?.basic?.name ?? '').trim();
      const parsed = normalizePersonaDoc(item);
      if (name && parsed) results.push({ name, parsed });
    }
    return results.length ? results : null;
  }

  if (rawList && typeof rawList === 'object') {
    for (const [keyName, item] of Object.entries(rawList)) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name ?? keyName ?? '').trim();
      const parsed = normalizePersonaDoc(item);
      if (name && parsed) results.push({ name, parsed });
    }
    return results.length ? results : null;
  }

  // Fallback: model returned a single-character document directly
  const single = normalizePersonaDoc(doc);
  if (single) {
    const name = String(doc.name ?? single.character_profile?.basic?.name ?? '').trim();
    if (name) return [{ name, parsed: single }];
  }
  return null;
}

/**
 * Detect whether a raw worldbook/card entry is already a complete `worldbook-character-craft`
 * structured YAML card eligible for 0-API zero-loss direct adoption.
 */
export function isStandardPersonaYaml(rawText) {
  const text = String(rawText ?? '');
  if (!/(?:^|\n)\s*(?:character_profile|character_info)\s*:/u.test(text)) return false;
  if (!/(?:^|\n)\s*(?:expression_guide|character_personality)\s*:/u.test(text)) return false;
  const parsed = parsePersona2Yaml(text);
  if (!parsed || parsed.status === 'unchanged') return false;
  const hasProfile = Boolean(
    parsed.character_profile?.basic ||
    parsed.character_profile?.appearance ||
    parsed.character_profile?.core_traits
  );
  const hasExpr = Boolean(
    parsed.expression_guide?.speaking_habits ||
    parsed.expression_guide?.voice_and_mannerisms ||
    parsed.expression_guide?.social_and_inner_habits ||
    (Array.isArray(parsed.expression_guide?.positive_examples) && parsed.expression_guide.positive_examples.length) ||
    (Array.isArray(parsed.expression_guide?.voice_examples) && parsed.expression_guide.voice_examples.length) ||
    (Array.isArray(parsed.expression_guide?.boundaries) && parsed.expression_guide.boundaries.length)
  );
  return hasProfile && hasExpr;
}

function formatYamlScalar(value, indentSpaces) {
  const s = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  if (!s) return null;
  const pad = ' '.repeat(indentSpaces);
  if (s.includes('\n') || s.length > 140) {
    const lines = s.split('\n').map(l => (l.trim() ? `${pad}  ${l.trim()}` : '')).join('\n');
    return `|\n${lines}`;
  }
  if (/^[\[{*&!%@`#?-]|:\s/.test(s) && !s.startsWith('"')) {
    return JSON.stringify(s);
  }
  return s;
}

function serializeYamlNode(node, indent = 0) {
  const pad = ' '.repeat(indent);
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return `${pad}${String(node).trim()}`;
  }
  if (Array.isArray(node)) {
    const out = [];
    for (const item of node) {
      if (item == null || item === '') continue;
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        const str = String(item).trim();
        if (!str) continue;
        if (str.includes('\n')) {
          const lines = str.split('\n').map(l => `${pad}    ${l.trim()}`).join('\n');
          out.push(`${pad}- |\n${lines}`);
        } else {
          out.push(`${pad}- ${str}`);
        }
      } else if (typeof item === 'object' && !Array.isArray(item)) {
        const entries = Object.entries(item).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length));
        if (!entries.length) continue;
        entries.forEach(([k, v], i) => {
          const prefix = i === 0 ? `${pad}- ` : `${pad}  `;
          if (typeof v === 'object') {
            out.push(`${prefix}${k}:`);
            const child = serializeYamlNode(v, indent + 4);
            if (child) out.push(child);
          } else {
            const formatted = formatYamlScalar(v, indent + 2);
            if (formatted !== null) out.push(`${prefix}${k}: ${formatted}`);
          }
        });
      }
    }
    return out.join('\n');
  }
  if (typeof node === 'object') {
    const out = [];
    for (const [k, v] of Object.entries(node)) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v) && !v.length) continue;
      if (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length) continue;
      if (typeof v === 'object') {
        const child = serializeYamlNode(v, indent + 2);
        if (child) {
          out.push(`${pad}${k}:`);
          out.push(child);
        }
      } else {
        const formatted = formatYamlScalar(v, indent);
        if (formatted !== null) out.push(`${pad}${k}: ${formatted}`);
      }
    }
    return out.join('\n');
  }
  return '';
}

function truncateYamlText(text, maxChars = 0) {
  const s = String(text ?? '').trim();
  if (!maxChars || s.length <= maxChars) return s;
  const lines = s.split('\n');
  const out = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > maxChars && out.length > 0) break;
    out.push(line);
    used += line.length + 1;
  }
  return out.join('\n').trimEnd();
}

/**
 * Render ONLY the compact dynamic evolution delta for a character whose original
 * card/worldbook entry is ALREADY present in this prompt (`companion` mode).
 * Never re-dumps static appearance/background/original examples/original canon_analysis!
 */
export function renderPersonaDeltaYaml(data, { baselineCounts = null, maxChars = 900 } = {}) {
  if (!data || typeof data !== 'object') return '';
  const delta = {};

  if (data.character_profile?.acting_archetype) {
    const arch = normalizeActingArchetype(data.character_profile.acting_archetype);
    if (arch) {
      delta.acting_archetype = {
        ...(arch.tags?.length ? { tags: arch.tags } : {}),
        ...(arch.flavor ? { flavor: arch.flavor } : {}),
      };
    }
  }

  const pickDynamicMap = (obj, protectedFallback, maxDynamic) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const entries = Object.entries(obj);
    const dynamic = [];
    entries.forEach(([k, v], idx) => {
      if (v === undefined || v === null) return;
      const textVal = String(v).trim();
      if (!textVal) return;
      const isAnchor = idx < protectedFallback || CANONICAL_TRAIT_ANCHORS.has(k);
      if (isAnchor) {
        const mIdx = textVal.indexOf(EVOLUTION_MARKER);
        if (mIdx >= 0) {
          const addendum = textVal.slice(mIdx + EVOLUTION_MARKER.length).trim();
          if (addendum) dynamic.push([k, addendum]);
        }
        return;
      }
      dynamic.push([k, v]);
    });
    if (!dynamic.length) return null;
    return Object.fromEntries(dynamic.slice(-maxDynamic));
  };

  const coreDelta = pickDynamicMap(
    data.character_profile?.core_traits,
    Number.isInteger(baselineCounts?.coreTraits) ? baselineCounts.coreTraits : 2,
    2,
  );
  if (coreDelta) delta.evolved_traits = coreDelta;

  const exprDelta = {};
  const speakRaw = data.expression_guide?.speaking_habits;
  if (typeof speakRaw === 'string' && speakRaw.includes(EVOLUTION_MARKER)) {
    const addendum = speakRaw.slice(speakRaw.indexOf(EVOLUTION_MARKER) + EVOLUTION_MARKER.length).trim();
    if (addendum) exprDelta.speaking_habits = addendum;
  } else {
    const speakDelta = pickDynamicMap(
      speakRaw,
      Number.isInteger(baselineCounts?.speakingHabits) ? baselineCounts.speakingHabits : 3,
      2,
    );
    if (speakDelta) exprDelta.speaking_habits = speakDelta;
  }
  const vmDelta = pickDynamicMap(data.expression_guide?.voice_and_mannerisms, 2, 2);
  if (vmDelta) exprDelta.voice_and_mannerisms = vmDelta;

  const exList = normalizeStringList(data.expression_guide?.positive_examples);
  const exBase = Number.isInteger(baselineCounts?.positiveExamples) ? baselineCounts.positiveExamples : 7;
  if (exList.length > exBase) {
    exprDelta.positive_examples = exList.slice(exBase).slice(-2);
  }
  const vxList = normalizeStringList(data.expression_guide?.voice_examples);
  const vxBase = Number.isInteger(baselineCounts?.voiceExamples) ? baselineCounts.voiceExamples : 2;
  if (vxList.length > vxBase) {
    exprDelta.voice_examples = vxList.slice(vxBase).slice(-2);
  }
  if (Object.keys(exprDelta).length) delta.expression_guide = exprDelta;

  const canonDelta = pickDynamicMap(
    data.canon_analysis,
    Number.isInteger(baselineCounts?.canonAnalysis) ? baselineCounts.canonAnalysis : 5,
    1,
  );
  if (canonDelta) delta.evolved_analysis = canonDelta;

  if (!Object.keys(delta).length) {
    // Fallback for in-place manual/evolved edits where no new dynamic keys were appended:
    // emit only a compact expression_guide slice (never character_profile/background/canon_analysis).
    if (data.expression_guide && typeof data.expression_guide === 'object') {
      const compactExpr = {};
      if (data.expression_guide.speaking_habits) {
        compactExpr.speaking_habits = typeof data.expression_guide.speaking_habits === 'object' && !Array.isArray(data.expression_guide.speaking_habits)
          ? Object.fromEntries(Object.entries(data.expression_guide.speaking_habits).slice(0, 2))
          : data.expression_guide.speaking_habits;
      }
      if (data.expression_guide.voice_and_mannerisms) {
        compactExpr.voice_and_mannerisms = typeof data.expression_guide.voice_and_mannerisms === 'object' && !Array.isArray(data.expression_guide.voice_and_mannerisms)
          ? Object.fromEntries(Object.entries(data.expression_guide.voice_and_mannerisms).slice(0, 2))
          : data.expression_guide.voice_and_mannerisms;
      }
      if (exList.length) compactExpr.positive_examples = exList.slice(-1);
      if (vxList.length) compactExpr.voice_examples = vxList.slice(-1);
      if (Object.keys(compactExpr).length) {
        delta.expression_guide = compactExpr;
      }
    }
    if (!Object.keys(delta).length) return '';
  }
  return truncateYamlText(serializeYamlNode(delta, 0), maxChars);
}

/**
 * Render ONLY Cabin 1 (Global Invariant YAML: `character_profile`, `expression_guide`, optional `canon_analysis`).
 * Intentionally excludes `target_attitudes` so worldbook slot replacement stays 100% Prefix KV-Cache stable.
 */
export function renderPersonaGlobalYaml(data, { includeCanonAnalysis = true, expressionOnly = false, compact = false, maxChars = 0 } = {}) {
  if (!data || typeof data !== 'object') return '';
  const blocks = [];
  if (!expressionOnly && data.character_profile) {
    let profNode = data.character_profile;
    if (compact && typeof profNode === 'object') {
      // Compact fallback for near-end injection: omit bulky static appearance/background/relationship lore
      profNode = {
        ...(profNode.basic ? { basic: profNode.basic } : {}),
        ...(profNode.acting_archetype ? { acting_archetype: profNode.acting_archetype } : {}),
        ...(profNode.core_traits ? { core_traits: capDynamicMapKeys(profNode.core_traits, { protectedCount: 2, maxDynamic: 2 }) } : {}),
        ...(profNode.motivation ? { motivation: profNode.motivation } : {}),
      };
    }
    const txt = serializeYamlNode({ character_profile: profNode }, 0);
    if (txt) blocks.push(txt);
  } else if (expressionOnly && data.character_profile?.acting_archetype) {
    const txt = serializeYamlNode({ acting_archetype: data.character_profile.acting_archetype }, 0);
    if (txt) blocks.push(txt);
  }
  if (data.expression_guide) {
    let exprNode = data.expression_guide;
    if ((expressionOnly || compact) && typeof exprNode === 'object') {
      const capN = compact ? 2 : 4;
      exprNode = clone(exprNode);
      if (exprNode.speaking_habits && typeof exprNode.speaking_habits === 'object' && !Array.isArray(exprNode.speaking_habits)) {
        exprNode.speaking_habits = capDynamicMapKeys(exprNode.speaking_habits, { protectedCount: 2, maxDynamic: 2 });
      }
      if (Array.isArray(exprNode.positive_examples) && exprNode.positive_examples.length > capN) {
        exprNode.positive_examples = exprNode.positive_examples.slice(-capN);
      }
      if (Array.isArray(exprNode.voice_examples) && exprNode.voice_examples.length > capN) {
        exprNode.voice_examples = exprNode.voice_examples.slice(-capN);
      }
      if (Array.isArray(exprNode.boundaries) && exprNode.boundaries.length > capN) {
        exprNode.boundaries = exprNode.boundaries.slice(-capN);
      }
    }
    const txt = serializeYamlNode({ expression_guide: exprNode }, 0);
    if (txt) blocks.push(txt);
  }
  if (includeCanonAnalysis && !compact && data.canon_analysis) {
    const txt = serializeYamlNode({ canon_analysis: data.canon_analysis }, 0);
    if (txt) blocks.push(txt);
  }
  return truncateYamlText(blocks.join('\n\n').trim(), maxChars);
}

/**
 * Render full YAML (Cabin 1 + Cabin 2) for People View inspection & manual editing.
 */
export function renderFullPersonaYaml(data) {
  if (!data || typeof data !== 'object') return '';
  const parts = [];
  const globalYaml = renderPersonaGlobalYaml(data, { includeCanonAnalysis: true });
  if (globalYaml) parts.push(globalYaml);
  if (Array.isArray(data.target_attitudes) && data.target_attitudes.length) {
    const targetYaml = serializeYamlNode({ target_attitudes: data.target_attitudes }, 0);
    if (targetYaml) parts.push(targetYaml);
  }
  return parts.join('\n\n').trim();
}

/**
 * Render a compact, non-bloated baseline digest for LLM evolution prompts (`maxChars = 2400`).
 * Omits bulky static appearance/background/old quotes while keeping `basic`, `acting_archetype`,
 * concise `core_traits`, `speaking_habits` keys, latest 2 examples, `canon_analysis` headings,
 * and existing `target_attitudes` targets so the LLM writes crisp sparse patches instead of
 * echoing 10k+ chars of full YAML and blowing output token limits.
 * (All omitted baseline fields remain 100% intact via `mergePersonaYamlPatch`.)
 */
export function renderPersonaEvolutionReferenceYaml(data, { maxChars = 2400 } = {}) {
  if (!data || typeof data !== 'object') return '';
  const clamp = (s, lim) => {
    const t = String(s ?? '').trim();
    return t.length > lim ? `${t.slice(0, lim).trimEnd()}…` : t;
  };
  const compactMap = (obj, maxEntries, valLim) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const entries = Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && String(v).trim());
    if (!entries.length) return null;
    const picked = entries.length > maxEntries
      ? [...entries.slice(0, Math.min(2, maxEntries)), ...entries.slice(-(maxEntries - Math.min(2, maxEntries)))]
      : entries;
    return Object.fromEntries(picked.map(([k, v]) => [k, clamp(v, valLim)]));
  };

  const ref = {};
  if (data.character_profile && typeof data.character_profile === 'object') {
    const prof = {};
    if (data.character_profile.basic && typeof data.character_profile.basic === 'object') {
      const b = data.character_profile.basic;
      prof.basic = Object.fromEntries(
        Object.entries(b)
          .filter(([, v]) => v !== undefined && v !== null && String(v).trim())
          .slice(0, 5)
          .map(([k, v]) => [k, clamp(v, 90)])
      );
    }
    if (data.character_profile.acting_archetype) {
      prof.acting_archetype = data.character_profile.acting_archetype;
    }
    const ct = typeof data.character_profile.core_traits === 'string'
      ? clamp(data.character_profile.core_traits, 180)
      : compactMap(data.character_profile.core_traits, 5, 130);
    if (ct) prof.core_traits = ct;
    if (data.character_profile.motivation) prof.motivation = clamp(data.character_profile.motivation, 140);
    if (Object.keys(prof).length) ref.character_profile = prof;
  }

  if (data.expression_guide && typeof data.expression_guide === 'object') {
    const expr = {};
    const sh = typeof data.expression_guide.speaking_habits === 'string'
      ? clamp(data.expression_guide.speaking_habits, 180)
      : compactMap(data.expression_guide.speaking_habits, 5, 110);
    if (sh) expr.speaking_habits = sh;
    const vm = compactMap(data.expression_guide.voice_and_mannerisms, 3, 110);
    if (vm) expr.voice_and_mannerisms = vm;
    const ex = normalizeStringList(data.expression_guide.positive_examples);
    if (ex.length) expr.positive_examples = ex.slice(-2).map(s => clamp(s, 120));
    const vx = normalizeStringList(data.expression_guide.voice_examples);
    if (vx.length) expr.voice_examples = vx.slice(-2).map(s => clamp(s, 120));
    const bd = normalizeStringList(data.expression_guide.boundaries);
    if (bd.length) expr.boundaries = bd.slice(-3).map(s => clamp(s, 90));
    if (Object.keys(expr).length) ref.expression_guide = expr;
  }

  if (data.canon_analysis && typeof data.canon_analysis === 'object') {
    const ca = compactMap(data.canon_analysis, 5, 85);
    if (ca) ref.canon_analysis = ca;
  }

  if (Array.isArray(data.target_attitudes) && data.target_attitudes.length) {
    ref.target_attitudes = data.target_attitudes.slice(-8).map(t => ({
      target: t.target,
      ...(t.address ? { address: clamp(t.address, 36) } : {}),
      ...(t.attitude_and_register ? { attitude_and_register: clamp(t.attitude_and_register, 110) } : {}),
    }));
  }

  const out = serializeYamlNode(ref, 0);
  return truncateYamlText(out, maxChars);
}

/**
 * Render Cabin 2 near-end slice for a single character's ON-STAGE interlocutors + user directives.
 */
export function renderTargetAttitudesBlock(characterName, targets = [], { multiPerson = false, userDirectives = [] } = {}) {
  const lines = [];
  const cleanDirectives = (userDirectives ?? []).map(s => String(s ?? '').trim()).filter(Boolean);
  const cleanTargets = (targets ?? []).filter(t => t && t.target);
  if (!cleanTargets.length && !cleanDirectives.length) return '';

  lines.push(`- 角色: ${characterName}`);
  if (cleanDirectives.length) {
    lines.push('  玩家强调（最高优）:');
    for (const d of cleanDirectives) lines.push(`    - ${d}`);
  }
  if (cleanTargets.length) {
    lines.push('  对当前在场对象表现:');
    const clamp = (s, lim) => {
      const str = String(s ?? '').trim();
      return str.length > lim ? `${str.slice(0, lim).trimEnd()}…` : str;
    };
    for (const t of cleanTargets) {
      lines.push(`    - 对象: ${t.target}`);
      if (t.address) lines.push(`      称呼: ${clamp(t.address, 48)}`);
      if (t.attitude_and_register) lines.push(`      语域与态度: ${clamp(t.attitude_and_register, 220)}`);
      if (t.public_vs_private && multiPerson) {
        lines.push(`      多人同场分寸: ${clamp(t.public_vs_private, 140)}`);
      }
    }
  }
  return lines.join('\n');
}

function exampleSlotTag(line) {
  const m = /^([^：:]{2,16})[：:]/.exec(String(line ?? '').trim());
  return m ? foldName(m[1]) : '';
}

export function capturePersonaBaselineCounts(yaml) {
  if (!yaml || typeof yaml !== 'object') return null;
  const objLen = o => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).length : 0);
  return {
    positiveExamples: normalizeStringList(yaml.expression_guide?.positive_examples).length,
    voiceExamples: normalizeStringList(yaml.expression_guide?.voice_examples).length,
    boundaries: normalizeStringList(yaml.expression_guide?.boundaries).length,
    coreTraits: objLen(yaml.character_profile?.core_traits),
    speakingHabits: objLen(yaml.expression_guide?.speaking_habits),
    canonAnalysis: objLen(yaml.canon_analysis),
  };
}

const CANONICAL_TRAIT_ANCHORS = new Set(['外在底色', '内在底色', '压力与防御机制', '底色', '演绎出口']);

function capDynamicMapKeys(mapObj, { protectedCount = 0, maxDynamic = 4 } = {}) {
  if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return mapObj;
  const entries = Object.entries(mapObj);
  const anchorKeys = new Set();
  entries.forEach(([k], idx) => {
    if (idx < protectedCount || CANONICAL_TRAIT_ANCHORS.has(k)) anchorKeys.add(k);
  });
  const anchors = [];
  const dynamics = [];
  for (const [k, v] of entries) {
    if (anchorKeys.has(k)) anchors.push([k, v]);
    else dynamics.push([k, v]);
  }
  if (dynamics.length <= maxDynamic) return mapObj;
  return Object.fromEntries([...anchors, ...dynamics.slice(-maxDynamic)]);
}

function mergePositiveExamples(baseList = [], patchList = [], cap = 6, { preserveBase = false, authorAnchorCount = null } = {}) {
  const base = normalizeStringList(baseList);
  const incoming = normalizeStringList(patchList);
  // Protect ALL true author-written examples, while capping dynamic additions to a rolling +3 tail
  // so 20+ floor batches never compound into 30+ bloated examples!
  const protectedCount = Number.isInteger(authorAnchorCount) && authorAnchorCount >= 0
    ? Math.min(authorAnchorCount, base.length)
    : (preserveBase ? Math.min(base.length, 8) : Math.min(1, base.length));
  const maxTotal = Math.max(cap, protectedCount + 3);

  // If a pre-existing save already bloated past maxTotal, keep author anchors + newest tail before merging
  const out = base.length > maxTotal
    ? [...base.slice(0, protectedCount), ...base.slice(-(maxTotal - protectedCount))]
    : [...base];

  for (const item of incoming) {
    const folded = foldName(item);
    if (out.some(existing => foldName(existing) === folded)) continue;
    const tag = exampleSlotTag(item);
    if (tag) {
      const idx = out.findIndex(existing => exampleSlotTag(existing) === tag);
      if (idx >= 0) {
        // Protect author-written example slots from being shrunk or wiped by a shorter line
        if (preserveBase && idx < protectedCount && item.length < out[idx].length * 0.85) {
          if (out.length < maxTotal) out.push(item);
          continue;
        }
        out[idx] = item;
        continue;
      }
    }
    if (out.length < maxTotal) {
      out.push(item);
    } else if (out.length > protectedCount) {
      // Rotate oldest dynamic tail slot (FIFO) while preserving all author anchor slots
      out.splice(protectedCount, 1);
      out.push(item);
    }
  }
  return out.slice(0, maxTotal);
}

const PROTECTED_IDENTITY_SECTIONS = new Set(['basic', 'appearance', 'background']);
const EVOLUTION_MARKER = '；本局微调：';

function mergeScalarPreservingAuthor(prevVal, nextVal, { protectedSection = false, preserveBaseline = false } = {}) {
  const prev = typeof prevVal === 'string' ? prevVal.trim() : '';
  const next = typeof nextVal === 'string' ? nextVal.trim() : '';
  if (!next) return prevVal;
  if (!prev) return nextVal;
  if (foldName(prev) === foldName(next)) return prevVal;

  // Never clobber existing author-written basic/appearance/background identity facts
  if (protectedSection && prev.length >= 2) {
    return prevVal;
  }

  // Strip previous dynamic addendum when comparing against the original author stem
  const markerIdx = prev.indexOf(EVOLUTION_MARKER);
  const originalStem = markerIdx >= 0 ? prev.slice(0, markerIdx).trim() : prev;
  if (foldName(originalStem) === foldName(next)) return prevVal;

  // Author-preservation shrink guard: if existing text is rich (>= 24 chars) and incoming is
  // substantially shorter or would erase author detail on a rich baseline, preserve original stem verbatim
  // and append the new nuance cleanly instead of wiping out what the author wrote!
  const isShrink = originalStem.length >= 24 && next.length < originalStem.length * 0.72;
  const isUnrelatedRewriteOnRichBaseline = preserveBaseline && originalStem.length >= 36 && !foldName(next).includes(foldName(originalStem.slice(0, 14)));
  if (isShrink || isUnrelatedRewriteOnRichBaseline) {
    if (foldName(originalStem).includes(foldName(next))) return prevVal;
    return `${originalStem}${EVOLUTION_MARKER}${next}`;
  }

  return nextVal;
}

function mergeObjectNonDestructive(baseObj, patchObj, {
  skipKeys = new Set(),
  protectedSection = false,
  preserveBaseline = false,
  listCap = 12,
} = {}) {
  const result = baseObj && typeof baseObj === 'object' && !Array.isArray(baseObj) ? clone(baseObj) : {};
  if (!patchObj || typeof patchObj !== 'object' || Array.isArray(patchObj)) return result;
  for (const [k, v] of Object.entries(patchObj)) {
    if (skipKeys.has(k)) continue;
    if (v === undefined || v === null || v === '') continue;
    const childProtected = protectedSection || (preserveBaseline && PROTECTED_IDENTITY_SECTIONS.has(k));
    if (Array.isArray(v)) {
      if (!v.length) continue;
      // Merge string lists by deduplicating while preserving ALL existing entries
      if (v.every(item => typeof item === 'string')) {
        const prev = Array.isArray(result[k]) ? result[k] : [];
        const seen = new Set(prev.map(x => foldName(String(x))));
        const merged = [...prev];
        for (const item of v) {
          const clean = item.trim();
          if (!clean || seen.has(foldName(clean))) continue;
          seen.add(foldName(clean));
          merged.push(clean);
        }
        result[k] = merged.slice(0, Math.max(listCap, prev.length));
      } else {
        result[k] = clone(v);
      }
      continue;
    }
    if (typeof v === 'object') {
      result[k] = mergeObjectNonDestructive(result[k], v, {
        protectedSection: childProtected,
        preserveBaseline,
        listCap,
      });
      continue;
    }
    if (typeof result[k] === 'string' && typeof v === 'string') {
      result[k] = mergeScalarPreservingAuthor(result[k], v, {
        protectedSection: childProtected,
        preserveBaseline,
      });
      continue;
    }
    if (childProtected && result[k] !== undefined && result[k] !== null && result[k] !== '') {
      continue;
    }
    result[k] = v;
  }
  return result;
}

function buildDictionaryResolver(dictionary) {
  const map = new Map();
  for (const entry of dictionary?.entries ?? []) {
    if (!entry || entry.disabled || entry.kind !== '人物') continue;
    const amb = new Set((entry.ambiguous ?? []).map(foldName));
    for (const n of [entry.name, ...(entry.aliases ?? [])]) {
      const k = foldName(n);
      if (k && !amb.has(k) && !map.has(k)) map.set(k, entry.name);
    }
  }
  return raw => map.get(foldName(raw)) ?? String(raw ?? '').trim();
}

export function tierExampleCap(tier = 'T2') {
  return tier === 'T1' ? 6 : tier === 'T2' ? 4 : 3;
}

export function roleTierForWeight(weight = 3) {
  if (weight >= 5) return 'T1';
  if (weight >= 4) return 'T2';
  return 'T3';
}

/**
 * Non-destructive YAML subtree merger:
 * - Omitted / empty fields NEVER erase existing canon attributes.
 * - `lockBackground`: protects pre-story `character_profile.background` for canon cards.
 * - `lockGlobal`: skips Cabin 1 edits completely and merges ONLY Cabin 2 `target_attitudes`.
 * - Resolves `target_attitudes[].target` through `dictionary` to prevent alias duplicates.
 */
export function mergePersonaYamlPatch(base, patch, {
  dictionary = null,
  tier = 'T2',
  lockBackground = false,
  lockGlobal = false,
  preserveBaseline = false,
  baselineCounts = null,
} = {}) {
  const baseDoc = base && typeof base === 'object'
    ? clone(base)
    : { character_profile: {}, expression_guide: {}, canon_analysis: null, target_attitudes: [] };
  if (!patch || typeof patch !== 'object' || patch.status === 'unchanged') return baseDoc;

  const resolveName = buildDictionaryResolver(dictionary);
  const out = clone(baseDoc);
  const richBase = Boolean(preserveBaseline || lockBackground);

  if (!lockGlobal) {
    if (patch.character_profile && typeof patch.character_profile === 'object') {
      const skip = new Set(['acting_archetype']);
      if (lockBackground) skip.add('background');
      out.character_profile = mergeObjectNonDestructive(out.character_profile, patch.character_profile, {
        skipKeys: skip,
        preserveBaseline: richBase,
      });
      if (out.character_profile?.core_traits && typeof out.character_profile.core_traits === 'object') {
        const coreProtected = Number.isInteger(baselineCounts?.coreTraits)
          ? baselineCounts.coreTraits
          : (richBase ? 3 : 2);
        out.character_profile.core_traits = capDynamicMapKeys(out.character_profile.core_traits, {
          protectedCount: coreProtected,
          maxDynamic: 4,
        });
      }
      // Evolve acting_archetype cleanly (update tags on genuine shift, never pile up contradictory tags)
      if (patch.character_profile.acting_archetype) {
        const incomingArch = normalizeActingArchetype(patch.character_profile.acting_archetype);
        const prevArch = normalizeActingArchetype(out.character_profile?.acting_archetype);
        if (incomingArch) {
          out.character_profile.acting_archetype = {
            ...(prevArch ?? {}),
            ...incomingArch,
            note: incomingArch.note || prevArch?.note || DEFAULT_ARCHETYPE_NOTE,
          };
        }
      }
    }
    if (patch.expression_guide && typeof patch.expression_guide === 'object') {
      const prevExpr = out.expression_guide && typeof out.expression_guide === 'object' ? clone(out.expression_guide) : {};
      const nextExpr = mergeObjectNonDestructive(prevExpr, patch.expression_guide, {
        skipKeys: new Set(['positive_examples', 'voice_examples', 'boundaries']),
        preserveBaseline: richBase,
      });
      if (nextExpr.speaking_habits && typeof nextExpr.speaking_habits === 'object' && !Array.isArray(nextExpr.speaking_habits)) {
        const speakProtected = Number.isInteger(baselineCounts?.speakingHabits)
          ? baselineCounts.speakingHabits
          : (richBase ? 4 : 2);
        nextExpr.speaking_habits = capDynamicMapKeys(nextExpr.speaking_habits, {
          protectedCount: speakProtected,
          maxDynamic: 4,
        });
      }
      if (Array.isArray(patch.expression_guide.positive_examples) && patch.expression_guide.positive_examples.length) {
        nextExpr.positive_examples = mergePositiveExamples(
          prevExpr.positive_examples,
          patch.expression_guide.positive_examples,
          tierExampleCap(tier),
          { preserveBase: richBase, authorAnchorCount: baselineCounts?.positiveExamples ?? null },
        );
      }
      if (Array.isArray(patch.expression_guide.voice_examples) && patch.expression_guide.voice_examples.length) {
        nextExpr.voice_examples = mergePositiveExamples(
          prevExpr.voice_examples,
          patch.expression_guide.voice_examples,
          tierExampleCap(tier),
          { preserveBase: richBase, authorAnchorCount: baselineCounts?.voiceExamples ?? null },
        );
      }
      if (Array.isArray(patch.expression_guide.boundaries) && patch.expression_guide.boundaries.length) {
        const prevBounds = normalizeStringList(prevExpr.boundaries);
        const boundProtected = Number.isInteger(baselineCounts?.boundaries)
          ? Math.min(baselineCounts.boundaries, prevBounds.length)
          : (richBase ? Math.min(prevBounds.length, 5) : Math.min(2, prevBounds.length));
        const boundCap = Math.max(4, boundProtected + 3);
        const trimmedPrev = prevBounds.length > boundCap
          ? [...prevBounds.slice(0, boundProtected), ...prevBounds.slice(-(boundCap - boundProtected))]
          : prevBounds;
        const mergedBounds = mergeObjectNonDestructive(
          { list: trimmedPrev },
          { list: normalizeStringList(patch.expression_guide.boundaries) },
          { listCap: boundCap + 4 },
        ).list;
        nextExpr.boundaries = mergedBounds.length > boundCap
          ? [...mergedBounds.slice(0, boundProtected), ...mergedBounds.slice(-(boundCap - boundProtected))]
          : mergedBounds;
      }
      out.expression_guide = nextExpr;
    }
    if (patch.canon_analysis && typeof patch.canon_analysis === 'object') {
      // Allow canon_analysis for T1/T2 or any card that already has one
      if (tier !== 'T3' || (out.canon_analysis && Object.keys(out.canon_analysis).length > 0)) {
        const mergedCanon = mergeObjectNonDestructive(out.canon_analysis, patch.canon_analysis, {
          preserveBaseline: richBase,
        });
        const canonProtected = Number.isInteger(baselineCounts?.canonAnalysis)
          ? baselineCounts.canonAnalysis
          : (richBase ? 5 : 2);
        out.canon_analysis = capDynamicMapKeys(mergedCanon, {
          protectedCount: canonProtected,
          maxDynamic: 3,
        });
      }
    }
  }

  // Merge Cabin 2: target_attitudes keyed by canonical folded name
  const targetMap = new Map();
  for (const row of Array.isArray(out.target_attitudes) ? out.target_attitudes : []) {
    const norm = normalizeTargetAttitudeItem(row);
    if (!norm) continue;
    const canon = resolveName(norm.target);
    targetMap.set(foldName(canon), { ...norm, target: canon });
  }
  for (const row of Array.isArray(patch.target_attitudes) ? patch.target_attitudes : []) {
    const norm = normalizeTargetAttitudeItem(row);
    if (!norm) continue;
    const canon = resolveName(norm.target);
    const key = foldName(canon);
    const prev = targetMap.get(key) ?? { target: canon };
    targetMap.set(key, {
      target: canon,
      ...(norm.address || prev.address ? { address: norm.address || prev.address } : {}),
      ...(norm.attitude_and_register || prev.attitude_and_register ? { attitude_and_register: norm.attitude_and_register || prev.attitude_and_register } : {}),
      ...(norm.public_vs_private || prev.public_vs_private ? { public_vs_private: norm.public_vs_private || prev.public_vs_private } : {}),
    });
  }
  out.target_attitudes = [...targetMap.values()];
  return out;
}
