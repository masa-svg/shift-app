"""iPhone・iPad の Safari の中でシフト管理の処理を動かすための橋渡し。

Mac 版のサーバー（server.py）の各処理をそのまま呼び出し、データは端末内の SQLite に保存する。
変更のあった行を検出して、端末間の自動同期（Firebase）に渡す。
"""
import json
import sqlite3

import db as dbm
import logic as L
import server as S
from logic import AppError

conn = None
_base = {}      # 同期済みの各行（キー → JSON 文字列）
_pk = {}        # テーブル → 主キー列
SYNC_TABLES = list(dbm.BACKUP_TABLES)


def _pk_cols(t):
    if t not in _pk:
        cols = sorted((r[5], r[1]) for r in conn.execute(f'PRAGMA table_info({t})') if r[5])
        _pk[t] = [c for _, c in cols]
    return _pk[t]


def _key(t, row):
    return t + '~' + '~'.join(str(row[c]) for c in _pk_cols(t))


def _dumps(d):
    return json.dumps(d, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def snapshot():
    out = {}
    for t in SYNC_TABLES:
        for r in conn.execute(f'SELECT * FROM {t}'):
            d = dict(r)
            out[_key(t, d)] = _dumps(d)
    return out


def open_db(data=None):
    """data: 保存済みのデータベース（bytes）。None なら空のデータベースで始める。"""
    global conn, _base
    conn = sqlite3.connect(':memory:', check_same_thread=False, isolation_level=None)
    if data is not None and type(data).__name__ != "JsNull":
        conn.deserialize(bytes(data))
    conn.row_factory = sqlite3.Row
    dbm.init(conn, seed=False)
    S.CONN = conn
    if not conn.execute('SELECT 1 FROM users LIMIT 1').fetchone():   # アプリ版はパスワードを使わない
        conn.execute("INSERT INTO users(username, pw_hash, created_at) VALUES('admin', '-', ?)", (dbm.now_iso(),))
    _base = snapshot()
    return True


def export_db():
    return conn.serialize()


def _changes():
    """前回から変わった行（追加・変更・削除）"""
    global _base
    now = snapshot()
    ch = []
    for k, v in now.items():
        if _base.get(k) != v:
            ch.append({'k': k, 't': k.split('~', 1)[0], 'd': v})
    for k in _base:
        if k not in now:
            ch.append({'k': k, 't': k.split('~', 1)[0], 'd': None})
    _base = now
    return ch


class _H:
    """Mac 版の通信オブジェクトの代わり（ヘッダーなどは使わない）"""
    def __init__(self):
        self.extra_headers = []
        self.headers = {}
        self.client_ip = '127.0.0.1'

    def cookie(self, name):
        return None


def _user():
    return conn.execute('SELECT * FROM users ORDER BY id LIMIT 1').fetchone()


def _special(method, path, body):
    if path == '/api/photo/key':
        return {'has_key': False, 'hint': '', 'sdk': False, 'local': True}
    if path == '/api/auth/state':
        return {'setup_needed': False, 'logged_in': True, 'username': 'admin', 'public_url': None, 'access_path': None}
    return None


def call(method, path, body_json):
    """画面からの操作 1 件を処理する。戻り値は JSON 文字列。"""
    path, _, qs = path.partition('?')
    q = {}
    for part in qs.split('&') if qs else []:
        k, _, v = part.partition('=')
        from urllib.parse import unquote_plus
        q[unquote_plus(k)] = unquote_plus(v)
    body = json.loads(body_json) if body_json else {}
    if body is None:
        body = {}
    before = conn.total_changes
    try:
        res = _special(method, path, body)
        if res is None:
            for m, pat, fn, _auth, _lock in S.ROUTES:
                if m != method:
                    continue
                mt = pat.match(path)
                if not mt:
                    continue
                res = fn(_H(), conn, q, body, _user(), *mt.groups())
                break
            else:
                return _dumps({'error': 'この操作はアプリ版では使えません。', 'status': 404})
    except AppError as e:
        _rollback()
        return _dumps({'error': str(e), 'status': e.status})
    except Exception as e:  # noqa: BLE001
        _rollback()
        import traceback
        traceback.print_exc()
        return _dumps({'error': f'エラーが発生しました（{type(e).__name__}: {e}）', 'status': 500})
    changes = _changes() if conn.total_changes != before else []
    return json.dumps({'data': res, 'changed': conn.total_changes != before, 'changes': changes},
                      ensure_ascii=False, default=str)


def _rollback():
    try:
        if conn.in_transaction:
            conn.execute('ROLLBACK')
    except Exception:  # noqa: BLE001
        pass


def apply_remote(rows_json, skip_json='[]'):
    """他の端末からの変更を反映する。rows: [{'k','t','d'(JSON 文字列 or None)}]。
    skip: まだ送っていないこの端末の変更（こちらを優先して上書きしない）"""
    rows = json.loads(rows_json)
    skip = set(json.loads(skip_json))
    n = 0
    conn.execute('BEGIN')
    try:
        for r in rows:
            k, t, d = r['k'], r['t'], r.get('d')
            if k in skip or t not in SYNC_TABLES:
                continue
            if _base.get(k) == d:
                continue
            pk = _pk_cols(t)
            if d is None:
                vals = k.split('~', 1)[1].split('~')
                conn.execute(f'DELETE FROM {t} WHERE ' + ' AND '.join(f'{c}=?' for c in pk), vals)
                _base.pop(k, None)
            else:
                row = json.loads(d)
                cols = [c[1] for c in conn.execute(f'PRAGMA table_info({t})')]
                keys = [c for c in row if c in cols]
                conn.execute(f'INSERT OR REPLACE INTO {t}({",".join(keys)}) VALUES({",".join("?" * len(keys))})',
                             [row[c] for c in keys])
                _base[k] = d
            n += 1
        conn.execute('COMMIT')
    except Exception:
        conn.execute('ROLLBACK')
        raise
    return n


def has_data():
    return bool(conn.execute('SELECT 1 FROM centers LIMIT 1').fetchone()
                or conn.execute('SELECT 1 FROM drivers LIMIT 1').fetchone())


def all_rows():
    """初回の同期で、この端末の全データを送るとき用"""
    return json.dumps([{'k': k, 't': k.split('~', 1)[0], 'd': v} for k, v in _base.items()], ensure_ascii=False)


def photo_analyze(meta_json, pxs, dks):
    """写真の読み取り（iPhone・iPad 版）。
    画面側で文字認識（Tesseract）と罫線の検出を済ませ、表の解析は Mac 版と同じ処理で行う。
    拡大して読み直したいマスがあれば {'need': [[写真番号, [x0,y0,x1,y1]], ...]} を返し、
    画面側で読み直した結果（crops）を付けてもう一度呼ばれる。"""
    import photo_local as PL
    import photo as PH
    meta = json.loads(meta_json)
    month = meta.get('month') or ''
    L.parse_month(month)
    cid = S.as_int(meta.get('center_id'), 'センター')
    c, slots = S.photo_targets(conn, cid)
    if not slots:
        raise AppError('このセンターに号車が登録されていません。')
    drivers = [dict(r) for r in conn.execute('SELECT id, name FROM drivers WHERE deleted_at IS NULL')]
    names = [s['name'] for s in slots]
    need, results = [], []
    for i, im in enumerate(meta['images']):
        crops = im.get('crops') or {}
        final = bool(im.get('final'))

        def reocr(rects, i=i, crops=crops, final=final):
            out = []
            for r in rects:
                k = ','.join(str(int(v)) for v in r)
                if k in crops:
                    out.append(crops[k])
                elif final:
                    out.append('')
                else:
                    need.append([i, [int(v) for v in r]])
                    out.append('')
            return out
        o = im['ocr']
        img = PL.Img.from_mask(o['width'], o['height'], bytes(pxs[i]), bytes(dks[i]))
        lines = ([list(x) for x in im['lines'][0]], [list(x) for x in im['lines'][1]])
        try:
            results.append(PL.analyze(o, None, names, int(month[5:7]), reocr, im=img, lines=lines))
        except PL.LocalError as e:
            raise AppError(f'{i + 1}枚目: {e}' if len(meta['images']) > 1 else str(e))
    if need:
        return json.dumps({'need': need})
    cols, rows = [], {}
    for r in results:  # 複数枚は日付ごとに後の写真を優先してまとめる（Mac 版と同じ）
        for col in r['columns']:
            if col not in cols:
                cols.append(col)
        for row in r['rows']:
            key = (row['month'], row['day'])
            if key in rows:
                have = {x['column'] for x in row['cells']}
                row['cells'] += [x for x in rows[key]['cells'] if x['column'] not in have]
            rows[key] = row
    _snap_names(rows.values(), drivers, PH.norm_name)
    try:
        res = PH.map_result({'columns': cols, 'rows': list(rows.values())}, month, slots, drivers)
    except PH.PhotoError as e:
        raise AppError(str(e))
    S.log(conn, 'admin', '写真を読み取り', {'center': c['name'], 'month': month,
                                         'photos': len(meta['images']), 'cells': len(res['cells'])})
    res['slots'] = [{'id': s['id'], 'label': (s['route_name'] + ' ' if s['route_name'] else '') + s['name'],
                     'start': s['start']} for s in slots]
    res['drivers'] = drivers
    return json.dumps(res, ensure_ascii=False, default=str)


def _dist1(a, b):
    """同じ文字数で 1 文字だけ違うか（読み違いの多くは 1 文字の置き換え）"""
    return len(a) == len(b) and sum(x != y for x, y in zip(a, b)) == 1


def _snap_names(rows, drivers, norm):
    """文字認識の読み違いを、登録ドライバーの名前に合わせる。
    登録にない名前で、同じ文字数・1文字違いの登録ドライバーがちょうど1人だけいる場合だけ（2文字以上の名前）。"""
    import re
    names = {norm(d['name']): d['name'] for d in drivers}
    for row in rows:
        for c in row['cells']:
            if c.get('kind') != 'name' or not c.get('text'):
                continue
            t = re.sub(r'^[^一-龥ぁ-んァ-ヶA-Za-z]+|[^一-龥ぁ-んァ-ヶA-Za-z]+$', '', c['text'])
            if t and t != c['text']:
                c['text'] = t
            n = norm(t)
            if not n or n in names or len(n) < 2:
                continue
            hits = [k for k in names if len(k) >= 2 and _dist1(n, k)]
            if len(hits) == 1:
                c['text'] = names[hits[0]]


def take_changes():
    return json.dumps(_changes(), ensure_ascii=False)
