/* ダッシュボード・シフト管理・自動作成結果・売上管理 */
'use strict';

const CENTER_COLORS = ['#1f3a5f', '#1f7a7a', '#1e5a46', '#7a5c1f', '#6a3fa0', '#8a3b3b', '#3b6a8a', '#5a7a1f'];

/* ======================= ダッシュボード ======================= */
App.views.dashboard = async (el) => {
  const d = await api('GET', `/api/dashboard?month=${App.month}`);
  App.setState(d.state);
  const s = d.stats;
  const warnItems = [
    ...d.critical.map((i) => ({ t: 'err', m: `${i.date ? i.date.slice(5).replace('-', '/') + ' ' : ''}${i.message}` })),
    ...d.config_warnings.map((m) => ({ t: 'warn', m })),
    ...dedupe(d.warnings.map((i) => `${i.date ? i.date.slice(5).replace('-', '/') + ' ' : ''}${i.message}`)).map((m) => ({ t: 'warn', m })),
  ];
  el.innerHTML = `
  <div class="grid kpis" style="margin-bottom:16px">
    ${kpi('登録ドライバー数', d.driver_count, '名', d.driver_total !== d.driver_count ? `停止中含め${d.driver_total}名` : '')}
    ${kpi('登録センター数', d.center_count, '')}
  </div>
  <div class="card">
    <div class="card-head"><h2>対応が必要な警告</h2><span class="badge ${warnItems.length + d.shortages.length ? 'b-err' : 'b-ok'}">${warnItems.length + d.shortages.length}件</span></div>
    ${shortageHtml(d.shortages)}
    ${warnItems.length ? warnItems.slice(0, 15).map((w) => `<div class="alert ${w.t}">${icon('warn')}<div>${esc(w.m)}</div></div>`).join('') +
      (warnItems.length > 15 ? `<div class="muted small">ほか${warnItems.length - 15}件 — シフト管理画面で確認できます</div>` : '')
      : d.shortages.length ? '' : `<div class="alert ok">${icon('check')}<div>現在、対応が必要な警告はありません。</div></div>`}
  </div>
  <div class="card"><h2>毎月の作業の流れ</h2><div class="steps">
    ${['対象年月を選択', '休み希望・昼から稼働を入力', '増車予定・研修者を入力', '優先度を設定', '「全体自動作成」を押す', '全センターのシフトが完成', '人員不足・売上バランスを確認', '必要な箇所だけ手動修正', 'シフトを確定', 'PDF・画像に出力', 'LINEなどで周知']
      .map((t, i) => `<div class="step"><b>STEP${i + 1}</b>${t}</div>`).join('')}
  </div></div>`;
};
// 人員不足をセンターごとに「〇〇センター　3日 9:30-21:00 2人」の形で表示
function shortageHtml(list) {
  if (!list.length) return '';
  const hm = (t) => (t ? t.replace(/^0/, '') : '未設定');
  const groups = [];
  for (const x of list) {
    let g = groups.find((y) => y.id === x.center_id);
    if (!g) groups.push(g = { id: x.center_id, name: x.center, items: [], total: 0 });
    g.items.push(x); g.total += x.count;
  }
  return groups.map((g) => `<div class="alert err short-group">${icon('warn')}<div>
      <b>${esc(g.name)}　人員不足 ${g.total}人</b>
      <ul class="short-list">${g.items.map((x) => `<li><span>${esc(g.name)}</span>　${Number(x.date.slice(8))}日 ${hm(x.start)}-${hm(x.end)} <b>${x.count}人</b></li>`).join('')}</ul>
    </div></div>`).join('');
}
function kpi(l, v, unit, sub = '', cls = '') {
  return `<div class="kpi ${cls}"><div class="l">${esc(l)}</div><div class="v">${typeof v === 'number' ? num(v) : esc(v)}<small>${unit}</small></div>${sub ? `<div class="muted small">${esc(sub)}</div>` : ''}</div>`;
}
function dedupe(a) { return [...new Set(a)]; }

/* ======================= シフト表の描画（画面用） ======================= */
function slotOpen(slot, date) { return slot.kind !== 'extra' || (slot.open || []).includes(date); }
App.slotOpen = slotOpen;

