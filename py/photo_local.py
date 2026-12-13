"""シフト表の写真を、この Mac の中だけで読み取る（無料・インターネット不要）。

1. Mac 標準の文字認識（Vision）で文字と1文字ごとの位置を読む（ocr/macocr.swift）
2. 画像の罫線（黒い線）から表のマス目を見つける
3. マスの背景色（白・黄・グレー・オレンジ）と中の文字から、各マスを分類する
4. 日付の列・号車の見出しから「何月何日の何号車か」を決める

戻り値は Claude API 版と同じ形 {'columns': [...], 'rows': [{'month','day','cells':[...]}]}。
"""
import json
import os
import re
import subprocess
import tempfile
import threading
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, 'ocr', 'macocr.swift')
WEEK = '月火水木金土日'
OCR_FIX = str.maketrans({'士': '土', '曰': '日', '目': '日', 'l': '1', 'I': '1', '|': '1', 'ｌ': '1', 'O': '0', 'o': '0', 'S': '5'})


class LocalError(Exception):
    pass


# ---------------------------------------------------------------- 文字認識の補助プログラム
def bin_path(data_dir):
    return os.path.join(data_dir, 'bin', 'macocr')


def available():
    """この PC で無料の読み取りが使えるか（macOS で、補助プログラムを作れる/作ってある）"""
    import platform
    if platform.system() != 'Darwin':
        return False
    return True


_BUILD = threading.Lock()


def _blank_png(w=16, h=16):
    import struct
    import zlib
    raw = b''.join(b'\x00' + b'\xff\xff\xff' * w for _ in range(h))

    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))


def warm_up(data_dir):
    try:
        b = ensure_bin(data_dir)
        # 文字認識の初回読み込み（20秒ほど）を済ませる
        with tempfile.TemporaryDirectory() as td:
            ip = os.path.join(td, 'w.png')
            with open(ip, 'wb') as f:
                f.write(_blank_png())
            subprocess.run([b, ip, os.path.join(td, 'px')], capture_output=True, timeout=180)
    except Exception:  # noqa: BLE001  準備に失敗しても、実際の読み取り時にもう一度試す
        pass


def ensure_bin(data_dir):
    with _BUILD:
        return _ensure_bin(data_dir)


def _ensure_bin(data_dir):
    b = bin_path(data_dir)
    if os.path.exists(b) and os.path.getmtime(b) >= os.path.getmtime(SRC):
        return b
    os.makedirs(os.path.dirname(b), exist_ok=True)
    try:
        r = subprocess.run(['swiftc', '-O', SRC, '-o', b + '.tmp'], capture_output=True, text=True, timeout=300)
    except (OSError, subprocess.TimeoutExpired):
        raise LocalError('文字認識の準備ができませんでした。ターミナルで「xcode-select --install」を実行してから、もう一度お試しください。')
    if r.returncode != 0:
        raise LocalError('文字認識の準備ができませんでした（' + (r.stderr or '').strip()[:200] + '）。')
    os.replace(b + '.tmp', b)
    return b


def _run(args):
    try:
        r = subprocess.run(args, capture_output=True, timeout=180)
    except subprocess.TimeoutExpired:
        raise LocalError('文字認識に時間がかかりすぎました。写真を分けてお試しください。')
    if r.returncode != 0:
        raise LocalError('写真を読み取れませんでした（' + r.stderr.decode('utf-8', 'replace').strip()[:200] + '）。')
    return json.loads(r.stdout.decode('utf-8'))


def read_one(data_dir, image_bytes, slot_names, target_month=None):
    b = ensure_bin(data_dir)
    with tempfile.TemporaryDirectory() as td:
        ip = os.path.join(td, 'in.img')
        pp = os.path.join(td, 'px.rgba')
        with open(ip, 'wb') as f:
            f.write(image_bytes)
        data = _run([b, ip, pp])
        with open(pp, 'rb') as f:
            px = f.read()

        def reocr(rects):
            if not rects:
                return []
            arg = ';'.join(','.join(str(int(v)) for v in r) for r in rects)
            return _run([b, ip, '--crops', arg]).get('crops') or [''] * len(rects)
        return analyze(data, px, slot_names, target_month, reocr)


