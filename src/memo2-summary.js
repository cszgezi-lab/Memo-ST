import { localEvidence } from './v4-ingest.js';
import { activeModules } from './product-custom-modules.js';
import { renderSummaryStateSnapshot, parseInlineList } from './memo2-yaml.js';
import { PERSONA_ROLES } from './persona-casting.js';
import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';
import { DIY_UPDATE_MODE_LABELS, isTerminalThreadState, foldThreads, renderThreadParts, consolidateEvolvingEvents, projectCharacterFacts, facetKey, threadStateLabel } from './memo2-schema.js';
import { annotateProvenance, relationshipWindow, retainEvidence } from './memo2-context.js';
import { clipNarrative } from './memo2-render.js';
import { sourceFloors, narrativeText, recordTitle } from './product-narrative.js';
import { foldName } from './persona-identity.js';
import { estimateUnits } from './utils.js';
import { factKey, factValue } from './product-person-profiles.js';
import { parseModuleField } from './product-custom-modules.js';
import { buildEventDirectory, selectDirectoryForSummarySnapshot } from './memo2-directory.js';
import { narrativeReading, narrativeReadingText, isNarrativeRegexConfig } from './narrative-reading.js';

export { stripNonStoryRpgBlocks } from './memory-evidence.js';
import { stripNonStoryRpgBlocks } from './memory-evidence.js';

