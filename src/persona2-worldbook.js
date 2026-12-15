/**
 * Memo Persona 2.0 — Read-Only Canon Reader, Raw-Source EJS Guard & Memory-Only Pure-Static Shield.
 *
 * Key Guarantees (PLAN B/C):
 * 1. Original character card & worldbook files on disk are NEVER modified.
 * 2. EJS / MVU / stage / system detection inspects **RAW UNRENDERED** worldbook entries via
 *    `getWorldbook(book)` BEFORE TavernHelper/ST-Prompt-Template renders `<% ... %>`, making
 *    EJS multi-stage cards 100% immune to false-positive muting even if EJS renders prior to
 *    `WORLDINFO_ENTRIES_LOADED`.
 * 3. Supports multi-entry grouping per character (e.g. `[人物]A` + `[外貌]A`) and detects
 *    already-standard `worldbook-character-craft` 3-module YAML entries for 0-API Zero-Loss Adoption.
 * 4. When shielding pure-static entries in `WORLDINFO_ENTRIES_LOADED`, replaces the 1st owned
 *    entry's memory copy with the character's invariant `globalCabin` YAML (100% Prefix KV-Cache
 *    stable across turns!) and mutes secondary absorbed pure-static entries of that character.
 */

import { createMemoNativeWorldbookBridge } from './memo-worldbook.js';
import { clone, sha256, stableStringify } from './utils.js';
import { mvuContext } from './product-custom-modules.js';
import { foldName, personaIdentity, personaSharedTitle, personaCategoryTitle } from './persona-identity.js';
import { isStandardPersonaYaml, parsePersona2Yaml, renderPersonaGlobalYaml } from './persona2-yaml.js';

