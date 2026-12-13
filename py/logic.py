"""シフト業務ロジック: 稼働条件判定・検証・自動作成（制約付き最適化）・配置変更提案・集計。"""
import calendar
import datetime
import json
import math
import random
import re
import time
from collections import defaultdict

DOW_JA = ['日', '月', '火', '水', '木', '金', '土']  # 0=日曜


class AppError(Exception):
    """利用者に表示するエラー。"""

    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def parse_month(month):
    m = re.fullmatch(r'(\d{4})-(\d{2})', month or '')
    if not m:
        raise AppError('対象年月の形式が正しくありません（例: 2026-12）')
    y, mo = int(m.group(1)), int(m.group(2))
    if not (1 <= mo <= 12 and 2000 <= y <= 2100):
        raise AppError('対象年月が範囲外です。')
    return y, mo


def month_dates(month):
    y, m = parse_month(month)
    n = calendar.monthrange(y, m)[1]  # うるう年も calendar が判定
    return [datetime.date(y, m, d) for d in range(1, n + 1)]


def parse_date(s):
    try:
        return datetime.date.fromisoformat(s)
    except (TypeError, ValueError):
        raise AppError(f'日付の形式が正しくありません: {s}')


def tmin(s):
    if not s:
        return None
    m = re.fullmatch(r'(\d{1,2}):(\d{2})', s)
    if not m:
        return None
    return int(m.group(1)) * 60 + int(m.group(2))


def valid_time(s):
    if s in (None, ''):
        return None
    m = re.fullmatch(r'(\d{1,2}):(\d{2})', str(s).strip())
    if not m or int(m.group(1)) > 29 or int(m.group(2)) > 59:
        raise AppError(f'時刻の形式が正しくありません（例: 9:30）: {s}')
    return f'{int(m.group(1)):02d}:{m.group(2)}'


def dow0(d):
    return (d.weekday() + 1) % 7


def load_settings(conn):
    out = {}
    for r in conn.execute('SELECT key, value FROM settings'):
        out[r['key']] = json.loads(r['value'])
    return out


def ckey(date, slot_id):
    return f'{date}|{slot_id}'


