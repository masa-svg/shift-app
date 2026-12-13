/* 共通処理: API・画面枠・ルーター・モーダル・通知 */
'use strict';
const App = window.App = {
  month: null, user: null, master: null, views: {}, cur: null,
};

/* ---------- util ---------- */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const yen = (n) => (n == null ? '－' : '¥' + Math.round(n).toLocaleString('ja-JP'));
const num = (n) => (n == null ? '－' : Number(n).toLocaleString('ja-JP'));
const ymLabel = (m) => { const [y, mo] = m.split('-'); return `${y}年${Number(mo)}月`; };
const DOW = ['日', '月', '火', '水', '木', '金', '土'];
function h(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }

const ICONS = {
  camera: '<path d="M9 2 7.17 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-3.17L15 2zm3 15a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-1.8a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z"/>',
  dash: '<path d="M3 13h8V3H3zm10 8h8V11h-8zM3 21h8v-6H3zm10-18v6h8V3z"/>',
  shift: '<path d="M7 2v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2V2h-2v2H9V2zm-2 8h14v10H5z"/>',
  users: '<path d="M16 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm-8 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm0 2c-2.7 0-8 1.3-8 4v3h16v-3c0-2.7-5.3-4-8-4zm8 0c-.3 0-.7 0-1.1.1 1.2.9 2.1 2.1 2.1 3.9v3h7v-3c0-2.7-5.3-4-8-4z"/>',
  center: '<path d="M12 3 2 8v2h20V8zM4 12v6H3v3h18v-3h-1v-6h-3v6h-2v-6h-2v6h-2v-6H9v6H7v-6z"/>',
  off: '<path d="M19 4h-1V2h-2v2H8V2H6v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 16H5V9h14zM9.3 18.7 12 16l2.7 2.7 1-1L13 15l2.7-2.7-1-1L12 14l-2.7-2.7-1 1L11 15l-2.7 2.7z"/>',
  truck: '<path d="M3 5h11v9h1.5l1-4H20l2 4v3h-2a2.5 2.5 0 0 1-5 0H9a2.5 2.5 0 0 1-5 0H3zm14.5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2zm-11 0a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM17 11l-.5 2H20l-1-2z"/>',
  yen: '<path d="M7 3h2.4L12 8.2 14.6 3H17l-3.4 6H17v2h-4v1.5h4v2h-4V20h-2v-5.5H7v-2h4V11H7V9h3.4z"/>',
  gear: '<path d="M19.4 13a7.6 7.6 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.4 7.4 0 0 0-1.7-1L15 3h-4l-.4 2.9a7.4 7.4 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.6 7.6 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1a7.4 7.4 0 0 0 1.7 1L11 21h4l.4-2.9a7.4 7.4 0 0 0 1.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"/>',
  lock: '<path d="M6 10V8a6 6 0 1 1 12 0v2h1v12H5V10zm2 0h8V8a4 4 0 1 0-8 0z"/>',
  unlock: '<path d="M8 10V8a4 4 0 0 1 7.7-1.5l1.9-.8A6 6 0 0 0 6 8v2H5v12h14V10z"/>',
  magic: '<path d="M7.5 5.6 10 7 8.6 4.5 10 2 7.5 3.4 5 2l1.4 2.5L5 7zm12 9.8L17 14l1.4 2.5L17 19l2.5-1.4L22 19l-1.4-2.5L22 14zM22 2l-2.5 1.4L17 2l1.4 2.5L17 7l2.5-1.4L22 7l-1.4-2.5zm-7.6 5.3a1 1 0 0 0-1.4 0L1.3 19a1 1 0 0 0 0 1.4l2.3 2.3a1 1 0 0 0 1.4 0L16.7 11a1 1 0 0 0 0-1.4zm-1.1 5.5-2.1-2.1 2.4-2.4 2.1 2.1z"/>',
  dl: '<path d="M5 20h14v-2H5zm7-3 6-6-1.4-1.4L13 13.2V3h-2v10.2L7.4 9.6 6 11z"/>',
  warn: '<path d="M1 21h22L12 2zm12-3h-2v-2h2zm0-4h-2v-4h2z"/>',
  check: '<path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/>',
  info: '<path d="M11 7h2v2h-2zm0 4h2v6h-2zm1-9a10 10 0 1 0 0 20 10 10 0 0 0 0-20z"/>',
  menu: '<path d="M3 6h18v2H3zm0 5h18v2H3zm0 5h18v2H3z"/>',
  left: '<path d="M15.4 7.4 14 6l-6 6 6 6 1.4-1.4L10.8 12z"/>',
  right: '<path d="M8.6 16.6 10 18l6-6-6-6-1.4 1.4 4.6 4.6z"/>',
  save: '<path d="M17 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7zm-5 16a3 3 0 1 1 0-6 3 3 0 0 1 0 6zm3-10H5V5h10z"/>',
  undo: '<path d="M12.5 8c-2.6 0-5 1-6.9 2.6L2 7v9h9l-3.6-3.6A8 8 0 0 1 20.1 16l2.4-.8A10.5 10.5 0 0 0 12.5 8z"/>',
  cloud: '<path d="M19.4 10.04A7.5 7.5 0 0 0 5.35 8.04 6 6 0 0 0 6 20h13a5 5 0 0 0 .4-9.96z"/>',
  link: '<path d="M3.9 12a3.1 3.1 0 0 1 3.1-3.1h4V7H7a5 5 0 0 0 0 10h4v-1.9H7A3.1 3.1 0 0 1 3.9 12zM8 13h8v-2H8zm9-6h-4v1.9h4a3.1 3.1 0 0 1 0 6.2h-4V17h4a5 5 0 0 0 0-10z"/>',
};
const icon = (n, cls = '') => `<svg class="${cls}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${ICONS[n] || ''}</svg>`;

