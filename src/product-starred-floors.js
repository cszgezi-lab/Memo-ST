/**
 * Per-floor `★` star marker data model, instant cleaned-story text caching
 * (immune to TT 2.5 >20-floor hiding & virtual scroll unmounting), and
 * anti-drift floor resolution.
 */

import { sha256 } from './utils.js';
import { mvuContext } from './product-custom-modules.js';
import { extractCleanNarrativeText } from './memo2-summary.js';
import { sourceFloors } from './product-narrative.js';

export const STARRED_FLOORS_STORE_KEY = 'starred-floors-v1';

export function normalizeStarredFloor(entry = {}) {
  const floorNum = Number(entry?.floorIndex);
  if (!Number.isInteger(floorNum) || floorNum < 0) return null;
  const now = Date.now();
  return {
    floorIndex: floorNum,
    sourceId: String(entry.sourceId ?? '').trim().slice(0, 160),
    hashPrefix: String(entry.hashPrefix ?? '').trim().slice(0, 32),
    speaker: String(entry.speaker ?? '').trim().slice(0, 120),
    role: ['user', 'assistant', 'system'].includes(entry.role) ? entry.role : '',
    note: String(entry.note ?? '').trim().slice(0, 240),
    cachedText: String(entry.cachedText ?? '').trim().slice(0, 4500),
    contextBefore: String(entry.contextBefore ?? '').trim().slice(0, 400),
    focusedArchiveId: typeof entry.focusedArchiveId === 'string' && entry.focusedArchiveId.trim()
      ? entry.focusedArchiveId.trim().slice(0, 160)
      : null,
    createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : now,
    updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : now,
  };
}

