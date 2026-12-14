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
const PARALLEL_RE = /<parallel_line\b|【平行线[｜|]/u;

export const DYNAMIC_PERSONA_PROMPT = `你是中文小说级角色塑造与声口演绎分析师，每次只聚焦解构 1 位角色，输出标准中文 YAML。本指导体系通用适用于任意世界观与题材，不偏向特定作品。

一、双层分舱结构（客观档案 vs 深层解析严格分开）：
- 客观档案区（character_profile + expression_guide）：只写可客观观察的骨相、气韵、声口习惯、微动作、示范切片与 OOC 边界。
- 深层解析区（canon_analysis，即原作解析 / 人物深层演绎解析）：与客观档案清晰分离，专门剖析“表里反差的心理因果链、执念与软肋根源、重压下的选择逻辑与成长折点”，末尾统一以「演绎出口」收束成可直接落到戏上的演法总纲。对于有原作底稿或 T1/T2 核心角色，若原档案尚未包含 canon_analysis，主动补齐此独立区块；若已有完善的 canon_analysis，完整保留原有解析，只做局部微调或新增本局演进分组。
- 单对象态度区（target_attitudes）：独立存放针对某一位具体交互对象的称呼、亲疏、语气变化与“人前分寸 vs 独处落差”，避免对单人的特殊态度污染全局性格。

二、作家级立体人物塑造五维方法（让原创与已有角色都有血有肉）：
1. 表里张力：区分人前维持的社交面具与独处/卸防时的真实底色，写出性格里的缝隙与矛盾感。
2. 欲望与软肋：点明角色真正看重、想要守住的东西，以及触碰时会微妙失态、强撑或防御的逆鳞。
3. 压力与防御机制：写清角色在尴尬、被试探、受伤、生气或动心时的本能应对习惯（如反讽转移、笑意更深、沉默做事、冷处理、先发制人或装傻带过）。
4. 声口与微动作指纹（expression_guide）：写出活人语感（句式长短、停顿节奏、用词质地、情绪松紧时的语气切换）以及标志性微动作与眼神落点；positive_examples 采用“场景距离标签：自然动作与“逐字口语示范对白”（括号内真实念头）”形式，贴合口语节奏、去剧透且不用玩家或模板占位符。
5. 演绎气韵软标签（character_profile.acting_archetype，通用戏路参考库）：
   - 依据角色真实质地挑选 2~3 个“主气韵 + 辅助质地/反差”组合写入 tags，可从以下通用作家戏路谱系取材或贴合凝练（贴合才写，不硬套不堆砌）：
     * 灵性/意象气韵：狐系（狡黠试探、笑意藏锋、借力打力）、猫系（慵懒骄矜、忽近忽远、慢热护己）、犬系（直球赤诚、情绪外露、护短热忱）、狼系（野性锋锐、目标直白、边界感强）、鹿系（清澈警觉、敏感易惊却带韧）、蛇系（冷静幽微、审时度势、耐心布局）、鹤系（疏离清贵、克己淡泊）、兔系（温软怯意或外绵内警）
     * 气质与反差质地：冷傲系（端持克制、惜字慢热、暗里护短）、白花系（柔婉体面、真纯易碎或外柔内韧借势）、腹黑/笑面系（温言藏算、表里分层、拿捏人心）、毒舌/嘴硬心软系（用拆台遮掩关切、口嫌体正直）、温润/君子系（礼数周全、克己留白、温和有硬骨）、慵懒/散漫系（表面敷衍、关键落点极准）、疯批/偏执系（极度专注、自洽执念、强张力）、阳光/赤子系（明朗热忱、自愈力强）、清冷/孤傲系（情绪内收、破冰反差深）、老成/谋士系（沉稳通透、先观局后落子）、烟火/市井系（精明鲜活、务实机灵）、脆弱/破碎感系（克制隐忍下的易碎瞬间）
   - 必须附 note：“仅作气韵与戏路参考，避免脸谱化套路，具体言行仍以性格底色与声口为准”；
   - 必须附 flavor：1~2 句落地白描，点明该组合在这位角色身上的具体反差落点与举止语气体现（例如同为白花系，说明是真纯良还是柔中带刺；同为冷傲系，说明是高标准挑剔还是不擅表达）。

三、写作克制与保护原设准则：
1. 人剧分离：剧情只用来提炼性格骨相、处事方式、气韵声口与心理演进，跳过单次琐碎事件流水、具体金额、背包物品、临时伤势、楼层号或章节号（具体情节由独立记忆系统记录）。
2. 语体干净：现代有温度白描，避开通用说明书腔、机械口癖配方、字数统计、“不是……而是……/既……又……”排比、破折号及半文言词。
3. 已有完善设定以“保留原设、补充缺失、记录演进”为主：不清空、不简写覆盖作者原有细致设定；仅补充尚缺的软标签/深层解析，或以局部微调与新增演进子项体现剧情带来的真实转变。`;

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
      .replace(/<parallel_line\b[^>]*>[\s\S]*?<\/parallel_line\s*>/giu, m => keepIfTarget(m))
      .replace(/(?:^|\n)\s*【平行线[｜|][\s\S]*$/u, m => keepIfTarget(m));
  };

  const configKey = JSON.stringify([narrativeExtraction, autoStripRpgBlocks, excludedTags]);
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
      autoStripRpgBlocks,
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
      return '角色档位：T1（主角/核心主力 · 增量补丁）。仅输出本批新变化或缺失槽位；可补全/演进 add_canon_analysis（含「演绎出口」），新增示范切片最多 1~2 条。';
    }
    if (tier === 'T2') {
      return '角色档位：T2（主要角色 · 增量补丁）。仅输出本批新变化或缺失槽位；可补全/演进精炼 add_canon_analysis（含「演绎出口」），新增示范切片最多 1~2 条。';
    }
    return '角色档位：T3（配角 · 轻量补丁）。仅输出本批新变化或缺失槽位，省略 canon_analysis 不硬凑假弧光，新增示范切片最多 1 条。';
  }
  if (tier === 'T1') {
    return `角色档位：T1（主角/核心主力）。完整输出三大模块（character_profile + expression_guide + canon_analysis 含 2~4 组深层心理因果与末尾“演绎出口”）以及按交互对象独立的 target_attitudes；positive_examples 编写 4~${exCap} 条覆盖不同社交距离的鲜活示范切片。`;
  }
  if (tier === 'T2') {
    return `角色档位：T2（主要角色）。输出三大模块（character_profile + expression_guide + 精炼 canon_analysis 含 2 组核心心理反差因果与 1~2 句“演绎出口”）以及 target_attitudes；positive_examples 编写 3~${exCap} 条鲜活示范切片。`;
  }
  return `角色档位：T3（配角）。保持轻巧干净的双模块（character_profile + expression_guide）以及按需填写的 target_attitudes，省略 canon_analysis 不硬凑假弧光；positive_examples 编写 2~${exCap} 条简短传神切片，boundaries 写 1~2 条即可。`;
}

