import { parseCompleteMemo2Yaml, parseFloorSpan } from './memo2-yaml.js';
import { memo2ResponseContent } from './summary-armor.js';
import { repairFields } from './v4-ingest.js';

const section = /^(事件更新|更新事件|已有事件更新|eventUpdates|新增事件|事件|事件记录|events|小总结|场景小总结|分段小总结|microSummaries|sceneSummaries|人物更新|人物变化|角色更新|人物档案更新|characterUpdates|关系演变|人物关系演变|relationshipShifts|长期伏笔|未了事项|伏笔与约定|长期线索|longThreads|新别称|别称|称呼映射|newAliases|DIY|diy|自定义字段|diyUpdates)\s*[:：]/u;
const field = /^(\s*(?:-\s+)?)([\p{L}_]{1,28})\s*[:：]\s*(.*)$/u;
const floorField = /^[ \t]+(?:依据楼层|楼层|来源楼层|依据|floors):[ \t]*(?:[^\n]+|(?:\n[ \t]+-[ \t]+[^\n]+)+)$/mu;
const placeholderRow = /^[ \t]*(?:-\s*)?(?:无|暂无|无新增|无变化|无新别称|空|\[\]|\{\})[ \t]*$/u;
const optionalTrailingSection = /^(?:人物更新|人物变化|角色更新|人物档案更新|characterUpdates|关系演变|人物关系演变|relationshipShifts|长期伏笔|未了事项|伏笔与约定|长期线索|longThreads|新别称|别称|称呼映射|newAliases|DIY|diy|自定义字段|diyUpdates):\s*$/u;

function cleanLines(text) {
  let literalDepth = null;
  const normalized = text.replace(/^\uFEFF/u, '').replace(/\r\n?/g, '\n')
    .replace(/^[ \t]*(?:\x60{3,}|~{3,})\s*(?:ya?ml)?[ \t]*$/gim, '')
    .split('\n').map(line => {
      line = line.replace(/^\t+/u, tabs => '  '.repeat(tabs.length));
      const indent = line.search(/\S/u);
      if (literalDepth !== null && (indent < 0 || indent > literalDepth)) return line;
      literalDepth = null;
      if (placeholderRow.test(line)) return '';
      const match = field.exec(line);
      if (!match) return line;
      const [, prefix, name, raw] = match;
      let value = raw.trimEnd();
      if (/^[|>][+-]?$/.test(value)) literalDepth = prefix.length;
      if (/^["']/.test(value) && !value.endsWith(value[0]) && /[。！？.!?]$/u.test(value)) value += value[0];
      if (!/^(?:经过|原话|标题|内容|心迹)$/u.test(name) && /^\[[^[\]{}'"]+$/u.test(value) && !/[,，、-]$/u.test(value)) value += ']';
      return prefix + name + ':' + (value ? ' ' + value : '');
    });
  const compact = [];
  for (const line of normalized) {
    if (!line.trim()) continue;
    if (compact.length && section.test(compact.at(-1)) && /^[^:\n]+:\s*$/u.test(compact.at(-1)) && section.test(line)) {
      compact.pop();
    }
    compact.push(line);
  }
  while (compact.length > 1 && optionalTrailingSection.test(compact.at(-1))) compact.pop();
  return compact.join('\n').trim();
}

function recoverBlocks(text, evidence) {
  const accepted = [];
  const validFloors = new Set(evidence.map(source => source.index));
  let header, row, depth, finalDropped = false;

  function flush(final) {
    if (!row) return;
    let body = row.join('\n').trimEnd();
    row = null;
    if (/^(?:新别称|别称|称呼映射|newAliases):$/u.test(header)) {
      const lines = body.split('\n');
      if (final && lines.length && !/[\]"']\s*$/u.test(lines.at(-1)) && !/^\s+[^:：\s][^:：\r\n]*:\s*\S/u.test(lines.at(-1))) {
        lines.pop();
        finalDropped = true;
      }
      const aliases = lines.filter(line => /^\s+[^:：\s][^:：\r\n]*:\s*\S/u.test(line));
      if (aliases.length) accepted.push('新别称:\n' + aliases.join('\n'));
      return;
    }
    const proof = floorField.exec(body);
    if (final && (!proof || proof.index + proof[0].length !== body.length)) {
      finalDropped = true;
      return;
    }
    if (!proof && evidence.length === 1 && !final) body += '\n' + ' '.repeat(depth + 2) + '依据楼层: ' + evidence[0].index;
    const block = header + '\n' + body;
    try {
      const parsed = parseCompleteMemo2Yaml(block);
      const records = Object.values(parsed).filter(Array.isArray).flat();
      if (!records.length) {
        if (final) finalDropped = true;
        return;
      }
      for (const record of records) {
        const floors = parseFloorSpan(record.floors);
        if (!floors.length || floors.some(index => !validFloors.has(index))) {
          if (final) finalDropped = true;
          return;
        }
      }
      accepted.push(block);
    } catch (error) {
      if (final) finalDropped = true;
      if (error.code !== 'MODEL_OUTPUT_TRUNCATED') throw error;
    }
  }

  for (const line of text.split('\n')) {
    if (section.test(line)) {
      flush(false);
      header = line.split(/[:：]/u)[0].trim() + ':';
      depth = null;
      if (/^(?:新别称|别称|称呼映射|newAliases):$/u.test(header)) row = [];
    } else if (header && /^\s*-\s/u.test(line) && (depth === null || line.indexOf('-') <= depth)) {
      flush(false);
      depth = line.indexOf('-');
      row = [line];
    } else if (row) row.push(line);
  }
  flush(true);
  return { text: accepted.join('\n'), finalDropped: finalDropped || !accepted.length };
}

export function recoverSummary(answer, evidence = []) {
  const choice = answer?.choices?.[0];
  const truncated = /^(?:length|max_tokens|max_output_tokens)$/i.test(choice?.finish_reason);
  const envelope = truncated ? { ...answer, choices: [{ ...choice, finish_reason: null }] } : answer;
  const raw = memo2ResponseContent(envelope);
  const cleaned = cleanLines(raw);
  let parsed, salvaged = false, finalDropped = false;
  const lastLine = cleaned.split('\n').at(-1)?.trim() ?? '';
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
    const recovered = recoverBlocks(cleaned, evidence);
    parsed = parseCompleteMemo2Yaml(recovered.text);
    salvaged = true;
    finalDropped = recovered.finalDropped;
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
  const trulyPartial = salvaged && (truncated || dangling || finalDropped);
  const maxSaved = saved.size ? Math.max(...saved) : -1;
  let partial = null;
  if (trulyPartial) {
    const savedFloors = maxSaved >= 0
      ? evidence.map(row => row.index).filter(index => index <= maxSaved)
      : evidence.map(row => row.index).filter(index => saved.has(index));
    const missingFloors = maxSaved >= 0
      ? evidence.map(row => row.index).filter(index => index > maxSaved)
      : evidence.map(row => row.index).filter(index => !saved.has(index));
    if (missingFloors.length) partial = { savedFloors, missingFloors };
  }
  return {
    parsed: repairFields(parsed, evidence),
    repairedOrSalvaged: salvaged || cleaned !== raw.trim(),
    partial,
  };
}
