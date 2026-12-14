/**
 * Memo 2.0 single-shot fast summary prompts, empirical RPG non-story tag
 * stripping (preserving <story_scene> and <parallel_line>), compact state
 * snapshot feedback builder, and post-parallel reconciliation.
 *
 * Prompt wording intentionally uses calm, clear, objective specifications
 * without preachy boilerplate.
 */

import { activeModules } from './product-custom-modules.js';
import { renderSummaryStateSnapshot, parseInlineList } from './memo2-yaml.js';
import { PERSONA_ROLES } from './persona-casting.js';
import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';
import { DIY_UPDATE_MODE_LABELS, isTerminalThreadState, extractKnownBy, consolidateEvolvingEvents, cleanLegacyCharacterFacts } from './memo2-schema.js';
import { sourceFloors, narrativeText, recordTitle } from './product-narrative.js';
import { foldName } from './persona-identity.js';
import { factKey, factValue } from './product-person-profiles.js';
import { parseModuleField } from './product-custom-modules.js';
import { buildEventDirectory, selectDirectoryForSummarySnapshot } from './memo2-directory.js';
import { narrativeReading, narrativeReadingText, isNarrativeRegexConfig } from './narrative-reading.js';

/**
 * Pure meta/HUD/planning/thinking/variable-patch tags stripped by default when
 * `autoStripRpgBlocks` is enabled. Story containers (<story_scene>, <content>,
 * <qj_story>, <parallel_line>) are preserved and unwrapped cleanly.
 */
export const DEFAULT_RPG_STRIP_TAGS = Object.freeze([
  'UpdateVariable',
  'JSONPatch',
  'status_bar',
  'mainline_status',
  'dw_rpg_recap',
  'pending_threads',
  'time_format',
  'kyoko_note',
  'kyoko1_note',
  'kyoko_director',
  'check_report',
  'action_choices',
  'wave_plan',
  'qj_think',
  'think',
  'thinking',
  'thought',
  'reasoning',
  'writing_prohibitions',
  'writing_cliches',
  'dice_system',
  'system_dice_pool',
  'cultivation_forecast',
  'combat_options',
  'breakthrough_check',
  'dw_battle_summary',
  'dw_battle_actor',
  'dw_battle_actor_unknown',
  'scene_lookahead',
  'original_node_synopsis',
  'wave_weather',
  'status',
  'ooc',
]);

const STRIP_TAG_RE = new RegExp(
  `<(${DEFAULT_RPG_STRIP_TAGS.join('|')})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>`,
  'giu',
);
const BILINGUAL_REPEAT_RE = /<(ja|en|jp|ko|wave_original)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/giu;
const UNWRAP_STORY_TAGS_RE = /<\/?(?:story_scene|content|qj_story|wave_translation)(?:\s[^>]*)?>/giu;
const PARALLEL_OPEN_RE = /<parallel_line(?:\s[^>]*)?>/giu;
const PARALLEL_CLOSE_RE = /<\/parallel_line\s*>/giu;

/**
 * Strip non-story RPG HUD, thinking, director notes, MVU variable patches, and
 * redundant bilingual duplicates while keeping main prose & <parallel_line>.
 */
export function stripNonStoryRpgBlocks(text, { stripBilingual = true, extraExcludedTags = [] } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  let out = raw.replace(STRIP_TAG_RE, '\n');

  if (Array.isArray(extraExcludedTags) && extraExcludedTags.length) {
    const cleanTags = extraExcludedTags
      .map(t => String(t ?? '').trim())
      .filter(t => /^[a-zA-Z_][\w:-]{0,40}$/.test(t));
    if (cleanTags.length) {
      const extraRe = new RegExp(`<(${cleanTags.join('|')})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>`, 'giu');
      out = out.replace(extraRe, '\n');
    }
  }

  // Strip unclosed trailing <think> / <UpdateVariable> / <status_bar> blocks if present
  out = out.replace(/<(?:think|thinking|qj_think|UpdateVariable|JSONPatch|status_bar|kyoko_note|kyoko1_note|wave_plan)(?:\s[^>]*)?>[\s\S]*$/iu, '');

  // Preserve <parallel_line> with a clear heading so the summary keeps off-stage subplots
  out = out.replace(PARALLEL_OPEN_RE, '\n【平行线剧情】\n').replace(PARALLEL_CLOSE_RE, '\n');
  out = out.replace(UNWRAP_STORY_TAGS_RE, '\n');

  if (stripBilingual) {
    const withoutBilingual = out.replace(BILINGUAL_REPEAT_RE, '\n');
    const cjkChars = (withoutBilingual.match(/[\u4e00-\u9fff]/g) ?? []).length;
    // Only strip bilingual tags when Chinese narrative body is genuinely present
    if (cjkChars >= 40) out = withoutBilingual;
  }

  out = out
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n')
    .trim();

  // Safety fallback: if stripping somehow emptied a non-empty short user message, keep original trimmed text
  return out || raw.trim();
}