/* ---------- API（端末内の「サーバー」を呼び出す） ---------- */
async function api(method, path, body) {
  return window.ShiftBackend.call(method, path, body);
}
App.api = api;

/* ---------- toast / modal / busy ---------- */
function toast(msg, type = '') {
  const t = h(`<div class="toast ${type}">${esc(msg)}</div>`);
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), type === 'err' ? 7000 : 3500);
}
async function guard(fn) {
  try { return await fn(); } catch (e) { toast(e.message, 'err'); console.error(e); }
}
function busy(msg) {
  const el = h(`<div class="busy"><div class="spinner"></div><div>${esc(msg)}</div></div>`);
  document.body.appendChild(el);
  const done = () => el.remove();
  done.text = (t) => { el.lastElementChild.textContent = t; };   // 途中経過の表示を更新
  return done;
}
function modal({ title, body, foot = '', size = '' }) {
  const ov = h(`<div class="overlay"><div class="modal ${size}" role="dialog" aria-modal="true">
    <div class="modal-h"><h2>${esc(title)}</h2><button class="x" aria-label="閉じる">×</button></div>
    <div class="modal-b"></div><div class="modal-f"></div></div></div>`);
  const b = $('.modal-b', ov); const f = $('.modal-f', ov);
  if (typeof body === 'string') b.innerHTML = body; else if (body) b.appendChild(body);
  if (typeof foot === 'string') f.innerHTML = foot; else if (foot) f.appendChild(foot);
  if (!foot) f.remove();
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  $('.x', ov).onclick = close;
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
  document.body.appendChild(ov);
  return { el: ov, body: b, foot: f, close };
}
function confirmBox(title, message, okLabel = '実行', danger = false) {
  return new Promise((resolve) => {
    const m = modal({ title, size: 'sm', body: `<div style="white-space:pre-line">${esc(message)}</div>`,
      foot: `<button class="btn" data-c>キャンセル</button><button class="btn ${danger ? 'danger fill' : 'primary'}" data-ok>${esc(okLabel)}</button>` });
    $('[data-c]', m.el).onclick = () => { m.close(); resolve(false); };
    $('[data-ok]', m.el).onclick = () => { m.close(); resolve(true); };
  });
}
Object.assign(App, { toast, guard, busy, modal, confirmBox });

