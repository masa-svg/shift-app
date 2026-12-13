/* 端末の中で動く「サーバー」部分（画面とは別のスレッド）
   - Python（Pyodide）でシフト計算・データ処理を行う（Mac 版と同じプログラム）
   - データは端末内（IndexedDB）に保存する
   - ネットにつながっているときは、Firebase で iPad・iPhone 間を自動同期する */
import { loadPyodide } from './vendor/pyodide/pyodide.mjs';
import CONFIG from './firebase-config.js';

const PYFILES = ['db.py', 'logic.py', 'server.py', 'photo.py', 'photo_local.py', 'bridge.py'];
let py; let bridge;

/* ---------- IndexedDB（端末内の保存場所） ---------- */
const idb = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('shift-app', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('outbox'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode); const s = t.objectStore(store);
      let out; const r = fn(s); if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  return {
    get: (k, store = 'kv') => tx(store, 'readonly', (s) => s.get(k)),
    set: (k, v, store = 'kv') => tx(store, 'readwrite', (s) => s.put(v, k)),
    del: (k, store = 'kv') => tx(store, 'readwrite', (s) => s.delete(k)),
    all: (store) => tx(store, 'readonly', (s) => s.getAll()),
    keys: (store) => tx(store, 'readonly', (s) => s.getAllKeys()),
    putMany: async (store, items) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction(store, 'readwrite'); const s = t.objectStore(store);
        for (const [k, v] of items) s.put(v, k);
        t.oncomplete = () => res(); t.onerror = () => rej(t.error);
      });
    },
    delMany: async (store, keys) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction(store, 'readwrite'); const s = t.objectStore(store);
        for (const k of keys) s.delete(k);
        t.oncomplete = () => res(); t.onerror = () => rej(t.error);
      });
    },
  };
})();

/* ---------- 起動 ---------- */
const post = (m) => self.postMessage(m);
const ready = (async () => {
  post({ type: 'progress', text: 'プログラムを読み込んでいます…' });
  py = await loadPyodide({ indexURL: new URL('./vendor/pyodide/', import.meta.url).href });
  py.FS.mkdirTree('/app');
  for (const f of PYFILES) {
    const t = await (await fetch(new URL(`./py/${f}`, import.meta.url))).text();
    py.FS.writeFile(`/app/${f}`, t);
  }
  py.runPython("import sys; sys.path.insert(0, '/app'); import os; os.environ['SHIFT_DATA_DIR'] = '/tmp/data'");
  bridge = py.pyimport('bridge');
  post({ type: 'progress', text: 'データを読み込んでいます…' });
  const saved = await idb.get('db');
  if (saved) {
    const p = py.toPy(saved); try { bridge.open_db(p); } finally { p.destroy(); }
  } else bridge.open_db();
  if (!(await idb.get('device'))) await idb.set('device', crypto.randomUUID());
  return true;
})();

/* ---------- データの保存（変更があったら少し待ってまとめて保存） ---------- */
let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}
async function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  const b = bridge.export_db(); const u8 = b.toJs(); b.destroy();
  await idb.set('db', u8);
}

/* ---------- 画面からの操作 ---------- */
let queue = Promise.resolve();   // 操作は 1 件ずつ順番に処理する
function serial(fn) { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; }

async function handleCall({ method, path, body }) {
  await ready;
  if (path.startsWith('/api/photo/analyze')) return photoAnalyze(body);
  if (path === '/api/sync/status') return syncStatus();
  if (path === '/api/sync/login') return syncLogin(body);
  if (path === '/api/sync/logout') return syncLogout();
  if (path === '/api/sync/now') { await syncNow(true); return syncStatus(); }
  const r = JSON.parse(bridge.call(method, path, body === undefined ? null : JSON.stringify(body)));
  if (r.error) { const e = new Error(r.error); e.status = r.status; throw e; }
  if (r.changed) {
    scheduleSave();
    if (r.changes.length) { await enqueue(r.changes); kickPush(); }
  }
  return r.data;
}

/* ---------- 写真の読み取り（文字認識の結果を表に変換） ---------- */
// body: {center_id, month, images: [{ocr, lines, crops, px(Uint8Array), dk(Uint8Array)}]}
async function photoAnalyze(body) {
  const meta = { center_id: body.center_id, month: body.month,
    images: body.images.map((m) => ({ ocr: m.ocr, lines: m.lines, crops: m.crops || {}, final: !!m.final })) };
  const pxs = py.toPy(body.images.map((m) => m.px));
  const dks = py.toPy(body.images.map((m) => m.dk));
  let out;
  try {
    out = JSON.parse(bridge.photo_analyze(JSON.stringify(meta), pxs, dks));
  } catch (e) {
    const m = String(e.message || e).match(/AppError: (.*)/);
    throw new Error(m ? m[1].trim() : '写真を読み取れませんでした。');
  } finally { pxs.destroy(); dks.destroy(); }
  const ch = JSON.parse(bridge.take_changes());
  if (ch.length) { scheduleSave(); await enqueue(ch); kickPush(); }
  return out;
}

