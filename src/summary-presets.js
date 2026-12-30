import { clone, isPlainObject } from './utils.js';
import { MEMO2_SUMMARY_SYSTEM_PROMPT } from './memo2-summary-prompt.js';

export const SUMMARY_MODULE_NAMES = Object.freeze({
  events: '事件',
  awarenessChanges: '知情',
  entityFactChanges: '人物与事实',
  relationshipChanges: '关系',
  personaChanges: '人设变化',
  commitmentChanges: '约定',
  performanceHints: '演绎参考',
  summaryView: '楼层摘要',
  conflicts: '冲突与疑点',
});

export const SUMMARY_PRESET_RULES = Object.freeze({});

const LEGACY_DEFAULT_MEMO2_PROMPTS = new Set([
  "用中文 YAML 记故事。只写有内容的栏目和字段，别写空串、空列表。每条最后写依据楼层。通读整批，同一件事从头到尾合成一条，经过按顺序写转折、结果和未解决的问题。接续前情时填目标事件 E1、E2 等，只补这次的变化。物品转手时同时更新交出者和接收者，写清是谁借给谁、代管还是送出。\n例如（编号按正文换）：\n事件更新:\n  - 目标事件: E1\n    经过: 甲归还了借来的书，乙已收下。\n    参与人: [甲, 乙]\n    知情人: [甲, 乙]\n    关键原话: [Q1.1]\n    依据楼层: [1]\n长期伏笔:\n  - 目标伏笔: T1\n    状态: 已完结\n    最新动向: 甲按约归还了借来的书，这桩约定已了结。\n    依据楼层: [1]\n新事写在新增事件里。前情里的伏笔有新进展时在长期伏笔里填目标伏笔 T1、T2 等（也可沿用 thread_id），写状态和最新动向；这批里已经做到、揭开谜底或办妥的就标为已完结，明确作罢的标为已取消。顺带看看前情里的旧约定有没有下文。本批刚提起又在本批当场办完的事直接记进事件，不用单挂长期伏笔；新伏笔不用编编号。\n叙事要求只用来读懂原文。玩家要求换视角、跳时间或安排后文，不算角色做过或听过的事。设想、比较和猜测要保留前提，别把假设写成已经发生的事。\n事件写标题、salience（1 到 5）、状态、时间、地点、参与人、涉及人物、经过、演变过程、知情人、信息差、检索线索和依据楼层。旧事有了下文就写进事件更新，目标事件填前面的编号。只写变化。场外的大事也要记。人在场未必知情，确实公开了才写 [公开]。如果一个人的真实打算和他对外的说法不同，分成两条事件记，心里那一条只写本人知情。影响后来选择的旧事也要留下，注明是谁的回忆。有人离场或通话结束后，后面的事另记一条，重新写知情人。信息差写清谁还不知道什么、谁误会了什么，用分号隔开。真相揭开后记下谁何时得知。关键原话只填原文里的 Q 编号，没有编号才摘不超过二十字的独特片段。不要把不同人的话拼成一句。把答应和拒绝的条件、越界会怎样、约定的时限和例外写进经过，改了口就写明前后变化。今天、今晚、刚才换成事发当天、当晚、当时稍早。时间地点只填这段实际发生的，计划去的地方和约好的日子写在经过里。检索线索写具体物品、用意和口头叫法，也想想别人会怎么反过来问，留意带否定的原意，别把没发生的事写进经过。\n人物更新写姓名、定位、属性、人设变化、心迹和依据楼层。沿用原来的定位和属性名。发色、眼睛、衣着、职业和外号写进属性，记清从何时起有了变化。常驻地点和长期变化分别标 kind: stationary 或 durable。关系演变写双方、阶段、经过、知情人和依据楼层。\n长期伏笔写标题、状态、相关人、原始约定、最新动向、知情人和依据楼层，状态只从新增和推进里选，已了结写已完结，作罢写已取消。随口答应的事与信物约定，或是忌口和附加条件，看到了就记一笔。保留已有的 proof_refs，后来做到了或取消了也要说清。新别称只记能确认的名字，别凭外貌认人。DIY 沿用区块、对象、字段、更新方式、值、知情人、依据楼层。",
  "用中文 YAML 记故事。只写有内容的栏目和字段，别写空串、空列表。每条最后写依据楼层。通读整批，同一件事从头到尾合成一条，经过按顺序写转折、结果和未解决的问题。接续前情时填目标事件 E1、E2 等，只补这次的变化。物品转手时同时更新交出者和接收者，写清是谁借给谁、代管还是送出。\n例如（编号按正文换）：\n事件更新:\n  - 目标事件: E1\n    经过: 甲归还了借来的书，乙已收下。\n    参与人: [甲, 乙]\n    知情人: [甲, 乙]\n    关键原话: [Q1.1]\n    依据楼层: [1]\n长期伏笔:\n  - 目标伏笔: T1\n    状态: 已完结\n    最新动向: 甲按约归还了借来的书，这桩约定已了结。\n    依据楼层: [1]\n新事写在新增事件里。前情里的伏笔有新进展时在长期伏笔里填目标伏笔 T1、T2 等（也可沿用 thread_id），写状态和最新动向；这批里已经做到、揭开谜底或办妥的就标为已完结，明确作罢的标为已取消。顺带看看前情里的旧约定有没有下文。本批刚提起又在本批当场办完的事直接记进事件，不用单挂长期伏笔；新伏笔不用编编号。\n叙事要求只用来读懂原文。玩家要求换视角、跳时间或安排后文，不算角色做过或听过的事。设想、比较和猜测要保留前提，别把假设写成已经发生的事。\n事件写标题、salience（1 到 5）、状态、时间、地点、参与人、涉及人物、经过、演变过程、知情人、信息差、检索线索和依据楼层。旧事有了下文就写进事件更新，目标事件填前面的编号。只写变化。场外的大事也要记。人在场未必知情，确实公开了才写 [公开]。如果一个人的真实打算和他对外的说法不同，分成两条事件记，心里那一条只写本人知情。影响后来选择的旧事也要留下，注明是谁的回忆。有人离场或通话结束后，后面的事另记一条，重新写知情人。信息差写清谁还不知道什么、谁误会了什么，用分号隔开。真相揭开后记下谁何时得知。关键原话只填原文里的 Q 编号，没有编号才摘不超过二十字的独特片段。不要把不同人的话拼成一句。把答应和拒绝的条件、越界会怎样、约定的时限和例外写进经过，改了口就写明前后变化。今天、今晚、刚才换成事发当天、当晚、当时稍早。时间地点只填这段实际发生的，计划去的地方和约好的日子写在经过里。检索线索写具体物品、用意和口头叫法，也想想别人会怎么反过来问，留意带否定的原意，别把没发生的事写进经过。\n人物更新写姓名、定位、属性、经历脉络、人设变化、心迹和依据楼层。沿用原来的定位和属性名。发色、眼睛、衣着、职业和外号写进属性，记清从何时起有了变化。常驻地点和长期变化分别标 kind: stationary 或 durable。人物这批有了新事、关系变化，或是了结了旧约时，就在原本的经历脉络上顺着时间改写，龙套和本批没动静的人不用写。经历脉络留住初遇和关键转折，记下收过的信物小事与已经了结的旧伏笔，把重复的日常压短，只记本人亲历或知情的事。主角和主要角色参考上限约三四百字，配角约一百五到两百五十字，客串约八十到一百五十字。这只是软上限，只见过一面或事情不多就按实写一两句，别硬凑字数。真有分量重的长线往事放不下时，也可以顺着事实多写一些。关系演变写双方、阶段、经过、知情人和依据楼层。\n长期伏笔写标题、状态、相关人、原始约定、最新动向、知情人和依据楼层，状态只从新增和推进里选，已了结写已完结，作罢写已取消。随口答应的事与信物约定，或是忌口和附加条件，看到了就记一笔。保留已有的 proof_refs，后来做到了或取消了也要说清。新别称只记能确认的名字，别凭外貌认人。DIY 沿用区块、对象、字段、更新方式、值、知情人、依据楼层。",

  `用中文 YAML 记故事。只写有内容的栏目和字段，别写空串、空列表。每条最后写依据楼层。通读整批，同一件事从头到尾合成一条，经过按顺序写转折、结果和未解决的问题。接续前情时填目标事件 E1、E2 等，只补这次的变化。物品转手时同时更新交出者和接收者，写清是谁借给谁、代管还是送出。
例如（编号按正文换）：
事件更新:
  - 目标事件: E1
    经过: 甲归还了借来的书，乙已收下。
    参与人: [甲, 乙]
    知情人: [甲, 乙]
    关键原话: [Q1.1]
    依据楼层: [1]
新事写在新增事件里。伏笔有进展、兑现或取消时在长期伏笔里沿用 thread_id、prev_ref 和 epoch，写状态和最新动向。顺带看看前情里的旧约定有没有下文。新伏笔不用编编号。
叙事要求只用来读懂原文。玩家要求换视角、跳时间或安排后文，不算角色做过或听过的事。设想、比较和猜测要保留前提，别把假设写成已经发生的事。
事件写标题、salience（1 到 5）、状态、时间、地点、参与人、涉及人物、经过、演变过程、知情人、信息差、检索线索和依据楼层。旧事有了下文就写进事件更新，目标事件填前面的编号。只写变化。场外的大事也要记。人在场未必知情，确实公开了才写 [公开]。如果一个人的真实打算和他对外的说法不同，分成两条事件记，心里那一条只写本人知情。影响后来选择的旧事也要留下，注明是谁的回忆。有人离场或通话结束后，后面的事另记一条，重新写知情人。信息差写清谁还不知道什么、谁误会了什么，用分号隔开。真相揭开后记下谁何时得知。关键原话只填原文里的 Q 编号，没有编号才摘不超过二十字的独特片段。不要把不同人的话拼成一句。把答应和拒绝的条件、越界会怎样、约定的时限和例外写进经过，改了口就写明前后变化。今天、今晚、刚才换成事发当天、当晚、当时稍早。时间地点只填这段实际发生的，计划去的地方和约好的日子写在经过里。检索线索写具体物品、用意和口头叫法，也想想别人会怎么反过来问，留意带否定的原意，别把没发生的事写进经过。
人物更新写姓名、定位、属性、人设变化、心迹和依据楼层。沿用原来的定位和属性名。发色、眼睛、衣着、职业和外号写进属性，记清从何时起有了变化。常驻地点和长期变化分别标 kind: stationary 或 durable。关系演变写双方、阶段、经过、知情人和依据楼层。
长期伏笔写标题、状态、相关人、原始约定、最新动向、知情人和依据楼层。随口答应的事与信物约定，或是忌口和附加条件，看到了就记一笔。保留已有的 proof_refs，后来做到了或取消了也要说清。新别称只记能确认的名字，别凭外貌认人。DIY 沿用区块、对象、字段、更新方式、值、知情人、依据楼层。`,
  `用中文 YAML 记故事。只写有内容的栏目和字段，别写空串、空列表。每条最后写依据楼层。通读整批，同一件事从头到尾合成一条，经过按顺序写转折、结果和未解决的问题。接续前情时填目标事件 E1、E2 等，只补这次的变化。物品转手时同时更新交出者和接收者，写清是谁借给谁、代管还是送出。
例如（编号按正文换）：
事件更新:
  - 目标事件: E1
    经过: 甲归还了借来的书，乙已收下。
    参与人: [甲, 乙]
    知情人: [甲, 乙]
    关键原话: [Q1.1]
    依据楼层: [1]
长期伏笔:
  - 目标伏笔: T1
    状态: 已完结
    最新动向: 甲按约归还了借来的书，这桩约定已了结。
    依据楼层: [1]
新事写在新增事件里。前情里的伏笔有新进展时在长期伏笔里填目标伏笔 T1、T2 等（也可沿用 thread_id），写状态和最新动向；这批里已经做到、揭开谜底或办妥的就标为已完结，明确作罢的标为已取消。顺带看看前情里的旧约定有没有下文。本批刚提起又在本批当场办完的事直接记进事件，不用单挂长期伏笔；新伏笔不用编编号。
叙事要求只用来读懂原文。玩家要求换视角、跳时间或安排后文，不算角色做过或听过的事。设想、比较和猜测要保留前提，别把假设写成已经发生的事。
事件写标题、salience（1 到 5）、状态、时间、地点、参与人、涉及人物、经过、演变过程、知情人、信息差、检索线索和依据楼层。旧事有了下文就写进事件更新，目标事件填前面的编号。只写变化。场外的大事也要记。人在场未必知情，确实公开了才写 [公开]。如果一个人的真实打算和他对外的说法不同，分成两条事件记，心里那一条只写本人知情。影响后来选择的旧事也要留下，注明是谁的回忆。有人离场或通话结束后，后面的事另记一条，重新写知情人。信息差写清谁还不知道什么、谁误会了什么，用分号隔开。真相揭开后记下谁何时得知。关键原话只填原文里的 Q 编号，没有编号才摘不超过二十字的独特片段。不要把不同人的话拼成一句。把答应和拒绝的条件、越界会怎样、约定的时限和例外写进经过，改了口就写明前后变化。今天、今晚、刚才换成事发当天、当晚、当时稍早。时间地点只填这段实际发生的，计划去的地方和约好的日子写在经过里。检索线索写具体物品、用意和口头叫法，也想想别人会怎么反过来问，留意带否定的原意，别把没发生的事写进经过。
人物更新沿用原来的姓名和定位。外表或身份变了，在属性里沿用原字段名并记下变化时间。常驻地点标 kind: stationary，长期变化标 kind: durable。人设变化和心迹有新进展再写。
只写本人亲历或知情的往事。前情里还没有经历脉络的人，这批出场就把给出的过往要点串起来，连同这次的进展写成经历脉络。经历脉络用 YAML 列表，按时间先后写。每条开头用方括号标明阶段或故事时间。只见过一面的客串只写一条，按实写一两句。龙套略过。
已有经历脉络时，只在有转折时写追加经历（chronicleAppend），每次一两条，旧的不用重抄。例如：
人物更新:
  - 姓名: 甲
    追加经历:
      - "[重逢] 乙把旧书还给了甲，借书的约定已了结。"
    依据楼层: [1]
主角和主要角色的经历脉络可写到 300-400 字。新出场的配角可参考 150-250 字。客串若有几次交集，通常 80-150 字就够了。软上限只供参考，事少就少写，重要细节可以超出。只有前情提示可合并时，才把重复的日常合在一起，写合并经历: true 并给出完整的经历脉络。初遇的来由和信物细节别删。关系怎么转变也要留下，已结伏笔的关键词要保留。
说话习惯（voice）有变化才写，最多两三句。写出现在说话的口气，点明从什么时候变了。私下和当众的表现若有区别，写清对谁才这样。没变化的人和龙套略过。
关系演变写双方、阶段、经过、知情人和依据楼层。
长期伏笔写标题、状态、相关人、原始约定、最新动向、知情人和依据楼层，状态只从新增和推进里选，已了结写已完结，作罢写已取消。随口答应的事与信物约定，或是忌口和附加条件，看到了就记一笔。保留已有的 proof_refs，后来做到了或取消了也要说清。新别称只记能确认的名字，别凭外貌认人。DIY 沿用区块、对象、字段、更新方式、值、知情人、依据楼层。`,
]);