/**
 * Unified story text cleaner for ALL summary paths (routine batch, parallel batch,
 * Focus generation, and star-floor caching):
 *  1) Strictly applies user's Tag Management (`narrativeExtraction`) rules FIRST
 *     without inserting `〔p1〕` program markers. If tag rules intentionally exclude
 *     the entire message, returns `''` (never resurrects excluded tags!).
 *  2) Optionally strips residual RPG HUD/thinking blocks when `autoStripRpgBlocks` is enabled.
 */
export function extractCleanNarrativeText(sourceOrText, {
  narrativeExtraction = '',
  autoStripRpgBlocks = true,
  excludedTags = [],
  stripBilingual = true,
} = {}) {
  const isObj = sourceOrText && typeof sourceOrText === 'object';
  const raw = String(isObj ? (sourceOrText.text ?? sourceOrText.mes ?? '') : (sourceOrText ?? ''));
  if (!raw.trim()) return '';

  const hasTagRules = Boolean(
    narrativeExtraction &&
    (isNarrativeRegexConfig(narrativeExtraction) ||
      (typeof narrativeExtraction === 'string' && narrativeExtraction.trim().length > 2) ||
      (typeof narrativeExtraction === 'object' && Object.keys(narrativeExtraction).length > 0))
  );

  let text = raw;
  if (hasTagRules) {
    try {
      const src = isObj
        ? { id: sourceOrText.id ?? sourceOrText.sourceId ?? `f-${sourceOrText.index ?? 0}`, text: raw }
        : { id: 'story-clean', text: raw };
      const reading = narrativeReading(src, narrativeExtraction);
      text = narrativeReadingText(reading, { partLabels: false }).trim();
      // Tag rules intentionally filtered out everything in this message -> respect it!
      if (!text) return '';
    } catch {
      // Malformed config falls through safely to RPG stripping
      text = raw;
    }
  }

  if (autoStripRpgBlocks) {
    const cleaned = stripNonStoryRpgBlocks(text, { stripBilingual, extraExcludedTags: excludedTags });
    // If tag rules already filtered the message, don't resurrect raw excluded content
    return cleaned || (hasTagRules ? text.trim() : raw.trim());
  }
  return text.trim();
}

