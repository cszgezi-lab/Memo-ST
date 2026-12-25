import { clone, isPlainObject } from './utils.js';
import { MEMO2_SUMMARY_SYSTEM_PROMPT } from './memo2-summary.js';

export const SUMMARY_MODULE_NAMES = Object.freeze({
  events: '事件',
  awarenessChanges: '知情',
  entityFactChanges: '人物与事实',
  relationshipChanges: '关系',
  personaChanges: '人设变化',
  commitmentChanges: '约定',
  performanceHints: '演绎参考',
  summaryView: '楼层摘要',
  conflicts: '冲突与疑点',
});

export const SUMMARY_PRESET_RULES = Object.freeze({});

export function defaultSummaryPreset() {
  return {
    id: 'default',
    name: '推荐 · Memo 2.0 固定 YAML 记忆',
    instructions: MEMO2_SUMMARY_SYSTEM_PROMPT,
    memo2Instructions: MEMO2_SUMMARY_SYSTEM_PROMPT,
    rules: {},
  };
}

export function validateSummaryPreset(value) {
  if (!isPlainObject(value) || Object.keys(value).some(k => !['id', 'name', 'instructions', 'memo2Instructions', 'rules', 'armor'].includes(k))) {
    throw new Error('总结预设格式不正确');
  }
  const out = clone(value);
  delete out.armor;
  if (typeof out.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(out.id)) throw new Error('预设编号无效');
  if (typeof out.name !== 'string' || !out.name.trim() || out.name.length > 80) throw new Error('请填写 1–80 字的预设名称');
  if (out.memo2Instructions !== undefined && (typeof out.memo2Instructions !== 'string' || out.memo2Instructions.length > 24000)) {
    throw new Error('Memo 2.0 YAML 提示词格式或长度无效');
  }
  if (out.instructions !== undefined && (typeof out.instructions !== 'string' || out.instructions.length > 24000)) {
    throw new Error('总提示词长度无效，最多 24000 字');
  }
  const effectivePrompt = (typeof out.memo2Instructions === 'string' && out.memo2Instructions.trim())
    ? out.memo2Instructions
    : MEMO2_SUMMARY_SYSTEM_PROMPT;
  out.memo2Instructions = out.memo2Instructions ?? MEMO2_SUMMARY_SYSTEM_PROMPT;
  if (!out.instructions || !out.instructions.trim()) out.instructions = effectivePrompt;
  if (out.rules === undefined) out.rules = {};
  if (!isPlainObject(out.rules) || Object.values(out.rules).some(v => typeof v !== 'string' || v.length > 16000)) {
    throw new Error('预设规则格式不正确');
  }
  if (JSON.stringify(out).length > 96000) throw new Error('预设总长度超过 96000 字');
  return out;
}

export function readSummaryPresets(text = '') {
  if (!text) return { version: 1, activeId: 'default', items: [defaultSummaryPreset()] };
  if (typeof text !== 'string' || text.length > 600000) throw new Error('预设库过大');
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('预设文件不是有效 JSON'); }
  if (!isPlainObject(data) || data.version !== 1 || Object.keys(data).some(k => !['version', 'activeId', 'items'].includes(k)) || !Array.isArray(data.items) || !data.items.length || data.items.length > 12) {
    throw new Error('预设库格式不正确，最多保存 12 份');
  }
  const items = data.items.map(validateSummaryPreset);
  if (new Set(items.map(p => p.id)).size !== items.length || !items.some(p => p.id === data.activeId)) {
    throw new Error('预设编号重复或启用项不存在');
  }
  return { version: 1, activeId: data.activeId, items };
}

export function activeSummaryPreset(text = '') {
  const library = readSummaryPresets(text);
  const preset = library.items.find(p => p.id === library.activeId);
  // In Memo 2.0 only memo2Instructions drives summarization. Returning null
  // whenever memo2Instructions matches the built-in default keeps rulesVersion
  // and in-flight checkpoint bindings 100% stable across old saved libraries.
  const memo2Same = (preset.memo2Instructions ?? MEMO2_SUMMARY_SYSTEM_PROMPT) === MEMO2_SUMMARY_SYSTEM_PROMPT;
  return memo2Same ? null : preset;
}

export function freezeSummaryRules(recordingRules, presets = '', narrativeExtraction = '', { currentOnly = false } = {}) {
  const summaryPreset = activeSummaryPreset(presets);
  return summaryPreset || narrativeExtraction || currentOnly
    ? {
      recordingRules,
      ...(currentOnly ? { summaryCurrentOnly: true } : {}),
      ...(summaryPreset ? { summaryPreset } : {}),
      ...(narrativeExtraction ? { narrativeExtraction } : {}),
    }
    : recordingRules;
}

export function summaryPresetFromRules(rules) {
  return isPlainObject(rules) && Object.hasOwn(rules, 'summaryPreset') ? validateSummaryPreset(rules.summaryPreset) : null;
}

export function applySummaryPreset(contract, _preset) {
  return clone(contract);
}

export function summaryPresetPreview(preset) {
  const checked = validateSummaryPreset(preset);
  return {
    format: 'memo2-yaml-v2',
    system: checked.memo2Instructions || MEMO2_SUMMARY_SYSTEM_PROMPT,
  };
}
