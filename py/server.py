#!/usr/bin/env python3
"""配送シフト自動化・管理システム — Webサーバー（Python標準ライブラリのみで動作）"""
import argparse
import getpass
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import sys
import threading
import time
import traceback
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import db as dbm  # noqa: E402
import logic as L  # noqa: E402
import photo as PH
import photo_local as PL
try:
    import anthropic as _anthropic  # noqa: F401
    PH_SDK = True
except ImportError:
    PH_SDK = False
from logic import AppError  # noqa: E402

BASE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(BASE, 'static')
DATA_DIR = os.environ.get('SHIFT_DATA_DIR', os.path.join(os.path.dirname(BASE), 'data'))
DB_PATH = os.path.join(DATA_DIR, 'shift.db')
BACKUP_DIR = os.path.join(DATA_DIR, 'backups')
SESSION_HOURS = 12
REMEMBER_DAYS = 30  # 「ログイン状態を保持」を選んだ場合
SECURE_COOKIE = os.environ.get('SHIFT_SECURE_COOKIE') == '1'
# 公開URL（例: https://mac.xxxx.ts.net）。指定するとプロキシ運用モードになる
PUBLIC_URL = (os.environ.get('SHIFT_PUBLIC_URL') or '').rstrip('/')
# リバースプロキシ（Caddy・Tailscale Serve/Funnel 等）の内側で動かす場合に有効化
TRUST_PROXY = os.environ.get('SHIFT_TRUST_PROXY') == '1' or bool(PUBLIC_URL)
TLS_ENABLED = False
PBKDF2_ITER = 390000
FORWARD_HEADERS = ('X-Forwarded-For', 'X-Real-IP', 'Forwarded', 'X-Forwarded-Host', 'X-Forwarded-Proto')

LOCK = threading.RLock()
CONN = None
FAILS = {}  # ip -> [count, last_ts]


# ---------------------------------------------------------------- パスワード
def hash_pw(pw):
    salt = secrets.token_bytes(16)
    h = hashlib.pbkdf2_hmac('sha256', pw.encode(), salt, PBKDF2_ITER)
    return f'pbkdf2_sha256${PBKDF2_ITER}${salt.hex()}${h.hex()}'


def check_pw(pw, stored):
    try:
        _, it, salt, h = stored.split('$')
        calc = hashlib.pbkdf2_hmac('sha256', pw.encode(), bytes.fromhex(salt), int(it))
        return hmac.compare_digest(calc.hex(), h)
    except Exception:
        return False


def validate_pw(pw):
    if not isinstance(pw, str) or len(pw) < 8:
        raise AppError('パスワードは8文字以上で入力してください。')


def log(conn, user, action, detail=None):
    conn.execute('INSERT INTO history(ts, user, action, detail) VALUES(?, ?, ?, ?)',
                 (dbm.now_iso(), user, action, json.dumps(detail, ensure_ascii=False) if detail else None))


def touch_month(conn, month):
    """確定済みの月が変更されたら下書きに戻す（確定版スナップショットは保持）。"""
    conn.execute('INSERT OR IGNORE INTO month_state(month) VALUES(?)', (month,))
    conn.execute("UPDATE month_state SET status='draft', dirty=CASE WHEN version>0 THEN 1 ELSE 0 END "
                 "WHERE month=?", (month,))


def month_of(date):
    return date[:7]


# ---------------------------------------------------------------- 入力値
def req(d, k, msg=None):
    v = d.get(k)
    if v is None or (isinstance(v, str) and not v.strip()):
        raise AppError(msg or f'{k} を入力してください。')
    return v


def as_int(v, name='値', allow_none=False):
    if v in (None, ''):
        if allow_none:
            return None
        raise AppError(f'{name}を入力してください。')
    try:
        return int(v)
    except (TypeError, ValueError):
        raise AppError(f'{name}は数値で入力してください。')


def opt_num(v, name, lo=0, hi=10 ** 9, integer=True):
    if v in (None, ''):
        return None
    try:
        n = int(v) if integer else float(v)
    except (TypeError, ValueError):
        raise AppError(f'{name}は数値で入力してください。')
    if n < lo or n > hi:
        raise AppError(f'{name}は{lo}〜{hi}の範囲で入力してください。')
    return n


# ================================================================ API 実装
ROUTES = []


def route(method, pattern, auth=True, lock=True):
    def deco(fn):
        ROUTES.append((method, re.compile('^' + pattern + '$'), fn, auth, lock))
        return fn
    return deco


@route('GET', '/api/auth/state', auth=False)
def auth_state(h, conn, q, body, user):
    n = conn.execute('SELECT COUNT(*) FROM users').fetchone()[0]
    return {'setup_needed': n == 0, 'logged_in': bool(user), 'username': user['username'] if user else None,
            'public_url': PUBLIC_URL or None,
            'access_path': ('/a/' + access_token(conn)) if user else None}


# ---------------------------------------------------------------- アクセス用リンク（ID・パスワード不要）
LINK_RE = re.compile(r'^/a/([A-Za-z0-9_-]{30,80})/?$')


def ensure_admin(conn):
    """リンクでのアクセス用に管理者アカウントを用意する（パスワードは使わないためランダム）。"""
    r = conn.execute('SELECT username FROM users ORDER BY id LIMIT 1').fetchone()
    if r:
        return r['username']
    conn.execute('INSERT INTO users(username, pw_hash, created_at) VALUES(?, ?, ?)',
                 ('admin', hash_pw(secrets.token_urlsafe(24)), dbm.now_iso()))
    return 'admin'


def access_token(conn, renew=False):
    if renew:
        conn.execute('DELETE FROM access_links')
    r = conn.execute('SELECT token FROM access_links ORDER BY created_at DESC LIMIT 1').fetchone()
    if r:
        return r['token']
    tok = secrets.token_urlsafe(32)
    conn.execute('INSERT INTO access_links(token, created_at) VALUES(?, ?)', (tok, dbm.now_iso()))
    return tok


@route('POST', '/api/link-login', auth=False)
def link_login(h, conn, q, body, user):
    ip = h.client_ip()
    now = time.time()
    f = FAILS.get(ip)
    if f and now - f[1] > 86400:
        FAILS.pop(ip, None)
        f = None
    if f and lock_seconds(f[0]) - (now - f[1]) > 0:
        raise AppError('しばらく時間をおいてから、もう一度リンクを開いてください。', 429)
    tok = str(body.get('token') or '')
    r = conn.execute('SELECT token FROM access_links').fetchone()
    # サーバー本体のPC（プロキシを通らない http://localhost）からはリンクなしで利用可
    local = (not tok and not TRUST_PROXY and not any(h.headers.get(k) for k in FORWARD_HEADERS)
             and h.client_address[0] in ('127.0.0.1', '::1'))
    if not local and (not r or not hmac.compare_digest(tok.encode(), r['token'].encode())):
        if not tok:
            raise AppError('アクセス用リンクから開いてください。', 401)
        FAILS[ip] = [(f[0] if f else 0) + 1, now]
        raise AppError('このリンクは無効です。設定画面で発行された最新のリンクを開いてください。', 401)
    FAILS.pop(ip, None)
    name = ensure_admin(conn)
    if not user:
        log(conn, name, 'リンクでアクセス', {'ip': ip})
        return h.start_session(conn, name, remember=True)
    return {'ok': True, 'username': user['username']}


@route('POST', '/api/access-link/renew')
def renew_link(h, conn, q, body, user):
    tok = access_token(conn, renew=True)
    cur = h.cookie('sid')
    keep = hashlib.sha256(cur.encode()).hexdigest() if cur else ''
    conn.execute('DELETE FROM sessions WHERE token_hash<>?', (keep,))  # 古いリンクで開いた端末は利用不可に
    log(conn, user['username'], 'アクセス用リンクを再発行')
    return {'access_path': '/a/' + tok}