export const MEMO2_SUMMARY_SYSTEM_PROMPT = `你是中文剧情记忆整理员。请以「事件」为单位整理本批剧情，输出规范的中文 YAML。

<plain_language>
语体要求：用平实、干净、中性的现代书面白话记事，直接写清谁在何时何地做了什么、说了什么、结果怎样。
- 不带地方口音、北方儿化尾音、古白措辞与老套俗语，也不用工程汇报腔和硬禁令词。
- 普通往来、争执或商量照实写明动作与回应，不套用宫斗或心理战评语，也不用财务算账词形容人情。
- 避开四字叠词、夸张否定和对称排比句，也不用顿号把一连串动作硬串在一起；一句话说清一件事即可。
</plain_language>

<knowledge_check>
知情与出处：写明知情人与信息差时，对照故事里的实际来路。
- 角色知道一件事，要有实际来路：亲身经历、亲眼看见、亲耳听见或从信件记录里读到，且只算该渠道实际传达的内容；听来或猜中的仍标为猜测。
- 按事情发生、消息传到、作出反应的先后顺序记录；一方没说出口的想法，不算另一方已知。
- 互不知情的不同阵营暗线（如平行线支线）请分别单列事件，各自填写知情人与信息差，不拼进同一份名单。
- 关键实力、真实身份或核心秘密一旦当场明说或被实证识破，在「经过」与「信息差 / 关系演变」中写明谁已确知具体内容（写清具体等级或身份归属），避免含糊带过，同时区分已知项与仍未知项。
</knowledge_check>

<source_hygiene>
旧文清洗与取舍：
- 引号里的关键原话原样摘录；但「经过 / 经过要点 / 人设变化 / 内心想法 / 长期伏笔」这些叙述字段，若本批原文带有叠词、套话、古白词或儿化尾音，整理时直接洗净，改写成平白事实。
- 剧情里顺带提到的具体小事（物品去向、人物喜好忌口、私下暗号或随口答应的事），自然带一笔即可，不用刻意罗列日期或零碎清单。
- 日常小额花销、瞬时血量或常规战斗骰点等琐碎数值不写入记忆。
</source_hygiene>

归档原则：记忆按「事件」归档，不按楼层机械切片。先核对输入中的「已有事件」列表：
- 若本批剧情延续、推进、反转或完结了某件已有事件，在「事件更新」中填写对应的「目标事件」编号（如 E1）或原标题，覆盖更新为完整经过与最新进展，不另起重复条目。
- 若本批发生了新的独立事件，在「新增事件」中建立新条目。
- 依据楼层仅用于内部追溯，不用来拆分同一事件。

输出包含以下固定区块（无内容时写 [] 或 {}）：
1. 事件更新（更新已有事件）：
   字段：目标事件（填编号如 E1 或原标题）、标题、状态（进行中 / 已完结 / 已取消）、时间、地点、参与人、检索线索、演变过程（列表，按先后简述关键变化）、经过（合并后的完整叙事与最新进展）、关键原话（可选）、知情人（实际知晓该事件的人物名单，公开场合写 [公开]）、信息差（谁不知情或误以为什么，无则留空）、依据楼层（本批相关楼层，如 588-600）。
2. 新增事件（本批新发生的独立事件）：
   字段：标题、状态（进行中 / 已完结）、时间、地点、参与人、检索线索（4–8 个专有名词、物品/技术/组织/地点与上位概念词）、演变过程（列表）、经过（写清起因、过程、条件与结果）、关键原话（可选）、知情人、信息差（选填）、依据楼层。
3. 人物更新（列出本批有实质信息新增或阶段转变的角色；一次性无名路人或纯职务称呼如值班员、服务员不列入；无变化写 []）：
   字段：姓名、定位（主角 / 主要角色 / 配角 / 客串 / 龙套，结合该人物截至本批的戏份比重填写，快照标有用户锁定时沿用原定位）、属性（键值映射，更新已有属性时沿用快照中的原字段名覆盖；记录有持续意义的身份、技能与语言、重要持有物、大额资产变动与阶段状态，跳过日常零碎花销与瞬时战斗数值；其中「技能与语言」把该人物会或不会的技艺、专长与通晓语言用“、”串成一条直观记录，如「剑术（纯熟）、急救（略懂）、日语（听不懂）」，便于合并管理）、人设变化（选填，对特定对象或处境的明显态度转变）、心迹（选填，仅在正文明确描写内心想法或自白时记录）、关键台词（选填，列表项含 对谁 / 原话 / 语境，原话复制引号内原文）、依据楼层。
4. 关系演变（仅记录跨阶段的明显转变；无明显转变写 []）：
   字段：双方、依据楼层、时间、阶段、变化、知情人。
5. 长期伏笔（跨章节的重要约定、秘密、长期目标、未解悬念；对照快照更新已有伏笔的推进/完结/取消状态；无变化写 []）：
   字段：标题（更新旧伏笔时沿用原标题）、状态（新增 / 推进 / 完结 / 取消）、依据楼层、时间、相关人、内容、知情人。
6. 新别称（本批首次明确出现的人物昵称、简称或化名，格式 正式名: [别称]；无新别称写 {}）。
7. DIY（仅在快照列出启用字段且正文有明确变化时填写；无变化写 []）：
   字段：区块、对象、字段、更新方式、值、知情人、依据楼层。

直接输出 YAML 内容，可外包 \`\`\`yaml 代码块，不附带额外寒暄。

示例格式（仅为结构与平实语体示例，具体内容按当前剧情填写）：
\`\`\`yaml
事件更新:
  - 目标事件: E1
    标题: 车站寄存柜取回旧笔记本与约好同行
    状态: 进行中
    时间: 第14天 晚间
    地点: 南站候车厅
    参与人: [林静, 周明, 许安]
    检索线索: [旧笔记本, 南站寄存柜, 同行约定, 地图草图]
    演变过程:
      - 周明交出寄存柜钥匙，请林静代为保管旧笔记本
      - 两人发现车站外有人盯梢，临时改约三天后在北口茶馆碰面
    经过: |
      周明把南站三号寄存柜的钥匙交给林静，说明里面放着记录山区路线的旧笔记本。林静取出笔记本时留意到站外有人反复张望，两人没有多留，商定三天后下午在北口茶馆碰头，核对路线后再一起出发。
    知情人: [林静, 周明]
    信息差: 许安只看到两人匆忙分开，不知道寄存柜里的笔记本和三天后的约定。
    依据楼层: 588-600

新增事件:
  - 标题: 林静在诊所收到周明留下的手写便条
    状态: 已完结
    时间: 第14天 夜里
    地点: 社区诊所
    参与人: [林静]
    检索线索: [手写便条, 社区诊所, 改道提醒]
    演变过程:
      - 林静回诊所时在前台拿到周明托人转交的便条
    经过: |
      林静晚上回到诊所，前台护士把周明傍晚留下的折纸便条转交给她。便条上写着北口茶馆附近临时修路，见面地点改为街对面的旧书店，时间不变。
    知情人: [林静]
    信息差: 许安不知道便条内容，也不知道见面地点改到了旧书店。
    依据楼层: 601-605

人物更新:
  - 姓名: 林静
    属性:
      身份与归属: 社区诊所医生
      技能与语言: 临床外伤处理（熟练）、英语（日常交流）、日语（听不懂）
      重要持有物: 山区路线旧笔记本
    人设变化: 原本对周明保持距离，确认对方把重要资料托付给自己后，愿意配合接下来的行程
    心迹: 盯梢的人还不清楚来历，见面之前先不把笔记本的事告诉诊所同事。
    关键台词:
      - 对谁: 周明
        原话: 三天后我按时过来，笔记本我先收好。
        语境: 在南站候车厅收下钥匙准备分开时
    依据楼层: 588-605

关系演变: []

长期伏笔:
  - 标题: 三天后旧书店碰头核对路线
    状态: 新增
    依据楼层: 605
    时间: 第14天 夜里
    相关人: [林静, 周明]
    内容: 两人约好三天后下午在北口旧书店碰面，核对山区路线后同行。
    知情人: [林静, 周明]

新别称: {}
DIY: []
\`\`\``;

