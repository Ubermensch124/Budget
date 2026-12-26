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
import re
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from datetime import date
from io import BytesIO
from openpyxl import Workbook
from openpyxl.styles import Font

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


CRYPTO_CACHE = {}
CRYPTO_CACHE_TTL = 120


def _crypto_prices(ids):
    """Курсы криптовалют в рублях (CoinGecko, free, без ключа). PAXG = 1 унция золота."""
    ids = [i.strip() for i in (ids or '').split(',') if i.strip()][:30]
    if not ids:
        return {}
    key = ','.join(sorted(ids))
    now = time.time()
    hit = CRYPTO_CACHE.get(key)
    if hit and now - hit[0] < CRYPTO_CACHE_TTL:
        return hit[1]
    url = 'https://api.coingecko.com/api/v3/simple/price?ids=%s&vs_currencies=rub' % urllib.parse.quote(','.join(ids))
    j = _http_json(url)
    out = {}
    for cid, v in (j or {}).items():
        if isinstance(v, dict) and v.get('rub') is not None:
            out[cid] = v['rub']
    CRYPTO_CACHE[key] = (now, out)
    return out


# ---------- Исторические цены (на 1 января выбранного года) ----------
HIST_CACHE = {}
HIST_CACHE_TTL = 7 * 24 * 3600


def _hist_crypto_price(cid, date_str):
    """Историческая цена крипты/золота (PAXG) в ₽ на дату DD-MM-YYYY (CoinGecko history)."""
    key = 'cg:%s:%s' % (cid, date_str)
    now = time.time()
    hit = HIST_CACHE.get(key)
    if hit and now - hit[0] < HIST_CACHE_TTL:
        return hit[1]
    val = None
    try:
        url = 'https://api.coingecko.com/api/v3/coins/%s/history?date=%s' % (urllib.parse.quote(cid), urllib.parse.quote(date_str))
        j = _http_json(url)
        rub = (((j.get('market_data') or {}).get('current_price') or {}).get('rub'))
        if rub is not None:
            val = float(rub)
    except Exception:
        val = None
    HIST_CACHE[key] = (now, val)
    return val


def _hist_cbr_rate(code, date_str):
    """Официальный курс ЦБ на дату DD/MM/YYYY (XML_daily.asp; в праздник — курс предыдущего торгового дня)."""
    key = 'cbr:%s:%s' % (code, date_str)
    now = time.time()
    hit = HIST_CACHE.get(key)
    if hit and now - hit[0] < HIST_CACHE_TTL:
        return hit[1]
    val = None
    try:
        url = 'https://www.cbr.ru/scripts/XML_daily.asp?date_req=' + urllib.parse.quote(date_str)
        req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=20) as r:
            raw = r.read().decode('windows-1251', 'replace')
        for m in re.finditer(r'<Valute\b[^>]*>(.*?)</Valute>', raw, re.S):
            block = m.group(1)
            cm = re.search(r'<CharCode>\s*([A-Z]{3})\s*</CharCode>', block)
            if cm and cm.group(1) == code:
                nm = re.search(r'<Nominal>\s*([\d.,]+)\s*</Nominal>', block)
                vm = re.search(r'<Value>\s*([\d.,]+)\s*</Value>', block)
                if nm and vm:
                    nominal = float(nm.group(1).replace(',', '.')) or 1
                    val = float(vm.group(1).replace(',', '.')) / nominal
                break
    except Exception:
        val = None
    HIST_CACHE[key] = (now, val)
    return val


