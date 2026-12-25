"""Локальный сервер Wishlist: статика + API данных в томе контейнера (db.json).

Эндпоинты:
  GET  /api/db      — вся база {state, skipped, assets}
  PUT  /api/state   — обновить {state, skipped}
  PUT  /api/assets  — обновить {assets}
  PUT  /api/db      — полная замена базы (восстановление из копии)
"""
import http.server
import json
import os
import tempfile
import threading

DATA_DIR = os.environ.get(
    'DATA_DIR',
    os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data'),
)
DB_PATH = os.path.join(DATA_DIR, 'db.json')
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
        if self.path.split('?')[0] == '/api/db':
            with _lock:
                self._json(_read_db())
            return
        super().do_GET()

    def do_PUT(self):
        route = self.path.split('?')[0]
        if route not in ('/api/db', '/api/state', '/api/assets'):
            self.send_error(404)
            return
        try:
            payload = self._read_body()
        except Exception:
            self.send_error(400, 'invalid json')
            return
        with _lock:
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