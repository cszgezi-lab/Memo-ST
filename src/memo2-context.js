import { foldName } from './persona-identity.js';
import { nameMentionAt } from './name-fold.js';
import { sourceFloors } from './product-narrative.js';
import { stableStringify } from './utils.js';

const text = v => typeof v === 'string' ? v.trim() : '';
const entries = v => v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v) : [];
const field = (o, k) => Object.hasOwn(o ?? {}, k) ? o[k] : undefined;
const list = v => Array.isArray(v) ? v : [];
const unique = a => [...new Set(a.filter(Boolean))];
const actorsOf = row => unique(list(row?.participants ?? row?.actors).map(text).map(foldName));
const identity = row => row?.thread_id || row?.id;
const scope = row => row?.scopeKey==null && row?.scope==null && row?.story==null && row?.branch==null && row?.visibility==null ? '[null,null,null]' : stableStringify([row?.scopeKey ?? row?.scope ?? row?.story ?? null, row?.branch ?? null, row?.visibility ?? null]);
const epoch = row => Number(row?.epoch ?? 1);
const compatibleRevision = (a, b) => a?.revision == null || b?.revision == null || a.revision === b.revision;
const compatible = (a, b) => scope(a) === scope(b) && epoch(a) > 0 && epoch(a) === epoch(b) && compatibleRevision(a, b);
const terminal = s => /^(?:closed|completed|cancelled|canceled|resolved|declined|cancel|resolve|retracted|superseded|(?:已)?(?:完结|完成|兑现|解决|取消|作废|放弃|拒绝|结束|关闭))$/iu.test(text(s));
const visible = row => row && !row.hidden && !row.is_hidden && !['retracted', 'superseded'].includes(row.lifecycleState);
const open = row => visible(row) && !row.ambiguous && row.open !== false &&
  ![row.state, row.status, row.mutable_progress?.status, row.op].some(terminal);
const refKey = r => typeof r === 'string' ? r : r?.id ?? r?.ref ?? r?.sourceId;
const refs = row => unique([row?.ref, row?.source_ref, ...list(row?.source_refs), ...list(row?.sourceRefs)].map(refKey));

function projectItems(result, tree, who, tick) {
  const items = new Map();
  for (const [name, raw] of entries(tree['物品'] ?? tree.items)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const op = text(raw.op).toUpperCase();
    const moved = ['GIFT', 'TRANSFER', 'CUSTODY'].includes(op);
    const remove = ['RETURN', 'REMOVE', 'REVOKE', 'CONSUME', 'CLEAR', 'LOSS', 'TRANSFER_OUT'].includes(op);
    if (op === 'TRANSFER_OUT' && raw.from && foldName(raw.from) !== foldName(who)) continue;
    const holder = text(raw.custodian ?? raw.holder ?? (moved ? raw.to : raw.owner));
    const outgoing = moved && foldName(raw.from) === foldName(who) && holder && foldName(holder) !== foldName(who);
    if (!outgoing && holder && foldName(holder) !== foldName(who)) continue;
    if (moved && (!holder || !text(raw.from))) continue;
    if (raw.tick > tick || raw.observed_tick > tick || raw.scope && scope(raw) !== scope(tree)) continue;
    const tracked = raw.tracked === true || raw.kind === 'keepsake' || !!raw.thread_ref || moved;
    if (!tracked && !remove) continue;
    const id = text(raw.item_id) || text(name);
    if (!id) continue;
    const row = { field:'K_ITEMS', entity:who, item_id:id, holder:who, kind:'keepsake', tracked:true,
      to:text(raw.name) || name, op:remove || outgoing ? 'REMOVE' : 'SET',
      observed_tick:raw.observed_tick ?? raw.tick ?? tick, rev:raw.rev ?? tick,
      source_ref:text(raw.source_ref) || 'live:' + tick, epoch:epoch(raw), thread_ref:raw.thread_ref };
    const old = items.get(id);
    if (!old || row.observed_tick > old.observed_tick || (row.observed_tick === old.observed_tick && row.rev > old.rev)) items.set(id, row);
    else if (row.observed_tick === old.observed_tick && row.rev === old.rev && stableStringify(row) !== stableStringify(old)) old.conflict = true;
  }
  for (const row of items.values()) {
    if (row.conflict) continue;
    result.facts.push(row);
    if (row.op === 'SET') result.keepsakes.push(row.to);
  }
}

function projectThreads(result, tree) {
  const add = (title, row, closed) => {
    if (!text(title) || !row || typeof row !== 'object' || Array.isArray(row)) return;
    const progress = row.mutable_progress;
    const anchor = row.immutable_anchor;
    const actors = list(row['相关'] ?? row.participants ?? row.actors).map(text).filter(Boolean);
    const status = row['状态'] ?? row.status ?? row.state;
    const isClosed = closed || terminal(status) || terminal(progress?.status) || terminal(row.op) || row.open === false;
    const key = foldName(text(title));
    const value = { title, participants:actors, thread_id:row.thread_id, epoch:epoch(row),
      scopeKey:row.scopeKey ?? tree.scopeKey, scope:row.scope ?? tree.scope, branch:row.branch ?? tree.branch,
      visibility:row.visibility ?? tree.visibility, revision:row.revision, rev:row.rev ?? progress?.rev,
      tick:row.observed_tick ?? row.tick ?? progress?.tick ?? result.tick,
      source_ref:row.source_ref, source_refs:row.source_refs, sourceRefs:row.sourceRefs, prev_ref:row.prev_ref,
      origin_ref:row.origin_ref ?? anchor?.origin_ref, origin_tick:row.origin_tick ?? anchor?.origin_tick,
      origin:text(row['原始约定'] || row['原始原话'] || anchor?.origin_text || anchor),
      trigger:text(row['触发'] ?? row.trigger ?? progress?.next_trigger),
      progress:text(row['进展'] ?? row.progress ?? progress?.delta ?? progress),
      ambiguous:!!row.ambiguous, closed:isClosed, status };
    if (value.tick > result.asOf || !visible(row)) return;
    result.threads.push(value);
    if (isClosed) result.closed.add(key);
    else if (result.pending.has(key)) result.pending.get(key).ambiguous = value.ambiguous = true;
    else result.pending.set(key, value);
  };
  for (const [k,r] of entries(tree['待办伏笔'] ?? tree.pending)) add(k, r, false);
  for (const [k,r] of entries(tree['已完结伏笔'] ?? tree.closed)) add(k, r, true);
}