# ---------------------------------------------------------------- 表の解析
class Img:
    def __init__(self, w, h, px):
        self.w, self.h, self.px = w, h, px
        # 暗い画素（罫線・文字）
        n = w * h
        dk = bytearray(n)
        p = px
        for i in range(n):
            j = i * 4
            if p[j] * 30 + p[j + 1] * 59 + p[j + 2] * 11 < 11000:  # 輝度 < 110
                dk[i] = 1
        self.dk = dk

    @classmethod
    def from_mask(cls, w, h, px, dk):
        """暗い画素の判定を済ませたもの（iPhone・iPad では画面側で計算して渡す）"""
        im = cls.__new__(cls)
        im.w, im.h, im.px, im.dk = w, h, px, dk
        return im

    def rgb(self, x, y):
        j = (y * self.w + x) * 4
        return self.px[j], self.px[j + 1], self.px[j + 2]


def _runs_max(seq, gap=2):
    """0/1 の並びで、短い切れ目を許した 1 の最長連続長"""
    best = cur = miss = 0
    for v in seq:
        if v:
            cur += 1 + miss if cur else 1
            miss = 0
            best = max(best, cur)
        elif cur:
            miss += 1
            if miss > gap:
                cur = miss = 0
    return best


def _group(idx, tol=2):
    out = []
    for i in idx:
        if out and i - out[-1][1] <= tol:
            out[-1][1] = i
        else:
            out.append([i, i])
    return out


def find_lines(im):
    w, h, dk = im.w, im.h, im.dk
    hs = [y for y in range(h) if _runs_max(dk[y * w:(y + 1) * w]) >= 0.35 * w]
    vs = []
    for x in range(w):
        if _runs_max(dk[x::w]) >= 0.18 * h:
            vs.append(x)
    return _group(hs), _group(vs)


def _intervals(lines, minsize=10):
    out = []
    for a, b in zip(lines, lines[1:]):
        lo, hi = a[1] + 1, b[0] - 1
        if hi - lo + 1 >= minsize:
            out.append((lo, hi))
    return out


def _find(ivs, v):
    for i, (lo, hi) in enumerate(ivs):
        if lo - 2 <= v <= hi + 2:
            return i
    return None


