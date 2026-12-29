/**
 * Zero-API Cumulative Automatic Character Positioning (`角色定位`) Analyzer.
 *
 * Evaluates every character across accumulated memory up to the latest summarized floor
 * (combining LLM `inferredRole` votes from YAML `人物更新.定位` with multi-window narrative
 * recurrence, attributes, relationships, persona/inner-life depth, dialogues, and plot threads)
 * into 5 weighted tiers:
 *   - `lead`    (主角 · 权重 5)
 *   - `core`    (主要角色 · 权重 4)
 *   - `support` (配角 · 权重 3)
 *   - `guest`   (客串 · 权重 2)
 *   - `mob`     (龙套 · 权重 1)
 *
 * Strict Manual Override Rule:
 *   Any character whose `castingOverrides[key].manual.role === true` (user manually modified
 *   and saved) is NEVER overwritten by automatic analysis or post-summary updates.
 */

import { foldName } from './persona-identity.js';
import { PERSONA_ROLES, personaCasting, characterMemoryWeight } from './persona-casting.js';
import { sourceFloors } from './product-narrative.js';
import { explicitSubjectNames, factKey } from './product-person-profiles.js';
import { sanitizePersonName } from './product-dictionary.js';
import { consolidateEvolvingEvents } from './memo2-schema.js';

const PRONOUN_NOISE_RE = /^(?:我|你|他|她|它|我们|你们|他们|她们|众人|全员|公开|所有人|大家|旁人|路人|未知|无|全局|user|assistant|system|narrator|旁白)$/iu;

// Generic unnamed occupation / group labels without recurring narrative depth default toward `mob` (龙套)
const GENERIC_MOB_TITLE_RE = /(?:组长|队长|参谋|店员|服务员|跑堂|小二|司机|保安|门卫|看门人|执事|大叔|老住持|长辈|主管|精锐|雇员|男女生|男生|女生|弟子|护卫|侍女|士兵|警员|衙役|兵丁|家丁|丫鬟|医生|护士|僧人|随从|手下|伙计|摊主|掌柜|值班员|哨兵|船员|乘客|游客|记者)$/u;

const LLM_ROLE_PRIOR = Object.freeze({
  lead: 26,
  core: 15,
  support: 6,
  guest: -2,
  mob: -10,
});

function toFlatCards(cardsOrRecords) {
  if (Array.isArray(cardsOrRecords)) return cardsOrRecords;
  if (!cardsOrRecords || typeof cardsOrRecords !== 'object') return [];
  const out = [];
  for (const cat of ['events', 'entityFactChanges', 'relationshipChanges', 'personaChanges', 'commitmentChanges', 'performanceHints']) {
    for (const r of cardsOrRecords[cat] ?? []) {
      if (r && !['retracted', 'superseded'].includes(r.lifecycleState)) {
        out.push(r.category ? r : { ...r, category: cat });
      }
    }
  }
  return out;
}

function buildCanonicalResolver(dictionary = null) {
  const canonMap = new Map();
  for (const entry of dictionary?.entries ?? []) {
    if (!entry || entry.disabled || entry.kind !== '人物') continue;
    const amb = new Set((entry.ambiguous ?? []).map(foldName));
    for (const n of [entry.name, ...(entry.aliases ?? [])]) {
      const k = foldName(n);
      if (k && !amb.has(k) && !canonMap.has(k)) canonMap.set(k, entry.name);
    }
  }
  return raw => {
    const clean = sanitizePersonName(String(raw ?? '').trim());
    if (!clean || PRONOUN_NOISE_RE.test(clean)) return '';
    return canonMap.get(foldName(clean)) ?? clean;
  };
}

const analysisMemo = new WeakMap();

/**
 * Analyze all characters and return a Map<foldedName, RoleAnalysisEntry>.
 */
