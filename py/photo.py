"""センターから送られてくるシフト表の写真（Excelのスクリーンショット）を Claude API で読み取る。

読み取り結果は「日付 × 号車」ごとに次のいずれかに分類する：
  name         … 名前が書かれている（先方で決定済み）
  blank_white  … 白い空欄（こちらで埋める枠）
  blank_yellow … 黄色の空欄（こちらで埋める枠）
  gray         … グレー（稼働なし）
  orange       … オレンジ・肌色（稼働なし）
  other        … その他の色の空欄（稼働なし扱い）
"""
import base64
import json
import re
import unicodedata

MODEL = 'claude-opus-5-5'
KINDS = ['name', 'blank_white', 'blank_yellow', 'gray', 'orange', 'other']
NEED_KINDS = ('blank_white', 'blank_yellow')

SCHEMA = {
    'type': 'object',
    'properties': {
        'columns': {
            'type': 'array',
            'description': '号車の列見出し（左から順。研修の列は除く）',
            'items': {'type': 'string'},
        },
        'rows': {
            'type': 'array',
            'items': {
                'type': 'object',
                'properties': {
                    'month': {'type': 'integer'},
                    'day': {'type': 'integer'},
                    'cells': {
                        'type': 'array',
                        'items': {
                            'type': 'object',
                            'properties': {
                                'column': {'type': 'string'},
                                'kind': {'type': 'string', 'enum': KINDS},
                                'text': {'type': 'string'},
                            },
                            'required': ['column', 'kind', 'text'],
                            'additionalProperties': False,
                        },
                    },
                },
                'required': ['month', 'day', 'cells'],
                'additionalProperties': False,
            },
        },
    },
    'required': ['columns', 'rows'],
    'additionalProperties': False,
}

PROMPT = """これは配送センター「{center}」のシフト表（Excel）の画面写真です。
行が日付、列が号車です。左端の列に月（例「11月」「12月」「1月」）が書かれ、その右に日にちと曜日があります。
上部の見出しに便（偶数便・奇数便など）、着車時間、号車の番号・記号（例: 1, 2, 3 / A, B, C）があります。

このセンターの号車は次のとおりです（見出しとの対応の参考にしてください）：
{slots}

すべての日付の行について、号車の列ごとにセルを読み取ってください。
- column: その列の号車の見出し（例 "1", "A"）をそのまま書く
- kind: セルの状態
  - name: 名前などの文字が書かれている（背景色に関係なく）。text に書かれている文字をそのまま入れる
  - blank_white: 文字がなく背景が白
  - blank_yellow: 文字がなく背景が黄色
  - gray: 文字がなく背景がグレー（薄いグレー・濃いグレーとも）
  - orange: 文字がなく背景がオレンジ・肌色・薄茶色
  - other: 文字がなく上記以外の色
- name 以外の text は空文字にする
- 「研修」の列、電話番号などの欄外の行は含めない
- month は、その行が属する月（左端の月の表示から判断。年をまたぐ場合は 1 など）
- 写真に写っているすべての日付の行を、上から順に出力する
- 読み取りにくいセルも推測せず、見えたとおりに分類する
"""


class PhotoError(Exception):
    pass


def norm_name(s):
    """表記ゆれを吸収した比較用の名前（髙→高、﨑→崎、空白除去など）"""
    s = unicodedata.normalize('NFKC', s or '')
    s = re.sub(r'[\s　・]', '', s)
    for a, b in (('增', '増'), ('髙', '高'), ('﨑', '崎'), ('邊', '辺'), ('邉', '辺'), ('齋', '斎'), ('齊', '斉'), ('廣', '広')):
        s = s.replace(a, b)
    return s


def slot_key(label):
    """号車名・見出しを比較用に揃える（"1号車"→"1"、"Ａ"→"A"）"""
    s = unicodedata.normalize('NFKC', label or '').strip().upper()
    s = s.replace('号車', '').replace('号', '').replace('便', '')
    return s.strip()


def decode_image(data_url):
    m = re.match(r'^data:(image/(?:jpeg|png|webp|gif));base64,(.+)$', data_url or '', re.S)
    if not m:
        raise PhotoError('画像の形式が正しくありません（JPEG・PNG の写真を選んでください）。')
    raw = m.group(2)
    try:
        if len(base64.b64decode(raw, validate=False)) > 8 * 1024 * 1024:
            raise PhotoError('写真のサイズが大きすぎます。')
    except (ValueError, TypeError):
        raise PhotoError('画像を読み込めませんでした。')
    return m.group(1), raw