export function normalizeStarredFloorList(rows = []) {
  if (!Array.isArray(rows)) return [];
  const byFloor = new Map();
  for (const raw of rows) {
    const item = normalizeStarredFloor(raw);
    if (!item) continue;
    const prev = byFloor.get(item.floorIndex);
    if (!prev || (item.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
      byFloor.set(item.floorIndex, item);
    }
  }
  return [...byFloor.values()].sort((a, b) => a.floorIndex - b.floorIndex);
}

function rawTextOfHostMessage(msg) {
  if (!msg || typeof msg !== 'object') return '';
  return String(msg.mes ?? msg.text ?? msg.content ?? '');
}

function speakerOfHostMessage(msg) {
  if (!msg || typeof msg !== 'object') return '';
  return String(msg.name ?? msg.speaker ?? (msg.is_user ? '玩家' : '剧情')).trim();
}

/**
 * Synchronously capture cleaned story text + prior-floor bridge context at the
 * moment the customer taps `★`, so even after TT hides floors older than 20 or
 * unmounts virtual rows on mobile, `重点精记` reads the exact text in 0ms.
 */
export function extractStarFloorSnapshot({
  host = globalThis,
  floorIndex,
  domMesNode = null,
  narrativeExtraction = '',
  stripRpg = true,
  extraExcludedTags = [],
} = {}) {
  const idx = Number(floorIndex);
  if (!Number.isInteger(idx) || idx < 0) return null;
  const clean = text => extractCleanNarrativeText(String(text ?? ''), {
    narrativeExtraction,
    autoStripRpgBlocks: stripRpg,
    excludedTags: extraExcludedTags,
  });

  const liveChat = mvuContext(host)?.chat;
  const liveMsg = Array.isArray(liveChat) && idx < liveChat.length ? liveChat[idx] : null;
  if (liveMsg) {
    const rawText = rawTextOfHostMessage(liveMsg);
    const speaker = speakerOfHostMessage(liveMsg);
    const role = liveMsg.is_user ? 'user' : liveMsg.is_system ? 'system' : (liveMsg.role === 'user' ? 'user' : 'assistant');
    const explicitId = liveMsg.id ?? liveMsg.messageId ?? liveMsg.uuid ?? liveMsg.sourceId;
    const sourceId = explicitId != null && String(explicitId).trim() ? String(explicitId).trim() : '';
    const hashPrefix = rawText ? sha256(rawText).slice(0, 16) : '';
    const cachedText = clean(rawText).slice(0, 4500);

    let contextBefore = '';
    if (idx > 0 && liveChat[idx - 1]) {
      const prevMsg = liveChat[idx - 1];
      const prevClean = clean(rawTextOfHostMessage(prevMsg));
      if (prevClean) {
        const prevWho = speakerOfHostMessage(prevMsg) || '前文';
        const snippet = prevClean.length > 340 ? `…${prevClean.slice(-340)}` : prevClean;
        contextBefore = `【第${idx - 1}楼｜${prevWho}】：${snippet}`.slice(0, 400);
      }
    }
    return {
      floorIndex: idx,
      sourceId,
      hashPrefix,
      speaker,
      role,
      cachedText,
      contextBefore,
    };
  }

  if (domMesNode) {
    const mesTextNode = domMesNode.querySelector?.('.mes_text');
    const nameNode = domMesNode.querySelector?.('.name_text,.ch_name .name');
    const rawDomText = String(mesTextNode?.textContent ?? '').trim();
    const isUser = domMesNode.getAttribute?.('is_user') === 'true' || domMesNode.dataset?.isUser === 'true';
    const speaker = String(nameNode?.textContent ?? (isUser ? '玩家' : '剧情')).trim();
    const hashPrefix = rawDomText ? sha256(rawDomText).slice(0, 16) : '';
    const cachedText = clean(rawDomText).slice(0, 4500);

    let contextBefore = '';
    const prevNode = domMesNode.previousElementSibling?.matches?.('.mes[mesid]')
      ? domMesNode.previousElementSibling
      : null;
    if (prevNode && Number(prevNode.getAttribute?.('mesid')) === idx - 1) {
      const prevRaw = String(prevNode.querySelector?.('.mes_text')?.textContent ?? '').trim();
      const prevClean = clean(prevRaw);
      if (prevClean) {
        const prevName = String(prevNode.querySelector?.('.name_text')?.textContent ?? '前文').trim();
        const snippet = prevClean.length > 340 ? `…${prevClean.slice(-340)}` : prevClean;
        contextBefore = `【第${idx - 1}楼｜${prevName}】：${snippet}`.slice(0, 400);
      }
    }

    return {
      floorIndex: idx,
      sourceId: '',
      hashPrefix,
      speaker,
      role: isUser ? 'user' : 'assistant',
      cachedText,
      contextBefore,
    };
  }

  return {
    floorIndex: idx,
    sourceId: '',
    hashPrefix: '',
    speaker: '',
    role: '',
    cachedText: '',
    contextBefore: '',
  };
}

/**
 * Resolve persisted starred floors against current live chat (handling any
 * slight floor-number shift if an earlier message was deleted).
 */
export function resolveStarredFloors(starredFloors = [], liveChat = null) {
  const normalized = normalizeStarredFloorList(starredFloors);
  const floorSet = new Set();
  const byFloor = new Map();
  const list = [];

  const hasChat = Array.isArray(liveChat) && liveChat.length > 0;
  for (const item of normalized) {
    let resolvedIndex = item.floorIndex;
    if (hasChat && (item.hashPrefix || item.sourceId)) {
      const direct = liveChat[item.floorIndex];
      const matchesMsg = msg => {
        if (!msg) return false;
        const msgId = String(msg.id ?? msg.messageId ?? msg.uuid ?? msg.sourceId ?? '').trim();
        if (item.sourceId && msgId && msgId === item.sourceId) return true;
        if (item.hashPrefix) {
          const raw = rawTextOfHostMessage(msg);
          if (raw && sha256(raw).slice(0, 16) === item.hashPrefix) return true;
        }
        return false;
      };
      if (!matchesMsg(direct)) {
        const lo = Math.max(0, item.floorIndex - 25);
        const hi = Math.min(liveChat.length - 1, item.floorIndex + 5);
        for (let i = lo; i <= hi; i++) {
          if (matchesMsg(liveChat[i])) {
            resolvedIndex = i;
            break;
          }
        }
      }
    }
    const resolved = resolvedIndex === item.floorIndex ? item : { ...item, floorIndex: resolvedIndex };
    floorSet.add(resolvedIndex);
    byFloor.set(resolvedIndex, resolved);
    list.push(resolved);
  }

  list.sort((a, b) => a.floorIndex - b.floorIndex);
  return { floorSet, byFloor, list };
}

export function isCardStarred(card, starredFloorSet) {
  if (!card) return false;
  if (card.starred === true) return true;
  if (!starredFloorSet || !starredFloorSet.size) return false;
  return sourceFloors(card).some(f => starredFloorSet.has(f));
}