@route('POST', '/api/setup', auth=False)
def setup(h, conn, q, body, user):
    if conn.execute('SELECT COUNT(*) FROM users').fetchone()[0] > 0:
        raise AppError('管理者はすでに登録されています。', 403)
    # プロキシ経由（転送ヘッダーあり・プロキシ運用モード）では、外部からの接続も
    # 127.0.0.1 に見えるため、画面からの初回設定は受け付けない
    proxied = TRUST_PROXY or any(h.headers.get(k) for k in FORWARD_HEADERS)
    if proxied or h.client_address[0] not in ('127.0.0.1', '::1'):
        raise AppError('初回設定はサーバー本体のPCで http://localhost から行うか、サーバー上で '
                       '「python3 app/server.py --reset-password 管理者名」を実行してください。', 403)
    name = str(req(body, 'username', 'ユーザー名を入力してください。')).strip()
    validate_pw(body.get('password'))
    conn.execute('INSERT INTO users(username, pw_hash, created_at) VALUES(?, ?, ?)',
                 (name, hash_pw(body['password']), dbm.now_iso()))
    log(conn, name, '管理者を登録')
    return h.start_session(conn, name)


@route('POST', '/api/login', auth=False)
def login(h, conn, q, body, user):
    ip = h.client_ip()
    now = time.time()
    f = FAILS.get(ip)
    if f and now - f[1] > 86400:  # 最後の失敗から24時間で回数をリセット
        FAILS.pop(ip, None)
        f = None
    wait = (lock_seconds(f[0]) - (now - f[1])) if f else 0
    if wait > 0:
        raise AppError(f'ログイン失敗が続いたため、約{max(1, -(-int(wait) // 60))}分間ログインできません。'
                       '時間をおいて再度お試しください。', 429)
    row = conn.execute('SELECT * FROM users WHERE username=?', (str(body.get('username', '')).strip(),)).fetchone()
    if not row or not check_pw(str(body.get('password', '')), row['pw_hash']):
        FAILS[ip] = [(f[0] if f else 0) + 1, now]
        if FAILS[ip][0] in (5, 10, 20):
            log(conn, None, 'ログイン失敗が連続', {'ip': ip, 'count': FAILS[ip][0]})
        raise AppError('ユーザー名またはパスワードが正しくありません。', 401)
    FAILS.pop(ip, None)
    log(conn, row['username'], 'ログイン', {'ip': ip, 'remember': bool(body.get('remember'))})
    return h.start_session(conn, row['username'], remember=bool(body.get('remember')))


def lock_seconds(n):
    """連続失敗回数に応じたロック時間（段階的に長くする）"""
    if n >= 20:
        return 3600
    if n >= 10:
        return 900
    if n >= 5:
        return 60
    return 0


@route('POST', '/api/logout')
def logout(h, conn, q, body, user):
    tok = h.cookie('sid')
    if tok:
        conn.execute('DELETE FROM sessions WHERE token_hash=?', (hashlib.sha256(tok.encode()).hexdigest(),))
    h.extra_headers.append(('Set-Cookie', 'sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict'))
    return {'ok': True}


@route('POST', '/api/password')
def change_password(h, conn, q, body, user):
    if not check_pw(str(body.get('current', '')), user['pw_hash']):
        raise AppError('現在のパスワードが正しくありません。')
    validate_pw(body.get('new'))
    conn.execute('UPDATE users SET pw_hash=? WHERE id=?', (hash_pw(body['new']), user['id']))
    conn.execute('DELETE FROM sessions WHERE user_id=?', (user['id'],))
    log(conn, user['username'], 'パスワード変更')
    return h.start_session(conn, user['username'])


# ---------------------------------------------------------------- マスター
def master_data(conn):
    centers = [dict(r) for r in conn.execute('SELECT * FROM centers WHERE deleted=0 ORDER BY sort, id')]
    for c in centers:
        c['routes'] = [dict(r) for r in conn.execute(
            'SELECT * FROM routes WHERE center_id=? AND deleted=0 ORDER BY sort, id', (c['id'],))]
        for r in c['routes']:
            r['slots'] = [dict(s) for s in conn.execute(
                'SELECT * FROM slots WHERE route_id=? AND deleted=0 ORDER BY sort, id', (r['id'],))]
    drivers = [dict(r) for r in conn.execute('SELECT * FROM drivers ORDER BY sort, id')]
    return {'centers': centers, 'drivers': drivers, 'settings': L.load_settings(conn)}


@route('GET', '/api/master')
def get_master(h, conn, q, body, user):
    return master_data(conn)


@route('POST', '/api/centers')
def create_center(h, conn, q, body, user):
    name = str(req(body, 'name', 'センター名を入力してください。')).strip()
    ms = L.valid_time(body.get('midday_start'))
    sort = (conn.execute('SELECT COALESCE(MAX(sort),0) FROM centers').fetchone()[0] or 0) + 1
    cid = conn.execute('INSERT INTO centers(name, sort, midday_start) VALUES(?, ?, ?)', (name, sort, ms)).lastrowid
    conn.execute("INSERT INTO routes(center_id, name, sort) VALUES(?, '', 1)", (cid,))
    log(conn, user['username'], 'センター追加', {'name': name})
    return {'id': cid}


@route('PUT', r'/api/centers/(\d+)')
def update_center(h, conn, q, body, user, cid):
    c = conn.execute('SELECT * FROM centers WHERE id=? AND deleted=0', (cid,)).fetchone()
    if not c:
        raise AppError('センターが見つかりません。', 404)
    name = str(body.get('name', c['name'])).strip() or c['name']
    ms = L.valid_time(body['midday_start']) if 'midday_start' in body else c['midday_start']
    sort = as_int(body.get('sort', c['sort']), '表示順')
    conn.execute('UPDATE centers SET name=?, midday_start=?, sort=? WHERE id=?', (name, ms, sort, cid))
    log(conn, user['username'], 'センター変更', {'id': int(cid), 'name': name, 'midday_start': ms})
    return {'ok': True}


@route('DELETE', r'/api/centers/(\d+)')
def delete_center(h, conn, q, body, user, cid):
    c = conn.execute('SELECT * FROM centers WHERE id=? AND deleted=0', (cid,)).fetchone()
    if not c:
        raise AppError('センターが見つかりません。', 404)
    conn.execute('UPDATE centers SET deleted=1 WHERE id=?', (cid,))
    log(conn, user['username'], 'センター削除', {'id': int(cid), 'name': c['name']})
    return {'ok': True}


@route('POST', '/api/routes')
def create_route(h, conn, q, body, user):
    cid = as_int(body.get('center_id'), 'センター')
    if not conn.execute('SELECT 1 FROM centers WHERE id=? AND deleted=0', (cid,)).fetchone():
        raise AppError('センターが見つかりません。', 404)
    name = str(body.get('name', '')).strip()
    sort = (conn.execute('SELECT COALESCE(MAX(sort),0) FROM routes WHERE center_id=?', (cid,)).fetchone()[0]) + 1
    rid = conn.execute('INSERT INTO routes(center_id, name, sort) VALUES(?, ?, ?)', (cid, name, sort)).lastrowid
    log(conn, user['username'], '便追加', {'center_id': cid, 'name': name})
    return {'id': rid}


@route('PUT', r'/api/routes/(\d+)')
def update_route(h, conn, q, body, user, rid):
    r = conn.execute('SELECT * FROM routes WHERE id=? AND deleted=0', (rid,)).fetchone()
    if not r:
        raise AppError('便が見つかりません。', 404)
    name = str(body.get('name', r['name'])).strip()
    sort = as_int(body.get('sort', r['sort']), '表示順')
    conn.execute('UPDATE routes SET name=?, sort=? WHERE id=?', (name, sort, rid))
    log(conn, user['username'], '便変更', {'id': int(rid), 'name': name})
    return {'ok': True}