/* =====================================================================
   自動同期（Firebase：Cloud Firestore + Authentication を REST で利用）
   各行を 1 つの文書として保存し、後から変更したほうが残る（行単位）。
   ===================================================================== */
// testHost はテスト用（このMac上の代わりのサーバー）。通常は空
const G = (host) => (CONFIG.testHost ? `${CONFIG.testHost}/${host}` : `https://${host}`);
const FS_BASE = () => `${CONFIG.testHost || 'https://firestore.googleapis.com'}/v1/projects/${CONFIG.projectId}/databases/(default)/documents`;
const configured = () => !!(CONFIG.apiKey && CONFIG.projectId);
let auth = null;              // {email, refreshToken, idToken, exp}
let syncing = false; let lastSync = null; let lastError = null; let pushTimer = null;

async function loadAuth() { if (!auth) auth = (await idb.get('auth')) || null; return auth; }
async function token() {
  await loadAuth();
  if (!auth) throw new Error('同期のログインをしてください。');
  if (auth.idToken && auth.exp > Date.now() + 60000) return auth.idToken;
  const r = await fetch(`${G('securetoken.googleapis.com')}/v1/token?key=${CONFIG.apiKey}`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(auth.refreshToken)}` });
  const d = await r.json();
  if (!r.ok) {
    if (r.status === 400) { auth = null; await idb.del('auth'); }
    throw new Error('同期のログインが切れました。各種設定でログインし直してください。');
  }
  auth = { ...auth, idToken: d.id_token, refreshToken: d.refresh_token, exp: Date.now() + Number(d.expires_in) * 1000 };
  await idb.set('auth', auth);
  return auth.idToken;
}

async function syncLogin({ email, password }) {
  if (!configured()) throw new Error('同期の設定（Firebase）がまだです。');
  const r = await fetch(`${G('identitytoolkit.googleapis.com')}/v1/accounts:signInWithPassword?key=${CONFIG.apiKey}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }) });
  const d = await r.json();
  if (!r.ok) {
    const code = d.error?.message || '';
    throw new Error(/INVALID|NOT_FOUND|PASSWORD/.test(code) ? 'メールアドレスかパスワードが違います。' : `ログインできませんでした（${code}）`);
  }
  auth = { email: d.email, refreshToken: d.refreshToken, idToken: d.idToken, exp: Date.now() + Number(d.expiresIn) * 1000 };
  await idb.set('auth', auth);
  // この端末に、まだ送っていないデータがあれば全部送る（最初の 1 台目）
  if (!(await idb.get('initialPushed'))) {
    const cur = await idb.get('cursor');
    if (!cur) {
      await syncPull();                 // まずクラウドの内容を受け取る
      const remoteHad = await idb.get('cursor');
      // クラウドが空で、この端末にデータがあるときだけ全データを送る（空の端末の初期値で上書きしない）
      if (!remoteHad && bridge.has_data()) await enqueue(JSON.parse(bridge.all_rows()));
    }
    await idb.set('initialPushed', true);
  }
  await syncNow(true);
  return syncStatus();
}
async function syncLogout() {
  auth = null;
  for (const k of ['auth', 'cursor', 'initialPushed']) await idb.del(k);
  return syncStatus();
}

async function enqueue(changes) {
  await idb.putMany('outbox', changes.map((c) => [c.k, c]));
}
function kickPush() { clearTimeout(pushTimer); pushTimer = setTimeout(() => syncNow(false), 1500); }

const docId = (k) => encodeURIComponent(k).replace(/\./g, '%2E');
const myDevice = () => idb.get('device');