export function readLiveState(message) {
  const vars = message?.variables;
  if (!vars || typeof vars !== 'object') return null;
  const index = message.swipe_id ?? 0;
  if (Object.hasOwn(vars,index)) return vars[index]?.stat_data ?? null;
  if (Array.isArray(vars) || Object.keys(vars).some(k=>/^\d+$/.test(k))) return null;
  return vars.stat_data ?? null;
}

export function liveProjection(chat, archiveFloor, playerName) {
  const result = { asOf:archiveFloor, tick:null, facts:[], pending:new Map(), closed:new Set(), threads:[], keepsakes:[] };
  if (!Array.isArray(chat) || !chat.length) return result;
  const end = chat.length - 1;
  if (end < archiveFloor) return result;
  result.asOf = end;
  for (let i = end; i >= Math.max(archiveFloor, end - 3); i--) {
    const msg = chat[i];
    if (!visible(msg) || msg.is_system || msg.role === 'system' || msg.is_user || msg.role === 'user') continue;
    const tree = readLiveState(msg);
    if (!entries(tree).length) continue;
    const who = text(tree['玩家'] ?? tree.player);
    if (!who) continue;
    if (playerName && foldName(who) !== foldName(playerName)) break;
    result.tick = i;
    const add = (key, value) => {
      if (value === undefined || (value !== null && !text(value))) return;
      result.facts.push({ field:key, entity:who, to:text(value), observed_tick:i,
        op:value === null ? 'CLEAR' : 'SET', rev:i, source_ref:'live:' + i });
    };
    add('K_LOC', field(tree, '地点'));
    add('K_TIER', field(tree, '境界'));
    add('K_ID', field(tree['玩家档案'], '身份'));
    projectItems(result, tree, who, i);
    projectThreads(result, tree);
    break;
  }
  if (result.tick !== null) {
    const prior = chat.slice(Math.max(0, end - 4), end).findLast(m => m?.is_user && !m.is_system && visible(m));
    const recent = foldName(text(prior?.mes));
    result.recentActors = unique([...result.pending.values()].filter(open).flatMap(l => l.participants))
      .filter(actor => actor.length >= 2 && recent.includes(foldName(actor))).slice(0, 2);
  }
  return result;
}

export function verifiedLiveThread(record, live) {
  const none = { closed:false, current:null };
  if (!open(record) || !live || live.tick === null) return none;
  const title = foldName(record.threadTitle || record.title);
  const source = list(live.threads).length ? live.threads : [...(live.pending?.values() ?? [])];
  const rows = source.filter(r => r.thread_id ? r.thread_id === record.thread_id : title && foldName(r.title) === title)
    .filter(r => compatible(r,record));
  if (rows.length !== 1) return none;
  const row = rows[0], progress = record.mutable_progress ?? {};
  if (row.ambiguous || !visible(row) || row.tick < progress.tick || row.tick > live.asOf || row.rev < progress.rev) return none;
  const old = actorsOf(record), next = actorsOf(row);
  if (!old.length || old.length !== next.length || !old.every(n => next.includes(n))) return none;
  if (row.prev_ref && row.prev_ref !== progress.ref) return none;
  const anchor = record.immutable_anchor ?? {};
  if (row.origin_ref && row.origin_ref !== anchor.origin_ref) return none;
  if (row.origin_tick != null && row.origin_tick !== anchor.origin_tick) return none;
  if (!row.thread_id) {
    const supported = unique([...refs(record), ...list(record.history).map(h=>h.ref), anchor.origin_ref,progress.ref]);
    const sameSource = [row.prev_ref, row.origin_ref, ...refs(row)].some(r => r && supported.includes(r));
    if (!sameSource) return none;
  }
  const closed = !!row.closed || terminal(row.status) || terminal(row.state);
  return { closed, current:closed ? null : row };
}