@route('DELETE', r'/api/routes/(\d+)')
def delete_route(h, conn, q, body, user, rid):
    r = conn.execute('SELECT * FROM routes WHERE id=? AND deleted=0', (rid,)).fetchone()
    if not r:
        raise AppError('便が見つかりません。', 404)
    n = conn.execute('SELECT COUNT(*) FROM routes WHERE center_id=? AND deleted=0', (r['center_id'],)).fetchone()[0]
    if n <= 1:
        raise AppError('センターには少なくとも1つの便が必要です。')
    conn.execute('UPDATE routes SET deleted=1 WHERE id=?', (rid,))
    conn.execute('UPDATE slots SET deleted=1 WHERE route_id=?', (rid,))
    log(conn, user['username'], '便削除', {'id': int(rid), 'name': r['name']})
    return {'ok': True}


def slot_fields(body, cur=None):
    cur = cur or {}
    out = {}
    out['name'] = str(body.get('name', cur.get('name', ''))).strip()
    if not out['name']:
        raise AppError('号車名を入力してください。')
    out['start'] = L.valid_time(body['start']) if 'start' in body else cur.get('start')
    out['end'] = L.valid_time(body['end']) if 'end' in body else cur.get('end')
    if out['start'] and out['end'] and L.tmin(out['end']) <= L.tmin(out['start']):
        raise AppError('稼働終了時間は開始時間より後にしてください。')
    kind = body.get('kind', cur.get('kind', 'normal'))
    if kind not in ('normal', 'extra'):
        raise AppError('区分が正しくありません。')
    out['kind'] = kind
    out['price'] = opt_num(body['price'], '売上単価', 0, 10 ** 7) if 'price' in body else cur.get('price')
    out['active'] = 1 if body.get('active', cur.get('active', 1)) else 0
    out['sort'] = as_int(body.get('sort', cur.get('sort', 0)), '表示順')
    return out


@route('POST', '/api/slots')
def create_slot(h, conn, q, body, user):
    rid = as_int(body.get('route_id'), '便')
    r = conn.execute('SELECT * FROM routes WHERE id=? AND deleted=0', (rid,)).fetchone()
    if not r:
        raise AppError('便が見つかりません。', 404)
    f = slot_fields(body)
    if 'sort' not in body:
        f['sort'] = conn.execute('SELECT COALESCE(MAX(sort),0) FROM slots WHERE route_id=?', (rid,)).fetchone()[0] + 1
    sid = conn.execute('INSERT INTO slots(center_id, route_id, name, start, end, kind, price, active, sort) '
                       'VALUES(?,?,?,?,?,?,?,?,?)', (r['center_id'], rid, f['name'], f['start'], f['end'],
                                                     f['kind'], f['price'], f['active'], f['sort'])).lastrowid
    log(conn, user['username'], '号車追加', {'id': sid, **f})
    return {'id': sid}


@route('PUT', r'/api/slots/(\d+)')
def update_slot(h, conn, q, body, user, sid):
    s = conn.execute('SELECT * FROM slots WHERE id=? AND deleted=0', (sid,)).fetchone()
    if not s:
        raise AppError('号車が見つかりません。', 404)
    f = slot_fields(body, dict(s))
    conn.execute('UPDATE slots SET name=?, start=?, end=?, kind=?, price=?, active=?, sort=? WHERE id=?',
                 (f['name'], f['start'], f['end'], f['kind'], f['price'], f['active'], f['sort'], sid))
    log(conn, user['username'], '号車変更', {'id': int(sid), **f})
    return {'ok': True}


@route('DELETE', r'/api/slots/(\d+)')
def delete_slot(h, conn, q, body, user, sid):
    s = conn.execute('SELECT * FROM slots WHERE id=? AND deleted=0', (sid,)).fetchone()
    if not s:
        raise AppError('号車が見つかりません。', 404)
    conn.execute('UPDATE slots SET deleted=1 WHERE id=?', (sid,))
    log(conn, user['username'], '号車削除', {'id': int(sid), 'name': s['name']})
    return {'ok': True}


# ---------------------------------------------------------------- ドライバー
def driver_fields(conn, body, cur=None):
    cur = cur or {}
    name = str(body.get('name', cur.get('name', ''))).strip()
    if not name:
        raise AppError('ドライバー名を入力してください。')
    kind = body.get('kind', cur.get('kind', 'free'))
    if kind not in ('fixed', 'free'):
        raise AppError('区分が正しくありません。')
    fc = body.get('fixed_center_id', cur.get('fixed_center_id'))
    fc = as_int(fc, '固定センター', allow_none=True)
    if kind == 'fixed':
        if not fc or not conn.execute('SELECT 1 FROM centers WHERE id=? AND deleted=0', (fc,)).fetchone():
            raise AppError('固定ドライバーは固定センターを選択してください。')
    else:
        fc = None
    fs = as_int(body.get('fixed_slot_id', cur.get('fixed_slot_id')), '固定号車', allow_none=True)
    if fs:
        if kind != 'fixed':
            raise AppError('号車を固定するには、区分を固定ドライバーにしてください。')
        r = conn.execute('SELECT center_id FROM slots WHERE id=? AND deleted=0', (fs,)).fetchone()
        if not r or r['center_id'] != fc:
            raise AppError('固定号車は、固定センターの号車から選択してください。')
    else:
        fs = None
    status = body.get('status', cur.get('status', 'active'))
    if status not in ('active', 'paused'):
        raise AppError('稼働状況が正しくありません。')
    note = str(body.get('note', cur.get('note', '')) or '')
    return {'name': name, 'kind': kind, 'fixed_center_id': fc, 'fixed_slot_id': fs, 'status': status, 'note': note}


@route('POST', '/api/drivers')
def create_driver(h, conn, q, body, user):
    names = body.get('names')
    if isinstance(names, list):
        items = [n.strip() for n in names if isinstance(n, str) and n.strip()]
        if not items:
            raise AppError('登録する名前を入力してください。')
        base = conn.execute('SELECT COALESCE(MAX(sort),0) FROM drivers').fetchone()[0]
        ids = []
        for i, n in enumerate(items):
            f = driver_fields(conn, {**body, 'name': n})
            ids.append(conn.execute('INSERT INTO drivers(name, kind, fixed_center_id, fixed_slot_id, status, note, sort) '
                                    'VALUES(?,?,?,?,?,?,?)', (f['name'], f['kind'], f['fixed_center_id'], f['fixed_slot_id'],
                                                              f['status'], f['note'], base + i + 1)).lastrowid)
        log(conn, user['username'], 'ドライバー一括登録', {'count': len(ids)})
        return {'ids': ids}
    f = driver_fields(conn, body)
    base = conn.execute('SELECT COALESCE(MAX(sort),0) FROM drivers').fetchone()[0]
    did = conn.execute('INSERT INTO drivers(name, kind, fixed_center_id, fixed_slot_id, status, note, sort) '
                       'VALUES(?,?,?,?,?,?,?)', (f['name'], f['kind'], f['fixed_center_id'], f['fixed_slot_id'],
                                                 f['status'], f['note'], base + 1)).lastrowid
    log(conn, user['username'], 'ドライバー登録', {'id': did, 'name': f['name']})
    return {'id': did}


@route('PUT', r'/api/drivers/(\d+)')
def update_driver(h, conn, q, body, user, did):
    d = conn.execute('SELECT * FROM drivers WHERE id=?', (did,)).fetchone()
    if not d:
        raise AppError('ドライバーが見つかりません。', 404)
    f = driver_fields(conn, body, dict(d))
    conn.execute('UPDATE drivers SET name=?, kind=?, fixed_center_id=?, fixed_slot_id=?, status=?, note=? WHERE id=?',
                 (f['name'], f['kind'], f['fixed_center_id'], f['fixed_slot_id'], f['status'], f['note'], did))
    log(conn, user['username'], 'ドライバー変更', {'id': int(did), **f})
    return {'ok': True}


@route('DELETE', r'/api/drivers/(\d+)')
def delete_driver(h, conn, q, body, user, did):
    d = conn.execute('SELECT * FROM drivers WHERE id=? AND deleted_at IS NULL', (did,)).fetchone()
    if not d:
        raise AppError('ドライバーが見つかりません。', 404)
    conn.execute('UPDATE drivers SET deleted_at=? WHERE id=?', (dbm.now_iso(), did))
    log(conn, user['username'], 'ドライバー削除（履歴は保持）', {'id': int(did), 'name': d['name']})
    return {'ok': True}


