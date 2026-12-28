import { sha256,sha256Async } from './utils.js';
import {narrativeReading,narrativeReadingText} from './narrative-reading.js';
import { stripNonStoryRpgBlocks } from './memo2-summary.js';

const readingCache=new WeakMap(),projectionCache=new WeakMap(),verifiedText=new WeakMap(),recallProjections=new WeakSet();

// Only explicit source markup/menu syntax is excluded here. Natural-language
// refusals, unknown facts and quoted instructions can be narrative evidence.
function recallExcludedRanges(text){
  const ranges=[];
  const markup=text.replace(/(`+)[^\r\n]*?\1/g,match=>' '.repeat(match.length));
  for(const match of markup.matchAll(/<options\b[^>]*>[\s\S]*?(?:<\/options\s*>|$)/gi))ranges.push([match.index,match.index+match[0].length]);
  const items=[...markup.matchAll(/^[ \t]*\[Opt(\d+):[^\]\r\n]*\][^\r\n]*/gm)];
  // A lone option may be the player's actual selection. A generated menu has
  // multiple distinct choices; do not remove inline speech mentioning Opt1.
  if(new Set(items.map(m=>m[1])).size>=2)for(const match of items)ranges.push([match.index,match.index+match[0].length]);
  return ranges;
}

// A second, local-only search surface. The host binds each floor's frozen body;
// a model-supplied copy, bridge floor, or stale content hash is never accepted.
const sourceDigests=new WeakMap();
export async function prepareOriginalSource(source){
  const text=source.text;
  if(typeof text==='string')sourceDigests.set(source,{text,digest:await sha256Async(text)});
}
export function bindOriginalSource(record, category, sources) {
  const next = { ...record };
  delete next.originalSource;
  delete next.localSearchText;
  delete next.recallReadingConfig;
  if (category !== 'summaryView' || next.sourceRefs?.length !== 1) return next;
  const ref = next.sourceRefs[0];
  const matches = sources.filter(s => s.sourceId === ref.sourceId && s.fragmentId === ref.fragmentId);
  if (matches.length !== 1 || typeof matches[0].text !== 'string') return next;
  const text = matches[0].text;
  const verified=sourceDigests.get(matches[0]);
  if (ref.contentHash !== (verified?.text===text?verified.digest:sha256(text))) return next;
  next.originalSource = { sourceRef: { ...ref }, text };
  return next;
}

export function originalSourceText(record) {
  const original = record?.originalSource, ref = record?.sourceRefs?.[0];
  if (record?.category !== 'summaryView' || record.sourceRefs?.length !== 1 || typeof original?.text !== 'string' || !ref?.contentHash) return '';
  if (!['sourceId','fragmentId','version','swipeId','hash','contentHash'].every(k => (original.sourceRef?.[k] ?? null) === (ref[k] ?? null))) return '';
  // The text and expected digest are immutable strings; changing either (or
  // the source identity checked above) revokes this object-local validation.
  const verified=verifiedText.get(original);
  if(verified?.text!==original.text||verified?.hash!==ref.contentHash){
    if(sha256(original.text)!==ref.contentHash)return '';
    verifiedText.set(original,{text:original.text,hash:ref.contentHash});
  }
  if(typeof record.recallReadingConfig!=='string')return original.text;
  const prior=readingCache.get(original);
  const config=record.recallReadingConfig;
  if(prior?.raw===original.text&&prior.config===config)return prior.text;
  let text='';
  try{
    const reading=narrativeReading({text:original.text},config,{sourceIds:false,excludedRanges:recallExcludedRanges(original.text)});
    const includes=reading.stats?.ruleMatches?.filter(rule=>rule.kind==='include')??[];
    // The legacy preview may fall back to raw safe paragraphs to explain a
    // bad recipe. A sending consumer must never restore excluded material.
    if(!reading.stats?.fallback&&(!includes.length||includes.some(rule=>rule.matches>0)))text=narrativeReadingText(reading);
  }catch(error){if(error?.code!=='NARRATIVE_REGEX_INVALID')throw error;}
  readingCache.set(original,{raw:original.text,config,text});return text;
}

export function projectSourceForRecall(record,config=''){
  if(record?.category!=='summaryView'||!record.originalSource)return record;
  if(recallProjections.has(record)&&record.recallReadingConfig===config)return record;
  const prior=projectionCache.get(record);if(prior?.config===config)return prior.projected;
  const projected={...record,recallReadingConfig:config},text=originalSourceText(projected);
  projected.localSearchText=[record.searchText??record.text??record.description,text].filter(Boolean).join('\n');
  recallProjections.add(projected);
  projectionCache.set(record,{config,projected});return projected;
}

const generic = /^(什么|怎么|为什么|怎样|如何|哪个|这个|那个|是否|现在|之前|以前|当时|后来|继续|然后|一下|告诉|关于|他们|她们|究竟|到底|还是|发生|事情|有关|记得|知道|想起|记起|忆起|回想|怀念)$/u;
// Remove known people BEFORE CJK tokenization. Filtering whole names after
// tokenization leaves cross-boundary grams ("青和", "和苏") that can promote
// unrelated paragraphs merely containing the same two people. Identity search
// and full dossiers keep the original query; only source-detail matching uses
// this surface. No topic, object or story fact is inferred here.
export function sourceEvidenceQuery(query, names = []) {
  let text = String(query ?? '').toLocaleLowerCase();
  const ordered = [...new Set(names.filter(n => typeof n === 'string' && n.trim()).map(n => n.toLocaleLowerCase()))].sort((a,b) => b.length-a.length);
  for (const name of ordered) text = text.split(name).join(' ');
  return text;
}
export function evidenceTerms(record, tokens, extraNames = []) {
  const names = [...extraNames, ...(record.participants ?? []), ...(record.entities ?? []).filter(e => e.kind === '人物').flatMap(e => [e.name, ...(e.aliases ?? [])])].filter(n => typeof n === 'string');
  return [...new Set(tokens)].filter(t => t.length > 1 && !generic.test(t) && !names.some(n => n.toLocaleLowerCase().includes(t)));
}

// Paragraphs are indivisible: don't shorten away a refusal/condition to fit a
// budget. Adjacent paragraphs retain attribution/context. Packing may omit the
// entire quote, but it must never emit an unqualified prefix of it.
export function sourceRecallExcerpt(record, tokens, extraNames = [], { maxChars = 360 } = {}) {
  const rawText = originalSourceText(record);
  if (!rawText) return '';
  const text = stripNonStoryRpgBlocks(rawText, { stripBilingual: true });
  if (!text) return '';
  const brief = [record.description, record.recallSummary].filter(Boolean).join('\n').toLocaleLowerCase();
  const terms = evidenceTerms(record, tokens, extraNames);
  if (!terms.length) return '';
  const paragraphs = text.match(/[^\r\n]+(?:\r?\n+|$)/g) ?? [text];
  const ranked = paragraphs.map((value, index) => ({ index, hits: terms.filter(t => value.toLocaleLowerCase().includes(t)).length }))
    .filter(p => p.hits).sort((a, b) => b.hits - a.hits || a.index - b.index);
  if (!ranked.length) return '';
  const index = ranked[0].index;
  // Require multi-char explicit restriction/negation phrases so single-char 不|未
  // can never drag 15-25 unrelated paragraphs into a multi-KB excerpt.
  const guard=/不是|没有|并未|尚未|无权|拒绝|禁止|取消|撤回|改为|改期|收回|归还|交还|放回|只有|仅限|只限|前提|条件|允许|许可|才(?:能|可|知道|得知)|获知|知情|\b(?:not|never|only|unless|until|revoked|cancelled|canceled)\b/iu;
  const included=new Set([index]);
  if(index+1<paragraphs.length && paragraphs[index].length + paragraphs[index+1].length <= maxChars) included.add(index+1);
  for(const p of ranked.slice(1,4)){
    if(included.size>=3)break;
    if(guard.test(paragraphs[p.index]))included.add(p.index);
  }
  const indices=[...included].sort((a,b)=>a-b);
  let excerpt=indices.map((n,i)=>(i&&n>indices[i-1]+1?'\n':'')+paragraphs[n].trim()).join('\n').trim();
  if(excerpt.length>maxChars)excerpt=`${excerpt.slice(0,maxChars).trimEnd()}…`;
  return brief.replace(/\s+/gu,'').includes(excerpt.toLocaleLowerCase().replace(/\s+/gu,'')) ? '' : excerpt;
}

export function sourceQuote(record, excerpt, {injection=false} = {}) {
  return `${injection?'原文摘录：':`原文依据（第 ${record.floorIndex} 楼，摘录）：`}\n${excerpt.trim().split(/\r?\n/).map(line=>line?`> ${line}`:'').join('\n')}`;
}