class Ctx:
    """1か月分のシフト判定に必要なデータをまとめて読み込む。"""

    def __init__(self, conn, month):
        self.conn = conn
        self.month = month
        self.dates = month_dates(month)
        self.iso = [d.isoformat() for d in self.dates]
        self.ord_of = {d.isoformat(): d.toordinal() for d in self.dates}
        self.first_ord = self.dates[0].toordinal()
        self.last_ord = self.dates[-1].toordinal()
        st = load_settings(conn)
        self.weights = st.get('weights') or {'sales': 70}
        self.safety = st.get('safety') or {}

        self.all_centers = {r['id']: dict(r) for r in conn.execute('SELECT * FROM centers')}
        self.centers = [dict(r) for r in conn.execute(
            'SELECT * FROM centers WHERE deleted=0 ORDER BY sort, id')]
        self.center_ids = [c['id'] for c in self.centers]
        self.routes = [dict(r) for r in conn.execute(
            'SELECT r.* FROM routes r JOIN centers c ON c.id=r.center_id '
            'WHERE r.deleted=0 AND c.deleted=0 ORDER BY c.sort, c.id, r.sort, r.id')]
        self.slot_by_id = {}
        for r in conn.execute('SELECT s.*, r.name AS route_name FROM slots s '
                              'LEFT JOIN routes r ON r.id=s.route_id'):
            s = dict(r)
            s['_s'] = tmin(s['start'])
            s['_e'] = tmin(s['end'])
            self.slot_by_id[s['id']] = s
        self.slots = [self.slot_by_id[r['id']] for r in conn.execute(
            'SELECT s.id FROM slots s JOIN routes r ON r.id=s.route_id JOIN centers c ON c.id=s.center_id '
            'WHERE s.deleted=0 AND r.deleted=0 AND c.deleted=0 '
            'ORDER BY c.sort, c.id, r.sort, r.id, s.sort, s.id')]
        self.drivers = {r['id']: dict(r) for r in conn.execute('SELECT * FROM drivers ORDER BY sort, id')}
        self.active_ids = [d['id'] for d in self.drivers.values()
                           if not d['deleted_at'] and d['status'] == 'active']

        first, last = self.iso[0], self.iso[-1]
        self.avail = {}
        for r in conn.execute('SELECT * FROM availability WHERE date BETWEEN ? AND ?', (first, last)):
            self.avail[(r['driver_id'], r['date'])] = r['value']
        self.weekly = defaultdict(set)
        for r in conn.execute('SELECT * FROM extra_weekly'):
            self.weekly[r['slot_id']].add(r['weekday'])
        self.extra_date = {}
        for r in conn.execute('SELECT * FROM extra_dates WHERE date BETWEEN ? AND ?', (first, last)):
            self.extra_date[(r['slot_id'], r['date'])] = bool(r['enabled'])
        self.assign = {}
        for r in conn.execute('SELECT * FROM assignments WHERE date BETWEEN ? AND ?', (first, last)):
            a = dict(r)
            if a.get('source') == 'photo':
                a['locked'] = 1
            self.assign[ckey(r['date'], r['slot_id'])] = a
        self.trainees = defaultdict(list)
        self.trainee_ids = defaultdict(set)
        for r in conn.execute('SELECT * FROM trainees WHERE date BETWEEN ? AND ? ORDER BY id', (first, last)):
            self.trainees[r['date']].append(dict(r))
            if r['driver_id']:
                self.trainee_ids[r['date']].add(r['driver_id'])
        # 前後14日間の稼働（連続稼働日数・休息時間の確認用）
        lo = (self.dates[0] - datetime.timedelta(days=14)).isoformat()
        hi = (self.dates[-1] + datetime.timedelta(days=14)).isoformat()
        self.outside = defaultdict(dict)
        for r in conn.execute('SELECT * FROM assignments WHERE driver_id IS NOT NULL AND '
                              '((date >= ? AND date < ?) OR (date > ? AND date <= ?))', (lo, first, last, hi)):
            s = self.slot_by_id.get(r['slot_id'])
            if s:
                self.outside[r['driver_id']][datetime.date.fromisoformat(r['date']).toordinal()] = s
        row = conn.execute('SELECT * FROM month_state WHERE month=?', (month,)).fetchone()
        self.state = dict(row) if row else {'month': month, 'status': 'draft', 'version': 0, 'dirty': 0}

    # ---- 枠の稼働判定 -------------------------------------------------
    def extra_enabled(self, slot_id, date):
        v = self.extra_date.get((slot_id, date))
        if v is not None:  # 日付個別設定が曜日設定より優先
            return v
        return dow0(datetime.date.fromisoformat(date)) in self.weekly.get(slot_id, ())

    def is_open(self, date, slot):
        if slot['deleted'] or not slot['active']:
            return False
        c = self.all_centers.get(slot['center_id'])
        if not c or c['deleted']:
            return False
        if slot['kind'] == 'normal':
            return self.extra_date.get((slot['id'], date)) is not False
        return self.extra_enabled(slot['id'], date)

    def open_slots(self, date):
        return [s for s in self.slots if self.is_open(date, s)]

    def driver_name(self, did):
        d = self.drivers.get(did)
        return d['name'] if d else f'(ID:{did})'

    def cell_name(self, a):
        if not a:
            return ''
        if a.get('driver_id'):
            return self.driver_name(a['driver_id'])
        return a.get('free_name') or ''

    def slot_label(self, slot):
        c = self.all_centers.get(slot['center_id'], {})
        r = slot.get('route_name') or ''
        return f"{c.get('name', '')} {r + ' ' if r else ''}{slot['name']}".strip()

    # ---- 個人条件の判定（他の配置状況は見ない） ----------------------
    def static_ok(self, did, date, slot):
        d = self.drivers.get(did)
        if not d:
            return False, 'unknown', '登録されていないドライバー'
        if d['deleted_at']:
            return False, 'deleted', '削除済みドライバー'
        if d['status'] != 'active':
            return False, 'paused', '一時停止中'
        a = self.avail.get((did, date))
        if a == '休':
            return False, 'off', '休み希望'
        if d['kind'] == 'fixed' and d['fixed_center_id'] != slot['center_id']:
            return False, 'fixed', '固定センター外'
        if a == '昼':
            c = self.all_centers.get(slot['center_id'], {})
            ms = tmin(c.get('midday_start'))
            if ms is None:
                return False, 'midday_unset', '昼から稼働（センターの昼開始時間が未設定）'
            if slot['_s'] is None or slot['_s'] < ms:
                return False, 'midday', '昼から稼働（朝の便は不可）'
        if did in self.trainee_ids.get(date, ()):
            return False, 'trainee', '研修欄に登録済み'
        return True, None, ''

    # ---- 法令・安全上の制限（設定された場合のみ） ----------------------
    def safety_ok(self, did, o, slot, wmap):
        s = self.safety
        mc = s.get('max_consecutive')
        if mc:
            run = 1
            t = o - 1
            while t in wmap:
                run += 1
                t -= 1
            t = o + 1
            while t in wmap:
                run += 1
                t += 1
            if run > mc:
                return False, f'連続稼働日数の上限（{mc}日）を超えます'
        md = s.get('max_days_month')
        if md:
            n = sum(1 for t in wmap if t != o and self.first_ord <= t <= self.last_ord) + 1
            if n > md:
                return False, f'月間稼働日数の上限（{md}日）を超えます'
        mr = s.get('min_rest_hours')
        if mr:
            need = float(mr) * 60
            prev = wmap.get(o - 1)
            if prev is not None:
                if prev['_e'] is None or slot['_s'] is None:
                    return False, '終了時間が未設定のため休息時間を確認できません'
                if (1440 - prev['_e']) + slot['_s'] < need:
                    return False, f'勤務間の休息時間（{mr}時間）が不足します'
            nxt = wmap.get(o + 1)
            if nxt is not None:
                if slot['_e'] is None or nxt['_s'] is None:
                    return False, '終了時間が未設定のため休息時間を確認できません'
                if (1440 - slot['_e']) + nxt['_s'] < need:
                    return False, f'勤務間の休息時間（{mr}時間）が不足します'
        return True, ''

    def work_maps(self, exclude_unlocked=False):
        wm = defaultdict(dict)
        for did, m in self.outside.items():
            wm[did].update(m)
        for k, a in self.assign.items():
            if not a['driver_id'] or (exclude_unlocked and not a['locked']):
                continue
            s = self.slot_by_id.get(a['slot_id'])
            if s:
                wm[a['driver_id']][self.ord_of[a['date']]] = s
        return wm

    def busy_map(self):
        """date -> {driver_id: cell_key}"""
        busy = defaultdict(dict)
        for k, a in self.assign.items():
            if a['driver_id']:
                busy[a['date']][a['driver_id']] = k
        return busy