@route('POST', r'/api/drivers/(\d+)/restore')
def restore_driver(h, conn, q, body, user, did):
    conn.execute('UPDATE drivers SET deleted_at=NULL WHERE id=?', (did,))
    log(conn, user['username'], 'ドライバー復元', {'id': int(did)})
    return {'ok': True}


# ---------------------------------------------------------------- 休み希望
@route('GET', '/api/availability')
def get_availability(h, conn, q, body, user):
    ctx = L.Ctx(conn, q.get('month'))
    drivers = [d for d in ctx.drivers.values() if not d['deleted_at']]
    return {'drivers': drivers, 'avail': {f'{k[0]}|{k[1]}': v for k, v in ctx.avail.items()},
            'forecast': L.availability_forecast(ctx),
            'dates': L.month_view(ctx)['dates'],
            'centers': [{'id': c['id'], 'name': c['name'], 'midday_start': c['midday_start']} for c in ctx.centers]}


@route('POST', '/api/availability')
def set_availability(h, conn, q, body, user):
    changes = body.get('changes') or []
    if not isinstance(changes, list) or not changes:
        raise AppError('変更内容がありません。')
    conn.execute('BEGIN')
    try:
        for c in changes:
            did = as_int(c.get('driver_id'), 'ドライバー')
            date = L.parse_date(c.get('date')).isoformat()
            v = c.get('value') or ''
            if v not in ('', '休', '昼'):
                raise AppError('入力値は「－」「休」「昼」のいずれかです。')
            if v:
                conn.execute('INSERT OR REPLACE INTO availability(driver_id, date, value) VALUES(?,?,?)', (did, date, v))
            else:
                conn.execute('DELETE FROM availability WHERE driver_id=? AND date=?', (did, date))
        log(conn, user['username'], '休み希望入力', {'count': len(changes)})
        conn.execute('COMMIT')
    except Exception:
        conn.execute('ROLLBACK')
        raise
    return {'ok': True}


# ---------------------------------------------------------------- 増車
@route('GET', '/api/extras')
def get_extras(h, conn, q, body, user):
    ctx = L.Ctx(conn, q.get('month'))
    slots = []
    for s in ctx.slots:
        if s['kind'] != 'extra':
            continue
        slots.append({'id': s['id'], 'label': ctx.slot_label(s), 'center_id': s['center_id'],
                      'name': s['name'], 'start': s['start'], 'end': s['end'], 'active': s['active'],
                      'weekly': sorted(ctx.weekly.get(s['id'], [])),
                      'overrides': {d: ctx.extra_date[(s['id'], d)] for d in ctx.iso if (s['id'], d) in ctx.extra_date},
                      'open': [d for d in ctx.iso if ctx.is_open(d, s)],
                      'filled': {d: ctx.cell_name(ctx.assign.get(L.ckey(d, s['id']))) for d in ctx.iso}})
    return {'slots': slots, 'dates': L.month_view(ctx)['dates'], 'state': ctx.state}


@route('POST', '/api/extras/weekly')
def set_extra_weekly(h, conn, q, body, user):
    sid = as_int(body.get('slot_id'), '号車')
    wds = body.get('weekdays') or []
    if not all(isinstance(w, int) and 0 <= w <= 6 for w in wds):
        raise AppError('曜日の指定が正しくありません。')
    conn.execute('DELETE FROM extra_weekly WHERE slot_id=?', (sid,))
    for w in set(wds):
        conn.execute('INSERT INTO extra_weekly(slot_id, weekday) VALUES(?,?)', (sid, w))
    if body.get('month'):
        L.parse_month(body['month'])
        touch_month(conn, body['month'])
    log(conn, user['username'], '増車（曜日設定）', {'slot_id': sid, 'weekdays': sorted(set(wds))})
    return {'ok': True}


@route('POST', '/api/extras/dates')
def set_extra_dates(h, conn, q, body, user):
    sid = as_int(body.get('slot_id'), '号車')
    state = body.get('state')
    if state not in ('on', 'off', 'inherit'):
        raise AppError('設定内容が正しくありません。')
    dates = [L.parse_date(d).isoformat() for d in (body.get('dates') or [])]
    if not dates:
        raise AppError('日付を選択してください。')
    months = set()
    for d in dates:
        if state == 'inherit':
            conn.execute('DELETE FROM extra_dates WHERE slot_id=? AND date=?', (sid, d))
        else:
            conn.execute('INSERT OR REPLACE INTO extra_dates(slot_id, date, enabled) VALUES(?,?,?)',
                         (sid, d, 1 if state == 'on' else 0))
        months.add(month_of(d))
    for m in months:
        touch_month(conn, m)
    log(conn, user['username'], '増車（日付設定）', {'slot_id': sid, 'state': state, 'dates': dates})
    return {'ok': True}


# ---------------------------------------------------------------- シフト
def month_payload(conn, month):
    ctx = L.Ctx(conn, month)
    v = L.month_view(ctx)
    v['issues'] = L.validate(ctx)
    v['stats'] = L.fill_stats(ctx)
    v['config_warnings'] = L.config_warnings(ctx)
    s = L.sales_summary(ctx)
    v['sales'] = {r['driver_id']: {'sales': r['sales'], 'days': r['days']} for r in s['drivers']}
    v['sales_summary'] = {k: s[k] for k in ('total', 'avg', 'max', 'min', 'diff', 'provisional')}
    v['drivers'] = [{'id': d['id'], 'name': d['name'], 'kind': d['kind'], 'fixed_center_id': d['fixed_center_id'],
                     'status': d['status'], 'deleted': bool(d['deleted_at'])} for d in ctx.drivers.values()]
    v['has_undo'] = bool(conn.execute('SELECT 1 FROM undo WHERE month=?', (month,)).fetchone())
    return v


@route('GET', '/api/month')
def get_month(h, conn, q, body, user):
    return month_payload(conn, q.get('month'))


@route('POST', '/api/cell')
def edit_cell(h, conn, q, body, user):
    date = L.parse_date(body.get('date')).isoformat()
    sid = as_int(body.get('slot_id'), '号車')
    slot = conn.execute('SELECT * FROM slots WHERE id=?', (sid,)).fetchone()
    if not slot:
        raise AppError('号車が見つかりません。', 404)
    action = body.get('action')
    now = dbm.now_iso()
    cur = conn.execute('SELECT * FROM assignments WHERE date=? AND slot_id=?', (date, sid)).fetchone()
    if action == 'set':
        did = body.get('driver_id')
        free = None
        if did:
            did = as_int(did, 'ドライバー')
            if not conn.execute('SELECT 1 FROM drivers WHERE id=?', (did,)).fetchone():
                raise AppError('ドライバーが見つかりません。', 404)
        else:
            name = str(body.get('name') or '').strip()
            if not name:
                raise AppError('ドライバー名を入力してください。')
            if len(name) > 40:
                raise AppError('名前が長すぎます（40文字以内）。')
            hits = conn.execute('SELECT id FROM drivers WHERE name=? AND deleted_at IS NULL', (name,)).fetchall()
            if len(hits) == 1:
                did = hits[0]['id']   # 登録済みドライバーと同名なら内部IDで管理
            else:
                did, free = None, name
        conn.execute('INSERT OR REPLACE INTO assignments(date, slot_id, driver_id, free_name, locked, manual, source, updated_at) '
                     'VALUES(?,?,?,?,1,1,"manual",?)', (date, sid, did, free, now))
    elif action == 'clear':
        conn.execute('INSERT OR REPLACE INTO assignments(date, slot_id, driver_id, free_name, locked, manual, source, updated_at) '
                     'VALUES(?,?,NULL,NULL,1,1,"manual",?)', (date, sid, now))
    elif action == 'reset':
        conn.execute('DELETE FROM assignments WHERE date=? AND slot_id=?', (date, sid))
    elif action in ('lock', 'unlock'):
        if cur:
            conn.execute('UPDATE assignments SET locked=? WHERE date=? AND slot_id=?',
                         (1 if action == 'lock' else 0, date, sid))
        elif action == 'lock':
            conn.execute('INSERT INTO assignments(date, slot_id, locked, manual, source, updated_at) '
                         'VALUES(?,?,1,0,"manual",?)', (date, sid, now))
    else:
        raise AppError('操作が正しくありません。')
    touch_month(conn, month_of(date))
    log(conn, user['username'], 'シフト修正', {'date': date, 'slot_id': sid, 'action': action,
                                             'before': dict(cur) if cur else None,
                                             'driver_id': body.get('driver_id'), 'name': body.get('name')})
    return {'ok': True}