const RAW_EJS_SCRIPT_RE = /<%|%>|\b(?:getvar|setvar|getwi|include)\s*\(|<!--\s*dw-final:\d+:stage\s*-->|<!--\s*\[EJS\b|\{\{\s*(?:format_message_variable|getvar|setvar|get_message_variable)\b|<(?:UpdateVariable|JSONPatch|mvu_update_rules|mvu_card_contract|status_current_variable|rpg_rules|npc_dossier|ability_record|equipment_record|current_local_context|worldline_override|canon_reference_identity)\b/iu;
const SYSTEM_OR_STAGE_TITLE_RE = /(?:\[|【)\s*(?:体系|规则|規則|RPG规则|数据接口|數據接口|核心(?:[·・]常驻)?|当前资料|當前資料|系统|系統|状态|狀態|世界(?:观|觀|线|線)?|地图|地圖|势力|勢力|阶段|階段|能力|功法|道具|物品|装备|裝備|事件|剧情|劇情|初始化|变量|變量|指令|模板|协议|人物关系|人物關係)\s*(?:\]|】)|^(?:变量列表|状态栏|系统规则|世界总纲)$|(?:^|\n)\s*\[阶段解锁/iu;
const CHARACTER_TITLE_PREFIX_RE = /^(?:\[|【)\s*(?:人物|角色|人设|人設|NPC|npc|档案|檔案|核心人物|配角|主角)\s*(?:\]|】)\s*(.+)$/u;
const PERSONAL_HINT_RE = /人物|角色|人设|人設|档案|檔案|外貌|性格|口吻|语料|語料|衣着|衣著|爱好|愛好|属性|屬性|profile|appearance/iu;

const DECLARED_NAME_RE = /^(?:[ \t]{0,4})(?:姓名|角色名|人物姓名|name)\s*[:：]\s*["']?([^\n"'，,。；;<>]{1,64})/gimu;

export const PERSONA_SOURCE_LABELS = Object.freeze({
  pure_static_character: '纯静态人物条目（可安全接管屏蔽）',
  ejs_or_stage: '含 EJS / 阶段脚本（自动保护放行）',
  shared_lore: '公共世界观 / 体系条目（自动放行）',
  disabled: '原书已停用',
  unresolved: '归属未唯一确认（自动放行）',
});

export const PERSONA_SOURCE_REASONS = Object.freeze({
  host_unavailable: '当前宿主未提供世界书读取接口，动态人设将以独立演绎块注入。',
  no_book: '当前角色卡与聊天未绑定世界书，将为剧情出场角色独立建立 YAML 档案。',
  empty_book: '已读取世界书，但暂无可分析的条目。',
  ready: '已完成原书源码安全扫描（EJS 与体系条目已自动保护放行）。',
});

export function entryAddrKey(book, uid) {
  return stableStringify([String(book ?? ''), String(uid ?? '')]);
}

/**
 * A profile adopted verbatim from the card and never evolved/edited since.
 * Its original worldbook text is already the best version of it, so it is
 * never replaced (author formatting and comments stay byte-identical).
 */
export function isPristineCanonProfile(p) {
  if (!p?.adoptedFromCanon || p.manual || p.evolvedAt) return false;
  // Profiles evolved before `evolvedAt` existed still carry their sculpt snapshot id.
  return !String(p.versionId ?? '').includes('persona-v2-snap');
}

/**
 * Pick a few distinctive lines from a text block. If any of them appears in the
 * assembled prompt, that block (original entry or our replacement) really made
 * it into this request, whether via keyword activation or an EJS include.
 */
export function textProbes(text, limit = 3) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trim().replace(/^-\s+/, ''))
    .filter(line => line.length >= 14 && line.length <= 160 && /[一-鿿]{6}/u.test(line) && !/\{\{|<%|<!--/u.test(line));
  if (lines.length <= limit) return lines;
  const picks = [];
  for (let i = 0; i < limit; i++) picks.push(lines[Math.floor(((i + 0.5) * lines.length) / limit)]);
  return [...new Set(picks)];
}

export function probesPresent(promptText, probes = []) {
  if (!probes.length || !promptText) return false;
  return probes.some(p => promptText.includes(p));
}

/**
 * Inspect RAW UNRENDERED entry text & title for EJS/MVU scripts or stage/system locks.
 */
export function isRawEjsOrStageEntry(entry) {
  const title = String(entry?.name ?? entry?.comment ?? '').trim();
  const content = String(entry?.content ?? '');
  if (RAW_EJS_SCRIPT_RE.test(content)) return true;
  if (SYSTEM_OR_STAGE_TITLE_RE.test(title) || SYSTEM_OR_STAGE_TITLE_RE.test(content.slice(0, 240))) return true;
  return false;
}

function extractDeclaredNames(content, standardYaml = false) {
  if (standardYaml) {
    const parsed = parsePersona2Yaml(content);
    const basic = parsed?.character_profile?.basic;
    const primary = String(basic?.name ?? basic?.姓名 ?? '').replace(/\s*[（(][^）)]*[）)]\s*$/u, '').trim();
    if (primary) return [primary];
  }
  const out = [];
  const seen = new Set();
  for (const m of String(content ?? '').matchAll(DECLARED_NAME_RE)) {
    const clean = m[1].replace(/\s*[（(][^）)]*[）)]\s*$/u, '').trim();
    const k = foldName(clean);
    if (clean && k && !seen.has(k)) {
      seen.add(k);
      out.push(clean);
    }
  }
  return out;
}

function extractExplicitTitleCharacter(title) {
  const m = CHARACTER_TITLE_PREFIX_RE.exec(String(title ?? '').trim());
  if (!m) return '';
  const body = m[1].trim();
  // Exclude group/event/lore prose titles even under [人物] like "陈年旧隙与神王宫秘辛"
  if (!body || body.length > 24 || /[与和及的]|秘辛|旧隙|众生|汇总|列表|数值|档案|投影|规则/u.test(body)) return '';
  return body;
}

function resolveSingleEntryOwner(entry, identity, standardYaml = false) {
  const title = String(entry.name ?? '').trim();
  if (personaSharedTitle(title)) return null;
  const declared = extractDeclaredNames(entry.content, standardYaml);
  if (declared.length > 1) return null;

  const explicitTitleName = extractExplicitTitleCharacter(title);
  const byTitle = explicitTitleName
    ? (identity.resolve(explicitTitleName) ?? { key: foldName(explicitTitleName), name: explicitTitleName })
    : (!personaCategoryTitle(title) ? identity.forTitle(title) : null);
  const byDeclared = declared.length === 1 ? (identity.resolve(declared[0]) ?? { key: foldName(declared[0]), name: declared[0] }) : null;

  if (byTitle && byDeclared && foldName(byTitle.name) !== foldName(byDeclared.name)) {
    // Prefer declared YAML name when title carries extra descriptor like "[人物] 角色名·初期"
    if (standardYaml || foldName(title).includes(foldName(byDeclared.name))) return byDeclared;
    return null;
  }
  if (byDeclared) return byDeclared;
  if (byTitle) return byTitle;

  const keys = (entry.keys ?? []).filter(k => typeof k === 'string' && k.trim());
  const keyOwners = new Set(keys.map(k => identity.resolve(k)).filter(Boolean));
  if (keyOwners.size === 1 && (PERSONAL_HINT_RE.test(title) || !title)) {
    return [...keyOwners][0];
  }
  return null;
}

/**
 * Classify raw unrendered worldbook & character-card entries into safe static vs EJS/shared buckets.
 */
export function classifyRawWorldbookEntries(rawEntries = [], { previous = [], dictionary = { entries: [] }, aliases = '' } = {}) {
  const seeds = [];
  for (const e of rawEntries) {
    if (!e) continue;
    const title = String(e.name ?? '').trim();
    if (personaSharedTitle(title) || isRawEjsOrStageEntry(e)) continue;
    const stdYaml = isStandardPersonaYaml(e.content);
    if (e.enabled === false && !stdYaml) continue;
    const declared = extractDeclaredNames(e.content, stdYaml);
    if (declared.length === 1) {
      seeds.push({ name: declared[0] });
    } else {
      const explicitName = extractExplicitTitleCharacter(title);
      if (explicitName) seeds.push({ name: explicitName });
    }
  }
  const identity = personaIdentity({ spans: seeds, previous, dictionary, aliases });

  const audit = [];
  const safeStaticByAddr = new Map();
  const byOwner = new Map();

  for (const e of rawEntries) {
    const title = String(e.name ?? '未命名条目').trim();
    const addr = entryAddrKey(e.book, e.uid);
    const rawHasEjs = isRawEjsOrStageEntry(e);
    const shared = personaSharedTitle(title);
    const standardYaml = !rawHasEjs && isStandardPersonaYaml(e.content);

    // Check raw EJS / stage / system protection FIRST (even on disabled entries!)
    if (rawHasEjs) {
      audit.push({ book: e.book, uid: e.uid, addr, title, status: 'ejs_or_stage', shieldEligible: false, rawHasEjs: true, standardYaml: false, owner: null });
      continue;
    }
    if (shared) {
      audit.push({ book: e.book, uid: e.uid, addr, title, status: 'shared_lore', shieldEligible: false, rawHasEjs: false, standardYaml: false, owner: null });
      continue;
    }
    // Preserve disabled status for non-YAML lore entries; allow pure-static standard YAML character cards
    // (which EJS-routed RPG cards store disabled until activated) to be zero-loss adopted at 0 API cost!
    if (e.enabled === false && !standardYaml) {
      audit.push({ book: e.book, uid: e.uid, addr, title, status: 'disabled', shieldEligible: false, rawHasEjs: false, standardYaml: false, owner: null });
      continue;
    }

    const owner = resolveSingleEntryOwner(e, identity, standardYaml);
    if (!owner) {
      audit.push({ book: e.book, uid: e.uid, addr, title, status: e.enabled === false ? 'disabled' : 'unresolved', shieldEligible: false, rawHasEjs: false, standardYaml, owner: null });
      continue;
    }

    const ownerKey = foldName(owner.name);
    const record = {
      book: e.book,
      uid: e.uid,
      addr,
      title,
      owner: owner.name,
      ownerKey,
      rawHash: sha256(String(e.content ?? '')),
      content: String(e.content ?? ''),
      standardYaml,
      initiallyDisabled: e.enabled === false,
      shieldEligible: e.sourceKind !== 'character_card',
      sourceKind: e.sourceKind ?? 'worldbook',
    };

    if (record.shieldEligible) {
      safeStaticByAddr.set(addr, record);
    }
    if (!byOwner.has(ownerKey)) byOwner.set(ownerKey, { name: owner.name, key: ownerKey, entries: [] });
    byOwner.get(ownerKey).entries.push(record);

    audit.push({
      book: e.book,
      uid: e.uid,
      addr,
      title,
      status: 'pure_static_character',
      shieldEligible: record.shieldEligible,
      rawHasEjs: false,
      standardYaml,
      initiallyDisabled: record.initiallyDisabled,
      owner: owner.name,
    });
  }

  return { identity, audit, safeStaticByAddr, byOwner };
}

export function createPersonaWorldbook({ host = globalThis, check = () => {}, context = () => null } = {}) {
  const nativeWorldbook = typeof host.getWorldbook === 'function'
    ? null
    : (host.SillyTavern?.getContext || host.getContext ? createMemoNativeWorldbookBridge(host) : null);
  const api = () => (typeof host.getWorldbook === 'function' ? host : (host.TavernHelper ?? nativeWorldbook ?? host));
  let lastClassification = null;
  let lastWorldMeta = null;
  let lastReplacedIds = new Set();
  let lastReplacedTexts = new Map();
  let lastReplacedCount = 0;
  const probeCache = new Map();

  function canonProbes(ownerKey) {
    const group = lastClassification?.byOwner?.get(ownerKey);
    if (!group) return [];
    const cacheKey = group.entries.map(e => e.rawHash).join('|');
    if (probeCache.has(cacheKey)) return probeCache.get(cacheKey);
    const probes = group.entries.flatMap(e => textProbes(e.content, 2));
    probeCache.set(cacheKey, probes);
    return probes;
  }

  const renderText = text => {
    const c = mvuContext(host) ?? {};
    return String(text ?? '').replace(/\{\{(user|char)\}\}/gi, (_m, key) =>
      key.toLowerCase() === 'user' ? (c.name1 ?? '对方') : (c.name2 ?? '当前角色')
    );
  };

  function readCharacterCardFallback(ctx) {
    const card = ctx?.characters?.[ctx?.characterId];
    if (!card) return [];
    const name = String(card.name ?? ctx?.name2 ?? '').trim();
    const out = [];
    const body = [card.description, card.personality, card.mes_example]
      .map(s => String(s ?? '').trim())
      .filter(Boolean)
      .join('\n\n');
    if (name && body) {
      out.push({
        book: 'character_card',
        uid: `card:${name}`,
        name,
        keys: [name],
        enabled: true,
        content: body,
        sourceKind: 'character_card',
      });
    }
    return out;
  }

  async function read({ previous = [], dictionary = { entries: [] }, aliases = '' } = {}) {
    check();
    const h = api();
    const ctx = mvuContext(host) ?? {};
    const card = ctx.characters?.[ctx.characterId];
    const cardName = card?.name ?? ctx.name2 ?? '当前角色卡';
    const cardEntries = readCharacterCardFallback(ctx);

    if (typeof h.getCharWorldbookNames !== 'function' || typeof h.getWorldbook !== 'function') {
      const classified = classifyRawWorldbookEntries(cardEntries, { previous, dictionary, aliases });
      lastClassification = classified;
      lastWorldMeta = { cardName, books: [], entries: cardEntries, status: cardEntries.length ? 'ready' : 'unavailable' };
      return { ...lastWorldMeta, ...classified };
    }

    const binding = await h.getCharWorldbookNames('current');
    check();
    const chatBook = await h.getChatWorldbookName?.('current');
    check();
    const names = [...new Set([binding?.primary, ...(binding?.additional ?? []), chatBook].filter(Boolean))];
    const entries = [];
    for (const book of names) {
      const rows = await h.getWorldbook(book);
      check();
      for (const row of rows ?? []) {
        if (row?.extra?.memoTTDynamicPersona) continue;
        entries.push({
          book,
          uid: row.uid,
          name: row.name ?? row.comment ?? '',
          keys: Array.isArray(row.strategy?.keys) ? row.strategy.keys : Array.isArray(row.key) ? row.key : Array.isArray(row.keys) ? row.keys : [],
          enabled: row.enabled !== false && row.disable !== true,
          content: String(row.content ?? ''),
          sourceKind: 'worldbook',
        });
      }
    }

    // Also include embedded character_book fallback if host returned 0 linked books
    if (!entries.length && Array.isArray(card?.data?.character_book?.entries)) {
      const bookName = card.data.character_book.name || `${cardName}·内置世界书`;
      for (const row of card.data.character_book.entries) {
        if (row?.extra?.memoTTDynamicPersona) continue;
        entries.push({
          book: bookName,
          uid: row.uid ?? row.id ?? entries.length,
          name: row.comment ?? row.name ?? '',
          keys: Array.isArray(row.keys) ? row.keys : Array.isArray(row.key) ? row.key : [],
          enabled: row.enabled !== false && row.disable !== true,
          content: String(row.content ?? ''),
          sourceKind: 'worldbook',
        });
      }
    }

    const allEntries = [...entries, ...cardEntries];
    const classified = classifyRawWorldbookEntries(allEntries, { previous, dictionary, aliases });
    lastClassification = classified;
    lastWorldMeta = { cardName, books: names, entries: allEntries, status: 'ready' };
    return { ...lastWorldMeta, ...classified };
  }

  /**
   * Scan classified pure-static worldbook entries and return adoptable standard YAML entries
   * (0 API calls, 100% verbatim preservation of handcrafted `worldbook-character-craft` cards).
   */
  function extractAdoptableCanonCards(classification = lastClassification) {
    if (!classification) return [];
    const adopted = [];
    for (const [ownerKey, group] of classification.byOwner.entries()) {
      const stdEntries = group.entries.filter(e => e.standardYaml);
      if (!stdEntries.length) continue;
      // Pick the richest standard YAML entry for this character
      const primary = [...stdEntries].sort((a, b) => b.content.length - a.content.length)[0];
      const parsed = parsePersona2Yaml(primary.content);
      if (!parsed || parsed.status === 'unchanged') continue;
      adopted.push({
        ownerKey,
        name: group.name,
        yaml: parsed,
        canonSourceHash: primary.rawHash,
        bindings: group.entries
          .filter(e => e.shieldEligible)
          .map(e => ({ book: e.book, uid: e.uid, addr: e.addr, title: e.title, rawHash: e.rawHash })),
        rawCanonText: group.entries.map(e => e.content).join('\n\n'),
      });
    }
    return adopted;
  }

  /**
   * Memory-only in-flight replacement on `WORLDINFO_ENTRIES_LOADED`:
   * - ONLY touches entries verified in `safeStaticByAddr` (from RAW unrendered `getWorldbook` scan).
   * - NEVER touches EJS, stage, or shared entries — even if EJS was already pre-rendered before this hook!
   * - Replaces the 1st owned entry with invariant `globalCabin` YAML (100% Prefix KV-Cache stable)
   *   and mutes secondary absorbed entries of the same character.
   */
  async function applyLoaded(payload, profiles = [], { shieldEnabled = true, unshieldedAddrs = new Set() } = {}) {
    lastReplacedIds = new Set();
    lastReplacedTexts = new Map();
    lastReplacedCount = 0;
    if (!payload || typeof payload !== 'object' || !shieldEnabled || !profiles.length || !lastClassification) return;

    const safeMap = lastClassification.safeStaticByAddr;
    if (!safeMap || !safeMap.size) return;

    const profileByOwner = new Map();
    for (const p of profiles) {
      // Untouched canon adoptions keep the original entry byte-for-byte.
      if (!p || p.deleted || !p.yaml || isPristineCanonProfile(p)) continue;
      const key = foldName(p.name);
      profileByOwner.set(key, p);
      for (const alias of p.aliases ?? []) {
        const ak = foldName(alias);
        if (ak && !profileByOwner.has(ak)) profileByOwner.set(ak, p);
      }
    }
    if (!profileByOwner.size) return;

    const injectedOwners = new Map();
    const renderedByProfile = new Map();

    for (const listKey of ['globalLore', 'characterLore', 'chatLore', 'personaLore']) {
      if (!Array.isArray(payload[listKey])) continue;
      const entries = payload[listKey];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || entry.enabled === false || entry.disable === true) continue;
        const book = entry.world ?? entry.book ?? '';
        const uid = entry.uid;
        const addr = entryAddrKey(book, uid);

        // Hard Gate 1: ONLY raw-verified pure-static entries may be shielded
        const safeMeta = safeMap.get(addr);
        if (!safeMeta || !safeMeta.shieldEligible) continue;
        if (unshieldedAddrs.has(addr)) continue;

        const profile = profileByOwner.get(safeMeta.ownerKey);
        if (!profile) continue;
        if (profile.adoptedFromCanon) {
          const primary = profile.canonSourceHash ?? lastClassification.byOwner.get(safeMeta.ownerKey)?.entries
            .filter(e => e.standardYaml).sort((a, b) => b.content.length - a.content.length)[0]?.rawHash;
          if (!primary || primary !== safeMeta.rawHash) continue;
        }
        if (injectedOwners.has(profile.id) && injectedOwners.get(profile.id) !== safeMeta.rawHash) continue;

        // Hard Gate 2: the in-flight text must still equal the scanned raw source.
        // A pre-rendered EJS body or an entry edited after the scan never matches.
        if (sha256(String(entry.content ?? '')) !== safeMeta.rawHash) continue;

        if (!renderedByProfile.has(profile.id)) {
          // Bound replacement length so legacy pre-v2.4.6 saves can never inflate a 6k worldbook entry to 14k+
          const origLen = String(entry.content ?? '').length;
          const wbCap = Math.max(origLen + 1200, 6500);
          const globalText = renderPersonaGlobalYaml(profile.yaml, {
            includeCanonAnalysis: profile.tier !== 'T3' || Boolean(profile.yaml?.canon_analysis),
            maxChars: wbCap,
          });
          renderedByProfile.set(profile.id, globalText ? renderText(globalText) : '');
        }
        const rendered = renderedByProfile.get(profile.id);
        if (!rendered) continue;

        if (!injectedOwners.has(profile.id)) {
          injectedOwners.set(profile.id, safeMeta.rawHash);
          lastReplacedIds.add(profile.id);
          lastReplacedTexts.set(profile.id, rendered);
          lastReplacedCount++;
          entries[i] = { ...clone(entry), content: rendered };
        } else {
          // Mute secondary pure-static entry absorbed into this unified YAML card
          entries[i] = { ...clone(entry), content: '', disable: true, enabled: false };
        }
      }
    }
  }

  // Optional disabled worldbook mirror for inspection in TavernHelper editor
  async function mirror(scope, profiles, cardName) {
    check();
    const h = host.TavernHelper?.createWorldbook ? host.TavernHelper : api();
    if (!h.getWorldbookNames || !h.createWorldbook || !h.replaceWorldbook || !h.getWorldbook) {
      return { status: 'unavailable' };
    }
    const edition = host.__MEMO_EDITION__ === 'st' ? 'memo-st' : 'memo-tt';
    const owner = sha256([edition, scope]);
    const name = `${cardName}＋Memo角色YAML·${owner.slice(0, 10)}`;
    const names = await h.getWorldbookNames();
    check();
    if (names.includes(name)) {
      const old = await h.getWorldbook(name);
      check();
      if (old.some(e => e.extra?.memoTTDynamicPersona !== owner)) {
        throw new Error('同名世界书含用户条目，未覆盖');
      }
    } else {
      await h.createWorldbook(name, []);
      check();
    }
    const entries = profiles.filter(p => !p.deleted).map((p, i) => ({
      uid: i,
      name: `[动态YAML] ${p.name}`,
      enabled: false,
      content: p.text || '',
      extra: { memoTTDynamicPersona: owner, profileId: p.id, through: p.through, engineVersion: 2 },
      strategy: { type: 'constant', keys: [], keys_secondary: { logic: 'and_any', keys: [] }, scan_depth: 'same_as_global' },
      position: { type: 'before_character_definition', role: 'system', depth: 0, order: 100 },
      probability: 100,
      recursion: { prevent_incoming: true, prevent_outgoing: true, delay_until: null },
      effect: { sticky: null, cooldown: null, delay: null },
    }));
    await h.replaceWorldbook(name, entries);
    check();
    return { status: 'saved', name };
  }

  return {
    read,
    mirror,
    applyLoaded,
    extractAdoptableCanonCards,
    getClassification: () => lastClassification,
    getLastReplaced: () => ({ ids: new Set(lastReplacedIds), texts: new Map(lastReplacedTexts), count: lastReplacedCount }),
    resetTurnState: () => { lastReplacedIds = new Set(); lastReplacedTexts = new Map(); lastReplacedCount = 0; },
    // A different chat/card must never reuse the previous card's safe-entry map.
    reset: () => { lastClassification = null; lastWorldMeta = null; lastReplacedIds = new Set(); lastReplacedTexts = new Map(); lastReplacedCount = 0; probeCache.clear(); },
    canonProbes,
    // Clean no-ops for retired v1 PromptManager marker hooks
    attachPromptManager: () => () => {},
    applyCardPrompt: () => ({ preparedFields: 0 }),
    finalize: async () => ({ injected: [], replacedEntries: lastReplacedCount, rejectedSources: [], insertedTexts: [] }),
    foreignRequest: () => false,
    renderText,
  };
}