# ======================================================================
# 集計
# ======================================================================

def sales_summary(ctx):
    per = {}

    def ent(did):
        if did not in per:
            d = ctx.drivers.get(did, {})
            per[did] = {'driver_id': did, 'name': d.get('name', f'(ID:{did})'), 'kind': d.get('kind'),
                        'status': d.get('status'), 'deleted': bool(d.get('deleted_at')),
                        'days': 0, 'sales': 0, 'unpriced': 0, 'centers': {}}
        return per[did]

    for did in ctx.active_ids:
        ent(did)
    for k, a in ctx.assign.items():
        if not a['driver_id']:
            continue
        s = ctx.slot_by_id.get(a['slot_id'])
        if not s:
            continue
        e = ent(a['driver_id'])
        e['days'] += 1
        c = e['centers'].setdefault(str(s['center_id']), {'days': 0, 'sales': 0})
        c['days'] += 1
        if s['price'] is None:
            e['unpriced'] += 1
        else:
            e['sales'] += s['price']
            c['sales'] += s['price']
    rows = list(per.values())
    vals = [r['sales'] for r in rows]
    total = sum(vals)
    avg = total / len(vals) if vals else 0
    for r in rows:
        r['avg_per_day'] = round(r['sales'] / r['days']) if r['days'] else 0
        r['diff_from_avg'] = round(r['sales'] - avg)
    unpriced_total = sum(r['unpriced'] for r in rows)
    unpriced_slots = [s['id'] for s in ctx.slots if s['price'] is None and s['active']]
    return {
        'drivers': rows,
        'total': total, 'avg': round(avg),
        'max': max(vals) if vals else 0, 'min': min(vals) if vals else 0,
        'diff': (max(vals) - min(vals)) if vals else 0,
        'unpriced_assignments': unpriced_total,
        'unpriced_slot_count': len(unpriced_slots),
        'provisional': unpriced_total > 0 or len(unpriced_slots) > 0,
    }


def center_counts(ctx):
    """フリードライバーのセンター別稼働回数"""
    out = {}
    for k, a in ctx.assign.items():
        if not a['driver_id']:
            continue
        d = ctx.drivers.get(a['driver_id'])
        s = ctx.slot_by_id.get(a['slot_id'])
        if not d or not s:
            continue
        e = out.setdefault(a['driver_id'], {'driver_id': a['driver_id'], 'name': d['name'],
                                             'kind': d['kind'], 'counts': {}})
        e['counts'][str(s['center_id'])] = e['counts'].get(str(s['center_id']), 0) + 1
    return list(out.values())


def shortage_list(ctx):
    """センター別・日別・時間帯別の未配置人数（ダッシュボード通知用）。"""
    cnt = defaultdict(int)
    for date in ctx.iso:
        for s in ctx.open_slots(date):
            a = ctx.assign.get(ckey(date, s['id']))
            if not (a and (a['driver_id'] or a['free_name'])):
                cnt[(s['center_id'], date, s['start'] or '', s['end'] or '')] += 1
    order = {cid: i for i, cid in enumerate(ctx.center_ids)}
    names = {c['id']: c['name'] for c in ctx.centers}
    rows = sorted(cnt.items(), key=lambda kv: (order.get(kv[0][0], 99), kv[0][1], kv[0][2], kv[0][3]))
    return [{'center_id': cid, 'center': names.get(cid, ''), 'date': d, 'start': st or None,
             'end': en or None, 'count': n} for (cid, d, st, en), n in rows]


def fill_stats(ctx):
    needed = filled = 0
    short_by_date = defaultdict(int)
    for date in ctx.iso:
        for s in ctx.open_slots(date):
            needed += 1
            a = ctx.assign.get(ckey(date, s['id']))
            if a and (a['driver_id'] or a['free_name']):
                filled += 1
            else:
                short_by_date[date] += 1
    return {'needed': needed, 'filled': filled, 'unfilled': needed - filled,
            'rate': round(filled / needed * 100, 1) if needed else 0.0,
            'shortage_days': len(short_by_date), 'shortage_total': sum(short_by_date.values()),
            'short_by_date': dict(short_by_date)}


# ======================================================================
# 検証
# ======================================================================