@route('POST', '/api/lock-month')
def lock_month(h, conn, q, body, user):
    month = body.get('month')
    dates = L.month_dates(month)
    lock = 1 if body.get('lock') else 0
    conn.execute('UPDATE assignments SET locked=? WHERE date BETWEEN ? AND ? AND (driver_id IS NOT NULL OR free_name IS NOT NULL)',
                 (lock, dates[0].isoformat(), dates[-1].isoformat()))
    if not lock:
        conn.execute('DELETE FROM assignments WHERE date BETWEEN ? AND ? AND driver_id IS NULL AND free_name IS NULL',
                     (dates[0].isoformat(), dates[-1].isoformat()))
    log(conn, user['username'], '一括ロック' if lock else '一括ロック解除', {'month': month})
    return {'ok': True}


@route('POST', '/api/trainees')
def set_trainees(h, conn, q, body, user):
    date = L.parse_date(body.get('date')).isoformat()
    cid = as_int(body.get('center_id'), 'センター')
    entries = body.get('entries') or []
    conn.execute('DELETE FROM trainees WHERE date=? AND center_id=?', (date, cid))
    for e in entries:
        did = as_int(e.get('driver_id'), 'ドライバー', allow_none=True)
        name = str(e.get('name') or '').strip()
        if did:
            r = conn.execute('SELECT name FROM drivers WHERE id=?', (did,)).fetchone()
            if not r:
                raise AppError('ドライバーが見つかりません。', 404)
            name = r['name']
        elif name:
            hits = conn.execute('SELECT id FROM drivers WHERE name=? AND deleted_at IS NULL', (name,)).fetchall()
            if len(hits) == 1:
                did = hits[0]['id']
        if not name:
            continue
        conn.execute('INSERT INTO trainees(date, center_id, driver_id, name) VALUES(?,?,?,?)', (date, cid, did, name))
    touch_month(conn, month_of(date))
    log(conn, user['username'], '研修欄入力', {'date': date, 'center_id': cid, 'entries': entries})
    return {'ok': True}


@route('POST', '/api/autocreate')
def autocreate(h, conn, q, body, user):
    month = body.get('month')
    t0 = time.time()
    ctx = L.Ctx(conn, month)
    if not ctx.centers:
        raise AppError('センターが登録されていません。')
    opt = L.optimize(ctx, time_limit=float(body.get('time_limit') or 3.0))
    conn.execute('BEGIN')
    try:
        L.save_undo(conn, month, ctx)
        L.apply_auto(conn, ctx, opt, dbm.now_iso())
        touch_month(conn, month)
        log(conn, user['username'], '全体自動作成', {'month': month, 'weights': opt['weights']})
        conn.execute('COMMIT')
    except Exception:
        conn.execute('ROLLBACK')
        raise
    ctx2 = L.Ctx(conn, month)
    stats = L.fill_stats(ctx2)
    sales = L.sales_summary(ctx2)
    shortages = L.suggestions(ctx2)
    return {'stats': stats, 'sales': sales, 'center_counts': L.center_counts(ctx2),
            'centers': [{'id': c['id'], 'name': c['name']} for c in ctx2.centers],
            'shortages': shortages, 'skipped': opt['skipped'], 'weights': opt['weights'],
            'issues': [i for i in L.validate(ctx2) if i['severity'] == 'critical'],
            'config_warnings': L.config_warnings(ctx2),
            'elapsed': round(time.time() - t0, 1), 'iterations': opt['iterations']}


@route('POST', '/api/autocreate/undo')
def autocreate_undo(h, conn, q, body, user):
    month = body.get('month')
    dates = L.month_dates(month)
    row = conn.execute('SELECT * FROM undo WHERE month=?', (month,)).fetchone()
    if not row:
        raise AppError('元に戻せる自動作成がありません。')
    rows = json.loads(row['data'])
    conn.execute('BEGIN')
    try:
        conn.execute('DELETE FROM assignments WHERE date BETWEEN ? AND ?', (dates[0].isoformat(), dates[-1].isoformat()))
        for r in rows:
            conn.execute('INSERT INTO assignments(date, slot_id, driver_id, free_name, locked, manual, source, updated_at) '
                         'VALUES(?,?,?,?,?,?,?,?)', (r['date'], r['slot_id'], r['driver_id'], r['free_name'],
                                                     r['locked'], r['manual'], r['source'], r['updated_at']))
        conn.execute('DELETE FROM undo WHERE month=?', (month,))
        touch_month(conn, month)
        log(conn, user['username'], '自動作成を元に戻す', {'month': month})
        conn.execute('COMMIT')
    except Exception:
        conn.execute('ROLLBACK')
        raise
    return {'ok': True}


@route('GET', '/api/suggestions')
def get_suggestions(h, conn, q, body, user):
    ctx = L.Ctx(conn, q.get('month'))
    return {'shortages': L.suggestions(ctx, only_key=q.get('key'))}


@route('POST', '/api/suggestions/apply')
def apply_suggestion(h, conn, q, body, user):
    moves = body.get('moves') or []
    if not moves:
        raise AppError('変更内容がありません。')
    month = month_of(moves[0]['to_key'].split('|')[0])
    ctx = L.Ctx(conn, month)
    conn.execute('BEGIN')
    try:
        L.apply_moves(conn, ctx, moves, dbm.now_iso())
        touch_month(conn, month)
        log(conn, user['username'], '配置変更案を承認', {'moves': moves})
        conn.execute('COMMIT')
    except Exception:
        conn.execute('ROLLBACK')
        raise
    return {'ok': True}


@route('GET', '/api/candidates')
def get_candidates(h, conn, q, body, user):
    date = L.parse_date(q.get('date')).isoformat()
    ctx = L.Ctx(conn, month_of(date))
    return {'candidates': L.candidates(ctx, date, as_int(q.get('slot_id'), '号車'))}


# ---------------------------------------------------------------- 確定・版管理
@route('POST', '/api/confirm')
def confirm(h, conn, q, body, user):
    month = body.get('month')
    ctx = L.Ctx(conn, month)
    crit = [i for i in L.validate(ctx) if i['severity'] == 'critical']
    if crit:
        msgs = '\n'.join(f"・{i['date'] or ''} {i['message']}" for i in crit[:10])
        raise AppError(f'重大な矛盾が{len(crit)}件あるため確定できません。\n{msgs}', 409)
    view = L.month_view(ctx, admin=False)
    sales = L.sales_summary(ctx)
    ver = (ctx.state.get('version') or 0) + 1
    now = dbm.now_iso()
    view['state'] = {'status': 'confirmed', 'version': ver, 'confirmed_at': now}
    snap = {'view': view, 'sales': sales, 'stats': L.fill_stats(ctx)}
    conn.execute('BEGIN')
    try:
        conn.execute('INSERT INTO versions(month, version, created_at, created_by, snapshot, note) VALUES(?,?,?,?,?,?)',
                     (month, ver, now, user['username'], json.dumps(snap, ensure_ascii=False), body.get('note') or ''))
        conn.execute('INSERT OR IGNORE INTO month_state(month) VALUES(?)', (month,))
        conn.execute("UPDATE month_state SET status='confirmed', version=?, dirty=0 WHERE month=?", (ver, month))
        log(conn, user['username'], 'シフト確定', {'month': month, 'version': ver})
        conn.execute('COMMIT')
    except Exception:
        conn.execute('ROLLBACK')
        raise
    return {'version': ver, 'confirmed_at': now}