/* ---------- month ---------- */
function defaultMonth() {
  const d = new Date(); d.setMonth(d.getMonth() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function rememberMonth(m) {
  App.month = m;
  try { localStorage.setItem('shift.month', m); } catch (e) { /* noop */ }
  const inp = $('#monthInput'); if (inp) inp.value = m;
}
function setMonth(m) {
  rememberMonth(m);
  App.setHashParams();
  renderView();
}

/* ---------- URL（画面・対象年月をリンクで共有できるようにする） ---------- */
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const i = raw.indexOf('?');
  return { view: (i < 0 ? raw : raw.slice(0, i)) || 'dashboard', params: new URLSearchParams(i < 0 ? '' : raw.slice(i + 1)) };
}
App.parseHash = parseHash;
App.setHashParams = (extra = {}) => {
  const { view, params } = parseHash();
  params.set('m', App.month);
  for (const [k, v] of Object.entries(extra)) {
    if (v == null || v === '' || v === 'all') params.delete(k); else params.set(k, v);
  }
  history.replaceState(null, '', `#/${view}?${params}`);
};
function shiftMonth(delta) {
  const [y, m] = App.month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  setMonth(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
}

/* ---------- layout ---------- */
const NAV = [
  ['dashboard', 'ダッシュボード', 'dash'], ['shift', 'シフト管理', 'shift'], ['drivers', 'ドライバー管理', 'users'],
  ['centers', 'センター管理', 'center'], ['availability', '休み希望管理', 'off'], ['extras', '増車管理', 'truck'],
  ['sales', '売上管理', 'yen'], ['settings', '各種設定・出力管理', 'gear'],
];
function renderShell() {
  $('#root').innerHTML = `
  <div class="app">
    <aside class="side" id="side">
      <div class="brand">配送シフト管理<small>管理者専用</small></div>
      <nav class="nav">${NAV.map(([k, l, i]) => `<a href="#/${k}" data-k="${k}">${icon(i)}<span>${l}</span></a>`).join('')}</nav>

    </aside>
    <div class="main">
      <header class="top">
        <button class="btn icon menu-btn" id="menuBtn" aria-label="メニュー">${icon('menu')}</button>
        <div class="title" id="viewTitle"></div>
        <div class="monthsel">
          <button class="btn icon" id="mPrev" aria-label="前月">${icon('left')}</button>
          <input type="month" id="monthInput" value="${App.month}" aria-label="対象年月">
          <button class="btn icon" id="mNext" aria-label="翌月">${icon('right')}</button>
        </div>
        <span id="stateBadge"></span>
        <button class="btn icon sync-btn" id="syncBtn" title="同期の状態" aria-label="同期の状態">${icon('cloud')}</button>
        <button class="btn auto-btn" id="autoBtn">${icon('magic')}全体自動作成</button>
      </header>
      <main class="content" id="view"></main>
    </div>
  </div>`;
  $('#mPrev').onclick = () => shiftMonth(-1);
  $('#mNext').onclick = () => shiftMonth(1);
  $('#monthInput').onchange = (e) => { if (e.target.value) setMonth(e.target.value); };
  $('#menuBtn').onclick = () => $('#side').classList.toggle('open');
  $('#autoBtn').onclick = () => App.runAuto();
  $('#syncBtn').onclick = () => { location.hash = '#/settings'; };
  App.showSync(App.lastSync);
  window.onhashchange = renderView;
}

async function refreshStateBadge() {
  try {
    const d = await api('GET', `/api/versions?month=${App.month}`);
    const v = App.lastMonthState;
    const el = $('#stateBadge'); if (!el) return;
    if (v && v.status === 'confirmed') el.innerHTML = `<span class="badge b-ok">${icon('check')}確定済 v${v.version}</span>`;
    else if (v && v.version > 0) el.innerHTML = `<span class="badge b-warn">下書き（v${v.version}から変更あり）</span>`;
    else el.innerHTML = `<span class="badge b-gray">下書き</span>`;
    return d;
  } catch (e) { /* noop */ }
}
App.setState = (st) => { App.lastMonthState = st; refreshStateBadge(); };

async function renderView() {
  const { view: k, params } = parseHash();
  const view = App.views[k] ? k : 'dashboard';
  const pm = params.get('m');
  if (pm && /^\d{4}-(0[1-9]|1[0-2])$/.test(pm) && pm !== App.month) rememberMonth(pm);
  if (k !== view) history.replaceState(null, '', '#/dashboard');
  App.setHashParams();
  $$('.nav a').forEach((a) => a.classList.toggle('on', a.dataset.k === view));
  $('#side')?.classList.remove('open');
  const item = NAV.find((n) => n[0] === view);
  $('#viewTitle').textContent = `${item[1]}　${ymLabel(App.month)}`;
  App.cur = view;
  App.closePop && App.closePop();
  const el = $('#view');
  el.innerHTML = '<div class="muted">読み込み中…</div>';
  try { await App.views[view](el); } catch (e) {
    el.innerHTML = `<div class="alert err">${icon('warn')}<div>${esc(e.message)}</div></div>`;
    console.error(e);
  }
}
App.renderView = renderView;

/* ---------- 全体自動作成 ---------- */
App.runAuto = async () => {
  const done = busy(`${ymLabel(App.month)} の全センター・全日程のシフトを作成しています…`);
  let res;
  try { res = await api('POST', '/api/autocreate', { month: App.month }); } catch (e) { done(); toast(e.message, 'err'); return; }
  done();
  App.showAutoResult(res);
  renderView();
};

/* ---------- 起動・同期の表示 ---------- */
App.showSync = (st) => {
  App.lastSync = st;
  const b = $('#syncBtn'); if (!b || !st) return;
  let cls = 'sync-off'; let t = '同期：未設定';
  if (st.configured && st.email) {
    if (st.lastError) { cls = 'sync-warn'; t = `同期：${st.lastError}`; }
    else if (st.pending) { cls = 'sync-wait'; t = `同期：送信待ち ${st.pending}件`; }
    else { cls = 'sync-ok'; t = `同期済み${st.lastSync ? '（' + new Date(st.lastSync).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) + '）' : ''}`; }
  }
  b.className = `btn icon sync-btn ${cls}`; b.title = t; b.setAttribute('aria-label', t);
};
async function start() {
  if (!App.month) {
    let m = null; try { m = localStorage.getItem('shift.month'); } catch (e) { /* noop */ }
    App.month = /^\d{4}-\d{2}$/.test(m || '') ? m : defaultMonth();
  }
  renderShell();
  renderView();
}
App.boot = async () => {
  const B = window.ShiftBackend;
  const msg = (t) => { const el = $('#bootMsg'); if (el) el.textContent = t; };
  B.onProgress = msg;
  B.onSync = (st) => App.showSync(st);
  B.onRemote = (n) => {
    if ($('.overlay') || $('.busy')) { toast(`もう1台の端末の変更（${n}件）を受け取りました`); return; }
    renderView();
  };
  const slow = setTimeout(() => msg('はじめての起動のため準備しています（1分ほどかかることがあります）…'), 4000);
  try {
    await B.ready;
    clearTimeout(slow);
    App.user = 'admin';
    start();
    api('GET', '/api/sync/status').then(App.showSync).catch(() => {});
  } catch (e) {
    clearTimeout(slow);
    $('#root').innerHTML = `<div class="auth"><div class="alert err">${icon('warn')}<div>起動できませんでした：${esc(e.message)}<br><span class="small">ネットにつながった状態で一度開き直してください。</span></div></div></div>`;
  }
};
/* ---------- 日程の自由記入（例：1, 3, 10-12, 1/20） ---------- */
App.parseDays = (text, month) => {
  const [y, mo] = month.split('-').map(Number);
  const last = new Date(y, mo, 0).getDate();
  const dates = new Set(); const bad = [];
  const src = String(text || '').normalize('NFKC').replace(/[〜～ー－―]/g, '-');
  for (const tok of src.split(/[,、，\s・;；]+/).filter(Boolean)) {
    const mt = tok.match(/^(?:(\d{1,2})[/月])?(\d{1,2})日?(?:-(?:(\d{1,2})[/月])?(\d{1,2})日?)?$/);
    if (!mt) { bad.push(tok); continue; }
    const m1 = mt[1] ? Number(mt[1]) : mo; const m2 = mt[3] ? Number(mt[3]) : m1;
    const a = Number(mt[2]); const b = mt[4] ? Number(mt[4]) : a;
    if (m1 !== mo || m2 !== mo || a < 1 || b > last || a > b) { bad.push(tok); continue; }
    for (let d = a; d <= b; d++) dates.add(`${month}-${String(d).padStart(2, '0')}`);
  }
  return { dates, bad };
};
App.daysText = (isoList) => {
  const ds = [...new Set(isoList)].map((x) => Number(x.slice(8))).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < ds.length; i++) {
    let j = i; while (j + 1 < ds.length && ds[j + 1] === ds[j] + 1) j++;
    out.push(j - i >= 2 ? `${ds[i]}-${ds[j]}` : j > i ? `${ds[i]}, ${ds[j]}` : `${ds[i]}`); i = j;
  }
  return out.join(', ');
};
Object.assign(window, { $, $$, esc, yen, num, ymLabel, DOW, h, icon, api, toast, guard, busy, modal, confirmBox });