def validate(ctx):
    issues = []

    def add(sev, code, msg, date=None, slot=None, center_id=None):
        issues.append({'severity': sev, 'code': code, 'message': msg, 'date': date,
                       'slot_id': slot['id'] if slot else None,
                       'center_id': center_id or (slot['center_id'] if slot else None),
                       'key': ckey(date, slot['id']) if (date and slot) else None})

    wm = ctx.work_maps()
    for date in ctx.iso:
        seen = defaultdict(list)
        free_seen = defaultdict(list)
        for k, a in ctx.assign.items():
            if a['date'] != date:
                continue
            slot = ctx.slot_by_id.get(a['slot_id'])
            if not slot or not (a['driver_id'] or a['free_name']):
                continue
            if not ctx.is_open(date, slot):
                why = '増車設定のない枠' if slot['kind'] == 'extra' else '停止中・削除済みの号車'
                add('critical', 'closed', f'{why}に配置されています（{ctx.cell_name(a)}）', date, slot)
            if a['driver_id']:
                seen[a['driver_id']].append(slot)
                ok, code, msg = ctx.static_ok(a['driver_id'], date, slot)
                if not ok:
                    sev = 'critical' if code in ('off', 'trainee', 'unknown') else 'warning'
                    name = ctx.driver_name(a['driver_id'])
                    text = {'off': f'{name}さんは休み希望日です',
                            'trainee': f'{name}さんは同日の研修欄にも登録されています',
                            'fixed': f'{name}さんは固定センター外です',
                            'midday': f'{name}さんは昼から稼働のため朝の便に配置できません',
                            'midday_unset': f'{name}さんは昼から稼働ですが、センターの昼開始時間が未設定です',
                            'deleted': f'{name}さんは削除済みドライバーです',
                            'paused': f'{name}さんは一時停止中です'}.get(code, msg)
                    add(sev, code, text, date, slot)
                o = ctx.ord_of[date]
                ok2, why2 = ctx.safety_ok(a['driver_id'], o, slot, wm.get(a['driver_id'], {}))
                if not ok2:
                    add('critical', 'safety', f'{ctx.driver_name(a["driver_id"])}さん: {why2}', date, slot)
            else:
                free_seen[a['free_name'].strip()].append(slot)
        for did, lst in seen.items():
            if len(lst) > 1:
                for s in lst:
                    add('critical', 'duplicate',
                        f'{ctx.driver_name(did)}さんが同じ日に{len(lst)}か所へ重複配置されています', date, s)
        for nm, lst in free_seen.items():
            if len(lst) > 1:
                for s in lst:
                    add('warning', 'duplicate_free', f'未登録者「{nm}」が同じ日に重複しています', date, s)
        tcount = defaultdict(int)
        for t in ctx.trainees.get(date, []):
            if t['driver_id']:
                tcount[t['driver_id']] += 1
        for did, n in tcount.items():
            if n > 1:
                add('critical', 'duplicate', f'{ctx.driver_name(did)}さんが同じ日の研修欄に重複しています',
                    date, None)
    # 枠設定の不足
    for s in ctx.slots:
        if not s['active']:
            continue
        used = any(ctx.is_open(d, s) for d in ctx.iso)
        if not used:
            continue
        if s['_s'] is None:
            add('warning', 'slot_no_start', f'{ctx.slot_label(s)} の稼働開始時間が未設定のため自動配置できません',
                center_id=s['center_id'])
        if s['_e'] is None:
            add('warning', 'slot_no_end', f'{ctx.slot_label(s)} の稼働終了時間が未設定です', center_id=s['center_id'])
    return issues


def config_warnings(ctx):
    w = []
    for c in ctx.centers:
        if not c['midday_start']:
            w.append(f'{c["name"]}: 昼から稼働可能とする開始時間が未設定です（昼指定のドライバーはこのセンターに自動配置されません）')
    n = sum(1 for s in ctx.slots if s['active'] and s['price'] is None)
    if n:
        w.append(f'売上単価が未設定の号車が{n}件あります（予定売上は暫定値です）')
    sf = ctx.safety
    if not (sf.get('max_consecutive') or sf.get('max_days_month') or sf.get('min_rest_hours')):
        w.append('法令・安全上の稼働制限が未設定です（各種設定で設定してください）')
    for d in ctx.drivers.values():
        if d['deleted_at'] or d['kind'] != 'fixed':
            continue
        c = ctx.all_centers.get(d['fixed_center_id'])
        if not c or c['deleted']:
            w.append(f'固定ドライバー {d["name"]} さんの固定センターが未設定（または削除済み）です')
    if not ctx.active_ids:
        w.append('稼働中のドライバーが登録されていません')
    return w


# ======================================================================
# 全体自動作成（制約付き最適化）
# ======================================================================