export function extractCleanNarrativeText(sourceOrText, {
  narrativeExtraction = '',
  excludedTags = [], autoStripRpgBlocks = true, stripBilingual = true,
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

  return stripNonStoryRpgBlocks(text, { extraExcludedTags: excludedTags, autoStripRpgBlocks, stripBilingual });
}

export const MEMO2_SUMMARY_SYSTEM_PROMPT = `用中文 YAML 记故事。只写有内容的栏目和字段，别写空串、空列表。每条最后写依据楼层。通读整批，同一件事从头到尾合成一条，经过按顺序写转折、结果和未解决的问题。接续前情时填目标事件 E1、E2 等，只补这次的变化。物品转手时同时更新交出者和接收者，写清是谁借给谁、代管还是送出。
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
人物更新写姓名、定位、属性、经历脉络、人设变化、心迹和依据楼层。沿用原来的定位和属性名。发色、眼睛、衣着、职业和外号写进属性，记清从何时起有了变化。常驻地点和长期变化分别标 kind: stationary 或 durable。人物这批有了新事、关系变化，或是了结了旧约时，就在原本的经历脉络上顺着时间改写，龙套和本批没动静的人不用写。经历脉络留住初遇和关键转折，记下收过的信物小事与已经了结的旧伏笔，把重复的日常压短，只记本人亲历或知情的事。主角和主要角色参考上限约三四百字，配角约一百五到两百五十字，客串约八十到一百五十字。这只是软上限，只见过一面或事情不多就按实写一两句，别硬凑字数。真有分量重的长线往事放不下时，也可以顺着事实多写一些。关系演变写双方、阶段、经过、知情人和依据楼层。
长期伏笔写标题、状态、相关人、原始约定、最新动向、知情人和依据楼层，状态只从新增和推进里选，已了结写已完结，作罢写已取消。随口答应的事与信物约定，或是忌口和附加条件，看到了就记一笔。保留已有的 proof_refs，后来做到了或取消了也要说清。新别称只记能确认的名字，别凭外貌认人。DIY 沿用区块、对象、字段、更新方式、值、知情人、依据楼层。`;

export function formatMemo2BatchSourceMessages(visibleSources = [], starredFloors = [], evidence = localEvidence(visibleSources)) {
  const starByFloor = new Map();
  const starBySourceId = new Map();
  for (const s of Array.isArray(starredFloors) ? starredFloors : []) {
    if (!s) continue;
    if (Number.isInteger(s.floorIndex) && s.floorIndex >= 0) starByFloor.set(s.floorIndex, s);
    if (typeof s.sourceId === 'string' && s.sourceId.trim()) starBySourceId.set(s.sourceId.trim(), s);
  }

  const matchedStarFloors = [];
  const blocks = [], spotlight = [];
  const spans = new Map(evidence.map(row => [row.index, row.quotes]));
  for (const m of visibleSources ?? []) {
    const raw = String(m?.text ?? '');
    const chunks = [];
    let cursor = 0;
    for (const quote of spans.get(m.index) ?? []) {
      chunks.push(raw.slice(cursor, quote.start - 1), '[' + quote.id + ']');
      cursor = quote.start - 1;
    }
    const body = (chunks.join('') + raw.slice(cursor)).trim();
    if (!body) continue;
    const who = m.speaker || m.name || (m.role === 'user' || m.isUser ? '玩家' : '剧情');
    const star = starByFloor.get(m.index) ?? (m.id ? starBySourceId.get(String(m.id)) : null);
    if (star && Number.isInteger(m.index)) {
      matchedStarFloors.push(m.index);
      spotlight.push('第' + m.index + '楼 ' + (star.note || '') + ' ' + body.slice(0,160));
    }
    const badge = star ? '｜重点关注' : '';
    const noteLine = star?.note ? `（备注：${star.note}）\n` : '';
    blocks.push(`【第${m.index}楼${badge}｜${who}】\n${noteLine}${body}`);
  }

  const starGuidance = matchedStarFloors.length
    ? '请留意标有重点的楼层，记下因果、原话和谁知道什么。' : '';
  const starSalienceBlock = spotlight.length ? '下面几楼标了星，记录时多留心里面的因果和原话：\n' + spotlight.join('\n') : '';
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
  for (const name of records.matchedNames ?? []) hits.add(name);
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

function snapshotThreadIndex(items) {
  const byCode = new Map(), byId = new Map(), byTitle = new Map();
  for (const entry of items) {
    if (entry.code) byCode.set(entry.code.toUpperCase(), entry);
    if (entry.thread_id) byId.set(entry.thread_id, entry);
    if (entry.prev_ref) byId.set(entry.prev_ref, entry);
    for (const ref of entry.record?.historyIds ?? []) if (ref) byId.set(ref, entry);
    const key = foldName(entry.title);
    if (key) byTitle.set(key, byTitle.has(key) ? null : entry);
  }
  return { items, byCode, byId, byTitle };
}

function snapshotEvents(records, before, lexicon) {
  return consolidateEvolvingEvents((records.events ?? []).filter(e => snapshotVisible(e, before))
    .map(e => e.category === 'events' ? e : { ...e, category: 'events' }), { lazySummary: true, lexicon });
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
    const score = Number(active) * 6 + overlap * 3 + (ev.salience ?? 0) + Number(!!ev.provenance?.linked);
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
export function buildSummaryStateSnapshot(records = {}, sourceMessages = [], customModules = [], dictionary = null, { starredFloors = [], existingEventIndex = null, castingOverrides = {}, returnPlan = false, snapshotBudgetUnits = Math.max(14000, Math.min(28000, 10000 + sourceMessages.length * 280)) } = {}) {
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
      const title = record.threadTitle || record.title || recordTitle(record);
      const overlap = signals.actorHits(record) + Number(signals.cue(record) || record.history.some(h => cueRefs.has(h.ref)));
      const matched = records.matchedThreadIds?.has(record.thread_id) === true
        || records.matchedThreadIds?.has(foldName(title)) === true
        || record.history?.some(h => records.matchedThreadIds?.has(h.ref)) === true;
      return {
        record,
        required: overlap > 0 || matched,
        knownBy: record.knownBy ?? [],
        score: overlap * 3 + (record.salience ?? 0),
        thread_id: record.thread_id,
        epoch: record.epoch,
        prev_ref: record.mutable_progress.ref,
        title,
        status: record.state === 'in_progress' || record.threadStatus === '推进中' ? '推进中' : '进行中',
        participants: record.participants ?? [],
      };
    })
    .sort((a, b) => b.required - a.required || b.score - a.score || b.record.mutable_progress.tick - a.record.mutable_progress.tick);
  activeThreads.forEach((t, i) => { t.code = 'T' + (i + 1); });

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
      facts: projectCharacterFacts(
        b.rows.filter(f => facetKey(factKey(f)) !== 'K_CHRONICLE'),
        { limit: b.weight >= 4 ? 6 : 4, asOf: minBatchFloor - 1, retainedIds: proofs }
      ),
    }))
    .filter(b => b.facts.length > 0);

  // 5B. Rolling character chronicles + uncovered events & closed arcs for appearing non-mob cast
  const genericKnownRe = /^(?:公开|全员|众人|在场众人|所有人|大家)$/u;
  const personKnowsRecord = (rec, personKey) => {
    const known = Array.isArray(rec?.knownBy) ? rec.knownBy.filter(x => typeof x === 'string' && x.trim()) : [];
    if (!known.length || known.some(x => genericKnownRe.test(x.trim()))) return true;
    return known.some(x => foldName(x) === personKey);
  };
  const softCapHint = weight => {
    if (weight >= 4) return '参考上限约300-400字（软上限，事少简写，重要长线可超出）';
    if (weight === 3) return '参考上限约150-250字（软上限，事少简写，有大事可超出）';
    return '参考上限约80-150字（软上限，只按实写一两句即可）';
  };
  const closedThreadsForSnapshot = folded.filter(t => isTerminalThreadState(t.state));
  const chronicleCandidates = new Map();
  for (const [key, b] of charFactBuckets.entries()) {
    if (b.weight >= 2) chronicleCandidates.set(key, { subject: b.subject, weight: b.weight, roleLabel: b.roleLabel, lastFloor: b.lastFloor, rows: b.rows });
  }
  for (const [key, rInfo] of roleAnalysis.entries()) {
    if (!key || rInfo.weight < 2 || chronicleCandidates.has(key)) continue;
    if (mentionedPeople.size && !mentionedPeople.has(key)) continue;
    const roleLabel = rInfo.role && PERSONA_ROLES[rInfo.role] && rInfo.role !== 'unknown'
      ? `${PERSONA_ROLES[rInfo.role]}${rInfo.manualLocked ? '（用户锁定）' : ''}`
      : '';
    chronicleCandidates.set(key, { subject: rInfo.name || key, weight: rInfo.weight, roleLabel, lastFloor: rInfo.lastFloor ?? -1, rows: [] });
  }
  const existingChronicles = [...chronicleCandidates.values()]
    .sort((a, b) => b.weight - a.weight || b.lastFloor - a.lastFloor)
    .slice(0, 8)
    .map(cand => {
      const key = foldName(cand.subject);
      const chronicleRows = projectCharacterFacts(
        cand.rows.filter(f => facetKey(factKey(f)) === 'K_CHRONICLE'),
        { limit: 1, asOf: minBatchFloor - 1 }
      );
      const latestChron = chronicleRows[0] ?? null;
      const sinceFloor = latestChron ? latestChron.floor : -1;
      const pendingUpdates = [];
      const myEvents = preparedEvents
        .filter(ev => {
          const evFloor = Math.max(-1, ...(ev.sourceFloors ?? []));
          if (evFloor < 0 || evFloor >= minBatchFloor || evFloor <= sinceFloor) return false;
          if (!(ev.participants ?? []).some(p => foldName(p) === key)) return false;
          return personKnowsRecord(ev, key);
        })
        .sort((a, b) => Math.max(-1, ...(a.sourceFloors ?? [])) - Math.max(-1, ...(b.sourceFloors ?? [])));
      const eventPicks = latestChron
        ? myEvents.slice(-3)
        : (myEvents.length <= 4 ? myEvents : [myEvents[0], ...myEvents.slice(1, -1).sort((a, b) => (b.salience ?? 0) - (a.salience ?? 0)).slice(0, 2), myEvents.at(-1)]);
      for (const ev of eventPicks) {
        const title = String(ev.title || recordTitle(ev)).trim();
        const brief = clipNarrative(String(ev.recallSummary || ev.description || ''), 56);
        if (title || brief) pendingUpdates.push(brief && !brief.startsWith(title) ? `${title}：${brief}` : (brief || title));
      }
      const myClosed = closedThreadsForSnapshot
        .filter(t => {
          const tf = Math.max(-1, ...sourceFloors(t));
          if (tf < 0 || tf >= minBatchFloor || tf <= sinceFloor) return false;
          if (!(t.participants ?? []).some(p => foldName(p) === key)) return false;
          return personKnowsRecord(t, key);
        })
        .sort((a, b) => Math.max(-1, ...sourceFloors(a)) - Math.max(-1, ...sourceFloors(b)))
        .slice(-3);
      for (const t of myClosed) {
        const title = String(t.threadTitle || t.title || '').trim();
        const outcome = clipNarrative(String(t.mutable_progress?.delta || t.content || ''), 50);
        const stateText = threadStateLabel(t.state);
        pendingUpdates.push(`［${stateText}伏笔］${title}${outcome && outcome !== title ? `（${outcome}）` : ''}`);
      }
      if (!latestChron && !pendingUpdates.length) return null;
      return {
        subject: cand.subject,
        roleHint: [cand.roleLabel, softCapHint(cand.weight)].filter(Boolean).join('｜'),
        chronicle: latestChron?.value ?? '',
        pendingUpdates,
      };
    })
    .filter(Boolean);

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
  const coreExtras = { existingCharacterFacts, existingChronicles, relationships, diyDefinitions };
  const coreExtraCount = Object.values(coreExtras).reduce((n, a) => n + a.length, 0);
  const tailExtras = { diyStates: diyStates.slice(0, 24), recentMacros: events.length ? [] : macros.slice().reverse(), historicalDirectory };
  const tailExtraCount = Object.values(tailExtras).reduce((n, a) => n + a.length, 0);
  const details = requiredEvents.length;
  const max = coreExtraCount + details + tailExtraCount + otherEvents.length;

  function at(level) {
    const threadCount = activeThreads.length;
    let left = level;
    const state = {};
    const richEvents = Math.min(requiredEvents.length, left);
    left = Math.max(0, left - richEvents);
    for (const [key, values] of Object.entries(coreExtras)) {
      state[key] = values.slice(0, left);
      left = Math.max(0, left - state[key].length);
    }
    for (const [key, values] of Object.entries(tailExtras)) {
      state[key] = values.slice(0, left);
      left = Math.max(0, left - state[key].length);
    }
    state.recentMacros.reverse();
    state.activeThreads = activeThreads.map(t => {
      if (!t.required) return { ...t, compact: true, trigger: t.record.immutable_anchor?.origin_text || t.record.content || t.title };
      return t.full ??= { ...t, ...renderThreadParts(t.record, Infinity) };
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
      existingThreadIndex: snapshotThreadIndex(state.activeThreads),
      trace: { level, max, requiredEvents: requiredEvents.length, requiredThreads, events: state.existingEvents.length,
        threads: threadCount, richThreads: requiredThreads, richEvents, totalEvents: events.length, totalThreads: activeThreads.length },
    };
  }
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
  if (returnPlan) return { at, max, initial: result };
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