def decode_image_bytes(data_url):
    media, raw = decode_image(data_url)
    return media, base64.b64decode(raw)


def read_photos(api_key, center_name, slot_labels, images):
    """写真（複数可）を読み取り、{'columns': [...], 'rows': [...]} を返す。"""
    try:
        import anthropic
    except ImportError:
        raise PhotoError('写真の読み取りに必要な部品（anthropic）がインストールされていません。'
                         '設置ガイドの手順で「python3 -m pip install --user anthropic」を実行してください。')
    if not api_key:
        raise PhotoError('Claude API キーが登録されていません。「各種設定・出力管理」→「写真読み取り（Claude API）」で登録してください。')
    client = anthropic.Anthropic(api_key=api_key)
    content = []
    for url in images:
        media, data = decode_image(url)
        content.append({'type': 'image', 'source': {'type': 'base64', 'media_type': media, 'data': data}})
    content.append({'type': 'text', 'text': PROMPT.format(center=center_name, slots='\n'.join(slot_labels))})
    try:
        resp = client.beta.messages.create(
            model=MODEL,
            max_tokens=16000,
            betas=['server-side-fallback-2026-07-01'],
            fallbacks='default',
            output_config={'effort': 'high', 'format': {'type': 'json_schema', 'schema': SCHEMA}},
            messages=[{'role': 'user', 'content': content}],
            timeout=300,
        )
    except anthropic.AuthenticationError:
        raise PhotoError('Claude API キーが正しくありません。各種設定の「写真読み取り（Claude API）」で確認してください。')
    except anthropic.PermissionDeniedError:
        raise PhotoError('この API キーでは写真の読み取りができません（権限・残高を Anthropic の管理画面で確認してください）。')
    except anthropic.RateLimitError:
        raise PhotoError('読み取りの回数制限に達しました。少し時間をおいてやり直してください。')
    except anthropic.BadRequestError as e:
        raise PhotoError(f'写真を読み取れませんでした（{getattr(e, "message", e)}）。')
    except anthropic.APIStatusError as e:
        raise PhotoError(f'読み取りサービスでエラーが発生しました（{e.status_code}）。時間をおいてやり直してください。')
    except anthropic.APIConnectionError:
        raise PhotoError('読み取りサービスに接続できません。インターネット接続を確認してください。')
    if resp.stop_reason == 'refusal':
        raise PhotoError('この写真は読み取れませんでした。別の写真でお試しください。')
    if resp.stop_reason == 'max_tokens':
        raise PhotoError('写真の内容が多すぎて読み取りきれませんでした。写真を分けて読み取ってください。')
    text = next((b.text for b in resp.content if b.type == 'text'), '')
    try:
        data = json.loads(text)
    except ValueError:
        raise PhotoError('読み取り結果を解釈できませんでした。もう一度お試しください。')
    return data


def map_result(data, month, slots, drivers):
    """読み取り結果を、対象月の「日付|号車ID」ごとのセルに変換する。

    slots: [{'id', 'name', 'route_name'}]、drivers: [{'id', 'name'}]
    戻り値: {'cells': {"YYYY-MM-DD|slot_id": {...}}, 'unmapped_columns': [...], 'dates': [...]}"""
    y, m = int(month[:4]), int(month[5:7])
    by_key = {}
    for s in slots:
        by_key.setdefault(slot_key(s['name']), []).append(s)
    col_slot = {}
    unmapped = []
    for col in data.get('columns') or []:
        cand = by_key.get(slot_key(col)) or []
        if len(cand) == 1:
            col_slot[col] = cand[0]['id']
        elif slot_key(col) and col not in unmapped:
            unmapped.append(col)
    dmap = {}
    for d in drivers:
        dmap.setdefault(norm_name(d['name']), d['id'])
    cells = {}
    dates = set()
    for r in data.get('rows') or []:
        if r.get('month') != m or not (1 <= int(r.get('day') or 0) <= 31):
            continue
        date = f'{y:04d}-{m:02d}-{int(r["day"]):02d}'
        dates.add(date)
        for c in r.get('cells') or []:
            sid = col_slot.get(c.get('column'))
            if not sid:
                continue
            kind = c.get('kind') if c.get('kind') in KINDS else 'other'
            text = (c.get('text') or '').strip() if kind == 'name' else ''
            if kind == 'name' and not text:
                kind = 'blank_white'
            cells[f'{date}|{sid}'] = {'kind': kind, 'text': text,
                                      'driver_id': dmap.get(norm_name(text)) if text else None}
    return {'cells': cells, 'unmapped_columns': unmapped, 'dates': sorted(dates)}