@route('GET', '/api/versions')
def list_versions(h, conn, q, body, user):
    L.parse_month(q.get('month'))
    rows = conn.execute('SELECT id, month, version, created_at, created_by, note FROM versions WHERE month=? '
                        'ORDER BY version DESC', (q.get('month'),)).fetchall()
    return {'versions': [dict(r) for r in rows]}


@route('GET', r'/api/versions/(\d+)')
def get_version(h, conn, q, body, user, vid):
    r = conn.execute('SELECT * FROM versions WHERE id=?', (vid,)).fetchone()
    if not r:
        raise AppError('確定版が見つかりません。', 404)
    out = dict(r)
    out['snapshot'] = json.loads(r['snapshot'])
    return out


# ---------------------------------------------------------------- 集計
@route('GET', '/api/dashboard')
def dashboard(h, conn, q, body, user):
    month = q.get('month')
    ctx = L.Ctx(conn, month)
    stats = L.fill_stats(ctx)
    sales = L.sales_summary(ctx)
    issues = L.validate(ctx)
    normal = sum(1 for s in ctx.slots if s['active'] and s['kind'] == 'normal')
    extra_slots = [s for s in ctx.slots if s['active'] and s['kind'] == 'extra']
    extra_days = sum(1 for s in extra_slots for d in ctx.iso if ctx.is_open(d, s))
    return {'month': month, 'state': ctx.state,
            'driver_count': len(ctx.active_ids),
            'driver_total': sum(1 for d in ctx.drivers.values() if not d['deleted_at']),
            'center_count': len(ctx.centers), 'normal_slots': normal, 'extra_slots': len(extra_slots),
            'extra_planned': extra_days, 'stats': stats,
            'sales': {k: sales[k] for k in ('total', 'avg', 'max', 'min', 'diff', 'provisional')},
            'critical': [i for i in issues if i['severity'] == 'critical'],
            'warnings': [i for i in issues if i['severity'] == 'warning'],
            'config_warnings': L.config_warnings(ctx),
            'shortages': L.shortage_list(ctx)}


# ---------------------------------------------------------------- 写真からの取り込み
def api_key(conn):
    r = conn.execute("SELECT value FROM app_secrets WHERE key='anthropic_api_key'").fetchone()
    return r['value'] if r else os.environ.get('ANTHROPIC_API_KEY', '')


@route('GET', '/api/photo/key')
def photo_key_status(h, conn, q, body, user):
    k = api_key(conn)
    return {'has_key': bool(k), 'hint': ('…' + k[-4:]) if k else '', 'sdk': PH_SDK, 'local': PL.available()}


@route('PUT', '/api/photo/key')
def photo_key_set(h, conn, q, body, user):
    k = str(body.get('key') or '').strip()
    if not k:
        conn.execute("DELETE FROM app_secrets WHERE key='anthropic_api_key'")
        log(conn, user['username'], '写真読み取りのAPIキーを削除')
        return {'has_key': bool(api_key(conn))}
    if not re.match(r'^sk-ant-[A-Za-z0-9_\-]{20,}$', k):
        raise AppError('APIキーの形式が正しくありません（sk-ant- で始まるキーを貼り付けてください）。')
    conn.execute("INSERT OR REPLACE INTO app_secrets(key, value) VALUES('anthropic_api_key', ?)", (k,))
    log(conn, user['username'], '写真読み取りのAPIキーを登録')
    return {'has_key': True, 'hint': '…' + k[-4:]}


def photo_targets(conn, center_id):
    c = conn.execute('SELECT * FROM centers WHERE id=? AND deleted=0', (center_id,)).fetchone()
    if not c:
        raise AppError('センターが見つかりません。', 404)
    slots = [dict(r) for r in conn.execute(
        'SELECT s.id, s.name, s.start, s.kind, r.name AS route_name FROM slots s JOIN routes r ON r.id=s.route_id '
        'WHERE s.center_id=? AND s.deleted=0 AND r.deleted=0 AND s.active=1 ORDER BY r.sort, r.id, s.sort, s.id',
        (center_id,))]
    return dict(c), slots


@route('POST', '/api/photo/read', lock=False)
def photo_read(h, conn, q, body, user):
    month = body.get('month') or ''
    L.parse_month(month)
    cid = as_int(body.get('center_id'), 'センター')
    images = body.get('images') or []
    if not isinstance(images, list) or not images:
        raise AppError('写真を選択してください。')
    if len(images) > 4:
        raise AppError('一度に読み取れる写真は4枚までです。')
    with LOCK:
        c, slots = photo_targets(conn, cid)
        key = api_key(conn)
        drivers = [dict(r) for r in conn.execute('SELECT id, name FROM drivers WHERE deleted_at IS NULL')]
    if not slots:
        raise AppError('このセンターに号車が登録されていません。')
    labels = [f"{s['route_name'] + ' ' if s['route_name'] else ''}{s['name']}（着車 {s['start'] or '未設定'}）"
              for s in slots]
    engine = body.get('engine') or 'local'
    try:
        if engine == 'claude':
            data = PH.read_photos(key, c['name'], labels, images)
        else:  # この Mac の文字認識（無料）
            if not PL.available():
                raise AppError('このPCでは無料の読み取りが使えません（Mac が必要です）。')
            data = PL.read_photos(DATA_DIR, [s['name'] for s in slots],
                                  [PH.decode_image_bytes(u) for u in images], int(month[5:7]))
        res = PH.map_result(data, month, slots, drivers)
    except PH.PhotoError as e:
        raise AppError(str(e))
    except PL.LocalError as e:
        raise AppError(str(e))
    with LOCK:
        log(conn, user['username'], '写真を読み取り', {'center': c['name'], 'month': month,
                                                     'photos': len(images), 'cells': len(res['cells'])})
    res['slots'] = [{'id': s['id'], 'label': (s['route_name'] + ' ' if s['route_name'] else '') + s['name'],
                     'start': s['start']} for s in slots]
    res['drivers'] = drivers
    return res


@route('POST', '/api/photo/apply')
def photo_apply(h, conn, q, body, user):
    month = body.get('month') or ''
    L.parse_month(month)
    cid = as_int(body.get('center_id'), 'センター')
    c, slots = photo_targets(conn, cid)
    sids = {s['id']: s for s in slots}
    cells = body.get('cells') or {}
    if not isinstance(cells, dict) or not cells:
        raise AppError('反映する内容がありません。')
    now = dbm.now_iso()
    n = {'name': 0, 'need': 0, 'closed': 0}
    conn.execute('BEGIN')
    try:
        for k, v in cells.items():
            date, sid = k.split('|')
            sid = int(sid)
            if not date.startswith(month) or sid not in sids:
                continue
            L.parse_date(date)
            kind = v.get('kind')
            if kind not in PH.KINDS:
                continue
            cur = conn.execute('SELECT * FROM assignments WHERE date=? AND slot_id=?', (date, sid)).fetchone()
            is_extra = sids[sid]['kind'] == 'extra'
            if kind == 'name':
                text = str(v.get('text') or '').strip()[:40]
                did = v.get('driver_id')
                if did and not conn.execute('SELECT 1 FROM drivers WHERE id=? AND deleted_at IS NULL', (did,)).fetchone():
                    did = None
                if not text and not did:
                    continue
                conn.execute('DELETE FROM extra_dates WHERE slot_id=? AND date=?', (sid, date))
                if is_extra:
                    conn.execute('INSERT INTO extra_dates(slot_id, date, enabled) VALUES(?,?,1)', (sid, date))
                conn.execute('INSERT OR REPLACE INTO assignments(date, slot_id, driver_id, free_name, locked, manual, '
                             'source, updated_at) VALUES(?,?,?,?,1,1,"photo",?)',
                             (date, sid, did, None if did else text, now))
                n['name'] += 1
            elif kind in PH.NEED_KINDS:
                conn.execute('DELETE FROM extra_dates WHERE slot_id=? AND date=?', (sid, date))
                if is_extra:
                    conn.execute('INSERT INTO extra_dates(slot_id, date, enabled) VALUES(?,?,1)', (sid, date))
                if cur and cur['source'] == 'photo':  # 以前の取り込みで入った名前は外して空き枠にする
                    conn.execute('DELETE FROM assignments WHERE date=? AND slot_id=?', (date, sid))
                n['need'] += 1
            else:
                conn.execute('INSERT OR REPLACE INTO extra_dates(slot_id, date, enabled) VALUES(?,?,0)', (sid, date))
                conn.execute('DELETE FROM assignments WHERE date=? AND slot_id=?', (date, sid))
                n['closed'] += 1
        touch_month(conn, month)
        log(conn, user['username'], '写真の内容をシフトに反映', {'center': c['name'], 'month': month, **n})
        conn.execute('COMMIT')
    except Exception:
        conn.execute('ROLLBACK')
        raise
    return {'ok': True, **n}


