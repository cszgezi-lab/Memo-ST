/**
 * Memo 2.0 Recall Stage 2: Epistemic Guards, Truth Resolution & Five-Lane Active State Packing.
 */

import {
  standingGuard,
  transientGuard,
  pairGuardClues,
  scopedGap,
  readLiveState,
  retainEvidence,
  relationshipWindow,
  claimContent,
  epistemicTargets,
  verifiedLiveThread,
  guardText,
} from './memo2-context.js';
import { estimateUnits } from './utils.js';
import { isScenePerson } from './product-dictionary.js';
import { narrativeText, recordTitle } from './product-narrative.js';
import { characterRecordSubjects, factValue } from './product-person-profiles.js';
import { foldName } from './persona-identity.js';
import { nameMentionAt } from './name-fold.js';
import { parseModuleField, activeModules } from './product-custom-modules.js';
import {
  cleanLegacyCharacterFacts,
  foldThreads,
  renderThreadParts,
  extractKnownBy,
  extractLatestPointTime,
  isTerminalThreadState,
  threadStateLabel,
} from './memo2-schema.js';
import { cleanClauseLine } from './memo2-render.js';
import { analyzeCharacterAutoRoles } from './character-role-analyzer.js';
import { cardMaxFloor, cardTimeText } from './memo2-recall-graph.js';

const LEGACY_REL_PREFIX_RE = /^(?:[^：:\n]{1,40}[：:]\s*)?(?:相处边界|双方确认|单方表达|对方回应|共同经历|关系变化|单向试探|已确认|待确认)\s*(?:[\n：:]\s*)?/u;

function relationshipStep(row,value) {
  const ends = [row.from ?? row.subject, row.to ?? row.object].map(foldName).sort();
  const edge = /^([^:\uff1a\n]+?)\s*(?:->|\u2192)\s*([^:\uff1a\n]+?)\s*[:\uff1a]\s*/u;
  let body = String(value ?? '').trim();
  for (;;) {
    const match = body.match(edge);
    if (!match || match.slice(1).map(foldName).sort().some((n,i)=>n!==ends[i])) break;
    body = body.slice(match[0].length).trimStart();
  }
  return body.replace(LEGACY_REL_PREFIX_RE,'').replace(/\s+/gu,' ').trim();
}

function relationshipVersions(item) {
  const history=item.steps.slice(0,-1);
  const firstLast=[...new Set([history[0],...history.slice(-2)])].filter(Boolean);
  const variants=[item];
  const add=(chain,latest)=>{
    if (latest && !variants.some(v=>v.chain===chain && v.latest===latest)) variants.push({...item,chain,latest,compact:true});
  };
  const terse=(s,n)=>cleanClauseLine(s,n);
  add(firstLast.map(s=>terse(s,42)).filter(Boolean).join(' \u2192 '),item.latest);
  add(firstLast.filter((_,i)=>!i || i===firstLast.length-1).map(s=>terse(s,24)).filter(Boolean).join(' \u2192 '),terse(item.latest,72));
  add('',item.latest);
  add('',terse(item.latest,40));
  return variants;
}

function cleanRelMilestone(row) {
  const stage = relationshipStep(row,row.stage);
  if (stage) return stage;
  let body = relationshipStep(row,row.description);
  return cleanClauseLine(body,42) || body;
}

function cleanRelLatest(row) {
  const raw = relationshipStep(row,row.description);
  return cleanClauseLine(raw,260) || raw;
}

function buildRelationshipChains(cards, activePeopleSet, canonical, roleWeightOf = () => 3, retainedIds, warmCutoff) {
  const relCards = (cards ?? []).filter(c => c.category === 'relationshipChanges' && !['retracted', 'superseded'].includes(c.lifecycleState));
  const groups = new Map();
  for (const r of relCards) {
    const aRaw = String(r.from ?? r.subject ?? '').trim();
    const bRaw = String(r.to ?? r.object ?? '').trim();
    if (!aRaw || !bRaw) continue;
    const a = canonical(aRaw), b = canonical(bRaw);
    const pairKey = JSON.stringify([r.scopeKey ?? r.scope,r.branch,r.visibility,r.epoch,r.relation_id ?? r.relationKey,[foldName(a),foldName(b)].sort()]);
    if (!groups.has(pairKey)) groups.set(pairKey, { pair: [a, b], pairKeys: [foldName(a), foldName(b)], rows: [] });
    groups.get(pairKey).rows.push(r);
  }

  const out = [];
  for (const g of groups.values()) {
    const relevance = g.pairKeys.filter(k => activePeopleSet.has(k)).length;
    if (relevance === 0) continue;
    const ordered = g.rows.sort((x, y) => cardMaxFloor(x) - cardMaxFloor(y));
    const { last:latestRow, rows:milestones, durable } = relationshipWindow(ordered,5,retainedIds);
    if (!latestRow) continue;
    const chainParts = [];
    for (const row of milestones) {
      if (row === latestRow) continue;
      const label = durable(row) && row.description?.trim() ? relationshipStep(row,row.description) : cleanRelMilestone(row);
      if (label && chainParts.at(-1) !== label) chainParts.push(label);
    }
    const lastFloor = cardMaxFloor(latestRow);
    const latestStage = relationshipStep(latestRow, latestRow.stage);
    const latestBody = cleanRelLatest(latestRow);
    const latestDesc = latestStage && latestBody && !latestBody.includes(latestStage)
      ? `【${latestStage}】${latestBody}`
      : (latestBody || latestStage || cleanRelMilestone(latestRow));
    const knownBy = [...new Set(milestones.slice(-2).flatMap(extractKnownBy))];
    const rolePriority = g.pairKeys.reduce((sum, k) => sum + roleWeightOf(k), 0);
    out.push({
      pair: g.pair,
      steps: chainParts,
      chain: chainParts.length > 1 ? chainParts.join(' → ') : '',
      latest: latestDesc,
      knownBy: knownBy.length ? knownBy : [...g.pair],
      relevance,
      rolePriority,
      lastFloor,
      latestTime: extractLatestPointTime(cardTimeText(latestRow)),
      isPreWarm: Boolean(warmCutoff > 0 && lastFloor > 0 && lastFloor < warmCutoff),
      cardIds: ordered.map(r => r.id),
      latestCard: latestRow,
    });
  }

  return out.sort((a, b) => b.relevance - a.relevance || b.rolePriority - a.rolePriority || b.lastFloor - a.lastFloor);
}

function threadMentions(cast,lexicon) {
  const owners=new Map();
  for (const key of cast) if ([...key].length>=2) owners.set(key,key);
  for (const entry of lexicon?.entries??[]) {
    if (entry.disabled || !isScenePerson(entry)) continue;
    const id=foldName(entry.name),ambiguous=new Set((entry.ambiguous??[]).map(foldName));
    for (const value of [entry.name,...(entry.aliases??[])]) {
      const name=foldName(value);
      if ([...name].length<2) continue;
      owners.set(name,ambiguous.has(name) || owners.has(name) && owners.get(name)!==id ? null : id);
    }
  }
  const terms=[...owners].filter(([,id])=>cast.has(id)).map(([word,id])=>({
    word,id,longer:[...owners.keys()].filter(n=>owners.get(n)!==id && n.length>word.length && n.includes(word))
  }));
  return (text,participants)=>{
    const hits=new Set();
    for (const {word,id,longer} of terms) {
      if (participants.has(id) || hits.has(id)) continue;
      for (let i=text.indexOf(word);i>=0;i=text.indexOf(word,i+1)) {
        if (!nameMentionAt(text,word,i)) continue;
        const inside=longer.some(other=>{
          const k=other.indexOf(word);
          return k>=0 && i>=k && text.startsWith(other,i-k);
        });
        if (!inside) { hits.add(id); break; }
      }
    }
    return [...hits];
  };
}

