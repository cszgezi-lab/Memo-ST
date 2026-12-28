import { parseCompleteMemo2Yaml, parseFloorSpan } from './memo2-yaml.js';
import { memo2ResponseContent } from './summary-armor.js';
import { repairFields } from './v4-ingest.js';

const section = /^(事件更新|新增事件|人物更新|关系演变|长期伏笔|新别称|DIY):/u;
const field = /^(\s*(?:-\s+)?)([\p{L}_]{1,28})\s*[:：]\s*(.*)$/u;
const floorField = /^[ \t]+(?:依据楼层|楼层|来源楼层|依据|floors):[ \t]*(?:[^\n]+|(?:\n[ \t]+-[ \t]+[^\n]+)+)$/mu;

function cleanLines(text) {
  let literalDepth = null;
  return text.replace(/^\uFEFF/u, '').replace(/\r\n?/g, '\n')
    .replace(/^[ \t]*(?:\x60{3,}|~{3,})\s*(?:ya?ml)?[ \t]*$/gim, '')
    .split('\n').map(line => {
      line = line.replace(/^\t+/u, tabs => '  '.repeat(tabs.length));
      const indent = line.search(/\S/u);
      if (literalDepth !== null && (indent < 0 || indent > literalDepth)) return line;
      literalDepth = null;
      const match = field.exec(line);
      if (!match) return line;
      const [, prefix, name, raw] = match;
      let value = raw.trimEnd();
      if (/^[|>][+-]?$/.test(value)) literalDepth = prefix.length;
      if (/^["']/.test(value) && !value.endsWith(value[0]) && /[。！？.!?]$/u.test(value)) value += value[0];
      if (!/^(?:经过|原话|标题|内容|心迹)$/u.test(name) && /^\[[^[\]{}'"]+$/u.test(value) && !/[,，、-]$/u.test(value)) value += ']';
      return prefix + name + ':' + (value ? ' ' + value : '');
    }).join('\n').trim();
}

function recoverBlocks(text, evidence) {
  const accepted = [];
  const validFloors = new Set(evidence.map(source => source.index));
  let header, row, depth;

  function flush(final) {
    if (!row) return;
    let body = row.join('\n').trimEnd();
    row = null;
    if (header === '新别称:') {
      const lines = body.split('\n');
      if (final && !/[\]"']\s*$/u.test(lines.at(-1))) lines.pop();
      const aliases = lines.filter(line => /^\s+[^:：\s][^:：\r\n]*:\s*\S/u.test(line));
      if (aliases.length) accepted.push(header + '\n' + aliases.join('\n'));
      return;
    }
    const proof = floorField.exec(body);
    if (final && (!proof || proof.index + proof[0].length !== body.length)) return;
    if (!proof && evidence.length === 1 && !final) body += '\n' + ' '.repeat(depth + 2) + '依据楼层: ' + evidence[0].index;
    const block = header + '\n' + body;
    try {
      const parsed = parseCompleteMemo2Yaml(block);
      const records = Object.values(parsed).filter(Array.isArray).flat();
      if (!records.length) return;
      for (const record of records) {
        const floors = parseFloorSpan(record.floors);
        if (!floors.length || floors.some(index => !validFloors.has(index))) return;
      }
      accepted.push(block);
    } catch (error) {
      if (error.code !== 'MODEL_OUTPUT_TRUNCATED') throw error;
    }
  }

  for (const line of text.split('\n')) {
    if (section.test(line)) {
      flush(false);
      header = line.split(':')[0] + ':';
      depth = null;
      if (header === '新别称:') row = [];
    } else if (header && /^\s*-\s/u.test(line) && (depth === null || line.indexOf('-') <= depth)) {
      flush(false);
      depth = line.indexOf('-');
      row = [line];
    } else if (row) row.push(line);
  }
  flush(true);
  return accepted.join('\n');
}

export function recoverSummary(answer, evidence = []) {
  const choice = answer?.choices?.[0];
  const truncated = /^(?:length|max_tokens|max_output_tokens)$/i.test(choice?.finish_reason);
  const envelope = truncated ? { ...answer, choices: [{ ...choice, finish_reason: null }] } : answer;
  const raw = memo2ResponseContent(envelope);
  const cleaned = cleanLines(raw);
  let parsed, salvaged = false;
  const lastLine = cleaned.split('\n').at(-1).trim();
  const tail = lastLine.replace(/^[^:]*:\s*/u, '');
  const dangling = /^(?:“[^”]*|「[^」]*|『[^』]*|\[[^\]]*|\{[^}]*)$/u.test(tail)
    || /(?:[，、,:]|[|>][-+]?)$/u.test(lastLine);
  if (!truncated && !dangling) {
    try {
      parsed = parseCompleteMemo2Yaml(cleaned);
    } catch (error) {
      if (error.code !== 'MODEL_OUTPUT_TRUNCATED') throw error;
    }
  }
  if (!parsed) {
    parsed = parseCompleteMemo2Yaml(recoverBlocks(cleaned, evidence));
    salvaged = true;
  }
  const saved = new Set();
  for (const rows of Object.values(parsed)) {
    if (!Array.isArray(rows)) continue;
    for (const record of rows) {
      if (!record || typeof record !== 'object') continue;
      if (!record.floors && evidence.length === 1) record.floors = String(evidence[0].index);
      for (const floor of parseFloorSpan(record.floors)) saved.add(floor);
    }
  }
  return {
    parsed: repairFields(parsed, evidence),
    repairedOrSalvaged: salvaged || cleaned !== raw.trim(),
    partial: salvaged ? {
      savedFloors: evidence.map(row => row.index).filter(index => saved.has(index)),
      missingFloors: evidence.map(row => row.index).filter(index => !saved.has(index))
    } : null
  };
}