def optimize(ctx, seed=None, time_limit=3.0, max_iter=600000):
    """必須条件をすべて満たす範囲で、
    1) 充足枠数を最大化（日ごとの最大二部マッチング）
    2) 売上均等化・センター均等化の重み付き評価を焼きなまし法で最小化
    ロック済みの枠は変更しない。"""
    rnd = random.Random(seed if seed is not None else int(ctx.first_ord))
    ws = max(0, min(100, float(ctx.weights.get('sales', 70)))) / 100.0
    wc = 1.0 - ws
    drivers = list(ctx.active_ids)
    idx = {d: i for i, d in enumerate(drivers)}
    N = len(drivers)
    cidx = {c: i for i, c in enumerate(ctx.center_ids)}
    K = len(cidx)
    is_free = [ctx.drivers[d]['kind'] == 'free' for d in drivers]
    Nfree = sum(is_free)

    cells = []          # (ord, date, slot)
    skipped = []        # 必須条件不足（開始時間未設定）
    busy = defaultdict(set)
    wm = defaultdict(dict)
    for did, m in ctx.outside.items():
        wm[did].update(m)
    locked_contrib = []
    for k, a in ctx.assign.items():
        if a['locked'] and a['driver_id']:
            s = ctx.slot_by_id.get(a['slot_id'])
            o = ctx.ord_of[a['date']]
            busy[o].add(a['driver_id'])
            if s:
                wm[a['driver_id']][o] = s
                locked_contrib.append((a['driver_id'], s))
    # 号車固定のドライバーは、その号車に毎日先に配置する
    # （休み希望・法令上の制限・手動ロックがある日は除く。休みの日は作成後に手動で修正できる）
    pinned = {}
    only_slot = {}  # 号車固定のドライバーは、自動作成では固定号車以外に配置しない
    for did in drivers:
        fs = ctx.drivers[did].get('fixed_slot_id')
        s = ctx.slot_by_id.get(fs) if fs else None
        if not s or s['deleted'] or not s['active']:
            continue
        only_slot[did] = s['id']
        for date in ctx.iso:
            o = ctx.ord_of[date]
            k = ckey(date, s['id'])
            a = ctx.assign.get(k)
            if k in pinned or (a and a['locked']) or not ctx.is_open(date, s) or s['_s'] is None:
                continue
            if did in busy[o] or not ctx.static_ok(did, date, s)[0] or not ctx.safety_ok(did, o, s, wm[did])[0]:
                continue
            pinned[k] = did
            busy[o].add(did)
            wm[did][o] = s
            locked_contrib.append((did, s))
    for date in ctx.iso:
        o = ctx.ord_of[date]
        for s in ctx.open_slots(date):
            a = ctx.assign.get(ckey(date, s['id']))
            if (a and a['locked']) or ckey(date, s['id']) in pinned:
                continue
            if s['_s'] is None:
                skipped.append(ckey(date, s['id']))
                continue
            cells.append((o, date, s))
    nc = len(cells)

    priced = [s['price'] for (_, _, s) in cells if s['price'] is not None]
    default_p = (sum(priced) / len(priced)) if priced else 1.0
    def pv(s):
        return float(s['price']) if s['price'] is not None else default_p
    P = (sum(pv(s) for (_, _, s) in cells) / nc) if nc else default_p
    P = P or 1.0

    locked_busy = {o: set(v) for o, v in busy.items()}
    elig = []
    for (o, date, s) in cells:
        lb = locked_busy.get(o, ())
        elig.append([d for d in drivers if d not in lb and only_slot.get(d, s['id']) == s['id']
                     and ctx.static_ok(d, date, s)[0]])
    elig_set = [set(e) for e in elig]
    day_cells = defaultdict(list)
    for i, (o, _, _) in enumerate(cells):
        day_cells[o].append(i)

    # ---- 状態と評価関数 ----
    x = [0.0] * N
    cnt = [[0] * K for _ in range(N)]
    tot = [0] * N
    Cd = [0.0] * N
    acc = [0.0, 0.0, 0.0]  # sum x, sum x^2, sum Cd

    def cdi(i):
        if not is_free[i] or K == 0:
            return 0.0
        t = tot[i] / K
        return sum((v - t) ** 2 for v in cnt[i])

    def contrib(did, s, sign):
        i = idx.get(did)
        if i is None:
            return
        p = pv(s)
        old = x[i]
        new = old + sign * p
        x[i] = new
        acc[0] += new - old
        acc[1] += new * new - old * old
        k = cidx.get(s['center_id'])
        if k is not None:
            cnt[i][k] += sign
            tot[i] += sign
            if is_free[i]:
                c = cdi(i)
                acc[2] += c - Cd[i]
                Cd[i] = c

    def energy():
        S = 0.0
        if N:
            m = acc[0] / N
            S = max(0.0, acc[1] / N - m * m) / (P * P)
        C = acc[2] / Nfree if Nfree else 0.0
        return ws * S + wc * C

    for did, s in locked_contrib:
        contrib(did, s, +1)

    cell_drv = [None] * nc

    def safe(did, o, s):
        return ctx.safety_ok(did, o, s, wm[did])[0]

    # ---- 初期解: 日ごとに最大マッチング（不足枠を最小化） ----
    for o in sorted(day_cells):
        dcs = sorted(day_cells[o], key=lambda c: len(elig[c]))
        match_d = {}
        match_c = {}
        noise = {d: rnd.random() * 0.5 for d in drivers}

        def order(c):
            return sorted(elig[c], key=lambda d: x[idx[d]] / P + noise[d])

        def try_assign(c, seen):
            s = cells[c][2]
            for d in order(c):
                if d in seen or not safe(d, o, s):
                    continue
                seen.add(d)
                if d not in match_d or try_assign(match_d[d], seen):
                    match_d[d] = c
                    match_c[c] = d
                    return True
            return False

        for c in dcs:
            try_assign(c, set())
        for c, d in match_c.items():
            cell_drv[c] = d
            s = cells[c][2]
            busy[o].add(d)
            wm[d][o] = s
            contrib(d, s, +1)

    # ---- 焼きなまし法で売上・センター配置の偏りを改善 ----
    filled = sum(1 for d in cell_drv if d is not None)
    E = energy()
    best = (filled, -E, list(cell_drv))
    start = time.time()
    T0, T1 = 0.3, 0.002
    it = 0
    T = T0
    while nc and it < max_iter:
        it += 1
        if it % 512 == 0:
            frac = (time.time() - start) / time_limit
            if frac >= 1:
                break
            T = T0 * (T1 / T0) ** frac
        c = rnd.randrange(nc)
        o, date, s = cells[c]
        a = cell_drv[c]
        if rnd.random() < 0.55:
            el = elig[c]
            if not el:
                continue
            b = el[rnd.randrange(len(el))]
            if b == a or b in busy[o] or not safe(b, o, s):
                continue
            if a is not None:
                contrib(a, s, -1)
                busy[o].discard(a)
                del wm[a][o]
            contrib(b, s, +1)
            busy[o].add(b)
            wm[b][o] = s
            cell_drv[c] = b
            E1 = energy()
            if a is None or E1 <= E or rnd.random() < math.exp(-(E1 - E) / T):
                E = E1
                if a is None:
                    filled += 1
            else:
                contrib(b, s, -1)
                busy[o].discard(b)
                del wm[b][o]
                contrib(a, s, +1)
                busy[o].add(a)
                wm[a][o] = s
                cell_drv[c] = a
        else:
            dl = day_cells[o]
            if len(dl) < 2:
                continue
            c2 = dl[rnd.randrange(len(dl))]
            if c2 == c:
                continue
            b = cell_drv[c2]
            s2 = cells[c2][2]
            if a is None and b is None:
                continue
            if s2['center_id'] == s['center_id'] and pv(s2) == pv(s):
                if a is None or b is None:
                    pass
                else:
                    continue
            if a is not None and (a not in elig_set[c2] or not safe(a, o, s2)):
                continue
            if b is not None and (b not in elig_set[c] or not safe(b, o, s)):
                continue

            def do_swap(sa, sb):
                if a is not None:
                    contrib(a, sa, -1)
                    contrib(a, sb, +1)
                    wm[a][o] = sb
                if b is not None:
                    contrib(b, sb, -1)
                    contrib(b, sa, +1)
                    wm[b][o] = sa
            do_swap(s, s2)
            cell_drv[c], cell_drv[c2] = b, a
            E1 = energy()
            if E1 <= E or rnd.random() < math.exp(-(E1 - E) / T):
                E = E1
            else:
                do_swap(s2, s)
                cell_drv[c], cell_drv[c2] = a, b
        if filled > best[0] or (filled == best[0] and -E > best[1] + 1e-12):
            best = (filled, -E, list(cell_drv))

    result = dict(pinned)
    for i, d in enumerate(best[2]):
        if d is not None:
            o, date, s = cells[i]
            result[ckey(date, s['id'])] = d
    return {'assign': result, 'skipped': skipped, 'iterations': it, 'energy': -best[1],
            'open_cells': nc, 'weights': {'sales': round(ws * 100), 'center': round(wc * 100)}}