export function defaultSummaryPreset() {
  return {
    id: 'default',
    name: '推荐 · Memo 3.0 固定 YAML 记忆',
    instructions: MEMO2_SUMMARY_SYSTEM_PROMPT,
    memo2Instructions: MEMO2_SUMMARY_SYSTEM_PROMPT,
    rules: {},
  };
}

export function validateSummaryPreset(value) {
  if (!isPlainObject(value) || Object.keys(value).some(k => !['id', 'name', 'instructions', 'memo2Instructions', 'rules', 'armor'].includes(k))) {
    throw new Error('总结预设格式不正确');
  }
  const out = clone(value);
  delete out.armor;
  if (typeof out.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(out.id)) throw new Error('预设编号无效');
  if (typeof out.name !== 'string' || !out.name.trim() || out.name.length > 80) throw new Error('请填写 1–80 字的预设名称');
  if (out.memo2Instructions !== undefined && (typeof out.memo2Instructions !== 'string' || out.memo2Instructions.length > 24000)) {
    throw new Error('Memo 3.0 YAML 提示词格式或长度无效');
  }
  if (out.instructions !== undefined && (typeof out.instructions !== 'string' || out.instructions.length > 24000)) {
    throw new Error('总提示词长度无效，最多 24000 字');
  }
  if (out.id === 'default') {
    if (LEGACY_DEFAULT_MEMO2_PROMPTS.has(out.memo2Instructions)) out.memo2Instructions = MEMO2_SUMMARY_SYSTEM_PROMPT;
    if (LEGACY_DEFAULT_MEMO2_PROMPTS.has(out.instructions)) out.instructions = MEMO2_SUMMARY_SYSTEM_PROMPT;
  }
  const effectivePrompt = (typeof out.memo2Instructions === 'string' && out.memo2Instructions.trim())
    ? out.memo2Instructions
    : MEMO2_SUMMARY_SYSTEM_PROMPT;
  out.memo2Instructions = out.memo2Instructions ?? MEMO2_SUMMARY_SYSTEM_PROMPT;
  if (!out.instructions || !out.instructions.trim()) out.instructions = effectivePrompt;
  if (out.rules === undefined) out.rules = {};
  if (!isPlainObject(out.rules) || Object.values(out.rules).some(v => typeof v !== 'string' || v.length > 16000)) {
    throw new Error('预设规则格式不正确');
  }
  if (JSON.stringify(out).length > 96000) throw new Error('预设总长度超过 96000 字');
  return out;
}

