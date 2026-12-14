/**
 * Memo Persona 2.0 — Code-Level `worldbook-character-craft` 11-Point Hygiene, Word-Origin
 * & Write-Time Anti-Bleed Gate.
 *
 * Ensures every bootstrapped or evolved character YAML preserves modern warm plain-prose
 * voice without AI symmetric dialectic clichés, hard prohibitions, floor leaks, meta tokens,
 * or single-person attitude bleeding into the global personality cabin.
 */

import { foldName } from './persona-identity.js';
import { clone } from './utils.js';
import { cleanMemo2Prose } from './memo2-prose-cleaner.js';

const META_TOKEN_RE = /\{\{\s*(?:user|char)\s*\}\}|<!--\s*dw-part:[^>]*-->|<!--\s*dw-author-phase-material\s*-->/giu;
const FLOOR_CHAPTER_LEAK_RE = /(?:(?:来源[:：]?\s*)?第\s*\d+\s*[楼層章回节批]|\[第\s*\d+(?:\s*[-–—~]\s*\d+)?\s*[楼層]\]|(?<![\u4e00-\u9fffA-Za-z0-9])#\d{1,5}(?![\u4e00-\u9fffA-Za-z0-9]))/gu;
const ENGINEERING_METRIC_RE = /平均(?:约)?[一二三四五六七八九十百\d]+(?:来|多|左右|上下)?字(?:一句|左右)?[，,、；;]?/gu;
const MODULE_PREAMBLE_RE = /^(?:本模块(?:用于|补充|说明)|前半部客观人设为|模型(?:请|依据本局).*?自主(?:区分)?取用)[^。\n]*[。\n]*/u;

// Symmetric dialectic & double-negative clichés forbidden by worldbook-character-craft
const DOUBLE_NEG_RE = /(?:没有|没)([^。！？\n；;]{1,22})[，,、]?(?:也没有|也没)([^。！？\n；;]{1,22})/gu;
const NOT_BUT_RE = /(?:并非|不是|从来不是)([^。！？\n；;]{1,24})[，,、]?而是([^。！？\n；;]{1,28})/gu;

// Hard preachy prohibitions & archaic/polluted word origins
const HARD_BAN_RE = /(?:严禁|切忌|绝不|严厉禁止|务必严格|严守[^，。；;\n]{0,16}边界)/gu;
const INVENTORY_NUMERIC_RE = /(?:身上带着|手里拿着|当前持有|余额(?:为)?|口袋里装着)?\s*\d+(?:\.\d+)?\s*(?:元|块|两|文|贯|金币|银币|银票|信用点|灵石|日元|美元|英镑)[^，。！？；;\n]*/gu;
const INVENTORY_FIELD_KEYS = new Set(['随身物件', '随身物品', '携带物品', '当前持有', '背包', '金钱', '余额', '当前状态', '临时伤势']);
const GENERIC_NON_TARGET_RE = /^(?:陌生人|外人|熟人|旁人|众人|他人|世人|敌人|对手|亲友|长辈|晚辈|同僚|同窗|客人|来客|常人|自己|旁观者|所有人|任何人|大多数人|普通人|身边人|在意的人|重要的人|心上人)$/u;
const SINGLE_TARGET_CLAUSE_RE = /(?:唯独|只|尤其)?(?:面对|对着|在|对)([\u4e00-\u9fff]{2,3}?)(?=总是|一向|格外|容易|说话|态度|语气|神色|眼神|面前|时|会|便|则|却|才|都|也|常|向来|十分|极为|非常|极其|明显|悄悄|暗中|私下|仍|已|的|，|,)[^。！？；;\n]{0,18}(?:软化|放软|温柔|卸防|纵容|冷硬|敷衍|偏爱|亲昵|留一盏|悄(?:悄)?留|关照|格外戒备|彻底冷淡)/u;
const POLLUTED_TERMS = [
  [/\b(?:ok|okay)(?:吧|啦|啊|呀)?[，,、]?\s*/giu, ''],
  [/玩家/gu, '对方'],
];

const LITERARY_REVIEW_RE = /(?:声韵|余味|厚度|层次感|圆润舒展|微妙反差)/gu;

function sanitizeProseLine(text, report, { proseCleanEnabled = true } = {}) {
  if (typeof text !== 'string') return text;
  let out = text;

  const beforeMeta = out;
  out = out
    .replace(META_TOKEN_RE, '')
    .replace(FLOOR_CHAPTER_LEAK_RE, '')
    .replace(ENGINEERING_METRIC_RE, '')
    .replace(MODULE_PREAMBLE_RE, '');
  if (out !== beforeMeta) report.fixes.push('meta_or_floor_leak_stripped');

  const beforeInv = out;
  out = out.replace(INVENTORY_NUMERIC_RE, '');
  if (out !== beforeInv) report.fixes.push('inventory_or_numeric_fact_stripped');

  if (proseCleanEnabled !== false) {
    const beforeProse = out;
    out = cleanMemo2Prose(out, { enabled: true, preserveQuotes: true });
    if (out !== beforeProse) report.fixes.push('polluted_origin_cleaned');
  }

  for (const [re, repl] of POLLUTED_TERMS) {
    if (re.test(out)) {
      re.lastIndex = 0;
      out = out.replace(re, repl);
      report.fixes.push('polluted_origin_cleaned');
    }
  }

  // Soften symmetric dialectic clichés into natural plain prose
  if (DOUBLE_NEG_RE.test(out)) {
    DOUBLE_NEG_RE.lastIndex = 0;
    out = out.replace(DOUBLE_NEG_RE, (_, a, b) => `远离${a.trim()}与${b.trim()}`);
    report.fixes.push('double_negative_rewritten');
  }
  if (NOT_BUT_RE.test(out)) {
    NOT_BUT_RE.lastIndex = 0;
    out = out.replace(NOT_BUT_RE, (_, _a, b) => `更偏向${b.trim()}`);
    report.fixes.push('not_but_cliche_rewritten');
  }
  if (HARD_BAN_RE.test(out)) {
    HARD_BAN_RE.lastIndex = 0;
    out = out.replace(HARD_BAN_RE, '避开');
    report.fixes.push('hard_ban_softened');
  }
  if (LITERARY_REVIEW_RE.test(out)) {
    LITERARY_REVIEW_RE.lastIndex = 0;
    report.warnings.push('literary_review_word_detected');
  }

  // Clean stray double punctuation left by stripping
  out = out
    .replace(/([，,；;])\1+/gu, '$1')
    .replace(/^\s*[，,；;]\s*/u, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return out;
}

function walkClean(node, report, { skipQuotes = false, proseCleanEnabled = true } = {}) {
  if (typeof node === 'string') return sanitizeProseLine(node, report, { proseCleanEnabled });
  if (Array.isArray(node)) {
    return node.map(item => walkClean(item, report, { skipQuotes, proseCleanEnabled })).filter(item => item !== '' && item !== null && item !== undefined);
  }
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === '模块说明' || k === 'LLM底层指导' || k === '创作者注释') {
        report.fixes.push('module_preamble_key_dropped');
        continue;
      }
      if (INVENTORY_FIELD_KEYS.has(k)) {
        report.fixes.push('inventory_or_numeric_fact_stripped');
        continue;
      }
      const cleanedVal = walkClean(v, report, { skipQuotes: skipQuotes || k === 'positive_examples' || k === 'voice_examples', proseCleanEnabled });
      if (cleanedVal === '' || (Array.isArray(cleanedVal) && !cleanedVal.length && k !== 'target_attitudes')) continue;
      out[k] = cleanedVal;
    }
    return out;
  }
  return node;
}