def save_undo(conn, month, ctx):
    rows = [dict(a) for a in ctx.assign.values()]
    conn.execute('INSERT OR REPLACE INTO undo(month, created_at, data) VALUES(?, datetime("now","localtime"), ?)',
                 (month, json.dumps(rows, ensure_ascii=False)))


def apply_auto(conn, ctx, opt, now):
    """ロックされていない配置をすべて自動作成結果で置き換える。"""
    first, last = ctx.iso[0], ctx.iso[-1]
    conn.execute("DELETE FROM assignments WHERE date BETWEEN ? AND ? AND locked=0 AND COALESCE(source,'')<>'photo'",
                 (first, last))
    for k, did in opt['assign'].items():
        date, sid = k.split('|')
        conn.execute('INSERT INTO assignments(date, slot_id, driver_id, free_name, locked, manual, source, updated_at) '
                     'VALUES(?, ?, ?, NULL, 0, 0, "auto", ?)', (date, int(sid), did, now))


# ======================================================================
# 人員不足・配置変更提案
# ======================================================================

def shortage_reason(ctx, date, slot, busy):
    if slot['_s'] is None:
        return '稼働開始時間が未設定のため自動配置できません', 0
    el = [d for d in ctx.active_ids if ctx.static_ok(d, date, slot)[0]]
    if not el:
        avail = sum(1 for d in ctx.active_ids if ctx.avail.get((d, date)) != '休')
        return f'条件に合うドライバーがいません（当日稼働可能 {avail}名。休み希望・固定センター・昼から稼働などの条件による）', 0
    return f'条件に合う{len(el)}名は当日すべて他の枠に配置済みです', len(el)


def _price(s):
    return s['price'] if s and s['price'] is not None else None