const GAP_HEADER = /[（(]信息差[）)]\s*[:：]/u;
const UNKNOWN = /不知|未知|未(?:曾)?得知|未察觉|未认出|不清楚|毫不知情|一无所知|未能探明|并不清楚|未能确认|误以为|误认|误判|误信|误把|误将|误解|误会|错以为|错认|以为|认定|深信|坚信|确信|认为|轻信|怀疑|疑心|猜疑|猜测|猜想|推测|推断|隐约觉得|\b(?:unaware|unknown|mistaken|not\s+aware|(?:does|did|do)\s+not\s+(?:know|reali[sz]e)|(?:does|did|do)n['’]t\s+know|suspects?|suspected|suspicious|unsure|thinks?|thought|misbelieves?|believes?|believed|assumes?|assumed|mistook|mistakes?|misunderstands?|misunderstood|doubts?)\b/iu;
const KNOWN = /确知|仅知|只知|已知|知道|得知|知晓|知情|知悉|察觉|了解|确认|不再怀疑|并未怀疑|没有怀疑|\b(?:knows?|knew|aware|learned|learnt|confirmed|no\s+longer\s+(?:suspects?|believes?))\b/iu;
const MODIFIER = /(?:同时|而后|随后|已经|后来|刚刚|目前|至今|对此|依旧|仍然|完全|一直|始终|暂时|全然|现已|高度|强烈|暗中|隐约|暗自|错误地|错误|甚至|只是|似乎|可能|一度|其实|仍|还|尚|并|均|都|却|也|皆|虽|但|更|亦|已|则|对|仅|又|只|[:：]|\b(?:is|was|are|were|remains?|both|all|still|also|only|strongly|deeply|mistakenly|incorrectly|wrongly|falsely|firmly|now|already))$/iu;
const GROUP_SUFFIX = /(?:兄妹|兄弟|姐妹|姐弟|姐弟俩|兄妹俩|兄弟俩|姐妹俩|父子|母子|父女|母女|夫妻|夫妇|一家|一行(?:人)?|等(?:人)?|二人|两人|众人|一方|们|\s+(?:and\s+(?:family|siblings)|et\s+al))$/iu;
const CONNECTOR = /^(?:然而|并且|可是|同时|而|但|却|且|but\s+|and\s+|yet\s+)/iu;
const CLAUSE_BREAK = /[，,]|(?=(?:但|却|并且|而且)(?:仍|却|也|并|已|不|误|怀|猜|知|确|认))|\s+(?=(?:but|yet)\s+|and\s+(?:suspect|believe|think|know|assume|doubt))/iu;

function gapSubject(head, subject) {
  const exact = value => value === subject || foldName(value) === subject;
  const match = value => exact(value) || exact(value.replace(GROUP_SUFFIX,'').trim());
  if (match(head)) return true;
  return head.split(/[、]|(?<=\S)[与和及](?=\S)|\s+(?:and|&)\s+/iu).some(n => match(n.trim()));
}

function gapClauses(raw, who, implied) {
  const name = text(who), subject = foldName(name);
  if (!subject) return '';
  const out = [];
  for (const sentence of text(raw).split(GAP_HEADER).at(-1).split(/[；。！？;!?\n]|\.(?=\s|$)/u)) {
    let carry = implied;
    for (const part of sentence.split(CLAUSE_BREAK)) {
      const clause = part.trim().replace(CONNECTOR,'').trim();
      if (!clause) continue;
      const unknown = clause.search(UNKNOWN);
      const positive = clause.search(KNOWN);
      const pos = unknown < 0 ? positive : positive < 0 ? unknown : Math.min(unknown,positive);
      if (pos < 0) { carry = false; continue; }
      let head = clause.slice(0,pos).trim();
      for (let i=0; i<8 && head && foldName(head)!==subject; i++) {
        const shorter = head.replace(MODIFIER,'').trim();
        if (shorter === head) break;
        head = shorter;
      }
      if (head) carry = gapSubject(head,subject);
      if (!carry || pos !== unknown) continue;
      let tail = clause.slice(head.length);
      if (head && foldName(head)!==subject) {
        tail = tail.replace(/^(?:均|皆|都)/u,'').replace(/^\s+are(?:\s+(?:both|all))?\s+/iu,' is ').replace(/^\s+were(?:\s+(?:both|all))?\s+/iu,' was ');
      }
      const claim = name + (!head && /^[a-z]/iu.test(tail) ? ' ' : '') + tail;
      if (claim.length <= 220 && claim.length > name.length) out.push(claim);
    }
  }
  return unique(out).join('；');
}

export function retainEvidence(rows, roots) {
  const index = new Map(), retained = new Set(), queue = [];
  for (const row of rows) {
    if (!row?.id || !visible(row) || row.ambiguous || row.revoked) continue;
    index.set(row.id,index.has(row.id) ? null : row);
  }
  const visit = (owner,id) => {
    if (!id || retained.has(id)) return;
    const row = index.get(id);
    if (!row || !compatible(owner,row)) return;
    retained.add(id);
    queue.push(row);
  };
  const follow = row => {
    if (!visible(row) || row.ambiguous) return;
    visit(row,row.eventRef);
    for (const ids of [row.proof_refs,row.eventRefs,row.recordRefs,row.quote_refs,row.source_refs,row.historyIds]) {
      if (Array.isArray(ids)) for (const ref of ids) visit(row,refKey(ref));
    }
    visit(row,row.immutable_anchor?.origin_ref);
    visit(row,row.source_ref);
  };
  for (const root of roots) {
    if (!visible(root) || root.ambiguous) continue;
    visit(root,root.id);
    if (index.get(root.id)!==root) follow(root);
  }
  for (const row of queue) follow(row);
  return retained;
}

export function relationshipWindow(rows, size, retained) {
  const valid = rows.filter(r=>visible(r) && !r.revoked && (text(r.description) || text(r.stage)));
  const last = valid.at(-1);
  const durable = r => r !== last && !r.resolved && (r.milestone === true || r.durable === true ||
    retained?.has(r.id) || Boolean(r.proof_refs?.length));
  const keep = new Set(valid.filter(durable));
  if (valid.length) {
    keep.add(valid[0]);
    keep.add(last);
    for (let i=valid.length-2; i>=0 && keep.size<size; i--) keep.add(valid[i]);
  }
  return { last, rows:valid.filter(r=>keep.has(r)), durable };
}

export function claimContent(value, who) {
  const folded = foldName(value).trim();
  let body = folded.startsWith(who) ? folded.slice(who.length).trim() : folded;
  const known = body.match(KNOWN), unknown = body.match(UNKNOWN);
  const verb = unknown?.index===0 ? unknown : known?.index===0 ? known : null;
  if (verb) body = body.slice(verb[0].length).trim().replace(/^(?:of|that)\s+/iu,'');
  return body.replace(/[\s,.;:。，；：]/gu,'');
}

export function scopedGap(raw, who) {
  return gapClauses(raw, who, false);
}

export function guardText(card, who, raw) {
  if (!text(raw) || !text(who) || card?.resolved) return '';
  const owner = text(card?.person ?? card?.subject);
  if (owner && foldName(owner) !== foldName(who)) return '';
  const status = text(card?.status ?? card?.knowledgeStatus).toLowerCase();
  if (status === 'known') {
    const asserted = card.via === 'user_confirmed' || card.epistemicStatus === 'user_asserted';
    return asserted && !GAP_HEADER.test(raw) && raw.length <= 160 ? raw : '';
  }
  const typed = !!owner && (status === 'mistaken' || status === 'explicitly_unaware');
  if (GAP_HEADER.test(raw)) return scopedGap(raw, who);
  if (UNKNOWN.test(raw) || KNOWN.test(raw)) return gapClauses(raw,who,typed);
  return raw.length <= 160 ? raw : '';
}

const MOMENT = /(?:\u6b63[\u5728\u4e8e\u7ad9\u8eb2]|\u6b63(?:\u8eab\u5904|\u4e0e)|\u521a\u5728|\u5373\u5c06|\u6b64[\u523b\u65f6]|\u5f53\u65f6\u5c31|\u540c\u4e00\u5929\u52a8\u8eab|\u6253\u7b97\u5728(?:\u5468[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929]|\u660e[\u5929\u65e9\u665a]|\u4eca[\u5929\u665a])|\u660e[\u65e5\u5929\u65e9\u665a]|\u4eca[\u665a\u65e9]|\u6628[\u665a\u591c]|\u4e0b\u5348\u521a|\u5f53\u665a\u5df2|\u66fe\u5728\u5e97\u91cc|\u5ba2\u5385\u91cc\u7559\u6709|\u4ecd\u4e0d\u77e5[^\uff1b\u3002\uff0c]{0,16}(?:\u884c\u8e2a|\u4e0b\u843d|\u53bb\u5411|\u52a8\u5411)|\u4e0d\u77e5(?:\u9053)?[^\uff1b\u3002\uff0c]{0,18}(?:\u5df2\u7ea6\u597d(?:\u5468[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929]|\u660e[\u5929\u65e9\u665a]|\u4eca[\u5929\u665a]|\u4e0b\u5468)|\u5df2\u76ef\u4e0a))|\b(?:right now|at (?:this|that) moment|currently|(?:is|are|am|was|were)\s+\w+ing\b)/iu;

export function transientGuard(clause,card,event) {
  return MOMENT.test(clause) && ![card,event].some(r=>
    r?.durable || r?.permanent || ['stable','durable','stationary'].includes(r?.kind));
}

export function standingGuard(clause) {
  const cut=clause.search(/(?:\u5e76\u4e14|\u800c\u4e14|\u4e14|\u540c\u65f6|\s+(?:and|but)\s+)(?=(?:\u6b63[\u5728\u4e8e\u7ad9\u8eb2]|\u6b64[\u523b\u65f6]|(?:is|are|was|were)\s+(?:currently\s+)?\w+ing\b))/iu);
  if (cut<=0) return '';
  const part=clause.slice(0,cut).trim();
  return MOMENT.test(part) || !UNKNOWN.test(part) ? '' : part;
}

export function eventGap(item, active, canonical, warmCutoff, maxFloor, known, retain) {
  const gap = text(item.infoGap);
  if (!gap || !visible(item.card) || item.card.gap?.resolved) return '';
  const floor = maxFloor(item.card);
  const prioritized = [], secondary = [];
  const actors = unique([...list(item.participants), ...list(item.knownBy), ...active]);
  for (const who of actors) {
    const k = foldName(canonical(who));
    if (!k || (!active.has(k) && floor < warmCutoff)) continue;
    for (const clause of scopedGap(gap, who).split('；')) {
      if (!clause || known(k, floor, foldName(clause), item.card)) continue;
      const value=floor < warmCutoff && transientGuard(clause,item.card) && !retain?.(k,clause,item.card)
        ? standingGuard(clause) : clause;
      if (!value || value!==clause && known(k,floor,foldName(value),item.card)) continue;
      const bucket = active.has(k) ? prioritized : secondary;
      bucket.push(value);
    }
  }
  const picked = [];
  let used = 0;
  for (const c of unique([...prioritized, ...secondary])) {
    const add = (picked.length ? 1 : 0) + c.length;
    if (used + add > 220) continue;
    picked.push(c);
    used += add;
  }
  return picked.join('；');
}

export function pairGuardClues(guards,threads,people,events,cards,canonical,lexicon,cache={},project=r=>({content:r.content})) {
  if (!guards.length) return;
  const key=n=>foldName(canonical(text(n)));
  const forms=cache.forms ??= new Map();
  if (!forms.size) {
    for (const e of lexicon.entries ?? []) {
      if (e.disabled || !e.name) continue;
      const id=foldName(e.name);
      const conflict=new Set(list(e.ambiguous).map(foldName));
      for (const word of [id,...list(e.aliases).map(foldName)]) {
        if (!word || word.length<2) continue;
        for(const token of [word,...word.split(/[\s.\u00b7\u30fb-]+/u)]){
          if(token.length<2)continue;
          forms.set(token,conflict.has(word)||conflict.has(token)||forms.has(token)&&forms.get(token)!==id ? null : id);
        }
      }
    }
  }
  const resolve=n=>{
    const word=foldName(text(n));
    return forms.has(word)?forms.get(word):key(n);
  };
  const source=cache.sources ??= new Map(cards.map(c=>[c.id,c]));
  const includes=(s,word)=>{
    if (!word) return false;
    for(let i=s.indexOf(word);i>=0;i=s.indexOf(word,i+word.length)) if(nameMentionAt(s,word,i))return true;
    return false;
  };
  const observers=new Set(guards.filter(g=>!g.isUserConfirmed).map(g=>g.whoKey));
  for (const t of threads) {
    const r=t.record;
    if (!r.history?.length) continue;
    const audience=list(r.history.at(-1).knownBy).map(resolve).filter(n=>observers.has(n));
    if (!audience.length) continue;
    const readable=h=>audience.every(n=>list(h.knownBy).some(p=>resolve(p)===n)) && visible(source.get(h.ref)??h);
    const history=r.history.filter(readable);
    if (history.length===r.history.length) continue;
    const initial=history[0]===r.history[0];
    if (history.at(-1)!==r.history.at(-1)) continue;
    const immutable_anchor=initial?r.immutable_anchor:{};
    const mutable_progress={delta:history.at(-1)?.body};
    const content=unique(history.map(h=>h.body)).join('\n');
    const participants=unique(history.flatMap(h=>list(source.get(h.ref)?.participants))).map(canonical);
    const record={...r,immutable_anchor,mutable_progress,history,content,participants};
    const knownBy=t.knownBy.filter(n=>history.every(h=>list(h.knownBy).some(p=>resolve(p)===resolve(n))));
    Object.assign(t,project(record),{participants,knownBy,record});
  }
  const priority=new Map();
  const participants=new Map();
  const known=new Map();
  for (const g of guards) {
    if (g.isUserConfirmed) continue;
    const who=g.whoKey;
    if (!participants.has(who)) {
      const denied=new Set();
      for (const c of cards) {
        if (c.category!=='awarenessChanges'||!visible(c)||c.resolved||resolve(c.person??c.subject)!==who||
          !['explicitly_unaware','mistaken'].includes(c.status??c.knowledgeStatus)) continue;
        for (const id of [c.eventRef,...list(c.eventRefs)]) if (id) denied.add(id);
      }
      participants.set(who,threads.filter(t=>{
        const latest=t.record.history?.at(-1);
        const people=latest?list(latest.knownBy):list(t.record.knownBy).length?t.record.knownBy:t.participants;
        return people.some(n=>resolve(n)===who);
      }));
      known.set(who,events.filter(e=>!denied.has(e.id)&&list(e.knownBy).some(n=>resolve(n)===who)).sort((a,b)=>b.last-a.last));
    }
    const valid=r=>r && visible(r) && !r.ambiguous && !r.revoked && !r.expired && compatible(g.card,r)
      && (r.knownBy==null || Array.isArray(r.knownBy) && (!r.knownBy.length || r.knownBy.some(n=>resolve(n)===who)))
      && !list(r.awareness).some(a=>resolve(a.person??a.subject)===who && ['explicitly_unaware','mistaken'].includes(a.status??a.knowledgeStatus));
    const parent=g.event;
    const ids=new Set([g.card.thread_id,...list(g.card.thread_ids),...list(parent?.provenance?.threads)].filter(Boolean));
    const declared=g.target || g.card.target || parent?.gap?.target || parent?.target;
    const parentId=parent?.id ?? g.card.eventRef;
    const shared=r=>!!parentId && (r.eventRef===parentId || list(r.eventRefs).includes(parentId) || list(r.proof_refs).some(p=>refKey(p)===parentId));
    const targets=new Set();
    const target=resolve(declared);
    if (target && target!==who) targets.add(target);
    if (!text(declared)) {
      const claim=foldName(g.text);
      for (const [word,id] of forms) if (id && id!==who && includes(claim,word)) targets.add(id);
      if (!targets.size) {
        for (const n of [parent?.subject,parent?.object,...list(parent?.participants)]) {
          const id=resolve(n);
          if (id && id!==who && (n===parent?.subject || n===parent?.object || includes(foldName(parent?.title),foldName(n)))) targets.add(id);
        }
      }
      if (!targets.size && parent) {
        const body=foldName([parent.title,parent.description].filter(Boolean).join(' '));
        const mentioned=new Set();
        for (const [word,id] of forms) if (id && id!==who && includes(body,word)) mentioned.add(id);
        if (mentioned.size===1) targets.add([...mentioned][0]);
      }
    }
    const words=new Set(targets);
    if (targets.size) for(const [word,id] of forms) if(targets.has(id))words.add(word);
    const matches=s=>{
      const value=foldName(text(s));
      for(const word of words)if(includes(value,word))return true;
      return false;
    };
    const clause=s=>{
      const value=text(s);
      return value.split(/(?<=[.!?;\u3002\uff01\uff1f\uff1b])|\n/u).find(matches)?.trim();
    };
    const use=(kind,id,proof)=>{
      if (!id || !text(proof)) return;
      g.clue={kind,id,proof};
    };
    for (const t of participants.get(who)) {
      const r=t.record;
      if (!valid(r) || !open(r)) continue;
      const explicit=ids.has(identity(r)) || shared(r);
      if(g.clue && !explicit)continue;
      const proof=clause(t.content) || clause(t.title) || clause(r.content);
      if (!explicit && !proof && !targets.has(resolve(r.target)) && !t.participants.some(n=>targets.has(resolve(n)))) continue;
      use('thread',t.id,proof || t.progress || t.content || t.title);
      if (explicit) break;
    }
    if (g.clue) {
      if (!priority.has(g.clue.id)) priority.set(g.clue.id,priority.size);
      continue;
    }
    for (const f of people.find(p=>key(p.subject)===who)?.facts ?? []) {
      const r=source.get(f.source_ref);
      if (f.historical || !valid(r) || (f.holder||r.holder) && resolve(f.holder||r.holder)!==who) continue;
      const proof=clause(f.value);
      if (!proof && !ids.has(f.thread_ref) && !shared(r) && ![r.target,r.from,r.giver].some(n=>targets.has(resolve(n)))) continue;
      use('fact',f.source_ref,proof || f.value);
      break;
    }
    if (g.clue || (!targets.size && !ids.size)) continue;
    for (const e of known.get(who)) {
      if (!valid(e) || e.id===parent?.id || e.id===g.card.eventRef ||
          e.claim_id && e.claim_id===g.card.claim_id || scopedGap(e.infoGap,canonical(who))) continue;
      const proof=clause(e.description) || clause(e.title) ||
        (list(e.thread_ids).some(id=>ids.has(id)) ? text(e.title) : '');
      if (!proof) continue;
      use('event',e.id,proof);
      break;
    }
  }
  if (priority.size) {
    const rank=id=>priority.get(id)??Infinity;
    threads.sort((a,b)=>b.intersection-a.intersection ||
      (a.intersection ? b.support-a.support || (b.record.salience??0)-(a.record.salience??0) : 0) ||
      rank(a.id)-rank(b.id));
  }
}

export function epistemicTargets(query, entries, canonical, present, casual) {
  const folded = foldName(query);
  const spellings = new Map();
  const hits = [];
  if (folded && present.size) for (const e of entries) {
    if (e.disabled || !e.name) continue;
    const key = foldName(e.name);
    const unsafe = new Set(list(e.ambiguous).map(foldName));
    for (const word of [key,...list(e.aliases).map(foldName)]) {
      if (!word) continue;
      const conflict = unsafe.has(word) || spellings.has(word) && spellings.get(word) !== key;
      spellings.set(word, conflict ? null : key);
      let i = folded.indexOf(word);
      while (i >= 0) {
        if (nameMentionAt(folded, word, i)) hits.push({ word, i, end:i+word.length });
        i = folded.indexOf(word, i+word.length);
      }
    }
  }
  const terms = new Map();
  for (const h of hits) {
    const key = spellings.get(h.word);
    if (!key || casual.has(key) || hits.some(b=>b.i<=h.i && b.end>=h.end && b.word!==h.word)) continue;
    const before = folded.slice(0,h.i).trimEnd();
    if (/(?:\b(?:ignore|exclude|except|not|without)|\b(?:do not|don't|never)\s+mention|别提|不提|不要提|不是|无关)$/iu.test(before)) continue;
    terms.set(key,[]);
  }
  if (terms.size) for (const [word,k] of spellings) terms.get(k)?.push(word);
  const keyOf = value => foldName(canonical(value));
  const mentions = (s, words) => words.some(word=>{
    for (let i=s.indexOf(word); i>=0; i=s.indexOf(word,i+word.length)) {
      if (nameMentionAt(s,word,i)) return true;
    }
    return false;
  });
  const match = (who, fact, event, row) => {
    if (!terms.size || !present.has(who)) return null;
    const foldedFact = foldName(fact);
    let fallback = null;
    for (const [target,forms] of terms) {
      if (target===who) continue;
      const declared = text(row?.target) || text(event?.gap?.target) || text(event?.target);
      if (declared && keyOf(declared)!==target) continue;
      if (declared || mentions(foldedFact,forms)) return { target, direct:true };
      if (!event || list(event.participants).some(n=>{
        const k=keyOf(n);
        return k && k!==who && k!==target && mentions(foldedFact,[foldName(n)]);
      })) continue;
      const principals = [event.subject,event.object].filter(v=>typeof v==='string').map(keyOf);
      if (principals.includes(target) || list(event.participants).some(n=>keyOf(n)===target) && mentions(foldName(event.title),forms)) {
        fallback = { target, direct:false };
      }
    }
    return fallback;
  };
  return { terms, match, keyOf, compatible };
}

export function epistemicBridges(events, targets, guards, people, known, maxFloor) {
  const named = [...targets.terms.keys()];
  const result = new Map();
  if (!named.length) return result;
  const eligible = new Map();
  for (const c of events) {
    if (!visible(c)) continue;
    for (const beat of c.beats ?? [c]) {
      if (!visible(beat) || beat.ambiguous || beat.gap?.resolved) continue;
      eligible.set(beat.id,{ id:c.id, beat });
    }
  }
  const focused = (who,target) => named.every(n=>n===who || n===target);
  for (const g of guards) {
    if (!g.target || !g.event || !people.has(g.whoKey)) continue;
    const parent = eligible.get(g.event.id);
    if (!parent || !compatible(g.card,parent.beat)) continue;
    if (!g.topicHit && !focused(g.whoKey,g.target)) continue;
    result.set(parent.id,{ beat:parent.beat, who:g.whoKey, target:g.target, guard:g.id });
    return result;
  }
  for (const {id,beat} of eligible.values()) {
    if (!beat.infoGap) continue;
    for (const who of people) {
      if (!named.some(n=>n!==who && focused(who,n))) continue;
      if (list(beat.awareness).some(r=>targets.keyOf(r.person ?? r.subject)===who)) continue;
      const name = list(beat.participants).find(n=>targets.keyOf(n)===who) ?? who;
      const gap = scopedGap(beat.infoGap,name);
      if (!gap) continue;
      for (const clause of gap.split('；')) {
        const proof = targets.match(who,clause,beat);
        if (!proof?.direct || known(who,maxFloor(beat),clause,beat)) continue;
        result.set(id,{ beat, who, target:proof.target });
        return result;
      }
    }
  }
  return result;
}

export function directTerms(query, cards) {
  const q = foldName(query);
  const hits = new Set();
  const df = new Map();
  let n = 0;
  for (const c of cards) {
    if (c.category !== 'events') continue;
    n++;
    let own;
    for (const cue of new Set((c.searchCues ?? []).map(foldName))) {
      if (cue.length < 2 || !q.includes(cue) || !(own ??= foldName([c.title, c.description, c.location].join(' '))).includes(cue)) continue;
      df.set(cue, (df.get(cue) ?? 0) + 1);
    }
  }
  for (const [k, count] of df) if (count <= Math.max(1, n * 0.05)) hits.add(k);
  return [...hits].sort((a,b) => b.length - a.length).filter((x,i,a) => !a.slice(0,i).some(t => t.includes(x))).slice(0,8);
}

function historyOf(t) {
  const history = list(t.history).slice();
  const origin = t.origin ?? t.immutable_anchor;
  const tick = origin?.tick ?? origin?.origin_tick;
  if (origin && tick != null && !history.some(h => h.tick === tick)) {
    history.push({ ...origin, tick, ref:origin.origin_ref ?? origin.id, body:origin.origin_text ?? origin.span });
  }
  return history;
}

function lexicalAnchors(body, target, actors) {
  let source = body.normalize('NFKC').toLowerCase();
  for (const n of actors) if (n.length >= 2) source = source.split(n).join('\n');
  const found = [];
  for (const segment of source.split(/[\p{P}\r\n]+/u)) {
    const s = segment.trim();
    if (s.length < 4) continue;
    for (let start=0; start <= s.length-4; start++) {
      if (!target.includes(s.slice(start,start+4))) continue;
      let end = start + 4;
      while (end < s.length && target.includes(s.slice(start,end+1))) end++;
      const hit = s.slice(start,end).trim();
      if (hit.length >= 4 && /\p{L}/u.test(hit)) found.push(hit);
      start = end - 1;
    }
  }
  return unique(found).sort((a,b) => b.length-a.length);
}

const lexicalCache = new Map();

function matchingAnchors(row,h,body,actors) {
  const target = row.body ??= proofBody(row.event);
  const terms = unique([...row.actors,...actors]);
  if (!(row.event.id && h.ref)) return lexicalAnchors(body,target,terms);
  const key = JSON.stringify([row.scope,row.event.id,h.ref]);
  const cached = lexicalCache.get(key);
  if (cached && cached.body===body && cached.target===target && cached.terms.length===terms.length &&
    cached.terms.every((a,i)=>a===terms[i])) return cached.anchors;
  const anchors = lexicalAnchors(body,target,terms);
  lexicalCache.set(key,{ body,target,terms,anchors });
  if (lexicalCache.size>512) lexicalCache.delete(lexicalCache.keys().next().value);
  return anchors;
}

function proofBody(c) {
  const quotes = [...list(c.keyDialogues),...list(c.focusDialogues)].map(q => text(q?.text ?? q));
  return [c.title,c.description,c.body,c.span,...quotes].filter(Boolean).join('\n').normalize('NFKC').toLowerCase();
}

function sourceProof(row, h, t, actors) {
  const e = row.event;
  if (!compatibleRevision(e,h) || e.claim && t.claim && e.claim !== t.claim) return null;
  const same = unique([h.ref,h.id,h.source_ref]).some(id => row.refs.has(id));
  const direct = !!h.anchor_ref && list(e.evidence).includes(h.anchor_ref);
  const body = text(h.body || h.span || h.origin_text);
  const exact = !!body && (body === e.span || body === e.description || body === e.body);
  if (!same && !row.ticks.has(h.tick)) return null;
  if (!same && !actors.some(a => row.actors.includes(a))) return null;
  const anchors = direct ? [h.anchor_ref] : exact ? [body] : matchingAnchors(row,h,body,actors);
  if (!same && !anchors.length) return null;
  return { row, anchors, rank:same ? 4 : direct ? 3 : exact ? 2 : 1 };
}

export function annotateProvenance(events, foldedThreads) {
  const parents = list(events).filter(e=>list(e?.beats).length);
  if (parents.length) {
    const children = list(events).flatMap(e=>list(e.beats).length ? e.beats : [e]);
    annotateProvenance(children,foldedThreads);
    for (const e of parents) {
      const proofs = e.beats.map(b=>b.provenance).filter(Boolean);
      e.provenance = { linked:proofs.some(p=>p.linked), explicit:proofs.some(p=>p.explicit),
        anchors:unique(proofs.flatMap(p=>p.anchors)), threads:unique(proofs.flatMap(p=>p.threads)),
        asymmetric:proofs.some(p=>p.asymmetric) };
    }
    return events;
  }
  const threads = list(foldedThreads).map(t=>t.record ?? t).filter(t => open(t) && identity(t));
  const byTick = new Map(), byRef = new Map(), byId = new Map(), seen = new Map(), names = new Map();
  const register = (index,key,row) => {
    let bucket = index.get(key);
    if (!bucket) index.set(key, bucket=[]);
    bucket.push(row);
  };
  const fold = n => {
    if (!names.has(n)) names.set(n,foldName(n));
    return names.get(n);
  };
  for (const event of list(events)) {
    if (!event) continue;
    const actors = unique(list(event.participants ?? event.actors).map(fold));
    const known = list(event.knownBy).map(fold);
    const gap = event.gap;
    const subject = fold(gap?.actor ?? gap?.who);
    const asymmetric = gap ? !!subject && !gap.resolved && known.length > 0 && !known.includes(subject) &&
      (!gap.claim || !event.claim || gap.claim === event.claim) :
      !!text(event.infoGap) || known.length > 0 && actors.some(a=>!known.includes(a));
    event.provenance = { linked:false, anchors:[], threads:[], asymmetric, explicit:false };
    if (!visible(event) || event.ambiguous || event.summaryTier === 'macro') continue;
    const refSet = new Set(refs(event));
    const ticks = new Set([...sourceFloors(event),...list(event.floors)].filter(n=>Number.isSafeInteger(n)&&n>=0));
    const row = { event, actors, refs:refSet, ticks, scope:scope(event) };
    if (list(event.thread_ids).length) {
      for (const id of event.thread_ids) register(byId,id,row);
      continue;
    }
    for (const tick of ticks) register(byTick,tick,row);
    for (const ref of refSet) register(byRef,ref,row);
  }
  const attach = (row,t,anchors,explicit=false) => {
    const p = row.event.provenance;
    p.linked = true;
    p.explicit ||= explicit;
    p.threads = unique([...p.threads,identity(t)]);
    p.anchors = unique([...p.anchors,...anchors]);
  };
  for (const t of threads) register(seen,identity(t),t);
  for (const t of threads) {
    if (seen.get(identity(t)).some(x=>x!==t && compatible(t,x))) continue;
    const bucket = scope(t), generation = epoch(t);
    if (!(generation>0)) continue;
    const actors = actorsOf(t);
    const match = r => r.scope===bucket && epoch(r.event)===generation && compatibleRevision(r.event,t);
    const history = historyOf(t);
    for (const row of byId.get(identity(t)) ?? []) {
      if (!match(row)) continue;
      const anchors = history.flatMap(h => sourceProof(row,h,t,actors)?.anchors ?? []);
      attach(row,t,anchors,true);
    }
    for (const h of history) {
      const candidates = new Set(byTick.get(h.tick));
      for (const id of [h.ref,h.id,h.source_ref]) {
        if (id) for (const row of byRef.get(id) ?? []) candidates.add(row);
      }
      const proofs = [];
      for (const row of candidates) {
        if (!match(row)) continue;
        const proof = sourceProof(row,h,t,actors);
        if (proof) proofs.push(proof);
      }
      if (!proofs.length) continue;
      const highest = Math.max(...proofs.map(p=>p.rank));
      const best = proofs.filter(p => p.rank === highest);
      if (best.length !== 1) continue;
      const {row,anchors} = best[0];
      attach(row,t,anchors,highest>=3);
    }
  }
  return events;
}

export function reunionAnchors(events,recent,{present,pending,remote,pairs,player,canonical,starred}) {
  const key=n=>foldName(canonical(n));
  const actors=beat=>unique([...list(beat.participants),...list(beat.actors)].map(key));
  const returning=new Set([...remote,...pending,...present]);
  returning.delete(player);
  for(const event of recent) {
    if (visible(event)) for(const actor of actors(event)) returning.delete(actor);
  }
  const links=new Map();
  if (!returning.size) return links;
  const joint=(a,b)=>pairs.some(p=>p.length===2 && p.map(key).includes(a) && p.map(key).includes(b));
  const companion=(a,b)=>a!==b && (b===player || present.has(b) || remote.has(a) && remote.has(b) && joint(a,b));
  const verified=q=>text(q?.text) && !/^[|>][-+0-9]*$/u.test(q.text.trim()) &&
    !q.revoked && q.verified!==false && (!q.status || ['active','verified','confirmed'].includes(q.status)) &&
    (q.verified===true || q.status==='verified' || q.source_ref || list(q.sourceRefs).some(r=>refKey(r)));
  const candidates=[];
  for (const card of events) {
    if (!visible(card)||card.ambiguous) continue;
    for (const beat of card.beats?.length?card.beats:[card]) {
      if (!visible(beat)||beat.ambiguous||beat.salience!=null && Number(beat.salience)<=2) continue;
      const cast=actors(beat);
      const returningCast=cast.filter(a=>returning.has(a)&&cast.some(b=>companion(a,b)));
      if (!returningCast.length) continue;
      const quotes=list(beat.keyDialogues).filter(verified);
      const linked=!!beat.provenance?.linked,star=!!starred(beat);
      const who=returningCast.filter(a=>linked || !scopedGap(beat.infoGap,canonical(a)) ||
        list(beat.knownBy).some(n=>key(n)===a) || quotes.some(q=>q.speaker && list(beat.knownBy).some(n=>key(n)===key(q.speaker))));
      if (!who.length) continue;
      const weight=Math.max((Number(beat.salience)||0)/5,(Number(beat.importance)||0)/10);
      if (weight<0.8 && !linked && !star && !quotes.length) continue;
      const support=cast.filter(b=>who.some(a=>companion(a,b))).length;
      candidates.push({card,beat,who,quotes,linked,star,weight,support});
    }
  }
  candidates.sort((a,b)=>Number(b.quotes.length>0)-Number(a.quotes.length>0) ||
    b.weight-a.weight || Number(b.star)-Number(a.star) || Number(b.linked)-Number(a.linked) ||
    b.support-a.support || b.beat.last-a.beat.last);
  const perActor=new Map();
  for (const row of candidates) for (const actor of row.who) {
    const selected=perActor.get(actor)??[];
    if (selected.length===2 || selected.some(r=>r.card.id===row.card.id)) continue;
    selected.push(row);
    perActor.set(actor,selected);
  }
  for (let i=0;i<2;i++) for (const actor of returning) {
    const hit=perActor.get(actor)?.[i];
    if (!hit) continue;
    const id=hit.card.id;
    if (!links.has(id)) links.set(id,{...hit,actors:[]});
    if (links.get(id).beat===hit.beat) links.get(id).actors.push(actor);
  }
  return links;
}

export function sceneBridges(expansion, events, people, loops, canonical, player, recent = []) {
  const threads = list(loops).map(l => l.record ?? l).filter(t => open(t) && identity(t));
  if (events.some(c=>!c.provenance)) annotateProvenance(events,threads);
  const prefixes = new Map();
  for (const c of events) for (const n of list(c.participants)) {
    const full = foldName(canonical(n));
    const first = foldName(String(n).split(/[·・]/u)[0]);
    if (first.length < 3 || first === full) continue;
    prefixes.set(first, prefixes.has(first) && prefixes.get(first) !== full ? null : full);
  }
  const resolved = new Map();
  const canon = n => {
    if (!n) return '';
    if (resolved.has(n)) return resolved.get(n);
    const k = foldName(canonical(n));
    const value = prefixes.has(k) ? prefixes.get(k) : k;
    resolved.set(n,value);
    return value;
  };
  const keys = a => unique(a.map(canon));
  const actorDF = new Map();
  const mapped = events.map(card => {
    const actors = keys(list(card.participants ?? card.actors));
    for (const a of actors) actorDF.set(a,(actorDF.get(a) ?? 0)+1);
    return {card,actors};
  });
  const playerKey = canon(player);
  const coactor = n => n !== playerKey && actorDF.has(n);
  const query = foldName(text(expansion.cleanQuery));
  const names = keys(list(expansion.dictEntityTerms)).filter(coactor);
  const named = unique([...names,...[...actorDF.keys()].filter(n=>n.length>=2 && query.includes(n) && coactor(n))]);
  const current = keys([...people]);
  const cast = unique([...named, ...keys(recent), ...current]).filter(coactor).slice(0,6);
  const bridges = new Map();
  const terms = [...list(expansion.dictEntityTerms),...list(expansion.direct)].map(canon);
  const targeted = list(expansion.ownerConceptPairs).length || list(expansion.explicitTitleRoots).length ||
    terms.some(n=>n!==canon(player) && !named.includes(n));
  if (!cast.length || !query || (targeted || query.length>64) && !named.length) return {cast,bridges};
  const index = new Map();
  for (const t of threads) {
    const actors = keys(list(t.participants ?? t.actors));
    if (actors.length < 2) continue;
    const key = identity(t);
    if (index.has(key)) index.set(key,null);
    else index.set(key,{t,actors});
  }
  for (const {card,actors} of mapped) {
    const p = card.provenance;
    if (!p?.linked || !visible(card)) continue;
    const support = p.threads.map(id=>index.get(id)).filter(x=>x && compatible(card,x.t));
    const shared = actors.filter(a => cast.includes(a) && support.some(x=>x.actors.includes(a)));
    if (!shared.length || named.length && !shared.some(n=>named.includes(n))) continue;
    const high = shared.filter(n=>actorDF.get(n)>Math.max(1,events.length*0.25));
    const known = keys(list(card.knownBy));
    const scoped = shared.some(n => {
      const alias = list(card.participants).find(a=>canon(a)===n) ?? n;
      const short = String(alias).split(/[·・]/u)[0];
      return !!scopedGap(card.infoGap,alias) || short!==alias && canon(short)===n && !!scopedGap(card.infoGap,short) ||
        card.gap && !card.gap.resolved && canon(card.gap.actor ?? card.gap.who)===n && p.asymmetric;
    });
    const blackout = high.length>0 && p.asymmetric && (scoped || shared.some(n=>known.length && !known.includes(n)));
    const priorOnly = !shared.some(n=>current.includes(n)||named.includes(n));
    const quotes = [...list(card.focusDialogues), ...list(card.keyDialogues)].map(q=>text(q?.text ?? q).normalize('NFKC').toLowerCase());
    const quoted = quotes.some(q=>p.anchors.some(a=>q.includes(a)));
    if (!p.explicit && !quoted && !(card.salience >= 4) && !(shared.length >= 2 && scoped) && !(named.length && blackout)) continue;
    if (priorOnly && !p.asymmetric && !p.explicit) continue;
    if (high.length===shared.length && shared.length<2 && !blackout && !p.explicit) continue;
    if (targeted && !blackout && !p.explicit) continue;
    bridges.set(card.id, {...p, blackout, quoted, count:shared.filter(n=>current.includes(n)||named.includes(n)).length, priorOnly});
  }
  return {cast,bridges};
}
