import { esc } from '../src/product-settings-ui.js';

export { esc };

export const SILHOUETTE_FEMALE = `
  <svg viewBox="0 0 120 150" preserveAspectRatio="xMidYMax meet" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="memoSf" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="rgba(220,238,255,0.34)"/>
        <stop offset="70%" stop-color="rgba(180,210,240,0.14)"/>
        <stop offset="100%" stop-color="rgba(160,196,232,0.03)"/>
      </linearGradient>
    </defs>
    <path d="M18 152 C21 112 34 94 52 90 L52 80 C46 77 41 72 39 66 C36 72 31 74 27 72 C32 63 34 52 35 40 C37 22 47 12 60 12 C73 12 83 22 85 40 C86 52 88 63 93 72 C89 74 84 72 81 66 C79 72 74 77 68 80 L68 90 C86 94 99 112 102 152" fill="url(#memoSf)" stroke="rgba(216,236,255,0.38)" stroke-width="0.95"/>
  </svg>`;

export const SILHOUETTE_MALE = `
  <svg viewBox="0 0 120 150" preserveAspectRatio="xMidYMax meet" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="memoSm" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="rgba(220,238,255,0.32)"/>
        <stop offset="70%" stop-color="rgba(180,210,240,0.13)"/>
        <stop offset="100%" stop-color="rgba(160,196,232,0.03)"/>
      </linearGradient>
    </defs>
    <path d="M12 152 C15 106 31 88 51 84 L51 73 C44 68 39 57 39 44 C39 26 47 14 60 14 C73 14 81 26 81 44 C81 57 76 68 69 73 L69 84 C89 88 105 106 108 152" fill="url(#memoSm)" stroke="rgba(216,236,255,0.38)" stroke-width="0.95"/>
  </svg>`;

export const ORBITAL_SVG = `
  <svg class="orbital-svg" viewBox="0 0 200 200" fill="none">
    <circle cx="100" cy="100" r="82" stroke="#b8e8f8" stroke-width="0.9" stroke-dasharray="4 5"/>
    <circle cx="100" cy="100" r="56" stroke="#b8e8f8" stroke-width="0.8"/>
    <line x1="8" y1="100" x2="192" y2="100" stroke="#b8e8f8" stroke-width="0.6"/>
    <line x1="100" y1="8" x2="100" y2="192" stroke="#b8e8f8" stroke-width="0.6"/>
  </svg>`;

export const CAST_OPTIONS = [
  { label: '主角', role: 'lead' },
  { label: '重要', role: 'core' },
  { label: '配角', role: 'support' },
  { label: '客串', role: 'guest' },
  { label: '龙套', role: 'mob' },
  { label: '玩家', role: 'player' },
  { label: '自动', role: 'unknown' },
];

export const REL_PRESETS = ['恋人', '挚友', '伙伴', '朋友', '师徒', '敌人'];

export const cleanText = value => String(value ?? '').replace(/\s+/g, ' ').trim();

