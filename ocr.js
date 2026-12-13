/* 写真の文字認識（iPhone・iPad の中で動く。無料・圏外でも使える）
   1. Tesseract.js（日本語）で文字と1文字ごとの位置を読む
   2. 暗い画素（罫線・文字）と罫線の位置をここで計算する
   3. 表の解析は Mac 版と同じ Python の処理（端末内）に任せる
   4. 拡大して読み直してほしいマスがあれば、切り出して読み直す */
'use strict';
(() => {
  const BASE = new URL('vendor/tesseract/', location.href).href;
  let tessP = null;   // 読み込みは初回だけ（約 6MB）

  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script'); s.src = src;
      s.onload = res; s.onerror = () => rej(new Error('文字認識の部品を読み込めませんでした。ネットにつながった状態で一度開き直してください。'));
      document.head.appendChild(s);
    });
  }
  async function engine() {
    if (!tessP) {
      tessP = (async () => {
        if (!window.Tesseract) await loadScript(BASE + 'tesseract.min.js');
        const w = await Tesseract.createWorker('jpn', 1, {
          workerPath: BASE + 'worker.min.js', corePath: BASE, langPath: BASE + 'lang',
          workerBlobURL: false, cacheMethod: 'none', gzip: true,
        });
        return w;
      })();
      tessP.catch(() => { tessP = null; });
    }
    return tessP;
  }

  // 写真 → キャンバス（長辺 2000px まで）
  function toCanvas(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
        const cv = document.createElement('canvas');
        cv.width = Math.round(img.naturalWidth * k); cv.height = Math.round(img.naturalHeight * k);
        const g = cv.getContext('2d', { willReadFrequently: true });
        g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
        g.drawImage(img, 0, 0, cv.width, cv.height);
        URL.revokeObjectURL(url); resolve(cv);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`${file.name} を画像として読み込めませんでした`)); };
      img.src = url;
    });
  }

  // 暗い画素（輝度 < 110）と罫線（Mac 版 photo_local.find_lines と同じ判定）
  function darkMask(px, w, h) {
    const dk = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < w * h; i++, j += 4) if (px[j] * 30 + px[j + 1] * 59 + px[j + 2] * 11 < 11000) dk[i] = 1;
    return dk;
  }
  function runsMax(get, n, gap = 2) {
    let best = 0; let cur = 0; let miss = 0;
    for (let i = 0; i < n; i++) {
      if (get(i)) { cur = cur ? cur + 1 + miss : 1; miss = 0; if (cur > best) best = cur; }
      else if (cur) { miss++; if (miss > gap) { cur = 0; miss = 0; } }
    }
    return best;
  }
  function group(idx, tol = 2) {
    const out = [];
    for (const i of idx) { if (out.length && i - out[out.length - 1][1] <= tol) out[out.length - 1][1] = i; else out.push([i, i]); }
    return out;
  }
  function findLines(dk, w, h) {
    const hs = []; const vs = [];
    for (let y = 0; y < h; y++) { const o = y * w; if (runsMax((i) => dk[o + i], w) >= 0.35 * w) hs.push(y); }
    for (let x = 0; x < w; x++) if (runsMax((i) => dk[i * w + x], h) >= 0.18 * h) vs.push(x);
    return [group(hs), group(vs)];
  }

  // 罫線の間（マス）。Mac 版 photo_local._intervals と同じ
  function intervals(lines, minsize = 10) {
    const out = [];
    for (let k = 0; k + 1 < lines.length; k++) {
      const lo = lines[k][1] + 1; const hi = lines[k + 1][0] - 1;
      if (hi - lo + 1 >= minsize) out.push([lo, hi]);
    }
    return out;
  }
  // マスの中に文字らしい黒い部分があるか（Mac 版 has_ink と同じ）
  // 最初の読み取りは、小さな1桁の日付も拾えるよう判定をゆるめる（minDark）
  function hasInk(dk, w, x0, x1, y0, y1, minDark = 25, minRatio = 0.01) {
    let n = 0; let dark = 0;
    for (let y = y0 + 3; y < y1 - 2; y++) for (let x = x0 + 3; x < x1 - 2; x++) { n++; dark += dk[y * w + x]; }
    return n > 0 && dark >= minDark && dark / n >= minRatio;
  }

  // マスを切り出して拡大（必要なら白黒にして）読み直す
  // マスの端に残った罫線（縦・横にほぼ黒い列・行）を切り落とす
  function trimLines(src, x0, y0, x1, y1) {
    const w = x1 - x0 + 1; const h = y1 - y0 + 1;
    if (w < 6 || h < 6) return [x0, y0, x1, y1];
    const d = src.getContext('2d').getImageData(x0, y0, w, h).data;
    const dark = (x, y) => { const j = (y * w + x) * 4; return d[j] * 30 + d[j + 1] * 59 + d[j + 2] * 11 < 14000; };
    const colDark = (x) => { let n = 0; for (let y = 0; y < h; y++) n += dark(x, y); return n / h; };
    const rowDark = (y) => { let n = 0; for (let x = 0; x < w; x++) n += dark(x, y); return n / w; };
    let l = 0; let r = w - 1; let t = 0; let b = h - 1; const lim = 6;
    while (l < lim && colDark(l) > 0.5) l++;
    while (r > w - 1 - lim && colDark(r) > 0.5) r--;
    while (t < lim && rowDark(t) > 0.5) t++;
    while (b > h - 1 - lim && rowDark(b) > 0.5) b--;
    return [x0 + l, y0 + t, x0 + r, y0 + b];
  }
  function cropCanvas(src, r0, scale, bw) {
    const r = trimLines(src, ...r0);
    const [x0, y0, x1, y1] = r; const ins = 2;
    const sw = Math.max(1, x1 - x0 - ins * 2); const sh = Math.max(1, y1 - y0 - ins * 2);
    const pad = 12;
    const cv = document.createElement('canvas');
    cv.width = Math.round(sw * scale) + pad * 2; cv.height = Math.round(sh * scale) + pad * 2;
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
    g.imageSmoothingQuality = 'high';
    g.drawImage(src, x0 + ins, y0 + ins, sw, sh, pad, pad, cv.width - pad * 2, cv.height - pad * 2);
    if (bw) {
      const im = g.getImageData(0, 0, cv.width, cv.height); const d = im.data;
      const lum = []; for (let i = 0; i < d.length; i += 16) lum.push((d[i] * 30 + d[i + 1] * 59 + d[i + 2] * 11) / 100);
      lum.sort((a, b) => a - b); const th = lum[Math.floor(lum.length / 2)] - 55;
      for (let i = 0; i < d.length; i += 4) { const v = (d[i] * 30 + d[i + 1] * 59 + d[i + 2] * 11) / 100 < th ? 0 : 255; d[i] = d[i + 1] = d[i + 2] = v; }
      g.putImageData(im, 0, 0);
    }
    return cv;
  }
  const hasText = (t) => /[一-龥ぁ-んァ-ヶA-Za-z0-9]/.test(t || '');
  async function reread(w, src, r) {
    const tries = [[5, true, '8'], [5, false, '10'], [3, true, '7']];   // 最初の読み取り（3倍・1行）とは違う条件で
    for (const [k, bw, psm] of tries) {
      await w.setParameters({ tessedit_pageseg_mode: psm });
      const { data } = await w.recognize(cropCanvas(src, r, k, bw));
      const t = (data.text || '').replace(/\s+/g, '');
      if (hasText(t)) return t;
    }
    return '';
  }

  App._ocr = { engine, toCanvas, darkMask, findLines, intervals, hasInk, cropCanvas };   // 動作確認用

  /* 写真（最大4枚）を読み取り、Mac 版の /api/photo/read と同じ形の結果を返す */
  App.readPhotosLocal = async (files, centerId, month, progress = () => {}) => {
    progress('文字認識の準備をしています…');
    const w = await engine();
    const images = []; const canv = [];
    for (let i = 0; i < files.length; i++) {
      progress(`${files.length > 1 ? `${i + 1}枚目の` : ''}写真を読み取っています…`);
      const cv = await toCanvas(files[i]); canv.push(cv);
      const W = cv.width; const H = cv.height;
      const px = new Uint8Array(cv.getContext('2d').getImageData(0, 0, W, H).data.buffer);
      const dk = darkMask(px, W, H);
      const lines = findLines(dk, W, H);
      // 罫線で区切られたマスを 1 つずつ読む（表全体を一度に読むより正確）
      const rows = intervals(lines[0]); const cols = intervals(lines[1]);
      const cellsToRead = [];
      if (rows.length >= 5 && cols.length >= 3) {
        for (const [y0, y1] of rows) for (const [x0, x1] of cols) if (hasInk(dk, W, x0, x1, y0, y1, 6, 0.003)) cellsToRead.push([x0, y0, x1, y1]);
      }
      const texts = []; const crops = {};
      await w.setParameters({ tessedit_pageseg_mode: '7' });
      for (let k = 0; k < cellsToRead.length; k++) {
        if (k % 10 === 0) progress(`${files.length > 1 ? `${i + 1}枚目：` : ''}文字を読み取っています（${Math.round(k / cellsToRead.length * 100)}%）…`);
        const rc = cellsToRead[k];
        const { data } = await w.recognize(cropCanvas(cv, rc, 3, false));
        const t = (data.text || '').replace(/\s+/g, '');
        if (!t) continue;
        const [x0, y0, x1, y1] = rc; const cy = (y0 + y1) / 2; const n = [...t].length; const cw = (x1 - x0) / (n + 1);
        [...t].forEach((ch, q) => { const cx = x0 + cw * (q + 1); texts.push({ text: ch, chars: [[cx - 1, cy - 1, cx + 1, cy + 1]] }); });
      }
      images.push({ ocr: { width: W, height: H, texts }, lines, px, dk, crops, tries: 1 });
    }
    for (let pass = 0; pass < 4; pass++) {
      const r = await api('POST', '/api/photo/analyze', { center_id: centerId, month, images });
      if (!r.need) return r;
      const todo = r.need.filter(([i, rc]) => !(rc.join(',') in images[i].crops));
      if (!todo.length) break;
      let n = 0;
      for (const [i, rc] of todo) {
        progress(`読みにくいマスを拡大して読み直しています（${++n}/${todo.length}）…`);
        images[i].crops[rc.join(',')] = await reread(w, canv[i], rc);
      }
    }
    // 読み直しても決まらない場合は、残りを空として最後にもう一度
    for (const im of images) im.final = true;
    const r = await api('POST', '/api/photo/analyze', { center_id: centerId, month, images });
    if (r.need) throw new Error('写真を読み取れませんでした。もう少しはっきり写った写真でお試しください。');
    return r;
  };
})();
