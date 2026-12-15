/**
 * Memo Persona 2.0 — Two-Stage Precision On-Stage Recall & Target-Attitude Slicing.
 *
 * Guarantees:
 * 1. Only main-scene ON-STAGE characters (`roleWeight >= 3`, max 3) are recalled; off-stage
 *    casual mentions never inject multi-thousand-char dossiers or cause voice bleeding.
 * 2. Characters whose pure-static worldbook entries were already replaced in-place during
 *    `WORLDINFO_ENTRIES_LOADED` do NOT duplicate their `globalCabin` YAML at near-end (100%
 *    Prefix KV-Cache preserved!).
 * 3. Turn-varying `target_attitudes` are physically sliced to ONLY interlocutors present in
 *    `onStageSet` (off-stage targets = 0 bytes!), with `public_vs_private` activated when 3+
 *    characters share the scene.
 * 4. User hand-written emphasis (`userDirectives`) is always injected at highest priority for
 *    on-stage characters.
 */

import { foldName, personaIdentity } from './persona-identity.js';
import { characterMemoryWeight } from './persona-casting.js';
import { extractSceneSignals } from './product-recall-packing.js';
import { budgetPersonaCanon, renderPersonaGlobalYaml, renderPersonaDeltaYaml, renderTargetAttitudesBlock } from './persona2-yaml.js';
import { cleanMemo2RenderedBlock } from './memo2-prose-cleaner.js';

