/* シフト表の PDF（A4横）・PNG 出力。
   文字は端末の日本語フォントで Canvas に描画し画像化するため、文字化けしません。
   管理者向け情報（売上・休み希望・警告・ロック等）は描画しません。 */
'use strict';
(function () {
  const FONT = '"Hiragino Sans","Hiragino Kaku Gothic ProN","Yu Gothic","YuGothic","Meiryo","Noto Sans JP",sans-serif';
  const W = 2339; const H = 1654; // A4横 200dpi
  const M = 70;
  const C = { navy: '#1f3a5f', line: '#9aa5b1', thin: '#c9d1da', text: '#1d2733', muted: '#5d6b7a',
    sat: '#1e63c4', satBg: '#eef4fd', sun: '#c62828', sunBg: '#fdf0f0', exHead: '#ffe9bf', exCell: '#fff8ea',
    closed: '#e9ecef', head: '#eef2f6', route: '#dfe7f0', train: '#eef6f1', trainText: '#1e5a46' };

  App.download = (blob, name) => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };

  function fit(ctx, text, maxW, size, min, weight = 400) {
    let s = size;
    for (; s >= min; s -= 1) { ctx.font = `${weight} ${s}px ${FONT}`; if (ctx.measureText(text).width <= maxW) return { text, size: s }; }
    s = min; ctx.font = `${weight} ${s}px ${FONT}`;
    let t = text; while (t.length > 1 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1);
    return { text: t + '…', size: s };
  }
  function cellText(ctx, text, x, y, w, h, { size = 26, min = 17, weight = 400, color = C.text, align = 'center' } = {}) {
    if (!text) return;
    const r = fit(ctx, text, w - 12, size, min, weight);
    ctx.font = `${weight} ${r.size}px ${FONT}`; ctx.fillStyle = color; ctx.textBaseline = 'middle';
    ctx.textAlign = align; ctx.fillText(r.text, align === 'center' ? x + w / 2 : x + 6, y + h / 2 + 1);
  }
  function multiText(ctx, names, x, y, w, h, color) {
    if (!names.length) return;
    const one = names.join('、');
    ctx.font = `400 22px ${FONT}`;
    if (ctx.measureText(one).width <= w - 12 || names.length === 1) return cellText(ctx, one, x, y, w, h, { size: 22, min: 15, color });
    const half = Math.ceil(names.length / 2);
    cellText(ctx, names.slice(0, half).join('、'), x, y, w, h / 2 + 4, { size: 19, min: 13, color });
    cellText(ctx, names.slice(half).join('、'), x, y + h / 2 - 4, w, h / 2 + 4, { size: 19, min: 13, color });
  }

  function layout(center) {
    const slots = center.routes.flatMap((r) => r.slots.map((s) => ({ ...s, route: r.name })));
    const hasRoute = center.routes.some((r) => r.name);
    const dateW = 104; const dowW = 64;
    const units = slots.length + 1.35;
    const colW = (W - 2 * M - dateW - dowW) / Math.max(units, 1);
    return { slots, hasRoute, dateW, dowW, colW, trainW: colW * 1.35 };
  }

  function drawPage(view, center, dates, meta, pageNo, pageCount, png) {
    const L = layout(center);
    const top = M + 120;
    const routeH = L.hasRoute ? 44 : 0; const timeH = 60; const nameH = 44;
    const headH = routeH + timeH + nameH;
    const rowH = png ? 50 : Math.min(64, Math.floor((H - top - headH - M - 40) / dates.length));
    const height = png ? top + headH + rowH * dates.length + M + 40 : H;
    const cv = document.createElement('canvas'); cv.width = W; cv.height = height;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, height);
    // タイトル
    ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left'; ctx.fillStyle = C.navy;
    ctx.font = `700 50px ${FONT}`; ctx.fillText(`${center.name}　シフト表`, M, M + 50);
    ctx.font = `400 30px ${FONT}`; ctx.fillStyle = C.text;
    ctx.fillText(`${meta.ym}　${meta.period}`, M, M + 98);
    ctx.textAlign = 'right'; ctx.font = `700 30px ${FONT}`; ctx.fillStyle = meta.final ? C.navy : C.sun;
    ctx.fillText(meta.verLabel, W - M, M + 46);
    ctx.font = `400 24px ${FONT}`; ctx.fillStyle = C.muted;
    ctx.fillText(`更新日時：${meta.updated}`, W - M, M + 90);
    // 見出し
    const x0 = M; let x = x0; const y0 = top;
    const cols = [];
    cols.push({ k: 'date', w: L.dateW }); cols.push({ k: 'dow', w: L.dowW });
    L.slots.forEach((s) => cols.push({ k: 'slot', w: L.colW, s }));
    cols.push({ k: 'train', w: L.trainW });
    cols.forEach((c) => { c.x = x; x += c.w; });
    const tableW = x - x0;
    ctx.fillStyle = C.head; ctx.fillRect(x0, y0, tableW, headH);
    // 日付・曜 見出し
    cellText(ctx, '日付', cols[0].x, y0, cols[0].w, headH, { size: 24, weight: 700 });
    cellText(ctx, '曜', cols[1].x, y0, cols[1].w, headH, { size: 24, weight: 700 });
    // 便名
    if (L.hasRoute) {
      let i = 2;
      center.routes.forEach((r) => {
        const n = r.slots.length; if (!n) return;
        const rx = cols[i].x; const rw = cols[i + n - 1].x + cols[i + n - 1].w - rx;
        ctx.fillStyle = C.route; ctx.fillRect(rx, y0, rw, routeH);
        cellText(ctx, r.name || '', rx, y0, rw, routeH, { size: 24, weight: 700, color: C.navy });
        ctx.strokeStyle = C.line; ctx.lineWidth = 2; ctx.strokeRect(rx, y0, rw, routeH);
        i += n;
      });
    }
    cols.forEach((c) => {
      if (c.k === 'slot') {
        const ex = c.s.kind === 'extra';
        if (ex) { ctx.fillStyle = C.exHead; ctx.fillRect(c.x, y0 + routeH, c.w, timeH + nameH); }
        const t = `${c.s.start || '未設定'}〜${c.s.end || '未設定'}`;
        if (ex) {
          cellText(ctx, '増車', c.x, y0 + routeH + 2, c.w, timeH / 2, { size: 20, weight: 700, color: '#a35f00' });
          cellText(ctx, t, c.x, y0 + routeH + timeH / 2 - 2, c.w, timeH / 2, { size: 20, min: 13, color: C.text });
        } else cellText(ctx, t, c.x, y0 + routeH, c.w, timeH, { size: 21, min: 13, color: C.muted });
        cellText(ctx, c.s.name, c.x, y0 + routeH + timeH, c.w, nameH, { size: 25, weight: 700 });
      }
      if (c.k === 'train') {
        ctx.fillStyle = C.train; ctx.fillRect(c.x, y0, c.w, headH);
        cellText(ctx, '研修', c.x, y0, c.w, headH, { size: 25, weight: 700, color: C.trainText });
      }
    });
    // 本体
    let y = y0 + headH;
    for (const d of dates) {
      const sat = d.dow === 6; const sun = d.dow === 0;
      if (sat || sun) { ctx.fillStyle = sat ? C.satBg : C.sunBg; ctx.fillRect(x0, y, cols[0].w + cols[1].w, rowH); }
      const dc = sat ? C.sat : sun ? C.sun : C.text;
      cellText(ctx, `${d.day}日`, cols[0].x, y, cols[0].w, rowH, { size: 26, weight: 700, color: dc });
      cellText(ctx, d.label, cols[1].x, y, cols[1].w, rowH, { size: 26, weight: 700, color: dc });
      for (const c of cols) {
        if (c.k === 'slot') {
          const open = App.slotOpen(c.s, d.date);
          const cell = view.cells[`${d.date}|${c.s.id}`];
          if (!open && !(cell && cell.name)) {
            ctx.fillStyle = C.closed; ctx.fillRect(c.x, y, c.w, rowH);
            cellText(ctx, '－', c.x, y, c.w, rowH, { size: 22, color: '#9aa5b1' });
            continue;
          }
          if (c.s.kind === 'extra') { ctx.fillStyle = C.exCell; ctx.fillRect(c.x, y, c.w, rowH); }
          if (cell && cell.name) cellText(ctx, cell.name, c.x, y, c.w, rowH, { size: 26, min: 16 });
        }
        if (c.k === 'train') {
          ctx.fillStyle = '#f7fbf8'; ctx.fillRect(c.x, y, c.w, rowH);
          const names = (view.trainees[`${d.date}|${center.id}`] || []).map((t) => t.name);
          multiText(ctx, names, c.x, y, c.w, rowH, C.trainText);
        }
      }
      y += rowH;
    }
    // 罫線
    ctx.strokeStyle = C.thin; ctx.lineWidth = 1.5;
    for (let i = 1; i <= dates.length; i++) { ctx.beginPath(); ctx.moveTo(x0, y0 + headH + i * rowH); ctx.lineTo(x0 + tableW, y0 + headH + i * rowH); ctx.stroke(); }
    ctx.strokeStyle = C.line;
    cols.forEach((c, i) => { if (i === 0) return; ctx.beginPath(); ctx.moveTo(c.x, y0 + (c.k === 'slot' ? routeH : 0)); ctx.lineTo(c.x, y); ctx.stroke(); });
    ctx.beginPath(); ctx.moveTo(x0 + L.dateW + L.dowW, y0 + routeH + timeH); ctx.lineTo(cols[cols.length - 1].x, y0 + routeH + timeH); ctx.stroke();
    ctx.lineWidth = 3; ctx.strokeStyle = C.navy;
    ctx.beginPath(); ctx.moveTo(x0, y0 + headH); ctx.lineTo(x0 + tableW, y0 + headH); ctx.stroke();
    ctx.strokeRect(x0, y0, tableW, y - y0);
    // フッター
    ctx.textBaseline = 'alphabetic'; ctx.font = `400 22px ${FONT}`; ctx.fillStyle = C.muted;
    ctx.textAlign = 'left'; ctx.fillText('※ シフトに変更があった場合は、最新の版をご確認ください。', M, height - M + 30);
    ctx.textAlign = 'right'; ctx.fillText(png ? meta.ym : `${pageNo} / ${pageCount}`, W - M, height - M + 30);
    return cv;
  }

  function pagesFor(view, center, dates, meta, png) {
    if (png) return [drawPage(view, center, dates, meta, 1, 1, true)];
    const maxRows = 17; // 1ページの最大行数（文字が小さくなりすぎないように分割）
    const n = Math.max(1, Math.ceil(dates.length / maxRows));
    const per = Math.ceil(dates.length / n);
    const out = [];
    for (let i = 0; i < n; i++) out.push(drawPage(view, center, dates.slice(i * per, (i + 1) * per), meta, i + 1, n, false));
    return out;
  }

  /* ---- 最小構成のPDF生成（JPEG画像をA4横ページに配置） ---- */
  function dataUrlBytes(u) { const b = atob(u.split(',')[1]); const a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
  function buildPdf(canvases) {
    const enc = new TextEncoder(); const parts = []; let len = 0; const offs = [];
    const push = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); len += b.length; };
    const obj = (n, s) => { offs[n] = len; push(`${n} 0 obj\n${s}\nendobj\n`); };
    push('%PDF-1.4\n%âãÏÓ\n');
    const n = canvases.length; const kids = [];
    for (let i = 0; i < n; i++) kids.push(`${3 + i * 3} 0 R`);
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${n} >>`);
    canvases.forEach((cv, i) => {
      const p = 3 + i * 3; const c = p + 1; const im = p + 2;
      obj(p, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /XObject << /Im0 ${im} 0 R >> >> /Contents ${c} 0 R >>`);
      const cs = 'q 842 0 0 595 0 0 cm /Im0 Do Q';
      obj(c, `<< /Length ${cs.length} >>\nstream\n${cs}\nendstream`);
      const jpg = dataUrlBytes(cv.toDataURL('image/jpeg', 0.92));
      offs[im] = len;
      push(`${im} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${cv.width} /Height ${cv.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`);
      push(jpg); push('\nendstream\nendobj\n');
    });
    const total = 3 + n * 3; const xref = len;
    let x = `xref\n0 ${total}\n0000000000 65535 f \n`;
    for (let i = 1; i < total; i++) x += `${String(offs[i]).padStart(10, '0')} 00000 n \n`;
    push(x + `trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
    return new Blob(parts, { type: 'application/pdf' });
  }
  App.buildPdf = buildPdf;

  /* ---- 出力ダイアログ ---- */
  App.openExport = async ({ versionId = null, centerId = 'all' } = {}) => {
    let versions = [];
    try { versions = (await api('GET', `/api/versions?month=${App.month}`)).versions; } catch (e) { toast(e.message, 'err'); return; }
    const md = modal({ title: `シフト表の出力（${ymLabel(App.month)}）`, body: '<div id="exForm"></div><div id="exOut" style="margin-top:14px"></div>' });
    let view = null; let srcKey = null;
    const loadView = async (src) => {
      if (srcKey === src && view) return view;
      if (src) { const v = await api('GET', `/api/versions/${src}`); view = v.snapshot.view; view._meta = { ver: v.version, at: v.created_at, final: true }; }
      else { view = await api('GET', `/api/month?month=${App.month}`); const st = view.state; view._meta = { ver: st.version, final: st.status === 'confirmed' && !st.dirty, at: null }; }
      srcKey = src; return view;
    };
    const v0 = await loadView(versionId ? String(versionId) : '');
    const centers = v0.centers;
    $('#exForm', md.el).innerHTML = `<div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(200px,1fr))">
      <label class="fl">出力する版<select class="f" id="xSrc"><option value="">現在のシフト${v0._meta.final && !versionId ? `（確定版v${v0._meta.ver}と同じ）` : '（下書き）'}</option>
        ${versions.map((x) => `<option value="${x.id}" ${String(versionId) === String(x.id) ? 'selected' : ''}>確定版 v${x.version}（${x.created_at.slice(0, 16)}）</option>`).join('')}</select></label>
      <label class="fl">センター<select class="f" id="xC"><option value="all">全センター</option>${centers.map((c) => `<option value="${c.id}" ${String(centerId) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      <label class="fl">期間<select class="f" id="xR"><option value="month">1ヶ月分</option><option value="week">1週間分</option><option value="custom">指定期間</option></select></label>
      <label class="fl">形式<select class="f" id="xF"><option value="pdf">PDF（A4横）</option><option value="png">画像（PNG）</option></select></label>
      <label class="fl hidden" id="xWw">開始日<select class="f" id="xW">${v0.dates.map((d) => `<option value="${d.date}">${d.day}日（${d.label}）〜</option>`).join('')}</select></label>
      <label class="fl hidden" id="xFw">開始日<select class="f" id="xFrom">${v0.dates.map((d) => `<option value="${d.date}">${d.day}日（${d.label}）</option>`).join('')}</select></label>
      <label class="fl hidden" id="xTw">終了日<select class="f" id="xTo">${v0.dates.map((d, i) => `<option value="${d.date}" ${i === v0.dates.length - 1 ? 'selected' : ''}>${d.day}日（${d.label}）</option>`).join('')}</select></label>
    </div>
    ${!v0._meta.final && !versionId ? `<div class="alert warn" style="margin-top:10px">${icon('info')}<div>現在のシフトは未確定（下書き）です。出力物には「下書き」と表示されます。ドライバーへの周知は確定後をおすすめします。</div></div>` : ''}
    <div class="row" style="margin-top:12px"><button class="btn primary" id="xGo">${icon('dl')}作成してプレビュー</button><span class="muted small">売上・休み希望・警告などの管理情報は出力されません。</span></div>`;
    const rSel = $('#xR', md.el);
    rSel.onchange = () => {
      $('#xWw', md.el).classList.toggle('hidden', rSel.value !== 'week');
      $('#xFw', md.el).classList.toggle('hidden', rSel.value !== 'custom');
      $('#xTw', md.el).classList.toggle('hidden', rSel.value !== 'custom');
    };
    $('#xGo', md.el).onclick = () => guard(async () => {
      const view = await loadView($('#xSrc', md.el).value);
      let dates = view.dates; let period = '1ヶ月分';
      if (rSel.value === 'week') {
        const i = dates.findIndex((d) => d.date === $('#xW', md.el).value); dates = dates.slice(i, i + 7);
      } else if (rSel.value === 'custom') {
        const a = $('#xFrom', md.el).value; const b = $('#xTo', md.el).value;
        if (a > b) throw new Error('終了日は開始日以降を選択してください。');
        dates = dates.filter((d) => d.date >= a && d.date <= b);
      }
      if (rSel.value !== 'month') period = `${Number(dates[0].date.slice(5, 7))}/${dates[0].day}〜${Number(dates[dates.length - 1].date.slice(5, 7))}/${dates[dates.length - 1].day}`;
      const cSel = $('#xC', md.el).value;
      const cs = view.centers.filter((c) => cSel === 'all' || String(c.id) === cSel);
      const mt = view._meta;
      const now = new Date();
      const meta = { ym: ymLabel(App.month), period, final: mt.final,
        verLabel: mt.final ? `確定版 v${mt.ver}` : '下書き（未確定）',
        updated: mt.at ? mt.at.slice(0, 16) : `${now.getFullYear()}/${now.getMonth() + 1}/${now.getDate()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}` };
      const png = $('#xF', md.el).value === 'png';
      const done = busy('出力データを作成しています…');
      await new Promise((r) => setTimeout(r, 30));
      try {
        const out = $('#exOut', md.el);
        const groups = cs.map((c) => ({ c, pages: pagesFor(view, c, dates, meta, png) }));
        const tag = mt.final ? `v${mt.ver}` : '下書き';
        if (png) {
          out.innerHTML = `<div class="alert ok">${icon('check')}<div>センターごとに1枚の画像を作成しました。保存してLINEなどで共有してください。</div></div><div class="previews"></div>`;
          const pv = $('.previews', out);
          groups.forEach(({ c, pages }) => {
            const url = pages[0].toDataURL('image/png');
            const fig = h(`<figure><img src="${url}" alt="${esc(c.name)}"><figcaption><span>${esc(c.name)}</span><button class="btn sm primary">${icon('dl')}PNG保存</button></figcaption></figure>`);
            $('button', fig).onclick = () => pages[0].toBlob((b) => App.download(b, `シフト_${c.name}_${App.month}_${tag}.png`), 'image/png');
            pv.appendChild(fig);
          });
        } else {
          const all = groups.flatMap((g) => g.pages);
          const blob = buildPdf(all);
          const name = `シフト_${cs.length === 1 ? cs[0].name : '全センター'}_${App.month}_${tag}.pdf`;
          out.innerHTML = `<div class="alert ok">${icon('check')}<div>PDF（A4横・${all.length}ページ）を作成しました。</div></div>
            <div class="row" style="margin-bottom:10px"><button class="btn primary" id="xPdf">${icon('dl')}PDFをダウンロード</button><span class="muted small">${(blob.size / 1024 / 1024).toFixed(1)}MB</span></div><div class="previews"></div>`;
          $('#xPdf', out).onclick = () => App.download(blob, name);
          const pv = $('.previews', out);
          all.forEach((cv, i) => pv.appendChild(h(`<figure><img src="${cv.toDataURL('image/jpeg', 0.6)}" alt="ページ${i + 1}"><figcaption><span>${i + 1}ページ</span></figcaption></figure>`)));
        }
      } finally { done(); }
    });
  };
  App._export = { pagesFor, drawPage };
})();