export function readSummaryPresets(text = '') {
  if (!text) return { version: 1, activeId: 'default', items: [defaultSummaryPreset()] };
  if (typeof text !== 'string' || text.length > 600000) throw new Error('预设库过大');
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('预设文件不是有效 JSON'); }
  if (!isPlainObject(data) || data.version !== 1 || Object.keys(data).some(k => !['version', 'activeId', 'items'].includes(k)) || !Array.isArray(data.items) || !data.items.length || data.items.length > 12) {
    throw new Error('预设库格式不正确，最多保存 12 份');
  }
  const items = data.items.map(validateSummaryPreset);
  if (new Set(items.map(p => p.id)).size !== items.length || !items.some(p => p.id === data.activeId)) {
    throw new Error('预设编号重复或启用项不存在');
  }
  return { version: 1, activeId: data.activeId, items };
}

export function activeSummaryPreset(text = '') {
  const library = readSummaryPresets(text);
  const preset = library.items.find(p => p.id === library.activeId);
  // In Memo 3.0 only memo2Instructions drives summarization. Returning null
  // whenever memo2Instructions matches the built-in default keeps rulesVersion
  // and in-flight checkpoint bindings 100% stable across old saved libraries.
  const memo2Same = (preset.memo2Instructions ?? MEMO2_SUMMARY_SYSTEM_PROMPT) === MEMO2_SUMMARY_SYSTEM_PROMPT;
  return memo2Same ? null : preset;
}

export function freezeSummaryRules(recordingRules, presets = '', narrativeExtraction = '') {
  const summaryPreset = activeSummaryPreset(presets);
  return summaryPreset || narrativeExtraction
    ? {
      recordingRules,
      ...(summaryPreset ? { summaryPreset } : {}),
      ...(narrativeExtraction ? { narrativeExtraction } : {}),
    }
    : recordingRules;
}

export function summaryPresetFromRules(rules) {
  return isPlainObject(rules) && Object.hasOwn(rules, 'summaryPreset') ? validateSummaryPreset(rules.summaryPreset) : null;
}

export function applySummaryPreset(contract, _preset) {
  return clone(contract);
}

export function summaryPresetPreview(preset) {
  const checked = validateSummaryPreset(preset);
  return {
    format: 'memo-yaml-v3',
    system: checked.memo2Instructions || MEMO2_SUMMARY_SYSTEM_PROMPT,
  };
}