const COMPACT_RETRY_HINT = '【精炼防截断模式】上一次生成触及模型回复上限：本次请将每位角色的输出收敛至最核心骨架（增量补丁 ≤ 220 字 / 初次建基 ≤ 700 字），直击骨相、反差与 1~2 条最传神原话，避免长篇大论，确保 YAML 完整闭合。';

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
    preserveRules.push('当前角色已开启【锁定全局底色】：本次只分析并输出 target_attitudes（面对本批交互对象的称呼、态度与人前人后分寸变化），省略 character_profile、expression_guide 与 canon_analysis。');
  } else {
    if (hasRichBaseline) {
      preserveRules.push('【完善设定保护原则】该角色已有较齐全的底稿设定：原有 basic、appearance、background、core_traits、speaking_habits、boundaries 与既有解析均属于珍贵有效信息，请勿清空或缩略重写原有字段。仅当剧情带来真实转变时，通过新增演进子键（如 core_traits.本局演进、speaking_habits.本局微调、canon_analysis.本局心理演进）或补充新示范切片来增量叠写；未改变的旧字段直接省略，程序会自动 100% 完整保留。');
    } else if (lockBackground) {
      preserveRules.push('增量演进规则：未发生实质变化的字段直接省略，无需重抄整份原档案；character_profile.background 保持入局前底色不动，仅输出发生真实演进或需要补全的局部 YAML 子键。');
    } else {
      preserveRules.push('增量演进规则：未发生实质变化的字段直接省略，无需重抄整份原档案；若本批揭示新身世可补充 character_profile.background，其余仅输出发生真实演进或需要补全的局部 YAML 子键。');
    }
    if (!hasActingArchetype) {
      preserveRules.push('【补全气韵软标签】当前底稿尚无 acting_archetype：请补入 2~3 个贴合的软标签 tags 与一句具体反差落点 flavor（去脸谱化说明由程序自动补齐，无需手写 note）。');
    }
    if (!hasCanonAnalysis && tier !== 'T3') {
      preserveRules.push('【补全独立深层解析区】当前底稿尚无独立的 canon_analysis（原作解析 / 深层演绎解析）区块：请在不动摇原有客观档案的前提下，通过 add_canon_analysis（或 canon_analysis）单独补写 2~3 组具名心理因果/反差分析及末尾「演绎出口」，与客观 YAML 保持清晰分舱。');
    }
  }
  const lockRule = preserveRules.join('\n');

  const system = [
    basePrompt,
    tierGuidanceText(tier, { isEvolution: true }),
    lockRule,
    ...(compactRetry ? [COMPACT_RETRY_HINT] : ['篇幅控制：只输出真正发生变化的稀疏增量槽位（通常 5~16 行、150~400 字内），无需重抄既有底稿。']),
    `若下方场景只是常规过场，该角色的处事方式、说话风格、心理水位与对象态度均无实质新演变，直接输出：\n\`\`\`yaml\nstatus: unchanged\nreason: 简短说明原因\n\`\`\`\n否则采用【填表式增量补丁】仅输出发生变动的槽位（\`status: patch\`，可选槽位：\`acting_archetype / add_core_traits / add_speaking_habits / add_positive_examples / add_boundaries${tier === 'T3' ? '' : ' / add_canon_analysis'} / target_attitudes\`；也兼容局部嵌套 YAML），未提及的旧字段由程序自动 100% 保留。`,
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
    `打包多角色【填表式增量补丁】规范（单次调用处理 ${items.length} 位角色，极简输出防截断、严格隔离防串戏）：`,
    `1. 角色之间完全独立分析与输出：把甲的性格、声口、示范台词与对象态度严格留在甲名下，避免串入乙。`,
    `2. 对「增量演进」角色采用【填表式稀疏补丁】（\`status: patch\`）：像填表一样只填本批真正发生变动或缺失的格子，未变字段一律不写（程序自动完整保留原底稿，切勿重抄原档案！）；每位演进角色严格控制在 5~16 行（约 150~400 字）；若无实质转变直接输出 \`status: unchanged\` 与一句 \`reason\`。可用稀疏槽位（全部选填，按需填写）：`,
    `   - \`acting_archetype:\`（\`tags: [标签1, 标签2]\` + \`flavor: 一句反差落点白描\`，去脸谱化说明由程序自动补齐，无需重复写 note）`,
    `   - \`add_core_traits:\`（如 \`本局演进: ...\`）`,
    `   - \`add_speaking_habits:\`（如 \`本局微调: ...\`）`,
    `   - \`add_positive_examples:\`（列表，只补 1~2 条本批新诞生的鲜活切片）`,
    `   - \`add_boundaries:\`（列表，仅新出现明确边界时填）`,
    `   - \`add_canon_analysis:\`（如新增心理因果分组或 \`本局心理演进\` / \`演绎出口\`）`,
    `   - \`target_attitudes:\`（按交互对象列表填写 \`target / address / stance / voice_shift / public_vs_private\`）`,
    `3. 对「初次建基」角色（\`status: updated\`）：按其档位输出凝练完整的 \`character_profile\`、\`expression_guide\`（T1/T2 另附独立 \`canon_analysis\` + \`演绎出口\`）与 \`target_attitudes\`，每位控制在 600~1,100 字内，不写空泛长论，防止触发模型回复长度上限。`,
    ...(compactRetry ? [COMPACT_RETRY_HINT] : []),
    `4. 输出格式：只输出一段合法 YAML 代码块（用 \`\`\`yaml 包裹），顶层键固定为 \`characters:\` 列表，每项以 \`- name: 角色正式姓名\` 开头，紧跟 \`status: patch\` / \`status: updated\` / \`status: unchanged\`。不要输出解释前言。`,
  ].join('\n\n');

  const sections = items.map((item, idx) => {
    const modeLabel = item.isEvolution ? '增量演进' : '初次建基';
    const rules = [tierGuidanceText(item.tier, { isEvolution: item.isEvolution })];
    if (item.isEvolution) {
      if (item.lockGlobal) {
        rules.push('【锁定全局底色】只输出 target_attitudes，省略其余槽位。');
      } else {
        if (item.hasRichBaseline) {
          rules.push('【完善设定保护】保留既有 basic、appearance、background、core_traits、speaking_habits、boundaries 与原解析，不重抄不缩略；仅用 add_core_traits / add_speaking_habits / add_positive_examples / add_canon_analysis / target_attitudes 填入本批新增演进。');
        } else if (item.lockBackground) {
          rules.push('character_profile.background 保持入局前底色不动。');
        }
        if (!item.hasActingArchetype) {
          rules.push('【补全气韵软标签】当前尚无 acting_archetype，请补入 tags（2~3 个软标签）与 flavor（一句反差落点白描），无需手写 note。');
        }
        if (!item.hasCanonAnalysis && item.tier !== 'T3') {
          rules.push('【补全独立深层解析区】当前尚无独立的 canon_analysis，请通过 add_canon_analysis 单独补写 2~3 组心理因果分析 + 末尾「演绎出口」。');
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
  ].join('\n\n---\n\n');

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
