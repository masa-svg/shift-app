/* 写真から取り込み（センターから送られてくるシフト表のスクリーンショット → 空き枠・決定済みの名前を反映） */
'use strict';

const PH_KIND = {
  name: { label: '名前', cls: 'ph-name' },
  blank_white: { label: '空き', cls: 'ph-need' },
  blank_yellow: { label: '空き', cls: 'ph-need ph-yellow' },
  gray: { label: '稼働なし', cls: 'ph-off' },
  orange: { label: '稼働なし', cls: 'ph-off ph-orange' },
  other: { label: '稼働なし', cls: 'ph-off' },
};

App.openPhotoImport = async () => {
  const centers = App.mv.centers;
  const cur = typeof App.shiftCenter === 'number' ? App.shiftCenter
    : (centers.find((c) => String(c.id) === localStorage.getItem('shift.photoCenter')) || centers[0]).id;
  const md = modal({ title: `写真から取り込み（${ymLabel(App.month)}）`, body: `
    <div class="muted small" style="margin-bottom:10px">センターから送られてきたシフト表の写真（スクリーンショット）を選ぶと、<b>白・黄色の空欄</b>を「こちらで埋める枠」、<b>名前が入っている枠</b>を「決定済み」、<b>グレー・オレンジ</b>を「稼働なし」として読み取ります。読み取り結果を確認・修正してから反映します。<br>読み取りはこの端末の中で行います（無料・圏外でも使えます）。1枚あたり数十秒かかることがあります。</div>
    <div class="free-entry">
      <label class="fl">センター<select class="f" id="phC">${centers.map((c) => `<option value="${c.id}" ${c.id === cur ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      <label class="fl" style="flex:1;min-width:220px">写真（4枚まで）<input class="f" type="file" id="phF" accept="image/*" multiple></label>
      <button class="btn primary" id="phRead">${icon('camera')}読み取る</button>
    </div>
    <div id="phThumbs" class="ph-thumbs"></div>
    <div id="phOut"></div>`, foot: '<button class="btn" data-c>閉じる</button><button class="btn green" id="phApply" disabled>シフトに反映</button>' });
  $('[data-c]', md.el).onclick = md.close;
  let result = null; let cells = {};
  const fileIn = $('#phF', md.el);
  fileIn.onchange = () => {
    $('#phThumbs', md.el).innerHTML = [...fileIn.files].slice(0, 4).map((f) => `<span class="badge b-gray">${esc(f.name)}</span>`).join(' ');
  };
  $('#phRead', md.el).onclick = async () => {
    const files = [...fileIn.files];
    if (!files.length) { toast('写真を選択してください', 'err'); return; }
    if (files.length > 4) { toast('写真は4枚までにしてください', 'err'); return; }
    const done = busy('写真を読み取っています…');
    try {
      result = await App.readPhotosLocal(files, Number($('#phC', md.el).value), App.month, done.text);
      cells = JSON.parse(JSON.stringify(result.cells));
      drawReview();
    } catch (e) { toast(e.message, 'err'); } finally { done(); }
  };
  $('#phC', md.el).onchange = () => {
    try { localStorage.setItem('shift.photoCenter', $('#phC', md.el).value); } catch (e) { /* noop */ } result = null; $('#phOut', md.el).innerHTML = ''; $('#phApply', md.el).disabled = true; };

  const drawReview = () => {
    const out = $('#phOut', md.el);
    const [y, m] = App.month.split('-').map(Number);
    const last = new Date(y, m, 0).getDate();
    const dates = Array.from({ length: last }, (_, i) => `${App.month}-${String(i + 1).padStart(2, '0')}`);
    const dname = Object.fromEntries(result.drivers.map((d) => [d.id, d.name]));
    const vals = Object.values(cells);
    const cnt = { need: vals.filter((c) => c.kind === 'blank_white' || c.kind === 'blank_yellow').length,
      name: vals.filter((c) => c.kind === 'name').length, off: vals.filter((c) => PH_KIND[c.kind]?.cls.includes('ph-off')).length };
    const missing = dates.filter((d) => !result.dates.includes(d));
    const unknown = [...new Set(vals.filter((c) => c.kind === 'name' && !c.driver_id && c.text !== '読取不可').map((c) => c.text))];
    out.innerHTML = `
      ${result.unmapped_columns.length ? `<div class="alert warn">${icon('warn')}<div>号車が見つからない列がありました（取り込みません）：${esc(result.unmapped_columns.join('、'))}。センター管理の号車名と写真の見出しを確認してください。</div></div>` : ''}
      ${missing.length === dates.length ? `<div class="alert err">${icon('warn')}<div>${ymLabel(App.month)}の行が写真に見つかりませんでした。対象年月と写真を確認してください。</div></div>`
        : missing.length ? `<div class="alert info">${icon('info')}<div>写真に写っていない日：${missing.map((d) => Number(d.slice(8)) + '日').join('、')}（この日は変更しません）</div></div>` : ''}
      <div class="row small" style="margin:8px 0"><b>読み取り結果</b>
        <span class="ph-cell ph-need">空き ${cnt.need}</span><span class="ph-cell ph-name">名前 ${cnt.name}</span><span class="ph-cell ph-off">稼働なし ${cnt.off}</span>
        <span class="muted">マスをクリックすると修正できます。写真と見比べて確認してください。</span></div>
      ${vals.some((c) => c.text === '読取不可') ? `<div class="alert warn">${icon('warn')}<div>文字が書かれているのに読めなかったマスがあります（「読取不可」）。写真を見て名前を入れ直してください（そのままでも「決定済み」の枠として扱い、自動作成では埋めません）。</div></div>` : ''}
      ${unknown.length ? `<div class="muted small" style="margin-bottom:6px">登録ドライバーにいない名前（決定済みの枠として、そのまま表示します）：${esc(unknown.join('、'))}</div>` : ''}
      <div class="tbl-wrap" style="max-height:52vh"><table class="grid2 ph-grid"><thead><tr><th>日付</th>${result.slots.map((s) => `<th>${esc(s.label).replace(' ', '<br>')}<br><span class="muted small">${esc(s.start || '')}</span></th>`).join('')}</tr></thead><tbody>
      ${dates.map((d) => {
        const dow = new Date(`${d}T00:00:00`).getDay();
        return `<tr><td class="${dow === 6 ? 'sat' : dow === 0 ? 'sun' : ''}">${Number(d.slice(8))}日（${DOW[dow]}）</td>${result.slots.map((s) => {
          const c = cells[`${d}|${s.id}`];
          if (!c) return `<td class="ph-cell ph-none" data-k="${d}|${s.id}">－</td>`;
          const k = PH_KIND[c.kind] || PH_KIND.other;
          const txt = c.kind === 'name' ? (c.driver_id ? dname[c.driver_id] : c.text) : k.label;
          return `<td class="ph-cell ${k.cls} ${c.kind === 'name' && !c.driver_id ? 'ph-ext' : ''}" data-k="${d}|${s.id}" title="${c.kind === 'name' && !c.driver_id ? '登録ドライバー以外' : ''}">${esc(txt || '')}</td>`;
        }).join('')}</tr>`;
      }).join('')}</tbody></table></div>`;
    $('#phApply', md.el).disabled = !Object.keys(cells).length;
    $$('td[data-k]', out).forEach((td) => td.onclick = () => editCell(td.dataset.k));
  };

  const editCell = (k) => {
    const c = cells[k] || null;
    const [d, sid] = k.split('|');
    const s = result.slots.find((x) => x.id === Number(sid));
    const em = modal({ title: `${Number(d.slice(8))}日 ${s.label}`, size: 'sm', body: `
      <div class="grid">
        <button class="btn" data-set="blank_white">空き（こちらで埋める）</button>
        <button class="btn" data-set="gray">稼働なし</button>
        <label class="fl">名前（決定済み）<input class="f" id="phN" list="phDl" value="${esc(c && c.kind === 'name' ? (c.driver_id ? result.drivers.find((x) => x.id === c.driver_id)?.name || c.text : c.text) : '')}" placeholder="名前を入力"></label>
        <datalist id="phDl">${result.drivers.map((x) => `<option value="${esc(x.name)}">`).join('')}</datalist>
        <button class="btn primary" data-set="name">この名前にする</button>
        <button class="btn" data-set="none">変更しない（取り込まない）</button>
      </div>` });
    $$('[data-set]', em.el).forEach((b) => b.onclick = () => {
      const t = b.dataset.set;
      if (t === 'none') delete cells[k];
      else if (t === 'name') {
        const nm = $('#phN', em.el).value.trim();
        if (!nm) { toast('名前を入力してください', 'err'); return; }
        const dr = result.drivers.find((x) => x.name === nm);
        cells[k] = { kind: 'name', text: nm, driver_id: dr ? dr.id : null };
      } else cells[k] = { kind: t, text: '', driver_id: null };
      em.close(); drawReview();
    });
  };

  $('#phApply', md.el).onclick = () => guard(async () => {
    const r = await api('POST', '/api/photo/apply', { center_id: Number($('#phC', md.el).value), month: App.month, cells });
    md.close();
    toast(`反映しました（空き ${r.need}・名前 ${r.name}・稼働なし ${r.closed}）。「全体自動作成」で空きが埋まります`, 'ok');
    App.renderView();
  });
};