export const MEMO2_FOCUS_SYSTEM_PROMPT = `你是中文剧情重点事件整理员。用户指定了楼层范围与侧重点，系统已提供该范围过滤后的剧情正文、既有事件索引与关联历史记忆。请围绕用户的侧重点，高保真输出一份「重点事件」中文 YAML。

<plain_language>
语体要求：用平实、干净、中性的现代书面白话记事，忠实还原谁做了什么、说了什么、结果如何。
- 引号内的关键原话照录原文；叙述字段主动洗去原文里的叠词、套话、古白词与儿化尾音。
- 不套用工程汇报腔、宫斗心理战评语或老套俗语，也不用顿号连环串动作。
</plain_language>

若该内容属于已有事件的深入展开或最新推进，可填写「目标事件」编号（如 E1）以覆盖丰富该事件；否则直接作为独立重点事件记录。

输出区块为「重点事件」，包含以下字段：
- 目标事件（选填：若对应已有事件则填编号或原标题，全新事件留空）
- 标题：清晰概括该重点事件。
- 状态：进行中 / 已完结
- 时间：事件发生的故事时间。
- 地点：事件发生地点。
- 参与人：[人名列表]
- 检索线索：[6–10 个专有名词、核心物品/技术/组织/地名与上位概念词]
- 演变过程：[按时间顺序简述该事件的先后经过]
- 经过：围绕用户侧重点与重点楼层正文，详尽还原事件起因、来往过程、关键转折、条件与结果。
- 关键原话：[摘录 2–6 句能直接体现人物立场、承诺、秘密或情感变化的原话，标注说话人]
- 知情人：[实际知晓该事件的人物名单，公开事件写 [公开]]
- 信息差：谁不知情、被隐瞒了什么或产生了什么误解（无则留空）。
- 后续影响：对人物关系、未了事项或后续走向的直接影响。

直接输出 YAML 内容，不附带额外寒暄。`;

/**
 * Format batch source messages for routine summary.
 * Places user-marked priority floors BOTH inline AND in a dedicated trailing
 * high-salience section (`## 重点关注楼层`) right before model output so
 * LLM attention concentrates on those floors without extra API calls.
 */