@route('GET', '/api/sales')
def sales(h, conn, q, body, user):
    ctx = L.Ctx(conn, q.get('month'))
    return {'summary': L.sales_summary(ctx), 'center_counts': L.center_counts(ctx),
            'centers': [{'id': c['id'], 'name': c['name']} for c in ctx.centers]}


# ---------------------------------------------------------------- 設定・バックアップ
@route('PUT', '/api/settings')
def put_settings(h, conn, q, body, user):
    if 'weights' in body:
        s = opt_num((body['weights'] or {}).get('sales'), '売上均等化の割合', 0, 100)
        if s is None:
            raise AppError('売上均等化の割合を入力してください。')
        conn.execute("INSERT OR REPLACE INTO settings(key, value) VALUES('weights', ?)", (json.dumps({'sales': s}),))
        log(conn, user['username'], '優先度設定', {'sales': s, 'center': 100 - s})
    if 'safety' in body:
        sf = body['safety'] or {}
        v = {'max_consecutive': opt_num(sf.get('max_consecutive'), '最大連続稼働日数', 1, 31),
             'max_days_month': opt_num(sf.get('max_days_month'), '月間最大稼働日数', 1, 31),
             'min_rest_hours': opt_num(sf.get('min_rest_hours'), '勤務間の最低休息時間', 1, 24, integer=False)}
        conn.execute("INSERT OR REPLACE INTO settings(key, value) VALUES('safety', ?)", (json.dumps(v),))
        log(conn, user['username'], '稼働制限設定', v)
    return {'settings': L.load_settings(conn)}


@route('GET', '/api/backup')
def backup(h, conn, q, body, user):
    data = dbm.dump(conn)
    log(conn, user['username'], 'バックアップ出力')
    name = 'shift-backup-' + time.strftime('%Y%m%d-%H%M%S') + '.json'
    h.extra_headers.append(('Content-Disposition', f'attachment; filename="{name}"'))
    return data


@route('POST', '/api/restore')
def restore(h, conn, q, body, user):
    path = dbm.file_backup(conn, BACKUP_DIR, 'before-restore')
    dbm.restore(conn, body.get('data'))
    dbm.init(conn, seed=False)
    log(conn, user['username'], 'バックアップから復元', {'saved_before': os.path.basename(path)})
    return {'ok': True, 'saved_before': os.path.basename(path)}


@route('POST', '/api/save')
def manual_save(h, conn, q, body, user):
    path = dbm.file_backup(conn, BACKUP_DIR, 'manual')
    log(conn, user['username'], '手動保存', {'file': os.path.basename(path)})
    return {'ok': True, 'file': os.path.basename(path), 'saved_at': dbm.now_iso()}


@route('GET', '/api/history')
def history(h, conn, q, body, user):
    lim = min(500, as_int(q.get('limit') or 100))
    rows = conn.execute('SELECT * FROM history ORDER BY id DESC LIMIT ?', (lim,)).fetchall()
    return {'history': [dict(r) for r in rows]}