export function buildActiveThreads(cards, activePeopleSet, queryTerms, canonical, { warmCutoff = 0, hotCutoff = 0, live, playerKey = '', presentPeople = null, folded = null, cast = activePeopleSet, lexicon } = {}) {
  const mentions=threadMentions(cast,lexicon);
  const rows = (cards ?? []).filter(c => c.category === 'commitmentChanges' && !['retracted', 'superseded'].includes(c.lifecycleState));
  const active = [];
  for (const record of folded ?? foldThreads(rows)) {
    const title = record.threadTitle || record.title || recordTitle(record);
    const floor = cardMaxFloor(record);
    const { closed, current } = live ? verifiedLiveThread(record, live) : {};
    if (isTerminalThreadState(record.state) || closed) continue;
    const participants = (record.participants ?? []).map(p => canonical(p));
    const pKeys = [...new Set(participants.map(foldName))];
    const personHits = pKeys.filter(pk => activePeopleSet.has(pk)).length;
    const nonPlayerHits = pKeys.filter(pk => pk !== playerKey && activePeopleSet.has(pk)).length;
    const presentNonPlayerHits = presentPeople ? pKeys.filter(pk => pk !== playerKey && presentPeople.has(pk)).length : 0;
    const focusedCastBonus = participants.length <= 5 && (presentNonPlayerHits >= 2 || nonPlayerHits >= 2) ? 4
      : (participants.length <= 5 && presentNonPlayerHits >= 1 ? 2 : 0);
    const blob = foldName(`${title} ${record.content ?? record.description ?? ''}`);
    const strong=pKeys.filter(n=>cast.has(n));
    const weak=mentions([blob,record.immutable_anchor?.origin_text,record.origin?.origin_text,record.origin_text,
      typeof record.origin==='string'?record.origin:'',record.description].map(foldName).join('\n'),new Set(pKeys));
    const focused=strong.length+weak.length>=2 && [...strong,...weak].some(n=>n!==playerKey);
    const intersection=focused && pKeys.length<=5 ? (strong.length>=2?2:1) : 0;
    const topicHits = queryTerms.filter(t => blob.includes(t)).length;
    const isNative = record.memo2Version === 2;
    const isHot = hotCutoff > 0 && floor >= hotCutoff;
    const isRecent = warmCutoff <= 0 || floor >= warmCutoff;
    const dormantSpan = warmCutoff > 0 && floor >= 0 ? warmCutoff - floor : 0;
    // Legacy 1.x commitments were never closed on completion; skip ancient unqueried legacy threads
    if (!isNative && !isRecent && topicHits === 0 && personHits === 0 && !weak.length) continue;
    if (dormantSpan > 200 && topicHits === 0 && presentNonPlayerHits === 0 && !current) continue;
    if (dormantSpan > 400 && topicHits === 0 && !current) continue;
    const recencyBonus = isHot ? 8 : isRecent ? 5 : dormantSpan <= 200 ? 1 : -4;
    const projected = current?.progress ? {
      ...record,
      mutable_progress: {...record.mutable_progress, delta: [current.trigger, current.progress].filter(Boolean).join('；')}
    } : record;
    const threadParts = renderThreadParts(projected, 260);
    const actorScore = playerKey
      ? nonPlayerHits * 4 + presentNonPlayerHits * 2 + (personHits > nonPlayerHits ? 1 : 0) + focusedCastBonus
      : personHits * 3;
    active.push({
      id: record.id,
      title,
      status: threadStateLabel(record.state),
      participants,
      origin: threadParts.origin,
      progress: threadParts.progress,
      history: threadParts.history,
      content: threadParts.content,
      ambiguous: record.ambiguous,
      knownBy: extractKnownBy(record),
      strong, weak, intersection, topicHits,
      targeted: !!current || topicHits>0 || nonPlayerHits>0 || focused && weak.some(n=>n!==playerKey),
      score: actorScore + weak.length + topicHits * 4 + recencyBonus + (current ? 4 : 0),
      floor,
      record,
    });
  }

  return active.sort((a, b) => Number((b.topicHits ?? 0) > 0) - Number((a.topicHits ?? 0) > 0) || b.intersection - a.intersection || b.score - a.score || b.floor - a.floor);
}

function buildDiyRecallItems(cards, customModules, activePeopleSet, queryTerms, canonical) {
  const mods = activeModules(customModules ?? []).filter(m => m.inject || m.recallMode === 'always' || m.recallMode === 'search');
  if (!mods.length) return [];
  const modMap = new Map(mods.map(m => [m.id, m]));
  const grouped = new Map();

  for (const card of cards ?? []) {
    const parsed = parseModuleField(card.fieldKey ?? card.field ?? card.key ?? '');
    if (!parsed) continue;
    const mod = modMap.get(parsed.moduleId);
    const fieldDef = mod?.fields?.find(f => f.id === parsed.fieldId);
    if (!mod || !fieldDef) continue;
    const subject = mod.scope === 'global' ? '全局' : canonical(String(card.entity ?? mod.subject ?? '全局').trim());
    const key = `${mod.id}|${fieldDef.id}|${foldName(subject)}`;
    if (!grouped.has(key)) grouped.set(key, { mod, fieldDef, subject, rows: [] });
    grouped.get(key).rows.push(card);
  }

  const out = [];
  for (const g of grouped.values()) {
    const recallMode = g.mod.recallMode ?? (g.mod.inject ? 'always' : 'search');
    const isGlobal = g.mod.scope === 'global' || g.subject === '全局';
    const personActive = isGlobal || activePeopleSet.has(foldName(g.subject));
    const ordered = g.rows.sort((a, b) => cardMaxFloor(a) - cardMaxFloor(b));
    const updateMode = g.fieldDef.updateMode ?? g.mod.updateMode ?? 'overwrite';
    const values = ordered.map(r => narrativeText(factValue(r)).trim()).filter(Boolean);
    if (!values.length) continue;

    let renderedVal;
    if (updateMode === 'evolve') {
      renderedVal = values.join(' \u2192 ');
    } else if (updateMode === 'append') {
      renderedVal = values.join('；');
    } else {
      renderedVal = values.at(-1);
    }

    const blob = foldName(`${g.mod.name} ${g.fieldDef.label} ${g.subject} ${renderedVal}`);
    const queryHit = queryTerms.some(t => blob.includes(t));
    if (recallMode === 'always' && !personActive && !queryHit) continue;
    if (recallMode === 'search' && !queryHit) continue;

    out.push({
      id: ordered.at(-1).id,
      subject: g.subject,
      label: `${g.mod.name}·${g.fieldDef.label}`,
      value: renderedVal,
      latestValue: values.at(-1),
      knownBy: extractKnownBy(ordered.at(-1)),
      priority: (queryHit ? 4 : 0) + (personActive ? 2 : 0),
      record: ordered.at(-1),
    });
  }

  return out.sort((a, b) => b.priority - a.priority);
}

