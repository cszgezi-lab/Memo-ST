/**
 * Memo Persona 2.0 — 1-on-1 Sub-Agent Prompt System & Per-Character Scene Clip Extractor.
 *
 * Strictly genre-agnostic, zero preachy prohibitions, aligned with `worldbook-character-craft`:
 * - Track 1 (`bootstrap`): Compiles chat-born original characters or unstructured prose/multi-entry
 *   cards into standardized 3-module (T1/T2) or 2-module (T3) YAML + isolated `target_attitudes`.
 * - Track 2 (`evolution`): Sculpting a single character's genuine shifts in personality, way of
 *   handling affairs, speaking manner, `演绎出口`, and per-person `target_attitudes` via minimal
 *   non-destructive YAML subtree patch (or `status: unchanged`).
 */

import { foldName } from './persona-identity.js';
import { extractCleanNarrativeText } from './memo2-summary.js';
import { tierExampleCap } from './persona2-yaml.js';

// Cleaned narrative text per (message object, extraction config). One watermark
// pass checks many characters against the same floors; cleaning each floor once
// instead of once per character keeps background scans linear.
const CLEAN_CACHE = new WeakMap();
const PARALLEL_RE = /<parallel_line\b|【平行线[｜|]/iu;

export const DYNAMIC_PERSONA_PROMPT = `你是中文小说人物设定与对话习惯分析师，每次聚焦整理 1 位角色，输出规范的中文 YAML。本指导适用于任意世界观与题材，不偏向特定风格。

<plain_language>
用平常自然的现代白话写人物，贴合角色所处的题材和语境就行。
- 不带北方儿化尾音和古白套话，也不用说明书腔或生硬的命令词。
- 少用四字叠词、破折号和对称排比，也别把角色写成固定口癖公式，落到具体动作、说话节奏和处事选择上更像活人。
</plain_language>

一、清晰分区（客观档案、深层心理与单人态度分开）：
- 客观档案区（character_profile + expression_guide）：只写看得见的外貌、性格特点、说话习惯和日常界限，附几条自然对白示范。
- 深层解析区（canon_analysis）：和客观档案分开，讲清角色表里反差的原因、心里看重什么以及在压力下习惯怎么选，结尾用「演绎参考」收几句好落笔的话。主角或主要角色原本缺这一块就补上；原本已经写得够细的，完整留住原条目，只做局部微调或补进本局新变化。
- 单对象态度区（target_attitudes）：把角色面对某一个具体对象时的称呼、亲疏和语气单独记在这里，人前人后有差别也一并写明，避免对某个人的特殊态度混进全局性格。

二、立体人物塑造要点：
1. 表里反差：写出人前维持的样子，以及独处或面对信任对象时露出的另一面。
2. 在意之处与底线：点明角色真正想护住的东西，以及被踩到时会明显躲开或反击的底线。
3. 压力下的本能反应：写清角色紧张、生气或被追问时平时会怎么反应（比如岔开话题、笑笑带过，或者干脆沉默做事）。
4. 说话与动作习惯（expression_guide）：写出活人的口语节奏（句长停顿、用词习惯和不同情绪下的语气）及自然小动作；positive_examples 用“场景标签：自然动作与“逐字口语示范对白”（括号内真实想法）”来写，贴合口语且不带模板占位符。
5. 气质软标签（character_profile.acting_archetype，仅作参考）：
   - 按角色真实特点挑 2~3 个贴合的词放进 tags（贴合才写，不硬凑），像狡黠灵动、慵懒骄矜、坦率热忱、直爽利落、警觉敏感、冷静审慎、疏离清冷、温软内韧、嘴硬心软、散漫随意、专注执拗、明朗乐观、沉稳老练、务实机灵、克制易碎之类都可以。
   - 附 flavor：用一两句白描说明这组气质落在这位角色身上的具体样子（提示语由程序自动补齐，不用手写 note）。

三、保护原设与人剧分离：
1. 人剧分离：剧情只用来提炼性格、处事习惯、说话方式和心态变化，跳过单次琐碎流水、随身物件、临时伤势和楼层章节号，具体情节交给记忆模块记。
2. 保留已有设定：原本设定已经比较齐全的角色，以留住原设、补缺和记录新变化为主，不要清空或缩略覆盖作者原先写好的细节。`;

