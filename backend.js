/* 画面側から、端末内の「サーバー」（worker.js）を呼び出す窓口 */
'use strict';
(() => {
  const w = new Worker('worker.js', { type: 'module' });
  let seq = 0; const wait = new Map();
  let readyRes; let readyRej;
  const ready = new Promise((res, rej) => { readyRes = res; readyRej = rej; });
  const B = {
    ready, onProgress: null, onRemote: null, onSync: null,
    call(method, path, body) {
      return new Promise((res, rej) => {
        const id = ++seq; wait.set(id, { res, rej });
        w.postMessage({ type: 'call', id, method, path, body });
      });
    },
    sync() { w.postMessage({ type: 'sync' }); },
    flush() { return new Promise((res) => { const id = ++seq; wait.set(id, { res, rej: res }); w.postMessage({ type: 'flush', id }); }); },
  };
  w.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'result' || m.type === 'flushed') {
      const p = wait.get(m.id); if (!p) return; wait.delete(m.id);
      if (m.error) p.rej(new Error(m.error)); else p.res(m.data);
    } else if (m.type === 'ready') readyRes(true);
    else if (m.type === 'fatal') readyRej(new Error(m.error));
    else if (m.type === 'progress') B.onProgress && B.onProgress(m.text);
    else if (m.type === 'remote-change') B.onRemote && B.onRemote(m.count);
    else if (m.type === 'sync') B.onSync && B.onSync(m.status);
  };
  w.onerror = (e) => readyRej(new Error(e.message || 'プログラムを起動できませんでした'));
  // 画面に戻ったとき・ネットにつながったときに同期
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') B.sync(); else B.flush(); });
  window.addEventListener('online', () => B.sync());
  window.addEventListener('pagehide', () => B.flush());
  window.ShiftBackend = B;
})();