def suggestions(ctx, only_key=None, per_cell=3, max_depth=3):
    busy = ctx.busy_map()
    wm = ctx.work_maps()
    sales = {r['driver_id']: r['sales'] for r in sales_summary(ctx)['drivers']}
    out = []
    shortages = []
    for date in ctx.iso:
        o = ctx.ord_of[date]
        for slot in ctx.open_slots(date):
            key = ckey(date, slot['id'])
            if only_key and key != only_key:
                continue
            a = ctx.assign.get(key)
            if a and (a['driver_id'] or a['free_name']):
                continue
            reason, n_el = shortage_reason(ctx, date, slot, busy)
            sh = {'key': key, 'date': date, 'slot_id': slot['id'], 'center_id': slot['center_id'],
                  'label': ctx.slot_label(slot), 'reason': reason, 'locked': bool(a and a['locked']),
                  'suggestions': []}
            shortages.append(sh)
            if (a and a['locked']) or slot['_s'] is None:
                continue
            paths = []

            def dfs(cslot, ckey_, depth, used_d, used_c, moves):
                if len(paths) >= 60:
                    return
                for d in ctx.active_ids:
                    if d in used_d or not ctx.static_ok(d, date, cslot)[0]:
                        continue
                    if not ctx.safety_ok(d, o, cslot, wm.get(d, {}))[0]:
                        continue
                    cur = busy[date].get(d)
                    if cur is None:
                        paths.append(moves + [(d, None, ckey_)])
                    elif depth < max_depth and cur not in used_c:
                        ca = ctx.assign.get(cur)
                        if not ca or ca['locked']:
                            continue
                        cs = ctx.slot_by_id[ca['slot_id']]
                        if not ctx.is_open(date, cs):
                            paths.append(moves + [(d, cur, ckey_)])
                        else:
                            dfs(cs, cur, depth + 1, used_d | {d}, used_c | {cur}, moves + [(d, cur, ckey_)])

            dfs(slot, key, 1, frozenset(), frozenset({key}), [])
            ranked = []
            for p in paths:
                changes = []
                centers = {slot['center_id']}
                after = {}
                for (d, frm, to) in p:
                    ts = ctx.slot_by_id[int(to.split('|')[1])]
                    fs = ctx.slot_by_id[int(frm.split('|')[1])] if frm else None
                    centers.add(ts['center_id'])
                    if fs:
                        centers.add(fs['center_id'])
                    before = sales.get(d, 0)
                    aft = before - (_price(fs) or 0) + (_price(ts) or 0)
                    after[d] = aft
                    changes.append({'driver_id': d, 'name': ctx.driver_name(d),
                                    'from': ctx.slot_label(fs) if fs else '（当日未配置）', 'from_key': frm,
                                    'to': ctx.slot_label(ts), 'to_key': to,
                                    'sales_before': before, 'sales_after': aft,
                                    'unpriced': _price(ts) is None or (fs is not None and _price(fs) is None)})
                vals = dict(sales)
                vals.update(after)
                spread = (max(vals.values()) - min(vals.values())) if vals else 0
                if len(p) == 1:
                    label = '当日の未配置ドライバーを配置'
                elif len(p) >= 3:
                    label = '複数人の配置変更'
                elif len(centers) == 1:
                    label = '同一センター内の号車入れ替え'
                else:
                    label = '他センターのフリードライバーを含めた調整'
                ranked.append((len(p), spread, {'label': label, 'moves': changes, 'people': len(p),
                                               'improvement': 1, 'spread_after': spread}))
            ranked.sort(key=lambda r: (r[0], r[1]))
            sh['suggestions'] = [r[2] for r in ranked[:per_cell]]
    return shortages


def apply_moves(conn, ctx, moves, now):
    """承認された配置変更を検証のうえ反映（手動修正扱い＝ロック）。"""
    if not moves:
        raise AppError('変更内容がありません。')
    busy = ctx.busy_map()
    targets = set()
    date0 = None
    for m in moves:
        d, frm, to = m['driver_id'], m.get('from_key'), m['to_key']
        date = to.split('|')[0]
        date0 = date0 or date
        if date != date0 or (frm and frm.split('|')[0] != date):
            raise AppError('配置変更は同じ日付内でのみ行えます。')
        if frm:
            ca = ctx.assign.get(frm)
            if not ca or ca['driver_id'] != d:
                raise AppError('シフトが更新されているため、この提案は使えません。再度確認してください。', 409)
        else:
            if busy[date].get(d):
                raise AppError('シフトが更新されているため、この提案は使えません。再度確認してください。', 409)
        targets.add(to)
    first_to = moves[0]['to_key']
    a = ctx.assign.get(first_to)
    if a and (a['driver_id'] or a['free_name']):
        raise AppError('対象の枠はすでに埋まっています。', 409)
    for m in moves:
        date, sid = m['to_key'].split('|')
        conn.execute('INSERT OR REPLACE INTO assignments(date, slot_id, driver_id, free_name, locked, manual, source, updated_at) '
                     'VALUES(?, ?, ?, NULL, 1, 1, "suggestion", ?)', (date, int(sid), m['driver_id'], now))


# ======================================================================
# 候補一覧・休み希望の事前チェック
# ======================================================================

