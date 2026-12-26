"""Локальный сервер Budget: статика + API данных в томе контейнера.

Данные хранятся раздельно: вишлист — в db.json, бюджет — в budget.json.

Эндпоинты:
  GET  /api/db      — вся база вишлиста {state, skipped, assets}
  PUT  /api/state   — обновить {state, skipped}
  PUT  /api/assets  — обновить {assets}
  PUT  /api/db      — полная замена базы вишлиста (восстановление из копии)
  GET  /api/budget  — база бюджета {initial, transactions}
  PUT  /api/budget  — полная замена базы бюджета
"""
import http.server
import json
import os
import tempfile
import threading
import time
import urllib.parse
import urllib.request

DATA_DIR = os.environ.get(
    'DATA_DIR',
    os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data'),
)
DB_PATH = os.path.join(DATA_DIR, 'db.json')
BUDGET_PATH = os.path.join(DATA_DIR, 'budget.json')
_lock = threading.Lock()


def _read_db():
    try:
        with open(DB_PATH, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return {}


def _write_db(db):
    os.makedirs(DATA_DIR, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=DATA_DIR, suffix='.tmp')
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump(db, f, ensure_ascii=False)
    os.replace(tmp, DB_PATH)


def _read_budget():
    try:
        with open(BUDGET_PATH, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return {}


def _write_budget(budget):
    os.makedirs(DATA_DIR, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=DATA_DIR, suffix='.tmp')
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump(budget, f, ensure_ascii=False)
    os.replace(tmp, BUDGET_PATH)


# MOEX-proxy: цены акций/облигаций МосБиржи (ISS) + курсы валют ЦБ.
# Кэш в памяти, чтобы не дёргать внешние API на каждый клик.
MOEX_CACHE = {}
MOEX_CACHE_TTL = 120
FX_CACHE = {'ts': 0, 'data': None}
FX_CACHE_TTL = 6 * 3600


def _http_json(url, timeout=12):
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (personal budget app)'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def _first_row(table):
    if not isinstance(table, dict):
        return None
    cols = table.get('columns') or []
    data = table.get('data') or []
    if not cols or not data:
        return None
    return dict(zip(cols, data[0]))


def _moex_sec(secid):
    """Цена бумаги: сначала акции (TQBR), затем облигации (TQBR, затем ОФЗ-борд TQOB)."""
    secid = (secid or '').strip().upper()
    if not secid:
        return None
    now = time.time()
    hit = MOEX_CACHE.get(secid)
    if hit and now - hit[0] < MOEX_CACHE_TTL:
        return hit[1]
    result = None
    boards = (('stock', 'shares', 'TQBR'), ('stock', 'bonds', 'TQBR'), ('stock', 'bonds', 'TQOB'))
    for engine, market, board in boards:
        url = ('https://iss.moex.com/iss/engines/%s/markets/%s/boards/%s/securities/%s.json?iss.meta=off'
               % (engine, market, board, urllib.parse.quote(secid)))
        try:
            j = _http_json(url)
        except Exception:
            continue
        sec = _first_row(j.get('securities'))
        md = _first_row(j.get('marketdata'))
        if not sec:
            continue
        last = md.get('LAST') if md else None
        if last is None:
            last = sec.get('PREVPRICE')
        if last is None:
            continue
        result = {
            'secid': sec.get('SECID') or secid,
            'name': sec.get('SHORTNAME') or sec.get('SECNAME'),
            'kind': 'bond' if market == 'bonds' else 'stock',
            'last': last,
            'prevprice': sec.get('PREVPRICE'),
            'facevalue': sec.get('FACEVALUE'),
            'lotsize': sec.get('LOTSIZE'),
            'decimals': sec.get('DECIMALS'),
        }
        break
    if result:
        MOEX_CACHE[secid] = (now, result)
    return result


def _moex_search(q):
    url = 'https://iss.moex.com/iss/securities.json?q=%s&iss.meta=off&limit=20' % urllib.parse.quote(q or '')
    j = _http_json(url)
    table = j.get('securities') or {}
    cols = table.get('columns') or []
    rows = table.get('data') or []
    out = []
    for r in rows:
        d = dict(zip(cols, r))
        out.append({
            'secid': d.get('secid'),
            'name': d.get('shortname') or d.get('name'),
            'type': d.get('type'),
            'traded': bool(d.get('is_traded')),
            'board': d.get('primary_boardid'),
        })
    return out


def _cbr_fx():
    """Официальные курсы ЦБ на сегодня (обновляются раз в день — кэш 6 часов)."""
    now = time.time()
    if FX_CACHE['data'] and now - FX_CACHE['ts'] < FX_CACHE_TTL:
        return FX_CACHE['data']
    j = _http_json('https://www.cbr-xml-daily.ru/daily_json.js')
    val = {}
    for code, v in (j.get('Valute') or {}).items():
        val[code] = {'value': v.get('Value'), 'nominal': v.get('Nominal') or 1, 'prev': v.get('Previous')}
    FX_CACHE['ts'] = now
    FX_CACHE['data'] = val
    return val


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, must-revalidate')
        self.send_header('Pragma', 'no-cache')
        super().end_headers()

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self):
        length = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(length) if length else b'{}'
        return json.loads(raw or b'{}')

    def do_GET(self):
        route = self.path.split('?')[0]
        if route == '/api/db':
            with _lock:
                self._json(_read_db())
            return
        if route == '/api/budget':
            with _lock:
                self._json(_read_budget())
            return
        if route in ('/api/moex/sec', '/api/moex/search', '/api/moex/fx'):
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            try:
                if route == '/api/moex/sec':
                    ids = (qs.get('ids') or [''])[0]
                    out = {}
                    for s in [x.strip() for x in ids.split(',') if x.strip()][:30]:
                        r = _moex_sec(s)
                        if r:
                            out[s.upper()] = r
                    self._json(out)
                elif route == '/api/moex/search':
                    self._json(_moex_search((qs.get('q') or [''])[0]))
                else:
                    self._json(_cbr_fx())
            except Exception as e:
                self._json({'error': str(e)}, 502)
            return
        super().do_GET()

    def do_PUT(self):
        route = self.path.split('?')[0]
        if route not in ('/api/db', '/api/state', '/api/assets', '/api/budget'):
            self.send_error(404)
            return
        try:
            payload = self._read_body()
        except Exception:
            self.send_error(400, 'invalid json')
            return
        with _lock:
            if route == '/api/budget':
                _write_budget(payload)
            else:
                db = _read_db()
                if route == '/api/db':
                    db = payload
                elif route == '/api/state':
                    db['state'] = payload.get('state')
                    if 'skipped' in payload:
                        db['skipped'] = payload['skipped']
                else:  # /api/assets
                    db['assets'] = payload.get('assets', [])
                _write_db(db)
        self._json({'ok': True})


if __name__ == '__main__':
    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    host = os.environ.get('HOST', '127.0.0.1')
    port = int(os.environ.get('PORT', '8000'))
    http.server.ThreadingHTTPServer((host, port), NoCacheHandler).serve_forever()