async function syncPush() {
  let items = await idb.all('outbox');
  if (!items.length) return 0;
  // 1件が大きすぎる行（Firebase の上限 1MB）は送らない（ほかの同期を止めないため）
  const big = items.filter((c) => c.d && c.d.length > 900000);
  if (big.length) { await idb.delMany('outbox', big.map((c) => c.k)); items = items.filter((c) => !big.includes(c)); }
  const dev = await myDevice();
  let sent = 0;
  for (let i = 0; i < items.length; i += 300) {
    const part = items.slice(i, i + 300);
    const writes = part.map((c) => ({
      update: {
        name: `projects/${CONFIG.projectId}/databases/(default)/documents/rows/${docId(c.k)}`,
        fields: { k: { stringValue: c.k }, t: { stringValue: c.t },
          d: c.d == null ? { nullValue: null } : { stringValue: c.d }, dev: { stringValue: dev } },
      },
      updateTransforms: [{ fieldPath: 'u', setToServerValue: 'REQUEST_TIME' }],
    }));
    const r = await fetch(`${FS_BASE()}:commit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await token()}` },
      body: JSON.stringify({ writes }) });
    if (!r.ok) throw new Error(await fsError(r));
    // 送信中に同じ行がさらに変更されていたら、その分は残す
    const now = await idb.all('outbox');
    const cur = new Map(now.map((c) => [c.k, c.d]));
    await idb.delMany('outbox', part.filter((c) => cur.get(c.k) === c.d).map((c) => c.k));
    sent += part.length;
  }
  return sent;
}

async function syncPull() {
  let cursor = await idb.get('cursor');   // {u, name}
  let got = 0;
  for (;;) {
    const q = { structuredQuery: {
      from: [{ collectionId: 'rows' }],
      orderBy: [{ field: { fieldPath: 'u' }, direction: 'ASCENDING' }, { field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
      limit: 500 } };
    if (cursor) q.structuredQuery.startAt = { values: [{ timestampValue: cursor.u }, { referenceValue: cursor.name }], before: false };
    const r = await fetch(`${FS_BASE()}:runQuery`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await token()}` },
      body: JSON.stringify(q) });
    if (!r.ok) throw new Error(await fsError(r));
    const docs = (await r.json()).filter((x) => x.document).map((x) => x.document);
    if (!docs.length) break;
    const dev = await myDevice();
    const rows = docs.filter((d) => d.fields.dev?.stringValue !== dev).map((d) => ({ k: d.fields.k.stringValue, t: d.fields.t.stringValue,
      d: d.fields.d && 'stringValue' in d.fields.d ? d.fields.d.stringValue : null }));
    const pending = await idb.keys('outbox');
    const n = bridge.apply_remote(JSON.stringify(rows), JSON.stringify(pending));
    const last = docs[docs.length - 1];
    cursor = { u: last.fields.u.timestampValue, name: last.name };
    await idb.set('cursor', cursor);
    if (n) { got += n; scheduleSave(); }
    if (docs.length < 500) break;
  }
  if (got) post({ type: 'remote-change', count: got });
  return got;
}

async function fsError(r) {
  let d = {}; try { d = await r.json(); } catch (e) { /* noop */ }
  const msg = (Array.isArray(d) ? d[0]?.error?.message : d.error?.message) || r.statusText;
  if (r.status === 403) return '同期の権限がありません（Firebase のルールとログインしたアカウントを確認してください）。';
  return `同期でエラーが発生しました（${r.status} ${msg}）`;
}

async function syncNow(force) {
  if (!configured() || syncing) return;
  await loadAuth();
  if (!auth) return;
  if (!force && self.navigator && navigator.onLine === false) return;
  syncing = true;
  try {
    await ready;
    await syncPush(); await syncPull();   // 通信中も画面の操作は止めない
    lastSync = new Date().toISOString(); lastError = null;
  } catch (e) {
    lastError = navigator.onLine === false ? 'オフラインのため、ネットにつながったら同期します。' : e.message;
  } finally {
    syncing = false;
    post({ type: 'sync', status: await syncStatus() });
  }
}

async function syncStatus() {
  await loadAuth();
  const pending = (await idb.keys('outbox')).length;
  return { configured: configured(), email: auth?.email || null, pending, lastSync, lastError, online: navigator.onLine !== false };
}

setInterval(() => syncNow(false), 20000);
self.addEventListener('online', () => syncNow(false));
ready.then(() => syncNow(false)).catch(() => {});

/* ---------- 画面とのやりとり ---------- */
self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'call') {
    try {
      const data = await (m.path.startsWith('/api/sync/') ? handleCall(m) : serial(() => handleCall(m)));
      post({ type: 'result', id: m.id, data });
    } catch (err) {
      post({ type: 'result', id: m.id, error: err.message || String(err) });
    }
  } else if (m.type === 'sync') syncNow(false);
  else if (m.type === 'flush') { if (saveTimer) await saveNow(); post({ type: 'flushed', id: m.id }); }
};
ready.then(() => post({ type: 'ready' }), (e) => post({ type: 'fatal', error: String(e && e.message || e) }));