export const clipText = (value, max = 160) => {
  const text = cleanText(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

export function cleanAttrValue(value) {
  return cleanText(value)
    .replace(/^内容\s*[:：]\s*/u, '')
    .replace(/\s*kind\s*[:：]\s*\S+\s*$/iu, '')
    .trim();
}

export function shortRelTag(stage) {
  const s = String(stage || '');
  const rules = [
    [/未婚妻|未婚夫|婚约/, '未婚妻'],
    [/夫妻|正妻|伴侣|老婆|老公/, '伴侣'],
    [/恋人|女友|男友|情愫|暧昧|暗恋|偏爱/, '恋人'],
    [/表妹|表哥|表兄|兄妹|姐弟|父|母|外公|爷爷|家人|亲人|养父/, '亲人'],
    [/师徒|师父|徒弟|老师|导师|弟子/, '师徒'],
    [/挚友|死党|闺蜜/, '挚友'],
    [/损友|同窗|同桌|同学|学妹|学姐|学长/, '同窗'],
    [/敌|死敌|仇|杀|刺杀|对立|交恶|反目/, '敌对'],
    [/搭档|战友|盟友|同盟|伙伴|联手/, '搭档'],
    [/下属|部下|手下|护卫|侍女|仆/, '下属'],
    [/上司|主子|家主|长辈|前辈/, '长辈'],
    [/交易|合作|线人|情报|雇/, '合作'],
    [/朋友|熟人|交好/, '朋友'],
  ];
  for (const [re, tag] of rules) if (re.test(s)) return tag;
  return '关系';
}

export function relTone(label) {
  if (['恋人', '挚友', '伴侣', '未婚妻'].includes(label)) return 'warm';
  if (['敌人', '宿敌', '敌对'].includes(label)) return 'rose';
  return '';
}

export function castShortLabel(casting) {
  if (casting?.playerControlled) return '玩家';
  const role = casting?.role || 'unknown';
  return ({ lead: '主角', core: '重要', support: '配角', guest: '客串', mob: '龙套' })[role] || '配角';
}

export function formatUnits(num) {
  const n = Number(num) || 0;
  return n >= 1000 ? `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k` : String(Math.round(n));
}

export function dialTileHTML({ label, key, value, min = 0, max = 99999, step = 1 }) {
  return `
    <div class="dial-tile" data-dial-wrap="${esc(key)}">
      <span class="dial-lbl">${esc(label)}</span>
      <div class="dial-ctrl">
        <button type="button" class="dial-step" data-dial-step="${esc(key)}" data-delta="-${step}" data-min="${min}" data-max="${max}">−</button>
        <input class="dial-num" type="number" data-dial-input="${esc(key)}" data-min="${min}" data-max="${max}" value="${esc(value)}" />
        <button type="button" class="dial-step" data-dial-step="${esc(key)}" data-delta="${step}" data-min="${min}" data-max="${max}">+</button>
      </div>
    </div>`;
}

export function foldCardHTML({ key, num, title, meta = '', open = false, body = '' }) {
  return `
    <div class="fold-card ${open ? 'open' : ''}" data-fold-card="${esc(key)}">
      <div class="fold-head" data-fold-toggle="${esc(key)}">
        <div class="entry-left"><span class="entry-num">${esc(num)}</span><strong>${esc(title)}</strong></div>
        <div class="entry-right">
          ${meta && !open ? `<span>${esc(meta)}</span>` : ''}
          <span class="fold-pill">${open ? '收起' : '展开'}</span>
        </div>
      </div>
      ${open ? `<div class="fold-body">${body}</div>` : ''}
    </div>`;
}

export function pagerHTML({ page, totalPages, totalItems, scope }) {
  if (totalPages <= 1) return '';
  return `
    <div class="pager-bar">
      <button type="button" class="rpg-btn sm" data-pager-scope="${esc(scope)}" data-pager-dir="-1" ${page <= 1 ? 'disabled' : ''}>上一页</button>
      <span style="font-size:11px;color:#8fa3bc">${page} / ${totalPages} 页（共 ${totalItems} 条）</span>
      <button type="button" class="rpg-btn sm" data-pager-scope="${esc(scope)}" data-pager-dir="1" ${page >= totalPages ? 'disabled' : ''}>下一页</button>
    </div>`;
}

export function promptDialog({ documentRef, host, title, defaultValue = '', placeholder = '' }) {
  if (!documentRef?.createElement || !documentRef?.body) {
    return Promise.resolve(typeof host?.prompt === 'function' ? host.prompt(title, defaultValue) : null);
  }
  return new Promise(resolve => {
    const prev = documentRef.activeElement;
    const dialog = documentRef.createElement('dialog');
    dialog.className = 'memo-confirm';
    dialog.setAttribute('aria-label', title || '输入内容');
    dialog.innerHTML = `
      <p style="margin-bottom:10px;font-weight:600;color:#eef7ff">${esc(title || '请输入')}</p>
      <input type="text" data-prompt-input value="${esc(defaultValue)}" placeholder="${esc(placeholder)}" style="width:100%;margin-bottom:14px;padding:8px 10px;border-radius:8px;border:1px solid rgba(142,230,248,.42);background:rgba(10,16,26,.78);color:#eef7ff;font:inherit;font-size:13px;outline:none" />
      <div>
        <button type="button" data-prompt-cancel>取消</button>
        <button type="button" data-prompt-ok>确定</button>
      </div>`;
    const input = dialog.querySelector('[data-prompt-input]');
    let settled = false;
    const finish = val => {
      if (settled) return;
      settled = true;
      dialog.remove();
      if (prev?.isConnected) prev.focus?.({ preventScroll: true });
      resolve(val);
    };
    dialog.querySelector('[data-prompt-cancel]').addEventListener('click', () => finish(null));
    dialog.querySelector('[data-prompt-ok]').addEventListener('click', () => finish(input.value));
    input.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); finish(input.value); }
      if (ev.key === 'Escape') { ev.preventDefault(); finish(null); }
    });
    dialog.addEventListener('cancel', ev => { ev.preventDefault(); finish(null); });
    try {
      documentRef.body.appendChild(dialog);
      dialog.showModal();
      input.focus();
      input.select();
    } catch {
      dialog.remove();
      resolve(typeof host?.prompt === 'function' ? host.prompt(title, defaultValue) : null);
    }
  });
}