function renderShiftTable(v, { centerId = 'all', readOnly = false, issues = {} } = {}) {
  const centers = v.centers.filter((c) => centerId === 'all' || c.id === centerId);
  let r1 = '<tr><th class="stick" rowspan="4">日付</th><th class="stick2" rowspan="4">曜</th>';
  let r2 = '<tr>'; let r3 = '<tr>'; let r4 = '<tr>';
  centers.forEach((c, ci) => {
    const slots = c.routes.flatMap((r) => r.slots);
    if (ci > 0) r1 += '<th class="gap" rowspan="4"></th>';
    r1 += `<th class="center" colspan="${slots.length + 1}">${esc(c.name)}</th>`;
    c.routes.forEach((r) => { r2 += `<th class="route" colspan="${r.slots.length}">${esc(r.name || '')}</th>`; });
    r2 += '<th class="trh" rowspan="3">研修</th>';
    slots.forEach((s) => {
      const ex = s.kind === 'extra';
      r3 += `<th class="time ${ex ? 'ex' : ''}">${ex ? '<span class="exlabel">増車</span>' : ''}${esc(s.start || '未設定')}〜${esc(s.end || '未設定')}</th>`;
      r4 += `<th class="${ex ? 'ex' : ''}">${esc(s.name)}</th>`;
    });
  });
  const head = `${r1}</tr>${r2}</tr>${r3}</tr>${r4}</tr>`;
  let body = '';
  for (const d of v.dates) {
    const cls = d.dow === 6 ? 'sat' : d.dow === 0 ? 'sun' : '';
    body += `<tr class="${cls}"><td class="d stick">${d.day}日</td><td class="w stick2">${d.label}</td>`;
    centers.forEach((c, ci) => {
      if (ci > 0) body += '<td class="gap"></td>';
      for (const r of c.routes) {
        for (const s of r.slots) {
          const k = `${d.date}|${s.id}`;
          const cell = v.cells[k];
          const open = slotOpen(s, d.date);
          const iss = issues[k];
          const isCls = iss ? (iss.sev === 'critical' ? ' crit' : ' warnc') : '';
          const title = iss ? ` title="${esc(iss.msgs.join('\n'))}"` : '';
          const ro = readOnly ? ' ro' : '';
          const hasName = cell && cell.name;
          if (!open && !hasName) {
            body += `<td class="c closed${ro}" data-k="${k}" title="${s.kind === 'extra' ? '増車なし' : ''}">－</td>`;
            continue;
          }
          if (hasName) {
            const noon = v.avail && cell.driver_id && v.avail[`${cell.driver_id}|${d.date}`] === '昼';
            body += `<td class="c filled${s.kind === 'extra' ? ' ex' : ''}${cell.manual ? ' manual' : ''}${isCls}${ro}" data-k="${k}"${title}>`
              + `${iss ? '<span class="bang">!</span>' : ''}<span class="nm">${esc(cell.name)}</span>`
              + `${noon ? '<span class="tag t-noon">昼</span>' : ''}${cell.unregistered ? '<span class="tag t-un">未登録</span>' : ''}`
              + `${cell.locked && !readOnly ? icon('lock', 'ic') : ''}</td>`;
          } else {
            body += `<td class="c empty${isCls}${ro}" data-k="${k}"${title}>${readOnly ? '' : (cell && cell.locked ? '空欄' : '未配置')}${cell && cell.locked && !readOnly ? icon('lock', 'ic') : ''}</td>`;
          }
        }
      }
      const tr = (v.trainees[`${d.date}|${c.id}`] || []).map((t) => t.name).join('、');
      body += `<td class="tr${readOnly ? ' ro' : ''}" data-t="${d.date}|${c.id}">${esc(tr)}</td>`;
    });
    body += '</tr>';
  }
  return `<table class="shift"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}
function fixStickyHeader(table) {
  const rows = $$('thead tr', table);
  let top = 0;
  rows.forEach((tr) => {
    $$('th', tr).forEach((th) => { if (!th.classList.contains('stick') && !th.classList.contains('stick2') && !th.classList.contains('gap') && !th.classList.contains('trh')) th.style.top = top + 'px'; });
    top += tr.getBoundingClientRect().height;
  });
  $$('thead th.stick, thead th.stick2, thead th.gap, thead th.trh', table).forEach((th) => {
    const rowIdx = rows.indexOf(th.parentElement);
    let t = 0; for (let i = 0; i < rowIdx; i++) t += rows[i].getBoundingClientRect().height;
    th.style.top = t + 'px';
  });
}

/* ======================= シフト管理 ======================= */
App.shiftCenter = 'all';
App.shiftVersion = null;

App.views.shift = async (el) => {
  const v = await api('GET', `/api/month?month=${App.month}`);
  App.mv = v;
  App.setState(v.state);
  let versions = [];
  try { versions = (await api('GET', `/api/versions?month=${App.month}`)).versions; } catch (e) { /* noop */ }
  const pc = App.parseHash().params.get('c');  // リンクで指定されたセンター
  if (pc) App.shiftCenter = Number(pc) || 'all';
  if (App.shiftVersion && !versions.some((x) => x.id === App.shiftVersion)) App.shiftVersion = null;
  if (App.shiftCenter !== 'all' && !v.centers.some((c) => c.id === App.shiftCenter)) App.shiftCenter = 'all';
  App.setHashParams({ c: App.shiftCenter });
  el.innerHTML = `
  <div class="card" style="padding:12px">
    <div class="row">
      <div class="tabs" style="margin:0" id="ctabs">
        <button data-c="all" class="${App.shiftCenter === 'all' ? 'on' : ''}">全センター</button>
        ${v.centers.map((c) => `<button data-c="${c.id}" class="${App.shiftCenter === c.id ? 'on' : ''}">${esc(c.name)}</button>`).join('')}
      </div>
      <span class="spacer"></span>
      <select class="f" id="verSel" aria-label="表示する版">
        <option value="">現在のシフト（編集可）</option>
        ${versions.map((x) => `<option value="${x.id}" ${App.shiftVersion === x.id ? 'selected' : ''}>確定版 v${x.version}（${x.created_at.slice(0, 16)}）</option>`).join('')}
      </select>
    </div>
    <div class="row" style="margin-top:10px" id="shiftTools"></div>
  </div>
  <div id="shiftStats"></div>
  <div id="shiftBody"></div>
  <div id="shiftIssues"></div>`;
  $$('#ctabs button').forEach((b) => b.onclick = () => {
    App.shiftCenter = b.dataset.c === 'all' ? 'all' : Number(b.dataset.c);
    App.setHashParams({ c: App.shiftCenter });
    $$('#ctabs button').forEach((x) => x.classList.toggle('on', x === b));
    drawShift();
  });
  $('#verSel').onchange = (e) => { App.shiftVersion = e.target.value ? Number(e.target.value) : null; drawShift(); };
  drawShift();
};

async function drawShift(keepScroll) {
  const wrapOld = $('#shiftWrap');
  const sc = keepScroll && wrapOld ? [wrapOld.scrollLeft, wrapOld.scrollTop] : null;
  const v = App.mv;
  const tools = $('#shiftTools'); const stats = $('#shiftStats'); const body = $('#shiftBody'); const iss = $('#shiftIssues');
  if (!tools) return;
  if (App.shiftVersion) {
    const ver = await api('GET', `/api/versions/${App.shiftVersion}`);
    const sv = ver.snapshot.view;
    tools.innerHTML = `<span class="badge b-ok">${icon('check')}確定版 v${ver.version}（${esc(ver.created_at)} / ${esc(ver.created_by || '')}）閲覧のみ</span>
      <span class="spacer"></span><button class="btn primary" id="vExport">${icon('dl')}この確定版をPDF・画像出力</button>`;
    $('#vExport').onclick = () => App.openExport({ versionId: App.shiftVersion, centerId: App.shiftCenter });
    stats.innerHTML = '';
    body.innerHTML = `<div class="shift-wrap" id="shiftWrap">${renderShiftTable(sv, { centerId: App.shiftCenter, readOnly: true })}</div>`;
    fixStickyHeader($('#shiftWrap table'));
    iss.innerHTML = '';
    return;
  }
  const issues = {};
  for (const i of v.issues) {
    if (!i.key) continue;
    const e = issues[i.key] || (issues[i.key] = { sev: 'warning', msgs: [] });
    if (i.severity === 'critical') e.sev = 'critical';
    e.msgs.push(i.message);
  }
  const crit = v.issues.filter((i) => i.severity === 'critical');
  const warn = v.issues.filter((i) => i.severity === 'warning');
  tools.innerHTML = `
    <button class="btn" id="tSug">${icon('warn')}人員不足・配置変更案</button>
    ${v.has_undo ? `<button class="btn" id="tUndo">${icon('undo')}直前の自動作成を元に戻す</button>` : ''}
    <button class="btn" id="tLock">${icon('lock')}全配置をロック</button>
    <button class="btn" id="tUnlock">${icon('unlock')}ロックを全解除</button>
    <span class="spacer"></span>
    <button class="btn" id="tPhoto">${icon('camera')}写真から取り込み</button>
    <button class="btn" id="tExport">${icon('dl')}PDF・画像出力</button>
    <button class="btn green" id="tConfirm">${icon('check')}シフトを確定</button>`;
  const s = v.stats;
  stats.innerHTML = `<div class="row" style="margin-bottom:10px">
    <span class="badge ${s.unfilled ? 'b-err' : 'b-ok'}">配置 ${s.filled}/${s.needed}（${s.rate}%）</span>
    ${s.unfilled ? `<span class="badge b-err">${icon('warn')}未配置 ${s.unfilled}枠・${s.shortage_days}日</span>` : ''}
    ${crit.length ? `<span class="badge b-err">重大な矛盾 ${crit.length}件</span>` : ''}
    ${warn.length ? `<span class="badge b-warn">注意 ${warn.length}件</span>` : ''}
    <span class="badge b-navy">最大売上差 ${yen(v.sales_summary.diff)}${v.sales_summary.provisional ? '（暫定）' : ''}</span>
    <span class="spacer"></span>
    <div class="legend">
      <span><i class="sw" style="background:#fff;border-left:3px solid #9fd0b2"></i>配置済</span>
      <span><i class="sw" style="background:var(--err-bg)"></i>未配置</span>
      <span><i class="sw" style="background:var(--extra-bg)"></i>増車</span>
      <span><i class="sw" style="background:var(--gray-bg)"></i>増車なし</span>
      <span><i class="sw" style="border-left:3px solid var(--manual)"></i>手動修正</span>
      <span>${icon('lock', '').replace('<svg', '<svg width="12" height="12" style="color:var(--manual)"')}ロック</span>
      <span class="badge b-noon">昼</span><span>昼から稼働</span>
    </div></div>`;
  body.innerHTML = `<div class="shift-wrap" id="shiftWrap">${renderShiftTable(v, { centerId: App.shiftCenter, issues })}</div>`;
  const wrap = $('#shiftWrap');
  fixStickyHeader($('table', wrap));
  if (sc) { wrap.scrollLeft = sc[0]; wrap.scrollTop = sc[1]; }
  wrap.onclick = (e) => {
    const td = e.target.closest('td.c[data-k]');
    if (td && !td.classList.contains('closed')) return openCellPop(td);
    if (td && td.classList.contains('closed')) return toast('増車設定がない日です。増車管理で設定すると配置できます。');
    const tt = e.target.closest('td.tr[data-t]');
    if (tt) return openTrainee(tt.dataset.t);
  };
  const shown = [...crit, ...warn.filter((i) => i.key)];
  const general = warn.filter((i) => !i.key);
  iss.innerHTML = (shown.length || general.length || v.config_warnings.length) ? `<div class="card" style="margin-top:16px">
    <h2>確認事項</h2>
    ${shown.slice(0, 40).map((i) => `<div class="alert ${i.severity === 'critical' ? 'err' : 'warn'}">${icon('warn')}<div><b>${i.date ? i.date.slice(5).replace('-', '/') : ''}</b> ${esc(i.message)}</div></div>`).join('')}
    ${shown.length > 40 ? `<div class="muted small">ほか ${shown.length - 40} 件</div>` : ''}
    ${dedupe([...general.map((i) => i.message), ...v.config_warnings]).map((m) => `<div class="alert warn">${icon('info')}<div>${esc(m)}</div></div>`).join('')}
  </div>` : '';
  $('#tSug').onclick = () => openSuggestions();
  $('#tExport').onclick = () => App.openExport({ centerId: App.shiftCenter });
  $('#tPhoto').onclick = () => guard(() => App.openPhotoImport());
  if ($('#tUndo')) $('#tUndo').onclick = async () => {
    if (!await confirmBox('自動作成を元に戻す', '直前の「全体自動作成」を実行する前の状態に戻します。よろしいですか？')) return;
    await guard(async () => { await api('POST', '/api/autocreate/undo', { month: App.month }); toast('自動作成前の状態に戻しました', 'ok'); reloadShift(); });
  };
  $('#tLock').onclick = () => guard(async () => { await api('POST', '/api/lock-month', { month: App.month, lock: true }); toast('配置済みの枠をすべてロックしました', 'ok'); reloadShift(); });
  $('#tUnlock').onclick = async () => {
    if (!await confirmBox('ロックの全解除', 'この月のロックをすべて解除します。\n次回の全体自動作成で、手動修正した箇所も上書きされる可能性があります。', '全解除する', true)) return;
    guard(async () => { await api('POST', '/api/lock-month', { month: App.month, lock: false }); toast('ロックを解除しました', 'ok'); reloadShift(); });
  };
  $('#tConfirm').onclick = () => confirmMonth();
}

async function reloadShift() {
  const v = await api('GET', `/api/month?month=${App.month}`);
  App.mv = v; App.setState(v.state);
  if (App.cur === 'shift') drawShift(true);
}
App.reloadShift = reloadShift;

async function confirmMonth() {
  const v = App.mv;
  const crit = v.issues.filter((i) => i.severity === 'critical');
  if (crit.length) {
    modal({ title: '確定できません', size: 'sm', body: `<div class="alert err">${icon('warn')}<div>重大な矛盾が${crit.length}件あります。修正してから確定してください。</div></div>`
      + crit.slice(0, 12).map((i) => `<div class="small">・${esc(i.date || '')} ${esc(i.message)}</div>`).join('') });
    return;
  }
  const msg = (v.stats.unfilled ? `未配置の枠が${v.stats.unfilled}枠あります（人員不足）。\n` : '')
    + `${ymLabel(App.month)}のシフトを確定し、確定版 v${(v.state.version || 0) + 1} を作成します。`;
  if (!await confirmBox('シフトの確定', msg, '確定する')) return;
  await guard(async () => {
    const r = await api('POST', '/api/confirm', { month: App.month });
    toast(`確定版 v${r.version} を作成しました`, 'ok');
    App.renderView();
  });
}

/* ---------- セル編集ポップオーバー ---------- */
let popEl = null;
App.closePop = () => { if (popEl) { popEl.remove(); popEl = null; document.removeEventListener('mousedown', outsidePop, true); } };
function outsidePop(e) { if (popEl && !popEl.contains(e.target) && !e.target.closest('td.c')) App.closePop(); }
function slotInfo(v, sid) {
  for (const c of v.centers) for (const r of c.routes) for (const s of r.slots) if (s.id === sid) return { c, r, s };
  return null;
}
async function openCellPop(td) {
  App.closePop();
  const k = td.dataset.k; const [date, sidS] = k.split('|'); const sid = Number(sidS);
  const v = App.mv; const info = slotInfo(v, sid); const cell = v.cells[k];
  const d = v.dates.find((x) => x.date === date);
  popEl = h(`<div class="pop" role="dialog">
    <div class="pop-h"><b>${d.day}日（${d.label}）${esc(info.c.name)} ${esc(info.r.name)} ${esc(info.s.name)}</b>
      <div class="muted small">${esc(info.s.start || '未設定')}〜${esc(info.s.end || '未設定')}${info.s.kind === 'extra' ? '　<span class="badge b-extra">増車</span>' : ''}　現在：${esc(cell?.name || '（空欄）')}${cell?.locked ? '（ロック中）' : ''}</div>
      <input class="f" id="popIn" placeholder="名前で絞り込み／未登録者を直接入力" style="width:100%;margin-top:8px" autocomplete="off">
    </div>
    <div class="pop-list" id="popList"><div class="muted small" style="padding:8px">候補を読み込み中…</div></div>
    <div class="pop-f">
      ${cell?.locked ? `<button class="btn sm" data-a="unlock">${icon('unlock')}ロック解除</button>` : `<button class="btn sm" data-a="lock">${icon('lock')}ロック</button>`}
      <button class="btn sm danger" data-a="clear">空欄にする</button>
      <button class="btn sm" data-a="reset" title="手動修正を取り消し、次回の自動作成に任せます">自動に任せる</button>
      <span class="spacer"></span><button class="btn sm" data-a="close">閉じる</button>
    </div></div>`);
  document.body.appendChild(popEl);
  const rc = td.getBoundingClientRect(); const pw = popEl.offsetWidth; const ph = popEl.offsetHeight;
  let left = Math.min(rc.left, window.innerWidth - pw - 8); let top = rc.bottom + 4;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, rc.top - ph - 4);
  popEl.style.left = Math.max(8, left) + 'px'; popEl.style.top = top + 'px';
  setTimeout(() => document.addEventListener('mousedown', outsidePop, true), 0);
  const act = async (body) => {
    App.closePop();
    await guard(async () => { await api('POST', '/api/cell', { date, slot_id: sid, ...body }); await reloadShift(); });
  };
  $$('.pop-f [data-a]', popEl).forEach((b) => b.onclick = () => {
    const a = b.dataset.a; if (a === 'close') return App.closePop();
    act({ action: a });
  });
  let cands = [];
  const input = $('#popIn', popEl);
  const draw = () => {
    const q = input.value.trim();
    const list = cands.filter((c) => !q || c.name.includes(q));
    const exact = cands.find((c) => c.name === q);
    $('#popList', popEl).innerHTML = (q && !exact ? `<div class="cand" data-free="1"><span class="n">「${esc(q)}」</span><span class="badge b-gray">未登録者として入力</span></div>` : '')
      + list.map((c) => `<div class="cand ${c.ok ? '' : 'ng'} ${c.current ? 'cur' : ''}" data-id="${c.driver_id}">
        <span class="n">${esc(c.name)}</span>
        <span class="badge ${c.kind === 'fixed' ? 'b-navy' : 'b-gray'}">${c.kind === 'fixed' ? '固定' : 'フリー'}</span>
        ${c.avail === '昼' ? '<span class="badge b-noon">昼</span>' : ''}
        <span class="s">${c.current ? '<b>現在の配置</b><br>' : ''}${c.notes.length ? `<span style="color:${c.ok ? 'inherit' : 'var(--err)'}">${esc(c.notes.join(' / '))}</span><br>` : ''}${c.days}日・${yen(c.sales)}</span></div>`).join('')
      || '<div class="muted small" style="padding:8px">該当するドライバーがいません</div>';
    $$('#popList .cand', popEl).forEach((row) => row.onclick = () => {
      if (row.dataset.free) return act({ action: 'set', name: q });
      act({ action: 'set', driver_id: Number(row.dataset.id) });
    });
  };
  input.oninput = draw;
  input.onkeydown = (e) => {
    if (e.key === 'Enter') {
      const q = input.value.trim(); if (!q) return;
      const exact = cands.find((c) => c.name === q);
      act(exact ? { action: 'set', driver_id: exact.driver_id } : { action: 'set', name: q });
    }
    if (e.key === 'Escape') App.closePop();
  };
  input.focus();
  try { cands = (await api('GET', `/api/candidates?date=${date}&slot_id=${sid}`)).candidates; draw(); } catch (e) { toast(e.message, 'err'); }
}

/* ---------- 研修欄 ---------- */
function openTrainee(key) {
  const [date, cidS] = key.split('|'); const cid = Number(cidS); const v = App.mv;
  const c = v.centers.find((x) => x.id === cid); const d = v.dates.find((x) => x.date === date);
  let list = (v.trainees[key] || []).map((t) => ({ driver_id: t.driver_id, name: t.name }));
  const drivers = v.drivers.filter((x) => !x.deleted);
  const m = modal({ title: `研修欄：${d.day}日（${d.label}）${c.name}`, size: 'sm', body: '<div id="trBody"></div>',
    foot: '<button class="btn" data-c>キャンセル</button><button class="btn primary" data-s>保存</button>' });
  const draw = () => {
    $('#trBody', m.el).innerHTML = `
      <div class="muted small" style="margin-bottom:8px">研修者は当日の通常便への自動配置から除外されます。研修枠は稼働台数・売上に含めません。</div>
      ${list.map((t, i) => `<div class="row" style="margin-bottom:6px"><span>${esc(t.name)}</span>${t.driver_id ? '<span class="badge b-navy">登録済</span>' : '<span class="badge b-gray">未登録</span>'}<span class="spacer"></span><button class="btn sm danger" data-del="${i}">削除</button></div>`).join('') || '<div class="muted">（未入力）</div>'}
      <div class="row" style="margin-top:12px"><input class="f" id="trIn" list="trList" placeholder="名前を入力または選択" style="flex:1"><button class="btn" id="trAdd">追加</button></div>
      <datalist id="trList">${drivers.map((x) => `<option value="${esc(x.name)}">`).join('')}</datalist>`;
    $$('[data-del]', m.el).forEach((b) => b.onclick = () => { list.splice(Number(b.dataset.del), 1); draw(); });
    const add = () => {
      const n = $('#trIn', m.el).value.trim(); if (!n) return;
      const hit = drivers.find((x) => x.name === n);
      list.push({ driver_id: hit ? hit.id : null, name: n }); draw(); $('#trIn', m.el).focus();
    };
    $('#trAdd', m.el).onclick = add;
    $('#trIn', m.el).onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
  };
  draw();
  $('[data-c]', m.el).onclick = m.close;
  $('[data-s]', m.el).onclick = () => guard(async () => {
    const pending = $('#trIn', m.el).value.trim();
    if (pending) { const hit = drivers.find((x) => x.name === pending); list.push({ driver_id: hit ? hit.id : null, name: pending }); }
    await api('POST', '/api/trainees', { date, center_id: cid, entries: list });
    m.close(); toast('研修欄を保存しました', 'ok'); reloadShift();
  });
}

/* ---------- 人員不足・配置変更案 ---------- */
function suggestionHtml(sh, si) {
  return `<div class="card" style="padding:12px;margin-bottom:10px">
    <div class="row"><b>${esc(sh.date.slice(5).replace('-', '/'))}</b><span>${esc(sh.label)}</span><span class="badge b-err">不足1名</span>${sh.locked ? '<span class="badge b-manual">ロック中の空欄</span>' : ''}</div>
    <div class="muted small" style="margin:4px 0 8px">不足理由：${esc(sh.reason)}</div>
    ${sh.suggestions.length ? sh.suggestions.map((sg, gi) => `
      <div style="border:1px solid var(--line);border-radius:6px;padding:8px;margin-top:6px">
        <div class="row"><span class="badge b-navy">${esc(sg.label)}</span><span class="small muted">変更対象 ${sg.people}名 ／ 不足改善 +${sg.improvement}</span><span class="spacer"></span>
        <button class="btn sm green" data-apply="${si}:${gi}">承認して反映</button></div>
        <table class="list small" style="margin-top:6px"><tr><th>ドライバー</th><th>変更前</th><th>変更後</th><th class="num">予定売上（前→後）</th></tr>
        ${sg.moves.map((mv) => `<tr><td>${esc(mv.name)}</td><td>${esc(mv.from)}</td><td>${esc(mv.to)}</td><td class="num">${yen(mv.sales_before)} → ${yen(mv.sales_after)}${mv.unpriced ? '<br><span class="badge b-warn">単価未設定あり</span>' : ''}</td></tr>`).join('')}</table>
      </div>`).join('') : '<div class="alert warn">' + icon('info') + '<div>配置変更候補はありません（不足枠として残します）。</div></div>'}
  </div>`;
}
App.suggestionHtml = suggestionHtml;
App.bindSuggestionApply = (root, shortages, after) => {
  $$('[data-apply]', root).forEach((b) => b.onclick = () => guard(async () => {
    const [si, gi] = b.dataset.apply.split(':').map(Number);
    await api('POST', '/api/suggestions/apply', { moves: shortages[si].suggestions[gi].moves });
    toast('配置変更を反映しました', 'ok');
    after && after();
  }));
};
async function openSuggestions() {
  const done = busy('人員不足と配置変更案を確認しています…');
  let data; try { data = await api('GET', `/api/suggestions?month=${App.month}`); } catch (e) { done(); toast(e.message, 'err'); return; } done();
  const sh = data.shortages;
  const m = modal({ title: `人員不足・配置変更案（${sh.length}枠）`, body: sh.length ? sh.map(suggestionHtml).join('') : `<div class="alert ok">${icon('check')}<div>人員不足はありません。</div></div>` });
  App.bindSuggestionApply(m.el, sh, () => { m.close(); reloadShift().then(() => openSuggestions()); });
}

/* ======================= 自動作成結果 ======================= */
App.showAutoResult = (r) => {
  const s = r.stats; const sa = r.sales;
  const drivers = [...sa.drivers].sort((a, b) => b.sales - a.sales);
  const cmap = Object.fromEntries(r.centers.map((c) => [c.id, c.name]));
  const freeCounts = r.center_counts.filter((x) => x.kind === 'free');
  const body = `
    <div class="alert ${s.unfilled ? 'warn' : 'ok'}">${icon(s.unfilled ? 'warn' : 'check')}<div>
      ${ymLabel(App.month)}の全センター・全日程を作成しました（${r.elapsed}秒・優先度 売上${r.weights.sales}%／センター${r.weights.center}%）。ロック済みの箇所は変更していません。</div></div>
    <div class="grid kpis" style="margin-bottom:12px">
      ${kpi('配置完了数', s.filled, '枠', '', 'ok')}${kpi('未配置数', s.unfilled, '枠', '', s.unfilled ? 'bad' : 'ok')}
      ${kpi('配置完了率', s.rate, '%')}${kpi('最大売上差', yen(sa.diff), sa.provisional ? '<small>暫定</small>' : '')}
    </div>
    ${sa.provisional ? `<div class="alert warn">${icon('info')}<div>売上単価が未設定の号車があるため、予定売上は設定済み単価のみで計算した暫定値です（未設定の枠は売上0円として表示）。</div></div>` : ''}
    ${r.skipped.length ? `<div class="alert err">${icon('warn')}<div>稼働開始時間が未設定の枠（${r.skipped.length}枠）は自動配置していません。センター管理で設定してください。</div></div>` : ''}
    ${r.issues.length ? `<div class="alert err">${icon('warn')}<div>ロック済み箇所などに重大な矛盾が${r.issues.length}件あります。シフト管理で確認してください。</div></div>` : ''}
    ${r.config_warnings.filter((m) => !(sa.provisional && m.startsWith('売上単価'))).map((m) => `<div class="alert warn">${icon('info')}<div>${esc(m)}</div></div>`).join('')}
    <h3 style="margin-top:14px">ドライバー別予定売上</h3>
    <div class="tbl-wrap" style="max-height:260px"><table class="list small"><tr><th>ドライバー</th><th>区分</th><th class="num">稼働日数</th><th class="num">予定売上</th><th class="num">平均との差</th></tr>
      ${drivers.map((d) => `<tr><td>${esc(d.name)}</td><td>${d.kind === 'fixed' ? '固定' : 'フリー'}</td><td class="num">${d.days}</td><td class="num">${yen(d.sales)}</td><td class="num">${d.diff_from_avg >= 0 ? '+' : ''}${num(d.diff_from_avg)}</td></tr>`).join('')}
    </table></div>
    <h3 style="margin-top:14px">センター別稼働回数（フリードライバー）</h3>
    <div class="tbl-wrap" style="max-height:220px"><table class="list small"><tr><th>ドライバー</th>${r.centers.map((c) => `<th class="num">${esc(c.name)}</th>`).join('')}</tr>
      ${freeCounts.map((x) => `<tr><td>${esc(x.name)}</td>${r.centers.map((c) => `<td class="num">${x.counts[c.id] || 0}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${r.centers.length + 1}" class="muted">フリードライバーの配置はありません</td></tr>`}
    </table></div>
    <h3 style="margin-top:14px">人員不足の警告・配置変更候補（${r.shortages.length}枠）</h3>
    ${r.shortages.length ? r.shortages.slice(0, 30).map(suggestionHtml).join('') + (r.shortages.length > 30 ? `<div class="muted small">ほか${r.shortages.length - 30}枠（シフト管理の「人員不足・配置変更案」で確認できます）</div>` : '')
      : `<div class="alert ok">${icon('check')}<div>人員不足はありません。</div></div>`}`;
  const m = modal({ title: '全体自動作成の結果', body,
    foot: `<button class="btn" data-undo>${icon('undo')}元に戻す</button><span class="spacer"></span><button class="btn primary" data-go>シフト表を確認する</button>` });
  App.bindSuggestionApply(m.el, r.shortages, () => { m.close(); App.renderView(); });
  $('[data-go]', m.el).onclick = () => { m.close(); location.hash = '#/shift'; };
  $('[data-undo]', m.el).onclick = () => guard(async () => { await api('POST', '/api/autocreate/undo', { month: App.month }); m.close(); toast('自動作成前の状態に戻しました', 'ok'); App.renderView(); });
};

/* ======================= 売上管理 ======================= */
App.views.sales = async (el) => {
  const d = await api('GET', `/api/sales?month=${App.month}`);
  const s = d.summary; const centers = d.centers;
  const rows = [...s.drivers].sort((a, b) => b.sales - a.sales);
  const prov = s.provisional ? '<small>暫定</small>' : '';
  const maxV = Math.max(1, ...rows.map((r) => r.sales));
  const ccMap = Object.fromEntries(d.center_counts.map((x) => [x.driver_id, x.counts]));
  el.innerHTML = `
  ${s.provisional ? `<div class="alert warn">${icon('info')}<div>売上単価が未設定の号車が${s.unpriced_slot_count}件あります（未設定枠への配置 ${s.unpriced_assignments}件）。表示金額は設定済み単価のみで計算した<b>暫定の予定売上</b>です。単価はセンター管理で設定できます。</div></div>` : ''}
  <div class="alert info">${icon('info')}<div>シフトに基づく予定売上です（実際の入金額・利益ではありません）。シフトを修正すると即時に再計算されます。</div></div>
  <div class="grid kpis" style="margin-bottom:16px">
    ${kpi('月間予定売上合計', yen(s.total), prov)}${kpi('平均予定売上', yen(s.avg), prov)}
    ${kpi('最高予定売上', yen(s.max), prov)}${kpi('最低予定売上', yen(s.min), prov)}${kpi('最大売上差', yen(s.diff), prov)}
  </div>
  <div class="card"><h2>ドライバー別予定売上</h2>
    <div class="tbl-wrap"><table class="list"><thead><tr><th>ドライバー</th><th>区分</th><th class="num">稼働日数</th><th class="num">予定売上</th><th class="num">1日平均</th>
      ${centers.map((c) => `<th class="num">${esc(c.name)}<br><span class="small">日数／売上</span></th>`).join('')}<th class="num">平均との差</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(r.name)}${r.deleted ? ' <span class="badge b-gray">削除済</span>' : r.status === 'paused' ? ' <span class="badge b-gray">停止中</span>' : ''}</td>
        <td>${r.kind === 'fixed' ? '<span class="badge b-navy">固定</span>' : '<span class="badge b-gray">フリー</span>'}</td>
        <td class="num">${r.days}</td><td class="num"><b>${yen(r.sales)}</b>${r.unpriced ? `<br><span class="badge b-warn">単価未設定${r.unpriced}件</span>` : ''}</td><td class="num">${yen(r.avg_per_day)}</td>
        ${centers.map((c) => { const x = r.centers[c.id] || { days: 0, sales: 0 }; return `<td class="num">${x.days}日／${yen(x.sales)}</td>`; }).join('')}
        <td class="num" style="color:${r.diff_from_avg < 0 ? 'var(--err)' : 'var(--ok)'}">${r.diff_from_avg >= 0 ? '+' : ''}${num(r.diff_from_avg)}</td></tr>`).join('') || '<tr><td colspan="9" class="muted">ドライバーが登録されていません</td></tr>'}
    </tbody></table></div></div>
  <div class="card chart"><h2>ドライバー別売上グラフ</h2>
    <div class="legend" style="margin-bottom:8px"><span><i class="sw" style="background:var(--navy-2)"></i>予定売上</span><span><i class="sw" style="background:var(--err)"></i>平均</span></div>
    ${rows.map((r) => `<div class="bar-row"><span class="bn">${esc(r.name)}</span><div class="bar-track"><div class="bar-fill" style="width:${(r.sales / maxV * 100).toFixed(1)}%"></div><div class="bar-avg" style="left:${(s.avg / maxV * 100).toFixed(1)}%"></div></div><span class="num small">${yen(r.sales)}</span></div>`).join('')}
  </div>
  <div class="card chart"><h2>センター別配置グラフ（稼働回数）</h2>
    <div class="legend" style="margin-bottom:8px">${centers.map((c, i) => `<span><i class="sw" style="background:${CENTER_COLORS[i % CENTER_COLORS.length]}"></i>${esc(c.name)}</span>`).join('')}</div>
    ${(() => { const mx = Math.max(1, ...rows.map((r) => r.days)); return rows.map((r) => { const cc = ccMap[r.driver_id] || {}; return `<div class="bar-row"><span class="bn">${esc(r.name)}${r.kind === 'fixed' ? '（固定）' : ''}</span><div class="stack" style="width:${(r.days / mx * 100).toFixed(1)}%">${centers.map((c, i) => { const n = cc[c.id] || 0; return n ? `<div style="flex:${n};background:${CENTER_COLORS[i % CENTER_COLORS.length]}" title="${esc(c.name)} ${n}回">${n}</div>` : ''; }).join('')}</div><span class="small">${r.days}日</span></div>`; }).join(''); })()}
  </div>`;
};