const PERSONA_COT_TAIL = '动笔前的后台暗想省掉提前默写整份人设草稿，也不用把原设定、对话切片或格式要求逐条复读核对。后台只要快速看清这个角色在这批互动里有没有真实的态度或声口变化，拿不准的细枝末节不钻牛角尖；心里大致有数就早点收住暗想，直接落笔写正式 YAML，反而更凝练准确。';

/**
 * Extract contiguous, speaker-context-preserved Scene Clips (`f-1` preceding turn + matched floor `f`)
 * for ONE target character, 100% filtered via user Tag Management (`extractCleanNarrativeText`).
 */
export function extractCharacterSceneClips(messages = [], {
  characterName = '',
  aliases = [],
  starredFloors = [],
  narrativeExtraction = '',
  autoStripRpgBlocks = true,
  stripBilingual = true,
  excludedTags = [],
  maxChars = 16000,
} = {}) {
  const needles = [...new Set([characterName, ...(aliases ?? [])].map(s => String(s ?? '').trim()).filter(s => s.length >= 2))];
  const foldedNeedles = needles.map(foldName).filter(Boolean);
  if (!foldedNeedles.length || !Array.isArray(messages) || !messages.length) {
    return { clips: [], matchedFloors: [], totalChars: 0 };
  }

  const starSet = new Set(
    (starredFloors ?? []).map(s => (typeof s === 'number' ? s : s?.floorIndex)).filter(Number.isInteger)
  );
  const byIndex = new Map();
  const ordered = [...messages].filter(m => m && Number.isInteger(m.index)).sort((a, b) => a.index - b.index);
  for (const m of ordered) byIndex.set(m.index, m);

  const stripUnrelatedParallel = raw => {
    const s = String(raw ?? '');
    if (!s) return s;
    const keepIfTarget = block => {
      const fb = foldName(block);
      return foldedNeedles.some(n => fb.includes(n)) ? block : ' ';
    };
    return s
      .replace(/<parallel_line\b[^>]*>[\s\S]*?(?:<\/parallel_line\s*>|$)/giu, block => keepIfTarget(block))
      .replace(/(?:^|\n)\s*【平行线[｜|][\s\S]*$/u, m => keepIfTarget(m));
  };

  const configKey = JSON.stringify([narrativeExtraction, autoStripRpgBlocks, stripBilingual, excludedTags]);
  const needleKey = foldedNeedles.join('|');
  const cleanOf = msg => {
    const rawBody = String(msg?.text ?? msg?.mes ?? msg?.content ?? '');
    // Only floors carrying an off-site parallel line depend on the target character.
    const key = PARALLEL_RE.test(rawBody) ? `${configKey}#${needleKey}` : configKey;
    let perMsg = msg && typeof msg === 'object' ? CLEAN_CACHE.get(msg) : null;
    if (perMsg?.has(key)) return perMsg.get(key);
    const body = key === configKey ? rawBody : stripUnrelatedParallel(rawBody);
    const cleaned = extractCleanNarrativeText({ ...msg, text: body, mes: body }, {
      narrativeExtraction,
      autoStripRpgBlocks, stripBilingual,
      excludedTags,
    });
    if (msg && typeof msg === 'object') {
      if (!perMsg) { perMsg = new Map(); CLEAN_CACHE.set(msg, perMsg); }
      perMsg.set(key, cleaned);
    }
    return cleaned;
  };

  const matched = [];
  for (const m of ordered) {
    // Cleaning only removes text, so a floor whose raw body never names the
    // character (and was not spoken by them) cannot match after cleaning.
    const speakerFold = foldName(m.speaker ?? '');
    const speakerHit = foldedNeedles.includes(speakerFold);
    if (!speakerHit) {
      const rawFold = foldName(String(m.text ?? m.mes ?? m.content ?? ''));
      if (!foldedNeedles.some(n => rawFold.includes(n))) continue;
    }
    const cleanText = cleanOf(m);
    if (!cleanText) continue;
    const foldedText = foldName(cleanText);
    const hit = speakerHit || foldedNeedles.some(n => foldedText.includes(n));
    if (!hit) continue;
    const hitCount = foldedNeedles.reduce((sum, n) => {
      let c = 0, pos = foldedText.indexOf(n);
      while (pos >= 0) { c++; pos = foldedText.indexOf(n, pos + n.length); }
      return sum + c;
    }, 0);
    matched.push({
      index: m.index,
      role: m.role,
      speaker: m.speaker || (m.role === 'user' ? '主控角色' : '剧情'),
      text: cleanText,
      starred: starSet.has(m.index),
      density: hitCount + (starSet.has(m.index) ? 6 : 0),
    });
  }

  if (!matched.length) return { clips: [], matchedFloors: [], totalChars: 0 };

  // Group matched floors separated by <= 1 floor into coherent Scene Clips
  const groups = [];
  for (const item of matched) {
    const prev = groups.at(-1);
    if (prev && item.index <= prev.endIndex + 2) {
      prev.items.push(item);
      prev.endIndex = item.index;
      prev.density += item.density;
      prev.starred = prev.starred || item.starred;
    } else {
      groups.push({ startIndex: item.index, endIndex: item.index, items: [item], density: item.density, starred: item.starred });
    }
  }

  // Prioritize starred clips, newest clips, and highest-density clips within maxChars
  const scored = groups.map((g, pos) => ({
    ...g,
    pos,
    priority: (g.starred ? 100 : 0) + g.density * 3 + (pos >= groups.length - 2 ? 25 : 0),
  }));
  const selected = [];
  let usedChars = 0;
  for (const g of [...scored].sort((a, b) => b.priority - a.priority || b.endIndex - a.endIndex)) {
    const lines = [];
    // Attach f - 1 preceding turn anchor (capped at 320 chars) so LLM sees who the character replied to
    const anchorMsg = byIndex.get(g.startIndex - 1);
    if (anchorMsg && !g.items.some(it => it.index === anchorMsg.index)) {
      const aText = cleanOf(anchorMsg);
      if (aText) {
        const snippet = aText.length > 320 ? `…${aText.slice(-320)}` : aText;
        const aWho = anchorMsg.speaker || (anchorMsg.role === 'user' ? '前文发言' : '前文场景');
        lines.push(`[衔接前文｜${aWho}] ${snippet}`);
      }
    }
    for (const it of g.items) {
      const cap = it.starred ? 2400 : 1500;
      const body = it.text.length > cap ? `${it.text.slice(0, Math.floor(cap * 0.65))}\n……\n${it.text.slice(-Math.floor(cap * 0.3))}` : it.text;
      lines.push(`[${it.starred ? '★高光片段｜' : ''}${it.speaker}] ${body}`);
    }
    const block = lines.join('\n');
    if (usedChars + block.length > maxChars && selected.length > 0) continue;
    usedChars += block.length;
    selected.push({ ...g, text: block });
  }

  selected.sort((a, b) => a.startIndex - b.startIndex);
  return {
    clips: selected.map((c, idx) => `### 场景片段 ${idx + 1}\n${c.text}`),
    matchedFloors: matched.map(m => m.index),
    totalChars: usedChars,
  };
}