export function buildPersonaInjection({
  profiles = [],
  directiveOverrides = {},
  castingOverrides = {},
  autoRoles = null,
  dictionary = { entries: [] },
  aliases = '',
  sceneQuery = '',
  playerSpeaker = '',
  identity: providedIdentity = null,
  replacedWorldbookIds = new Set(),
  // (profile) => true when the character's original card text is already in this prompt
  canonPresent = () => false,
  // (profile) => true for verbatim canon adoptions that were never evolved
  isPristine = () => false,
  maxOnStage = Infinity,
  dynamicPersonaInputUnits = 24000,
  proseCleanEnabled = true,
} = {}) {
  const activeProfiles = (profiles ?? []).filter(p => p && !p.deleted);
  // Identity is the same across turns until profiles/dictionary change; callers cache it.
  const identity = providedIdentity ?? personaIdentity({ previous: activeProfiles, dictionary, aliases });

  // Build dictionary canonical resolver
  const resolveCanonical = raw => {
    const clean = String(raw ?? '').trim();
    if (!clean) return '';
    return identity.resolve(clean)?.name ?? clean;
  };

  // 1. Identify strictly ON-STAGE characters (reusing Memo 2.1 main-scene vs casual-mention filter)
  // Strip <parallel_line>, 【平行线｜...】, <pending_threads>, <status_bar>, <UpdateVariable>,
  // <summary>, <action_choices>, <think>, and RPG meta tags so off-site threads NEVER ghost on-stage!
  const mainSceneText = String(sceneQuery ?? '')
    .replace(/<(parallel_line|pending_threads|mainline_status|status_bar|action_choices|UpdateVariable|JSONPatch|status_current_variable|summary|think|thinking|ooc|options|wave_plan|qj_think|kyoko_note|kyoko1_note|kyoko_director|check_report|combat_options|scene_lookahead|original_node_synopsis|wave_weather|dice_system|system_dice_pool|cultivation_forecast|breakthrough_check|dw_battle_summary|dw_battle_actor|dw_battle_actor_unknown|dw_rpg_recap)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, ' ')
    .replace(/<(?:parallel_line|pending_threads|mainline_status|status_bar|action_choices|UpdateVariable|JSONPatch|status_current_variable|summary|think|thinking|ooc|options|wave_plan|qj_think|kyoko_note|kyoko1_note|kyoko_director|check_report|combat_options|scene_lookahead|original_node_synopsis|wave_weather|dice_system|system_dice_pool|cultivation_forecast|breakthrough_check|dw_battle_summary|dw_battle_actor|dw_battle_actor_unknown|dw_rpg_recap)\b[^>]*>[\s\S]*$/giu, ' ')
    .replace(/(?:^|\n)\s*【平行线[｜|][\s\S]*$/u, ' ')
    .replace(/^[ \t]*\[Opt\d+:[^\]\r\n]*\][^\r\n]*/gmu, ' ')
    .trim();

  // Merge activeProfiles & directive names into a synthetic dictionary so extractSceneSignals
  // applies its exact outside-quotes + offstage-before/after filter to ALL Persona 2.0 characters too!
  const existingEntries = Array.isArray(dictionary?.entries) ? dictionary.entries : [];
  const existingKeys = new Set(existingEntries.filter(e => e?.kind === '人物' && !e.disabled).map(e => foldName(e.name)));
  const mergedEntries = [...existingEntries];
  for (const p of activeProfiles) {
    const k = foldName(p.name);
    if (k && !existingKeys.has(k)) {
      existingKeys.add(k);
      mergedEntries.push({ kind: '人物', name: p.name, aliases: p.aliases ?? [], disabled: false });
    }
    // Also register target_attitudes interlocutor names so on-stage detection recognizes
    // targets who don't yet have their own YAML profile or summary dictionary entry!
    for (const t of Array.isArray(p.yaml?.target_attitudes) ? p.yaml.target_attitudes : []) {
      const tName = String(t?.target ?? '').trim();
      if (!tName || /^\{\{\s*user\s*\}\}$/iu.test(tName)) continue;
      const tk = foldName(tName);
      if (tk && !existingKeys.has(tk)) {
        existingKeys.add(tk);
        mergedEntries.push({ kind: '人物', name: tName, aliases: [], disabled: false });
      }
    }
  }
  for (const k of Object.keys(directiveOverrides ?? {})) {
    const resolved = identity.resolve(k)?.name ?? k;
    const fk = foldName(resolved);
    if (!fk || existingKeys.has(fk)) continue;
    existingKeys.add(fk);
    mergedEntries.push({ kind: '人物', name: resolved, aliases: [], disabled: false });
  }

  const signals = extractSceneSignals(mainSceneText, { ...dictionary, entries: mergedEntries });
  const onStageKeys = new Set();
  for (const name of signals.presentPeople ?? []) {
    const canon = resolveCanonical(name);
    if (canon) onStageKeys.add(foldName(canon));
  }
  const canonPlayer = playerSpeaker ? resolveCanonical(playerSpeaker) : '';
  const playerKey = canonPlayer ? foldName(canonPlayer) : '';
  if (playerKey) onStageKeys.add(playerKey);

  const weightOf = name => {
    const k = foldName(resolveCanonical(name));
    if (autoRoles?.has(k)) return autoRoles.get(k).weight;
    const ov = castingOverrides?.[k];
    if (ov) return characterMemoryWeight(ov);
    const prof = activeProfiles.find(p => foldName(p.name) === k);
    if (prof?.casting) return characterMemoryWeight(prof.casting);
    return 3;
  };

  // 2. Rank on-stage profiles (weight >= 3, explicit userDirectives, or active evolved weight >= 2 guest/original), cap at maxOnStage.
  // Never inject the player's own legacy profile unless the player explicitly attached `userDirectives` to it.
  const onStageProfiles = activeProfiles
    .filter(p => {
      const k = foldName(p.name);
      if (!onStageKeys.has(k)) return false;
      const hasDir = (p.userDirectives?.length ?? 0) > 0 || (directiveOverrides?.[k]?.length ?? 0) > 0;
      if (playerKey && k === playerKey && !hasDir) return false;
      const w = weightOf(p.name);
      const isEvolvedGuest = w >= 2 && Boolean(p.evolvedAt || p.manual || !p.adoptedFromCanon);
      return w >= 3 || hasDir || isEvolvedGuest;
    })
    .sort((a, b) => weightOf(b.name) - weightOf(a.name) || (b.through ?? 0) - (a.through ?? 0))
    .slice(0, maxOnStage);

  const selectedProfileKeys = new Set(onStageProfiles.map(p => foldName(p.name)));

  // Standalone user directives for on-stage characters who don't yet have a full Persona 2.0 YAML profile
  const directiveOnlyBlocks = [];
  for (const [k, lines] of Object.entries(directiveOverrides ?? {})) {
    if (!Array.isArray(lines) || !lines.length) continue;
    if (selectedProfileKeys.has(k) || !onStageKeys.has(k)) continue;
    const displayName = identity.resolve(k)?.name ?? k;
    const block = renderTargetAttitudesBlock(displayName, [], { userDirectives: lines });
    if (block) directiveOnlyBlocks.push(block);
  }

  const multiPerson = onStageKeys.size >= 3;
  const supplementalGlobals = [];
  const nearEndTargetBlocks = [...directiveOnlyBlocks];
  let targetSlicesCount = 0;
  let canonKeptCount = 0;
  const placement = new Map();
  const input = Math.max(1000, Number(dynamicPersonaInputUnits) || 24000);
  const budget = Math.floor(Math.min(input * 0.42, 10000 + Math.sqrt(input) * 25));
  const globalPrefix = `【在场人物近况参考】\n`;
  const targetPrefix = `【在场人物相处近况】\n仅对应当前同场对象，不套用到未在场的人。\n`;
  const actors = [];
  for (const p of onStageProfiles) {
    const pKey = foldName(p.name);
    const replacedInWb = replacedWorldbookIds.has(p.id);

    const mode = replacedInWb ? 'replaced' : canonPresent(p) ? (isPristine(p) ? 'canon' : 'companion') : 'full';
    placement.set(p.id, mode);
    if (mode === 'canon') canonKeptCount++;
    const note = mode === 'companion' ? '（本局变化补充；原设定照常保留，有变动处以这里为准）' : '';
    const header = `### ${p.name}${note}\n`;
    const renderGlobal = maxChars => {
      if (mode === 'replaced' || mode === 'canon' || maxChars <= header.length) return '';
      const cap = maxChars - header.length;
      const body = p.yaml
        ? mode === 'companion'
          ? renderPersonaDeltaYaml(p.yaml, { baselineCounts: p.baselineCounts, maxChars: cap })
          : renderPersonaGlobalYaml(p.yaml, { includeCanonAnalysis: !p.adoptedFromCanon, maxChars: cap })
        : budgetPersonaCanon(p.text, cap);
      return body ? header + body : '';
    };
    // Cabin 2 (Per-Target Attitude Slice): physically keep ONLY interlocutors present in onStageKeys
    const allTargets = Array.isArray(p.yaml?.target_attitudes) ? p.yaml.target_attitudes : [];
    const activeTargets = allTargets.filter(t => {
      const rawTarget = String(t?.target ?? '').trim();
      if (!rawTarget) return false;
      if (/^\{\{\s*user\s*\}\}$/iu.test(rawTarget)) {
        return Boolean(playerKey || onStageKeys.size > 0);
      }
      const tk = foldName(resolveCanonical(rawTarget));
      return Boolean(tk && tk !== pKey && onStageKeys.has(tk));
    });

    const directives = Object.hasOwn(directiveOverrides ?? {}, pKey)
      ? directiveOverrides[pKey]
      : (p.userDirectives ?? []);

    const renderTarget = maxChars => renderTargetAttitudesBlock(p.name, activeTargets, {
      multiPerson, userDirectives: directives, maxChars,
    });
    const mandatory = renderTargetAttitudesBlock(p.name, [], { userDirectives: directives }).length;
    actors.push({ name: p.name, mode, renderTarget, renderGlobal, mandatory,
      globalDemand: renderGlobal(Infinity).length, targetDemand: renderTarget(Infinity).length - mandatory,
      targets: activeTargets.length, weight: Math.max(2, weightOf(p.name)) });
  }

  const allocate = (key, total) => {
    const shares = actors.map(() => 0);
    let available = Math.max(0, total);
    while (available > 0) {
      const live = actors.filter((item, i) => item[key] > shares[i]);
      if (!live.length) break;
      const weight = live.reduce((n, a) => n + Math.sqrt(a.weight), 0);
      const unit = available / weight;
      for (const item of live) {
        const i = actors.indexOf(item);
        const grant = Math.min(available, item[key] - shares[i], Math.max(1, Math.floor(unit * Math.sqrt(item.weight))));
        shares[i] += grant;
        available -= grant;
      }
    }
    return shares;
  };
  const mandatoryChars = actors.reduce((n, a) => n + a.mandatory, directiveOnlyBlocks.join('\n').length);
  const overhead = globalPrefix.length + targetPrefix.length + actors.length * 3 + 2;
  const free = Math.max(0, budget - mandatoryChars - overhead);
  const globalNeed = actors.reduce((n, a) => n + a.globalDemand, 0);
  const targetShares = allocate('targetDemand', Math.max(Math.floor(free * 0.4), free - globalNeed));
  let targetExtras = 0;
  const trace = actors.map((a, i) => {
    const targetCap = a.mandatory + targetShares[i];
    const block = a.renderTarget(targetCap);
    if (block) nearEndTargetBlocks.push(block);
    targetExtras += block.length - a.mandatory;
    const shown = (block.match(/^    - 对象: /gm) ?? []).length;
    targetSlicesCount += shown;
    return { name: a.name, mode: a.mode, targetCap, targetChars: block.length, targets: a.targets, shown };
  });
  const globalShares = allocate('globalDemand', free - targetExtras);
  actors.forEach((a, i) => {
    const block = a.renderGlobal(globalShares[i]);
    if (block) supplementalGlobals.push(block);
    Object.assign(trace[i], { globalDemand: a.globalDemand, globalCap: globalShares[i], globalChars: block.length });
  });
  const rawGlobalBlockText = supplementalGlobals.length
    ? globalPrefix + supplementalGlobals.join('\n\n')
    : '';
  const globalBlockText = rawGlobalBlockText
    ? cleanMemo2RenderedBlock(rawGlobalBlockText, { enabled: proseCleanEnabled !== false })
    : '';

  const rawNearEndText = nearEndTargetBlocks.length
    ? targetPrefix + nearEndTargetBlocks.join('\n')
    : '';
  const nearEndText = rawNearEndText
    ? cleanMemo2RenderedBlock(rawNearEndText, { enabled: proseCleanEnabled !== false })
    : '';

  return {
    budgetTrace: { budget, mandatoryChars, used: [globalBlockText, nearEndText].filter(Boolean).join('\n\n').length, actors: trace },
    globalBlockText,
    nearEndText,
    onStageKeys: [...onStageKeys],
    people: onStageProfiles.map(p => p.name),
    profiles: onStageProfiles.map(p => ({
      id: p.id,
      name: p.name,
      tier: p.tier ?? 'T2',
      replacedInWorldbook: replacedWorldbookIds.has(p.id),
      placement: placement.get(p.id),
      through: p.through,
    })),
    replacedCount: onStageProfiles.filter(p => replacedWorldbookIds.has(p.id)).length,
    supplementalCount: supplementalGlobals.length,
    canonKeptCount,
    targetSlicesCount,
  };
}
