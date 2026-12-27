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
import { DIY_UPDATE_MODE_LABELS, isTerminalThreadState, foldThreads, renderThreadParts, consolidateEvolvingEvents, cleanLegacyCharacterFacts } from './memo2-schema.js';
import { annotateProvenance, relationshipWindow, retainEvidence } from './memo2-context.js';
import { clipNarrative } from './memo2-render.js';
import { sourceFloors, narrativeText, recordTitle } from './product-narrative.js';
import { foldName } from './persona-identity.js';
import { estimateUnits } from './utils.js';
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
  'dw_b1_hud',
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
  out = out.replace(/<(?:think|thinking|qj_think|UpdateVariable|JSONPatch|status_bar|dw_b1_hud|kyoko_note|kyoko1_note|wave_plan)(?:\s[^>]*)?>[\s\S]*$/iu, '');

  // Preserve <parallel_line> with a clear heading so the summary keeps off-stage subplots
  out = out.replace(PARALLEL_OPEN_RE, '\n【平行线剧情】\n').replace(PARALLEL_CLOSE_RE, '\n');
  out = out.replace(UNWRAP_STORY_TAGS_RE, '\n');

  if (stripBilingual) {
    const withoutBilingual = out.replace(BILINGUAL_REPEAT_RE, '\n');
    const cjkChars = (withoutBilingual.match(/[一-鿿]/g) ?? []).length;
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

export const MEMO2_SUMMARY_SYSTEM_PROMPT = `请把这几楼的故事记下来，留给下次接着写的人。隔些日子再翻到这里，最好还能看出那个人当时为什么改了主意，两人分别时又有什么话没说完。

用平常说话的语气，忠实地记下每一段情节，包括人物之间的亲密时刻。遇到阴暗的经历或激烈的冲突，也请平静地记下当事人的举动和回应，交代清楚后果。即使有些细节读来难受，也原样保留，不淡化或跳过。是非留给读者判断。人物没说出口的心思，只有原文写明了才记。

怎样分出一件事

先读完这一批，再回头看看已有事件。接着上回往下写的，放进「事件更新」，「目标事件」照抄编号（如 E1）或原标题。从这次有变化的地方写起，时间也用这一段的故事时间。另起的一件事放进「新增事件」。两件事碰巧写在同一楼，各有各的结果，就分开记。

一大段日常里，有时最值得记的只有轻轻带过的一两句。比如两个人向来一起回家，这回一个人说，以后散场就各自走吧。若这句话悄悄改变了往后的安排，或留下一个待解的疑问，请把它单独写成一条事件，标出说这句话的楼层。就算这几楼没人标过重点，这条线索也值得给 4 或 5 分。平常的来往几句就能交代清楚。

每件事都填 salience，用 1 到 5 的整数表示它对后文有多重要。顺带一提的小事给 1，日常有了进展给 2。情况有了明确变化给 3。留下待解的线索，或有人从此多知道了一件会影响选择的事，给 4。一件事决定了故事往后怎么走，或让人再也回不到从前，给 5。人物更新和关系演变也照这个意思打分，每条长期伏笔同样要填。

看一眼「标题」就能认出是哪件事，往后翻找起来会方便得多。「演变过程」按先后用三五条短句点出关键节点就行，不用把「经过」整段重抄一遍；「经过」把前因、转折和结果写实。有人改了主意，就留住让他改口的那句话或那个举动。标了重点的楼层值得再读一遍。状态写「进行中」或「已完结」，已有的事明确撤销了就写「已取消」。「检索线索」挑原文里日后能搜到的具体叫法，新增事件尽量选 4 到 8 个，不够就照实写。「依据楼层」只填这批里能对上这件事的楼号或范围。

看看这件事是否接上了已有的未了事项。确实在说同一件事，才把那条伏笔的 thread_id 原样放进事件的 thread_ids 列表。仅仅是同一个人露面，或刚好在同一楼，还不能算。没有把握就填 []。

谁知道了什么

把「参与人」和「知情人」分开想。一个人在场，也可能只听到了最后半句。沿着消息传来的顺序，写清他当时到底听到了哪一层。传闻保留来处，猜测也留着猜测的口气。确实公开的事，知情人写 [公开]。两边还没通消息，就各写各的经过。

有人在对话或来信里说起另一位不在场人物的近况与经历时，「经过」别只记一句「两人在屋里聊了一下午」，要把信里或口中交代的具体事实和转折写实；不在场但被重点谈及的人物放进事件的「涉及人物」。只要消息来源可靠，那位不在场人物已经发生的变化同样写进「人物更新」，两人关系因此改变的也照常写进「关系演变」，「时间」写那段变化发生或传到时的故事时间，「知情人」按实际知道这件事的人填写。

这一段结束时，还有谁蒙在鼓里？把还没解开的误会和仍未传到的消息写进「信息差」。每小句都从具体人名写起，接着说这个人不知道什么，或误以为什么。怀疑也写清是谁在怀疑。小句之间用中文分号「；」隔开。已经说清的部分写回「经过」，把得知实情的人列进「知情人」。没有信息差就留空。

「关键原话」挑 1 到 3 句能听出当时意思的话，注明说话人。引号里的字照原文抄，连停顿用的标点和原来的换行也留着。原话里有冒号或换行时，照例子把原文缩进写在下一行。竖线跟在栏名的冒号后面，下面紧接正文。没有原话就省去这一栏，不留空段或单独的竖线。

人物和他们之间的事

读完这几楼，你对哪个人多了一点了解？把新发现写在「人物更新」里。只出现一次、连名字也没留下的过客，写在经过里就好。「姓名」用原来的正式名。用户锁定过「定位」的，照原样写。其余看故事到这里一直跟着谁走。中心人物用「主角」，经常左右事情发展的人用「主要角色」。有自己一段故事的可以写「配角」，短暂出场的按戏份写「客串」或「龙套」。

「属性」沿用已有的名字，哪一项变了就写哪一项。身份有变或旧称停用，写清现在的「身份与归属」。「技能与语言」合写一行，中间用顿号隔开。偶尔路过的地方记在事件里，确认长期住下或固定在一处工作，才单列「常驻地点」，在这一条写 kind: stationary。给人物留下长久影响的变化可单列一条，写 kind: durable。带 kind 的一条只写一个属性。一时的近况另记，以前那件重要的事仍留在原处。

再普通的东西，只要牵动后面的故事，就在「重要持有物」里记下谁交给了谁。接手的人名下写明现由谁保管，交出的人名下也写清去向。东西丢了，写清是谁弄丢的。已经归还或用完的，记到那一次为止。
有 item_id 就沿用原编号。交出和接手的人各记一条，「属性」里只放这一件，其余栏跟「属性」对齐。交出的人写 op: TRANSFER_OUT。接手的这条用 from 写明谁交来的，recipient 和 holder 填接收和保管的人，添上 tracked: true。转交用 op: TRANSFER。若是赠送就用 op: GIFT，代管用 op: CUSTODY。遗失写 op: LOSS。归还用 op: RETURN，用完用 op: CONSUME。没有编号就用白话写清来去。

「人设变化」写明他对谁的态度变了，前后有什么不同。「心迹」留给原文里明说的念头或自白。「关键台词」只在事件「关键原话」里没抄过这句、又特别能看出人物性格时再补，注明对谁说和当时语境，同一句话不两处重复抄。没有这些内容就略过相应的栏。

两个人从此换了相处方式，才写「关系演变」。「双方」填两个人的名字，用「阶段」点明现在是什么关系。「变化」讲清哪件事让他们走到了这一步。写上「时间」和「依据楼层」，再看「知情人」里该有谁。拌了几句嘴，过后相处如常，写「关系演变: []」就好。

有些事眼前告一段落，还有一句话留待以后兑现。把它记到「长期伏笔」里。第一次写，状态填「新增」。thread_id 和 prev_ref 都照例子留一对空引号。「原始约定」只在这时写一次，有原话就照原文抄。写清谁答应了谁，等到什么情况才算数。连怎么称呼对方也有约定的话，一并记下。若是尚未解开的疑问，就写最初让人起疑的事实。「最新动向」写眼下到了哪一步。
接着写旧事，沿用原标题。从这件事最近一条记录里照抄 thread_id 和 prev_ref，有 epoch 也一并抄上。原先的话留在原处，这次省去「原始约定」，把新进展写在「最新动向」。事情还在往前走，状态写「推进」。有了结果写「完结」，明确作罢才写「取消」。

写人物或关系时，有能说明这次变化的旧记录，就把它的编号照抄进 proof_refs 列表。写长期伏笔也一样。没有就填 []，楼号仍写在「依据楼层」里。
「新别称」只收这次确认的新叫法，按「正式名: [别称]」写。
有可用的 DIY 栏目，故事里又有了相应的变化，就在 DIY 下另起一条。照着给出的「区块」找到「对象」和「字段」，沿用「更新方式」，写下这次的「值」。再补上「知情人」和「依据楼层」。

请直接交一份紧凑的中文 YAML。篇幅跟着事情分量走，平常来往两三句带过就好，没有用到的空字段（像空的 thread_ids、proof_refs、信息差）直接省去不写。同一个人这批变了几项常规属性，合在一条「人物更新」里写完，只有需要标 kind: durable 或 kind: stationary 时再单起一条。下面七个主标题留着，没内容写 [] 或 {}，每层缩进两个空格。

\`\`\`yaml
事件更新:
  - 目标事件: E1
    salience: 3
    标题: 林静和周明把周五的合唱排练提前了一小时
    状态: 进行中
    时间: 第14天 晚间
    地点: 城南活动中心
    参与人: [林静, 周明]
    检索线索: [城南活动中心, 周五, 合唱排练, 六点]
    演变过程:
      - 林静得知周五场地只能用到七点
      - 周明同意改到六点并通知其他人
    经过: |
      林静到城南活动中心确认场地七点就得腾出来，两人商量后把周五排练提前到六点，由周明通知大家。
    知情人: [林静, 周明]
    信息差: 许安还不知道排练提前了；陈青以为周五仍是七点开始。
    依据楼层: 588-600

新增事件:
  - 标题: 林静接手保管合唱团的试唱录音
    salience: 4
    状态: 已完结
    时间: 第14天 夜里
    地点: 城南活动中心
    参与人: [林静, 周明]
    检索线索: [城南合唱团, 试唱录音, 林静, 周明]
    演变过程:
      - 周明把试唱录音交给林静
      - 林静答应外放前先征得本人同意
    经过: |
      林静接任领队后，周明把原本自己保管的试唱录音交给了她。林静当面答应，以后要给别人听会先问过唱的人。
    关键原话:
      - 说话人: 林静
        原话: |-
          录音就放我这边吧。要给别人听，我会先问过唱的人。
    知情人: [林静, 周明]
    依据楼层: 601-605

人物更新:
  - 姓名: 林静
    定位: 主要角色
    salience: 4
    属性:
      身份与归属: 接任城南合唱团领队
      技能与语言: 合唱指挥、英语会话
      重要持有物: 从周明手里接过全团的试唱录音，现由她保管
    人设变化: 以前只管自己所在的声部，现在愿意接下全团的事
    心迹: 她想，自己当初试唱时也在意会有谁听见。
    依据楼层: 601-605
  - 姓名: 周明
    salience: 2
    属性:
      重要持有物: 试唱录音已交给林静，自己不再保管
    依据楼层: 601-605

关系演变: []

长期伏笔:
  - 标题: 试唱录音给别人听之前先问本人
    salience: 4
    状态: 新增
    依据楼层: 605
    时间: 第14天 夜里
    相关人: [林静, 周明]
    原始约定: 林静答应周明：“录音就放我这边吧。要给别人听，我会先问过唱的人。”
    最新动向: 林静已经接手保管录音，还没有人来问能不能听。
    知情人: [林静, 周明]

新别称: {}
DIY: []
\`\`\``;

export const MEMO2_FOCUS_SYSTEM_PROMPT = `请把用户想细看的这件事单独写下来。带着用户关心的问题细读选中的几楼。以前的笔记用来认人和理清来由，事情写到哪一步，以这几楼的正文为准。

留心那些让人回头想一想的细节。一个人答应得很快，临走却又多问了一句，那句问话有时比前面一整段谈话都要紧。把这样的细处写进标题和经过里，让读者看得出事情是怎么转向的。写到托付，留住当时说好的条件。东西转了手，交代谁给了谁，最后归谁保管。后来若是归还或遗失，也写明是谁还给了谁，或是谁弄丢的。

请用平常的话把这段故事从头到尾记全。亲密的情节照实写，遇到阴暗的经历或激烈的冲突也一样。写清人当时的反应，保留原文里难以启齿的细节，不粉饰或略过。平静地写出后果，把评判留给读者。情绪有变化时，照着原文写出转折发生的那一刻。原文只写了一个动作，就把那个动作写准，给人物没说出口的心思留点余地。

只交一份中文 YAML。「重点事件」下面直接写这一件事，每层缩进两个空格。接着已有事件写，在「目标事件」填原编号或原标题。若是新事，省去这一行。状态写「进行中」或「已完结」。

salience 填 1 到 5 的整数，看后面有多依赖这件事。小插曲给 1，日常进展给 2。情况有了明确变化给 3。一两句轻声带过的话，若埋下线索或让某个人知道了旁人还不知道的事，就值得单独写，给 4。决定了后来的走向或已经无法挽回的转折给 5。
thread_ids 里只放跟这件事直接相关的未了伏笔编号，照抄已有的 thread_id。同一个人出现过还不够，拿不准就填 []。

「检索线索」尽量挑 6 到 10 个正文里找得到的具体叫法，少些也照实写。「演变过程」按先后分行记。「经过」围绕用户关心的地方展开。「后续影响」写已经能看出的变化，仍然悬着的问题就留着。
「关键原话」选 2 到 6 句能听出人物立场或心情的话，注明说话人。把引号里的原话逐字抄下，冒号和换行也保留。只有一句就用这一句。用了竖线，就把它写在栏名的冒号后面，下一行缩进写原文。没有原话就省去整栏，不留空段或单独的竖线。

看看每个人是从哪里听说这件事的。「知情人」写实际知道的人，已经公开的写 [公开]。有人只听到半句话，就在「经过」里写清他听到了哪一半。「信息差」留给还没弄清的部分。每小句从具体人名写起，写出这个人不知道什么，或误以为什么。若只是怀疑，就明说是怀疑。各句用中文分号「；」隔开，已经澄清的事移回「经过」。没有信息差就留空。

若是对话或来信里谈起另一位不在场人物的经历与变化，把交代出的具体事实写进「经过」，并把那位不在场人物放进「涉及人物」，但「知情人」仍只写实际知晓这件事的人。

下面假定已有事件 E1 写的是合唱团排练，T1 是先征得试唱者同意的约定。换成眼前这段故事时，名字和编号都以这次给出的为准。

\`\`\`yaml
重点事件:
  目标事件: E1
  salience: 4
  thread_ids: [T1]
  标题: 许安只答应让林静一个人听试唱录音
  状态: 进行中
  时间: 第15天 傍晚
  地点: 城南活动中心
  参与人: [许安, 林静]
  检索线索:
    - 城南活动中心
    - 合唱团
    - 周五排练
    - 试唱录音
    - 许安
    - 林静
  演变过程:
    - 林静问起周五排练时能不能放许安的试唱录音
    - 许安说只给林静一个人听
  经过: |
    合唱团散场后，林静问许安，周五排练时大家能不能一起听她的试唱录音。许安只同意给林静一个人听。林静听明白了，当晚就改了安排。
  关键原话:
    - 说话人: 林静
      原话: |-
        那周五大家一起听，行吗？
    - 说话人: 许安
      原话: |-
        我是说，只给你一个人听。
  知情人: [许安, 林静]
  信息差: 周明还不知道许安只同意林静听；陈青以为周五能听到许安的录音。
  后续影响: 林静把许安的录音从周五要放的几段里撤了下来。
\`\`\``;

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
const summaryExcerpts = new WeakMap();

function summaryExcerpt(ev) {
  const text = ev.description || ev.recallSummary || ev.evolutionSteps?.at(-1);
  const options = { beats:ev.beats, provenance:ev.provenance };
  const key = ev.beats?.[0]?.sourceRefs;
  if (!Array.isArray(key)) return clipNarrative(text,140,options);
  const proof = r => [r.salience,r.provenance?.linked,r.provenance?.asymmetric,r.provenance?.anchors];
  const fingerprint = JSON.stringify([proof(ev),ev.beats.map(b=>[b.description,proof(b)])]);
  const hit = summaryExcerpts.get(key);
  if (hit?.text===text && hit?.fingerprint===fingerprint) return hit.value;
  const value = clipNarrative(text,140,options);
  summaryExcerpts.set(key,{text,fingerprint,value});
  return value;
}

function snapshotSignals(records, sourceMessages, dictionary, cast) {
  const names = new Set(cast);
  const text = sourceMessages.map(m => [m?.speaker, m?.text].join('\n')).join('\n').normalize('NFKC').toLowerCase();
  const starts = new Map(), hits = new Set(), seen = new Set(), actors = new Set(), groups = [];
  function register(value) {
    if (Array.isArray(value)) {
      for (const name of value) register(name);
    } else if (typeof value === 'string' && value && !seen.has(value)) {
      seen.add(value);
      const term = value.trim().normalize('NFKC').toLowerCase();
      if (!term) return;
      if (term.length < 2 || text.length < 1024) {
        if (text.includes(term)) hits.add(value);
        return;
      }
      const first = term.charCodeAt(0) * 65536 + term.charCodeAt(1);
      if (!starts.has(first)) starts.set(first, []);
      starts.get(first).push({term,value});
    }
  }
  function group(primary, aliases, person = true) {
    const options = [primary, ...parseInlineList(aliases)];
    register(options);
    groups.push({ options, person });
  }
  function cues(r) {
    return [r.threadTitle, r.title, r.searchCues, r.cues, r.tags, r.aliases, r.immutable_anchor?.terms,
      r.immutable_anchor?.triggers, r.immutable_anchor?.naming_constraints, r.mutable_progress?.next_trigger];
  }
  for (const entry of dictionary?.entries ?? []) {
    if (entry && !entry.disabled) group(entry.name, entry.aliases, entry.kind === '人物' || !entry.kind);
  }
  for (const row of records.summaryView ?? []) {
    for (const [name, aliases] of Object.entries(row?.newAliases ?? {})) group(name, aliases);
  }
  for (const category of ['events','commitmentChanges','relationshipChanges']) {
    for (const row of records[category] ?? []) {
      if (!row) continue;
      if (category === 'relationshipChanges') {
        actors.add(row.from ?? row.subject);
        actors.add(row.to ?? row.object);
      } else {
        for (const r of row.beats?.length ? [row, ...row.beats] : [row]) {
          for (const p of r.participants ?? []) actors.add(p);
          for (const p of r.subjects ?? []) actors.add(p);
          register(cues(r));
        }
      }
    }
  }
  for (const name of actors) register(name);
  for (let i = 0; starts.size && i + 1 < text.length; i++) {
    const first = text.charCodeAt(i) * 65536 + text.charCodeAt(i + 1);
    const bucket = starts.get(first);
    if (!bucket) continue;
    for (let j = bucket.length - 1; j >= 0; j--) {
      if (!text.startsWith(bucket[j].term, i)) continue;
      hits.add(bucket[j].value);
      bucket.splice(j, 1);
    }
    if (!bucket.length) starts.delete(first);
  }
  const any = v => Array.isArray(v) ? v.some(any) : hits.has(v);
  for (const name of actors) if (hits.has(name)) names.add(foldName(name));
  for (const { options, person } of groups) if (any(options)) for (const alias of options) if (alias) {
    hits.add(alias);
    if (person) names.add(foldName(alias));
  }
  const actorHits = r => [...(r.participants ?? []), ...(r.subjects ?? [])].reduce((n, p) => n + Number(names.has(foldName(p))), 0);
  return { names, actorHits, cue: r => any(cues(r)) };
}

function snapshotVisible(r, before, keepRevocations = false) {
  return r && (!r.revoked || keepRevocations) && !r.hidden && !r.is_hidden && !['retracted','superseded'].includes(r.lifecycleState)
    && (!Number.isFinite(before) || !(r.observed_tick >= before || r.tick >= before || r.floorRange?.[1] >= before ||
      r.floorSpans?.some(span => span?.[1] >= before) || r.sourceRefs?.some(ref => ref?.index >= before) ||
      sourceFloors(r).some(f => f >= before)));
}

function snapshotIndex(items) {
  const byCode = new Map(), byTitle = new Map();
  for (const entry of items) {
    byCode.set(entry.code, entry);
    const key = foldName(entry.title);
    if (key) byTitle.set(key, byTitle.has(key) ? null : entry);
  }
  return { items, byCode, byTitle };
}

function snapshotEvents(records, before, lexicon) {
  return consolidateEvolvingEvents((records.events ?? []).filter(e => snapshotVisible(e, before))
    .map(e => e.category === 'events' ? e : { ...e, category: 'events' }), { includeFocus: true, lazySummary: true, lexicon });
}

export function buildExistingEventIndex(records = {}, sourceMessages = [], dictionary = null, { limit = Infinity, maxFloorExclusive = Infinity, preparedEvents, cast, signals } = {}) {
  const { actorHits, cue } = signals ?? snapshotSignals(records, sourceMessages, dictionary, cast);
  const consolidated = preparedEvents ?? snapshotEvents(records, maxFloorExclusive, dictionary);
  const scored = [];
  for (const ev of consolidated) {
    const maxF = Math.max(-1, ...(ev.sourceFloors ?? []));
    if (maxF >= maxFloorExclusive) continue;
    const overlap = actorHits(ev) + Number(cue(ev) || ev.beats?.some(cue));
    const active = ev.eventStatus !== '已完结' && ev.eventStatus !== '已取消' && !isTerminalThreadState(ev.state) && !isTerminalThreadState(ev.eventStatus);
    const score = Number(active) * 6 + Number(ev.isFocusEvent) * 4 + overlap * 3 + (ev.salience ?? 0) + Number(!!ev.provenance?.linked);
    scored.push({ ev, maxF, score, required: active && overlap > 0 });
  }
  scored.sort((a, b) => b.required - a.required || b.score - a.score || b.maxF - a.maxF);
  const items = [];
  for (const { ev, required, maxF } of scored) {
    if (!required && items.length >= limit) break;
    let summary;
    items.push({
      code: 'E' + (items.length + 1),
      id: ev.id,
      eventKey: ev.eventKey || ev.id,
      title: String(ev.title || recordTitle(ev)).trim(),
      status: ev.eventStatus || '进行中',
      time: narrativeText(ev.temporal?.occurredAt ?? ev.temporal) || '',
      participants: ev.participants ?? [],
      subjects: ev.subjects,
      knownBy: ev.knownBy ?? [],
      get summary() { return summary ??= summaryExcerpt(ev); },
      required, maxF,
    });
  }
  return snapshotIndex(items);
}

const snapshotCache = new WeakMap();

/**
 * Build a compact Current State Snapshot YAML (~1,200-2,500 chars) fed to the
 * routine summary model so it can close threads, evolve relationships, and
 * accurately update DIY fields even at 2,000-3,000 floors.
 */
export function buildSummaryStateSnapshot(records = {}, sourceMessages = [], customModules = [], dictionary = null, { starredFloors = [], existingEventIndex = null, castingOverrides = {}, returnPlan = false, snapshotBudgetUnits = 12000 } = {}) {
  const batchFloors = sourceMessages.map(m => m?.index).filter(Number.isInteger);
  const minBatchFloor = batchFloors.length ? Math.min(...batchFloors) : Infinity;
  const cacheable = !returnPlan && !existingEventIndex && sourceMessages.length && Array.isArray(starredFloors);
  const signature = [];
  if (cacheable) {
    signature.push(JSON.stringify([sourceMessages.map(m=>[m?.index,m?.speaker,m?.text]),customModules,dictionary,starredFloors,castingOverrides,snapshotBudgetUnits]));
    for (const rows of [records.events,records.summaryView,records.commitmentChanges,records.entityFactChanges,records.relationshipChanges,records.personaChanges,records.performanceHints]) {
      if (!Array.isArray(rows)) {
        signature.push(JSON.stringify(rows));
        continue;
      }
      signature.push(rows.length);
      for (const row of rows) signature.push(JSON.stringify(row));
    }
    const cached = snapshotCache.get(sourceMessages);
    if (cached?.signature.length === signature.length && signature.every((part,i)=>part===cached.signature[i])) return cached.text;
  }
  records = { ...records };
  for (const key of ['events', 'summaryView', 'commitmentChanges', 'entityFactChanges', 'relationshipChanges', 'performanceHints', 'personaChanges']) {
    if (Array.isArray(records[key])) records[key] = records[key].filter(r => snapshotVisible(r, minBatchFloor, key === 'entityFactChanges'));
  }
  const signals = snapshotSignals(records, sourceMessages, dictionary);
  const mentionedPeople = signals.names;

  // 1. Last 2 macro summaries (or latest 2 events fallback) as brief continuity anchors
  const summaryViews = Array.isArray(records.summaryView) ? records.summaryView : [];
  const macros = summaryViews
    .filter(r => r?.summaryTier === 'macro')
    .sort((a, b) => Math.max(-1, ...sourceFloors(b)) - Math.max(-1, ...sourceFloors(a)))
    .slice(0, 2)
    .reverse()
    .map(m => ({
      time: narrativeText(m.temporal?.occurredAt ?? m.temporal) || '',
      summary: clipNarrative(m.text ?? m.description ?? '', 220),
    }));

  // 2. Active (non-terminal) long threads only — completed/canceled exit snapshot!
  const commitments = records.commitmentChanges ?? [];
  const folded = foldThreads(commitments, { asOf: minBatchFloor - 1 });
  const cueRefs = new Set(commitments.filter(signals.cue).map(r => r.id).filter(Boolean));
  const activeThreads = folded
    .filter(record => !isTerminalThreadState(record.state))
    .map(record => {
      const overlap = signals.actorHits(record) + Number(signals.cue(record) || record.history.some(h => cueRefs.has(h.ref)));
      return {
        record,
        required: overlap > 0,
        score: overlap * 3 + (record.salience ?? 0),
        thread_id: record.thread_id,
        epoch: record.epoch,
        prev_ref: record.mutable_progress.ref,
        title: record.threadTitle || record.title || recordTitle(record),
        status: record.state === 'in_progress' ? '推进中' : '进行中',
        participants: record.participants ?? [],
      };
    })
    .sort((a, b) => b.required - a.required || b.score - a.score || b.record.mutable_progress.tick - a.record.mutable_progress.tick);

  // 3. Involved characters' compact relationship evolution chains (anti-bloat at 3,000 floors)
  const rels = Array.isArray(records.relationshipChanges) ? records.relationshipChanges : [];
  const roots = folded.filter(t => !isTerminalThreadState(t.state) && !t.ambiguous);
  const proofs = roots.some(t => t.proof_refs?.length || t.history?.some(h=>h.proof_refs?.length))
    ? retainEvidence([...commitments,...rels,...(records.entityFactChanges ?? []),...(records.events ?? [])],roots) : null;
  const relGroups = new Map();
  for (const r of rels) {
    if (!r || r.revoked || r.hidden || r.is_hidden || ['retracted','superseded'].includes(r.lifecycleState)) continue;
    if (!String(r.stage ?? '').trim() && !String(r.description ?? '').trim()) continue;
    const a = String(r.from ?? r.subject ?? '').trim();
    const b = String(r.to ?? r.object ?? '').trim();
    if (!a || !b) continue;
    const pairKey = JSON.stringify([r.scopeKey ?? r.scope,r.branch,r.visibility,r.epoch,r.relation_id ?? r.relationKey,[foldName(a),foldName(b)].sort()]);
    if (!relGroups.has(pairKey)) relGroups.set(pairKey, { pair: [a, b], rows: [] });
    relGroups.get(pairKey).rows.push({
      floor: Math.max(-1, ...sourceFloors(r)),
      stage: String(r.stage ?? '').trim(),
      record:r,
    });
  }
  const relationships = [...relGroups.values()]
    .filter(g => !mentionedPeople.size || g.pair.some(p => mentionedPeople.has(foldName(p))))
    .map(g => {
      const ordered = g.rows.sort((x, y) => x.floor - y.floor);
      const compact = relationshipWindow(ordered.map(r=>r.record),4,proofs);
      const chain = compact.rows
        .map(row => compact.durable(row) && row.description?.trim() ? row.description
          : String(row.stage ?? '').trim() || String(row.description ?? '').trim().slice(0,40))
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
  const preparedEvents = snapshotEvents(records, Infinity, dictionary);
  annotateProvenance(preparedEvents, folded.filter(t => !isTerminalThreadState(t.state)));
  const roleAnalysis = analyzeCharacterAutoRoles(records, { dictionary, castingOverrides, preparedEvents });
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
      facts: cleanLegacyCharacterFacts(b.rows, { limit: b.weight >= 4 ? 6 : 4, asOf: minBatchFloor - 1, retainedIds: proofs }),
    }))
    .filter(b => b.facts.length > 0);

  // 6. Compact historical event quick-reference (≤ 12 relevant prior events with internal floor tags)
  const dirCards = [
    ...(Array.isArray(records.events) ? records.events.map(e => ({ ...e, category: 'events' })) : []),
    ...(Array.isArray(records.summaryView) ? records.summaryView.map(s => ({ ...s, category: 'summaryView' })) : []),
  ];
  const directoryRows = dirCards.length ? buildEventDirectory(dirCards, { starredFloors, deltaEvents: preparedEvents }) : [];
  const historicalDirectory = selectDirectoryForSummarySnapshot(directoryRows, mentionedPeople, {
    maxFloorExclusive: minBatchFloor,
    limit: 12,
  });

  const eventIdx = existingEventIndex ?? buildExistingEventIndex(records, sourceMessages, dictionary, { maxFloorExclusive: minBatchFloor, preparedEvents, signals });
  const events = eventIdx.items;
  const requiredEvents = events.filter(e => e.required !== false);
  const otherEvents = events.filter(e => e.required === false);
  const requiredThreads = activeThreads.filter(t => t.required).length;
  const otherThreads = activeThreads.length - requiredThreads;
  const coreExtras = { existingCharacterFacts, relationships, diyDefinitions };
  const coreExtraCount = Object.values(coreExtras).reduce((n, a) => n + a.length, 0);
  const tailExtras = { diyStates: diyStates.slice(0, 24), recentMacros: events.length ? [] : macros.slice().reverse(), historicalDirectory };
  const tailExtraCount = Object.values(tailExtras).reduce((n, a) => n + a.length, 0);
  const details = requiredThreads + requiredEvents.length;
  const max = otherThreads + coreExtraCount + details + tailExtraCount + otherEvents.length;

  function at(level) {
    const threadCount = requiredThreads + Math.min(level, otherThreads);
    let left = Math.max(0, level - otherThreads);
    const state = {};
    // Reserve batch-cast events, character facts, and relationships before expanding dozens of long threads!
    const richEvents = Math.min(requiredEvents.length, left);
    left = Math.max(0, left - richEvents);
    for (const [key, values] of Object.entries(coreExtras)) {
      state[key] = values.slice(0, left);
      left = Math.max(0, left - state[key].length);
    }
    const richThreads = Math.min(requiredThreads, left);
    left = Math.max(0, left - richThreads);
    for (const [key, values] of Object.entries(tailExtras)) {
      state[key] = values.slice(0, left);
      left = Math.max(0, left - state[key].length);
    }
    state.recentMacros.reverse();
    state.activeThreads = activeThreads.slice(0, threadCount).map((t, i) => {
      if (i >= richThreads) return { ...t, compact: true };
      return t.full ??= { ...t, ...renderThreadParts(t.record, 300) };
    });
    state.existingEvents = requiredEvents.map((e, i) => i < richEvents ? e : {
      code: e.code, id: e.id, eventKey: e.eventKey, title: e.title, status: e.status, compact: true,
      participants: e.participants, subjects: e.subjects, knownBy: e.knownBy, maxF: e.maxF,
    }).concat(otherEvents.slice(0, left));
    if (!existingEventIndex) {
      state.existingEvents.sort((a, b) => a.maxF - b.maxF);
      state.existingEvents = state.existingEvents.map((ev, i) => ({ ...ev, code: 'E' + (i + 1) }));
    }
    return {
      text: renderSummaryStateSnapshot(state),
      existingEventIndex: snapshotIndex(state.existingEvents),
      trace: { level, max, requiredEvents: requiredEvents.length, requiredThreads, events: state.existingEvents.length,
        threads: threadCount, richThreads, richEvents, totalEvents: events.length, totalThreads: activeThreads.length },
    };
  }
  if (returnPlan) return { at, max };
  let result = at(max);
  if (!existingEventIndex && estimateUnits(result.text) > snapshotBudgetUnits) {
    let low = 0, high = max;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      const view = at(mid);
      if (estimateUnits(view.text) > snapshotBudgetUnits) high = mid;
      else { low = mid; result = view; }
    }
    if (!low) result = at(0);
  }
  if (cacheable) snapshotCache.set(sourceMessages, { signature, text: result.text });
  return result.text;
}

export function reconcileMemo2Records(records = {}) {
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

  const activeThreads = [];
  const archivedThreads = [];
  for (const item of foldThreads(records.commitmentChanges)) {
    if (isTerminalThreadState(item.state)) archivedThreads.push(item);
    else activeThreads.push(item);
  }

  return {
    aliases,
    activeThreads: activeThreads.sort((a, b) => Math.max(-1, ...sourceFloors(b)) - Math.max(-1, ...sourceFloors(a))),
    archivedThreads: archivedThreads.sort((a, b) => Math.max(-1, ...sourceFloors(b)) - Math.max(-1, ...sourceFloors(a))),
  };
}