def cell_color(im, x0, x1, y0, y1):
    """マスの背景色（文字を除いた中央値）"""
    mx, my = max(2, (x1 - x0) // 8), max(2, (y1 - y0) // 6)
    xs = range(x0 + mx, x1 - mx + 1, max(1, (x1 - x0) // 24))
    ys = range(y0 + my, y1 - my + 1, max(1, (y1 - y0) // 10))
    allp, light = [], []
    for y in ys:
        for x in xs:
            r, g, b = im.rgb(x, y)
            allp.append((r, g, b))
            if r * 30 + g * 59 + b * 11 >= 15000:
                light.append((r, g, b))
    pts = light if len(light) >= len(allp) * 0.3 else allp
    if not pts:
        return 255, 255, 255
    med = lambda k: sorted(p[k] for p in pts)[len(pts) // 2]  # noqa: E731
    return med(0), med(1), med(2)


def classify(rgb):
    r, g, b = rgb
    sat = max(rgb) - min(rgb)
    lum = (r * 30 + g * 59 + b * 11) / 100
    if sat < 28:
        return 'blank_white' if lum >= 240 else 'gray'
    if r >= 200 and g >= 195 and b <= 170 and r - b >= 60:
        return 'blank_yellow'
    if r >= 200 and 110 <= g < 220 and r - b >= 35 and r > g:
        return 'orange'
    if lum >= 245:
        return 'blank_white'
    return 'other'


def _clean(s):
    s = unicodedata.normalize('NFKC', s)
    return re.sub(r'[\s|｜\-_ー—―.,。、・:：;\'"`]+', '', s) if not re.search(r'[一-龥ぁ-んァ-ヶ]', s) else \
        re.sub(r'[\s|｜]+', '', s)


def _int(s):
    s = unicodedata.normalize('NFKC', s or '').translate(OCR_FIX).strip()
    s = re.sub(r'[^0-9]', '', s) if re.fullmatch(r'[0-9]{1,2}[^0-9一-龥]?', s) else s
    return int(s) if re.fullmatch(r'[0-9]{1,2}', s) else None


def slot_key(label):
    s = unicodedata.normalize('NFKC', label or '').strip().upper()
    for a in ('号車', '号', '便'):
        s = s.replace(a, '')
    return s.strip()


def has_ink(im, x0, x1, y0, y1):
    """マスの中に文字らしい黒い部分があるか（罫線を避けて内側だけ見る）"""
    n = dark = 0
    for y in range(y0 + 3, y1 - 2):
        row = im.dk[y * im.w + x0 + 3:y * im.w + x1 - 2]
        n += len(row)
        dark += sum(row)
    return n and dark >= 25 and dark / n >= 0.01


def analyze(data, px, slot_names, target_month=None, reocr=None, im=None, lines=None):
    w, h = data['width'], data['height']
    im = im or Img(w, h, px)
    hl, vl = lines or find_lines(im)
    rows, cols = _intervals(hl), _intervals(vl)
    if len(rows) < 5 or len(cols) < 3:
        raise LocalError('写真から表のマス目が見つかりませんでした。表全体がはっきり写った写真でお試しください。')

    # 文字をマスに振り分ける（1文字ずつ。隣のマスとつながって読まれても分けられる）
    text = {}
    for t in data['texts']:
        s = t['text']
        for ch, box in zip(s, t['chars']):
            cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
            ri, ci = _find(rows, cy), _find(cols, cx)
            if ri is None or ci is None:
                continue
            text.setdefault((ri, ci), []).append((cx, ch))
    cell = {k: ''.join(c for _, c in sorted(v)) for k, v in text.items()}
    get = lambda ri, ci: cell.get((ri, ci), '')  # noqa: E731

    # 日にちの列（1〜31 の数字が最も多い列）
    best = (0, None)
    for ci in range(len(cols)):
        n = sum(1 for ri in range(len(rows)) if _int(get(ri, ci)) and 1 <= _int(get(ri, ci)) <= 31)
        best = max(best, (n, ci), key=lambda x: x[0])
    if best[0] < 5:
        raise LocalError('写真から日付の列が見つかりませんでした。日付の列が写るように撮ってください。')
    dcol = best[1]
    wcol = dcol + 1 if dcol + 1 < len(cols) else None

    def wday(ri):
        s = unicodedata.normalize('NFKC', get(ri, wcol)).translate(OCR_FIX) if wcol is not None else ''
        m = re.search('[' + WEEK + ']', s)
        return WEEK.index(m.group(0)) if m else None

    known = [ri for ri in range(len(rows)) if _int(get(ri, dcol)) and 1 <= _int(get(ri, dcol)) <= 31]
    first, last = known[0], known[-1]
    hts = sorted(rows[ri][1] - rows[ri][0] for ri in known)
    mh = hts[len(hts) // 2]
    while last + 1 < len(rows) and wday(last + 1) is not None and \
            0.6 * mh <= rows[last + 1][1] - rows[last + 1][0] <= 1.6 * mh:
        last += 1
    drows = [ri for ri in range(first, last + 1) if 0.6 * mh <= rows[ri][1] - rows[ri][0] <= 1.6 * mh]

    # 日にちを決める（読めなかった行は前後から補う。月末で 1 に戻る）
    day = {ri: _int(get(ri, dcol)) for ri in drows}
    day = {ri: d if d and 1 <= d <= 31 else None for ri, d in day.items()}
    # 前後と矛盾する読み取り（例: 7 を 1 と読む）を外す
    seq = drows
    for i, ri in enumerate(seq):
        d = day[ri]
        if d is None:
            continue
        p = day.get(seq[i - 1]) if i > 0 else None
        n = day.get(seq[i + 1]) if i + 1 < len(seq) else None
        if p and n and n == p + 2 and d != p + 1:
            day[ri] = p + 1
    k0 = next(i for i, ri in enumerate(seq) if day[ri])
    for i in range(k0 - 1, -1, -1):  # 先頭側
        day[seq[i]] = day[seq[i + 1]] - 1 if day[seq[i + 1]] and day[seq[i + 1]] > 1 else None
    i = k0
    while i < len(seq):
        j = i + 1
        while j < len(seq) and day[seq[j]] is None:
            j += 1
        a = day[seq[i]]
        if j < len(seq):
            b = day[seq[j]]
            gap = j - i
            if b - a == gap:
                for k in range(1, gap):
                    day[seq[i + k]] = a + k
            elif b < a:  # 間で月が変わる
                L = a + gap - b
                for k in range(1, gap):
                    v = a + k
                    day[seq[i + k]] = v if v <= L else v - L
            else:  # 合わない（読み違い）→ 前から順に
                for k in range(1, gap):
                    day[seq[i + k]] = a + k
        else:
            for k in range(1, j - i):
                day[seq[i + k]] = a + k if a + k <= 31 else None
        i = j

    # 月の区切り（日にちが戻ったところ）
    segs, cur = [], []
    prev = None
    for ri in seq:
        d = day[ri]
        if d is None:
            continue
        if prev is not None and d <= prev:
            segs.append(cur)
            cur = []
        cur.append(ri)
        prev = d
    if cur:
        segs.append(cur)
    # 月の表示（日にちの列より左の「11」「12」「1」など）
    seg_month = [None] * len(segs)
    for ri in range(len(rows)):
        for ci in range(0, dcol):
            m = _int(get(ri, ci))
            if not m or not 1 <= m <= 12:
                continue
            cy = (rows[ri][0] + rows[ri][1]) / 2
            for si, sg in enumerate(segs):
                if rows[sg[0]][0] - 2 <= cy <= rows[sg[-1]][1] + 2 and seg_month[si] is None:
                    seg_month[si] = m
    if all(m is None for m in seg_month) and target_month:
        full = [si for si, sg in enumerate(segs) if day[sg[0]] == 1 and len(sg) >= 28]
        if full:
            seg_month[full[0]] = target_month
    for _ in range(len(segs)):
        for si in range(len(segs)):
            if seg_month[si] is None:
                if si > 0 and seg_month[si - 1]:
                    seg_month[si] = seg_month[si - 1] % 12 + 1
                elif si + 1 < len(segs) and seg_month[si + 1]:
                    seg_month[si] = (seg_month[si + 1] - 2) % 12 + 1

    # 号車の見出し（日付より上の行から、登録されている号車名と一致する文字を探す）
    keys = {slot_key(n): n for n in slot_names}
    head_rows = [ri for ri in range(0, drows[0])]
    order = [slot_key(n) for n in slot_names]
    data_cols = [ci for ci in range((wcol if wcol is not None else dcol) + 1, len(cols))
                 if not any('研修' in get(ri, ci) for ri in head_rows)]
    # 研修・区切りなどの細い列は号車の列ではない
    ws = sorted(cols[ci][1] - cols[ci][0] for ci in data_cols)
    if ws:
        mw = ws[len(ws) // 2]
        data_cols = [ci for ci in data_cols if cols[ci][1] - cols[ci][0] >= 0.65 * mw]

    def head_key(t):
        t = unicodedata.normalize('NFKC', t or '').strip()
        for k in (slot_key(t), slot_key(t.translate(OCR_FIX))):
            if k in keys:
                return k
        return None
    col_label = {}
    for ci in data_cols:
        for ri in reversed(head_rows):
            k = head_key(get(ri, ci))
            if k:
                col_label[ci] = k
                break
    # 見出しが読めなかった列は、見出しのマスを拡大して読み直す（「A」「1」など1文字の見出し）
    miss = [(ri, ci) for ci in data_cols if ci not in col_label for ri in head_rows[-4:]
            if rows[ri][1] - rows[ri][0] >= 8]
    if miss and reocr:
        got = reocr([(cols[ci][0], rows[ri][0], cols[ci][1], rows[ri][1]) for ri, ci in miss])
        for (ri, ci), t in zip(miss, got):
            k = head_key(t)
            if ci not in col_label and k:
                col_label[ci] = k
    # それでも読めない見出しは、両隣の見出しの並びから補う（例: 1,?,3 → 2）
    for ci in data_cols:
        if ci in col_label:
            continue
        lt = [c for c in data_cols if c < ci and c in col_label]
        rt = [c for c in data_cols if c > ci and c in col_label]
        if lt and rt:
            a, b = col_label[lt[-1]], col_label[rt[0]]
            ia, ib = order.index(a), order.index(b)
            pos = data_cols.index(ci) - data_cols.index(lt[-1])
            if ib - ia == data_cols.index(rt[0]) - data_cols.index(lt[-1]) and 0 < pos < ib - ia:
                col_label[ci] = order[ia + pos]
    # 片側だけ読めている場合は、すぐ隣の列から1つずらして補う（例: ?,2,3 → 1）
    for _ in range(len(data_cols)):
        for n, ci in enumerate(data_cols):
            if ci in col_label:
                continue
            have = set(col_label.values())
            cand = None
            if n + 1 < len(data_cols) and data_cols[n + 1] in col_label:
                j = order.index(col_label[data_cols[n + 1]]) - 1
                cand = order[j] if j >= 0 else None
            if (cand is None or cand in have) and n > 0 and data_cols[n - 1] in col_label:
                j = order.index(col_label[data_cols[n - 1]]) + 1
                cand = order[j] if j < len(order) else None
            if cand and cand not in have:
                col_label[ci] = cand
    used = set()
    for ci in sorted(col_label):
        if col_label[ci] in used:
            del col_label[ci]
        else:
            used.add(col_label[ci])

    # 文字があるのに読めなかったマスは、拡大して読み直す（1文字の名前など）
    retry = []
    for sg in segs:
        for ri in sg:
            for ci in col_label:
                t = _clean(get(ri, ci))
                if not (t and re.search(r'[一-龥ぁ-んァ-ヶA-Za-z]', t)) and has_ink(im, *cols[ci], *rows[ri]):
                    retry.append((ri, ci))
    if retry:
        got = reocr([(cols[ci][0], rows[ri][0], cols[ci][1], rows[ri][1]) for ri, ci in retry]) if reocr else []
        for i, (ri, ci) in enumerate(retry):
            t = _clean(got[i]) if i < len(got) else ''
            cell[(ri, ci)] = t if t and re.search(r'[一-龥ぁ-んァ-ヶA-Za-z]', t) else '読取不可'

    # 各マス
    out_rows = []
    for si, sg in enumerate(segs):
        for ri in sg:
            cells = []
            for ci, lab in sorted(col_label.items()):
                x0, x1 = cols[ci]
                y0, y1 = rows[ri]
                t = _clean(get(ri, ci))
                if t and re.search(r'[一-龥ぁ-んァ-ヶA-Za-z]', t):
                    cells.append({'column': lab, 'kind': 'name', 'text': t})
                else:
                    cells.append({'column': lab, 'kind': classify(cell_color(im, x0, x1, y0, y1)), 'text': ''})
            out_rows.append({'month': seg_month[si] or 0, 'day': day[ri], 'cells': cells})
    return {'columns': [col_label[ci] for ci in sorted(col_label)], 'rows': out_rows}


def read_photos(data_dir, slot_names, images, target_month=None):
    """images: [(media_type, bytes)]。複数枚は日付ごとに後の写真を優先してまとめる。"""
    cols, rows = [], {}
    for _, raw in images:
        r = read_one(data_dir, raw, slot_names, target_month)
        for c in r['columns']:
            if c not in cols:
                cols.append(c)
        for row in r['rows']:
            key = (row['month'], row['day'])
            if key in rows:
                have = {c['column'] for c in row['cells']}
                row['cells'] += [c for c in rows[key]['cells'] if c['column'] not in have]
            rows[key] = row
    return {'columns': cols, 'rows': list(rows.values())}