function tierGuidanceText(tier = 'T2', { isEvolution = false } = {}) {
  const exCap = tierExampleCap(tier);
  if (isEvolution) {
    if (tier === 'T1') {
      return '角色档位：T1（主角/核心 · 局部更新）。只写本批新变化或缺失项；可补充或更新 add_canon_analysis，新增示范对白最多 1~2 条。';
    }
    if (tier === 'T2') {
      return '角色档位：T2（主要角色 · 局部更新）。只写本批新变化或缺失项；可补充精炼的 add_canon_analysis，新增示范对白最多 1~2 条。';
    }
    return '角色档位：T3（配角 · 轻量更新）。只写本批新变化或缺失项，省略 canon_analysis 不硬凑，新增示范对白最多 1 条。';
  }
  if (tier === 'T1') {
    return `角色档位：T1（主角/核心）。输出完整三区（character_profile + expression_guide + canon_analysis 含 2~4 组心理来由与结尾要点）及按对象独立的 target_attitudes；positive_examples 写 4~${exCap} 条不同场合的口语示范。`;
  }
  if (tier === 'T2') {
    return `角色档位：T2（主要角色）。输出三区（character_profile + expression_guide + 精炼 canon_analysis 含 2 组核心心理来由）及 target_attitudes；positive_examples 写 3~${exCap} 条口语示范。`;
  }
  return `角色档位：T3（配角）。保持轻巧的双区（character_profile + expression_guide）及按需填写的 target_attitudes，省略 canon_analysis；positive_examples 写 2~${exCap} 条简短示范，boundaries 写 1~2 条即可。`;
}

