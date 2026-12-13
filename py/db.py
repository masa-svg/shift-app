"""データベース（SQLite）の初期化・初期データ投入・バックアップ。"""
import json
import os
import sqlite3
import datetime

SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL, created_at TEXT);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at REAL NOT NULL, ttl REAL);
CREATE TABLE IF NOT EXISTS app_secrets(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS access_links(
  token TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS centers(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, sort INTEGER DEFAULT 0,
  midday_start TEXT, deleted INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS routes(
  id INTEGER PRIMARY KEY, center_id INTEGER NOT NULL, name TEXT NOT NULL DEFAULT '',
  sort INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS slots(
  id INTEGER PRIMARY KEY, center_id INTEGER NOT NULL, route_id INTEGER NOT NULL,
  name TEXT NOT NULL, start TEXT, end TEXT,
  kind TEXT NOT NULL DEFAULT 'normal' CHECK(kind IN ('normal','extra')),
  price INTEGER, active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS drivers(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'free' CHECK(kind IN ('fixed','free')),
  fixed_center_id INTEGER, fixed_slot_id INTEGER, status TEXT NOT NULL DEFAULT 'active', note TEXT DEFAULT '',
  sort INTEGER DEFAULT 0, deleted_at TEXT);
CREATE TABLE IF NOT EXISTS availability(
  driver_id INTEGER NOT NULL, date TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(driver_id, date));
CREATE TABLE IF NOT EXISTS extra_weekly(
  slot_id INTEGER NOT NULL, weekday INTEGER NOT NULL, PRIMARY KEY(slot_id, weekday));
CREATE TABLE IF NOT EXISTS extra_dates(
  slot_id INTEGER NOT NULL, date TEXT NOT NULL, enabled INTEGER NOT NULL,
  PRIMARY KEY(slot_id, date));
CREATE TABLE IF NOT EXISTS assignments(
  date TEXT NOT NULL, slot_id INTEGER NOT NULL, driver_id INTEGER, free_name TEXT,
  locked INTEGER DEFAULT 0, manual INTEGER DEFAULT 0, source TEXT, updated_at TEXT,
  PRIMARY KEY(date, slot_id));
CREATE TABLE IF NOT EXISTS trainees(
  id INTEGER PRIMARY KEY, date TEXT NOT NULL, center_id INTEGER NOT NULL,
  driver_id INTEGER, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS month_state(
  month TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'draft',
  version INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS versions(
  id INTEGER PRIMARY KEY, month TEXT NOT NULL, version INTEGER NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT, snapshot TEXT NOT NULL, note TEXT);
CREATE TABLE IF NOT EXISTS history(
  id INTEGER PRIMARY KEY, ts TEXT NOT NULL, user TEXT, action TEXT NOT NULL, detail TEXT);
CREATE TABLE IF NOT EXISTS undo(month TEXT PRIMARY KEY, created_at TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_assign_date ON assignments(date);
CREATE INDEX IF NOT EXISTS idx_avail_date ON availability(date);
CREATE INDEX IF NOT EXISTS idx_trainee_date ON trainees(date);
"""

# バックアップ対象（認証情報は含めない）
BACKUP_TABLES = ['settings', 'centers', 'routes', 'slots', 'drivers', 'availability',
                 'extra_weekly', 'extra_dates', 'assignments', 'trainees', 'month_state',
                 'versions', 'history', 'undo']

DEFAULT_SETTINGS = {
    # 売上均等化の重み（%）。センター均等化は 100 - sales
    'weights': {'sales': 70},
    # 法令・安全上の稼働制限（未確定のため初期値は未設定 = None）
    'safety': {'max_consecutive': None, 'max_days_month': None, 'min_rest_hours': None},
}


def now_iso():
    return datetime.datetime.now().replace(microsecond=0).isoformat(sep=' ')


def connect(path):
    conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA journal_mode=WAL')
    conn.execute('PRAGMA foreign_keys=ON')
    conn.execute('PRAGMA busy_timeout=5000')
    return conn


def init(conn, seed=True):
    conn.executescript(SCHEMA)
    # 既存データベースの移行（列の追加）
    if 'ttl' not in [r[1] for r in conn.execute('PRAGMA table_info(sessions)')]:
        conn.execute('ALTER TABLE sessions ADD COLUMN ttl REAL')
    if 'fixed_slot_id' not in [r[1] for r in conn.execute('PRAGMA table_info(drivers)')]:
        conn.execute('ALTER TABLE drivers ADD COLUMN fixed_slot_id INTEGER')
    for k, v in DEFAULT_SETTINGS.items():
        conn.execute('INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)', (k, json.dumps(v)))
    seeded = conn.execute("SELECT value FROM settings WHERE key='seeded'").fetchone()
    if seed and not seeded:
        seed_centers(conn)
        conn.execute("INSERT INTO settings(key, value) VALUES('seeded', 'true')")


def seed_centers(conn):
    """アプリ版では初期データを入れない（Mac 版のバックアップから引っ越す）"""
    return


def dump(conn):
    out = {'format': 'shift-system-backup', 'version': 1, 'created_at': now_iso(), 'tables': {}}
    for t in BACKUP_TABLES:
        rows = conn.execute(f'SELECT * FROM {t}').fetchall()
        out['tables'][t] = [dict(r) for r in rows]
    return out


def restore(conn, data):
    if not isinstance(data, dict) or data.get('format') != 'shift-system-backup':
        raise ValueError('バックアップファイルの形式が正しくありません。')
    tables = data.get('tables') or {}
    for t in tables:
        if t not in BACKUP_TABLES:
            raise ValueError(f'不明なデータ項目が含まれています: {t}')
    conn.execute('BEGIN')
    try:
        for t in BACKUP_TABLES:
            if t not in tables:
                continue
            cols = [r[1] for r in conn.execute(f'PRAGMA table_info({t})')]
            conn.execute(f'DELETE FROM {t}')
            for row in tables[t]:
                keys = [k for k in row if k in cols]
                conn.execute(f'INSERT INTO {t}({",".join(keys)}) VALUES({",".join("?" * len(keys))})',
                             [row[k] for k in keys])
        conn.execute('COMMIT')
    except Exception:
        conn.execute('ROLLBACK')
        raise


def file_backup(conn, directory, prefix, keep=40):
    os.makedirs(directory, exist_ok=True)
    stamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    path = os.path.join(directory, f'{prefix}-{stamp}.db')
    dest = sqlite3.connect(path)
    try:
        conn.backup(dest)
    finally:
        dest.close()
    files = sorted(f for f in os.listdir(directory) if f.startswith(prefix + '-'))
    for f in files[:-keep]:
        try:
            os.remove(os.path.join(directory, f))
        except OSError:
            pass
    return path
