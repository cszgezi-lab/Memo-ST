const GAP = '…';
const PAIRS = new Map(Array.from('([{（【「『“‘《〈"').map((ch,i) => [ch, ')]}）】」』”’》〉"'[i]]));
const EDGES = /[()[\]{}（）【】「」『』“”‘’《》〈〉"]/gu;
const BREAKS = /[.!?;。！？；](?=\s|$)|[。！？；!?\n;]+|[,，](?!\d)/gu;
const list = value => Array.isArray(value) ? value : [];
const labels = value => list(value).filter(x => typeof x === 'string' && x.trim());
const budget = n => Math.max(0, Math.floor(Number(n) || 0));
const salience = x => Number.isInteger(x) && x >= 1 && x <= 5 ? x : 0;

function atoms(text) {
  const spans = [], stack = [];
  let first = -1;
  for (const m of text.matchAll(EDGES)) {
    const ch = m[0];
    if (ch === '"' && text[m.index - 1] === '\\') continue;
    if (ch === stack.at(-1)) {
      stack.pop();
      if (!stack.length) spans.push([first, m.index + 1]);
    } else if (PAIRS.has(ch)) {
      if (!stack.length) first = m.index;
      stack.push(PAIRS.get(ch));
    }
  }
  if (stack.length) spans.push([first, text.length]);
  return spans;
}

function excerpt(text,cap,pivot=-1) {
  if (text.length<=cap) return text;
  if (cap<2) return '';
  const spans=atoms(text);
  const cuts=[0];
  let i=0;
  for (const m of text.matchAll(/[\s,;!?\u3001\uff0c\u3002\uff1b\uff01\uff1f]+|\.(?=\s|$)/gu)) {
    const end=m.index+m[0].length;
    while (spans[i] && spans[i][1]<=end) i++;
    if (spans[i]?.[0]<end || end===text.length) continue;
    if (/\d/u.test(text[m.index-1]) && /\d/u.test(text[end])) continue;
    cuts.push(end);
  }
  cuts.push(text.length);
  let best='',rank=-Infinity,right=1;
  for (const start of cuts) {
    while (right<cuts.length && cuts[right]<=start) right++;
    const cost=end=>end-start+Number(start>0)+Number(end<text.length);
    if (right>=cuts.length || cost(cuts[right])>cap) continue;
    while (right+1<cuts.length && cost(cuts[right+1])<=cap) right++;
    const end=cuts[right];
    const score=(pivot>=0 ? Number(start<=pivot && pivot<end) : Number(end===text.length))*(text.length+1)+end-start;
    if (score<=rank) continue;
    const body=text.slice(start,end);
    if (!body.trim()) continue;
    best=(start?GAP:'')+body+(end<text.length?GAP:'');
    rank=score;
  }
  return best.trim();
}

function evidence(row) {
  const p = row?.provenance;
  return {
    anchors: labels(p?.anchors),
    linked: p?.linked === true,
    asymmetric: p?.asymmetric === true,
    weight: salience(row?.salience),
  };
}

function narrativePlan(text, options) {
  const spans = atoms(text);
  const base = evidence(options);
  const terms = [...new Set(labels(options.matchedTerms))].sort((a, b) => b.length - a.length);
  const termsLower = terms.map(t => t.toLowerCase());
  const pin = Number.isInteger(options.pivot) ? options.pivot : options.pivot ? text.lastIndexOf(options.pivot) : -1;
  const beats = [];
  let cursor = 0;
  for (const beat of list(options.beats)) {
    const delta = String(beat?.description ?? '').trim();
    const start = delta ? text.indexOf(delta, cursor) : -1;
    if (start < 0) continue;
    cursor = start + delta.length;
    const meta = evidence(beat);
    if (meta.anchors.length || meta.linked || meta.asymmetric || meta.weight > 2) beats.push({ start, end:cursor, ...meta });
  }
  const rows = [], seen = new Map();
  let lo = 0, bi = 0, si = 0, sentence = 0, first = true;
  const add = (end, terminal) => {
    if (end <= lo) return;
    const raw = text.slice(lo, end);
    const token = raw.trim();
    if (token) {
      while (beats[bi] && beats[bi].end <= lo) bi++;
      const beat = beats[bi]?.start < end ? beats[bi] : base;
      const rawLower = raw.toLowerCase();
      const anchor = base.anchors.find(t => raw.includes(t)) ?? beat.anchors.find(t => raw.includes(t));
      const termIdx = termsLower.findIndex(t => rawLower.includes(t));
      const term = termIdx >= 0 ? terms[termIdx] : '';
      const explicit = pin >= lo && pin < end;
      const at = explicit ? pin - lo : anchor ? raw.indexOf(anchor) : termIdx >= 0 ? rawLower.indexOf(termsLower[termIdx]) : -1;
      const termBonus = term ? (term.length >= 3 ? 384 : 256) : 0;
      const rank = (explicit ? 1024 : 0) + (anchor ? 512 : 0) + termBonus +
        Number(beat.linked) * 128 + Number(beat.asymmetric) * 64 + Math.max(0, beat.weight - 2) * 8;
      const row = { i:rows.length, lo, end, at, rank, sentence, terminal, edge:first || terminal };
      if (seen.has(token)) {
        seen.get(token).repeat = true;
        row.repeat = true;
      } else seen.set(token, row);
      rows.push(row);
      first = terminal;
      if (terminal) sentence++;
    } else if (rows.length) rows.at(-1).end = end;
    lo = end;
  };
  for (const m of text.matchAll(BREAKS)) {
    while (spans[si] && spans[si][1] <= m.index) si++;
    if (spans[si]?.[0] <= m.index) continue;
    add(m.index + m[0].length, !/[,，]/u.test(m[0]));
  }
  add(text.length, true);
  const tail = rows.at(-1);
  if (!tail) return () => '';
  const order = rows.slice(0,-1).sort((a,b) => b.rank - a.rank || Number(!!a.repeat) - Number(!!b.repeat) ||
    b.sentence - a.sentence || Number(b.edge) - Number(a.edge) || b.lo - a.lo);
  return cap => {
    if (text.length <= cap) return text;
    if (cap < 2) return '';
    const peak = order[0];
    const tailText = text.slice(tail.lo);
    const tailLen = tailText.length + Number(tail.lo > 0);
    if (tailLen > cap || (peak?.rank >= 256 && tailLen + peak.end - peak.lo + Number(peak.lo > 0) > cap)) {
      const target = tail.at >= 0 ? tail : peak?.rank >= 256 ? peak : null;
      if (!target || cap < 6) return excerpt(tailText,cap) || excerpt(text,cap);
      if (target === tail && tail.at >= tailText.length - cap + 1) return excerpt(tailText,cap);
      const leftCap = Math.min(target.end - target.lo + 1, Math.max(Math.floor(cap/2),cap - tailLen - 1));
      const head = text.slice(target.lo,target.end);
      const left = head.length < leftCap ? (target.lo ? GAP : '') + head : excerpt(head,leftCap,target.at);
      const right = excerpt(tailText,cap - left.length - 1);
      if (!left || !right) return excerpt(text,cap,target.lo+target.at);
      return left.replace(/…$/u,'') + GAP + right.replace(/^…/u,'');
    }
    const keep = new Set([tail.i]);
    const active = new Set([tail.sentence]);
    let remaining = cap - tailLen;
    for (let j = tail.i - 1; j >= 0 && text.length - rows[j+1].lo < Math.min(24,cap/4); j--) {
      const row = rows[j];
      if (row.sentence !== tail.sentence || text.length - row.lo > cap/2) break;
      keep.add(row.i);
      remaining = cap - (text.length - row.lo) - Number(row.lo > 0);
    }
    for (const row of order) {
      if (remaining <= 0) break;
      if (keep.has(row.i)) continue;
      const cost = row.end - row.lo + Number(row.lo > 0 && !keep.has(row.i - 1)) - Number(keep.has(row.i + 1));
      if (cost > remaining) continue;
      if (!row.terminal && !row.rank && !active.has(row.sentence)) continue;
      if (!row.edge && !row.rank && !keep.has(row.i + 1) && !keep.has(row.i - 1)) continue;
      keep.add(row.i);
      active.add(row.sentence);
      remaining -= cost;
    }
    let result = '', cursor = 0;
    for (const row of rows) {
      if (!keep.has(row.i)) continue;
      result += (row.lo > cursor ? GAP : '') + text.slice(row.lo,row.end);
      cursor = row.end;
    }
    return result.trim();
  };
}

export function clipNarrative(value, limit = 180, options = {}) {
  const text = String(value ?? '').trim(), cap = budget(limit);
  if (!cap || text.length <= cap) return cap ? text : '';
  return narrativePlan(text,options)(cap);
}

export function dialogueKey(item) {
  const raw=String(item?.text??item??'').normalize('NFKC').trim();
  const prefix=typeof item==='string'?raw.match(/^([^:：\n]+)[:：]\s*/u):null;
  const normalize=s=>String(s).normalize('NFKC').replace(/\s+/gu,' ').trim();
  const speaker=normalize(item?.speaker??prefix?.[1]??'').toLowerCase();
  const stripped=normalize(prefix?raw.slice(prefix[0].length):raw)
    .replace(/^[\u300c\u300e\u201c"](.+)[\u300d\u300f\u201d"]$/u,'$1')
    .replace(/[。！？.!?\s~～…]+$/gu,'')
    .trim();
  return JSON.stringify([speaker,stripped||normalize(raw)]);
}

export function distinctDialogues(values,seen=new Set()) {
  return list(values).filter(q=>{
    const key=dialogueKey(q);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function quoteChoices(card, matchedTerms) {
  const candidates = new Map();
  const base = evidence(card);
  const terms = labels(matchedTerms);
  for (const source of [...list(card.beats), card]) {
    const cues = labels(source.searchCues).filter(q => !list(source.participants).includes(q));
    const gap = typeof source.infoGap === 'string' ? source.infoGap : '';
    const anchors = source === card ? base.anchors : [...base.anchors, ...evidence(source).anchors];
    let index = 0;
    for (const q of [...list(source.keyDialogues), ...list(source.focusDialogues)]) {
      const text = typeof q === 'string' ? q : q?.text;
      if (typeof text !== 'string' || !text.trim() || (q?.style !== 'quoted' && /^[|>](?:[+-]?\d?|\d[+-]?)$/u.test(text.trim()))) continue;
      const value = q.speaker ? q.speaker + '：' + text : text;
      const ref = q.ref ?? q.span_ref ?? q.source_ref ?? (source.id ?? 'event') + '/q/' + index;
      index++;
      const payload = text.match(/^(?:[^:：\n]+[:：]\s*)?[「『“]([^」』”]+)[」』”]$/u)?.[1] ?? text;
      const context = value.match(/[（(]([^）)]+)[）)]\s*[:：]/u)?.[1];
      const linked = anchors.some(t => t === q.span_ref || t === ref || t === q.source_ref || value.includes(t));
      const asymmetric = !!(q.claim && q.claim === source.claim && (source.provenance?.asymmetric || source.gap?.claim === q.claim)) ||
        !!(context && gap.includes(context)) || !!(gap && gap.includes(payload));
      const direct = terms.some(t => value.includes(t)) || cues.some(t => value.includes(t));
      const verified = !!(q.source_ref || list(q.sourceRefs).length);
      const rank = Number(linked) * 1024 + Number(asymmetric) * 512 + Number(direct) * 256 +
        (salience(q.salience) || salience(source.salience)) * 8 + Number(verified);
      const key = dialogueKey(q);
      const old = candidates.get(key);
      if (!old || rank > old.rank) candidates.set(key, {
        ref, payload, value, rank, verified: linked || verified || salience(q.salience) >= 4 || source.provenance?.explicit === true, item: q, index: old?.index ?? candidates.size,
      });
    }
  }
  return [...candidates.values()].sort((a,b) => b.rank - a.rank || a.index - b.index);
}

export function eventExcerpt(card, cap, matchedTerms = [], quoteCap = 120, maxQuotes = 2) {
  const raw = String(card.description || card.text || card.content || card.recallSummary || '').trim();
  const choices = quoteChoices(card,matchedTerms);
  const room = budget(cap);
  const soft = budget(quoteCap);
  const queued = [], overflowRefs = [];
  let used = 0;
  for (const c of choices) {
    const cost = JSON.stringify(c.value).length + 3;
    const reserve = !queued.length && soft && c.verified;
    if (queued.length >= maxQuotes || (!reserve && used + cost > soft) || used + cost + Math.min(24,raw.length) > room) {
      overflowRefs.push(c.ref);
      continue;
    }
    queued.push(c);
    used += cost;
  }
  const options = { beats:card.beats, matchedTerms, pivot:card.pivot, provenance:card.provenance };
  const plan = room - used < raw.length ? narrativePlan(raw,options) : () => raw;
  let body = plan(room - used);
  for (const c of queued.slice()) {
    if (!body.includes(c.payload)) continue;
    queued.splice(queued.indexOf(c),1);
    used -= JSON.stringify(c.value).length + 3;
    const expanded = plan(room - used);
    if (expanded.includes(c.payload) && !queued.some(other => expanded.includes(other.payload))) body = expanded;
  }
  queued.sort((a,b) => a.index - b.index);
  return { body, keyDialogues: queued.map(c => c.item?.style === 'quoted' ? c.item : c.value),
    quoteRefs:queued.map(c => c.ref), overflowRefs };
}

export function cleanClauseLine(value, limit = 72, options = {}) {
  return clipNarrative(String(value ?? '').replace(/\s+/gu,' '),limit,options);
}

export function clipItemList(value, limit = 220, metadata = []) {
  const raw = String(value ?? '').trim(), cap = budget(limit);
  if (!cap || !raw || raw.length <= cap) return cap ? raw : '';
  const protectedSpans = atoms(raw);
  const items = [];
  let lo = 0, position = 0;
  const add = end => {
    const text = raw.slice(lo,end).trim();
    lo = end + 1;
    if (!text) return;
    const meta = list(metadata).find(m => m?.value === text);
    const rank = Number(!!(meta?.tracked || meta?.keepsake || meta?.kind === 'keepsake' || meta?.thread_ref ||
      (meta?.item_id && meta?.source_ref && meta?.custody && meta?.holder)));
    items.push({ text, rank, index:items.length });
  };
  for (const m of raw.matchAll(/[、；;]/gu)) {
    while (protectedSpans[position] && protectedSpans[position][1] <= m.index) position++;
    if (!(protectedSpans[position]?.[0] <= m.index)) add(m.index);
  }
  add(raw.length);
  let used = 1;
  const picked = [];
  for (const item of items.sort((a,b) => b.rank - a.rank || a.index - b.index)) {
    const cost = item.text.length + Number(picked.length > 0);
    if (cost + used > cap) continue;
    picked.push(item);
    used += cost;
  }
  if (!picked.length) return GAP;
  return picked.sort((a,b) => a.index - b.index).map(x => x.text).join('、') + (picked.length < items.length ? GAP : '');
}
