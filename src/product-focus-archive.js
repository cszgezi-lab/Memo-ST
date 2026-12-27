/**
 * Independent `重点精记` (Focused Deep Archive) module.
 * Uses a dedicated strong API profile (`focusSummary`) to capture high-fidelity
 * lossless event archives with highest recall priority and pinning.
 */

import { makeId, clone } from './utils.js';
import { memo2ResponseContent } from './summary-armor.js';
import { parseCompleteMemo2Yaml, parseInlineList, priorityValue, threadIds } from './memo2-yaml.js';
import { eventSubjects } from './memo2-schema.js';
import { MEMO2_FOCUS_SYSTEM_PROMPT, extractCleanNarrativeText } from './memo2-summary.js';
import { cleanMemo2Prose } from './memo2-prose-cleaner.js';
import { foldName } from './persona-identity.js';

export const FOCUS_ARCHIVE_STORE_KEY = 'focus-archives-v1';

export function normalizeFocusArchive(input = {}) {
  const title = String(input.title ?? '').trim() || '未命名重点事件';
  const body = String(input.body ?? input.description ?? '').trim();
  const startIndex = Number.isInteger(input.startIndex) ? input.startIndex : null;
  const endIndex = Number.isInteger(input.endIndex) ? input.endIndex : startIndex;
  const participants = parseInlineList(input.participants);
  const searchCues = parseInlineList(input.searchCues ?? input.tags);
  const knownBy = parseInlineList(input.knownBy);
  const evolutionSteps = Array.isArray(input.evolutionSteps)
    ? input.evolutionSteps.map(s => String(s ?? '').trim()).filter(Boolean)
    : [];
  const keyDialogues = (Array.isArray(input.keyDialogues) ? input.keyDialogues : [])
    .map(q => typeof q === 'string' ? q.trim() : `${q?.speaker ? `${q.speaker}：` : ''}${q?.text ?? ''}`.trim())
    .filter(Boolean);
  const starredFloors = Array.isArray(input.starredFloors)
    ? [...new Set(input.starredFloors.map(Number).filter(n => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b)
    : [];
  const salience = priorityValue(input.salience);
  const linkedThreads = threadIds(input.thread_ids);
  const now = Date.now();
  return {
    id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : makeId('focus'),
    title: title,
    topic: String(input.topic ?? '').trim(),
    eventStatus: String(input.eventStatus ?? '').trim() || '进行中',
    ...(salience ? { salience } : {}),
    ...(linkedThreads.length ? { thread_ids: linkedThreads } : {}),
    ...(input.updatesEventId ? { updatesEventId: String(input.updatesEventId).trim() } : {}),
    ...(input.eventKey ? { eventKey: String(input.eventKey).trim() } : {}),
    ...(input.targetEventTitle ? { targetEventTitle: String(input.targetEventTitle).trim() } : {}),
    startIndex,
    endIndex,
    starredFloors,
    time: String(input.time ?? '').trim(),
    location: String(input.location ?? '').trim(),
    participants,
    ...(input.subjects != null ? { subjects: eventSubjects(parseInlineList(input.subjects), participants) } : {}),
    searchCues,
    evolutionSteps,
    body,
    keyDialogues,
    knownBy: knownBy.length ? knownBy : [...participants],
    infoGap: String(input.infoGap ?? '').trim(),
    aftermath: String(input.aftermath ?? '').trim(),
    pinned: Boolean(input.pinned),
    model: String(input.model ?? '').trim(),
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : now,
    updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : now,
  };
}

/**
 * Project saved `重点精记` records into standard memory cards so they join
 * recall, search, and UI seamlessly with top priority.
 */
export function projectFocusArchiveCards(archives = []) {
  return (Array.isArray(archives) ? archives : []).map(raw => {
    const item = normalizeFocusArchive(raw);
    const floors = [];
    if (Number.isSafeInteger(item.startIndex) && Number.isSafeInteger(item.endIndex) && item.endIndex >= item.startIndex) {
      if (item.endIndex - item.startIndex < 300) {
        for (let f = item.startIndex; f <= item.endIndex; f++) floors.push(f);
      } else {
        floors.push(item.startIndex, ...item.starredFloors.filter(f => f > item.startIndex && f < item.endIndex), item.endIndex);
      }
    }
    const dialogueText = item.keyDialogues.length ? `\n关键原话：\n${item.keyDialogues.map(q => `- ${q}`).join('\n')}` : '';
    const aftermathText = item.aftermath ? `\n后续影响：${item.aftermath}` : '';
    const fullDesc = `${item.body}${dialogueText}${aftermathText}`.trim();
    const searchText = [
      item.title,
      item.topic,
      item.time,
      item.location,
      item.participants.join(' '),
      item.subjects?.join(' '),
      item.searchCues.join(' '),
      fullDesc,
      item.infoGap,
    ].filter(Boolean).join('\n');
    return {
      id: item.id,
      category: 'events',
      memo2Version: 2,
      isFocusArchive: true,
      isFocusEvent: true,
      priorityTier: 'focus',
      pinned: item.pinned,
      eventStatus: item.eventStatus,
      ...(item.salience ? { salience: item.salience } : {}),
      ...(item.thread_ids?.length ? { thread_ids: clone(item.thread_ids) } : {}),
      ...(item.updatesEventId ? { updatesEventId: item.updatesEventId } : {}),
      ...(item.eventKey ? { eventKey: item.eventKey } : {}),
      ...(item.targetEventTitle ? { targetEventTitle: item.targetEventTitle } : {}),
      evolutionSteps: clone(item.evolutionSteps),
      title: item.title,
      topic: item.topic,
      description: item.body,
      recallSummary: item.body,
      text: searchText,
      searchText,
      localSearchText: searchText,
      participants: clone(item.participants),
      ...(item.subjects ? { subjects: item.subjects } : {}),
      location: item.location || undefined,
      temporal: item.time ? { occurredAt: item.time } : undefined,
      tags: clone(item.searchCues),
      searchCues: clone(item.searchCues),
      knownBy: clone(item.knownBy),
      infoGap: item.infoGap,
      aftermath: item.aftermath,
      focusDialogues: clone(item.keyDialogues),
      sourceFloors: floors,
      floorRange: floors.length ? [floors[0], floors.at(-1)] : null,
      importance: 10,
      importanceLevel: 5,
      model: item.model,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  });
}

export function buildFocusSummaryRequest({
  messages = [],
  starredFloorItems = [],
  rangeRoutineSummaries = [],
  recalledMemoryYaml = '',
  existingEventsYaml = '',
  topic = '',
  startIndex = null,
  endIndex = null,
  model = '',
  maxTokens = 0,
  narrativeExtraction = '',
  stripRpg = true,
  extraExcludedTags = [],
} = {}) {
  const cleanMsg = m => extractCleanNarrativeText(m, {
    narrativeExtraction,
    autoStripRpgBlocks: stripRpg,
    excludedTags: extraExcludedTags,
  });
  const hasStarItems = Array.isArray(starredFloorItems) && starredFloorItems.length > 0;
  const primaryBlocks = (messages ?? []).map(m => {
    const body = m?.alreadyCleaned ? String(m?.text ?? '').trim() : cleanMsg(m);
    if (!body) return '';
    const who = m?.speaker || (m?.role === 'user' ? '玩家' : '剧情');
    return `【${who}｜第${m?.index ?? '?'}楼】\n${body}`;
  }).filter(Boolean);

  const starBlocks = hasStarItems
    ? starredFloorItems.map(item => {
      const body = item?.alreadyCleaned ? String(item?.text ?? '').trim() : cleanMsg(item);
      if (!body) return '';
      const who = item?.speaker || (item?.role === 'user' ? '玩家' : '剧情');
      const note = item?.note ? `\n（用户备注：${item.note}）` : '';
      const bridge = item?.contextBefore ? `【前1楼语境】${item.contextBefore}\n` : '';
      return `${bridge}【重点关注｜第${item.floorIndex}楼｜${who}】${note}\n${body}`;
    }).filter(Boolean)
    : [];

  const routineBlocks = (Array.isArray(rangeRoutineSummaries) ? rangeRoutineSummaries : [])
    .map(row => {
      const tag = row.kind === 'anchor' ? '前序事件锚点' : '既有事件脉络';
      const head = [tag, row.floorLabel, row.time, row.location].filter(Boolean).join('｜');
      const actors = Array.isArray(row.participants) && row.participants.length ? `\n参与人：${row.participants.join('、')}` : '';
      const titleLine = row.title && !String(row.summary ?? '').startsWith(row.title) ? `\n标题：${row.title}` : '';
      return `[${head}]${actors}${titleLine}\n${String(row.summary ?? '').trim()}`;
    })
    .filter(Boolean);

  const sections = [
    topic
      ? `侧重点：${topic}`
      : '侧重点：请围绕所选区间的重点楼层与剧情，整理成一条高保真重点事件（含演变过程、关键原话、知情人与信息差）。',
    Number.isInteger(startIndex) && Number.isInteger(endIndex) ? `所选范围：第 ${startIndex} 至 ${endIndex} 楼` : '',
  ].filter(Boolean);

  if (typeof existingEventsYaml === 'string' && existingEventsYaml.trim()) {
    sections.push(`## 一、已有事件目录（若本次属于其中某事件的推进，请填写目标事件编号以覆盖丰富）\n${existingEventsYaml.trim()}`);
  }
  if (typeof recalledMemoryYaml === 'string' && recalledMemoryYaml.trim()) {
    sections.push(`## 二、关联历史记忆（供连贯对照）\n${recalledMemoryYaml.trim()}`);
  }
  if (routineBlocks.length) {
    sections.push(`## 三、本区间既有事件脉络\n${routineBlocks.join('\n\n')}`);
  }
  if (primaryBlocks.length) {
    sections.push(`## 四、所选区间正文\n${primaryBlocks.join('\n\n---\n\n')}`);
  }
  if (starBlocks.length) {
    sections.push(`## 重点关注楼层（请优先精读并重点提取细节与原话）\n${starBlocks.join('\n\n---\n\n')}`);
  }

  const userContent = sections.join('\n\n');

  return {
    ...(model ? { model } : {}),
    ...(Number.isInteger(maxTokens) && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
    stream: false,
    messages: [
      { role: 'system', content: MEMO2_FOCUS_SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
  };
}

export function parseFocusSummaryResponse(rawText, { startIndex = null, endIndex = null, starredFloors = [], topic = '', pinned = false, model = '', existingEventIndex = null, replaceId = null, proseCleanEnabled = true } = {}) {
  const parsed = parseCompleteMemo2Yaml(memo2ResponseContent(rawText), { focus: true });
  const src = parsed.focusArchive ?? parsed.eventUpdates?.[0] ?? parsed.microSummaries?.[0] ?? parsed.macroSummary;
  if (!src) throw new Error('重点事件返回中未包含可解析的 YAML 内容');
  const clean = s => cleanMemo2Prose(String(s ?? ''), { enabled: proseCleanEnabled !== false, preserveQuotes: true });
  let targetMeta = null;
  if (src.targetEvent && existingEventIndex) {
    const raw = String(src.targetEvent).trim();
    const upper = raw.toUpperCase();
    targetMeta = existingEventIndex.byCode?.get(upper) ?? existingEventIndex.byTitle?.get(foldName(raw)) ?? null;
    if (!targetMeta) {
      const m = /\b(E\d+)\b/i.exec(raw);
      if (m) targetMeta = existingEventIndex.byCode?.get(m[1].toUpperCase()) ?? null;
    }
  }
  const evolutionSteps = Array.isArray(src.evolution)
    ? src.evolution.map(s => clean(String(s ?? '').trim())).filter(Boolean)
    : (typeof src.evolution === 'string' && src.evolution.trim() ? src.evolution.split(/\n+/).map(s => clean(s.replace(/^[-•*]\s*/, '').trim())).filter(Boolean) : []);
  return normalizeFocusArchive({
    ...(replaceId ? { id: replaceId } : {}),
    ...(targetMeta?.id ? { updatesEventId: targetMeta.id, eventKey: targetMeta.eventKey, targetEventTitle: targetMeta.title } : {}),
    title: clean(src.title || targetMeta?.title || topic || '重点事件'),
    topic,
    eventStatus: src.status || '进行中',
    ...(priorityValue(src.salience) ? { salience: priorityValue(src.salience) } : {}),
    ...(threadIds(src.thread_ids).length ? { thread_ids: threadIds(src.thread_ids) } : {}),
    startIndex,
    endIndex,
    starredFloors,
    time: src.time || '',
    location: Array.isArray(src.location) ? src.location.join('、') : (src.location || ''),
    participants: src.participants ?? targetMeta?.participants ?? [],
    subjects: src.subjects,
    searchCues: src.searchCues ?? [],
    evolutionSteps,
    body: clean(src.body || src.summary || ''),
    keyDialogues: src.keyDialogues ?? [],
    knownBy: src.knownBy ?? src.participants ?? targetMeta?.knownBy ?? [],
    infoGap: clean(src.infoGap || ''),
    aftermath: clean(src.aftermath || ''),
    pinned,
    model,
  });
}