# ================================================================ HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = 'ShiftSystem'
    sys_version = ''

    def log_message(self, fmt, *args):
        if os.environ.get('SHIFT_DEBUG'):
            super().log_message(fmt, *args)

    def client_ip(self):
        """接続元IP。プロキシ運用時は、プロキシが付加した X-Forwarded-For の右端（偽装できない値）を使う。"""
        if TRUST_PROXY:
            xff = self.headers.get('X-Forwarded-For')
            if xff:
                return xff.split(',')[-1].strip()
        return self.client_address[0]

    def is_https(self):
        if TLS_ENABLED:
            return True
        if not TRUST_PROXY:
            return False
        if (self.headers.get('X-Forwarded-Proto') or '').lower() == 'https':
            return True
        if PUBLIC_URL.startswith('https://'):
            host = (self.headers.get('X-Forwarded-Host') or self.headers.get('Host') or '').split(',')[0]
            return host.strip().split(':')[0] == urlparse(PUBLIC_URL).hostname
        return False

    def expected_host(self):
        if TRUST_PROXY and self.headers.get('X-Forwarded-Host'):
            return self.headers.get('X-Forwarded-Host').split(',')[0].strip()
        return self.headers.get('Host')

    def allowed_hosts(self):
        hosts = {self.expected_host(), self.headers.get('Host')}
        if PUBLIC_URL:
            hosts.add(urlparse(PUBLIC_URL).netloc)
        return hosts

    def cookie(self, name):
        raw = self.headers.get('Cookie') or ''
        for part in raw.split(';'):
            k, _, v = part.strip().partition('=')
            if k == name:
                return v
        return None

    def start_session(self, conn, username, remember=False):
        u = conn.execute('SELECT * FROM users WHERE username=?', (username,)).fetchone()
        tok = secrets.token_urlsafe(32)
        ttl = REMEMBER_DAYS * 86400 if remember else SESSION_HOURS * 3600
        conn.execute('DELETE FROM sessions WHERE expires_at < ?', (time.time(),))
        conn.execute('INSERT INTO sessions(token_hash, user_id, expires_at, ttl) VALUES(?,?,?,?)',
                     (hashlib.sha256(tok.encode()).hexdigest(), u['id'], time.time() + ttl, ttl))
        c = f'sid={tok}; Path=/; Max-Age={ttl}; HttpOnly; SameSite=Strict'
        if SECURE_COOKIE or self.is_https():
            c += '; Secure'
        self.extra_headers.append(('Set-Cookie', c))
        return {'ok': True, 'username': username}

    def current_user(self, conn):
        tok = self.cookie('sid')
        if not tok:
            return None
        th = hashlib.sha256(tok.encode()).hexdigest()
        r = conn.execute('SELECT u.*, s.expires_at, s.ttl FROM sessions s JOIN users u ON u.id=s.user_id '
                         'WHERE s.token_hash=?', (th,)).fetchone()
        if not r or r['expires_at'] < time.time():
            return None
        ttl = r['ttl'] or SESSION_HOURS * 3600
        if ttl <= SESSION_HOURS * 3600:  # 通常のログインは操作するたびに12時間延長
            conn.execute('UPDATE sessions SET expires_at=? WHERE token_hash=?', (time.time() + ttl, th))
        return r

    def send(self, status, body, ctype='application/json; charset=utf-8', extra=None):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy',
                         "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; "
                         "script-src 'self'; frame-ancestors 'none'")
        if ctype.startswith('application/json'):
            self.send_header('Cache-Control', 'no-store')
        for k, v in (extra or []):
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.handle_any('GET')

    def do_POST(self):
        self.handle_any('POST')

    def do_PUT(self):
        self.handle_any('PUT')

    def do_DELETE(self):
        self.handle_any('DELETE')

    def handle_any(self, method):
        self.extra_headers = []
        u = urlparse(self.path)
        if not u.path.startswith('/api/'):
            if method != 'GET':
                return self.send(405, {'error': '許可されていない操作です。'})
            return self.static(u.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            body = {}
            if method in ('POST', 'PUT', 'DELETE'):
                # CSRF対策: 独自ヘッダー必須 + Origin確認（SameSite=Strict Cookie と併用）
                if self.headers.get('X-Requested-With') != 'shift-app':
                    raise AppError('不正なリクエストです。', 403)
                origin = self.headers.get('Origin')
                if origin and urlparse(origin).netloc not in self.allowed_hosts():
                    raise AppError('不正なリクエスト元です。', 403)
                n = int(self.headers.get('Content-Length') or 0)
                if n > 50 * 1024 * 1024:
                    raise AppError('データが大きすぎます。', 413)
                if n:
                    try:
                        body = json.loads(self.rfile.read(n).decode('utf-8'))
                    except (ValueError, UnicodeDecodeError):
                        raise AppError('送信データの形式が正しくありません。')
            for m, pat, fn, auth, lock in ROUTES:
                if m != method:
                    continue
                mt = pat.match(u.path)
                if not mt:
                    continue
                with LOCK:
                    user = self.current_user(CONN)
                    if auth and not user:
                        raise AppError('ログインが必要です。', 401)
                    if lock:
                        res = fn(self, CONN, q, body, user, *mt.groups())
                if not lock:  # 時間のかかる処理（写真の読み取り）は他の操作を止めない
                    res = fn(self, CONN, q, body, user, *mt.groups())
                return self.send(200, res, extra=self.extra_headers)
            raise AppError('APIが見つかりません。', 404)
        except AppError as e:
            self.send(e.status, {'error': str(e)}, extra=self.extra_headers)
        except Exception as e:  # 予期しないエラーも原因を表示
            traceback.print_exc()
            try:
                if CONN.in_transaction:
                    CONN.execute('ROLLBACK')
            except Exception:
                pass
            self.send(500, {'error': f'サーバー内部でエラーが発生しました（{type(e).__name__}: {e}）。'
                                     '操作をやり直し、解決しない場合はバックアップを取得してください。'})

    def static(self, path):
        if path in ('/', '/index.html') or LINK_RE.match(path):
            path = '/index.html'
        full = os.path.normpath(os.path.join(STATIC, path.lstrip('/')))
        if not full.startswith(STATIC) or not os.path.isfile(full):
            full = os.path.join(STATIC, 'index.html')
        ctype = mimetypes.guess_type(full)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype in ('application/javascript',):
            ctype += '; charset=utf-8'
        with open(full, 'rb') as f:
            self.send(200, f.read(), ctype, extra=[('Cache-Control', 'no-cache')])


class Server(ThreadingHTTPServer):
    # 既定の待ち行列(5)ではブラウザの同時接続で接続リセットが起きるため拡大
    request_queue_size = 128
    daemon_threads = True


def auto_backup_loop():
    while True:
        try:
            with LOCK:
                dbm.file_backup(CONN, BACKUP_DIR, 'auto', keep=30)
        except Exception:
            traceback.print_exc()
        time.sleep(6 * 3600)


def open_db():
    global CONN
    os.makedirs(DATA_DIR, exist_ok=True)
    CONN = dbm.connect(DB_PATH)
    dbm.init(CONN)
    return CONN


def lan_addresses():
    """このPCの社内ネットワーク上のIPアドレス（通信は発生しない）"""
    import socket
    ips = set()
    for target in ('10.255.255.255', '192.168.255.255', '172.31.255.255'):
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect((target, 1))
            ip = s.getsockname()[0]
            s.close()
            if not ip.startswith('127.'):
                ips.add(ip)
        except OSError:
            pass
    return sorted(ips)


def main():
    global TRUST_PROXY, TLS_ENABLED, PUBLIC_URL
    ap = argparse.ArgumentParser(description='配送シフト自動化・管理システム')
    ap.add_argument('--host', default=os.environ.get('SHIFT_HOST', '127.0.0.1'),
                    help='待ち受けアドレス。他の端末から使う場合は 0.0.0.0')
    ap.add_argument('--port', type=int, default=int(os.environ.get('SHIFT_PORT', '8765')))
    ap.add_argument('--trust-proxy', action='store_true', default=TRUST_PROXY,
                    help='リバースプロキシ（Caddy・Tailscale Serve 等）の内側で動かす')
    ap.add_argument('--public-url', default=PUBLIC_URL,
                    help='公開URL（例: https://mac.xxxx.ts.net）。指定するとプロキシ運用モードになる')
    ap.add_argument('--tls-cert', default=os.environ.get('SHIFT_TLS_CERT'), help='HTTPS用の証明書ファイル（PEM）')
    ap.add_argument('--tls-key', default=os.environ.get('SHIFT_TLS_KEY'), help='HTTPS用の秘密鍵ファイル（PEM）')
    ap.add_argument('--reset-password', metavar='USERNAME', help='管理者パスワードを再設定（存在しなければ作成）')
    ap.add_argument('--print-link', action='store_true', help='アクセス用リンクのパス（/a/…）を表示して終了')
    a = ap.parse_args()
    try:  # 自動起動時もログファイルへすぐ書き出す
        sys.stdout.reconfigure(line_buffering=True)
        sys.stderr.reconfigure(line_buffering=True)
    except AttributeError:
        pass
    PUBLIC_URL = (a.public_url or '').strip().rstrip('/')
    if PUBLIC_URL and not re.match(r'^https?://[^/\s]+$', PUBLIC_URL):
        sys.exit('--public-url は https://ホスト名 の形式で指定してください（パスは付けない）。')
    TRUST_PROXY = a.trust_proxy or bool(PUBLIC_URL)
    conn = open_db()
    if a.reset_password:
        pw = getpass.getpass('新しいパスワード（8文字以上）: ')
        validate_pw(pw)
        if conn.execute('SELECT 1 FROM users WHERE username=?', (a.reset_password,)).fetchone():
            conn.execute('UPDATE users SET pw_hash=? WHERE username=?', (hash_pw(pw), a.reset_password))
        else:
            conn.execute('INSERT INTO users(username, pw_hash, created_at) VALUES(?,?,?)',
                         (a.reset_password, hash_pw(pw), dbm.now_iso()))
        conn.execute('DELETE FROM sessions')
        print('パスワードを設定しました。')
        return
    ensure_admin(conn)
    path = '/a/' + access_token(conn)
    if a.print_link:
        print(path)
        return
    threading.Thread(target=auto_backup_loop, daemon=True).start()
    srv = Server((a.host, a.port), Handler)
    if a.tls_cert or a.tls_key:
        import ssl
        if not (a.tls_cert and a.tls_key):
            sys.exit('HTTPSを使う場合は --tls-cert と --tls-key の両方を指定してください。')
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(a.tls_cert, a.tls_key)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
        TLS_ENABLED = True
    scheme = 'https' if TLS_ENABLED else 'http'
    print(f'配送シフト管理システムを起動しました: {scheme}://localhost:{a.port}{path}')
    if a.host in ('0.0.0.0', '::'):
        for ip in lan_addresses():
            print(f'  他の端末からは: {scheme}://{ip}:{a.port}{path}')
    remote = a.host not in ('127.0.0.1', 'localhost', '::1')
    if remote and not TLS_ENABLED and not TRUST_PROXY:
        print('  ※ 暗号化なし(HTTP)で他の端末に公開しています。信頼できる社内ネットワーク、'
              'または Tailscale などのVPN内でのみ使用してください。')
    if PUBLIC_URL:
        print(f'  アクセス用リンク: {PUBLIC_URL}{path}  （このリンクを開くだけで、どの端末からも使えます）')
    elif TRUST_PROXY:
        print('  リバースプロキシ運用モード（接続元IPは X-Forwarded-For を使用）')
    print(f'データ保存先: {DB_PATH}')
    print('終了するには Ctrl+C を押してください。')
    try:
        if PL.available():  # 写真読み取りの準備（初回のみ数十秒）を先に済ませておく
            threading.Thread(target=PL.warm_up, args=(DATA_DIR,), daemon=True).start()
        srv.serve_forever()
    except KeyboardInterrupt:
        print('\n終了しました。')


if __name__ == '__main__':
    main()