/**
 * Write-Time Anti-Bleed Guard:
 * Checks global `core_traits` and `speaking_habits` for sentences specifically describing
 * attitude toward a non-native interlocutor present in `target_attitudes`, lifting those
 * clauses into `target_attitudes[target]` so single-person affection/hostility never leaks
 * globally to third parties.
 */
function enforceGlobalAntiBleed(doc, { characterName = '', nativeRelNames = new Set(), knownNames = [] } = {}, report) {
  if (!Array.isArray(doc.target_attitudes)) doc.target_attitudes = [];
  const targets = doc.target_attitudes;
  const selfKey = foldName(characterName);
  const candidateKnown = [...new Set((knownNames ?? []).map(s => String(s ?? '').trim()).filter(s => s.length >= 2))]
    .filter(n => {
      const k = foldName(n);
      return k && k !== selfKey && !nativeRelNames.has(k) && !GENERIC_NON_TARGET_RE.test(n);
    })
    .sort((a, b) => b.length - a.length);

  const upsertTargetClause = (targetName, clause, label) => {
    const tKey = foldName(targetName);
    let slot = targets.find(t => foldName(t?.target) === tKey);
    if (!slot) {
      slot = { target: targetName, attitude_and_register: clause };
      targets.push(slot);
    } else if (!slot.attitude_and_register?.includes(clause)) {
      slot.attitude_and_register = slot.attitude_and_register
        ? `${slot.attitude_and_register} ${clause}`
        : clause;
    }
    report.bleedLifted.push({ from: label, target: targetName, clause });
  };

  const BLEED_ATTITUDE_HINT_RE = /(?:面对|对着|在.{0,8}面前|唯独对|只对|对.{0,8}(?:软化|放软|温柔|卸防|纵容|冷硬|敷衍|偏爱|亲昵|留一盏|悄(?:悄)?留|关照|戒备|冷淡))/u;

  const extractBleed = (text, label, allowDropWhole = false) => {
    if (typeof text !== 'string' || !text.trim()) return text;
    const clauses = text.split(/(?<=[。！？；;\n])/u).map(s => s.trim()).filter(Boolean);
    const kept = [];
    for (const clause of clauses) {
      const fClause = foldName(clause);
      // 1. Match against known non-native target_attitudes entries
      const knownTargetHit = targets.find(t => {
        const k = foldName(t?.target);
        return k && k.length >= 2 && k !== selfKey && !nativeRelNames.has(k) && fClause.includes(k);
      });
      if (knownTargetHit && BLEED_ATTITUDE_HINT_RE.test(clause)) {
        upsertTargetClause(knownTargetHit.target, clause, label);
        continue;
      }
      // 2. Match against known dictionary/cast character names (handles 2-5 char names accurately!)
      const knownCastHit = candidateKnown.find(n => fClause.includes(foldName(n)));
      if (knownCastHit && BLEED_ATTITUDE_HINT_RE.test(clause)) {
        upsertTargetClause(knownCastHit, clause, label);
        continue;
      }
      // 3. Fallback heuristic for newly mentioned single-person attitude leak
      const explicitMatch = SINGLE_TARGET_CLAUSE_RE.exec(clause);
      if (explicitMatch) {
        const candidate = explicitMatch[1].trim();
        const ck = foldName(candidate);
        if (ck && ck !== selfKey && !nativeRelNames.has(ck) && !GENERIC_NON_TARGET_RE.test(candidate)) {
          upsertTargetClause(candidate, clause, label);
          continue;
        }
      }
      kept.push(clause);
    }
    if (!kept.length) return allowDropWhole ? '' : text;
    return kept.join('');
  };

  if (doc.character_profile?.core_traits && typeof doc.character_profile.core_traits === 'object') {
    const entries = Object.entries(doc.character_profile.core_traits);
    for (const [key, val] of entries) {
      if (typeof val !== 'string') continue;
      const allowDrop = Object.keys(doc.character_profile.core_traits).length > 1;
      const nextVal = extractBleed(val, `core_traits.${key}`, allowDrop);
      if (!nextVal) delete doc.character_profile.core_traits[key];
      else doc.character_profile.core_traits[key] = nextVal;
    }
  }
  if (typeof doc.expression_guide?.speaking_habits === 'string') {
    doc.expression_guide.speaking_habits = extractBleed(doc.expression_guide.speaking_habits, 'expression_guide.speaking_habits', false);
  }
}

