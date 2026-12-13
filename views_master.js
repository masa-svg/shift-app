/* ドライバー管理・センター管理・休み希望・増車・各種設定 */
'use strict';

/* ======================= ドライバー管理 ======================= */
App.drvFilter = { q: '', center: '', showDeleted: false };
App.views.drivers = async (el) => {
  const m = await api('GET', '/api/master');
  const cmap = Object.fromEntries(m.centers.map((c) => [c.id, c.name]));
  const smap = Object.fromEntries(m.centers.flatMap((c) => c.routes.flatMap((r) => r.slots.map((x) => [x.id, (r.name ? r.name + ' ' : '') + x.name]))));
  const f = App.drvFilter;
  el.innerHTML = `
  <div class="card">
    <div class="card-head"><h2>ドライバー一覧</h2>
      <button class="btn primary" id="addDrv">＋ 新規登録</button><button class="btn" id="bulkDrv">まとめて登録</button></div>
    <div class="row" style="margin-bottom:10px">
      <input class="f" id="dq" placeholder="名前で検索" value="${esc(f.q)}" style="width:200px">
      <select class="f" id="dc"><option value="">すべてのセンター</option><option value="free" ${f.center === 'free' ? 'selected' : ''}>フリードライバーのみ</option>
        ${m.centers.map((c) => `<option value="${c.id}" ${String(f.center) === String(c.id) ? 'selected' : ''}>固定：${esc(c.name)}</option>`).join('')}</select>
      <label class="small"><input type="checkbox" id="dd" ${f.showDeleted ? 'checked' : ''}> 削除済みも表示</label>
      <span class="spacer"></span><span class="muted small" id="dcount"></span>
    </div>
    <div class="tbl-wrap"><table class="list"><thead><tr><th>ドライバー名</th><th>区分</th><th>固定センター</th><th>稼働状況</th><th>備考</th><th style="width:250px">操作</th></tr></thead><tbody id="dbody"></tbody></table></div>
  </div>`;
  const draw = () => {
    const list = m.drivers.filter((d) => (f.showDeleted || !d.deleted_at)
      && (!f.q || d.name.includes(f.q))
      && (!f.center || (f.center === 'free' ? d.kind === 'free' : d.kind === 'fixed' && String(d.fixed_center_id) === String(f.center))));
    $('#dcount').textContent = `${list.length}名表示（稼働中 ${m.drivers.filter((d) => !d.deleted_at && d.status === 'active').length}名）`;
    $('#dbody').innerHTML = list.map((d) => `<tr>
      <td><b>${esc(d.name)}</b></td>
      <td>${d.kind === 'fixed' ? '<span class="badge b-navy">固定</span>' : '<span class="badge b-gray">フリー</span>'}</td>
      <td>${d.kind === 'fixed' ? esc(cmap[d.fixed_center_id] || '（未設定・削除済み）') + (d.fixed_slot_id ? ` <span class="badge b-noon">${esc(smap[d.fixed_slot_id] || '削除済みの号車')} 固定</span>` : '') : '－'}</td>
      <td>${d.deleted_at ? '<span class="badge b-gray">削除済</span>' : d.status === 'active' ? '<span class="badge b-ok">稼働中</span>' : '<span class="badge b-warn">一時停止</span>'}</td>
      <td class="small">${esc(d.note || '')}</td>
      <td>${d.deleted_at ? `<button class="btn sm" data-r="${d.id}">復元</button>` : `
        <button class="btn sm" data-e="${d.id}">編集</button>
        <button class="btn sm" data-p="${d.id}">${d.status === 'active' ? '一時停止' : '稼働再開'}</button>
        <button class="btn sm danger" data-x="${d.id}">削除</button>`}</td></tr>`).join('')
      || '<tr><td colspan="6" class="muted">該当するドライバーがいません。「新規登録」または「まとめて登録」から追加してください。</td></tr>';
    $$('[data-e]').forEach((b) => b.onclick = () => editDriver(m, m.drivers.find((d) => d.id === Number(b.dataset.e))));
    $$('[data-p]').forEach((b) => b.onclick = () => guard(async () => {
      const d = m.drivers.find((x) => x.id === Number(b.dataset.p));
      await api('PUT', `/api/drivers/${d.id}`, { status: d.status === 'active' ? 'paused' : 'active' });
      toast(d.status === 'active' ? `${d.name}さんを一時停止しました（自動配置の対象外）` : `${d.name}さんの稼働を再開しました`, 'ok'); App.renderView();
    }));
    $$('[data-x]').forEach((b) => b.onclick = async () => {
      const d = m.drivers.find((x) => x.id === Number(b.dataset.x));
      if (!await confirmBox('ドライバーの削除', `${d.name}さんを削除します。\n過去のシフト・確定版の記録は保持されます。今後の自動配置の対象から外れます。`, '削除する', true)) return;
      guard(async () => { await api('DELETE', `/api/drivers/${d.id}`); toast('削除しました', 'ok'); App.renderView(); });
    });
    $$('[data-r]').forEach((b) => b.onclick = () => guard(async () => { await api('POST', `/api/drivers/${b.dataset.r}/restore`); toast('復元しました', 'ok'); App.renderView(); }));
  };
  draw();
  $('#dq').oninput = (e) => { f.q = e.target.value.trim(); draw(); };
  $('#dc').onchange = (e) => { f.center = e.target.value; draw(); };
  $('#dd').onchange = (e) => { f.showDeleted = e.target.checked; draw(); };
  $('#addDrv').onclick = () => editDriver(m, null);
  $('#bulkDrv').onclick = () => {
    const md = modal({ title: 'ドライバーをまとめて登録', size: 'sm', body: `
      <label class="fl">名前（1行に1名）<textarea class="f" id="bn" rows="10" placeholder="山田 太郎&#10;佐藤 花子"></textarea></label>
      <div class="row" style="margin-top:10px">${kindFields(m, { kind: 'free' })}</div>`,
      foot: '<button class="btn" data-c>キャンセル</button><button class="btn primary" data-s>登録</button>' });
    bindKind(md.el);
    $('[data-c]', md.el).onclick = md.close;
    $('[data-s]', md.el).onclick = () => guard(async () => {
      const names = $('#bn', md.el).value.split('\n').map((x) => x.trim()).filter(Boolean);
      const r = await api('POST', '/api/drivers', { names, kind: $('[name=kind]', md.el).value, fixed_center_id: $('[name=fc]', md.el).value || null });
      md.close(); toast(`${r.ids.length}名を登録しました`, 'ok'); App.renderView();
    });
  };
};
function kindFields(m, d) {
  return `<label class="fl">区分<select class="f" name="kind"><option value="free" ${d.kind !== 'fixed' ? 'selected' : ''}>フリードライバー</option><option value="fixed" ${d.kind === 'fixed' ? 'selected' : ''}>固定ドライバー</option></select></label>
    <label class="fl" data-fcw>固定センター<select class="f" name="fc"><option value="">選択してください</option>${m.centers.map((c) => `<option value="${c.id}" ${d.fixed_center_id === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
    <label class="fl" data-fsw>固定号車（任意）<select class="f" name="fs" data-cur="${d.fixed_slot_id || ''}"></select></label>`;
}
function bindKind(root, m) {
  const k = $('[name=kind]', root); const w = $('[data-fcw]', root);
  const fc = $('[name=fc]', root); const fs = $('[name=fs]', root); const fw = $('[data-fsw]', root);
  const fillSlots = () => {
    if (!fs || !m) return;
    const c = m.centers.find((x) => String(x.id) === fc.value);
    const cur = fs.value || fs.dataset.cur;
    fs.innerHTML = '<option value="">固定しない（センター内で自動割当）</option>' + (c ? c.routes.flatMap((r) => r.slots.map((s) =>
      `<option value="${s.id}" ${String(s.id) === String(cur) ? 'selected' : ''}>${esc((r.name ? r.name + ' ' : '') + s.name)}${s.start ? `（${esc(s.start)}〜${esc(s.end || '未設定')}）` : ''}</option>`)).join('') : '');
  };
  const upd = () => { w.classList.toggle('hidden', k.value !== 'fixed'); if (fw) fw.classList.toggle('hidden', k.value !== 'fixed' || !m); };
  k.onchange = upd; fc.addEventListener('change', () => { if (fs) fs.dataset.cur = ''; fillSlots(); });
  fillSlots(); upd();
}
function editDriver(m, d) {
  const md = modal({ title: d ? 'ドライバー情報の編集' : 'ドライバーの新規登録', size: 'sm', body: `
    <div class="grid">
      <label class="fl">ドライバー名<input class="f" name="name" value="${esc(d?.name || '')}"></label>
      <div class="row">${kindFields(m, d || {})}</div>
      <label class="fl">稼働状況<select class="f" name="status"><option value="active">稼働中</option><option value="paused" ${d?.status === 'paused' ? 'selected' : ''}>一時停止</option></select></label>
      <label class="fl">備考<input class="f" name="note" value="${esc(d?.note || '')}"></label>
      <div class="muted small">固定ドライバーはセンター内で号車・時間が自動で割り当てられます。固定号車を選ぶと、全体自動作成で毎日その号車に配置されます（休み希望の日を除く）。休みなどは作成後にシフト管理で手動修正できます。</div>
    </div>`, foot: '<button class="btn" data-c>キャンセル</button><button class="btn primary" data-s>保存</button>' });
  bindKind(md.el, m);
  $('[name=name]', md.el).focus();
  $('[data-c]', md.el).onclick = md.close;
  $('[data-s]', md.el).onclick = () => guard(async () => {
    const body = { name: $('[name=name]', md.el).value, kind: $('[name=kind]', md.el).value,
      fixed_center_id: $('[name=fc]', md.el).value || null, fixed_slot_id: $('[name=kind]', md.el).value === 'fixed' ? ($('[name=fs]', md.el).value || null) : null, status: $('[name=status]', md.el).value, note: $('[name=note]', md.el).value };
    if (d) await api('PUT', `/api/drivers/${d.id}`, body); else await api('POST', '/api/drivers', body);
    md.close(); toast('保存しました', 'ok'); App.renderView();
  });
}

/* ======================= センター管理 ======================= */
App.views.centers = async (el) => {
  const m = await api('GET', '/api/master');
  el.innerHTML = `
  <div class="alert info">${icon('info')}<div>変更は即時保存されます。過去の確定版シフトは、確定時点の号車・時間で保持されます。「便」は日付の偶数・奇数とは関係なく、毎日稼働する便の名称です。</div></div>
  <div class="row" style="margin-bottom:12px"><button class="btn primary" id="addC">＋ センターを追加</button></div>
  <div id="clist">${m.centers.map((c, ci) => centerCard(c, ci, m.centers.length)).join('')}</div>`;
  $('#addC').onclick = async () => {
    const md = modal({ title: 'センターの追加', size: 'sm', body: '<label class="fl">センター名<input class="f" id="cn"></label>',
      foot: '<button class="btn" data-c>キャンセル</button><button class="btn primary" data-s>追加</button>' });
    $('#cn', md.el).focus();
    $('[data-c]', md.el).onclick = md.close;
    $('[data-s]', md.el).onclick = () => guard(async () => { await api('POST', '/api/centers', { name: $('#cn', md.el).value }); md.close(); toast('追加しました', 'ok'); App.renderView(); });
  };
  const reload = () => App.renderView();
  const put = (url, body, msg = '保存しました') => guard(async () => { await api('PUT', url, body); toast(msg, 'ok'); reload(); });
  $$('[data-cf]').forEach((inp) => inp.onchange = () => put(`/api/centers/${inp.dataset.id}`, { [inp.dataset.cf]: inp.value }));
  $$('[data-cmove]').forEach((b) => b.onclick = () => {
    const [i, dir] = b.dataset.cmove.split(':').map(Number); const a = m.centers[i]; const o = m.centers[i + dir]; if (!o) return;
    guard(async () => { await api('PUT', `/api/centers/${a.id}`, { sort: o.sort === a.sort ? o.sort + dir : o.sort }); await api('PUT', `/api/centers/${o.id}`, { sort: a.sort }); reload(); });
  });
  $$('[data-cdel]').forEach((b) => b.onclick = async () => {
    const c = m.centers.find((x) => x.id === Number(b.dataset.cdel));
    if (!await confirmBox('センターの削除', `「${c.name}」を削除します。\n今後のシフトには表示されなくなります（過去の確定版は保持）。\nこのセンターを固定センターにしているドライバーは配置されなくなります。`, '削除する', true)) return;
    guard(async () => { await api('DELETE', `/api/centers/${c.id}`); toast('削除しました', 'ok'); reload(); });
  });
  $$('[data-rf]').forEach((inp) => inp.onchange = () => put(`/api/routes/${inp.dataset.id}`, { name: inp.value }));
  $$('[data-radd]').forEach((b) => b.onclick = () => guard(async () => { await api('POST', '/api/routes', { center_id: Number(b.dataset.radd), name: '新しい便' }); reload(); }));
  $$('[data-rdel]').forEach((b) => b.onclick = async () => {
    if (!await confirmBox('便の削除', 'この便と、便に含まれる号車をすべて削除します。', '削除する', true)) return;
    guard(async () => { await api('DELETE', `/api/routes/${b.dataset.rdel}`); reload(); });
  });
  $$('[data-sf]').forEach((inp) => inp.onchange = () => {
    const v = inp.type === 'checkbox' ? inp.checked : inp.value;
    put(`/api/slots/${inp.dataset.id}`, { [inp.dataset.sf]: v });
  });
  $$('[data-sadd]').forEach((b) => b.onclick = () => guard(async () => { await api('POST', '/api/slots', { route_id: Number(b.dataset.sadd), name: '新しい号車', kind: 'normal' }); reload(); }));
  $$('[data-sdel]').forEach((b) => b.onclick = async () => {
    if (!await confirmBox('号車の削除', 'この号車を削除します（過去の確定版は保持されます）。一時的に止める場合は「稼働」のチェックを外してください。', '削除する', true)) return;
    guard(async () => { await api('DELETE', `/api/slots/${b.dataset.sdel}`); reload(); });
  });
  $$('[data-smove]').forEach((b) => b.onclick = () => {
    const [rid, i, dir] = b.dataset.smove.split(':').map(Number);
    const r = m.centers.flatMap((c) => c.routes).find((x) => x.id === rid);
    const a = r.slots[i]; const o = r.slots[i + dir]; if (!o) return;
    guard(async () => {
      const sa = o.sort === a.sort ? a.sort + dir : o.sort;
      await api('PUT', `/api/slots/${a.id}`, { sort: sa }); await api('PUT', `/api/slots/${o.id}`, { sort: a.sort }); reload();
    });
  });
};
function centerCard(c, ci, n) {
  const normal = c.routes.flatMap((r) => r.slots).filter((s) => s.active && s.kind === 'normal').length;
  const extra = c.routes.flatMap((r) => r.slots).filter((s) => s.active && s.kind === 'extra').length;
  return `<div class="card">
    <div class="card-head">
      <input class="f" style="font-weight:700;font-size:16px;width:200px" data-cf="name" data-id="${c.id}" value="${esc(c.name)}" aria-label="センター名">
      <span class="badge b-navy">通常稼働 ${normal}台</span><span class="badge b-extra">増車 ${extra}台</span><span class="badge b-gray">最大 ${normal + extra}台</span>
      <span class="spacer"></span>
      <label class="small">昼から稼働の開始時間 <input class="f time" data-cf="midday_start" data-id="${c.id}" value="${esc(c.midday_start || '')}" placeholder="未設定"></label>
      <button class="btn sm icon" data-cmove="${ci}:-1" ${ci === 0 ? 'disabled' : ''} aria-label="上へ">▲</button>
      <button class="btn sm icon" data-cmove="${ci}:1" ${ci === n - 1 ? 'disabled' : ''} aria-label="下へ">▼</button>
      <button class="btn sm danger" data-cdel="${c.id}">削除</button>
    </div>
    ${!c.midday_start ? `<div class="alert warn small">${icon('warn')}<div>昼から稼働可能とする開始時間が未設定です。「昼」指定のドライバーはこのセンターに自動配置されません。</div></div>` : ''}
    ${c.routes.map((r) => `
      <div style="margin-top:10px">
        <div class="row" style="margin-bottom:6px"><label class="small">便の名称 <input class="f" data-rf="name" data-id="${r.id}" value="${esc(r.name)}" placeholder="（名称なし）" style="width:140px"></label>
          <span class="spacer"></span><button class="btn sm" data-sadd="${r.id}">＋ 号車を追加</button>${c.routes.length > 1 ? `<button class="btn sm danger" data-rdel="${r.id}">便を削除</button>` : ''}</div>
        <div class="tbl-wrap"><table class="list small"><thead><tr><th>順序</th><th>号車名</th><th>開始</th><th>終了</th><th>区分</th><th class="num">売上単価（円）</th><th>稼働</th><th></th></tr></thead><tbody>
        ${r.slots.map((s, si) => `<tr style="${s.active ? '' : 'opacity:.55'}">
          <td><button class="btn sm icon" data-smove="${r.id}:${si}:-1" ${si === 0 ? 'disabled' : ''}>▲</button><button class="btn sm icon" data-smove="${r.id}:${si}:1" ${si === r.slots.length - 1 ? 'disabled' : ''}>▼</button></td>
          <td><input class="f" style="width:100px" data-sf="name" data-id="${s.id}" value="${esc(s.name)}"></td>
          <td><input class="f time" data-sf="start" data-id="${s.id}" value="${esc(s.start || '')}" placeholder="未設定"></td>
          <td><input class="f time" data-sf="end" data-id="${s.id}" value="${esc(s.end || '')}" placeholder="未設定"></td>
          <td><select class="f" data-sf="kind" data-id="${s.id}"><option value="normal">通常</option><option value="extra" ${s.kind === 'extra' ? 'selected' : ''}>増車</option></select></td>
          <td class="num"><input class="f price" data-sf="price" data-id="${s.id}" value="${s.price ?? ''}" placeholder="未設定" inputmode="numeric"></td>
          <td><input type="checkbox" data-sf="active" data-id="${s.id}" ${s.active ? 'checked' : ''} aria-label="稼働"></td>
          <td><button class="btn sm danger" data-sdel="${s.id}">削除</button></td></tr>`).join('') || '<tr><td colspan="8" class="muted">号車がありません</td></tr>'}
        </tbody></table></div>
      </div>`).join('')}
    <div class="row" style="margin-top:10px"><button class="btn sm" data-radd="${c.id}">＋ 便を追加</button><span class="muted small">研修欄はシフト表の右端に自動で設けられます（稼働台数には含みません）。</span></div>
  </div>`;
}

/* ======================= 休み希望管理 ======================= */
App.availBrush = 'cycle';
App.views.availability = async (el) => {
  const d = await api('GET', `/api/availability?month=${App.month}`);
  const avail = d.avail; const drivers = d.drivers;
  el.innerHTML = `
  <div class="card" style="padding:12px">
    <div class="row">
      <span class="small muted">入力方法：</span>
      <div class="tabs" style="margin:0" id="brush">
        ${[['cycle', 'クリックで切替（－→休→昼）'], ['休', '休 を塗る'], ['昼', '昼 を塗る'], ['', '－ に戻す']].map(([k, l]) => `<button data-b="${k}" class="${App.availBrush === k ? 'on' : ''}">${l}</button>`).join('')}
      </div>
      <span class="spacer"></span>
      <div class="legend"><span><span class="badge b-err">休</span>休み希望</span><span><span class="badge b-noon">昼</span>昼から稼働可能</span><span><span class="badge b-gray">－</span>通常稼働可能</span></div>
    </div>
    <div class="muted small" style="margin-top:6px">ドラッグで連続入力できます。入力は自動保存されます。休み希望がない日も必ず稼働させるわけではありません。</div>
  </div>
  <div class="card" style="padding:12px">
    <h3 style="margin-top:0">ドライバーごとに入力</h3>
    <div class="free-entry">
      <label class="fl">ドライバー<select class="f" id="avDrv"><option value="">選択してください</option>${drivers.map((dr) => `<option value="${dr.id}">${esc(dr.name)}${dr.status !== 'active' ? '（停止中）' : ''}</option>`).join('')}</select></label>
      <label class="fl" style="flex:1;min-width:200px">休み希望の日<input class="f" id="avOff" placeholder="例：3, 10, 17-19" disabled></label>
      <label class="fl" style="flex:1;min-width:200px">昼から稼働の日<input class="f" id="avNoon" placeholder="例：5, 12" disabled></label>
      <button class="btn primary" id="avApply" disabled>カレンダーに反映</button>
      <button class="btn" id="avWeek" disabled>曜日で一括入力</button>
    </div>
    <div class="muted small">ドライバーを選ぶ（または下の表で名前をクリックする）と、現在の入力内容が表示されます。日にちを「,」や空白で区切って入力し（「17-19」で連続日）、「カレンダーに反映」を押すと下のカレンダーに反映・保存されます。空欄にして反映するとその月の入力が消えます。</div>
  </div>
  <div class="tbl-wrap" style="max-height:calc(100vh - 250px)"><table class="grid2" id="ag"></table></div>`;
  const tbl = $('#ag');
  const thead = `<thead><tr><th class="nmcol">ドライバー</th>${d.dates.map((x) => `<th class="${x.dow === 6 ? 'sat' : x.dow === 0 ? 'sun' : ''}">${x.day}<br>${x.label}</th>`).join('')}<th>休</th><th>昼</th></tr></thead>`;
  const cellHtml = (did, date) => {
    const v = avail[`${did}|${date}`] || '';
    return `<td class="av ${v === '休' ? 'off' : v === '昼' ? 'noon' : 'none'}" data-d="${did}" data-t="${date}">${v || '－'}</td>`;
  };
  const rowCounts = (did) => {
    let off = 0; let noon = 0;
    for (const x of d.dates) { const v = avail[`${did}|${x.date}`]; if (v === '休') off++; if (v === '昼') noon++; }
    return [off, noon];
  };
  const footer = (fc) => `<tfoot>
    <tr><td class="nmcol small"><b>稼働可能人数</b></td>${d.dates.map((x) => `<td class="sum">${fc[x.date].available}</td>`).join('')}<td></td><td></td></tr>
    <tr><td class="nmcol small">うち昼から</td>${d.dates.map((x) => `<td class="sum">${fc[x.date].midday || ''}</td>`).join('')}<td></td><td></td></tr>
    <tr><td class="nmcol small">必要枠数</td>${d.dates.map((x) => `<td class="sum">${fc[x.date].need}</td>`).join('')}<td></td><td></td></tr>
    <tr><td class="nmcol small"><b>不足見込み</b></td>${d.dates.map((x) => `<td class="sum ${fc[x.date].shortage ? 'bad' : ''}" title="条件を考慮した最大配置可能数 ${fc[x.date].max_fill}">${fc[x.date].shortage ? '▲' + fc[x.date].shortage : '0'}</td>`).join('')}<td></td><td></td></tr></tfoot>`;
  const draw = (fc) => {
    tbl.innerHTML = thead + '<tbody>' + (drivers.map((dr) => {
      const [off, noon] = rowCounts(dr.id);
      return `<tr><td class="nmcol"><a href="javascript:void 0" data-row="${dr.id}">${esc(dr.name)}</a> ${dr.status !== 'active' ? '<span class="badge b-gray">停止</span>' : ''}</td>${d.dates.map((x) => cellHtml(dr.id, x.date)).join('')}<td class="sum">${off}</td><td class="sum">${noon}</td></tr>`;
    }).join('') || `<tr><td class="nmcol muted" colspan="${d.dates.length + 3}">ドライバーが登録されていません</td></tr>`) + '</tbody>' + footer(fc);
    const short = Object.values(fc).filter((x) => x.shortage);
    const old = $('#shortWarn'); if (old) old.remove();
    if (short.length) {
      tbl.closest('.tbl-wrap').before(h(`<div class="alert err" id="shortWarn">${icon('warn')}<div>人員不足の事前警告：${short.length}日で合計${short.reduce((a, b) => a + b.shortage, 0)}枠が不足する見込みです（休み希望・昼から稼働・固定センターを考慮した計算）。</div></div>`));
    }
  };
  draw(d.forecast);
  $$('#brush button').forEach((b) => b.onclick = () => { App.availBrush = b.dataset.b; $$('#brush button').forEach((x) => x.classList.toggle('on', x === b)); });
  let painting = false; let paintVal = null; let pending = [];
  const setCell = (td, v) => {
    const k = `${td.dataset.d}|${td.dataset.t}`;
    if ((avail[k] || '') === v) return;
    if (v) avail[k] = v; else delete avail[k];
    td.className = `av ${v === '休' ? 'off' : v === '昼' ? 'noon' : 'none'}`; td.textContent = v || '－';
    pending.push({ driver_id: Number(td.dataset.d), date: td.dataset.t, value: v });
  };
  const flush = async () => {
    if (!pending.length) return;
    const ch = pending; pending = [];
    try {
      await api('POST', '/api/availability', { changes: ch });
      const fresh = await api('GET', `/api/availability?month=${App.month}`);
      if (App.cur === 'availability') draw(fresh.forecast);
    } catch (e) { toast(e.message, 'err'); App.renderView(); }
  };
  tbl.addEventListener('pointerdown', (e) => {
    const td = e.target.closest('td.av'); if (!td) return;
    e.preventDefault();
    const cur = avail[`${td.dataset.d}|${td.dataset.t}`] || '';
    paintVal = App.availBrush === 'cycle' ? ({ '': '休', '休': '昼', '昼': '' }[cur]) : App.availBrush;
    painting = true; setCell(td, paintVal);
  });
  tbl.addEventListener('pointerover', (e) => { if (!painting) return; const td = e.target.closest('td.av'); if (td) setCell(td, paintVal); });
  const stop = () => { if (painting) { painting = false; flush(); } };
  window.addEventListener('pointerup', stop, { once: false });
  const openWeekday = (dr) => {
    const md = modal({ title: `${dr.name}さんの一括入力（${ymLabel(App.month)}）`, size: 'sm', body: `
      <div class="small muted" style="margin-bottom:8px">選択した曜日をまとめて入力します。</div>
      <div class="wk-boxes" id="wk">${DOW.map((w, i) => `<label><input type="checkbox" value="${i}">${w}</label>`).join('')}</div>
      <div class="row" style="margin-top:12px"><label class="fl">入力する値<select class="f" id="wv"><option value="休">休</option><option value="昼">昼</option><option value="">－（通常稼働可能）</option></select></label></div>`,
      foot: '<button class="btn danger" data-clr>この月をすべてクリア</button><span class="spacer"></span><button class="btn" data-c>キャンセル</button><button class="btn primary" data-s>入力</button>' });
    $$('#wk label', md.el).forEach((l) => { const cb = $('input', l); cb.onchange = () => l.classList.toggle('on', cb.checked); });
    $('[data-c]', md.el).onclick = md.close;
    const applyTo = (pred, v) => {
      d.dates.filter(pred).forEach((x) => { const td = $(`td.av[data-d="${dr.id}"][data-t="${x.date}"]`, tbl); if (td) setCell(td, v); });
      md.close(); flush().then(() => pickDriver(dr.id));
    };
    $('[data-s]', md.el).onclick = () => {
      const w = $$('#wk input:checked', md.el).map((x) => Number(x.value));
      if (!w.length) { toast('曜日を選択してください', 'err'); return; }
      applyTo((x) => w.includes(x.dow), $('#wv', md.el).value);
    };
    $('[data-clr]', md.el).onclick = () => applyTo(() => true, '');
  };
  // ドライバーごとの自由記入 → カレンダーへ反映
  const avSel = $('#avDrv'); const avOff = $('#avOff'); const avNoon = $('#avNoon');
  const avBtn = $('#avApply'); const avWk = $('#avWeek');
  const pickDriver = (id) => {
    const dr = drivers.find((x) => x.id === Number(id));
    avSel.value = dr ? String(dr.id) : '';
    [avOff, avNoon, avBtn, avWk].forEach((x) => { x.disabled = !dr; });
    avOff.value = dr ? App.daysText(d.dates.filter((x) => avail[`${dr.id}|${x.date}`] === '休').map((x) => x.date)) : '';
    avNoon.value = dr ? App.daysText(d.dates.filter((x) => avail[`${dr.id}|${x.date}`] === '昼').map((x) => x.date)) : '';
    $$('tr.pick', tbl).forEach((r) => r.classList.toggle('pick', false));
    if (dr) { App.availDriver = dr.id; const td = $(`td.av[data-d="${dr.id}"]`, tbl); if (td) td.parentElement.classList.add('pick'); }
  };
  avSel.onchange = () => { pickDriver(avSel.value); avOff.focus(); };
  [avOff, avNoon].forEach((x) => { x.onkeydown = (e) => { if (e.key === 'Enter') avBtn.click(); }; });
  avWk.onclick = () => { const dr = drivers.find((x) => x.id === Number(avSel.value)); if (dr) openWeekday(dr); };
  avBtn.onclick = async () => {
    const dr = drivers.find((x) => x.id === Number(avSel.value)); if (!dr) return;
    const off = App.parseDays(avOff.value, App.month); const noon = App.parseDays(avNoon.value, App.month);
    const bad = [...off.bad, ...noon.bad];
    if (bad.length) { toast(`読み取れない日程があります：${bad.join('、')}（${ymLabel(App.month)}の日にちで入力してください）`, 'err'); return; }
    const both = [...off.dates].filter((x) => noon.dates.has(x));
    if (both.length) { toast(`${both.map((x) => Number(x.slice(8)) + '日').join('、')} が「休」と「昼」の両方に入っています`, 'err'); return; }
    for (const x of d.dates) {
      const td = $(`td.av[data-d="${dr.id}"][data-t="${x.date}"]`, tbl);
      if (td) setCell(td, off.dates.has(x.date) ? '休' : noon.dates.has(x.date) ? '昼' : '');
    }
    const n = pending.length;
    await flush();
    pickDriver(dr.id);
    toast(n ? `${dr.name}さんの休み希望をカレンダーに反映しました（休${off.dates.size}日・昼${noon.dates.size}日）` : '変更はありません', 'ok');
  };
  tbl.addEventListener('click', (e) => {
    const a = e.target.closest('[data-row]'); if (!a) return;
    pickDriver(a.dataset.row);
    avSel.scrollIntoView({ block: 'center', behavior: 'smooth' }); avOff.focus({ preventScroll: true });
  });
  if (App.availDriver) pickDriver(App.availDriver);
};

/* ======================= 増車管理 ======================= */
App.views.extras = async (el) => {
  const d = await api('GET', `/api/extras?month=${App.month}`);
  const sel = new Set();
  let selSlot = null;
  el.innerHTML = `
  <div class="alert info">${icon('info')}<div>増車枠は「増車」区分の号車です。曜日の定期設定と日付ごとの個別設定ができ、<b>日付の個別設定が曜日設定より優先</b>されます。増車の設定がない日は増車枠に自動配置しません。
  ${d.state.status === 'confirmed' ? '<br><b>このシフトは確定済みです。</b>増車を追加すると下書きに戻ります。既存の配置はそのまま維持され、追加枠の配置候補を提示します。' : ''}</div></div>
  ${d.slots.length ? '' : '<div class="alert warn">増車区分の号車がありません。センター管理で号車の区分を「増車」にしてください。</div>'}
  <div class="card">
    <h2>毎週の定期増車（曜日設定）</h2>
    ${d.slots.map((s) => `<div class="row" style="margin-bottom:8px"><span style="width:240px"><b>${esc(s.label)}</b> <span class="muted small">${esc(s.start || '未設定')}〜${esc(s.end || '未設定')}</span></span>
      <div class="wk-boxes">${DOW.map((w, i) => `<label class="${s.weekly.includes(i) ? 'on' : ''}"><input type="checkbox" data-wk="${s.id}" value="${i}" ${s.weekly.includes(i) ? 'checked' : ''}>${w}</label>`).join('')}</div></div>`).join('')}
  </div>
  <div class="card">
    <div class="card-head"><h2>日付ごとの増車設定</h2>
      <div class="legend"><span><i class="sw" style="background:#fff8ea"></i>週：曜日設定で増車</span><span><i class="sw" style="background:#ffd98a"></i>増：個別に増車</span><span><i class="sw" style="background:var(--gray-bg)"></i>×：個別に取消</span></div></div>
    <div class="free-entry">
      <label class="fl">増車枠<select class="f" id="exSlot"><option value="">選択してください</option>${d.slots.map((s) => `<option value="${s.id}">${esc(s.label)}</option>`).join('')}</select></label>
      <label class="fl" style="flex:1;min-width:240px">増車する日程（自由記入）<input class="f" id="exDays" placeholder="例：3, 5, 10-12, 20日" disabled></label>
      <button class="btn primary" id="exApply" disabled>反映</button>
    </div>
    <div class="muted small" style="margin-bottom:8px">増車枠を選ぶと、現在の増車日が入力欄に表示されます。日にちを「,」や空白で区切って入力し（「10-12」で連続日）、「反映」を押すと下の表に反映されます。表の日付をクリック（Shift／Ctrl＋クリックで複数選択）して個別に設定することもできます。</div>
    <div class="row" style="align-items:flex-start;gap:16px">
      <div class="tbl-wrap" style="flex:1;min-width:0"><table class="grid2" id="eg"></table></div>
      <div class="card" style="width:300px;margin:0" id="exSide"><div class="muted">日付を選択してください</div></div>
    </div>
  </div>`;
  const tbl = $('#eg');
  const draw = () => {
    tbl.innerHTML = `<thead><tr><th class="nmcol">増車枠</th>${d.dates.map((x) => `<th class="${x.dow === 6 ? 'sat' : x.dow === 0 ? 'sun' : ''}">${x.day}<br>${x.label}</th>`).join('')}<th>日数</th></tr></thead><tbody>`
      + d.slots.map((s) => `<tr><td class="nmcol" data-slot="${s.id}" style="cursor:pointer" title="クリックで日程を自由記入">${esc(s.label)}</td>${d.dates.map((x) => {
        const ov = s.overrides[x.date]; const wk = s.weekly.includes(x.dow);
        const st = ov === true ? 'on' : ov === false ? 'off' : wk ? 'wk' : '';
        const label = ov === true ? '増' : ov === false ? '×' : wk ? '週' : '';
        const k = `${s.id}|${x.date}`;
        return `<td class="ex ${st} ${sel.has(k) ? 'sel' : ''}" data-k="${k}" title="${esc(s.filled[x.date] || '')}">${label}</td>`;
      }).join('')}<td class="sum">${s.open.length}</td></tr>`).join('') + '</tbody>';
  };
  draw();
  const side = async () => {
    const box = $('#exSide');
    if (!sel.size) { box.innerHTML = '<div class="muted">日付を選択してください</div>'; return; }
    const keys = [...sel].sort();
    const [sid, date] = keys[0].split('|');
    const s = d.slots.find((x) => x.id === Number(sid));
    box.innerHTML = `<h3>${keys.length}件を選択中</h3><div class="small muted">${esc(s.label)}：${keys.map((k) => k.split('|')[1].slice(8) + '日').join('、')}</div>
      <div class="grid" style="margin:10px 0">
        <button class="btn primary" data-st="on">＋ 増車する</button>
        <button class="btn danger" data-st="off">増車を取り消す</button>
        <button class="btn" data-st="inherit">曜日設定に従う</button></div>
      <div id="exCand"></div>`;
    $$('[data-st]', box).forEach((b) => b.onclick = () => guard(async () => {
      const bySlot = {};
      keys.forEach((k) => { const [a, dt] = k.split('|'); (bySlot[a] = bySlot[a] || []).push(dt); });
      for (const [a, dates] of Object.entries(bySlot)) await api('POST', '/api/extras/dates', { slot_id: Number(a), dates, state: b.dataset.st });
      toast(b.dataset.st === 'on' ? '増車を設定しました' : b.dataset.st === 'off' ? '増車を取り消しました' : '曜日設定に戻しました', 'ok');
      App.renderView();
    }));
    if (keys.length === 1 && s.open.includes(date)) {
      const cand = $('#exCand', box);
      cand.innerHTML = '<div class="muted small">配置可能なドライバーを抽出中…</div>';
      try {
        const c = (await api('GET', `/api/candidates?date=${date}&slot_id=${sid}`)).candidates;
        const ok = c.filter((x) => x.ok);
        cand.innerHTML = `<h3>${date.slice(5).replace('-', '/')} の配置可能ドライバー（${ok.length}名）</h3>
          <div class="small muted" style="margin-bottom:6px">現在：${esc(s.filled[date] || '未配置')}</div>
          ${ok.slice(0, 12).map((x) => `<div class="row small" style="margin-bottom:4px"><span>${esc(x.name)}</span><span class="spacer"></span><span class="muted">${x.days}日・${yen(x.sales)}</span><button class="btn sm" data-put="${x.driver_id}">配置</button></div>`).join('') || '<div class="muted small">当日配置可能なドライバーはいません（他の枠からの移動はシフト管理の配置変更案で確認できます）。</div>'}`;
        $$('[data-put]', cand).forEach((b) => b.onclick = () => guard(async () => {
          await api('POST', '/api/cell', { date, slot_id: Number(sid), action: 'set', driver_id: Number(b.dataset.put) });
          toast('配置しました', 'ok'); App.renderView();
        }));
      } catch (e) { cand.innerHTML = `<div class="alert err">${esc(e.message)}</div>`; }
    }
  };
  tbl.onclick = (e) => {
    const td = e.target.closest('td.ex'); if (!td) return;
    const k = td.dataset.k;
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      const sid = k.split('|')[0];
      [...sel].forEach((x) => { if (x.split('|')[0] !== sid) sel.delete(x); });
      if (sel.has(k)) sel.delete(k); else sel.add(k);
    } else { sel.clear(); sel.add(k); }
    draw(); side();
  };
  // 日程の自由記入
  const exSel = $('#exSlot'); const exIn = $('#exDays'); const exBtn = $('#exApply');
  const pickSlot = (sid) => {
    exSel.value = sid ? String(sid) : '';
    const s = d.slots.find((x) => x.id === Number(sid));
    exIn.disabled = exBtn.disabled = !s;
    exIn.value = s ? App.daysText(s.open) : '';
    if (s) { exIn.focus(); App.extraSlot = s.id; }
  };
  exSel.onchange = () => pickSlot(exSel.value);
  tbl.addEventListener('click', (e) => { const n = e.target.closest('td.nmcol[data-slot]'); if (n) pickSlot(n.dataset.slot); });
  exIn.onkeydown = (e) => { if (e.key === 'Enter') exBtn.click(); };
  exBtn.onclick = () => guard(async () => {
    const s = d.slots.find((x) => x.id === Number(exSel.value)); if (!s) return;
    const { dates, bad } = App.parseDays(exIn.value, App.month);
    if (bad.length) { toast(`読み取れない日程があります：${bad.join('、')}（${ymLabel(App.month)}の日にちで入力してください）`, 'err'); return; }
    const by = { on: [], off: [], inherit: [] };
    for (const x of d.dates) {
      const want = dates.has(x.date); const wk = s.weekly.includes(x.dow);
      const target = want === wk ? 'inherit' : want ? 'on' : 'off';
      const cur = s.overrides[x.date] === true ? 'on' : s.overrides[x.date] === false ? 'off' : 'inherit';
      if (cur !== target) by[target].push(x.date);
    }
    for (const [st, ds] of Object.entries(by)) if (ds.length) await api('POST', '/api/extras/dates', { slot_id: s.id, dates: ds, state: st });
    toast(`${s.label} の増車日程を反映しました（${dates.size}日）`, 'ok');
    App.renderView();
  });
  if (App.extraSlot && d.slots.some((x) => x.id === App.extraSlot)) pickSlot(App.extraSlot);
  $$('[data-wk]').forEach((cb) => cb.onchange = () => guard(async () => {
    const sid = Number(cb.dataset.wk);
    const w = $$(`[data-wk="${sid}"]:checked`).map((x) => Number(x.value));
    await api('POST', '/api/extras/weekly', { slot_id: sid, weekdays: w, month: App.month });
    toast('曜日設定を保存しました', 'ok'); App.renderView();
  }));
};

/* ======================= 各種設定・出力管理 ======================= */
App.views.settings = async (el) => {
  const m = await api('GET', '/api/master');
  const w = m.settings.weights?.sales ?? 70; const sf = m.settings.safety || {};
  el.innerHTML = `
  <div class="card">
    <h2>iPad・iPhone の自動同期</h2>
    <div class="muted small" style="margin-bottom:8px">データはこの端末の中に保存され、圏外でも使えます。同期のアカウントでログインしておくと、ネットにつながったときに、もう1台の端末と自動で同じ内容になります（同じところを2台で直した場合は、後から直したほうが残ります）。</div>
    <div id="syncBox" class="small muted">確認中…</div>
  </div>
  <div class="card">
    <h2>自動配置の優先度</h2>
    <div class="muted small" style="margin-bottom:10px">最適化の評価に使う重みです（実際の配置割合や売上差を保証するものではありません）。売上差とセンター配置回数差は単位が異なるため、平均単価で正規化して評価します。休み希望・固定センター・重複防止などの必須条件は変わりません。</div>
    <div class="row" style="gap:16px">
      <div style="flex:1;min-width:260px">
        <input type="range" min="0" max="100" step="5" value="${w}" id="wr" style="width:100%" aria-label="売上均等化の割合">
        <div class="row"><span>売上均等化 <b id="ws">${w}</b>%</span><span class="spacer"></span><span>センター均等化 <b id="wc">${100 - w}</b>%</span></div>
      </div>
      <div class="row"><button class="btn sm" data-pre="80">売上重視 80/20</button><button class="btn sm" data-pre="50">バランス 50/50</button><button class="btn sm" data-pre="20">センター重視 20/80</button><button class="btn sm" data-pre="70">初期設定 70/30</button></div>
    </div>
  </div>
  <div class="card">
    <h2>シフト出力（PDF・画像）</h2>
    <div class="muted small" style="margin-bottom:10px">ドライバー共有用です。売上・休み希望・警告などの管理情報は出力されません。</div>
    <button class="btn primary" id="sExport">${icon('dl')}PDF・画像を作成</button>
  </div>
  <div class="card">
    <h2>法令・安全上の稼働制限</h2>
    <div class="muted small" style="margin-bottom:10px">適用される法令・社内の安全基準に合わせて設定してください。空欄の項目は制限なしとして扱います。設定すると自動作成で必ず守られ、手動修正で違反した場合は確定できません。</div>
    <div class="row" style="gap:16px">
      <label class="fl">最大連続稼働日数<input class="f" id="sc" type="number" min="1" max="31" value="${sf.max_consecutive ?? ''}" placeholder="未設定"></label>
      <label class="fl">月間最大稼働日数<input class="f" id="sm" type="number" min="1" max="31" value="${sf.max_days_month ?? ''}" placeholder="未設定"></label>
      <label class="fl">勤務間の最低休息時間（時間）<input class="f" id="sr" type="number" min="1" max="24" step="0.5" value="${sf.min_rest_hours ?? ''}" placeholder="未設定"></label>
      <button class="btn primary" id="sSave" style="align-self:flex-end">保存</button>
    </div>
  </div>
  <div class="card">
    <h2>データ保存・バックアップ</h2>
    <div class="muted small" style="margin-bottom:10px">入力内容はその都度この端末に自動保存されます。念のため、月に一度は「バックアップをダウンロード」でファイルに保存しておくと安心です（Mac 版からの引っ越しも「バックアップから復元」で行えます）。</div>
    <div class="row">
      <button class="btn" id="bDl">${icon('dl')}バックアップをダウンロード</button>
      <label class="btn">バックアップから復元<input type="file" id="bUp" accept=".json,application/json" class="hidden"></label>
    </div>
  </div>
  <div class="card"><div class="card-head"><h2>変更履歴</h2><button class="btn sm" id="hLoad">表示する</button></div><div id="hist"></div></div>`;
  App.renderSyncBox();
  const wr = $('#wr'); let timer;
  const setW = (v, save = true) => {
    wr.value = v; $('#ws').textContent = v; $('#wc').textContent = 100 - v;
    if (save) { clearTimeout(timer); timer = setTimeout(() => guard(async () => { await api('PUT', '/api/settings', { weights: { sales: Number(v) } }); toast(`優先度を 売上${v}%／センター${100 - v}% に設定しました`, 'ok'); }), 400); }
  };
  wr.oninput = () => setW(Number(wr.value));
  $$('[data-pre]').forEach((b) => b.onclick = () => setW(Number(b.dataset.pre)));
  $('#sExport').onclick = () => App.openExport({});
  $('#sSave').onclick = () => guard(async () => {
    await api('PUT', '/api/settings', { safety: { max_consecutive: $('#sc').value, max_days_month: $('#sm').value, min_rest_hours: $('#sr').value } });
    toast('稼働制限を保存しました', 'ok');
  });
  $('#bDl').onclick = () => guard(async () => {
    const data = await api('GET', '/api/backup');
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
    App.download(blob, `shift-backup-${new Date().toISOString().slice(0, 10)}.json`);
  });
  $('#bUp').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    let data; try { data = JSON.parse(await f.text()); } catch (ex) { toast('ファイルを読み込めません（JSON形式ではありません）', 'err'); return; }
    if (!await confirmBox('バックアップからの復元', `「${f.name}」の内容で、現在のデータをすべて置き換えます。\n同期中の場合は、もう1台の端末も同じ内容になります。`, '復元する', true)) return;
    guard(async () => { await api('POST', '/api/restore', { data }); toast('復元しました', 'ok'); App.renderView(); });
  };
  $('#hLoad').onclick = () => guard(async () => {
    const r = await api('GET', '/api/history?limit=200');
    $('#hist').innerHTML = `<div class="tbl-wrap" style="max-height:400px"><table class="list small"><tr><th>日時</th><th>操作者</th><th>操作</th><th>内容</th></tr>
      ${r.history.map((x) => `<tr><td>${esc(x.ts)}</td><td>${esc(x.user || '')}</td><td>${esc(x.action)}</td><td style="max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(x.detail || '')}">${esc(x.detail || '')}</td></tr>`).join('')}</table></div>`;
  });
};

/* ---------- 自動同期の設定 ---------- */
App.renderSyncBox = async () => {
  const box = $('#syncBox'); if (!box) return;
  let st; try { st = await api('GET', '/api/sync/status'); } catch (e) { box.textContent = e.message; return; }
  App.showSync(st);
  if (!st.configured) {
    box.innerHTML = `<div class="alert warn">${icon('warn')}<div>同期の接続先（Firebase）がまだ設定されていません。設定が済むまでは、この端末の中だけで使えます。</div></div>`;
    return;
  }
  if (!st.email) {
    box.innerHTML = `<form id="syncForm" class="row" style="gap:8px;align-items:flex-end">
      <label class="fl">メールアドレス<input class="f" type="email" name="email" autocomplete="username" required></label>
      <label class="fl">パスワード<input class="f" type="password" name="password" autocomplete="current-password" required></label>
      <button class="btn primary" type="submit">ログインして同期を始める</button></form>
      <div class="muted small" style="margin-top:6px">Firebase で作った同期用アカウントです。iPad・iPhone の両方で、同じアカウントでログインしてください。</div>`;
    $('#syncForm').onsubmit = (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      guard(async () => {
        const done = busy('ログインして同期しています…');
        try { App.showSync(await api('POST', '/api/sync/login', { email: f.get('email'), password: f.get('password') })); } finally { done(); }
        toast('同期を始めました', 'ok'); App.renderView();
      });
    };
    return;
  }
  const when = st.lastSync ? new Date(st.lastSync).toLocaleString('ja-JP') : '未';
  box.innerHTML = `<div class="row" style="gap:12px">
      <span class="badge ${st.lastError ? 'b-warn' : st.pending ? 'b-gray' : 'b-ok'}">${st.lastError ? '要確認' : st.pending ? '送信待ちあり' : '同期済み'}</span>
      <span>アカウント：${esc(st.email)}</span><span>最後の同期：${esc(when)}</span><span>送信待ち：${st.pending}件</span></div>
    ${st.lastError ? `<div class="alert warn" style="margin-top:8px">${icon('warn')}<div>${esc(st.lastError)}</div></div>` : ''}
    <div class="row" style="margin-top:8px"><button class="btn" id="syncNow">今すぐ同期</button><button class="btn danger sm" id="syncOut">この端末の同期をやめる</button></div>`;
  $('#syncNow').onclick = () => guard(async () => {
    const done = busy('同期しています…');
    try { App.showSync(await api('POST', '/api/sync/now', {})); } finally { done(); }
    App.renderView();
  });
  $('#syncOut').onclick = async () => {
    if (!await confirmBox('同期をやめますか？', 'この端末のデータは残りますが、もう1台との同期は止まります。', 'やめる', true)) return;
    guard(async () => { App.showSync(await api('POST', '/api/sync/logout', {})); App.renderSyncBox(); });
  };
};