def _moex_hist_price(secid, year):
    """Последняя цена закрытия декабря года (year-1) = цена на начало года `year` ( МосБиржа history)."""
    secid = (secid or '').strip().upper()
    if not secid:
        return None
    key = 'mh:%s:%d' % (secid, year)
    now = time.time()
    hit = HIST_CACHE.get(key)
    if hit and now - hit[0] < HIST_CACHE_TTL:
        return hit[1]
    val = None
    try:
        date_from = '%d-12-01' % (year - 1)
        date_till = '%d-01-10' % year
        cutoff = '%d-12-31' % (year - 1)
        for engine, market, board in (('stock', 'shares', 'TQBR'), ('stock', 'bonds', 'TQBR'), ('stock', 'bonds', 'TQOB')):
            url = ('https://iss.moex.com/iss/history/engines/%s/markets/%s/boards/%s/securities/%s.json?from=%s&till=%s&iss.meta=off'
                   % (engine, market, board, urllib.parse.quote(secid), date_from, date_till))
            try:
                j = _http_json(url)
            except Exception:
                continue
            h = j.get('history') or {}
            cols = h.get('columns') or []
            data = h.get('data') or []
            if 'CLOSE' not in cols or 'TRADEDATE' not in cols:
                continue
            ci = cols.index('CLOSE'); ti = cols.index('TRADEDATE')
            for row in data:
                if str(row[ti]) <= cutoff and row[ci] is not None:
                    val = float(row[ci])
            if val is not None:
                break
    except Exception:
        val = None
    HIST_CACHE[key] = (now, val)
    return val


# ---------- Экспорт бюджета в Excel (.xlsx, только значения, без формул) ----------
EXPORT_SEED = {'cards': 53496.08, 'cash': 7680, 'deposits': 109148.6, 'invDeposited': 0, 'invNow': 0, 'creditCard': 248100, 'creditLimit': 300000}
EXPORT_MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь']
CRYPTO_IDS = {'BTC': 'bitcoin', 'ETH': 'ethereum', 'USDT': 'tether', 'BNB': 'binancecoin', 'SOL': 'solana', 'XRP': 'ripple', 'TON': 'the-open-network', 'DOGE': 'dogecoin'}
CASH_DENOMS_EXPORT = [
    ('5000 ₽', 5000, 'bill'), ('2000 ₽', 2000, 'bill'), ('1000 ₽', 1000, 'bill'),
    ('500 ₽', 500, 'bill'), ('200 ₽', 200, 'bill'), ('100 ₽', 100, 'bill'), ('50 ₽', 50, 'bill'),
    ('10 ₽', 10, 'coin'), ('5 ₽', 5, 'coin'), ('2 ₽', 2, 'coin'), ('1 ₽', 1, 'coin'),
    ('50 коп', 0.5, 'coin'), ('10 коп', 0.1, 'coin'), ('5 коп', 0.05, 'coin'), ('1 коп', 0.01, 'coin'),
]
MONEY_FMT = '#,##0.00'
INV_KIND_LABEL = {'stock': 'акция', 'bond': 'облигация', 'currency': 'валюта'}
OTH_KIND_LABEL = {'crypto': 'крипта', 'currency': 'валюта', 'gold': 'золото', 'frozen': 'заморожен'}


def _export_year_of(date_s):
    s = str(date_s or '')
    return int(s[:4]) if len(s) >= 4 and s[:4].isdigit() else 9999


def _eff_amount(t):
    a = abs(float(t.get('amount') or 0))
    m = t.get('method') or ''
    if '-' in m or t.get('type') == 'перевод':
        return a
    return a if t.get('type') == 'доход' else -a


def _card_delta(m, a):
    if m in ('Карта-вклад', 'Карта-нал', 'Карта-брокер'):
        return -a
    if m in ('Вклад-карта', 'Нал-карта', 'Карта-кредитка'):
        return a
    if m == 'Карта':
        return a
    return 0


def _export_date(date_s):
    s = str(date_s or '')
    try:
        return date(int(s[:4]), int(s[5:7]), int(s[8:10]))
    except Exception:
        return s


def _money(ws, row, col, value):
    c = ws.cell(row=row, column=col, value=round(float(value or 0), 2))
    c.number_format = MONEY_FMT
    return c


def _headers(ws, row, headers):
    for i, h in enumerate(headers, start=1):
        ws.cell(row=row, column=i, value=h).font = Font(bold=True)