export function packActiveStateLanes({
  activeCards,
  consolidatedEvents,
  deltas,
  recent,
  openThreads,
  folded,
  lexicon,
  view,
  settings,
  customModules,
  castingOverrides,
  playerName,
  cleanPlayer,
  cleanedScene,
  cleanedFocusQuery,
  historyIntent,
  canonical,
  eligible,
  activePeople,
  presentPeople,
  casualPeople,
  pendingCast,
  remote,
  paired,
  expansion,
  commonTerms,
  latestSummarizedFloor,
  warmSpan,
  warmCutoff,
  hotCutoff,
  activeStateBudget,
  live,
  liveChat,
  deliveredState,
  sectionUnits,
}) {
  const roleAnalysis = view.roles ??= analyzeCharacterAutoRoles(activeCards, {
    dictionary: lexicon,
    castingOverrides,
    preparedEvents: consolidatedEvents,
    playerName,
  });
  const roleWeightOf = keyOrName => roleAnalysis.get(foldName(canonical(keyOrName)))?.weight ?? 2;

  const targets = epistemicTargets(cleanedFocusQuery, lexicon.entries ?? [], canonical, presentPeople, casualPeople);
  const eventById = new Map();
  const eventByClaim = new Map();
  for (const e of deltas) {
    eventById.set(e.id, e);
    if (e.claim_id) eventByClaim.set(e.claim_id, eventByClaim.has(e.claim_id) ? null : e);
  }
  const parentOf = c => c.category === 'events' ? c : c.eventRef ? eventById.get(c.eventRef)
    : c.eventRefs?.length === 1 ? eventById.get(c.eventRefs[0]) : eventByClaim.get(c.claim_id);
  const laterKnownByPerson = new Map();
  for (const c of activeCards) {
    if (c.hidden || c.is_hidden || c.category !== 'awarenessChanges' || String(c.status ?? c.knowledgeStatus).toLowerCase() !== 'known') continue;
    const k = foldName(canonical(c.person ?? c.subject ?? ''));
    if (!k || !eligible.has(k)) continue;
    if (!laterKnownByPerson.has(k)) laterKnownByPerson.set(k, []);
    laterKnownByPerson.get(k).push({card:c,floor:cardMaxFloor(c)});
  }
  const personLexicon = (lexicon.entries ?? []).filter(e => !e.disabled && e.kind === '人物' && e.name);
  const knownPersonKeys = new Set();
  const activePersonForms = new Set([...activePeople]);
  const personFormsList = personLexicon.map(e => {
    const key = foldName(e.name);
    const forms = [e.name, ...(e.aliases ?? [])].map(foldName).filter(s => s.length >= 2);
    for (const f of forms) {
      knownPersonKeys.add(f);
      if (activePeople.has(key) || eligible.has(key)) activePersonForms.add(f);
    }
    return { key, forms };
  }).filter(p => p.key.length >= 2);
  const nonPersonEntityTerms = (lexicon.entries ?? [])
    .filter(e => !e.disabled && e.kind !== '人物' && e.name)
    .flatMap(e => [e.name, ...(e.aliases ?? [])].map(foldName))
    .filter(s => s.length >= 3);
  const laterRelsByPerson = new Map();
  for (const c of activeCards) {
    if (c.hidden || c.is_hidden || c.category !== 'relationshipChanges') continue;
    const aKey = foldName(canonical(String(c.from ?? c.subject ?? '').trim()));
    const bKey = foldName(canonical(String(c.to ?? c.object ?? '').trim()));
    if (!aKey || !bKey) continue;
    const f = cardMaxFloor(c);
    const blob = foldName([c.stage, c.description].filter(Boolean).join(' '));
    for (const [self, peer] of [[aKey, bKey], [bKey, aKey]]) {
      if (!eligible.has(self)) continue;
      if (!laterRelsByPerson.has(self)) laterRelsByPerson.set(self, []);
      laterRelsByPerson.get(self).push({ floor: f, peer, blob, card: c });
    }
  }
  const laterCoPresenceByPerson = new Map();
  for (const ev of deltas) {
    if (ev.hidden || ev.is_hidden || ev.ambiguous || ev.last < 0) continue;
    const pSet = new Set((ev.participants ?? []).map(p => foldName(canonical(p))).filter(Boolean));
    const kSet = new Set(extractKnownBy(ev).map(p => foldName(canonical(p))).filter(Boolean));
    for (const who of eligible) {
      if (!pSet.has(who) || (kSet.size && !kSet.has(who))) continue;
      if (!laterCoPresenceByPerson.has(who)) laterCoPresenceByPerson.set(who, []);
      laterCoPresenceByPerson.get(who).push({ floor: ev.last, participants: pSet, knownBy: kSet, event: ev });
    }
  }
  const peopleInText = (textFold, excludeKey = '') => personFormsList
    .filter(p => p.key !== excludeKey && p.forms.some(f => textFold.includes(f)))
    .map(p => p.key);
  const isContradictedLater = (whoKey, floor, factFold, ref) => {
    const fFold = foldName(factFold);
    const claimId = typeof ref === 'object' ? ref?.claim_id ?? ref?.gap?.claim : ref;
    const knowns = laterKnownByPerson.get(whoKey) ?? [];
    const rels = laterRelsByPerson.get(whoKey) ?? [];
    const coEvents = laterCoPresenceByPerson.get(whoKey) ?? [];
    const claim = claimContent(fFold,whoKey);
    const exactMatch = knowns.some(row => {
      const c = row.card;
      if (row.floor <= floor && c.via !== 'user_confirmed' && c.epistemicStatus !== 'user_asserted') return false;
      if (!targets.compatible(c,ref)) return false;
      if (claimId && c.claim_id) return claimId === c.claim_id;
      const event = parentOf(ref);
      if (event && (c.eventRef === event.id || c.eventRefs?.includes(event.id))) return true;
      row.claim ??= claimContent(narrativeText(c.knowledge ?? c.fact ?? c.content ?? c.description),whoKey);
      row.blob ??= foldName(narrativeText(c.knowledge ?? c.fact ?? c.content ?? c.description));
      return !!claim && !!row.claim && claim === row.claim;
    });
    if (exactMatch) return true;
    if (floor < 0) return false;
    const laterKnownBlobs = () => knowns
      .filter(r => r.floor > floor && targets.compatible(r.card, ref))
      .map(r => (r.blob ??= foldName(narrativeText(r.card.knowledge ?? r.card.fact ?? r.card.content ?? r.card.description))));
    const laterRels = rels.filter(r => r.floor > floor && targets.compatible(r.card, ref));
    const laterCo = coEvents.filter(e => e.floor > floor && targets.compatible(e.event, ref));

    // 1. Fake-death / survival contradiction: resolved once whoKey meets Y alive later
    if (/(?:以为|误以为|认定|深信|确信|坚信|相信).*?(?:已死|身亡|殉职|死于|丧生|遇难)|(?:不知|未知|并不清楚).*?(?:活着|未死|生还|没死|并未死|尚在人世|假死)/u.test(fFold)) {
      const mentionedPeople = peopleInText(fFold, whoKey);
      if (mentionedPeople.some(y =>
        laterCo.some(e => e.participants.has(y) && (!e.knownBy.size || e.knownBy.has(y))) ||
        laterRels.some(r => r.peer === y && !/(?:遗物|死讯|悼念|祭奠|墓)/u.test(r.blob))
      )) return true;
    }
    // 1b. Basic name / girlfriend / adoptive-parent identity superseded by later shared history
    if (/(?:不知|未知)(?:道)?.{1,16}?的(?:姓名|名字|真名)/u.test(fFold)) {
      const mentionedPeople = peopleInText(fFold, whoKey);
      if (mentionedPeople.some(y => laterRels.some(r => r.peer === y) || laterCo.some(e => e.participants.has(y)))) return true;
    }
    if (/(?:女友|女朋友|未婚妻|恋人)(?:正是|是|系)/u.test(fFold)) {
      const others = peopleInText(fFold, whoKey);
      if (others.length >= 2 && others.every(y =>
        laterRels.some(r => r.peer === y || (personFormsList.find(p => p.key === y)?.forms ?? [y]).some(f => r.blob.includes(f)))
      )) return true;
    }
    if (/(?:养父|养母|师父|师门|保守派高层)/u.test(fFold)) {
      const others = peopleInText(fFold, whoKey);
      if (others.length >= 2) {
        const blobs = laterKnownBlobs();
        const allSeenTogether = blobs.some(b => others.every(y =>
          (personFormsList.find(p => p.key === y)?.forms ?? [y]).some(f => b.includes(f)))) ||
          laterCo.some(e => others.every(y => e.participants.has(y)));
        if (allSeenTogether) return true;
      }
    }
    // 2. Existence / acquaintance contradiction ("不知X的存在")
    const existMatch = fFold.match(/(?:不知|未知)(?:道)?(.{2,24}?)的存在/u);
    if (existMatch) {
      const seg = existMatch[1];
      const segPeople = peopleInText(seg, whoKey);
      const segOrgs = nonPersonEntityTerms.filter(t => seg.includes(t));
      if (segPeople.length && segPeople.every(y =>
        laterRels.some(r => r.peer === y) || laterCo.some(e => e.participants.has(y)) ||
        laterKnownBlobs().some(b => personFormsList.find(p => p.key === y)?.forms.some(f => b.includes(f)))
      )) return true;
      if (!segPeople.length && segOrgs.length && segOrgs.every(org =>
        laterRels.some(r => r.blob.includes(org)) || laterKnownBlobs().some(b => b.includes(org))
      )) return true;
    }
    // 3. Disguise / alias / true-identity / ace-card reveal ("不知桐原洋介实为吕树易容顶替", "不知B级空间系王牌正是星野源")
    if (/(?:不知|未知|未识破|未认出|以为|误以为).*?(?:实为|易容|顶替|假扮|伪装|化名|真名|真实身份|王牌正是)/u.test(fFold)) {
      const mentionedPeople = peopleInText(fFold, whoKey);
      const revealRe = /(?:真名|真实身份|识破|坦白|亮明|暴露易容|揭开伪装|获准直呼|破b|b级|空间折跃|瞬移|中枢报备)/u;
      if (mentionedPeople.some(y => {
        const forms = personFormsList.find(p => p.key === y)?.forms ?? [y];
        return laterRels.some(r => r.peer === y && revealRe.test(r.blob)) ||
          laterKnownBlobs().some(b => forms.some(f => b.includes(f)) && revealRe.test(b));
      })) return true;
    }
    // 4. Third-party mutual relationship disclosure ("还不知道星野源已把她的存在告诉了月见里葵")
    if (/(?:把.{1,12}?(?:的存在|的事|关系)?告诉了?|向.{1,12}?坦白了?)/u.test(fFold)) {
      const others = peopleInText(fFold, whoKey);
      if (others.length >= 2) {
        const mutualRe = /(?:情敌|未婚妻|女友|亲密|同床|恋情|过往|共侍|坦白)/u;
        for (const z of others) {
          const rest = others.filter(x => x !== z);
          if (laterRels.some(r => r.peer === z && mutualRe.test(r.blob) &&
            rest.some(x => (personFormsList.find(p => p.key === x)?.forms ?? [x]).some(f => r.blob.includes(f))))) return true;
        }
      }
    }
    // 5. Undercover identity / whereabouts disclosure ("不知X实际潜伏洛城...", "不知实为天罗地网潜伏卧底")
    if (/(?:不知|未知).*?(?:潜伏|卧底)/u.test(fFold)) {
      const others = peopleInText(fFold, whoKey);
      const undercoverRe = /(?:亮明.{0,12}潜伏|坦白.{0,12}潜伏|天罗地网中枢报备)/u;
      if (others.some(y => laterRels.some(r => r.peer === y && undercoverRe.test(r.blob)) ||
        laterKnownBlobs().some(b => undercoverRe.test(b)))) return true;
    }
    return false;
  };

  const epistemicGuards = [];
  const seenGuardKeys = new Set();
  const guardCandidates = activeCards.filter(c => c.category === 'awarenessChanges'
    && ((c.status ?? c.knowledgeStatus) !== 'known' || c.via === 'user_confirmed' || c.epistemicStatus === 'user_asserted'));
  if (targets.terms.size || remote.size) {
    const observers = new Set([...presentPeople,...remote]);
    const typed = new Set();
    for (const g of guardCandidates) {
      const parent = parentOf(g);
      if (parent) typed.add(parent.id+'|'+targets.keyOf(g.person ?? g.subject));
    }
    for (const event of deltas) {
      if (!event.infoGap || event.gap?.resolved || event.hidden || event.is_hidden || event.ambiguous) continue;
      const gap = foldName(event.infoGap);
      for (const who of observers) {
        if (!gap.includes(who) || typed.has(event.id+'|'+who)) continue;
        const person = canonical(who);
        const fact = scopedGap(event.infoGap,person);
        if (!fact || (!remote.has(who) && !targets.match(who,fact,event)?.direct)) continue;
        guardCandidates.push({ ...event, category:'awarenessChanges', eventRef:event.id, id:'gap:'+event.id+'|'+who,
          person, knowledge:fact, status:'explicitly_unaware', derived:true });
      }
    }
  }
  const retainsGuard=(who,clause,card,event=card)=>{
    const isTransient = transientGuard(clause,card,event);
    const matched = targets.match(who,clause,event,card);
    if (matched && !isTransient) return true;
    const ids=card.category==='awarenessChanges' && !card.derived ? [card.thread_id,...(card.thread_ids??[])].filter(Boolean) : [];
    if (ids.length && openThreads.some(t=>ids.includes(t.thread_id??t.id) && targets.compatible(t,card))) return true;
    const text=foldName(clause);
    if (event?.provenance?.linked && openThreads.some(t=>event.provenance.threads.includes(t.thread_id??t.id) &&
        targets.compatible(t,card) && (t.claim_id && t.claim_id===card.claim_id || foldName(t.content).includes(text)))) return true;
    if (isTransient) return false;
    return [...expansion.direct,...expansion.explicitTitleRoots].some(t=>t!==who && !activePeople.has(t) && !knownPersonKeys.has(t) && !commonTerms.has(t) && text.includes(t));
  };
  let expiredGuards=0;
  const positiveGuardQuery = foldName(expansion.cleanQuery).replace(/(?:\b(?:do\s+not|don't|never)\s+mention\b|\b(?:ignore|exclude|except|not|without)\b|别提|不提|不要提|不是|无关)/giu, ' ');
  const positiveGuardTerms = expansion.rareQueryTerms.filter(t => !activePersonForms.has(t) && !commonTerms.has(t)
    && (!/(?:^|\b)(?:do|not|don't|don|never|mention|ignore|exclude|except|without)(?:\b|$)|^(?:别提|不提|不要提|不是|无关)$/iu.test(t) || positiveGuardQuery.includes(t)));
  const guardFloors = new Map(guardCandidates.map(c=>[c,cardMaxFloor(c)]));
  for (const c of guardCandidates.sort((a,b)=>guardFloors.get(b)-guardFloors.get(a))) {
    const status = String(c.status ?? c.knowledgeStatus ?? '').toLowerCase();
    if (c.hidden || c.is_hidden || c.ambiguous) continue;
    const isUserConfirmedKnown = status === 'known' && (c.via === 'user_confirmed' || c.epistemicStatus === 'user_asserted');
    if (!['explicitly_unaware', 'mistaken'].includes(status) && !isUserConfirmedKnown) continue;
    const who = canonical(String(c.person ?? c.subject ?? '').trim());
    const whoKey = foldName(who);
    if (!who || !eligible.has(whoKey)) continue;
    const rawFact = narrativeText(c.knowledge ?? c.fact ?? c.content ?? c.description).trim();
    const event = parentOf(c);
    const floor = cardMaxFloor(c);
    const fact = (c.derived ? rawFact : guardText(c, c.person || c.subject || who, rawFact)).split('\uff1b')
      .map(part => {
        if (isUserConfirmedKnown) return part;
        if (isContradictedLater(whoKey,floor,part,c)) return '';
        if (floor>=warmCutoff || !transientGuard(part,c,event) || retainsGuard(whoKey,part,c,event)) return part;
        expiredGuards++;
        const stable=standingGuard(part);
        return stable && !isContradictedLater(whoKey,floor,stable,c) ? stable : '';
      }).filter(Boolean).join('\uff1b');
    if (!fact || c.resolved) continue;
    const factFold = foldName(fact);
    if (!isUserConfirmedKnown && event && (event.gap?.resolved || !targets.compatible(event,c))) continue;
    const proof = !isUserConfirmedKnown && targets.match(whoKey,fact,event,c);
    const contentHit = positiveGuardTerms.some(t => factFold.includes(t)
      && (!expansion.words.has(t) || [...t].length >= 3 || floor >= warmCutoff || expansion.direct.includes(t) || expansion.dictEntityTerms.includes(t)))
      || expansion.associatedTitles.some(t => factFold.includes(t));
    const topicHit = proof && event?.searchCues?.some(cue=>expansion.rareQueryTerms.some(t=>
      !targets.terms.has(t) && !targets.terms.get(proof.target).some(n=>n.includes(t)) && foldName(cue).includes(t)));
    const importance = c.importanceLevel ?? (isUserConfirmedKnown ? 4 : 3);
    if (!isUserConfirmedKnown && (floor < 0 || (!presentPeople.has(whoKey) && !remote.has(whoKey) && !contentHit))) continue;
    const dedupe = `${whoKey}|${status}|${factFold}`;
    if (seenGuardKeys.has(dedupe)) continue;
    seenGuardKeys.add(dedupe);
    const tag = c.derived ? '信息差' : status === 'mistaken' ? '误以为' : isUserConfirmedKnown ? '已知' : '明确不知情';
    epistemicGuards.push({
      id: c.id,
      card: c,
      text: `${who}（${tag}）：${fact}`,
      floor,
      isUserConfirmed: isUserConfirmedKnown,
      whoKey, event, target:proof?.target, direct:!!proof?.direct, topicHit:!!topicHit, contentHit:!!contentHit,
      queryHit: Number(!!proof || contentHit) + Number(isUserConfirmedKnown),
      importance,
    });
  }
  epistemicGuards.sort((a, b) => Number(b.isUserConfirmed) - Number(a.isUserConfirmed) || Number(b.direct) - Number(a.direct)
    || Number(!!b.target) - Number(!!a.target) || Number(b.topicHit) - Number(a.topicHit)
    || b.queryHit - a.queryHit || Number(remote.has(b.whoKey) && !!b.event?.provenance?.linked)-Number(remote.has(a.whoKey) && !!a.event?.provenance?.linked) || b.floor - a.floor || b.importance - a.importance);
  const retainedIds = retainEvidence(activeCards,[...openThreads,...epistemicGuards.map(g=>g.card)]);
  expansion.player = foldName(canonical(cleanPlayer));
  const sceneFold = foldName(cleanedScene);
  const mentioned = (text,k) => {
    if (k.length < 2) return false;
    for (let i=text.indexOf(k); i>=0; i=text.indexOf(k,i+1)) if (nameMentionAt(text,k,i)) return true;
    return false;
  };
  const relevant = k => k !== expansion.player && (eligible.has(k) || mentioned(sceneFold,k) || expansion.rareQueryTerms.includes(k));
  const relations = buildRelationshipChains(activeCards, eligible, canonical, roleWeightOf, retainedIds, warmCutoff);
  const completePair=relations.some(r=>r.relevance===2);
  const allRelChains = relations.filter(r=>{
    if (r.cardIds.some(id=>retainedIds.has(id))) return true;
    if (completePair && r.relevance<2 && !r.pair.some(n=>remote.has(foldName(n))) && !r.pair.some(n=>!eligible.has(foldName(n)) && (mentioned(foldName(cleanedFocusQuery),foldName(n)) || mentioned(sceneFold,foldName(n))))) return false;
    return !expansion.player || r.pair.some(n=>relevant(foldName(n)));
  });
  if (!allRelChains.length && !remote.size && !pendingCast.size) {
    const fallback=relations.find(r=>r.lastFloor>=hotCutoff);
    if (fallback) allRelChains.push(fallback);
  }
  const threadCast=new Set([...presentPeople,...pendingCast,...remote]);
  const allActiveThreads = buildActiveThreads(activeCards, eligible, expansion.rareQueryTerms.filter(t=>t!==expansion.player&&!commonTerms.has(t)), canonical, { warmCutoff, hotCutoff, live, playerKey: expansion.player, presentPeople, folded, cast:threadCast, lexicon });
  if (remote.size || pendingCast.size) {
    const activeTier=r=>r.pair.every(n=>presentPeople.has(foldName(n)))?3:paired(r.pair)?2:r.relevance===2?1:0;
    allRelChains.sort((a,b)=>activeTier(b)-activeTier(a));
    const tier = t => {
      const actors = t.knownBy.map(n=>canonical(n));
      if (paired(actors)) return 2;
      return Number(actors.some(n=>remote.has(foldName(n)) || pendingCast.has(foldName(n))));
    };
    allActiveThreads.sort((a,b)=>Number((b.topicHits ?? 0) > 0) - Number((a.topicHits ?? 0) > 0) || b.intersection-a.intersection || tier(b)-tier(a));
  }
  const pairSupport=t=>allRelChains.filter(r=>r.relevance>=2 && r.pair.every(n=>t.strong.includes(foldName(n)) || t.weak.includes(foldName(n))))
    .reduce((n,r)=>Math.max(n,r.cardIds.length),0);
  for (const t of allActiveThreads) t.support=pairSupport(t);
  allActiveThreads.sort((a,b)=>Number((b.topicHits ?? 0) > 0) - Number((a.topicHits ?? 0) > 0) || b.intersection-a.intersection || (a.intersection?b.support-a.support || (b.record.salience??0)-(a.record.salience??0):0));
  const loops = [...live.pending.values(), ...allActiveThreads];
  const allDiyItems = buildDiyRecallItems(activeCards, customModules, activePeople, expansion.rareQueryTerms, canonical);

  // Clean legacy core facts for active people (scaled & sorted by 5-tier role weight!)
  const queryFold = foldName(cleanedFocusQuery);
  const factCardsByPerson = new Map();
  const casualDeferredDecisions = [];
  for (const c of activeCards) {
    if (c.category !== 'entityFactChanges' || c.customModuleId) continue;
    for (const subj of characterRecordSubjects(c)) {
      const canon = canonical(subj);
      const key = foldName(canon);
      if (!eligible.has(key)) {
        if (casualPeople.has(key) && casualDeferredDecisions.length < 8) {
          casualDeferredDecisions.push({
            id: c.id,
            title: recordTitle(c),
            category: 'entityFactChanges',
            reason: '人物预算暂缓',
            status: 'budget',
            detail: 'casual_mention_cap',
          });
        }
        continue;
      }
      if (!factCardsByPerson.has(canon)) factCardsByPerson.set(canon, []);
      factCardsByPerson.get(canon).push(c);
    }
  }
  const recentLocByPerson = new Map();
  for (const e of recent) {
    const loc = foldName(String(e.location ?? '').trim());
    if (loc.length < 2) continue;
    for (const p of e.participants ?? []) {
      const pk = foldName(canonical(p));
      if (!pk) continue;
      if (!recentLocByPerson.has(pk)) recentLocByPerson.set(pk, []);
      recentLocByPerson.get(pk).push(loc);
    }
  }
  const GENERIC_LOC_BIGRAMS = new Set(['学校','高中','中学','大学','木屋','本宅','宅邸','公寓','单间','平房','别墅','一楼','二楼','三楼','客厅','卧室','书房','厨房','浴室','房间','教室','医院','车站','街头','巷口','走廊','院子','半年','租约','日间','晚间','就读','旁听','居住','常驻','斜对','对门','校外','原有','附近','一带','外围','地下','基地','仓库']);
  const allCharFacts = [];
  const delivered = live.tick !== null && deliveredState === readLiveState(liveChat?.[live.tick]);
  for (const f of live.facts) {
    const name = canonical(f.entity);
    if (!factCardsByPerson.has(name)) factCardsByPerson.set(name, []);
  }
  for (const [subject, fCards] of factCardsByPerson.entries()) {
    const key = foldName(subject);
    const rWeight = roleWeightOf(key);
    const explicitlyQueried = mentioned(queryFold,key);
    // Mob (龙套, weight 1) never consumes standing core-fact budget unless explicitly queried
    if (rWeight <= 1 && !remote.has(key) && !pendingCast.has(key) && !presentPeople.has(key) && !explicitlyQueried && !live.facts.some(f=>canonical(f.entity) === subject)) continue;
    const factLimit = Infinity;
    const liveFacts = live.facts.filter(f => foldName(canonical(f.entity)) === key);
    const cleaned = cleanLegacyCharacterFacts(fCards, { projection: true, query: cleanedFocusQuery, limit: factLimit, asOf: live.asOf, liveFacts, excludeLive: delivered, includeHistorical: explicitlyQueried && historyIntent, retainedIds });
    const recentLocs = recentLocByPerson.get(key) ?? [];
    if (recentLocs.length >= 3) {
      const stateBlob = cleaned.filter(f => !f.historical && f.key === 'K_STATE').map(f => foldName(f.value)).join(' ');
      const activeLocBlob = recentLocs.join(' ') + ' ' + stateBlob;
      for (const f of cleaned) {
        if (f.historical || f.live || f.key !== 'K_LOC' || latestSummarizedFloor - f.floor <= Math.max(250, warmSpan)) continue;
        const primaryClause = foldName(String(f.value ?? '').split(/[；;。！？\n]/u)[0] ?? '').replace(/[^\p{Script=Han}a-z0-9]/gu, '');
        const placeBigrams = [];
        for (let i = 0; i <= primaryClause.length - 2; i++) {
          const bg = primaryClause.slice(i, i + 2);
          if (!GENERIC_LOC_BIGRAMS.has(bg)) placeBigrams.push(bg);
        }
        if (placeBigrams.length >= 2 && !placeBigrams.some(bg => activeLocBlob.includes(bg))) {
          f.historical = true;
        }
      }
    }
    if (cleaned.length) {
      allCharFacts.push({
        subject,
        facts: cleaned,
        retrospective: explicitlyQueried && historyIntent,
        explicitlyQueried,
        isPresent: presentPeople.has(key),
        triggered: remote.has(key) || pendingCast.has(key),
        focused: explicitlyQueried || key === expansion.player,
        roleWeight: rWeight,
      });
    }
  }
  allCharFacts.sort((a, b) => Number(b.isPresent) - Number(a.isPresent) || Number(b.focused) - Number(a.focused) || b.roleWeight - a.roleWeight);

  const chosenRels = [], chosenThreads = [], chosenDiy = [], chosenFacts = [], chosenGuards = [];
  const activeRejected = [];
  const crowd = Math.max(1, presentPeople.size + remote.size);
  const factor = Math.max(1, allCharFacts.filter(r=>r.isPresent || r.triggered).length);
  const factRows = [], pastRows=[];
  for (const row of allCharFacts) {
    const latest = new Map();
    for (const fact of row.facts) {
      const previous = latest.get(fact.label);
      if (!previous || previous.floor < fact.floor) latest.set(fact.label,fact);
    }
    const ranked = row.facts.map(f => {
      const dated = f.historical && f.key === 'K_ID' && latest.get(f.label) === f;
      const primary = (row.isPresent || row.triggered) && (!f.historical || dated);
      const rank = f.historical ? (dated ? 1 : 3) : row.isPresent || row.triggered ? 0 : 2;
      return {subject:row.subject, facts:[f], primary, rank, focused:row.focused, triggered:row.triggered};
    });
    ranked.sort((a,b)=>a.rank-b.rank);
    ranked.forEach((r,index)=>{
      const f=r.facts[0];
      if (!f.historical) factRows.push({...r,index});
      else if (row.retrospective || f.queried || f.evidenceOnly && row.focused || r.rank===1 && row.focused) {
        const valFold = foldName(f.value ?? '');
        const topicMatched = Boolean(f.queried || expansion.rareQueryTerms.some(t =>
          t.length >= 2 && !activePeople.has(t) && !knownPersonKeys.has(t) && !commonTerms.has(t) && valFold.includes(t)));
        pastRows.push({...r,index,retrospective:row.retrospective,topicMatched,priority:topicMatched?5:row.retrospective && !f.evidenceOnly?(f.queried?4:3):r.rank===1?2:f.evidenceOnly?1:0});
      }
    });
  }
  factRows.sort((a,b)=>a.rank-b.rank || a.index-b.index || Number(b.triggered)-Number(a.triggered));
  const coldCoactorOnly = g => g.floor < warmCutoff && !g.contentHit && !g.topicHit && !g.isUserConfirmed && (!g.target || presentPeople.has(g.target));
  const coldOffstagePairCounts = new Map();
  const coldActorCounts = new Map();
  const guardCountByActor = new Map();
  const prioritizedGuards = [], passiveFirst = [], passiveSecond = [];
  for (const g of epistemicGuards) {
    const count = guardCountByActor.get(g.whoKey) ?? 0;
    let allowPriority = (!coldCoactorOnly(g) && (g.target || g.queryHit)) || g.isUserConfirmed || (!count && remote.has(g.whoKey));
    if (allowPriority && g.floor < warmCutoff && !g.isUserConfirmed) {
      const actorColdUsed = coldActorCounts.get(g.whoKey) ?? 0;
      if (actorColdUsed >= 3) allowPriority = false;
      else if (!g.contentHit && !g.topicHit && g.target && !presentPeople.has(g.target)) {
        const pairKey = `${g.whoKey}|${g.target}`;
        const used = coldOffstagePairCounts.get(pairKey) ?? 0;
        if (used >= 2) allowPriority = false;
        else coldOffstagePairCounts.set(pairKey, used + 1);
      }
      if (allowPriority) coldActorCounts.set(g.whoKey, actorColdUsed + 1);
    }
    if (allowPriority) {
      prioritizedGuards.push(g);
      guardCountByActor.set(g.whoKey, count + 1);
    } else if (count === 0) {
      passiveFirst.push(g);
      guardCountByActor.set(g.whoKey, 1);
    } else if (count === 1) {
      passiveSecond.push(g);
      guardCountByActor.set(g.whoKey, 2);
    }
  }
  const passiveGuardCap = Math.max(4, Math.min(6, crowd + 2));
  const passiveOrdered = [...passiveFirst, ...passiveSecond];
  const guardRows = [...prioritizedGuards, ...passiveOrdered.slice(0, Math.max(0, passiveGuardCap - prioritizedGuards.length))];
  const guardTier=g=>g.target || g.queryHit || g.isUserConfirmed ? 3 :
    presentPeople.has(g.whoKey) && g.floor>=hotCutoff ? 2 : remote.has(g.whoKey) ? 1 : 0;
  if (remote.size) guardRows.sort((a,b)=>guardTier(b)-guardTier(a));
  pairGuardClues(guardRows,allActiveThreads,settings.personaEnabled===false?[]:allCharFacts,deltas,activeCards,canonical,lexicon,view,r=>renderThreadParts(r,260));
  const pairedFacts = new Set(guardRows.filter(g=>g.clue?.kind==='fact').map(g=>g.clue.id));
  if (pairedFacts.size) factRows.sort((a,b)=>Number(pairedFacts.has(b.facts[0].source_ref))-Number(pairedFacts.has(a.facts[0].source_ref)));
  const pairedThreads=new Set(guardRows.filter(g=>g.clue?.kind==='thread').map(g=>g.clue.id));
  const threadRows=allActiveThreads.filter(t=>t.targeted || pairedThreads.has(t.id) ||
    t.knownBy.some(n=>relevant(foldName(canonical(n)))));
  if (!threadRows.length) threadRows.push(...allActiveThreads.filter(t=>t.floor>=hotCutoff));
  const passive = g=>(coldCoactorOnly(g) || !g.target && !g.queryHit) && !g.isUserConfirmed && !remote.has(g.whoKey);
  const guardPassiveBudget = Math.max(280, Math.floor(activeStateBudget * 0.25));
  const lanes = [
    ['guards',guardRows,chosenGuards,1,g=>g.text],
    ['threads',threadRows.length?threadRows:allActiveThreads,chosenThreads,1,t=>[t.title,t.content,...t.participants,...t.knownBy].join(' ')],
    ['relationships',allRelChains,chosenRels,1],
    ['facts',settings.personaEnabled===false?[]:factRows,chosenFacts,factor,row=>row.subject+' '+row.facts[0].label+' '+row.facts[0].value],
    ['diy',allDiyItems,chosenDiy,1,d=>[d.subject,d.label,d.value].join(' ')]
  ];
  const pending = lanes.map(([kind,rows,picked,weight,format])=>{
    const overhead = kind==='guards'?2:kind==='facts'?7:16;
    const queue = rows.map(item=>{
      if (kind==='relationships') {
        const versions=relationshipVersions(item).map(v=>({item:v,cost:sectionUnits({relationships:[v]})}));
        return {item,cost:Math.min(...versions.map(v=>v.cost)),versions};
      }
      const fullCost = estimateUnits(format(item))+overhead;
      if (kind!=='diy' || item.latestValue===item.value) return {item,cost:fullCost};
      const latest = {...item,value:item.latestValue};
      return {item:latest,cost:estimateUnits(format(latest))+overhead,full:item,fullCost};
    });
    return {kind,queue,picked,weight,accepted:[],minimum:queue.reduce((m,x)=>Math.min(m,x.cost),Infinity)};
  }).filter(l=>l.queue.length);
  const packFacts = () => {
    const bucket = pending.find(l=>l.kind==='facts');
    if (!bucket) return;
    chosenFacts.length = 0;
    const groups = new Map();
    for (const {item} of bucket.accepted) {
      if (!groups.has(item.subject)) {
        const row = {subject:item.subject,facts:[]};
        groups.set(item.subject,row);
        chosenFacts.push(row);
      }
      groups.get(item.subject).facts.push(item.facts[0]);
    }
  };
  const activeCost = () => {
    packFacts();
    return sectionUnits({relationships:chosenRels,diyItems:chosenDiy,characterFacts:chosenFacts,
      epistemicGuards:chosenGuards,activeThreads:chosenThreads});
  };
  let activeUsed = 0;
  let passiveGuardUsed = 0;
  let threadsUsed = 0;
  const threadSoftCap = Math.max(850, Math.floor(activeStateBudget * 0.45));
  const buddy = clue => {
    if (!clue || clue.kind==='event') return;
    const lane=pending.find(l=>l.kind===(clue.kind==='thread'?'threads':'facts'));
    const index=lane?.queue.findIndex(e=>(e.item.id??e.item.facts?.[0].source_ref)===clue.id);
    if (index>=0) return {lane,index,cost:lane.queue[index].cost};
  };
  const linked = item=>chosenGuards.some(g=>g.clue &&
    (g.clue.kind==='thread' && g.clue.id===item.id ||
      g.clue.kind==='fact' && item.facts?.some(f=>f.source_ref===g.clue.id)));
  const accept = (lane,available) => {
    if (available<lane.minimum) return false;
    if (lane.kind==='relationships' && lane.queue[0]?.cost>available) return false;
    const i = lane.queue.findIndex(e=>{
      if (e.cost>available) return false;
      if (lane.kind==='guards' && e.cost+(buddy(e.item.clue)?.cost??0)>available) return false;
      if (lane.kind==='guards' && passive(e.item)) {
        return lane.accepted.length===0 || remote.size && guardTier(e.item)===2 || passiveGuardUsed + e.cost <= guardPassiveBudget;
      }
      if (lane.kind==='threads') {
        const urgent = (e.item.topicHits ?? 0) > 0 || pairedThreads.has(e.item.id);
        if (!urgent && (lane.accepted.length >= 6 || threadsUsed + e.cost > threadSoftCap)) return false;
        if (lane.accepted.length >= 8) return false;
      }
      return true;
    });
    if (i<0) return false;
    const [next] = lane.queue.splice(i,1);
    const entry = next.versions ? {...next.versions.find(v=>v.cost<=available),original:next} : next.fullCost<=available ? {item:next.full,cost:next.fullCost} : next;
    const companion=lane.kind==='guards' && buddy(entry.item.clue);
    if (companion) {
      const {lane:other,index}=companion;
      const [peer]=other.queue.splice(index,1);
      other.accepted.push(peer);
      if (other.kind==='threads') { other.picked.push(peer.item); threadsUsed+=peer.cost; }
      activeUsed+=peer.cost;
    }
    lane.accepted.push(entry);
    if (lane.kind==='guards' && passive(entry.item)) passiveGuardUsed += entry.cost;
    if (lane.kind==='threads') threadsUsed += entry.cost;
    if (lane.kind!=='facts') lane.picked.push(entry.item);
    activeUsed += entry.cost;
    return true;
  };
  for (const [i,lane] of pending.entries()) {
    const reserve = pending.slice(i+1).reduce((n,v)=>n+v.minimum,0);
    accept(lane,activeStateBudget-activeUsed-reserve);
  }
  const fill = () => {
    let any = false, added;
    do {
      added = false;
      for (const lane of pending) {
        for (let i=0;i<lane.weight;i++) {
          if (!accept(lane,activeStateBudget-activeUsed)) break;
          any = added = true;
        }
      }
    } while (added);
    return any;
  };
  fill();
  activeUsed = activeCost();
  if (activeUsed<activeStateBudget && fill()) activeUsed = activeCost();
  while (activeUsed>activeStateBudget) {
    const candidates = pending.filter(l=>l.accepted.length && !linked(l.accepted.at(-1).item));
    const lane = candidates.sort((a,b)=>Number(b.accepted.length>1)-Number(a.accepted.length>1) ||
      b.accepted.length/b.weight-a.accepted.length/a.weight)[0];
    if (!lane) break;
    const removed=lane.accepted.pop();
    lane.queue.unshift(removed.original??removed);
    if (lane.kind!=='facts') lane.picked.pop();
    activeUsed = activeCost();
  }
  chosenThreads.sort((a,b)=>allActiveThreads.indexOf(a)-allActiveThreads.indexOf(b));
  return {
    roleWeightOf,
    targets,
    isContradictedLater,
    retainsGuard,
    expiredGuards,
    retainedIds,
    loops,
    delivered,
    casualDeferredDecisions,
    chosenRels,
    chosenThreads,
    chosenDiy,
    chosenFacts,
    chosenGuards,
    pending,
    pastRows,
    pairedFacts,
    activeCost,
    activeUsed,
    linked,
  };
}

export function applyFocusLoanAndPastFacts({
  pending,
  focusBudget,
  focusUsed,
  activeStateBudget,
  activeUsed: initialActiveUsed,
  activeCost,
  chosenRels,
  chosenDiy,
  chosenFacts,
  chosenGuards,
  chosenThreads,
  pastRows,
  pairedFacts,
  paired,
  presentPeople,
  pendingCast,
  settings,
  sectionUnits,
}) {
  let activeUsed = initialActiveUsed;
  const activeRejected = [];
  const factLane = pending.find(l=>l.kind==='facts');
  const freeFocus = Math.max(0,focusBudget-focusUsed);
  const ceiling=activeStateBudget+Math.min(freeFocus,activeStateBudget);
  if (factLane && freeFocus && activeStateBudget) {
    const before = factLane.accepted.length;
    const candidates = factLane.queue.slice()
      .sort((a,b)=>Number(b.item.primary)-Number(a.item.primary)||Number(b.item.focused)-Number(a.item.focused));
    for (const entry of candidates) {
      if (activeUsed + entry.cost > ceiling) continue;
      activeUsed += entry.cost;
      factLane.accepted.push(entry);
    }
    if (factLane.accepted.length > before) {
      activeUsed = activeCost();
      while (activeUsed > ceiling && factLane.accepted.length > before) {
        factLane.accepted.pop();
        activeUsed = activeCost();
      }
      const added = new Set(factLane.accepted.slice(before));
      factLane.queue = factLane.queue.filter(e=>!added.has(e));
    }
  }
  const relLane = pending.find(l=>l.kind==='relationships');
  if (relLane && freeFocus && activeStateBudget) {
    for (const entry of relLane.queue.slice()) {
      const pair=entry.item.pair;
      if (!paired(pair) && !pair.every(n=>presentPeople.has(foldName(n)) || pendingCast.has(foldName(n)))) break;
      let packed=false;
      for (const version of entry.versions) {
        if (activeUsed+version.cost>ceiling) continue;
        chosenRels.push(version.item);
        const used=activeCost();
        if (used<=ceiling) { activeUsed=used; packed=true; break; }
        chosenRels.pop();
      }
      if (!packed) break;
      relLane.queue.splice(relLane.queue.indexOf(entry),1);
    }
  }
  const historyBudget=Math.floor(activeStateBudget/10);
  const currentCost=activeUsed;
  let historyCount=0;
  if (historyBudget && settings.personaEnabled!==false) {
    const ceilingPast=Math.min(ceiling,currentCost+historyBudget);
    const eligiblePast=pastRows.filter(item => item.retrospective || item.topicMatched || pairedFacts.has(item.facts[0].source_ref));
    for (const item of eligiblePast.sort((a,b)=>b.priority-a.priority||a.index-b.index)) {
      if (historyCount>=4) break;
      const prior=chosenFacts.find(p=>p.subject===item.subject);
      if (!prior && !item.focused) continue;
      const row=prior??{subject:item.subject,facts:[]};
      if (!prior) chosenFacts.push(row);
      row.facts.push(item.facts[0]);
      const used=sectionUnits({relationships:chosenRels,diyItems:chosenDiy,characterFacts:chosenFacts,
        epistemicGuards:chosenGuards,activeThreads:chosenThreads});
      if (used>ceilingPast) {
        row.facts.pop();
        if (!prior) chosenFacts.pop();
      } else {
        activeUsed=used;
        historyCount++;
      }
    }
  }
  const historyUsed=activeUsed-currentCost;
  const focusLoan = Math.max(0,activeUsed-activeStateBudget);
  for (const lane of pending) {
    if (lane.queue.length) activeRejected.push({lane:lane.kind,count:lane.queue.length,reason:'budget'});
  }
  return {
    activeUsed,
    focusLoan,
    historyBudget,
    historyUsed,
    historyCount,
    activeRejected,
  };
}