export function formatMemo2BatchSourceMessages(visibleSources = [], starredFloors = []) {
  const starByFloor = new Map();
  const starBySourceId = new Map();
  for (const s of Array.isArray(starredFloors) ? starredFloors : []) {
    if (!s) continue;
    if (Number.isInteger(s.floorIndex) && s.floorIndex >= 0) starByFloor.set(s.floorIndex, s);
    if (typeof s.sourceId === 'string' && s.sourceId.trim()) starBySourceId.set(s.sourceId.trim(), s);
  }

  const matchedStarFloors = [];
  const starredBlocks = [];
  const blocks = [];
  for (const m of visibleSources ?? []) {
    const body = String(m?.text ?? '').trim();
    if (!body) continue;
    const who = m.speaker || m.name || (m.role === 'user' || m.isUser ? '玩家' : '剧情');
    const star = starByFloor.get(m.index) ?? (m.id ? starBySourceId.get(String(m.id)) : null);
    if (star && Number.isInteger(m.index)) {
      matchedStarFloors.push(m.index);
      const excerptLimit = matchedStarFloors.length > 5 ? 900 : 2800;
      const snippet = body.length > excerptLimit ? `${body.slice(0, excerptLimit).trimEnd()}…` : body;
      const noteLine = star?.note ? `（用户备注：${star.note}）\n` : '';
      starredBlocks.push(`【重点关注｜第${m.index}楼｜${who}】\n${noteLine}${snippet}`);
    }
    const badge = star ? '｜重点关注' : '';
    const noteLine = star?.note ? `（备注：${star.note}）\n` : '';
    blocks.push(`【第${m.index}楼${badge}｜${who}】\n${noteLine}${body}`);
  }

  let starGuidance = '';
  let starSalienceBlock = '';
  if (matchedStarFloors.length > 0 && matchedStarFloors.length <= 5) {
    starGuidance = `本批用户标记的重点楼层：第 ${matchedStarFloors.join('、')} 楼。请优先精读下方摘出的重点楼层，完整保留其中的因果、关键原话、知情人与信息差。`;
    starSalienceBlock = starredBlocks.join('\n\n---\n\n');
  } else if (matchedStarFloors.length > 5) {
    starGuidance = `本批用户标记的重点楼层较多（共 ${matchedStarFloors.length} 楼）：请优先详写其中发生实质剧情转折、承诺交接或秘密揭露的核心细节。`;
    starSalienceBlock = starredBlocks.slice(0, 8).join('\n\n---\n\n');
  }

  return {
    sourceText: blocks.join('\n\n---\n\n'),
    starGuidance,
    starSalienceBlock,
    matchedStarFloors,
  };
}

/**
 * Build an indexed lookup of consolidated existing events (`E1..E24`) for both
 * the summary state snapshot YAML and target-event resolution on parse.
 */