/**
 * Run the full 11-point `worldbook-character-craft` gate on a parsed Persona 2.0 YAML object.
 * Set `preserveCanonVerbatim: true` when adopting an author's already-standard YAML card directly
 * (only strips accidental HTML/meta tokens without rewriting the author's handcrafted prose).
 */
export function auditAndCleanPersonaYaml(parsedDoc, {
  characterName = '',
  knownNames = [],
  preserveCanonVerbatim = false,
  proseCleanEnabled = true,
} = {}) {
  if (!parsedDoc || typeof parsedDoc !== 'object') {
    return { data: null, report: { fixes: [], warnings: ['empty_document'], bleedLifted: [], clean: false } };
  }
  if (parsedDoc.status === 'unchanged') {
    return { data: clone(parsedDoc), report: { fixes: [], warnings: [], bleedLifted: [], clean: true } };
  }

  const report = { fixes: [], warnings: [], bleedLifted: [], clean: true };
  if (preserveCanonVerbatim) {
    return { data: clone(parsedDoc), report };
  }

  const cleaned = walkClean(parsedDoc, report, { proseCleanEnabled });

  // Gather native pre-story relationship names so family anchors (e.g. blood sister) aren't falsely lifted
  const nativeRelNames = new Set();
  for (const r of Array.isArray(cleaned.character_profile?.relationship) ? cleaned.character_profile.relationship : []) {
    const n = foldName(r?.name ?? '');
    if (n) nativeRelNames.add(n);
  }
  enforceGlobalAntiBleed(cleaned, { characterName, nativeRelNames, knownNames }, report);

  report.fixes = [...new Set(report.fixes)];
  report.warnings = [...new Set(report.warnings)];
  return { data: cleaned, report };
}

/**
 * Inspect text against the 11-point gate without modifying it (for unit tests & UI audit badges).
 */
export function inspectPersonaCraftViolations(yamlInput) {
  const text = typeof yamlInput === 'string'
    ? yamlInput
    : (yamlInput && typeof yamlInput === 'object' ? JSON.stringify(yamlInput) : String(yamlInput ?? ''));
  const violations = [];
  if (/\{\{\s*(?:user|char)\s*\}\}/i.test(text)) violations.push('meta_placeholder');
  if (/玩家/u.test(text)) violations.push('player_word');
  if (/第\s*\d+\s*[楼層章回]/u.test(text)) violations.push('floor_or_chapter_leak');
  if (/(?:没有|没)[^。！？\n；;]{1,22}[，,、]?(?:也没有|也没)/u.test(text)) violations.push('double_negative_cliche');
  if (/(?:并非|不是|从来不是)[^。！？\n；;]{1,24}[，,、]?而是/u.test(text)) violations.push('not_but_cliche');
  if (/(?:严禁|切忌|绝不|严守[^，。；;\n]{0,16}边界)/u.test(text)) violations.push('hard_prohibition');
  if (/——/u.test(text)) violations.push('em_dash');
  if (/平均(?:约)?[一二三四五六七八九十百\d]+.*字/u.test(text)) violations.push('engineering_word_count');
  if (/(?:方才|诸人|诸事|攥紧)/u.test(text)) violations.push('polluted_word_origin');
  return violations;
}