def candidates(ctx, date, slot_id):
    slot = ctx.slot_by_id.get(slot_id)
    if not slot:
        raise AppError('号車が見つかりません。', 404)
    busy = ctx.busy_map()
    wm = ctx.work_maps()
    sales = {r['driver_id']: r for r in sales_summary(ctx)['drivers']}
    o = ctx.ord_of[date]
    key = ckey(date, slot_id)
    out = []
    for d in ctx.drivers.values():
        if d['deleted_at']:
            continue
        ok, code, msg = ctx.static_ok(d['id'], date, slot)
        where = busy[date].get(d['id'])
        if where == key:
            where = None
            current = True
        else:
            current = False
        notes = []
        if not ok:
            notes.append(msg)
        if where:
            notes.append('配置済: ' + ctx.slot_label(ctx.slot_by_id[int(where.split('|')[1])]))
        if ok:
            sok, why = ctx.safety_ok(d['id'], o, slot, wm.get(d['id'], {}))
            if not sok:
                ok = False
                notes.append(why)
        avail = ctx.avail.get((d['id'], date))
        sr = sales.get(d['id'], {})
        out.append({'driver_id': d['id'], 'name': d['name'], 'kind': d['kind'], 'ok': ok and not where,
                    'eligible': ok, 'current': current, 'avail': avail or '', 'busy': where, 'notes': notes,
                    'days': sr.get('days', 0), 'sales': sr.get('sales', 0)})
    # 並び順: 現在の配置 → 配置可能 → 条件は合うが他枠に配置済み → 条件外
    out.sort(key=lambda r: (not r['current'], not r['ok'], not r['eligible'], r['sales'], r['days']))
    return out


def max_matching_size(cells_elig):
    match = {}

    def tr(c, seen):
        for d in cells_elig[c]:
            if d in seen:
                continue
            seen.add(d)
            if d not in match or tr(match[d], seen):
                match[d] = c
                return True
        return False
    n = 0
    for c in sorted(range(len(cells_elig)), key=lambda c: len(cells_elig[c])):
        if tr(c, set()):
            n += 1
    return n


def availability_forecast(ctx):
    out = {}
    for date in ctx.iso:
        slots = [s for s in ctx.open_slots(date)]
        locked = {}
        for s in slots:
            a = ctx.assign.get(ckey(date, s['id']))
            if a and a['locked']:
                locked[s['id']] = a
        lb = {a['driver_id'] for a in locked.values() if a['driver_id']}
        free_slots = [s for s in slots if s['id'] not in locked and s['_s'] is not None]
        el = [[d for d in ctx.active_ids if d not in lb and ctx.static_ok(d, date, s)[0]] for s in free_slots]
        filled_locked = sum(1 for a in locked.values() if a['driver_id'] or a['free_name'])
        mm = max_matching_size(el)
        avail = sum(1 for d in ctx.active_ids if ctx.avail.get((d, date)) != '休')
        midday = sum(1 for d in ctx.active_ids if ctx.avail.get((d, date)) == '昼')
        need = len(slots)
        out[date] = {'need': need, 'available': avail, 'midday': midday,
                     'max_fill': mm + filled_locked, 'shortage': max(0, need - mm - filled_locked)}
    return out


# ======================================================================
# 画面表示用データ（スナップショットにも使用）
# ======================================================================

def month_view(ctx, admin=True):
    centers = []
    for c in ctx.centers:
        rts = []
        for r in ctx.routes:
            if r['center_id'] != c['id']:
                continue
            sl = []
            for s in ctx.slots:
                if s['route_id'] != r['id'] or not s['active']:
                    continue
                sl.append({'id': s['id'], 'name': s['name'], 'start': s['start'], 'end': s['end'],
                           'kind': s['kind'], 'price': s['price'] if admin else None,
                           'open': [d for d in ctx.iso if ctx.is_open(d, s)] if s['kind'] == 'extra' else None})
            if sl:
                rts.append({'id': r['id'], 'name': r['name'], 'slots': sl})
        centers.append({'id': c['id'], 'name': c['name'], 'midday_start': c['midday_start'], 'routes': rts})
    cells = {}
    for k, a in ctx.assign.items():
        if not (a['driver_id'] or a['free_name'] or a['locked']):
            continue
        cells[k] = {'driver_id': a['driver_id'], 'name': ctx.cell_name(a),
                    'unregistered': not a['driver_id'] and bool(a['free_name']),
                    'locked': bool(a['locked']), 'manual': bool(a['manual'])}
    trainees = {}
    for date, lst in ctx.trainees.items():
        for t in lst:
            trainees.setdefault(f"{date}|{t['center_id']}", []).append(
                {'id': t['id'], 'driver_id': t['driver_id'], 'name': t['name']})
    dates = [{'date': d.isoformat(), 'day': d.day, 'dow': dow0(d), 'label': DOW_JA[dow0(d)]} for d in ctx.dates]
    v = {'month': ctx.month, 'dates': dates, 'centers': centers, 'cells': cells, 'trainees': trainees,
         'state': ctx.state}
    if admin:
        v['avail'] = {f'{k[0]}|{k[1]}': val for k, val in ctx.avail.items()}
    return v