export function analyzeCharacterAutoRoles(cardsOrRecords = [], {
  dictionary = null,
  castingOverrides = {},
  playerName = '',
  preparedEvents = null,
} = {}) {
  const cleanPlayer = String(playerName ?? '').trim();
  const normalizedOverrides = {};
  for (const [k, v] of Object.entries(castingOverrides ?? {})) {
    const fk = foldName(k);
    if (!fk || !v) continue;
    normalizedOverrides[fk] = v;
  }
  const ovSig = Object.entries(normalizedOverrides)
    .map(([k, v]) => `${k}:${v?.role ?? ''}:${v?.manual?.role ? 1 : 0}:${v?.playerControlled ? 1 : 0}`)
    .sort()
    .join('|');
  const dictLen = dictionary?.entries?.length ?? 0;
  const cacheSig = `${dictLen}|${cleanPlayer}|${ovSig}`;

  if (Array.isArray(cardsOrRecords)) {
    const hit = analysisMemo.get(cardsOrRecords);
    if (hit && hit.sig === cacheSig && hit.dictionary === dictionary) return hit.result;
  }

  const cards = toFlatCards(cardsOrRecords).filter(c => c && !['retracted', 'superseded'].includes(c.lifecycleState));
  const resolveName = buildCanonicalResolver(dictionary);
  const nonPeople = new Set(
    (dictionary?.entries ?? [])
      .filter(e => e && !e.disabled && ['地点', '组织', '物品'].includes(e.kind))
      .map(e => foldName(e.name))
  );

  const buckets = new Map();
  const byName = new Map();
  const ensure = rawName => {
    if (byName.has(rawName)) return byName.get(rawName);
    const canon = resolveName(rawName);
    if (!canon) return null;
    const key = foldName(canon);
    if (!key || nonPeople.has(key)) return null;
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        name: canon,
        eventIds: new Set(),
        windows: new Set(),
        factFields: new Set(),
        relPeers: new Set(),
        personaCount: 0,
        ownDialogueCount: 0,
        threadCount: 0,
        latestFloor: -1,
        latestRoleFloor: -2,
        inferredRole: '',
      });
    }
    byName.set(rawName,buckets.get(key));
    return buckets.get(key);
  };

  const recordFloors = (b, card) => {
    const fl = (card.sourceFloors?.length ? card.sourceFloors : sourceFloors(card)).filter(f => Number.isInteger(f) && f >= 0);
    if (!fl.length) return -1;
    const maxF = Math.max(...fl);
    if (maxF > b.latestFloor) b.latestFloor = maxF;
    // Count 1 narrative window per batch card occurrence (using latest floor of that batch card)
    // so a merged multi-hundred-floor storyline never inflates 1 appearance into 20 windows.
    b.windows.add(Math.floor(maxF / 50));
    return maxF;
  };

function splitCleanActorNames(raw) {
  return explicitSubjectNames(raw)
    .flatMap(s => String(s ?? '').split(/\s*[、，/]\s*/u))
    .map(s => s.trim())
    .filter(s => s && !PRONOUN_NOISE_RE.test(s));
}