def _build_budget_xlsx():
    budget = _read_budget() or {}
    init = dict(budget.get('initial') or {})
    for k, v in EXPORT_SEED.items():
        if init.get(k) is None:
            init[k] = v
    year = int(budget.get('year') or (time.localtime().tm_year + 1))
    txs = sorted(budget.get('transactions') or [], key=lambda t: str(t.get('date') or ''))

    # балансы на конец выбранного года (с переносом из прошлых лет)
    cards = float(init.get('cards') or 0); cash = float(init.get('cash') or 0)
    dep = float(init.get('deposits') or 0); invD = float(init.get('invDeposited') or 0)
    cred = float(init.get('creditCard') or 0)
    for t in txs:
        if _export_year_of(t.get('date')) > year:
            break
        a = _eff_amount(t); m = t.get('method') or ''
        cards += _card_delta(m, a)
        if m == 'Карта-нал': cash += a
        elif m == 'Нал-карта': cash -= a
        elif m == 'Наличные': cash += a
        if m in ('Карта-вклад', 'Вклад'): dep += a
        elif m in ('Вклад-карта', 'Вклад-брокер'): dep -= a
        if m in ('Вклад-брокер', 'Карта-брокер', 'Брокер'): invD += a
        if m == 'Карта-кредитка': cred -= a
        elif m == 'Кредитная карта': cred += a
    limit = float(init.get('creditLimit') or 300000)
    debt = limit - cred

    # живые цены: МосБиржа (акции/облигации), ЦБ (валюты), CoinGecko (крипта/золото)
    inv = budget.get('investments') or {}
    inv_pos = inv.get('positions') or []
    oth = budget.get('otherAssets') or {}
    oth_pos = oth.get('positions') or []
    prices = {}
    for s in sorted({(p.get('secid') or '').upper() for p in inv_pos if p.get('kind') != 'currency' and p.get('secid')}):
        try:
            r = _moex_sec(s)
            if r: prices[s] = r
        except Exception:
            pass
    fx = {}
    if any(p.get('kind') == 'currency' for p in list(inv_pos) + list(oth_pos)):
        try: fx = _cbr_fx()
        except Exception: fx = {}
    crypto = {}
    cids = set()
    for p in oth_pos:
        if p.get('kind') == 'crypto':
            cid = CRYPTO_IDS.get((p.get('symbol') or '').upper())
            if cid: cids.add(cid)
        elif p.get('kind') == 'gold':
            cids.add('pax-gold')
    if cids:
        try: crypto = _crypto_prices(','.join(sorted(cids)))
        except Exception: crypto = {}

    def inv_price(p):
        if p.get('kind') == 'currency':
            f = fx.get((p.get('secid') or '').upper())
            return (float(f.get('value')) / float(f.get('nominal') or 1)) if f and f.get('value') else None
        pr = prices.get((p.get('secid') or '').upper())
        return pr.get('last') if pr and pr.get('last') is not None else None

    def inv_value(p):
        qty = float(p.get('qty') or 0)
        up = inv_price(p)
        if up is not None:
            if p.get('kind') == 'bond':
                pr = prices.get((p.get('secid') or '').upper()) or {}
                fv = float(pr.get('facevalue') or p.get('facevalue') or 1000)
                return qty * up / 100 * fv
            return qty * up
        cost = p.get('cost')
        return float(cost) * qty if cost is not None else 0

    inv_now = sum(inv_value(p) for p in inv_pos) if inv_pos else float(init.get('invNow') or 0)
    total = cards + cash + dep - debt + (invD if inv_now == 0 else inv_now)

    # исторические цены МосБиржи/ЦБ на 1 января выбранного года (для «начала года» позиций)
    inv_hist_sec = {}
    inv_hist_fx = {}
    if 2000 <= year <= time.localtime().tm_year:
        for p in inv_pos:
            secid = (p.get('secid') or '').upper()
            if not secid:
                continue
            if p.get('kind') == 'currency':
                if secid not in inv_hist_fx:
                    inv_hist_fx[secid] = _hist_cbr_rate(secid, '01/01/%d' % year)
            else:
                if secid not in inv_hist_sec:
                    inv_hist_sec[secid] = _moex_hist_price(secid, year)

    def inv_begin_price(p):
        secid = (p.get('secid') or '').upper()
        v = inv_hist_fx.get(secid) if p.get('kind') == 'currency' else inv_hist_sec.get(secid)
        return v if v else inv_price(p)

    def inv_begin_value(p):
        bp = inv_begin_price(p)
        if bp is not None:
            if p.get('kind') == 'bond':
                return float(p.get('qty') or 0) * bp / 100 * float(p.get('facevalue') or 1000)
            return float(p.get('qty') or 0) * bp
        cost = p.get('cost')
        return float(cost) * float(p.get('qty') or 0) if cost is not None else 0

    inv_begin_total = sum(inv_begin_value(p) for p in inv_pos) if inv_pos else float(init.get('invDeposited') or 0)

    def oth_price(p):
        kind = p.get('kind')
        if kind == 'crypto':
            cid = CRYPTO_IDS.get((p.get('symbol') or '').upper())
            return crypto.get(cid) if cid else None
        if kind == 'currency':
            f = fx.get(p.get('symbol'))
            return (float(f.get('value')) / float(f.get('nominal') or 1)) if f and f.get('value') else None
        if kind == 'gold':
            return (crypto.get('pax-gold') / 31.1035) if crypto.get('pax-gold') else None
        return None

    def oth_value(p):
        if p.get('kind') == 'frozen':
            return float(p.get('value') or 0)
        up = oth_price(p)
        return float(p.get('qty') or 0) * up if up is not None else 0

    # исторические цены на 1 января выбранного года (для «начала года»); фолбэк — текущая цена
    hist_crypto = {}
    hist_fx = {}
    hist_gold = None
    if 2000 <= year <= time.localtime().tm_year:
        dcg = '01-01-%d' % year
        dcbr = '01/01/%d' % year
        for p in oth_pos:
            kd = p.get('kind')
            if kd == 'crypto':
                cid = CRYPTO_IDS.get((p.get('symbol') or '').upper())
                if cid and cid not in hist_crypto:
                    hist_crypto[cid] = _hist_crypto_price(cid, dcg)
            elif kd == 'currency':
                code = (p.get('symbol') or '').upper()
                if code and code not in hist_fx:
                    hist_fx[code] = _hist_cbr_rate(code, dcbr)
        if any(p.get('kind') == 'gold' for p in oth_pos):
            hist_gold = _hist_crypto_price('pax-gold', dcg)
            if hist_gold:
                hist_gold = hist_gold / 31.1035

    def oth_begin_price(p):
        kd = p.get('kind')
        if kd == 'frozen':
            return None
        if kd == 'crypto':
            cid = CRYPTO_IDS.get((p.get('symbol') or '').upper())
            v = hist_crypto.get(cid) if cid else None
            return v if v else oth_price(p)
        if kd == 'currency':
            v = hist_fx.get((p.get('symbol') or '').upper())
            return v if v else oth_price(p)
        if kd == 'gold':
            return hist_gold if hist_gold else oth_price(p)
        return None

    def oth_begin_value(p):
        if p.get('kind') == 'frozen':
            return float(p.get('initial') or 0)
        bp = oth_begin_price(p)
        return float(p.get('qty') or 0) * bp if bp else 0

    title_font = Font(bold=True, size=14)
    wb = Workbook()

    # --- Лист 1: Транзакции (+ сводка сверху) ---
    ws = wb.active
    ws.title = 'Транзакции'
    ws['A1'] = 'Бюджет — год: %s' % year
    ws['A1'].font = title_font
    r = 2
    for label, val in (('Всего', total), ('Карты', cards), ('Вклады', dep), ('Инвестиции', inv_now)):
        ws.cell(row=r, column=1, value=label)
        _money(ws, r, 2, val)
        r += 1
    hdr = 7
    _headers(ws, hdr, ['Дата', 'Месяц', 'Категория', 'Средство', 'Банк', 'Сумма', 'Тип', 'Комментарий'])
    r = hdr + 1
    for t in txs:
        ds = str(t.get('date') or '')
        ws.cell(row=r, column=1, value=_export_date(ds)).number_format = 'DD.MM.YYYY'
        mm = ds[5:7]
        ws.cell(row=r, column=2, value=EXPORT_MONTHS[int(mm) - 1] if mm.isdigit() and 1 <= int(mm) <= 12 else '')
        ws.cell(row=r, column=3, value=t.get('category') or '')
        ws.cell(row=r, column=4, value=t.get('method') or '')
        ws.cell(row=r, column=5, value=t.get('bank') or '')
        _money(ws, r, 6, _eff_amount(t))
        ws.cell(row=r, column=7, value=t.get('type') or '')
        ws.cell(row=r, column=8, value=t.get('comment') or '')
        r += 1
    for i, w in enumerate((12, 11, 14, 16, 16, 14, 10, 30), start=1):
        ws.column_dimensions[ws.cell(row=hdr, column=i).column_letter].width = w
    ws.freeze_panes = 'A%d' % (hdr + 1)

    # --- Лист 2: Карты (балансы + детализация по банкам) ---
    ws = wb.create_sheet('Карты')
    ws['A1'] = 'Карты'; ws['A1'].font = title_font
    ws['A2'] = 'Баланс на конец года (%s):' % year; _money(ws, 2, 2, cards)
    ws['A3'] = 'Начальный остаток на начало года:'; _money(ws, 3, 2, init.get('cards'))
    banks = budget.get('cardBanks') or []
    hdr = 5
    _headers(ws, hdr, ['Банк', 'Начало года', 'Сейчас'])
    r = hdr + 1
    sum_init = 0.0; sum_cur = 0.0
    for b in banks:
        name = b.get('name') or ''
        cur = float(b.get('initial') or 0)
        for t in txs:
            if (t.get('bank') or '') == name and _export_year_of(t.get('date')) <= year:
                cur += _card_delta(t.get('method') or '', _eff_amount(t))
        sum_init += float(b.get('initial') or 0); sum_cur += cur
        ws.cell(row=r, column=1, value=name)
        _money(ws, r, 2, b.get('initial'))
        _money(ws, r, 3, cur)
        r += 1
    names = {b.get('name') for b in banks}
    rest = sum(_card_delta(t.get('method') or '', _eff_amount(t)) for t in txs
               if (t.get('bank') or '') not in names and _export_year_of(t.get('date')) <= year)
    if any((t.get('bank') or '') not in names for t in txs):
        ws.cell(row=r, column=1, value='без банка')
        _money(ws, r, 3, rest)
        r += 1
    ws.cell(row=r, column=1, value='Итого').font = Font(bold=True)
    _money(ws, r, 2, sum_init)
    _money(ws, r, 3, sum_cur + rest)
    ws.column_dimensions['A'].width = 24; ws.column_dimensions['B'].width = 16; ws.column_dimensions['C'].width = 16

    # --- Лист 3: Наличные (балансы + купюры и монеты) ---
    ws = wb.create_sheet('Наличные')
    ws['A1'] = 'Наличные'; ws['A1'].font = title_font
    ws['A2'] = 'Баланс на конец года (%s):' % year; _money(ws, 2, 2, cash)
    ws['A3'] = 'Начальный остаток на начало года:'; _money(ws, 3, 2, init.get('cash'))
    hdr = 5
    _headers(ws, hdr, ['Номинал', 'Количество', 'Сумма'])
    denoms = budget.get('cashDenoms') or {}
    r = hdr + 1; total_count = 0.0; total_sum = 0.0; last_group = None
    for label, value, group in CASH_DENOMS_EXPORT:
        if group != last_group:
            ws.cell(row=r, column=1, value='Купюры' if group == 'bill' else 'Монеты').font = Font(bold=True)
            last_group = group
            r += 1
        qty = float(denoms.get(str(value)) or 0)
        total_count += qty; total_sum += qty * value
        ws.cell(row=r, column=1, value=label)
        ws.cell(row=r, column=2, value=qty)
        _money(ws, r, 3, qty * value)
        r += 1
    ws.cell(row=r, column=1, value='Итого').font = Font(bold=True)
    ws.cell(row=r, column=2, value=total_count)
    _money(ws, r, 3, total_sum)
    ws.column_dimensions['A'].width = 24; ws.column_dimensions['B'].width = 14; ws.column_dimensions['C'].width = 16

    # --- Лист 4: Вклады ---
    ws = wb.create_sheet('Вклады')
    ws['A1'] = 'Вклады'; ws['A1'].font = title_font
    ws['A2'] = 'Баланс на конец года (%s):' % year; _money(ws, 2, 2, dep)
    ws['A3'] = 'Начальный остаток на начало года:'; _money(ws, 3, 2, init.get('deposits'))
    ws.column_dimensions['A'].width = 34; ws.column_dimensions['B'].width = 16

    # --- Лист 5: Инвестиции (итоги + операции + позиции) ---
    ws = wb.create_sheet('Инвестиции')
    ws['A1'] = 'Инвестиции'; ws['A1'].font = title_font
    ws['A2'] = 'Инвестиции на начало года:'; _money(ws, 2, 2, inv_begin_total)
    ws['A3'] = 'Инвестиции сейчас (рыночная стоимость):'; _money(ws, 3, 2, inv_now)
    ws['A5'] = 'Операции на брокерских счетах'; ws['A5'].font = Font(bold=True)
    hdr = 6
    _headers(ws, hdr, ['Дата', 'Брокер', 'Тип', 'Сумма', 'Комментарий'])
    r = hdr + 1
    for o in sorted(inv.get('operations') or [], key=lambda o: str(o.get('date') or '')):
        amt = float(o.get('amount') or 0)
        ws.cell(row=r, column=1, value=_export_date(o.get('date'))).number_format = 'DD.MM.YYYY'
        ws.cell(row=r, column=2, value=o.get('broker') or '')
        ws.cell(row=r, column=3, value=o.get('kind') or '')
        _money(ws, r, 4, -amt if o.get('kind') == 'покупка' else amt)
        ws.cell(row=r, column=5, value=o.get('comment') or '')
        r += 1
    r += 1
    ws.cell(row=r, column=1, value='Позиции').font = Font(bold=True)
    r += 1
    hdr2 = r
    _headers(ws, hdr2, ['Актив', 'Тип', 'Количество', 'Начало года, ₽', 'Цена, ₽', 'Стоимость, ₽'])
    r += 1
    pos_total = 0.0
    pos_begin_total = 0.0
    for p in inv_pos:
        up = inv_price(p)
        val = inv_value(p)
        beg = inv_begin_value(p)
        pos_total += val
        pos_begin_total += beg
        plabel = p.get('name') or ''
        ws.cell(row=r, column=1, value=('%s (%s)' % (plabel, p.get('secid'))) if plabel else (p.get('secid') or ''))
        ws.cell(row=r, column=2, value=INV_KIND_LABEL.get(p.get('kind'), p.get('kind') or ''))
        ws.cell(row=r, column=3, value=float(p.get('qty') or 0))
        _money(ws, r, 4, beg)
        if up is not None:
            c = ws.cell(row=r, column=5, value=round(up, 4)); c.number_format = '#,##0.####'
        _money(ws, r, 6, val)
        r += 1
    ws.cell(row=r, column=1, value='Итого').font = Font(bold=True)
    _money(ws, r, 4, pos_begin_total)
    _money(ws, r, 6, pos_total)
    for col, w in (('A', 28), ('B', 12), ('C', 12), ('D', 16), ('E', 14), ('F', 16)):
        ws.column_dimensions[col].width = w

    # --- Лист 6: Кредитки ---
    ws = wb.create_sheet('Кредитки')
    ws['A1'] = 'Кредитки'; ws['A1'].font = title_font
    ws['A2'] = 'Баланс на конец года (%s):' % year; _money(ws, 2, 2, cred)
    ws['A3'] = 'Кредитный лимит:'; _money(ws, 3, 2, limit)
    ws['A4'] = 'Долг:'; _money(ws, 4, 2, debt)
    ws['A5'] = 'Начальный остаток на начало года:'; _money(ws, 5, 2, init.get('creditCard'))
    ws.column_dimensions['A'].width = 34; ws.column_dimensions['B'].width = 16

    # --- Лист 7: Прочее (итоги + позиции) ---
    ws = wb.create_sheet('Прочее')
    ws['A1'] = 'Прочее'; ws['A1'].font = title_font
    oth_start = sum(oth_begin_value(p) for p in oth_pos)
    ws['A2'] = 'Прочее на начало года:'; _money(ws, 2, 2, oth_start)
    oth_total = sum(oth_value(p) for p in oth_pos)
    ws['A3'] = 'Прочее на конец года:'; _money(ws, 3, 2, oth_total)
    hdr = 5
    _headers(ws, hdr, ['Тип', 'Актив', 'Начало года, ₽', 'Текущая стоимость, ₽'])
    r = hdr + 1
    order = {'crypto': 0, 'currency': 1, 'gold': 2, 'frozen': 3}
    for p in sorted(oth_pos, key=lambda p: order.get(p.get('kind'), 9)):
        ws.cell(row=r, column=1, value=OTH_KIND_LABEL.get(p.get('kind'), p.get('kind') or ''))
        ws.cell(row=r, column=2, value=p.get('label') or p.get('symbol') or '')
        _money(ws, r, 3, oth_begin_value(p))
        _money(ws, r, 4, oth_value(p))
        r += 1
    ws.cell(row=r, column=1, value='Итого').font = Font(bold=True)
    _money(ws, r, 3, oth_start)
    _money(ws, r, 4, oth_total)
    for col, w in (('A', 12), ('B', 24), ('C', 16), ('D', 20)):
        ws.column_dimensions[col].width = w

    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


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
        if route == '/api/crypto/prices':
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            try:
                self._json(_crypto_prices((qs.get('ids') or [''])[0]))
            except Exception as e:
                self._json({'error': str(e)}, 502)
            return
        if route == '/api/other/hist':
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            try:
                year = int((qs.get('year') or ['0'])[0] or 0)
            except Exception:
                year = 0
            result = {'year': year, 'crypto': {}, 'currency': {}, 'gold': None}
            cur_year = time.localtime().tm_year
            if 2000 <= year <= cur_year:
                dcg = '01-01-%d' % year
                dcbr = '01/01/%d' % year
                for cid in [x.strip() for x in (qs.get('crypto') or [''])[0].split(',') if x.strip()][:30]:
                    v = _hist_crypto_price(cid, dcg)
                    if v:
                        result['crypto'][cid] = v
                if (qs.get('gold') or ['0'])[0] == '1':
                    v = _hist_crypto_price('pax-gold', dcg)
                    if v:
                        result['gold'] = v / 31.1035
                for code in [x.strip() for x in (qs.get('fx') or [''])[0].split(',') if x.strip()][:30]:
                    v = _hist_cbr_rate(code.upper(), dcbr)
                    if v:
                        result['currency'][code.upper()] = v
            self._json(result)
            return
        if route == '/api/inv/hist':
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            try:
                year = int((qs.get('year') or ['0'])[0] or 0)
            except Exception:
                year = 0
            result = {'year': year, 'sec': {}, 'currency': {}}
            cur_year = time.localtime().tm_year
            if 2000 <= year <= cur_year:
                for secid in [x.strip().upper() for x in (qs.get('sec') or [''])[0].split(',') if x.strip()][:30]:
                    v = _moex_hist_price(secid, year)
                    if v:
                        result['sec'][secid] = v
                for code in [x.strip().upper() for x in (qs.get('fx') or [''])[0].split(',') if x.strip()][:30]:
                    v = _hist_cbr_rate(code, '01/01/%d' % year)
                    if v:
                        result['currency'][code] = v
            self._json(result)
            return
        if route == '/api/export':
            try:
                data = _build_budget_xlsx()
            except Exception as e:
                self._json({'error': str(e)}, 500)
                return
            self.send_response(200)
            self.send_header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
            self.send_header('Content-Disposition', 'attachment; filename="budget.xlsx"')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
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