const COMPACT_RETRY_HINT = '【精简模式】上一次生成触及回复上限：本次请将每位角色的输出收敛到核心要点（局部更新 ≤ 220 字 / 初次建档 ≤ 700 字），直写性格变化与 1~2 条代表对白，确保 YAML 完整闭合。';

/**
 * Track 1: Bootstrap / Deep-Sculpt Full YAML Card (for chat-born original characters or non-YAML prose cards).
 */
export function buildPersonaBootstrapRequest({
  name,
  tier = 'T2',
  rawCanonText = '',
  sceneClips = [],
  memoryContext = '',
  customPrompt = '',
  model = '',
  maxTokens = 0,
  compactRetry = false,
  stream = true,
}) {
  const basePrompt = String(customPrompt ?? '').trim() || DYNAMIC_PERSONA_PROMPT;
  const system = [
    basePrompt,
    tierGuidanceText(tier),
    compactRetry ? COMPACT_RETRY_HINT : '篇幅控制：整体控制在 700~1,300 字内，凝练传神、不写空泛长论，确保 YAML 完整闭合。',
    `输出格式：只输出一段合法 YAML 代码块（用 \`\`\`yaml 包裹），顶层键限定在 character_profile、expression_guide${tier === 'T3' ? '' : '、canon_analysis'}、target_attitudes。不要附加解释前言或模块用途说明。`,
  ].join('\n\n');

  const userParts = [
    `目标塑造角色：${name}`,
    rawCanonText
      ? `## 原设定只读参考素材（请提炼升维为标准 YAML，保留其核心质感与基本事实）\n${rawCanonText}`
      : '## 原设定参考\n（原世界书无此角色设定，属于剧情中自然出场的原创角色，请直接依据下方互动原文塑造成型）',
    ...(memoryContext ? [`## 辅助关系与事实线索（仅作背景参照，勿将具体事件流水写入人设）\n${memoryContext}`] : []),
    sceneClips.length
      ? `## 该角色专属出场互动原文切片\n${sceneClips.join('\n\n')}`
      : '## 出场原文\n（暂无额外对话切片，仅依据原设定素材完成标准化建基）',
    `请输出角色「${name}」的标准 YAML 人物与声口档案。`,
    PERSONA_COT_TAIL,
  ];

  return {
    ...(model ? { model } : {}),
    ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
    ...(stream ? { stream: true } : {}),
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: userParts.join('\n\n') },
    ],
  };
}

/**
 * Track 2: 1-on-1 Sub-Agent Zoned Evolution Patch (updates ONLY changed sub-keys or returns `status: unchanged`).
 */