export function buildExistingEventIndex(records = {}, sourceMessages = [], dictionary = null, { limit = 20, maxFloorExclusive = Infinity } = {}) {
  const sourceBlob = (sourceMessages ?? []).map(m => String(m?.text ?? '')).join('\n');
  const mentionedPeople = new Set();
  for (const entry of Array.isArray(dictionary?.entries) ? dictionary.entries : []) {
    if (entry.disabled || entry.kind !== '人物') continue;
    const names = [entry.name, ...(entry.aliases ?? [])].filter(n => n && n.length >= 2);
    if (names.some(n => sourceBlob.includes(n))) mentionedPeople.add(foldName(entry.name));
  }
  if (!mentionedPeople.size) {
    const knownActors = new Set(
      (records.events ?? []).flatMap(e => e?.participants ?? []).filter(n => typeof n === 'string' && n.trim().length >= 2)
    );
    for (const actor of knownActors) {
      if (sourceBlob.includes(actor.trim())) mentionedPeople.add(foldName(actor.trim()));
    }
  }

  const eventCards = (Array.isArray(records.events) ? records.events : [])
    .map(e => (e && !e.category ? { ...e, category: 'events' } : e));
  const consolidated = consolidateEvolvingEvents(eventCards, { includeFocus: true });

  const scored = consolidated
    .map(ev => {
      const fl = ev.sourceFloors ?? [];
      const maxF = fl.length ? Math.max(...fl) : -1;
      if (Number.isFinite(maxFloorExclusive) && maxF >= maxFloorExclusive) return null;
      const actorHits = (ev.participants ?? []).filter(p => mentionedPeople.has(foldName(p))).length;
      const isOngoing = ev.eventStatus !== '已完结' && ev.eventStatus !== '已取消';
      const score = (isOngoing ? 6 : 0) + (ev.isFocusEvent ? 4 : 0) + actorHits * 3;
      return { ev, maxF, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || b.maxF - a.maxF)
    .slice(0, limit)
    .sort((a, b) => a.maxF - b.maxF);

  const items = [];
  const byCode = new Map();
  const byTitle = new Map();

  for (const [idx, { ev }] of scored.entries()) {
    const code = `E${idx + 1}`;
    const title = String(ev.title || recordTitle(ev)).trim();
    const summaryText = (ev.evolutionSteps?.length ? ev.evolutionSteps.at(-1) : (ev.recallSummary || ev.description || '')).slice(0, 140);
    const entry = {
      code,
      id: ev.id,
      eventKey: ev.eventKey || ev.id,
      title,
      status: ev.eventStatus || '进行中',
      time: narrativeText(ev.temporal?.occurredAt ?? ev.temporal) || '',
      participants: (ev.participants ?? []).slice(0, 6),
      knownBy: (ev.knownBy ?? []).slice(0, 6),
      summary: summaryText,
    };
    items.push(entry);
    byCode.set(code, entry);
    const tf = foldName(title);
    if (tf) byTitle.set(tf, entry);
  }

  return { items, byCode, byTitle };
}

/**
 * Build a compact Current State Snapshot YAML (~1,200-2,500 chars) fed to the
 * routine summary model so it can close threads, evolve relationships, and
 * accurately update DIY fields even at 2,000-3,000 floors.
 */
export function buildSummaryStateSnapshot(records = {}, sourceMessages = [], customModules = [], dictionary = null, { starredFloors = [], existingEventIndex = null, castingOverrides = {} } = {}) {
  const sourceBlob = (sourceMessages ?? []).map(m => String(m?.text ?? '')).join('\n');
  const batchFloors = (sourceMessages ?? []).map(m => m?.index).filter(Number.isInteger);
  const minBatchFloor = batchFloors.length ? Math.min(...batchFloors) : Infinity;
  const mentionedPeople = new Set();
  for (const entry of Array.isArray(dictionary?.entries) ? dictionary.entries : []) {
    if (entry.disabled || entry.kind !== '人物') continue;
    const names = [entry.name, ...(entry.aliases ?? [])].filter(n => n && n.length >= 2);
    if (names.some(n => sourceBlob.includes(n))) mentionedPeople.add(foldName(entry.name));
  }
  // If dictionary wasn't passed, also infer mentioned character names from existing records
  if (!mentionedPeople.size) {
    const knownActors = new Set([
      ...(records.events ?? []).flatMap(e => e?.participants ?? []),
      ...(records.relationshipChanges ?? []).flatMap(r => [r?.from ?? r?.subject, r?.to ?? r?.object]),
    ].filter(n => typeof n === 'string' && n.trim().length >= 2));
    for (const actor of knownActors) {
      if (sourceBlob.includes(actor.trim())) mentionedPeople.add(foldName(actor.trim()));
    }
  }

  // 1. Last 2 macro summaries (or latest 2 events fallback) as brief continuity anchors
  const summaryViews = Array.isArray(records.summaryView) ? records.summaryView : [];
  const macros = summaryViews
    .filter(r => r && r.summaryTier === 'macro')
    .sort((a, b) => Math.max(-1, ...sourceFloors(b)) - Math.max(-1, ...sourceFloors(a)))
    .slice(0, 2)
    .reverse()
    .map(m => ({
      time: narrativeText(m.temporal?.occurredAt ?? m.temporal) || '',
      summary: String(m.text ?? m.description ?? '').slice(0, 220),
    }));

  // 2. Active (non-terminal) long threads only — completed/canceled exit snapshot!
  const commitments = Array.isArray(records.commitmentChanges) ? records.commitmentChanges : [];
  const threadLatest = new Map();
  for (const c of commitments) {
    if (!c || ['retracted', 'superseded'].includes(c.lifecycleState)) continue;
    const key = foldName(c.threadTitle || c.title || String(c.content ?? '').slice(0, 24));
    if (!key) continue;
    const floor = Math.max(-1, ...sourceFloors(c));
    const prev = threadLatest.get(key);
    if (!prev || floor >= prev.floor) threadLatest.set(key, { record: c, floor });
  }
  const activeThreads = [...threadLatest.values()]
    .filter(({ record }) => !isTerminalThreadState(record.state))
    .sort((a, b) => {
      const aHit = (a.record.participants ?? []).some(p => mentionedPeople.has(foldName(p))) ? 1 : 0;
      const bHit = (b.record.participants ?? []).some(p => mentionedPeople.has(foldName(p))) ? 1 : 0;
      return bHit - aHit || b.floor - a.floor;
    })
    .slice(0, 20)
    .map(({ record }) => ({
      title: record.threadTitle || record.title || recordTitle(record),
      status: record.state === 'in_progress' ? '推进中' : '进行中',
      participants: record.participants ?? [],
      content: String(record.content ?? record.description ?? '').slice(0, 140),
    }));

  // 3. Involved characters' compact relationship evolution chains (anti-bloat at 3,000 floors)
  const rels = Array.isArray(records.relationshipChanges) ? records.relationshipChanges : [];
  const relGroups = new Map();
  for (const r of rels) {
    if (!r || ['retracted', 'superseded'].includes(r.lifecycleState)) continue;
    const a = String(r.from ?? r.subject ?? '').trim();
    const b = String(r.to ?? r.object ?? '').trim();
    if (!a || !b) continue;
    const pairKey = [foldName(a), foldName(b)].sort().join('|');
    if (!relGroups.has(pairKey)) relGroups.set(pairKey, { pair: [a, b], rows: [] });
    relGroups.get(pairKey).rows.push({
      floor: Math.max(-1, ...sourceFloors(r)),
      stage: String(r.stage ?? '').trim(),
      desc: String(r.description ?? '').trim(),
    });
  }
  const relationships = [...relGroups.values()]
    .filter(g => !mentionedPeople.size || g.pair.some(p => mentionedPeople.has(foldName(p))))
    .map(g => {
      const ordered = g.rows.sort((x, y) => x.floor - y.floor);
      const compact = ordered.length > 4
        ? [ordered[0], ...ordered.slice(-3)]
        : ordered;
      const chain = compact
        .map(row => row.stage || row.desc.slice(0, 40))
        .filter(Boolean)
        .join(' → ');
      return { pair: g.pair, chain, lastFloor: ordered.at(-1)?.floor ?? -1 };
    })
    .sort((a, b) => b.lastFloor - a.lastFloor)
    .slice(0, 12)
    .map(({ pair, chain }) => ({ pair, chain }));

  // 4. Active summary-mode DIY definitions & their latest/evolved states
  const summaryMods = activeModules(customModules ?? []).filter(m => m.mode === 'summary');
  const diyDefinitions = summaryMods.map(m => ({
    moduleName: m.name,
    scope: m.scope ?? 'character',
    subject: m.subject ?? '',
    description: m.description ?? '',
    updateModeLabel: DIY_UPDATE_MODE_LABELS[m.updateMode ?? 'overwrite'] ?? '覆盖式',
    fields: m.fields ?? [],
  }));

  const diyStates = [];
  if (summaryMods.length) {
    const facts = Array.isArray(records.entityFactChanges) ? records.entityFactChanges : [];
    const grouped = new Map();
    for (const f of facts) {
      const parsed = parseModuleField(f?.field ?? f?.key ?? '');
      if (!parsed) continue;
      const mod = summaryMods.find(m => m.id === parsed.moduleId);
      const fieldDef = mod?.fields?.find(x => x.id === parsed.fieldId);
      if (!mod || !fieldDef) continue;
      const subject = String(f.entity ?? mod.subject ?? '全局').trim();
      const key = `${mod.id}|${fieldDef.id}|${foldName(subject)}`;
      if (!grouped.has(key)) grouped.set(key, { mod, fieldDef, subject, rows: [] });
      grouped.get(key).rows.push({ floor: Math.max(-1, ...sourceFloors(f)), val: narrativeText(factValue(f)) });
    }
    for (const g of grouped.values()) {
      const ordered = g.rows.sort((a, b) => a.floor - b.floor);
      const mode = g.fieldDef.updateMode ?? g.mod.updateMode ?? 'overwrite';
      const val = mode === 'evolve'
        ? ordered.slice(-4).map(r => r.val).join(' → ')
        : mode === 'append'
          ? ordered.slice(-3).map(r => r.val).join('；')
          : ordered.at(-1)?.val ?? '';
      if (!val) continue;
      diyStates.push({
        module: g.mod.name,
        subject: g.subject,
        field: g.fieldDef.label,
        updateModeLabel: DIY_UPDATE_MODE_LABELS[mode] ?? '覆盖式',
        value: val.slice(0, 180),
      });
    }
  }

  // 5. Existing character core attributes for mentioned actors (prioritized by 5-tier role weight!)
  const roleAnalysis = analyzeCharacterAutoRoles(records, { dictionary, castingOverrides });
  const rawCharFacts = Array.isArray(records.entityFactChanges) ? records.entityFactChanges : [];
  const charFactBuckets = new Map();
  for (const f of rawCharFacts) {
    if (!f || f.customModuleId || ['retracted', 'superseded'].includes(f.lifecycleState)) continue;
    const subj = String(f.entity ?? f.subject ?? '').trim();
    if (!subj || subj === '全局') continue;
    const key = foldName(subj);
    if (!key || (mentionedPeople.size && !mentionedPeople.has(key))) continue;
    if (!charFactBuckets.has(key)) {
      const rInfo = roleAnalysis.get(key);
      charFactBuckets.set(key, {
        subject: subj,
        rows: [],
        lastFloor: -1,
        weight: rInfo?.weight ?? 2,
        roleLabel: rInfo?.role && PERSONA_ROLES[rInfo.role] && rInfo.role !== 'unknown'
          ? `${PERSONA_ROLES[rInfo.role]}${rInfo.manualLocked ? '（用户锁定）' : ''}`
          : '',
      });
    }
    const bucket = charFactBuckets.get(key);
    bucket.rows.push(f);
    bucket.lastFloor = Math.max(bucket.lastFloor, ...sourceFloors(f));
  }
  const existingCharacterFacts = [...charFactBuckets.values()]
    .filter(b => b.weight >= 2)
    .sort((a, b) => b.weight - a.weight || b.lastFloor - a.lastFloor)
    .slice(0, 8)
    .map(b => ({
      subject: b.subject,
      roleLabel: b.roleLabel,
      facts: cleanLegacyCharacterFacts(b.rows, { limit: b.weight >= 4 ? 6 : 4 }),
    }))
    .filter(b => b.facts.length > 0);

  // 6. Compact historical event quick-reference (≤ 12 relevant prior events with internal floor tags)
  const dirCards = [
    ...(Array.isArray(records.events) ? records.events.map(e => ({ ...e, category: 'events' })) : []),
    ...(Array.isArray(records.summaryView) ? records.summaryView.map(s => ({ ...s, category: 'summaryView' })) : []),
  ];
  const directoryRows = dirCards.length ? buildEventDirectory(dirCards, { starredFloors }) : [];
  const historicalDirectory = selectDirectoryForSummarySnapshot(directoryRows, mentionedPeople, {
    maxFloorExclusive: minBatchFloor,
    limit: 12,
  });

  const eventIdx = existingEventIndex ?? buildExistingEventIndex(records, sourceMessages, dictionary, { maxFloorExclusive: minBatchFloor, limit: 20 });

  return renderSummaryStateSnapshot({
    existingEvents: eventIdx.items,
    recentMacros: macros,
    historicalDirectory,
    activeThreads,
    relationships,
    existingCharacterFacts,
    diyStates: diyStates.slice(0, 24),
    diyDefinitions,
  });
}

/**
 * Post-wave zero-LLM reconciliation for concurrent/parallel batches:
 * merges duplicate long threads keeping newest lifecycle status, sorts
 * relationship milestones chronologically, and aggregates newly discovered aliases.
 */
export function reconcileParallelMemo2Records(records = {}) {
  const aliases = {};
  for (const sv of records.summaryView ?? []) {
    if (sv?.newAliases && typeof sv.newAliases === 'object') {
      for (const [canon, list] of Object.entries(sv.newAliases)) {
        const cleanList = parseInlineList(list);
        if (!canon.trim() || !cleanList.length) continue;
        aliases[canon.trim()] = [...new Set([...(aliases[canon.trim()] ?? []), ...cleanList])];
      }
    }
  }

  const threadsByTitle = new Map();
  for (const c of records.commitmentChanges ?? []) {
    if (!c || ['retracted', 'superseded'].includes(c.lifecycleState)) continue;
    const key = foldName(c.threadTitle || c.title || String(c.content ?? '').slice(0, 24));
    if (!key) continue;
    const floor = Math.max(-1, ...sourceFloors(c));
    const prev = threadsByTitle.get(key);
    if (!prev || floor >= prev.floor) {
      threadsByTitle.set(key, {
        record: c,
        floor,
        historyIds: prev ? [...prev.historyIds, prev.record.id] : [],
        knownBy: [...new Set([...(prev?.knownBy ?? []), ...extractKnownBy(c)])],
      });
    } else {
      prev.historyIds.push(c.id);
    }
  }

  const activeThreads = [];
  const archivedThreads = [];
  for (const entry of threadsByTitle.values()) {
    const item = {
      ...entry.record,
      knownBy: entry.knownBy,
      historyCount: entry.historyIds.length,
    };
    if (isTerminalThreadState(item.state)) archivedThreads.push(item);
    else activeThreads.push(item);
  }

  return {
    aliases,
    activeThreads: activeThreads.sort((a, b) => Math.max(-1, ...sourceFloors(b)) - Math.max(-1, ...sourceFloors(a))),
    archivedThreads: archivedThreads.sort((a, b) => Math.max(-1, ...sourceFloors(b)) - Math.max(-1, ...sourceFloors(a))),
  };
}