// 1. Consolidated storylines give accurate event participation counts without fragment inflation
  const consolidatedEvents = preparedEvents ?? consolidateEvolvingEvents(cards, { includeFocus: true, lazySummary: true });
  for (const ev of consolidatedEvents) {
    for (const p of splitCleanActorNames(ev.participants)) {
      const b = ensure(p);
      if (!b) continue;
      b.eventIds.add(ev.id || ev.eventKey || ev.title);
      const fl = (ev.sourceFloors ?? sourceFloors(ev)).filter(f => Number.isInteger(f) && f >= 0);
      if (fl.length) {
        const maxF = Math.max(...fl);
        if (maxF > b.latestFloor) b.latestFloor = maxF;
      }
    }
  }

  // 2. Character facts, relationships, persona shifts, inner monologues, dialogues & commitments
  for (const c of cards) {
    if (c.customModuleId) continue;
    if (c.category === 'entityFactChanges') {
      for (const s of splitCleanActorNames(c.entity ?? c.entityId ?? c.subject)) {
        const b = ensure(s);
        if (!b) continue;
        const fk = foldName(c.fieldLabel ?? factKey(c) ?? '');
        if (fk) b.factFields.add(fk);
        const maxF = recordFloors(b, c);
        if (c.inferredRole && Object.hasOwn(PERSONA_ROLES, c.inferredRole) && maxF >= b.latestRoleFloor) {
          b.latestRoleFloor = maxF;
          b.inferredRole = c.inferredRole;
        }
      }
    } else if (c.category === 'relationshipChanges') {
      const endpoints = [c.from ?? c.subject, c.to ?? c.object]
        .flatMap(splitCleanActorNames)
        .map(resolveName)
        .filter(Boolean);
      if (endpoints.length >= 2) {
        const [a, bName] = endpoints;
        const ba = ensure(a), bb = ensure(bName);
        if (ba && bb && ba.key !== bb.key) {
          ba.relPeers.add(bb.key);
          bb.relPeers.add(ba.key);
          recordFloors(ba, c);
          recordFloors(bb, c);
        }
      }
    } else if (c.category === 'personaChanges' || c.category === 'performanceHints') {
      for (const s of splitCleanActorNames(c.subject ?? c.person ?? c.entity)) {
        const b = ensure(s);
        if (!b) continue;
        if (c.category === 'personaChanges') b.personaCount++;
        if (c.innerLife?.text) b.personaCount++;
        const maxF = recordFloors(b, c);
        if (c.inferredRole && Object.hasOwn(PERSONA_ROLES, c.inferredRole) && maxF >= b.latestRoleFloor) {
          b.latestRoleFloor = maxF;
          b.inferredRole = c.inferredRole;
        }
      }
      for (const q of c.keyDialogues ?? []) {
        for (const sp of explicitSubjectNames(q?.speaker)) {
          const b = ensure(sp);
          if (b) b.ownDialogueCount++;
        }
      }
    } else if (c.category === 'commitmentChanges') {
      for (const p of splitCleanActorNames(c.participants ?? c.subject)) {
        const b = ensure(p);
        if (!b) continue;
        b.threadCount++;
        recordFloors(b, c);
      }
    } else if (c.category === 'events') {
      for (const p of splitCleanActorNames(c.participants)) {
        const b = ensure(p);
        if (b) recordFloors(b, c);
      }
      for (const q of c.keyDialogues ?? []) {
        for (const sp of explicitSubjectNames(q?.speaker)) {
          const b = ensure(sp);
          if (b) b.ownDialogueCount++;
        }
      }
    }
  }

  const playerFold = cleanPlayer && !PRONOUN_NOISE_RE.test(cleanPlayer)
    ? foldName(resolveName(cleanPlayer))
    : '';

  const totalEvents = Math.max(1, consolidatedEvents.length);
  const scored = [];
  for (const b of buckets.values()) {
    const eventCount = b.eventIds.size;
    const distinctWindows = Math.max(b.windows.size, eventCount > 0 ? 1 : 0);
    const factCount = b.factFields.size;
    const relCount = b.relPeers.size;
    const voiceDepth = b.personaCount + b.ownDialogueCount;
    const priorBonus = b.inferredRole ? (LLM_ROLE_PRIOR[b.inferredRole] ?? 0) : 0;
    const score = eventCount * 3.5
      + Math.min(12, distinctWindows) * 3
      + factCount * 4.5
      + relCount * 7
      + Math.min(12, voiceDepth) * 2.8
      + Math.min(5, b.threadCount) * 1.8
      + priorBonus;
    scored.push({ ...b, eventCount, distinctWindows, factCount, relCount, voiceDepth, score });
  }
  scored.sort((a, b) => b.score - a.score || b.latestFloor - a.latestFloor);
  const topScore = scored[0]?.score ?? 1;

  const result = new Map();
  let autoLeadCount = 0;
  let autoCoreCount = 0;

  for (const item of scored) {
    const savedRaw = normalizedOverrides[item.key];
    const saved = savedRaw ? personaCasting(savedRaw) : null;
    const manualRoleLocked = Boolean(saved?.manual?.role && saved.role && saved.role !== 'unknown');
    const isPlayer = Boolean(
      (saved?.manual?.playerControlled ? saved.playerControlled : false) ||
      (playerFold && item.key === playerFold)
    );

    let autoRole = 'mob';
    const hasOwnDossier = item.factCount > 0 || item.relCount > 0 || item.voiceDepth > 0;
    const genericMobTitle =
      !['lead', 'core', 'support'].includes(item.inferredRole) &&
      GENERIC_MOB_TITLE_RE.test(item.name) &&
      (!hasOwnDossier || (item.relCount === 0 && item.voiceDepth === 0 && item.factCount <= 1 && item.eventCount <= 1 && item.distinctWindows <= 1));

    if (isPlayer) {
      autoRole = 'lead';
      autoLeadCount++;
    } else if (
      autoLeadCount < 2 &&
      (item.inferredRole === 'lead' ||
        (totalEvents >= 4 && item.eventCount >= Math.max(3, totalEvents * 0.42) && item.score >= topScore * 0.65 && (item.factCount >= 2 || item.relCount >= 1)))
    ) {
      autoRole = 'lead';
      autoLeadCount++;
    } else if (
      !genericMobTitle &&
      (item.inferredRole === 'core' && (hasOwnDossier || item.eventCount >= 2) ||
        (autoCoreCount < 12 && (totalEvents >= 8
          ? item.score >= Math.max(36, topScore * 0.22) &&
            (item.distinctWindows >= 2 || item.relCount >= 2) &&
            (item.factCount >= 2 || item.relCount >= 1) &&
            (item.factCount + item.relCount + item.voiceDepth >= 3)
          : item.score >= 13 && (item.factCount >= 2 || item.relCount >= 1 || item.eventCount >= 2))))
    ) {
      autoRole = 'core';
      autoCoreCount++;
    } else if (
      !genericMobTitle &&
      item.inferredRole !== 'mob' &&
      (item.inferredRole === 'support' ||
        hasOwnDossier ||
        (item.eventCount >= 3 && item.distinctWindows >= 2))
    ) {
      autoRole = 'support';
    } else if (
      !genericMobTitle &&
      item.inferredRole !== 'mob' &&
      (item.inferredRole === 'guest' || item.eventCount >= 2 || item.threadCount >= 1)
    ) {
      autoRole = 'guest';
    } else {
      autoRole = 'mob';
    }

    const effectiveRole = manualRoleLocked ? saved.role : autoRole;
    const effectivePlayer = saved?.manual?.playerControlled ? saved.playerControlled : isPlayer;
    const effectiveCasting = personaCasting({
      gender: saved?.gender ?? 'unknown',
      role: effectiveRole,
      playerControlled: effectivePlayer,
      manual: saved?.manual ?? {},
    });
    const weight = characterMemoryWeight(effectiveCasting);

    result.set(item.key, {
      key: item.key,
      name: item.name,
      role: effectiveRole,
      autoRole,
      weight,
      manualLocked: manualRoleLocked,
      playerControlled: effectivePlayer,
      casting: effectiveCasting,
      score: Math.round(item.score * 10) / 10,
      latestFloor: item.latestFloor,
      stats: {
        events: item.eventCount,
        windows: item.distinctWindows,
        facts: item.factCount,
        relations: item.relCount,
        voice: item.voiceDepth,
      },
    });
  }

  // Also preserve explicit manual overrides for characters created before any memory card exists
  for (const [k, rawOv] of Object.entries(normalizedOverrides)) {
    if (result.has(k) || !rawOv) continue;
    const c = personaCasting(rawOv);
    if (c.role === 'unknown' && !c.playerControlled) continue;
    result.set(k, {
      key: k,
      name: k,
      role: c.role === 'unknown' ? 'support' : c.role,
      autoRole: 'support',
      weight: characterMemoryWeight(c),
      manualLocked: Boolean(c.manual?.role),
      playerControlled: c.playerControlled,
      casting: c,
      score: 0,
      latestFloor: -1,
      stats: { events: 0, windows: 0, facts: 0, relations: 0, voice: 0 },
    });
  }

  if (Array.isArray(cardsOrRecords)) {
    analysisMemo.set(cardsOrRecords, { sig: cacheSig, dictionary, result });
  }
  return result;
}