export function buildPersonaEvolutionRequest({
  name,
  tier = 'T2',
  currentYamlText = '',
  previousThrough = 0,
  batchRange = null,
  sceneClips = [],
  memoryContext = '',
  lockBackground = true,
  lockGlobal = false,
  hasRichBaseline = false,
  hasCanonAnalysis = false,
  hasActingArchetype = false,
  customPrompt = '',
  model = '',
  maxTokens = 0,
  compactRetry = false,
  stream = true,
}) {
  const basePrompt = String(customPrompt ?? '').trim() || DYNAMIC_PERSONA_PROMPT;
  const preserveRules = [];
  if (lockGlobal) {
    preserveRules.push('当前角色已锁定基础性格：本次只更新 target_attitudes（面对本批交互对象的称呼、态度及公开与私下差异），省略 character_profile、expression_guide 与 canon_analysis。');
  } else {
    if (hasRichBaseline) {
      preserveRules.push('该角色已有较齐全的原始设定：原有 basic、appearance、background、core_traits、speaking_habits、boundaries 与已有解析都请保留，不要清空或缩略重写。仅在剧情带来真实转变时，通过新增子项（如 core_traits.本局变化、speaking_habits.本局微调、canon_analysis.本局心理变化）或补充新示范对白记录变化；未变动的旧字段直接省略，程序会自动完整保留。');
    } else if (lockBackground) {
      preserveRules.push('局部更新规则：未发生实质变化的字段直接省略，无需重抄整份原档案；character_profile.background 保持不动，仅输出有变化或待补全的子项。');
    } else {
      preserveRules.push('局部更新规则：未发生实质变化的字段直接省略，无需重抄整份原档案；若本批揭示新身世可补充 character_profile.background，其余仅输出有变化或待补全的子项。');
    }
    if (!hasActingArchetype) {
      preserveRules.push('当前档案尚无 acting_archetype：请补入 2~3 个贴合的气质标签 tags 与一句具体表现白描 flavor（无需手写 note，程序自动补齐）。');
    }
    if (!hasCanonAnalysis && tier !== 'T3') {
      preserveRules.push('当前档案尚无独立的 canon_analysis：请在不改动原有客观档案的前提下，通过 add_canon_analysis 单独补写 2~3 组心理来由与结尾要点。');
    }
  }
  const lockRule = preserveRules.join('\n');

  const system = [
    basePrompt,
    tierGuidanceText(tier, { isEvolution: true }),
    lockRule,
    ...(compactRetry ? [COMPACT_RETRY_HINT] : ['篇幅控制：只输出发生变化的局部内容（通常 5~16 行、150~400 字内），无需重抄原档案。']),
    `若下方场景只是常规过场，该角色的处事方式、说话习惯与对象态度均无实质新变化，直接输出：\n\`\`\`yaml\nstatus: unchanged\nreason: 简短说明原因\n\`\`\`\n否则只填发生变动的字段（\`status: patch\`，可选字段：\`acting_archetype / add_core_traits / add_speaking_habits / add_positive_examples / add_boundaries${tier === 'T3' ? '' : ' / add_canon_analysis'} / target_attitudes\`；也兼容局部嵌套 YAML），未提及的旧字段由程序自动保留。`,
  ].join('\n\n');

  const rangeLabel = batchRange && Number.isInteger(batchRange.startIndex) && Number.isInteger(batchRange.endIndex)
    ? `本批 ${batchRange.startIndex}–${batchRange.endIndex} 楼`
    : '本阶段';
  const prevHeading = previousThrough > 0
    ? `## 该角色当前生效的 YAML 档案（已承接前序批次累积演进至第 ${previousThrough} 楼，请基于此底稿延续并吸收${rangeLabel}的新变化，未变部分省略即可）`
    : '## 该角色当前生效的 YAML 档案（对照基线，未变部分省略即可）';

  const userParts = [
    `目标演进角色：${name}`,
    `${prevHeading}\n\`\`\`yaml\n${currentYamlText}\n\`\`\``,
    ...(memoryContext ? [`## 近期相关事件与关系线索（只用来理解心理与态度转折，勿写事件流水账）\n${memoryContext}`] : []),
    `## ${rangeLabel}该角色专属出场互动原文切片\n${sceneClips.join('\n\n')}`,
    `请承接前序演进底稿，评估「${name}」在${rangeLabel}对手戏中是否出现真实的气韵软标签（acting_archetype）、性格/处事/说话方式演变，或对在场具体对象的态度与称呼变化，输出极简增量 YAML 补丁（无实质变化则返回 status: unchanged）。`,
    PERSONA_COT_TAIL,
  ];

  return {
    ...(model ? { model } : {}),
    ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
    ...(stream ? { stream: true } : {}),
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: userParts.join('\n\n') },
    ],
  };
}

/**
 * Packed Multi-Character Batch Request (`1 API Call = Whole Floor Batch`, e.g. 2–3 active characters).
 * Keeps each character's baseline YAML, protection rules, and scene clips strictly isolated to prevent
 * cross-character bleed while slashing API cost & latency.
 */
export function buildPersonaBatchRequest({
  items = [],
  batchRange = null,
  customPrompt = '',
  model = '',
  maxTokens = 0,
  compactRetry = false,
  stream = true,
}) {
  const basePrompt = String(customPrompt ?? '').trim() || DYNAMIC_PERSONA_PROMPT;
  const rangeLabel = batchRange && Number.isInteger(batchRange.startIndex) && Number.isInteger(batchRange.endIndex)
    ? `本批 ${batchRange.startIndex}–${batchRange.endIndex} 楼`
    : '本批次';

  const system = [
    basePrompt,
    `多角色局部更新要求（本次处理 ${items.length} 位角色，独立分析、防止串戏与截断）：`,
    `1. 每位角色各自独立整理：把甲的性格、说话习惯、示范对白与对象态度留在甲名下，不混入乙。`,
    `2. 局部更新角色（\`status: patch\`）：只填写本批发生变动或缺失的字段，未变字段直接省略（程序自动保留原档案，不要重抄）；每位控制在 5~16 行（约 150~400 字）；若无实质变化直接输出 \`status: unchanged\` 与一句 \`reason\`。可选字段（按需填写）：`,
    `   - \`acting_archetype:\`（\`tags: [标签1, 标签2]\` + \`flavor: 一句具体表现白描\`，无需写 note）`,
    `   - \`add_core_traits:\`（如 \`本局变化: ...\`）`,
    `   - \`add_speaking_habits:\`（如 \`本局微调: ...\`）`,
    `   - \`add_positive_examples:\`（列表，只补 1~2 条本批新出现的自然口语示范）`,
    `   - \`add_boundaries:\`（列表，仅新出现明确界限时填）`,
    `   - \`add_canon_analysis:\`（如新增心理来由或 \`本局心理变化\`）`,
    `   - \`target_attitudes:\`（按对象列表填写 \`target / address / stance / voice_shift / public_vs_private\`）`,
    `3. 初次建档角色（\`status: updated\`）：按档位输出简洁完整的 \`character_profile\`、\`expression_guide\`（T1/T2 另附独立 \`canon_analysis\`）与 \`target_attitudes\`，每位控制在 600~1,100 字内，不写空泛长论。`,
    ...(compactRetry ? [COMPACT_RETRY_HINT] : []),
    `4. 输出格式：只输出一段合法 YAML 代码块（用 \`\`\`yaml 包裹），顶层键固定为 \`characters:\` 列表，每项以 \`- name: 角色正式姓名\` 开头，紧跟 \`status: patch\` / \`status: updated\` / \`status: unchanged\`。不要输出解释前言。`,
  ].join('\n\n');

  const sections = items.map((item, idx) => {
    const modeLabel = item.isEvolution ? '局部更新' : '初次建档';
    const rules = [tierGuidanceText(item.tier, { isEvolution: item.isEvolution })];
    if (item.isEvolution) {
      if (item.lockGlobal) {
        rules.push('已锁定基础性格：只输出 target_attitudes，省略其余字段。');
      } else {
        if (item.hasRichBaseline) {
          rules.push('保留已有 basic、appearance、background、core_traits、speaking_habits、boundaries 与原解析，不重抄不缩略；仅用 add_core_traits / add_speaking_habits / add_positive_examples / add_canon_analysis / target_attitudes 填入本批新变化。');
        } else if (item.lockBackground) {
          rules.push('character_profile.background 保持不动。');
        }
        if (!item.hasActingArchetype) {
          rules.push('当前尚无 acting_archetype，请补入 tags（2~3 个气质标签）与 flavor（一句具体表现白描），无需手写 note。');
        }
        if (!item.hasCanonAnalysis && item.tier !== 'T3') {
          rules.push('当前尚无独立的 canon_analysis，请通过 add_canon_analysis 单独补写 2~3 组心理来由与结尾要点。');
        }
      }
    }

    const parts = [
      `## 角色 ${idx + 1}/${items.length}：${item.name}（${item.tier}｜${modeLabel}）`,
      `处理要求：\n${rules.join('\n')}`,
    ];
    if (item.isEvolution) {
      const heading = item.previousThrough > 0
        ? `当前生效 YAML 底稿（已承接前序批次累积演进至第 ${item.previousThrough} 楼）：`
        : '当前生效 YAML 底稿：';
      parts.push(`${heading}\n\`\`\`yaml\n${item.currentYamlText}\n\`\`\``);
    } else if (item.rawCanonText) {
      parts.push(`原设定只读参考素材（请提炼升维为标准 YAML，保留核心质感）：\n${item.rawCanonText}`);
    } else {
      parts.push('原设定参考：（原世界书无此角色设定，属于剧情原创角色，请直接依据下方互动塑造成型）');
    }
    if (item.memoryContext) {
      parts.push(`辅助关系与事实线索（仅作背景参照，勿写事件流水）：\n${item.memoryContext}`);
    }
    parts.push(`${rangeLabel}「${item.name}」专属出场互动原文切片：\n${item.sceneClips.join('\n\n')}`);
    return parts.join('\n\n');
  });

  const user = [
    `请按【填表式增量补丁】一次性打包处理${rangeLabel}的以下 ${items.length} 位活跃角色：仅填写有真实演进或待补齐的槽位，未变字段一律省略（不重抄底稿），无实质变化者直接标 \`status: unchanged\`：`,
    ...sections,
  ].join('\n\n---\n\n') + '\n\n' + PERSONA_COT_TAIL;

  return {
    ...(model ? { model } : {}),
    ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
    ...(stream ? { stream: true } : {}),
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
}
