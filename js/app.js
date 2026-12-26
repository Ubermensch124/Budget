/* =========================================================
   Wishlist — финансы + вишлист
   Два вида фото-ассетов:
     kind 'income'  — доходы (зарплата и пр.), страница «Финансы»
     kind 'expense' — покупки, страница «Ассеты»
   Состояние таблицы и капитал — localStorage, фото — IndexedDB.
   ========================================================= */
'use strict';

/* ---------------- утилиты ---------------- */
const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const MONTHS = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
const EMOJIS_EXPENSE = ['🛒','🍕','☕','🍷','🎬','🎁','✈️','🚕','⛽','👗','💄','📱','💊','🏠','🎮','📚','💍','🧳','🛋️','🎧'];
const EMOJIS_INCOME  = ['💰','💵','💼','📈','🏦','💳','🪙','🧾','💎','🎯'];
const MIN_YEAR = 2027;

const fmtMoney = n => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Math.round(n)) + ' ₽';
const fmtUnit = n => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(n);
const fmtRate = n => new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(n);
const fmtRub2 = n => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(n) + ' ₽';
const fmtPlain = n => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Math.round(n));

function parseNum(str) {
  if (typeof str !== 'string') return 0;
  const cleaned = str.replace(/[\s\u00A0\u2009]/g, '').replace(',', '.');
  const v = parseFloat(cleaned);
  return isNaN(v) ? 0 : v;
}

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* нормализация ссылки: добавляем https:// при отсутствии схемы */
const normalizeUrl = u => {
  u = String(u || '').trim();
  if (!u) return '';
  return /^https?:\/\//i.test(u) ? u : 'https://' + u;
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('#toastRoot').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 2600);
  setTimeout(() => el.remove(), 3000);
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

/* живое валютное форматирование при вводе: 15000 -> "15 000" */
function liveMoneyFormat(el) {
  const raw = el.value.replace(/[^\d.,]/g, '').replace(/,/g, '.');
  const dot = raw.indexOf('.');
  let intPart = dot >= 0 ? raw.slice(0, dot) : raw;
  const decRaw = dot >= 0 ? raw.slice(dot + 1).replace(/\D/g, '') : null;
  intPart = intPart.replace(/^0+(?=\d)/, '');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '\u00A0');
  const out = decRaw !== null ? grouped + '.' + decRaw : grouped;
  if (el.value !== out) {
    el.value = out;
    el.setSelectionRange(out.length, out.length);
  }
  return out;
}

/* ---------------- состояние приложения ---------------- */
const LS_STATE = 'wl.state.v3';
const LS_SKIPPED = 'wl.skipped.v1';

function defaultState() {
  return {
    year: Math.max(MIN_YEAR, new Date().getFullYear()),
    assetsYear: MIN_YEAR, // год на вкладке «Ассеты» — отдельный от главной
    incomeYear: MIN_YEAR, // год на вкладке «Финансы» — отдельный от главной
    capitalStart: 245896,
    ratePercent: 12,
    years: {}, // { "2027": [ {incManual, inItems, expManual, expAssets}, x12 ] }
  };
}

let state = defaultState();

/* Основное хранилище — серверная база в томе контейнера (API в serve.py, файл db.json).
   localStorage остаётся зеркальной копией; при первом запуске старые браузерные
   данные мигрируют на сервер. */
const API_DB = 'api/db', API_STATE = 'api/state', API_ASSETS = 'api/assets', API_BUDGET = 'api/budget';
const API_MOEX_SEC = 'api/moex/sec', API_MOEX_SEARCH = 'api/moex/search', API_MOEX_FX = 'api/moex/fx', API_CRYPTO = 'api/crypto/prices', API_OTHER_HIST = 'api/other/hist', API_INV_HIST = 'api/inv/hist';
let serverOnline = true;

/* Цены МосБиржи/ЦБ (через серверный прокси; хранятся только в памяти сессии) */
let moexPrices = {};   /* secid -> {secid,name,kind,last,prevprice,facevalue} */
let moexFx = {};       /* код валюты -> {value,nominal,prev} (ЦБ РФ) */
let cryptoPrices = {}; /* coingecko id -> цена в ₽ */
let otherHist = { year:null, crypto:{}, currency:{}, gold:null }; /* цены на 1 января выбранного года */
let invHist = { year:null, sec:{}, currency:{} }; /* цены МосБиржи/ЦБ на 1 января выбранного года (инвестиции) */
let budgetTab = 'main';

async function apiPut(url, obj) {
  try {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    serverOnline = true;
    syncBackupToFolder(); /* каждое изменение базы -> обновить копию db.json в папке */
  } catch (e) {
    serverOnline = false;
    console.warn('не удалось сохранить на сервере', e);
  }
}

/* db.json хранит только вишлист: бюджет исключается и живёт в отдельной базе budget.json */
const dbStateSnapshot = () => { const { budget, ...rest } = state; return rest; };
const scheduleDbSave = debounce(() => { apiPut(API_STATE, { state: dbStateSnapshot(), skipped: getSkipped() }); }, 200);
const scheduleAssetsSave = debounce(() => { apiPut(API_ASSETS, { assets: ASSETS }); }, 200);

function saveState() {
  try { localStorage.setItem(LS_STATE, JSON.stringify(state)); }
  catch (e) { console.warn('localStorage mirror failed', e); }
  scheduleDbSave();
}

/* Бюджет хранится в отдельной от db.json базе: серверный budget.json + зеркало
   в localStorage. apiPut сам обновляет автокопию в папке бэкапа. */
function saveBudget() {
  try { localStorage.setItem(LS_STATE, JSON.stringify(state)); }
  catch (e) { console.warn('localStorage mirror failed', e); }
  const b = getBudget();
  apiPut(API_BUDGET, { initial: b.initial, transactions: b.transactions, investments: b.investments, cardBanks: b.cardBanks, cashDenoms: b.cashDenoms, otherAssets: b.otherAssets, year: b.year });
}
async function loadBudgetFromServer() {
  try {
    const res = await fetch(API_BUDGET, { cache: 'no-store' });
    if (!res.ok) return false;
    const db = await res.json();
    if (db && (db.initial || Array.isArray(db.transactions))) { state.budget = db; return true; }
  } catch (e) { console.warn('база бюджета недоступна, беру локальную', e); }
  return false;
}

/* Загрузка: сначала серверная база; если она пуста — миграция из старого браузерного хранилища */
async function loadPersisted() {
  try {
    const res = await fetch(API_DB, { cache: 'no-store' });
    if (res.ok) {
      const db = await res.json();
      if (db && (db.state || (Array.isArray(db.assets) && db.assets.length))) {
        if (db.state) state = Object.assign(defaultState(), db.state);
        ASSETS = Array.isArray(db.assets) ? db.assets : [];
        ASSETS.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
        if (Array.isArray(db.skipped) && db.skipped.length) {
          localStorage.setItem(LS_SKIPPED, JSON.stringify(db.skipped));
        }
        Object.keys(state.years).forEach(y => (state.years[y] || []).forEach(normalizeMonth));
        /* бюджет — отдельная база budget.json; если он ещё лежит внутри db.json, мигрируем его */
        const oldBudget = state.budget;
        const loaded = await loadBudgetFromServer();
        if (!loaded && oldBudget && typeof oldBudget === 'object') {
          await apiPut(API_BUDGET, { initial: oldBudget.initial || {}, transactions: Array.isArray(oldBudget.transactions) ? oldBudget.transactions : [] });
        }
        return;
      }
    }
  } catch (e) { console.warn('серверная база недоступна, беру локальную', e); }

  /* запасной путь: старое браузерное хранилище */
  try {
    const raw = localStorage.getItem(LS_STATE);
    if (raw) state = Object.assign(defaultState(), JSON.parse(raw));
  } catch (e) { console.warn('state load fail', e); }
  try {
    ASSETS = await idbGetAll();
    ASSETS.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  } catch (e) { ASSETS = []; }
  Object.keys(state.years).forEach(y => (state.years[y] || []).forEach(normalizeMonth));
  /* одно разовое сохранение браузерных данных на сервер (бюджет — в отдельную базу) */
  await apiPut(API_DB, { state: dbStateSnapshot(), skipped: getSkipped(), assets: ASSETS });
  const hadServerBudget = await loadBudgetFromServer();
  if (!hadServerBudget) {
    const fb = getBudget();
    await apiPut(API_BUDGET, { initial: fb.initial, transactions: fb.transactions });
  }
}

function getSkipped() {
  try { return JSON.parse(localStorage.getItem(LS_SKIPPED) || '[]'); } catch { return []; }
}
function addSkipped(sourceName) {
  const s = getSkipped();
  if (!s.includes(sourceName)) { s.push(sourceName); localStorage.setItem(LS_SKIPPED, JSON.stringify(s)); scheduleDbSave(); }
}

/* миграция старого формата месяца (profit/manual/items → новые поля) */
function normalizeMonth(m) {
  m = m || {};
  if (!Array.isArray(m.incManual)) m.incManual = [];
  if (!Array.isArray(m.inItems)) m.inItems = [];
  if (!Array.isArray(m.expManual)) m.expManual = Array.isArray(m.manual) ? m.manual : [];
  if (!Array.isArray(m.expAssets)) m.expAssets = Array.isArray(m.items) ? m.items : [];
  if (m.profit > 0 && !m.incManual.length) m.incManual.push({ amount: m.profit, emoji: '💼' });
  delete m.profit; delete m.manual; delete m.items;
  return m;
}

function getYearState(year) {
  if (!state.years[year]) {
    state.years[year] = Array.from({ length: 12 }, () => normalizeMonth({}));
  }
  state.years[year].forEach(normalizeMonth);
  return state.years[year];
}

/* ---------------- IndexedDB: только чтение — для первичной миграции старых данных ---------------- */
const DB_NAME = 'wishlist-db';
const DB_VERSION = 2;
const STORE = 'assets';
const STORE_CFG = 'config';
let _dbPromise = null;

function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const rq = indexedDB.open(DB_NAME, DB_VERSION);
    rq.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_CFG)) db.createObjectStore(STORE_CFG, { keyPath: 'key' });
    };
    rq.onsuccess = e => resolve(e.target.result);
    rq.onerror = e => reject(e.target.error);
  });
  return _dbPromise;
}

async function idbGetAll() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const rq = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
    rq.onsuccess = () => resolve(rq.result || []);
    rq.onerror = () => reject(rq.error);
  });
}

let ASSETS = [];
const assetById = id => ASSETS.find(a => a.id === id);
const matchKind = (a, kind) => kind === 'income' ? a.kind === 'income' : a.kind !== 'income';
/* боковые панели: фото + эмодзи-метки */
const railAssetsOfKind = kind => ASSETS.filter(a => matchKind(a, kind));
/* страницы загрузки: только фотографии, без эмодзи-меток */
const photoAssetsOfKind = kind => ASSETS.filter(a => matchKind(a, kind) && !a.isEmoji);

/* ---------------- посев из папки /Assets/ ---------------- */
async function seedFromFolder() {
  let html;
  try {
    const res = await fetch('Assets/', { cache: 'no-store' });
    if (!res.ok) return;
    html = await res.text();
  } catch { return; }

  const imgRe = /href="([^"]+\.(?:jpe?g|png|webp|gif|avif|svg))"/gi;
  const known = new Set(ASSETS.map(a => a.sourceName).filter(Boolean));
  const skipped = new Set(getSkipped());
  let added = 0;

  for (const m of html.matchAll(imgRe)) {
    const fileName = decodeURIComponent(m[1]);
    if (known.has(fileName) || skipped.has(fileName)) continue;
    const name = fileName.replace(/\.[^.]+$/, '');
    const asset = {
      id: uid(),
      kind: 'expense',
      name,
      price: null,
      src: 'Assets/' + encodeURIComponent(fileName),
      sourceName: fileName,
      addedAt: Date.now(),
      year: getAssetsYear(),
    };
    ASSETS.push(asset);
    added++;
  }
  if (added > 0) {
    toast(`Из папки Assets добавлено фото: ${added}. Укажите им стоимость на странице «Ассеты».`, 'ok');
    ASSETS.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    scheduleAssetsSave();
  }
}

/* ---------------- расчёты ---------------- */
/* актуальная цена записи: живая из базы ассета, иначе снимок на момент добавления */
function itemPrice(it) {
  const a = it.assetId ? assetById(it.assetId) : null;
  if (a && a.price != null) return a.price;
  return it.price || 0;
}

/* сумма ручного чипа: если он привязан к эмодзи-метке — берём её текущую цену */
function entryAmount(c) {
  const a = c.assetId ? assetById(c.assetId) : null;
  if (a && a.price != null) return a.price;
  return c.amount || 0;
}

const sumEntries = arr => arr.reduce((s, c) => s + entryAmount(c), 0);

function monthIncome(m)  { return sumEntries(m.incManual) + m.inItems.reduce((s, it) => s + itemPrice(it), 0); }
function monthExpenses(m){ return sumEntries(m.expManual) + m.expAssets.reduce((s, it) => s + itemPrice(it), 0); }

/* цепочка капитала: год начинается с остатка конца предыдущего */
function ensureYearSettings(year) {
  if (!state.yearSettings) state.yearSettings = {};
  const key = String(year);
  if (!state.yearSettings[key]) state.yearSettings[key] = {};
  return state.yearSettings[key];
}

/* ставка конкретного года; новый год наследует ставку предыдущего */
function yearRate(year) {
  const s = state.yearSettings && state.yearSettings[String(year)];
  if (s && s.rate != null) return s.rate;
  return year <= MIN_YEAR ? (state.ratePercent || 0) : yearRate(year - 1);
}

/* цель к концу года; новый год наследует цель предыдущего, пока своя не задана */
function yearGoal(year) {
  const s = state.yearSettings && state.yearSettings[String(year)];
  if (s && s.goal != null) return s.goal;
  return year <= MIN_YEAR ? 0 : yearGoal(year - 1);
}

const chainFactorFor = year => yearRate(year) / 100 / 12;

function capitalAtStartOfYear(year) {
  let cap = state.capitalStart || 0;
  for (let yr = MIN_YEAR; yr < year; yr++) {
    const f = chainFactorFor(yr);
    for (const m of getYearState(yr)) {
      cap += cap * f + monthIncome(m) - monthExpenses(m);
    }
  }
  return cap;
}

/* при входе в год фиксируем в базе его стартовый остаток (= конец предыдущего) */
function stampCurrentYear() {
  const s = ensureYearSettings(state.year);
  s.base = capitalAtStartOfYear(state.year);
  if (s.rate == null) s.rate = yearRate(state.year);
  if (s.goal == null) s.goal = yearGoal(state.year);
  saveState();
}

function computeYear(year) {
  const months = getYearState(year);
  const factor = chainFactorFor(year);
  let cap = capitalAtStartOfYear(year);
  return months.map(month => {
    const interest = cap * factor;
    const income = monthIncome(month);
    const expenses = monthExpenses(month);
    const net = income - expenses;                 // остаток месяца (доход − траты)
    const end = cap + interest + net;              // итоговый капитал месяца
    const row = { capBefore: cap, interest, income, expenses, net, end };
    cap = end;
    return row;
  });
}

/* ---------------- модальные окна и просмотры ---------------- */
function closeModal() { const ov = $('.modal-overlay'); if (ov) ov.remove(); }

function openPriceModal(asset) {
  return new Promise(resolve => {
    const ov = document.createElement('div');
    ov.className = 'modal-overlay';
    ov.innerHTML = `
      <div class="modal-box">
        <h3>Стоимость</h3>
        <p>Укажите цену «${esc(asset.name)}» — она сохранится в карточке.</p>
        ${asset.src ? `<img class="modal-preview" src="${esc(asset.src)}" alt="">` : ''}
        <input type="text" id="priceModalInput" inputmode="decimal" placeholder="Сумма, ₽" autocomplete="off">
        <div class="modal-actions">
          <button class="btn" id="priceModalCancel">Отмена</button>
          <button class="btn btn-primary" id="priceModalOk">Сохранить</button>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const input = $('#priceModalInput', ov);
    input.addEventListener('input', () => liveMoneyFormat(input));
    input.focus();

    const done = val => { closeModal(); resolve(val); };
    $('#priceModalCancel', ov).onclick = () => done(null);
    const submit = () => {
      const v = parseNum(input.value);
      if (input.value.trim() === '' || v <= 0) { input.style.borderColor = 'var(--red)'; return; }
      done(v);
    };
    $('#priceModalOk', ov).onclick = submit;
    input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    ov.addEventListener('mousedown', e => { if (e.target === ov) done(null); });
  });
}

/* увеличение фото по клику */
function closeLightbox() { const el = $('.lightbox-overlay'); if (el) el.remove(); }
function openLightbox(src) {
  closeLightbox();
  const ov = document.createElement('div');
  ov.className = 'modal-overlay lightbox-overlay';
  ov.innerHTML = `<img src="${esc(src)}" alt="">`;
  ov.addEventListener('click', closeLightbox);
  document.body.appendChild(ov);
}

/* ---------------- эмодзи-метки ---------------- */
const ALL_EMOJIS = [...new Set([...EMOJIS_INCOME, ...EMOJIS_EXPENSE])];

function openEmojiPicker(current, onPick) {
  const ov = document.createElement('div');
  ov.className = 'modal-overlay';
  ov.innerHTML = `
    <div class="modal-box">
      <h3>Выберите эмодзи</h3>
      <div class="picker-grid">${ALL_EMOJIS.map(e => `<button type="button" data-em="${e}" class="${e === current ? 'picked' : ''}">${e}</button>`).join('')}</div>
    </div>`;
  document.body.appendChild(ov);
  const onKey = e => { if (e.key === 'Escape') close(); };
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
  document.addEventListener('keydown', onKey);
  ov.addEventListener('mousedown', e => { if (e.target === ov) close(); });
  $$('.picker-grid button', ov).forEach(b => b.onclick = () => { onPick(b.dataset.em); close(); });
}

/* ---------------- просмотр всех трат месяца ---------------- */
function openMonthCostsModal(monthIdx) {
  const year = state.year;
  const month = getYearState(year)[monthIdx];
  const items = month.expAssets || [];
  const manual = month.expManual || [];

  const photosHtml = items.length
    ? `<div class="costs-photos">${items.map((it, i2) => {
        const a = assetById(it.assetId);
        const src = a ? a.src : '';
        const link = a ? normalizeUrl(a.link) : '';
        return `<div class="cost-photo" data-src="${esc(src)}" title="${esc(it.name)} · клик — увеличить">
          ${src ? `<img src="${esc(src)}" alt="" loading="lazy">` : '<div class="cost-photo-noimg">🖼️</div>'}
          <div class="cost-photo-meta"><b>${esc(it.name || 'без названия')}</b><span>${fmtMoney(itemPrice(it))}</span></div>
          ${link ? `<a class="cost-photo-link" href="${esc(link)}" target="_blank" rel="noopener" title="Открыть товар">🔗 Ссылка на товар</a>` : ''}
        </div>`;
      }).join('')}</div>`
    : '<div class="muted small" style="margin:10px 0">Фото покупок за этот месяц нет — перетащите их из боковой панели «Ассеты».</div>';

  const manualHtml = manual.length
    ? `<div class="costs-manual-label muted small">Ручные траты:</div>
       <div class="costs-manual">${manual.map(m => `<span class="chip">${m.emoji} ${fmtMoney(entryAmount(m))}</span>`).join('')}</div>`
    : '';

  const ov = document.createElement('div');
  ov.className = 'modal-overlay';
  ov.innerHTML = `
    <div class="modal-box costs-modal">
      <h3>Траты · ${MONTHS[monthIdx]} ${year}</h3>
      <p>Все покупки месяца в полном размере. Клик по фото — открыть на весь экран.</p>
      ${photosHtml}
      ${manualHtml}
      <div class="modal-actions costs-foot">
        <span class="costs-total">Итого за месяц: ${fmtMoney(monthExpenses(month))}</span>
        <button class="btn btn-primary" id="costsClose">Закрыть</button>
      </div>
    </div>`;
  document.body.appendChild(ov);

  $('#costsClose', ov).onclick = closeModal;
  $$('.cost-photo', ov).forEach(el => {
    el.addEventListener('click', () => { if (el.dataset.src) openLightbox(el.dataset.src); });
  });
  $$('.cost-photo-link', ov).forEach(el => {
    el.addEventListener('click', e => e.stopPropagation()); /* клик по ссылке не открывает лайтбокс */
  });
  ov.addEventListener('mousedown', e => { if (e.target === ov) closeModal(); });
}

/* ---------------- попап ручной суммы (трата / доход) ---------------- */
let openPop = null;

function closeExpPop() {
  if (openPop) { openPop.remove(); openPop = null; document.removeEventListener('mousedown', onOutside, true); }
}
function onOutside(e) {
  if (openPop && !openPop.contains(e.target) && !e.target.closest('.add-cost-btn')) closeExpPop();
}

function openExpPop(anchorCell, onSave, opts = {}) {
  closeExpPop();
  const emojis = opts.emojis || EMOJIS_EXPENSE;
  const defEmoji = opts.defaultEmoji || emojis[0];
  const pop = document.createElement('div');
  pop.className = 'exp-pop';
  pop.innerHTML = `
    <input type="text" id="popAmount" inputmode="decimal" placeholder="${esc(opts.placeholder || 'Сумма, ₽')}" autocomplete="off">
    <div class="emoji-grid">${emojis.map(em => `<button type="button" data-em="${em}" class="${em === defEmoji ? 'picked' : ''}">${em}</button>`).join('')}</div>
    <div class="exp-pop-actions">
      <button class="btn" id="popCancel">Отмена</button>
      <button class="btn btn-primary" id="popSave">Добавить</button>
    </div>`;
  document.body.appendChild(pop);
  openPop = pop;

  const r = anchorCell.getBoundingClientRect();
  const W = 250, H = pop.offsetHeight || 190;
  let left = Math.min(r.left, window.innerWidth - W - 12);
  let top = r.bottom + 6;
  if (top + H > window.innerHeight - 8) top = Math.max(8, r.top - H - 6);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';

  let emoji = defEmoji;
  $$('.emoji-grid button', pop).forEach(b => {
    b.onclick = () => {
      emoji = b.dataset.em;
      $$('.emoji-grid button', pop).forEach(x => x.classList.toggle('picked', x === b));
    };
  });
  const amountInput = $('#popAmount', pop);
  amountInput.focus();
  $('#popCancel', pop).onclick = closeExpPop;
  const save = () => {
    const v = parseNum(amountInput.value);
    if (amountInput.value.trim() === '' || v <= 0) { amountInput.style.borderColor = 'var(--red)'; amountInput.focus(); return; }
    onSave(v, emoji);
    closeExpPop();
  };
  $('#popSave', pop).onclick = save;
  amountInput.addEventListener('keydown', e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') closeExpPop(); });
  setTimeout(() => document.addEventListener('mousedown', onOutside, true), 0);
}

/* сколько раз запись уже использована в месяцах (любой год) */
function usageCount(assetId) {
  let n = 0;
  for (const yk of Object.keys(state.years)) {
    for (const m of state.years[yk] || []) {
      n += (m.inItems   || []).filter(i => i.assetId === assetId).length;
      n += (m.expAssets || []).filter(i => i.assetId === assetId).length;
      n += (m.incManual || []).filter(i => i.assetId === assetId).length;
      n += (m.expManual || []).filter(i => i.assetId === assetId).length;
    }
  }
  return n;
}

/* назначение ассета месяцу: эмодзи-метка → чип, фото → запись с ценой */
async function assignAssetToMonth(monthIdx, assetId) {
  const asset = assetById(assetId);
  if (!asset) { toast('Ассет не найден', 'err'); return; }

  let price = asset.price;
  if (price == null) {
    const label = asset.isEmoji ? (asset.name || `эмодзи-метка ${asset.emoji}`) : asset.name;
    const entered = await openPriceModal({ ...asset, name: label });
    if (entered == null) return;
    price = entered;
    asset.price = price;
    scheduleAssetsSave();
  }

  const month = getYearState(state.year)[monthIdx];

  if (asset.isEmoji) {
    const target = asset.kind === 'income' ? month.incManual : month.expManual;
    target.push({ amount: price, emoji: asset.emoji || '•', assetId: asset.id });
    saveState();
    buildLedger();
    renderRails();
    toast(`${MONTHS[monthIdx]}: ${asset.emoji} ${fmtMoney(price)}`, 'ok');
    return;
  }

  const isIncome = asset.kind === 'income';
  if (isIncome) month.inItems.push({ assetId: asset.id, name: asset.name, price });
  else month.expAssets.push({ assetId: asset.id, name: asset.name, price });

  saveState();
  buildLedger();
  renderRails();
  toast(`${isIncome ? 'Доход' : 'Покупка'} «${asset.name}» → ${MONTHS[monthIdx]} (${fmtMoney(price)})`, 'ok');
}

/* ---------------- отрисовка: боковые панели ---------------- */
function buildRailCard(a, listEl) {
  const card = document.createElement('div');
  card.className = 'rail-card';
  card.dataset.id = a.id;
  card.draggable = true;
  card.title = a.isEmoji
    ? 'Перетащите на месяц в таблице'
    : 'Перетащите на месяц в таблице · клик — увеличить фото';
  card.innerHTML = `
    ${a.isEmoji
      ? `<div class="rail-emoji">${esc(a.emoji || '❓')}</div>`
      : `<img src="${esc(a.src)}" alt="${esc(a.name)}" loading="lazy" draggable="false">`}
    <div class="rail-meta">
      <div class="rail-name">${esc(a.name || (a.isEmoji ? 'эмодзи-метка' : ''))}</div>
      <div class="rail-price">${a.price != null ? fmtMoney(a.price) : '<i>цена не указана</i>'}</div>
    </div>`;
  const used = usageCount(a.id);
  if (used > 0) {
    const badge = document.createElement('span');
    badge.className = 'rail-used';
    badge.textContent = used > 1 ? `✓ ${used}` : '✓';
    badge.title = 'Уже добавлено в таблицу';
    card.appendChild(badge);
  }
  card.addEventListener('dragstart', e => {
    e.dataTransfer.setData('text/plain', JSON.stringify({ t: 'asset', id: a.id }));
    e.dataTransfer.effectAllowed = 'copy';
  });
  if (!a.isEmoji) card.addEventListener('click', () => openLightbox(a.src));
  listEl.appendChild(card);
}

/* поиск в боковой панели: по названию (у эмодзи-меток — ещё и по самому эмодзи) */
let railSearchQuery = '';
const railMatchesSearch = a => {
  if (!railSearchQuery) return true;
  return (a.name || '').toLowerCase().includes(railSearchQuery)
    || (a.emoji || '').toLowerCase().includes(railSearchQuery);
};

function renderRails() {
  [['#railInList', 'income'], ['#railOutList', 'expense']].forEach(([sel, kind]) => {
    const list = $(sel);
    if (!list) return;
    let items = railAssetsOfKind(kind)
      .slice()
      .filter(railMatchesSearch);
    /* и покупки, и доходы в боковой панели — за год главной страницы */
    items = items.filter(a => assetYear(a) === state.year);
    /* сначала непотраченные, затем потраченные; внутри группы — от дешёвой к дорогой (без цены — в конце) */
    items.sort((x, y) => {
      const used = (usageCount(x.id) > 0) - (usageCount(y.id) > 0);
      if (used) return used;
      const px = x.price ?? Number.MAX_SAFE_INTEGER;
      const py = y.price ?? Number.MAX_SAFE_INTEGER;
      return px - py;
    });
    if (!items.length) {
      const emptyMsg = railSearchQuery
        ? `Ничего не найдено по запросу «${esc(railSearchQuery)}».`
        : `Нет фото за ${state.year} год.<br>Добавьте их на странице «${kind === 'income' ? 'Финансы' : 'Ассеты'}».`;
      list.innerHTML = `<div class="rail-empty">${emptyMsg}</div>`;
      return;
    }
    list.innerHTML = '';
    items.forEach(a => buildRailCard(a, list));
  });
}

/* ---------------- отрисовка: таблица ledger ---------------- */
let rowRefs = [];

function chipsHtml(arr) {
  return arr.map((c, idx) => {
    const em = c.emoji || '•';
    return `<span class="chip" data-idx="${idx}">${em} ${fmtMoney(entryAmount(c))}<button class="chip-x" title="Удалить">✕</button></span>`;
  }).join('');
}

function thumbsHtml(month, arrKey) {
  const arr = month[arrKey];
  if (!arr.length) return '<span class="no-photos" title="Перетащите фото сюда">·</span>';
  return arr.map((it, idx) => {
    const a = assetById(it.assetId);
    const p = itemPrice(it);
    const priceTag = p > 0 ? fmtMoney(p) : '?';
    return `<span class="thumb" draggable="true" data-idx="${idx}" title="${esc(it.name)} — ${esc(priceTag)} · клик — увеличить, перетащите — перенести в другой месяц">
      ${a ? `<img src="${esc(a.src)}" alt="" loading="lazy">` : '<span class="thumb-noimg">🖼️</span>'}
      <span class="thumb-price">${esc(priceTag)}</span>
      <button class="thumb-x" title="Убрать">✕</button></span>`;
  }).join('');
}

function attachCommonHandlers(tr, month) {
  /* удаление чипов и зум фото — общий обработчик на контейнеры */
  tr.addEventListener('dragover', e => {
    if (e.dataTransfer.types.includes('text/plain')) { e.preventDefault(); tr.classList.add('drop-hover'); }
  });
  tr.addEventListener('dragleave', e => { if (!tr.contains(e.relatedTarget)) tr.classList.remove('drop-hover'); });
  tr.addEventListener('drop', async e => {
    e.preventDefault();
    tr.classList.remove('drop-hover');
    let payload;
    try { payload = JSON.parse(e.dataTransfer.getData('text/plain')); } catch { return; }
    if (!payload) return;

    /* перенос уже размещённого фото в другой месяц */
    if (payload.t === 'moveThumb') {
      const months = getYearState(state.year);
      const src = months[payload.from];
      const dst = months[+tr.dataset.month];
      if (!src || !dst || payload.from === +tr.dataset.month) return;
      const item = (src[payload.arrKey] || [])[payload.idx];
      if (!item) return;
      src[payload.arrKey].splice(payload.idx, 1);
      dst[payload.arrKey].push(item);
      saveState();
      buildLedger();
      toast(`Перенесено: ${MONTHS[payload.from]} → ${MONTHS[+tr.dataset.month]}`, 'ok');
      return;
    }

    if (payload.t !== 'asset') return;
    await assignAssetToMonth(+tr.dataset.month, payload.id);
  });

  /* чипы: доход / трата */
  const wireChips = (container, arrKey) => {
    container.addEventListener('click', e => {
      const x = e.target.closest('.chip-x');
      if (!x) return;
      const idx = +x.closest('.chip').dataset.idx;
      month[arrKey].splice(idx, 1);
      saveState();
      buildLedger();
    });
  };
  wireChips($('.inc-chips', tr), 'incManual');
  wireChips($('.exp-chips', tr), 'expManual');

  /* фото: доход / покупка (удаление, зум, перенос между месяцами) */
  const wireThumbs = (container, arrKey) => {
    container.addEventListener('click', e => {
      const x = e.target.closest('.thumb-x');
      if (x) {
        const idx = +x.closest('.thumb').dataset.idx;
        month[arrKey].splice(idx, 1);
        saveState();
        buildLedger();
        return;
      }
      const th = e.target.closest('.thumb');
      if (th) {
        const it = month[arrKey][+th.dataset.idx];
        const a = it && assetById(it.assetId);
        if (a) openLightbox(a.src);
      }
    });
    container.addEventListener('dragstart', e => {
      const th = e.target.closest('.thumb');
      if (!th) return;
      e.dataTransfer.setData('text/plain', JSON.stringify({
        t: 'moveThumb', arrKey, from: +tr.dataset.month, idx: +th.dataset.idx,
      }));
      e.dataTransfer.effectAllowed = 'move';
    });
  };
  wireThumbs($('.photo-in', tr), 'inItems');
  wireThumbs($('.photo-out', tr), 'expAssets');
}

function buildLedger() {
  const year = state.year;
  const months = getYearState(year);
  const rows = computeYear(year);
  const now = new Date();
  const tbody = $('#ledgerBody');
  tbody.innerHTML = '';
  rowRefs = [];

  months.forEach((month, i) => {
    const tr = document.createElement('tr');
    if (year === now.getFullYear() && i === now.getMonth()) tr.classList.add('current-month');
    tr.dataset.month = i;

    /* --- Профит (ручные доходы) --- */
    const tdInc = document.createElement('td');
    tdInc.className = 'col-profit';
    tdInc.innerHTML = `
      <div><span class="inc-total"></span></div>
      <div class="cost-chips inc-chips"></div>
      <button class="add-cost-btn">＋ добавить доход</button>`;
    $('.add-cost-btn', tdInc).addEventListener('click', e => {
      e.stopPropagation();
      openExpPop(tdInc, (amount, emoji) => {
        month.incManual.push({ amount, emoji });
        saveState();
        buildLedger();
        toast(`Доход добавлен: ${MONTHS[i]}`, 'ok');
      }, { emojis: EMOJIS_INCOME, defaultEmoji: '💰', placeholder: 'Сумма дохода, ₽' });
    });

    /* --- Фото дохода --- */
    const tdPhotoIn = document.createElement('td');
    tdPhotoIn.className = 'col-photo-in';
    tdPhotoIn.innerHTML = `<div class="photo-thumbs photo-in"></div>`;

    /* --- Месяц --- */
    const tdMonth = document.createElement('td');
    tdMonth.innerHTML = `<span class="month-name">${MONTHS[i]}<span class="month-sub">${year}</span></span>`;

    /* --- Траты (ручные) --- */
    const tdExp = document.createElement('td');
    tdExp.className = 'col-costs';
    tdExp.title = 'Клик по свободному месту — все траты месяца в полном размере';
    tdExp.innerHTML = `
      <div><span class="exp-total"></span></div>
      <div class="cost-chips exp-chips"></div>
      <button class="add-cost-btn">＋ добавить трату</button>`;
    tdExp.addEventListener('click', e => {
      if (e.target.closest('button, .chip, input')) return; /* не мешает кнопкам и чипам */
      openMonthCostsModal(i);
    });
    $('.add-cost-btn', tdExp).addEventListener('click', e => {
      e.stopPropagation();
      openExpPop(tdExp, (amount, emoji) => {
        month.expManual.push({ amount, emoji });
        saveState();
        buildLedger();
        toast(`Трата добавлена: ${MONTHS[i]}`, 'ok');
      }, { placeholder: 'Сумма траты, ₽' });
    });

    /* --- Фото покупок --- */
    const tdPhotoOut = document.createElement('td');
    tdPhotoOut.className = 'col-photos';
    tdPhotoOut.title = 'Клик по свободному месту — все траты месяца в полном размере';
    tdPhotoOut.innerHTML = `<div class="photo-thumbs photo-out"></div>`;
    tdPhotoOut.addEventListener('click', e => {
      if (e.target.closest('.thumb, button')) return; /* миниатюры и ✕ работают как раньше */
      openMonthCostsModal(i);
    });

    /* --- Остаток месяца (доход − траты) --- */
    const tdNet = document.createElement('td');
    tdNet.className = 'col-net';
    tdNet.innerHTML = `<span class="balance-value net-value"></span>`;

    /* --- Остаток (капитал) --- */
    const tdBalance = document.createElement('td');
    tdBalance.className = 'col-balance';
    tdBalance.innerHTML = `<span class="balance-value bal-value"></span><span class="balance-sub"></span>`;

    tr.append(tdInc, tdPhotoIn, tdMonth, tdExp, tdPhotoOut, tdNet, tdBalance);
    attachCommonHandlers(tr, month);

    tbody.appendChild(tr);
    rowRefs.push({
      tr, month,
      incTotalEl: $('.inc-total', tdInc),
      expTotalEl: $('.exp-total', tdExp),
      incThumbsEl: $('.photo-in', tdPhotoIn),
      expThumbsEl: $('.photo-out', tdPhotoOut),
      netEl: $('.net-value', tdNet),
      balEl: $('.bal-value', tdBalance),
      balSubEl: $('.balance-sub', tdBalance),
    });
  });

  paintRows(rows);
  paintSummary(rows);
  paintCapitalCards(rows);
  renderRails(); /* отметки «уже используется» актуальны после любого изменения таблицы */
}

function paintRows(rows) {
  const months = getYearState(state.year);
  rowRefs.forEach((ref, i) => {
    const row = rows[i];
    const month = months[i];
    const inc = monthIncome(month);
    const exp = monthExpenses(month);

    ref.incTotalEl.textContent = inc > 0 ? '+' + fmtMoney(inc) : '0 ₽';
    ref.expTotalEl.textContent = exp > 0 ? '−' + fmtMoney(exp) : '0 ₽';

    ref.tr.querySelectorAll('.inc-chips').forEach(el => { el.innerHTML = chipsHtml(month.incManual); });
    ref.tr.querySelectorAll('.exp-chips').forEach(el => { el.innerHTML = chipsHtml(month.expManual); });
    ref.incThumbsEl.innerHTML = thumbsHtml(month, 'inItems');
    ref.expThumbsEl.innerHTML = thumbsHtml(month, 'expAssets');

    ref.netEl.textContent = fmtMoney(row.net);
    ref.netEl.className = 'balance-value net-value ' + (row.net < 0 ? 'neg' : 'pos');
    ref.tr.title = `Доход за месяц: ${fmtMoney(row.income)}\nТраты за месяц: ${fmtMoney(row.expenses)}\nОстаток месяца: ${fmtMoney(row.net)}`;

    ref.balEl.textContent = fmtMoney(row.end);
    ref.balEl.className = 'balance-value bal-value ' + (row.end < 0 ? 'neg' : 'pos');
    ref.balSubEl.textContent = row.interest > 0 ? '+ процент ' + fmtMoney(row.interest) : '';
    ref.tr.title += `\n---\nКапитал на начало месяца: ${fmtMoney(row.capBefore)}\nПроцент (1/12 ставки): +${fmtMoney(row.interest)}\nОстаток на конец месяца: ${fmtMoney(row.end)}`;
  });
}

function paintSummary(rows) {
  const months = getYearState(state.year);
  const sumIncome = months.reduce((s, m) => s + monthIncome(m), 0);
  const sumCosts = months.reduce((s, m) => s + monthExpenses(m), 0);
  const sumInterest = rows.reduce((s, r) => s + r.interest, 0);
  const startOfYear = capitalAtStartOfYear(state.year);
  const growth = rows.length ? rows[rows.length - 1].end - startOfYear : 0;
  $('#yearSummary').innerHTML =
    `Итого за год: доходы <b>${fmtMoney(sumIncome)}</b> · траты <b>${fmtMoney(sumCosts)}</b> · ` +
    `процентный доход <b>${fmtMoney(sumInterest)}</b> · прирост капитала <b>${growth >= 0 ? '+' : '−'}${fmtMoney(Math.abs(growth))}</b>`;
}

/* точечное обновление чисел (без потери фокуса) */
function patchComputed() {
  const rows = computeYear(state.year);
  paintRows(rows);
  paintSummary(rows);
  paintCapitalCards(rows);
}

function paintCapitalCards(rows) {
  const startYearCap = capitalAtStartOfYear(state.year);
  $('#capitalStartValue').textContent = fmtMoney(startYearCap);
  $('#baseYearLabel').textContent = state.year;

  const end = rows.length ? rows[rows.length - 1].end : startYearCap;
  $('#capitalEndValue').textContent = fmtMoney(end);
  const growth = end - startYearCap;

  /* цель к концу года: заливка карточки светло-зелёным по проценту достижения.
     Отсчёт — от стартового капитала года: 0% на начало года, 100% при цели */
  const goal = yearGoal(state.year);
  const need = goal - startYearCap;
  let pct = 0;
  if (goal > 0) {
    if (need > 0) pct = growth / need * 100;
    else pct = end >= goal ? 100 : 0; /* цель не выше стартового капитала года */
  }
  const fill = $('#goalFill');
  if (fill) {
    fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
    fill.classList.toggle('done', pct >= 100);
  }

  let hint = growth !== 0
    ? `изменение за год: ${growth > 0 ? '+' : '−'}${fmtMoney(Math.abs(growth))}`
    : '';
  if (goal > 0) {
    const goalText = pct >= 100
      ? `цель ${fmtMoney(goal)} достигнута 🎯`
      : `цель ${fmtMoney(goal)} — достигнуто ${Math.round(pct)}%`;
    hint = hint ? `${hint} · ${goalText}` : goalText;
  }
  $('#capitalEndHint').textContent = hint;

  const bi = $('#capitalBaseInput');
  bi.disabled = state.year !== MIN_YEAR; // базовый капитал задаётся только для корня цепочки
  /* для 2027 — редактируемый базовый капитал; для других годов — капитал на начало года (= конец прошлого) */
  if (document.activeElement !== bi) bi.value = startYearCap ? fmtPlain(startYearCap) : '';
  const ri = $('#rateInput');
  if (document.activeElement !== ri) ri.value = String(yearRate(state.year));
  const gi = $('#goalInput');
  if (gi && document.activeElement !== gi) gi.value = yearGoal(state.year) ? fmtPlain(yearGoal(state.year)) : '';
}

/* ---------------- загрузки файлов (два независимых потока) ---------------- */
const pendingUploads = { income: [], expense: [] };

function pendingUi(kind) {
  return kind === 'income'
    ? { block: '#pendingBlockIn', grid: '#pendingGridIn', saveBtn: '#savePendingBtnIn' }
    : { block: '#pendingBlock', grid: '#pendingGrid', saveBtn: '#savePendingBtn' };
}

function renderPending(kind) {
  const ui = pendingUi(kind);
  const block = $(ui.block);
  const arr = pendingUploads[kind];
  if (!arr.length) { block.classList.add('hidden'); return; }
  block.classList.remove('hidden');
  const grid = $(ui.grid);
  grid.innerHTML = '';
  arr.forEach(p => {
    const card = document.createElement('div');
    card.className = 'asset-card';
    const showLink = kind === 'expense';
    card.innerHTML = `
      <img src="${p.url}" alt="">
      <button class="a-del-img" title="Убрать">✕</button>
      <div class="asset-body">
        <input type="text" class="p-name" value="${esc(p.name)}" placeholder="Название">
        <input type="text" class="p-price" inputmode="decimal" value="${esc(p.price)}" placeholder="Цена, ₽">
        ${showLink ? `<div class="asset-link">
          <input type="text" class="p-link" placeholder="Ссылка на товар" value="${esc(p.link || '')}">
          <button class="icon-btn p-open" title="Открыть ссылку на товар"${p.link ? '' : ' hidden'}>↗</button>
        </div>` : ''}
      </div>`;
    $('.p-name', card).addEventListener('input', e => { p.name = e.target.value; });
    $('.p-price', card).addEventListener('input', e => { p.price = liveMoneyFormat(e.target); });
    if (showLink) {
      const linkInput = $('.p-link', card);
      const openBtn = $('.p-open', card);
      linkInput.addEventListener('input', e => {
        p.link = e.target.value.trim();
        openBtn.hidden = !p.link;
      });
      openBtn.addEventListener('click', () => {
        const url = normalizeUrl(linkInput.value);
        if (url) window.open(url, '_blank', 'noopener');
      });
    }
    $('.a-del-img', card).addEventListener('click', () => {
      URL.revokeObjectURL(p.url);
      pendingUploads[kind] = pendingUploads[kind].filter(x => x.id !== p.id);
      renderPending(kind);
    });
    grid.appendChild(card);
  });
}

async function fileToDataUrl(file) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 640 / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const blob = await new Promise(res => canvas.toBlob(res, 'image/webp', 0.85))
      || await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.85));
    if (blob) {
      return await new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(fr.result);
        fr.onerror = rej;
        fr.readAsDataURL(blob);
      });
    }
  } catch (e) { /* fallback ниже */ }
  return await new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = rej;
    fr.readAsDataURL(file);
  });
}

async function savePendingUploads(kind) {
  const arr = pendingUploads[kind];
  if (!arr.length) return;
  const ui = pendingUi(kind);
  const btn = $(ui.saveBtn);
  btn.disabled = true;
  btn.textContent = 'Сохраняю…';
  let ok = 0;
  for (const p of arr) {
    try {
      const dataUrl = await fileToDataUrl(p.file);
      const asset = {
        id: uid(),
        kind,
        name: (p.name || '').trim() || p.baseName || 'Без названия',
        price: p.price.trim() === '' ? null : parseNum(p.price),
        src: dataUrl,
        sourceName: p.file.name,
        addedAt: Date.now(),
      };
      const link = (p.link || '').trim();
      if (link) asset.link = link;
      asset.year = tabYearOf(kind);
      ASSETS.push(asset);
      URL.revokeObjectURL(p.url);
      ok++;
    } catch (e) {
      console.error(e);
      toast(`Не удалось сохранить «${p.name}»`, 'err');
    }
  }
  ASSETS.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  scheduleAssetsSave();
  pendingUploads[kind] = [];
  btn.disabled = false;
  btn.textContent = 'Сохранить все';
  if (ok) {
    toast(`Сохранено фото: ${ok}`, 'ok');
    renderPageByView();
    renderRails();
    patchComputed();
  }
}

function handleFiles(fileList, kind) {
  const files = [...fileList].filter(f => f.type.startsWith('image/'));
  if (!files.length) { toast('Выберите файлы изображений', 'err'); return; }
  files.forEach(f => {
    pendingUploads[kind].push({
      id: uid(),
      kind,
      file: f,
      url: URL.createObjectURL(f),
      name: f.name.replace(/\.[^.]+$/, ''),
      baseName: f.name,
      price: '',
      link: '',
    });
  });
  renderPending(kind);
}

/* ---------------- страницы управления ассетами ---------------- */
/* год на вкладке «Ассеты» — отдельный от главной страницы */
const assetYear = a => a.year ?? MIN_YEAR;

function getAssetsYear() {
  return state.assetsYear ?? MIN_YEAR;
}

function setAssetsYear(y) {
  state.assetsYear = y;
  saveState();
  renderAssetsYearUI();
  renderPageByView();
}

function renderAssetsYearUI() {
  const label = $('#assetsYearLabel');
  if (label) label.textContent = getAssetsYear();
  const prev = $('#assetsYearPrev');
  if (prev) prev.disabled = getAssetsYear() <= MIN_YEAR;
}

/* год на вкладке «Финансы» — тоже отдельный от главной страницы */
function getIncomeYear() {
  return state.incomeYear ?? MIN_YEAR;
}

function setIncomeYear(y) {
  state.incomeYear = y;
  saveState();
  renderIncomeYearUI();
  renderPageByView();
}

function renderIncomeYearUI() {
  const label = $('#incomeYearLabel');
  if (label) label.textContent = getIncomeYear();
  const prev = $('#incomeYearPrev');
  if (prev) prev.disabled = getIncomeYear() <= MIN_YEAR;
}

/* год вкладки управления: «Ассеты» — assetsYear, «Финансы» — incomeYear */
const tabYearOf = kind => kind === 'income' ? getIncomeYear() : getAssetsYear();

/* список лет для выбора года у ассета: от MIN_YEAR с запасом вперёд */
function assetYearOptionsHtml(current) {
  let max = Math.max(MIN_YEAR, new Date().getFullYear(), current);
  for (const a of ASSETS) max = Math.max(max, a.year ?? MIN_YEAR);
  let html = '';
  for (let y = MIN_YEAR; y <= max + 2; y++) {
    html += `<option value="${y}"${y === current ? ' selected' : ''}>${y}</option>`;
  }
  return html;
}

/* суммарная стоимость фото-ассетов за выбранный год для заголовка блока */
function refreshAssetsTotal() {
  const el = $('#assetsTotal');
  if (!el) return;
  const items = photoAssetsOfKind('expense').filter(a => assetYear(a) === getAssetsYear());
  if (!items.length) { el.textContent = ''; return; }
  const total = items.reduce((s, a) => s + (a.price != null ? a.price : 0), 0);
  const noPrice = items.filter(a => a.price == null).length;
  el.innerHTML = `&nbsp;· на <b>${fmtMoney(total)}</b>` + (noPrice ? ` <span class="muted small">(${noPrice} без цены)</span>` : '');
}

function renderSavedGrid(kind) {
  const grid = kind === 'income' ? $('#assetsGridIn') : $('#assetsGrid');
  const countEl = kind === 'income' ? $('#assetsCountIn') : $('#assetsCount');
  const emptyEl = kind === 'income' ? $('#assetsEmptyIn') : $('#assetsEmpty');
  let items = photoAssetsOfKind(kind);
  /* ассеты вкладки разделены по выбранному году этой вкладки */
  items = items.filter(a => assetYear(a) === tabYearOf(kind));
  /* на вкладке «Ассеты» — от самой дорогой позиции к дешёвой (без цены — в конце) */
  if (kind === 'expense') items.sort((a, b) => (b.price ?? -1) - (a.price ?? -1));

  countEl.textContent = items.length ? `(${items.length})` : '';
  emptyEl.classList.toggle('hidden', items.length > 0);
  if (!items.length) {
    emptyEl.innerHTML = `Нет ассетов за ${tabYearOf(kind)} год. Загрузите фото выше или выберите другой год кнопками ‹ ›.`;
  }
  refreshAssetsTotal();
  grid.innerHTML = '';

  items.forEach(a => {
    const card = document.createElement('div');
    card.className = 'asset-card';
    const showLink = kind === 'expense';
    card.innerHTML = `
      <img class="a-photo" src="${esc(a.src)}" alt="${esc(a.name)}" loading="lazy" title="${esc(a.name)} · клик — увеличить">
      <button class="a-del-img" title="Удалить ассет">✕</button>
      <div class="asset-body">
        <input type="text" class="a-name" value="${esc(a.name)}">
        <input type="text" class="a-price" inputmode="decimal" value="${a.price != null ? fmtPlain(a.price) : ''}" placeholder="Цена, ₽">
        ${showLink ? `<div class="asset-link">
          <input type="text" class="a-link" placeholder="Ссылка на товар" value="${esc(a.link || '')}">
          <button class="icon-btn a-open" title="Открыть ссылку на товар"${a.link ? '' : ' hidden'}>↗</button>
        </div>` : ''}
        <div class="asset-card-foot">
          <span class="asset-price-tag">${(() => {
            if (usageCount(a.id) > 0) return kind === 'income' ? 'Есть в доходах' : 'Есть в тратах';
            return a.price != null ? 'в таблицу не добавлено' : 'цена не указана';
          })()}</span>
          <select class="a-year" title="Год ассета">${assetYearOptionsHtml(assetYear(a))}</select>
        </div>
      </div>`;

    const saveSoon = debounce(async () => {
      a.name = $('.a-name', card).value.trim() || a.name;
      const pv = $('.a-price', card).value;
      a.price = pv.trim() === '' ? null : parseNum(pv);
      if (showLink) {
        const lv = $('.a-link', card).value.trim();
        if (lv) a.link = lv; else delete a.link;
      }
      scheduleAssetsSave();
      renderRails();
      patchComputed();
      refreshAssetsTotal();
    }, 400);

    $('.a-name', card).addEventListener('input', saveSoon);
    $('.a-price', card).addEventListener('input', e => { liveMoneyFormat(e.target); saveSoon(); });
    const photo = $('.a-photo', card);
    if (photo && a.src) photo.addEventListener('click', () => openLightbox(a.src));
    if (showLink) {
      const linkInput = $('.a-link', card);
      const openBtn = $('.a-open', card);
      linkInput.addEventListener('input', e => {
        openBtn.hidden = !e.target.value.trim();
        saveSoon();
      });
      openBtn.addEventListener('click', () => {
        let url = linkInput.value.trim();
        if (!url) return;
        if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
        window.open(url, '_blank', 'noopener');
      });
    }
    const yearSel = $('.a-year', card);
    yearSel.addEventListener('change', () => {
      a.year = parseInt(yearSel.value, 10);
      scheduleAssetsSave();
      renderRails();
      renderPageByView();
      toast(`Ассет перенесён в ${a.year} год`, 'ok');
    });

    $('.a-del-img', card).addEventListener('click', async () => {
      if (!confirm(`Удалить «${a.name}» из списка? (В уже заполненных месяцах запись останется.)`)) return;
      ASSETS = ASSETS.filter(x => x.id !== a.id);
      scheduleAssetsSave();
      if (a.sourceName) addSkipped(a.sourceName);
      renderPageByView();
      renderRails();
      toast('Фото удалено');
    });

    grid.appendChild(card);
  });
}

/* ---------------- эмодзи-метки: страницы загрузки ---------------- */
const emojiTagsOfKind = kind => ASSETS.filter(a => a.kind === kind && a.isEmoji);

function renderEmojiGrid(kind) {
  const grid = kind === 'income' ? $('#emojiGridIn') : $('#emojiGrid');
  const countEl = kind === 'income' ? $('#emojiCountIn') : $('#emojiCount');
  let items = emojiTagsOfKind(kind);
  /* эмодзи-метки вкладки разделены по выбранному году этой вкладки */
  items = items.filter(a => assetYear(a) === tabYearOf(kind));
  /* на вкладке «Ассеты» — от самой дорогой метки к дешёвой (без цены — в конце) */
  if (kind === 'expense') items.sort((a, b) => (b.price ?? -1) - (a.price ?? -1));

  countEl.textContent = items.length ? `(${items.length})` : '';
  grid.innerHTML = '';

  items.forEach(a => {
    const card = document.createElement('div');
    card.className = 'emoji-card';
    card.innerHTML = `
      <button class="a-del-img" title="Удалить метку">✕</button>
      <button class="emoji-big" title="Выбрать эмодзи">${esc(a.emoji || '❓')}</button>
      <input type="text" class="e-name" value="${esc(a.name)}" placeholder="Название (необязательно)">
      <input type="text" class="e-price" inputmode="decimal" value="${a.price != null ? fmtPlain(a.price) : ''}" placeholder="Сумма, ₽">`;

    $('.emoji-big', card).addEventListener('click', async () => {
      openEmojiPicker(a.emoji, async em => {
        a.emoji = em;
        scheduleAssetsSave();
        renderEmojiGrid(kind);
        renderRails();
      });
    });

    const saveSoon = debounce(async () => {
      a.name = $('.e-name', card).value.trim();
      const pv = $('.e-price', card).value;
      a.price = pv.trim() === '' ? null : parseNum(pv);
      scheduleAssetsSave();
      renderRails();
      patchComputed();
    }, 400);

    $('.e-name', card).addEventListener('input', saveSoon);
    $('.e-price', card).addEventListener('input', e => { liveMoneyFormat(e.target); saveSoon(); });

    $('.a-del-img', card).addEventListener('click', async () => {
      if (!confirm(`Удалить эмодзи-метку${a.name ? ` «${a.name}»` : ''}? (В уже заполненных месяцах запись останется.)`)) return;
      ASSETS = ASSETS.filter(x => x.id !== a.id);
      scheduleAssetsSave();
      renderEmojiGrid(kind);
      renderRails();
      toast('Метка удалена');
    });

    grid.appendChild(card);
  });
}

async function addEmojiTag(kind) {
  const a = {
    id: uid(),
    kind,
    isEmoji: true,
    emoji: kind === 'income' ? '💰' : '🛒',
    name: '',
    price: null,
    addedAt: Date.now(),
  };
  /* метка привязывается к году выбранной вкладки */
  a.year = tabYearOf(kind);
  ASSETS.push(a);
  scheduleAssetsSave();
  ASSETS.sort((x, y) => (y.addedAt || 0) - (x.addedAt || 0));
  renderEmojiGrid(kind);
  renderRails();
}

function renderPageByView() {
  renderAssetsYearUI();
  renderIncomeYearUI();
  if (currentView === 'assets') { renderPending('expense'); renderSavedGrid('expense'); renderEmojiGrid('expense'); }
  if (currentView === 'income') { renderPending('income'); renderSavedGrid('income'); renderEmojiGrid('income'); }
  if (currentView === 'budget') renderBudgetPage();
}

/* ---------------- бюджет (логика из Example.xlsx) ----------------
   Стартовые остатки берём из строки 2 таблицы; балансы считаем нарастающим
   итогом по формулам Excel (Карты/Наличные/Вклады/Инвестиции/Кредитка). */
const BUDGET_SEED = { cards:53496.08, cash:7680, deposits:109148.6, invDeposited:0, invNow:0, creditCard:248100, creditLimit:300000 };
const BUDGET_METHODS = ['Карта','Наличные','Вклад','Брокер','Кредитная карта','Карта-вклад','Вклад-карта','Карта-нал','Нал-карта','Карта-брокер','Карта-кредитка','Вклад-брокер'];
/* Категории — только из списка (взяты из вашей таблицы), вводить свою нельзя */
const BUDGET_CATEGORIES = ['Продукты','ЖКХ','Интернет','Рестораны','Транспорт','Путешествие','Подписки','Зарплата','Вклад'];
/* Номиналы наличных: купюры и монеты (количество хранится в budget.json → cashDenoms) */
const CASH_DENOMS = [
  { key:'5000', label:'5000 ₽', value:5000, group:'bill' },
  { key:'2000', label:'2000 ₽', value:2000, group:'bill' },
  { key:'1000', label:'1000 ₽', value:1000, group:'bill' },
  { key:'500',  label:'500 ₽',  value:500,  group:'bill' },
  { key:'200',  label:'200 ₽',  value:200,  group:'bill' },
  { key:'100',  label:'100 ₽',  value:100,  group:'bill' },
  { key:'50',   label:'50 ₽',   value:50,   group:'bill' },
  { key:'10',   label:'10 ₽',   value:10,   group:'coin' },
  { key:'5',    label:'5 ₽',    value:5,    group:'coin' },
  { key:'2',    label:'2 ₽',    value:2,    group:'coin' },
  { key:'1',    label:'1 ₽',    value:1,    group:'coin' },
  { key:'0.5',  label:'50 коп', value:0.5,  group:'coin' },
  { key:'0.1',  label:'10 коп', value:0.1,  group:'coin' },
  { key:'0.05', label:'5 коп',  value:0.05, group:'coin' },
  { key:'0.01', label:'1 коп',  value:0.01, group:'coin' },
];
/* «Прочее»: крипта (CoinGecko), валюты (ЦБ), золото (PAXG = 1 унция = 31.1035 г) */
const OTHER_COINS = [
  { symbol:'BTC', id:'bitcoin', label:'Bitcoin (BTC)' },
  { symbol:'ETH', id:'ethereum', label:'Ethereum (ETH)' },
  { symbol:'USDT', id:'tether', label:'Tether (USDT)' },
  { symbol:'BNB', id:'binancecoin', label:'BNB' },
  { symbol:'SOL', id:'solana', label:'Solana (SOL)' },
  { symbol:'XRP', id:'ripple', label:'XRP' },
  { symbol:'TON', id:'the-open-network', label:'Toncoin (TON)' },
  { symbol:'DOGE', id:'dogecoin', label:'Dogecoin (DOGE)' },
];
const OTHER_CURRENCIES = ['USD','EUR','CNY','GBP','CHF','JPY','TRY','AED','KZT','UZS'];
const GOLD_G_PER_OZ = 31.1035;
/* Знак суммы для расчёта балансов: перевод (Средство «X-Y» или тип «перевод») — положительная величина;
   иначе тип «доход» → плюс, «трата» → минус. */
function effAmount(t){ const a=Math.abs(+t.amount||0), m=t.method||''; if(m.indexOf('-')!==-1||t.type==='перевод')return a; return t.type==='доход'?a:-a; }
function getBudget() {
  if (!state.budget) state.budget = { transactions:[] };
  if (!state.budget.initial) state.budget.initial = {};
  Object.keys(BUDGET_SEED).forEach(k => { if (state.budget.initial[k] == null) state.budget.initial[k] = BUDGET_SEED[k]; });
  if (!Array.isArray(state.budget.transactions)) state.budget.transactions = [];
  if (!Array.isArray(state.budget.cardBanks)) state.budget.cardBanks = [];
  if (!state.budget.cashDenoms || typeof state.budget.cashDenoms !== 'object') state.budget.cashDenoms = {};
  if (!state.budget.otherAssets) state.budget.otherAssets = { positions:[] };
  if (!Array.isArray(state.budget.otherAssets.positions)) state.budget.otherAssets.positions = [];
  if (state.budget.otherAssets.startOfYear == null) state.budget.otherAssets.startOfYear = 0;
  if (!state.budget.investments) state.budget.investments = { positions:[], operations:[] };
  if (!Array.isArray(state.budget.investments.positions)) state.budget.investments.positions = [];
  if (!Array.isArray(state.budget.investments.operations)) state.budget.investments.operations = [];
  if (state.budget.year == null) state.budget.year = new Date().getFullYear() + 1;
  return state.budget;
}
function calcCards(m,a,p){ if(m==='Карта-вклад'||m==='Карта-нал'||m==='Карта-брокер')return p-a; if(m==='Вклад-карта'||m==='Нал-карта'||m==='Карта-кредитка')return p+a; if(m==='Карта')return p+a; return p; }
function calcCash(m,a,p){ if(m==='Карта-нал')return p+a; if(m==='Нал-карта')return p-a; if(m==='Наличные')return p+a; return p; }
function calcDeposits(m,a,p){ if(m==='Карта-вклад'||m==='Вклад')return p+a; if(m==='Вклад-карта'||m==='Вклад-брокер')return p-a; return p; }
function calcInvDep(m,a,p){ return (m==='Вклад-брокер'||m==='Карта-брокер'||m==='Брокер')?p+a:p; }
function calcCredit(m,a,p){ if(m==='Карта-кредитка')return p-a; if(m==='Кредитная карта')return p+a; return p; }
function budgetDerived(cards,cash,dep,invN,invD,cred,limit){ const debt=limit-cred; return { debt, liquid:cards+cash, total:cards+cash+dep-debt+(invN===0?invD:invN) }; }
function monthName(s){ if(!s)return''; const d=new Date(s); return isNaN(d.getTime())?'':MONTHS[d.getMonth()]; }
function budgetYear(){ const y=parseInt(getBudget().year,10); return (y>=2000&&y<=2100)?y:new Date().getFullYear()+1; }
function budgetYears(){
  const now=new Date().getFullYear();
  const ys=new Set([now, now+1, budgetYear()]);
  getBudget().transactions.forEach(t=>{ const y=parseInt(String(t.date||'').slice(0,4),10); if(y>=2000&&y<=2100) ys.add(y); });
  return [...ys].sort((a,b)=>a-b);
}
function renderBudgetYearSel(){
  const sel=$('#budgetYearSel'); if(!sel) return;
  const cur=budgetYear();
  sel.innerHTML=budgetYears().map(y=>`<option value="${y}"${y===cur?' selected':''}>${y}</option>`).join('');
}
/* состояние на начало выбранного года: начальные остатки + транзакции строго до него */
function budgetStartOfYear(year){
  const b=getBudget(), init=b.initial;
  let cards=+init.cards||0, cash=+init.cash||0, dep=+init.deposits||0, invD=+init.invDeposited||0, invN=+init.invNow||0, cred=+init.creditCard||0;
  const list=b.transactions.slice().sort((x,y)=>String(x.date||'').localeCompare(String(y.date||'')));
  for(const t of list){
    const y=parseInt(String(t.date||'').slice(0,4),10);
    if(y>=year) break;
    const m=t.method||'', a=effAmount(t);
    cards=calcCards(m,a,cards); cash=calcCash(m,a,cash); dep=calcDeposits(m,a,dep); invD=calcInvDep(m,a,invD); cred=calcCredit(m,a,cred);
  }
  return { cards, cash, deposits:dep, invDeposited:invD, invNow:invN, creditCard:cred };
}
/* Балансы считаются нарастающим итогом по всем транзакциям до конца выбранного года;
   таблица показывает только транзакции выбранного года (от свежих к старым) */
function computeBudget(){
  const b=getBudget(), init=b.initial, limit=init.creditLimit!=null?init.creditLimit:300000;
  const year=budgetYear();
  let cards=+init.cards||0, cash=+init.cash||0, dep=+init.deposits||0, invD=+init.invDeposited||0, invN=+init.invNow||0, cred=+init.creditCard||0;
  const rows=[];
  const list=b.transactions.slice().sort((x,y)=>String(x.date||'').localeCompare(String(y.date||'')));
  for(const t of list){
    const y=parseInt(String(t.date||'').slice(0,4),10);
    if(y>year) break; /* транзакции после выбранного года на его балансы не влияют */
    const m=t.method||'', a=effAmount(t);
    cards=calcCards(m,a,cards); cash=calcCash(m,a,cash); dep=calcDeposits(m,a,dep); invD=calcInvDep(m,a,invD); cred=calcCredit(m,a,cred);
    if(y===year){
      const d=budgetDerived(cards,cash,dep,invN,invD,cred,limit);
      rows.push(Object.assign({},t,{month:monthName(t.date),cards,cash,deposits:dep,invDeposited:invD,invNow:invN,creditCard:cred,debt:d.debt,liquid:d.liquid,total:d.total}));
    }
  }
  rows.reverse(); /* порядок отображения: от самых свежих дат к старым */
  return { rows, end:{ cards, cash, deposits:dep, invDeposited:invD, invNow:invN, creditCard:cred } };
}
function renderBudgetPage(){
  renderBudgetYearSel();
  updateBudgetSummary();
  renderBudgetRows();
  renderBudgetAccounts();
  renderBankOptions();
  renderBudgetInv();
  renderOtherAssets();
  const inv=getBudget().investments;
  const needPrices=inv.positions.some(p=>p.kind!=='currency'? !moexPrices[p.secid] : !Object.keys(moexFx).length);
  if(needPrices) ensureMoexPrices().then(()=>{ updateBudgetSummary(); renderBudgetInv(); });
  if(inv.positions.length) ensureInvHist(budgetYear()).then(()=>{ updateBudgetSummary(); renderBudgetInv(); });
  const oth=getBudget().otherAssets.positions;
  if(oth.some(p=>p.kind!=='frozen')){
    if(oth.some(p=>p.kind!=='frozen'&&otherUnitPrice(p)==null)) ensureOtherPrices().then(()=>{ renderOtherAssets(); });
    ensureOtherHist(budgetYear()).then(()=>{ renderOtherAssets(); });
  }
}
function updateBudgetSummary(){
  const b=getBudget(), init=b.initial, limit=init.creditLimit!=null?init.creditLimit:300000;
  const end=computeBudget().end; /* балансы на конец выбранного года (с переносом из прошлых лет) */
  const invN=invNowLive(); /* «Инвестиции сейчас» — рыночная стоимость позиций (МосБиржа/ЦБ); без позиций — начальный остаток */
  const d=budgetDerived(end.cards,end.cash,end.deposits,invN,end.invDeposited,end.creditCard,limit);
  const money=(id,v)=>{const el=$('#'+id); if(el)el.textContent=fmtMoney(v);};
  money('bTotal',d.total);
  money('bCards',end.cards); money('bDeposits',end.deposits); money('bInvNow',invN);
  money('bInvYearStart', getBudget().investments.positions.length ? investmentsBeginTotal() : (+init.invDeposited||0)); money('bInvCur',invN);
  /* мелкая строка под «Всего»: на сколько рублей и процентов изменился баланс с начала выбранного года */
  const st=budgetStartOfYear(budgetYear());
  const baseTotal=budgetDerived(st.cards,st.cash,st.deposits,st.invNow,st.invDeposited,st.creditCard,limit).total;
  const deltaEl=$('#bTotalDelta');
  if(deltaEl){
    const diff=d.total-baseTotal;
    if(Math.abs(diff)<0.5){ deltaEl.textContent='без изменений'; deltaEl.className='bcard-delta flat'; }
    else {
      const pct=baseTotal!==0?(diff/Math.abs(baseTotal)*100):null;
      const sign=diff>0?'+':'−';
      deltaEl.textContent=(diff>0?'↑ ':'↓ ')+sign+fmtMoney(Math.abs(diff))+(pct!=null?' ('+sign+fmtUnit(Math.abs(pct))+'%)':'');
      deltaEl.className='bcard-delta '+(diff>0?'up':'down');
    }
  }
}
function renderBudgetAccounts(){
  const end=computeBudget().end, init=getBudget().initial;
  const limit=init.creditLimit!=null?+init.creditLimit:300000;
  const set=(id,v)=>{const el=$('#'+id); if(el)el.textContent=v;};
  const st=budgetStartOfYear(budgetYear());
  const setDelta=(id,endVal,startVal)=>{
    const el=$('#'+id); if(!el) return;
    const diff=endVal-startVal;
    if(Math.abs(diff)<0.5){ el.textContent='без изменений'; el.className='acct-delta flat'; return; }
    const pct=startVal!==0?(diff/Math.abs(startVal)*100):null;
    const sign=diff>0?'+':'−';
    el.textContent=(diff>0?'↑ ':'↓ ')+sign+fmtMoney(Math.abs(diff))+(pct!=null?' ('+sign+fmtUnit(Math.abs(pct))+'%)':'');
    el.className='acct-delta '+(diff>0?'up':'down');
  };
  set('accCardsBal',fmtMoney(end.cards)); set('accCardsInit',fmtMoney(+init.cards||0));
  setDelta('accCardsDelta', end.cards, st.cards);
  set('accCashBal',fmtMoney(end.cash)); set('accCashInit',fmtMoney(+init.cash||0));
  setDelta('accCashDelta', end.cash, st.cash);
  set('accDepBal',fmtMoney(end.deposits)); set('accDepInit',fmtMoney(+init.deposits||0));
  setDelta('accDepDelta', end.deposits, st.deposits);
  set('accCreditBal',fmtMoney(end.creditCard)); set('accCreditLimit',fmtMoney(limit)); set('accCreditDebt',fmtMoney(limit-end.creditCard)); set('accCreditInit',fmtMoney(+init.creditCard||0));
  renderCardBanks();
  renderCashDenoms(end.cash);
}
/* Детализация «Карт» по банкам: начальный остаток задаётся вручную (через подтверждение),
   «сейчас» считается автоматически из транзакций с этим банком (те же формулы, что и для итога) */
function renderCardBanks(){
  const b=getBudget(), init=b.initial, year=budgetYear();
  const tbody=$('#bankRows'); if(!tbody) return;
  const names=new Set(b.cardBanks.map(x=>x.name));
  const sumInit=b.cardBanks.reduce((s,x)=>s+(+x.initial||0),0);
  let sumCur=0;
  const rows=b.cardBanks.map(bk=>{
    let cur=+bk.initial||0;
    b.transactions.forEach(t=>{
      if((t.bank||'')===bk.name){
        const y=parseInt(String(t.date||'').slice(0,4),10);
        if(y<=year) cur+=calcCards(t.method||'', effAmount(t), 0);
      }
    });
    sumCur+=cur;
    return `<tr>
      <td>${esc(bk.name)}</td>
      <td>${fmtMoney(+bk.initial||0)} <button type="button" class="icon-btn" data-bankedit="${esc(bk.name)}" title="Изменить начальный остаток">✎</button></td>
      <td>${fmtMoney(cur)}</td>
      <td><button type="button" class="icon-btn" data-bankdel="${esc(bk.name)}" title="Удалить банк">✕</button></td>
    </tr>`;
  });
  /* транзакции без банка или с удалённым банком — «остаток», чтобы сумма сходилась с итогом «Карт» */
  let rest=0, hasRest=false;
  b.transactions.forEach(t=>{
    if(!names.has(t.bank||'')){
      hasRest=true;
      const y=parseInt(String(t.date||'').slice(0,4),10);
      if(y<=year) rest+=calcCards(t.method||'', effAmount(t), 0);
    }
  });
  if(hasRest){ rows.push(`<tr><td class="muted">без банка</td><td class="muted">—</td><td>${fmtMoney(rest)}</td><td></td></tr>`); sumCur+=rest; }
  tbody.innerHTML = rows.length ? rows.join('') : '<tr><td colspan="4" class="muted" style="text-align:center;padding:14px">Банков пока нет — добавьте первый в форме ниже</td></tr>';
  tbody.querySelectorAll('[data-bankedit]').forEach(btn=>btn.addEventListener('click',()=>editBankInitial(btn.getAttribute('data-bankedit'))));
  tbody.querySelectorAll('[data-bankdel]').forEach(btn=>btn.addEventListener('click',()=>deleteBank(btn.getAttribute('data-bankdel'))));
  const ti=$('#bankTotInit'), tc=$('#bankTotCur');
  if(ti) ti.textContent=fmtMoney(sumInit);
  if(tc) tc.textContent=fmtMoney(sumCur);
  const note=$('#bankSumNote');
  if(note){
    const ok=Math.abs(sumInit-(+init.cards||0))<0.01;
    note.textContent='Сумма начальных по банкам: '+fmtMoney(sumInit)+' · общий начальный остаток «Карты»: '+fmtMoney(+init.cards||0)+(ok?'':' — не совпадает, скорректируйте начальные остатки банков');
    note.className='bank-sum-note'+(ok?'':' warn');
  }
}
function renderBankOptions(){
  const sel=$('#btBank'); if(!sel) return;
  const cur=sel.value;
  const banks=getBudget().cardBanks;
  sel.innerHTML='<option value="">без банка</option>'+banks.map(x=>`<option value="${esc(x.name)}">${esc(x.name)}</option>`).join('');
  sel.value = banks.some(x=>x.name===cur) ? cur : '';
}
function addBank(){
  const name=($('#bkName')?$('#bkName').value:'').trim();
  const initial=parseFloat(String($('#bkInitial')?$('#bkInitial').value:'').replace(',','.'));
  if(!name){ toast('Укажите название банка','err'); return; }
  const b=getBudget();
  if(b.cardBanks.some(x=>x.name===name)){ toast('Такой банк уже есть в списке','err'); return; }
  b.cardBanks.push({ name, initial: isNaN(initial)?0:initial });
  saveBudget();
  if($('#bkName'))$('#bkName').value='';
  if($('#bkInitial'))$('#bkInitial').value='';
  renderBudgetPage();
  toast('Банк добавлен','ok');
}
function deleteBank(name){
  const b=getBudget();
  b.cardBanks=b.cardBanks.filter(x=>x.name!==name);
  saveBudget();
  renderBudgetPage();
  toast('Банк удалён — его транзакции перешли в «без банка»','ok');
}
function editBankInitial(name){
  const bank=getBudget().cardBanks.find(x=>x.name===name); if(!bank) return;
  const ov=document.createElement('div');
  ov.className='modal-overlay';
  ov.innerHTML=`
    <div class="modal-box">
      <h3>Начальный остаток — ${esc(name)}</h3>
      <label class="init-edit-label">На начало года<input type="text" id="bkInitInput" inputmode="decimal" autocomplete="off" value="${bank.initial!=null?bank.initial:0}"></label>
      <div class="modal-actions">
        <button class="btn" id="bkCancel">Отмена</button>
        <button class="btn btn-primary" id="bkOk">Сохранить</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  const inp=$('#bkInitInput',ov);
  liveMoneyFormat(inp);
  inp.addEventListener('input',()=>liveMoneyFormat(inp));
  inp.addEventListener('keydown',e=>{ if(e.key==='Enter') $('#bkOk',ov).click(); });
  inp.focus(); inp.select();
  $('#bkCancel',ov).onclick=()=>ov.remove();
  $('#bkOk',ov).onclick=()=>{
    const nv=parseNum(inp.value), old=bank.initial!=null?+bank.initial:0;
    ov.remove();
    if(nv===old) return;
    confirmChangesModal([{ label:name, from:old, to:nv }], cs=>{ bank.initial=cs[0].to; }, 'Начальный остаток обновлён');
  };
  ov.addEventListener('mousedown',e=>{ if(e.target===ov) ov.remove(); });
}
/* Детализация наличных: сколько каких купюр и монет лежит.
   Количество меняется вручную и сохраняется через форму подтверждения. */
function renderCashDenoms(cashEnd){
  const tbody=$('#cashDenomRows'); if(!tbody) return;
  const cd=getBudget().cashDenoms;
  let html='', totalCount=0, totalSum=0, lastGroup=null;
  CASH_DENOMS.forEach(d=>{
    if(d.group!==lastGroup){
      html+=`<tr class="cash-group-row"><td colspan="3">${d.group==='bill'?'Купюры':'Монеты'}</td></tr>`;
      lastGroup=d.group;
    }
    const qty=+(cd[d.key]||0);
    const sum=qty*d.value;
    totalCount+=qty; totalSum+=sum;
    html+=`<tr>
      <td>${esc(d.label)}</td>
      <td><input type="text" class="cash-qty" id="cd-${d.key}" inputmode="numeric" autocomplete="off" value="${qty>0?qty:''}" placeholder="0" data-val="${d.value}"></td>
      <td class="cash-row-sum">${fmtRub2(sum)}</td>
    </tr>`;
  });
  tbody.innerHTML=html;
  tbody.querySelectorAll('.cash-qty').forEach(inp=>{
    inp.addEventListener('input',()=>{
      const q=Math.round(parseNum(inp.value));
      const cell=inp.parentElement.nextElementSibling;
      if(cell) cell.textContent=fmtRub2(q*(+inp.getAttribute('data-val')));
    });
  });
  const cc=$('#cashDenomCount'), ct=$('#cashDenomTotal');
  if(cc) cc.textContent=String(totalCount);
  if(ct) ct.textContent=fmtRub2(totalSum);
  const note=$('#cashSumNote');
  if(note){
    const ok=Math.abs(totalSum-(+cashEnd||0))<0.01;
    note.textContent='Сумма по купюрам и монетам: '+fmtRub2(totalSum)+' · баланс наличных: '+fmtRub2(+cashEnd||0)+(ok?'':' — не совпадает, сверьте количество');
    note.className='cash-sum-note'+(ok?'':' warn');
  }
}
function saveCashDenoms(){
  const cd=getBudget().cashDenoms, changes=[];
  CASH_DENOMS.forEach(d=>{
    const inp=$('#cd-'+d.key); if(!inp) return;
    const nv=Math.round(parseNum(inp.value));
    const old=+(cd[d.key]||0);
    if(nv!==old) changes.push({ key:d.key, label:d.label, from:old, to:nv });
  });
  if(!changes.length){ toast('Изменений нет','ok'); return; }
  confirmChangesModal(changes, cs=>{ cs.forEach(c=>{ cd[c.key]=c.to; }); }, 'Количество купюр и монет обновлено');
}
/* ---------- «Прочее»: крипта (CoinGecko), валюты (ЦБ), золото (PAXG → ₽/грамм) ---------- */
function otherUnitPrice(p){
  if(p.kind==='frozen') return null;
  if(p.kind==='crypto'){ const c=OTHER_COINS.find(x=>x.symbol===p.symbol); const cid=c?c.id:null; return (cid&&cryptoPrices[cid]!=null)?cryptoPrices[cid]:null; }
  if(p.kind==='currency'){ const f=moexFx[p.symbol]; return (f&&f.value)?f.value/(f.nominal||1):null; }
  if(p.kind==='gold'){ const g=cryptoPrices['pax-gold']; return g!=null?g/GOLD_G_PER_OZ:null; }
  return null;
}
function otherValue(p){ if(p.kind==='frozen') return +p.value||0; const up=otherUnitPrice(p); return up!=null? p.qty*up : 0; }
/* стоимость на начало года: историческая цена на 1 января выбранного года × количество;
   если истории нет (будущий год / новая монета) — фолбэк на текущую цену. Замороженные — ручной ввод. */
function otherBeginPrice(p){
  if(p.kind==='frozen') return null;
  const histOk=otherHist.year===budgetYear();
  if(p.kind==='crypto'){ const c=OTHER_COINS.find(x=>x.symbol===p.symbol); const cid=c?c.id:null; if(histOk&&cid&&otherHist.crypto[cid]!=null) return otherHist.crypto[cid]; return otherUnitPrice(p); }
  if(p.kind==='currency'){ if(histOk&&otherHist.currency[p.symbol]!=null) return otherHist.currency[p.symbol]; return otherUnitPrice(p); }
  if(p.kind==='gold'){ if(histOk&&otherHist.gold!=null) return otherHist.gold; return otherUnitPrice(p); }
  return null;
}
function otherBeginValue(p){ if(p.kind==='frozen') return +p.initial||0; const bp=otherBeginPrice(p); return bp!=null? p.qty*bp : 0; }
function otherTotal(){ return getBudget().otherAssets.positions.reduce((s,p)=>s+otherValue(p),0); }
async function ensureOtherPrices(){
  const pos=getBudget().otherAssets.positions, jobs=[];
  const cids=[...new Set(pos.filter(p=>p.kind==='crypto').map(p=>{ const c=OTHER_COINS.find(x=>x.symbol===p.symbol); return c?c.id:null; }).filter(Boolean))];
  if(pos.some(p=>p.kind==='gold')) cids.push('pax-gold');
  if(cids.length) jobs.push(fetch(API_CRYPTO+'?ids='+encodeURIComponent([...new Set(cids)].join(',')),{cache:'no-store'}).then(r=>r.ok?r.json():null).then(j=>{ if(j&&!j.error) Object.assign(cryptoPrices,j); }).catch(()=>{}));
  if(pos.some(p=>p.kind==='currency') && !Object.keys(moexFx).length) jobs.push(fetch(API_MOEX_FX,{cache:'no-store'}).then(r=>r.ok?r.json():null).then(j=>{ if(j&&!j.error) moexFx=j; }).catch(()=>{}));
  await Promise.all(jobs);
}
async function ensureOtherHist(year){
  if(otherHist.year===year) return;
  const pos=getBudget().otherAssets.positions;
  const cids=[...new Set(pos.filter(p=>p.kind==='crypto').map(p=>{ const c=OTHER_COINS.find(x=>x.symbol===p.symbol); return c?c.id:null; }).filter(Boolean))];
  const fxs=[...new Set(pos.filter(p=>p.kind==='currency').map(p=>p.symbol).filter(Boolean))];
  const gold=pos.some(p=>p.kind==='gold');
  if(!cids.length&&!fxs.length&&!gold) return;
  const q='year='+encodeURIComponent(year)+(cids.length?'&crypto='+encodeURIComponent(cids.join(',')):'')+(fxs.length?'&fx='+encodeURIComponent(fxs.join(',')):'')+(gold?'&gold=1':'');
  try{
    const res=await fetch(API_OTHER_HIST+'?'+q,{cache:'no-store'});
    if(res.ok){ const j=await res.json(); if(j&&j.year===year) otherHist={ year, crypto:j.crypto||{}, currency:j.currency||{}, gold:(j.gold!=null?j.gold:null) }; }
  }catch(e){}
}
function addOtherPosition(){
  const kind=$('#opKind')?$('#opKind').value:'crypto';
  let symbol, label;
  if(kind==='crypto'){ const c=OTHER_COINS.find(x=>x.symbol===($('#opCoin')?$('#opCoin').value:'')); if(!c){ toast('Выберите монету','err'); return; } symbol=c.symbol; label=c.label; }
  else if(kind==='currency'){ symbol=$('#opCur')?$('#opCur').value:''; if(!symbol){ toast('Выберите валюту','err'); return; } label=symbol; }
  else if(kind==='frozen'){ label=($('#opName')?$('#opName').value:'').trim(); if(!label){ toast('Укажите название актива','err'); return; } symbol='FROZEN'; }
  else { symbol='XAU'; label='Золото (граммы)'; }
  const qtyRaw=parseFloat(String($('#opQty')?$('#opQty').value:'').replace(',','.'));
  const qty=isNaN(qtyRaw)?0:qtyRaw;
  if(kind!=='frozen' && (!qty||qty<=0)){ toast('Укажите количество','err'); return; }
  const initial=parseFloat(String($('#opInitial')?$('#opInitial').value:'').replace(',','.'));
  const list=getBudget().otherAssets.positions;
  if(list.some(p=>p.kind===kind&&(kind==='frozen'?p.label===label:p.symbol===symbol))){ toast('Такая позиция уже есть','err'); return; }
  const pos={ id:uid(), kind, symbol, label, qty, initial:(!isNaN(initial)&&initial>0)?initial:0, addedAt:Date.now() };
  if(kind==='frozen'){ const v=parseFloat(String($('#opValue')?$('#opValue').value:'').replace(',','.')); pos.value=(!isNaN(v)&&v>0)?v:0; }
  list.push(pos);
  saveBudget();
  ['#opQty','#opInitial','#opValue','#opName'].forEach(s=>{ if($(s))$(s).value=''; });
  renderBudgetPage();
  ensureOtherPrices().then(()=>{ renderBudgetPage(); });
  toast('Позиция добавлена','ok');
}
function deleteOtherPosition(id){
  const b=getBudget();
  b.otherAssets.positions=b.otherAssets.positions.filter(p=>p.id!==id);
  saveBudget();
  renderBudgetPage();
}
function renderOtherAssets(){
  const wrap=$('#otherRows'); if(!wrap) return;
  const pos=getBudget().otherAssets.positions;
  const kindLabel={ crypto:'крипта', currency:'валюта', gold:'золото', frozen:'заморожен' };
  let sumInit=0, sumCur=0;
  const rows=pos.map(p=>{
    const init=otherBeginValue(p), cur=otherValue(p);
    sumInit+=init; sumCur+=cur;
    const qtyStr=p.qty?(p.kind==='gold'?fmtUnit(p.qty)+' г':(p.kind==='currency'?fmtUnit(p.qty)+' '+p.symbol:fmtUnit(p.qty))):'';
    const editBtn=p.kind==='frozen'?` <button type="button" class="icon-btn" data-opedit="${esc(p.id||'')}" title="Изменить стоимости">✎</button>`:'';
    return `<tr>
      <td><div class="pos-name">${esc(p.label||p.symbol)}</div><div class="pos-meta">${esc(kindLabel[p.kind]||p.kind)}${qtyStr?' · '+esc(qtyStr):''}</div></td>
      <td style="text-align:right">${fmtMoney(init)}${editBtn}</td>
      <td style="text-align:right">${fmtMoney(cur)}</td>
      <td><button type="button" class="icon-btn" data-opdel="${esc(p.id||'')}" title="Удалить">✕</button></td>
    </tr>`;
  });
  wrap.innerHTML = rows.length ? rows.join('') : '<tr><td colspan="4" class="muted" style="text-align:center;padding:14px">Позиций нет — добавьте выше</td></tr>';
  wrap.querySelectorAll('[data-opedit]').forEach(btn=>btn.addEventListener('click',()=>editOtherPosition(btn.getAttribute('data-opedit'))));
  wrap.querySelectorAll('[data-opdel]').forEach(btn=>btn.addEventListener('click',()=>deleteOtherPosition(btn.getAttribute('data-opdel'))));
  const ti=$('#otherTotInit'), tc=$('#otherTotCur');
  if(ti) ti.textContent=fmtMoney(sumInit);
  if(tc) tc.textContent=fmtMoney(sumCur);
  const st=$('#otherStartTotal'); if(st) st.textContent=fmtMoney(sumInit);
  const tot=$('#otherTotal'); if(tot) tot.textContent=fmtMoney(sumCur);
}
function editOtherPosition(id){
  const p=getBudget().otherAssets.positions.find(x=>x.id===id); if(!p) return;
  const frozen=p.kind==='frozen';
  const ov=document.createElement('div');
  ov.className='modal-overlay';
  ov.innerHTML=`
    <div class="modal-box">
      <h3>${esc(p.label||p.symbol)}</h3>
      <label class="init-edit-label">Начало года, ₽<input type="text" id="opEInit" inputmode="decimal" autocomplete="off" value="${+p.initial||0}"></label>
      ${frozen?`<label class="init-edit-label">Текущая стоимость, ₽<input type="text" id="opEValue" inputmode="decimal" autocomplete="off" value="${+p.value||0}"></label>`:''}
      <div class="modal-actions">
        <button class="btn" id="opECancel">Отмена</button>
        <button class="btn btn-primary" id="opEOk">Сохранить</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  const inputs=frozen?[$('#opEInit',ov),$('#opEValue',ov)]:[$('#opEInit',ov)];
  inputs.forEach(inp=>{ if(!inp) return; liveMoneyFormat(inp); inp.addEventListener('input',()=>liveMoneyFormat(inp)); inp.addEventListener('keydown',e=>{ if(e.key==='Enter') $('#opEOk',ov).click(); }); });
  if(inputs[0]){ inputs[0].focus(); inputs[0].select(); }
  $('#opECancel',ov).onclick=()=>ov.remove();
  $('#opEOk',ov).onclick=()=>{
    const changes=[];
    const ni=parseNum($('#opEInit',ov).value), oi=+p.initial||0;
    if(ni!==oi) changes.push({ label:(p.label||p.symbol)+' — начало года', from:oi, to:ni, apply:()=>{ p.initial=ni; } });
    if(frozen){ const nv=parseNum($('#opEValue',ov).value), oldv=+p.value||0; if(nv!==oldv) changes.push({ label:(p.label||p.symbol)+' — текущая стоимость', from:oldv, to:nv, apply:()=>{ p.value=nv; } }); }
    ov.remove();
    if(!changes.length) return;
    confirmChangesModal(changes, cs=>{ cs.forEach(c=>c.apply()); }, 'Позиция обновлена');
  };
  ov.addEventListener('mousedown',e=>{ if(e.target===ov) ov.remove(); });
}
function renderBudgetRows(){
  const rows=computeBudget().rows;
  const tbody=$('#budgetRows');
  if(tbody){
    tbody.innerHTML = rows.length ? rows.map(r=>{
      const amt=Math.abs(+r.amount||0);
      const cls=r.type==='доход'?'b-pos':(r.type==='трата'?'b-neg':'');
      const sign=r.type==='доход'?'+':(r.type==='трата'?'−':'');
      return `<tr>
        <td>${esc(r.date||'')}</td><td>${esc(r.month||'')}</td><td>${esc(r.category||'')}</td><td>${esc(r.method||'')}</td>
        <td class="${cls}">${sign}${fmtMoney(amt)}</td><td>${esc(r.type||'')}</td><td>${esc(r.comment||'')}</td>
        <td><button class="icon-btn b-del" data-del="${esc(r.id||'')}" title="Удалить">✕</button></td>
      </tr>`;
    }).join('') : '<tr><td colspan="8" class="muted" style="text-align:center;padding:18px">Пока нет записей — добавьте первую в форме выше.</td></tr>';
    tbody.querySelectorAll('[data-del]').forEach(btn=>btn.addEventListener('click',()=>deleteBudgetTransaction(btn.getAttribute('data-del'))));
  }
}
function renderBudgetInv(){
  const inv=getBudget().investments;
  const tbody=$('#bioRows');
  if(tbody){
    const rows=inv.operations.slice().sort((x,y)=>String(x.date||'').localeCompare(String(y.date||''))).reverse();
    tbody.innerHTML = rows.length ? rows.map(o=>{
      const isBuy=o.kind==='покупка';
      return `<tr>
        <td>${esc(o.date||'')}</td><td>${esc(o.broker||'')}</td><td>${esc(o.kind||'')}</td>
        <td class="${isBuy?'b-neg':'b-pos'}">${isBuy?'−':'+'}${fmtMoney(Math.abs(+o.amount||0))}</td>
        <td>${esc(o.comment||'')}</td>
        <td><button class="icon-btn" data-bdel="${esc(o.id||'')}" title="Удалить">✕</button></td>
      </tr>`;
    }).join('') : '<tr><td colspan="6" class="muted" style="text-align:center;padding:18px">Пока нет операций — добавьте первую в форме выше.</td></tr>';
    tbody.querySelectorAll('[data-bdel]').forEach(btn=>btn.addEventListener('click',()=>deleteBudgetOperation(btn.getAttribute('data-bdel'))));
  }
  const pl=$('#posList');
  if(pl){
    const ps=inv.positions;
    pl.innerHTML = ps.length ? ps.map(p=>{
      const up=posUnitPrice(p);
      const priceStr = up==null ? 'цена —' : (p.kind==='currency' ? fmtRate(up)+' ₽/ед' : fmtUnit(up)+' ₽');
      const kindLabel = p.kind==='stock'?'акция':(p.kind==='bond'?'облигация':'валюта');
      const qtyStr = p.kind==='currency' ? fmtUnit(p.qty) : fmtUnit(p.qty)+' шт';
      const cur=posValue(p), beg=invBeginValue(p), delta=cur-beg;
      const deltaStr = Math.abs(delta)<0.5 ? '' : ' <span class="'+(delta>0?'b-pos':'b-neg')+'">'+(delta>0?'↑ +':'↓ −')+fmtMoney(Math.abs(delta))+'</span>';
      return `<div class="pos-item">
        <div><div class="pos-name">${esc(p.name||p.secid)} <span class="muted">(${esc(p.secid)})</span></div>
        <div class="pos-meta">${kindLabel} · ${qtyStr} · ${priceStr}${p.kind==='bond'?' · номинал '+fmtMoney(p.facevalue||1000):''}</div>
        <div class="pos-meta">на 1 января: ${fmtMoney(beg)}${deltaStr}</div></div>
        <div class="pos-val">${fmtMoney(cur)}<div><button class="icon-btn" data-pdel="${esc(p.id||'')}" title="Удалить">✕</button></div></div>
      </div>`;
    }).join('') : '<div class="rail-empty">Пока нет позиций — добавьте акцию, облигацию или валюту в форме выше.</div>';
    pl.querySelectorAll('[data-pdel]').forEach(btn=>btn.addEventListener('click',()=>deletePosition(btn.getAttribute('data-pdel'))));
  }
}
function addBudgetTransaction(){
  const g=id=>$(id)?$(id).value:'';
  const date=g('#btDate'), category=g('#btCategory'), method=g('#btMethod'), bank=g('#btBank'), amountStr=g('#btAmount'), type=g('#btType')||'трата', comment=g('#btComment');
  if(!date){ toast('Укажите дату','err'); return; }
  if(!category){ toast('Выберите категорию','err'); return; }
  const a=parseFloat(String(amountStr).replace(',','.'));
  if(!a||isNaN(a)||a===0){ toast('Укажите сумму','err'); return; }
  if(!method){ toast('Укажите средство','err'); return; }
  const b=getBudget();
  b.transactions.push({ id:uid(), date, category:category.trim(), method, bank, amount:Math.abs(a), type, comment:comment.trim() });
  saveBudget();
  renderBudgetPage();
  ['#btCategory','#btAmount','#btComment'].forEach(s=>{ if($(s))$(s).value=''; });
  toast('Запись добавлена','ok');
}
function deleteBudgetTransaction(id){
  const b=getBudget();
  b.transactions=b.transactions.filter(t=>t.id!==id);
  saveBudget();
  renderBudgetPage();
}

/* ---- Инвестиции: операции брокеров + позиции по ценам МосБиржи/ЦБ ---- */
function posUnitPrice(p){
  if(p.kind==='currency'){ const f=moexFx[p.secid]; return (f&&f.value)?f.value/(f.nominal||1):null; }
  const pr=moexPrices[p.secid]; return (pr&&pr.last!=null)?pr.last:null;
}
function posValue(p){
  const up=posUnitPrice(p);
  if(up!=null){
    if(p.kind==='bond'){ const pr=moexPrices[p.secid]; const fv=(pr&&+pr.facevalue)||+p.facevalue||1000; return p.qty*up/100*fv; }
    return p.qty*up;
  }
  return (p.cost!=null)?p.qty*p.cost:0; /* цены ещё нет — считаем по цене покупки */
}
function investmentsTotal(){ return getBudget().investments.positions.reduce((s,p)=>s+posValue(p),0); }
function invNowLive(){ const b=getBudget(); return b.investments.positions.length?investmentsTotal():(+b.initial.invNow||0); }
/* стоимость позиций на 1 января выбранного года: историческая цена × количество (фолбэк — текущая цена) */
function invBeginPrice(p){
  const histOk=invHist.year===budgetYear();
  if(p.kind==='currency'){ if(histOk&&invHist.currency[p.secid]!=null) return invHist.currency[p.secid]; return posUnitPrice(p); }
  if(histOk&&invHist.sec[p.secid]!=null) return invHist.sec[p.secid];
  return posUnitPrice(p);
}
function invBeginValue(p){
  const bp=invBeginPrice(p);
  if(bp!=null){
    if(p.kind==='bond'){ const fv=+p.facevalue||1000; return p.qty*bp/100*fv; }
    return p.qty*bp;
  }
  return (p.cost!=null)?p.qty*p.cost:0;
}
function investmentsBeginTotal(){ return getBudget().investments.positions.reduce((s,p)=>s+invBeginValue(p),0); }
async function ensureInvHist(year){
  if(invHist.year===year) return;
  const pos=getBudget().investments.positions;
  const secids=[...new Set(pos.filter(p=>p.kind!=='currency').map(p=>p.secid).filter(Boolean))];
  const fxs=[...new Set(pos.filter(p=>p.kind==='currency').map(p=>p.secid).filter(Boolean))];
  if(!secids.length&&!fxs.length) return;
  const q='year='+encodeURIComponent(year)+(secids.length?'&sec='+encodeURIComponent(secids.join(',')):'')+(fxs.length?'&fx='+encodeURIComponent(fxs.join(',')):'');
  try{
    const res=await fetch(API_INV_HIST+'?'+q,{cache:'no-store'});
    if(res.ok){ const j=await res.json(); if(j&&j.year===year) invHist={ year, sec:j.sec||{}, currency:j.currency||{} }; }
  }catch(e){}
}
async function ensureMoexPrices(){
  const inv=getBudget().investments, jobs=[];
  const secids=[...new Set(inv.positions.filter(p=>p.kind!=='currency').map(p=>p.secid).filter(Boolean))];
  if(secids.length) jobs.push(fetch(API_MOEX_SEC+'?ids='+encodeURIComponent(secids.join(',')),{cache:'no-store'}).then(r=>r.ok?r.json():null).then(j=>{ if(j&&!j.error) Object.assign(moexPrices,j); }).catch(()=>{}));
  if(inv.positions.some(p=>p.kind==='currency')) jobs.push(fetch(API_MOEX_FX,{cache:'no-store'}).then(r=>r.ok?r.json():null).then(j=>{ if(j&&!j.error) moexFx=j; }).catch(()=>{}));
  await Promise.all(jobs);
}
function addBudgetOperation(){
  const g=id=>$(id)?$(id).value:'';
  const date=g('#bioDate'), broker=g('#bioBroker').trim(), kind=g('#bioKind')||'покупка', amountStr=g('#bioAmount'), comment=g('#bioComment').trim();
  if(!date){ toast('Укажите дату','err'); return; }
  if(!broker){ toast('Выберите брокера','err'); return; }
  const a=parseFloat(String(amountStr).replace(',','.'));
  if(!a||isNaN(a)||a===0){ toast('Укажите сумму','err'); return; }
  getBudget().investments.operations.push({ id:uid(), date, broker, kind, amount:Math.abs(a), comment });
  saveBudget();
  renderBudgetInv();
  $('#bioAmount').value=''; $('#bioComment').value='';
  toast('Операция добавлена','ok');
}
function deleteBudgetOperation(id){
  const inv=getBudget().investments;
  inv.operations=inv.operations.filter(o=>o.id!==id);
  saveBudget();
  renderBudgetInv();
}
function addBudgetPosition(){
  const kind=$('#bpKind')?$('#bpKind').value:'stock';
  const secid=($('#bpSec')?$('#bpSec').value:'').trim().toUpperCase();
  const qty=parseFloat(String($('#bpQty')?$('#bpQty').value:'').replace(',','.'));
  if(!secid){ toast('Укажите тикер или название','err'); return; }
  if(kind==='currency'){ if(!/^[A-Z]{3}$/.test(secid)){ toast('Код валюты — три буквы, например USD','err'); return; } }
  else if(!/^[A-Z0-9]{3,12}$/.test(secid)){ toast('Не похоже на тикер МосБиржи','err'); return; }
  if(!qty||isNaN(qty)||qty<=0){ toast('Укажите количество','err'); return; }
  const inv=getBudget().investments;
  const pos={ id:uid(), kind, secid, name:(moexPrices[secid]&&moexPrices[secid].name)||secid, qty };
  if(kind==='bond') pos.facevalue=parseFloat(String($('#bpFace')?$('#bpFace').value:'').replace(',','.'))||1000;
  const cost=parseFloat(String($('#bpCost')?$('#bpCost').value:'').replace(',','.'));
  if(cost>0) pos.cost=cost;
  inv.positions.push(pos);
  saveBudget();
  ['#bpSec','#bpQty','#bpCost'].forEach(s=>{ if($(s))$(s).value=''; });
  const box=$('#bpSuggest'); if(box){ box.classList.add('hidden'); box.innerHTML=''; }
  renderBudgetInv(); updateBudgetSummary();
  ensureMoexPrices().then(()=>{ renderBudgetInv(); updateBudgetSummary(); });
  toast('Позиция добавлена','ok');
}
function deletePosition(id){
  const inv=getBudget().investments;
  inv.positions=inv.positions.filter(p=>p.id!==id);
  saveBudget();
  renderBudgetInv(); updateBudgetSummary();
}
function setBudgetTab(t){
  budgetTab=t;
  $$('.budget-tab[data-tab]').forEach(b=>b.classList.toggle('active', b.getAttribute('data-tab')===t));
  const sm=$('#budgetStickyMain'), si=$('#budgetStickyInv');
  if(sm) sm.classList.toggle('hidden', t!=='main');
  if(si) si.classList.toggle('hidden', t!=='inv');
  [['#budgetMainView','main'],['#budgetCardsView','cards'],['#budgetCashView','cash'],['#budgetDepositsView','deposits'],['#budgetCreditView','credit'],['#budgetInvView','inv'],['#budgetOtherView','other']]
    .forEach(([sel,key])=>{ const el=$(sel); if(el) el.classList.toggle('hidden', t!==key); });
  if(t==='inv'){
    renderBudgetInv();
    ensureMoexPrices().then(()=>{ renderBudgetInv(); updateBudgetSummary(); });
    ensureInvHist(budgetYear()).then(()=>{ renderBudgetInv(); updateBudgetSummary(); });
  }
  if(t==='other'){
    renderOtherAssets();
    ensureOtherPrices().then(()=>{ renderOtherAssets(); });
    ensureOtherHist(budgetYear()).then(()=>{ renderOtherAssets(); });
  }
}
/* поиск бумаги по тикеру/названию (МосБиржа): подсказки под полем ввода */
let bpSuggestTimer=null;
function bpShowSuggest(items){
  const box=$('#bpSuggest'); if(!box) return;
  if(!items||!items.length){ box.classList.add('hidden'); box.innerHTML=''; return; }
  box.innerHTML=items.map(it=>`<div class="bp-suggest-item" data-sec="${esc(it.secid||'')}"><b>${esc(it.secid||'')}</b> — ${esc(it.name||'')}</div>`).join('');
  box.classList.remove('hidden');
  box.querySelectorAll('[data-sec]').forEach(el=>el.addEventListener('mousedown',e=>{
    e.preventDefault();
    const inp=$('#bpSec'); if(inp) inp.value=el.getAttribute('data-sec');
    box.classList.add('hidden'); box.innerHTML='';
  }));
}
function bpOnInput(){
  const inp=$('#bpSec'); if(!inp) return;
  const kind=$('#bpKind')?$('#bpKind').value:'stock';
  clearTimeout(bpSuggestTimer);
  const q=inp.value.trim();
  const box=$('#bpSuggest');
  if(kind==='currency'||q.length<2){ if(box) box.classList.add('hidden'); return; }
  bpSuggestTimer=setTimeout(async()=>{
    try{
      const res=await fetch(API_MOEX_SEARCH+'?q='+encodeURIComponent(q),{cache:'no-store'});
      if(!res.ok) return;
      const items=await res.json();
      if(Array.isArray(items)) bpShowSuggest(items.filter(it=>it.traded&&!/index|fixing/i.test(it.type||'')).slice(0,8));
    }catch(e){}
  },350);
}

/* Начальные остатки «на начало года» — редактирование с вкладок аккаунтов и вкладки «Инвестиции».
   Каждое изменение проходит через форму подтверждения, чтобы случайно не изменить. */
const INIT_EDIT_FIELDS={
  cards:[{ key:'cards', label:'Карты' }],
  cash:[{ key:'cash', label:'Наличные' }],
  deposits:[{ key:'deposits', label:'Вклады' }],
  credit:[{ key:'creditCard', label:'Кредитная карта' }, { key:'creditLimit', label:'Кредитный лимит' }],
  inv:[{ key:'invDeposited', label:'Инвестиции вложено' }, { key:'invNow', label:'Инвестиции сейчас' }],
};
function openInitialEditModal(fields){
  if(!fields||!fields.length) return;
  const init=getBudget().initial;
  const ov=document.createElement('div');
  ov.className='modal-overlay';
  ov.innerHTML=`
    <div class="modal-box">
      <h3>Начальный остаток на начало года</h3>
      ${fields.map(f=>`<label class="init-edit-label">${esc(f.label)}<input type="text" id="ie-${f.key}" inputmode="decimal" autocomplete="off" value="${init[f.key]!=null?init[f.key]:0}"></label>`).join('')}
      <div class="modal-actions">
        <button class="btn" id="ieCancel">Отмена</button>
        <button class="btn btn-primary" id="ieOk">Сохранить</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  fields.forEach(f=>{
    const inp=$('#ie-'+f.key,ov); if(!inp) return;
    liveMoneyFormat(inp);
    inp.addEventListener('input',()=>liveMoneyFormat(inp));
    inp.addEventListener('keydown',e=>{ if(e.key==='Enter') $('#ieOk',ov).click(); });
  });
  const first=ov.querySelector('input'); if(first){ first.focus(); first.select(); }
  $('#ieCancel',ov).onclick=()=>ov.remove();
  $('#ieOk',ov).onclick=()=>{
    const changes=[];
    fields.forEach(f=>{
      const inp=$('#ie-'+f.key,ov); if(!inp) return;
      const nv=parseNum(inp.value), old=init[f.key]!=null?+init[f.key]:0;
      if(nv!==old) changes.push({ key:f.key, label:f.label, from:old, to:nv });
    });
    ov.remove();
    if(changes.length) confirmBudgetInitChanges(changes);
  };
  ov.addEventListener('mousedown',e=>{ if(e.target===ov) ov.remove(); });
}
function confirmChangesModal(changes, apply, doneMsg){
  const ov=document.createElement('div');
  ov.className='modal-overlay';
  ov.innerHTML=`
    <div class="modal-box">
      <h3>Подтвердите изменение</h3>
      <p class="muted">Проверьте значения:</p>
      <div class="budget-init-changes">
        ${changes.map(c=>{ const cls=c.to>c.from?'b-pos':(c.to<c.from?'b-neg':''); return `<div class="budget-init-change"><span>${esc(c.label)}</span><span>${fmtMoney(c.from)} → <b class="${cls}">${fmtMoney(c.to)}</b></span></div>`; }).join('')}
      </div>
      <div class="modal-actions">
        <button class="btn" id="biCancel">Отмена</button>
        <button class="btn btn-primary" id="biOk">Подтвердить</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  $('#biCancel',ov).onclick=()=>ov.remove();
  $('#biOk',ov).onclick=()=>{
    apply(changes);
    saveBudget(); renderBudgetPage();
    ov.remove();
    toast(doneMsg||'Изменения сохранены','ok');
  };
  ov.addEventListener('mousedown',e=>{ if(e.target===ov) ov.remove(); });
}
function confirmBudgetInitChanges(changes){
  confirmChangesModal(changes, cs=>{ const init=getBudget().initial; cs.forEach(c=>{ init[c.key]=c.to; }); }, 'Начальные остатки обновлены');
}

/* связываем старые чипы без assetId с существующими эмодзи-метками (по типу, эмодзи и сумме) */
function backfillLegacyTagLinks() {
  let changed = false;
  const tags = ASSETS.filter(a => a.isEmoji);
  for (const yk of Object.keys(state.years)) {
    for (const m of state.years[yk] || []) {
      const pairs = [[m.incManual, 'income'], [m.expManual, 'expense']];
      for (const [arr, kind] of pairs) {
        for (const e of arr || []) {
          if (e.assetId) continue;
          const hit = tags.find(t =>
            t.kind === kind &&
            (t.emoji || '•') === (e.emoji || '•') &&
            t.price != null &&
            Math.abs((t.price || 0) - (e.amount || 0)) < 0.01
          );
          if (hit) { e.assetId = hit.id; changed = true; }
        }
      }
    }
  }
  if (changed) saveState();
}

/* ---------------- навигация ---------------- */
let currentView = 'finance';

function route() {
  const map = { '#assets': 'assets', '#income': 'income', '#budget': 'budget', '#home': 'home', '#finance': 'finance' };
  currentView = map[location.hash || '#home'] || 'finance';

  $('#view-home').classList.toggle('hidden', currentView !== 'home');
  $('#view-finance').classList.toggle('hidden', currentView !== 'finance');
  $('#view-assets').classList.toggle('hidden', currentView !== 'assets');
  $('#view-income').classList.toggle('hidden', currentView !== 'income');
  $('#view-budget').classList.toggle('hidden', currentView !== 'budget');

  /* шапка вишлиста (табы + «← Меню») видна только внутри вишлиста */
  const inWishlist = currentView === 'finance' || currentView === 'assets' || currentView === 'income';
  const topbar = $('.topbar');
  if (topbar) topbar.classList.toggle('hidden', !inWishlist);
  const topbarBack = $('#topbarBack');
  if (topbarBack) topbarBack.classList.toggle('hidden', !inWishlist);

  const navAssets = $('#navAssets'), navIncome = $('#navIncome');
  if (navAssets) navAssets.classList.toggle('active', currentView === 'assets');
  if (navIncome) navIncome.classList.toggle('active', currentView === 'income');

  renderPageByView();
  if (currentView === 'finance') { buildLedger(); renderRails(); }
  window.scrollTo({ top: 0 });
}

/* ---------------- автокопия db.json в выбранную папку ----------------
   Папка запоминается в IndexedDB (handle File System Access API), и копия
   db.json перезаписывается после каждого успешного сохранения базы на сервере,
   а также при открытии страницы и раз в 2 минуты (на случай изменений из
   других вкладок/устройств). Работает в Chrome/Edge; в остальных браузерах
   кнопка отдаёт копию обычным скачиванием. */
const BACKUP_DIR_KEY = 'backupDir';
let backupDir = null;        /* FileSystemDirectoryHandle или null */
let backupDirName = '';
let backupBroken = false;

async function idbPutConfig(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CFG, 'readwrite');
    tx.objectStore(STORE_CFG).put({ key, value });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetConfig(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const rq = db.transaction(STORE_CFG, 'readonly').objectStore(STORE_CFG).get(key);
    rq.onsuccess = () => resolve(rq.result ? rq.result.value : null);
    rq.onerror = () => reject(rq.error);
  });
}

function setBackupStatus(text, kind) {
  const el = $('#backupStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'backup-status' + (kind ? ' ' + kind : '');
}

/* статус с отметкой времени и состава копии */
function backupStatusText() {
  const t = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  return `🔄 Автокопия: включена — папка «${backupDirName}» · обновлено ${t}`;
}

/* копия всех фото из серверной папки Assets в подпапку бэкапа.
   Загруженные через сайт фото уже лежат внутри db.json (base64), поэтому
   отдельного переноса не требуют — копия Assets даёт полное восстановление. */
async function writeBackupPhotos(dir) {
  let html;
  try {
    const res = await fetch('Assets/', { cache: 'no-store' });
    if (!res.ok) return 0;
    html = await res.text();
  } catch { return 0; }

  const imgRe = /href="([^"]+\.(?:jpe?g|png|webp|gif|avif|svg))"/gi;
  const wanted = new Set();
  for (const m of html.matchAll(imgRe)) wanted.add(decodeURIComponent(m[1].split('/').pop()));
  if (!wanted.size) return 0;

  let sub;
  try {
    sub = await dir.getDirectoryHandle('Assets', { create: true });
  } catch (e) {
    console.warn('не удалось создать подпапку Assets в бэкапе', e);
    return 0;
  }
  let n = 0;
  for (const fileName of wanted) {
    try {
      const res = await fetch('Assets/' + encodeURIComponent(fileName), { cache: 'no-store' });
      if (!res.ok) continue;
      const fh = await sub.getFileHandle(fileName, { create: true });
      const w = await fh.createWritable();
      await w.write(await res.arrayBuffer());
      await w.close();
      n++;
    } catch (e) { console.warn('не удалось скопировать фото в бэкап', fileName, e); }
  }

  /* удаляем из подпапки бэкапа фото, которых уже нет в Assets */
  try {
    const stale = [];
    for await (const [name, handle] of sub.entries()) {
      if (handle.kind === 'file' && !wanted.has(name) && /\.(jpe?g|png|webp|gif|avif|svg)$/i.test(name)) stale.push(name);
    }
    for (const name of stale) {
      try { await sub.removeEntry(name); } catch (e) { console.warn('не удалось удалить устаревшее фото из бэкапа', name, e); }
    }
  } catch (e) { console.warn('очистка подпапки Assets в бэкапе не удалась', e); }

  return n;
}

/* полная копия в папку: db.json (только вишлист) + budget.json (отдельная база
   бюджета) + все фото из Assets */
async function writeFullBackup(dir) {
  const res = await fetch(API_DB, { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const dbJson = await res.json();
  /* сначала читаем базу бюджета — она копируется отдельным файлом */
  let budgetText = null;
  try {
    const bres = await fetch(API_BUDGET, { cache: 'no-store' });
    if (bres.ok) {
      const b = await bres.json();
      if (b && (b.initial || Array.isArray(b.transactions))) budgetText = JSON.stringify(b, null, 2);
    }
  } catch (e) { console.warn('не удалось прочитать базу бюджета для копии', e); }
  /* в db.json копии бюджета быть не должно — он живёт в budget.json */
  if (budgetText !== null && dbJson && dbJson.state) delete dbJson.state.budget;
  const text = JSON.stringify(dbJson, null, 2);
  const fh = await dir.getFileHandle('db.json', { create: true });
  const w = await fh.createWritable();
  await w.write(text);
  await w.close();
  if (budgetText !== null) {
    const bfh = await dir.getFileHandle('budget.json', { create: true });
    const bw = await bfh.createWritable();
    await bw.write(budgetText);
    await bw.close();
  }
  const photos = await writeBackupPhotos(dir);
  return { photos, budget: budgetText !== null };
}

/* обновление копии — с дебаунсом, чтобы серия изменений дала одну запись */
const syncBackupToFolder = debounce(async () => {
  if (!backupDir || backupBroken) return;
  try {
    await writeFullBackup(backupDir);
    setBackupStatus(backupStatusText());
  } catch (e) {
    backupBroken = true;
    setBackupStatus(`⚠️ Автокопия в папку «${backupDirName}» не работает (${e && e.message ? e.message : e}). Выберите папку заново`, 'err');
    console.warn('автокопия в папку не удалась', e);
  }
}, 1200);

/* восстановление выбранной папки после перезагрузки страницы */
async function restoreBackupHandle() {
  if (!window.showDirectoryPicker) {
    setBackupStatus('📁 Автокопия в папку недоступна в этом браузере (нужен Chrome/Edge)');
    return;
  }
  let saved;
  try { saved = await idbGetConfig(BACKUP_DIR_KEY); } catch { return; }
  if (!saved || !saved.dir) return;
  backupDir = saved.dir;
  backupDirName = saved.name || saved.dir.name || '';

  let perm;
  try { perm = await backupDir.queryPermission({ mode: 'readwrite' }); }
  catch (e) { console.warn('не удалось проверить доступ к папке', e); return; }

  if (perm === 'granted') {
    setBackupStatus(`🔄 Автокопия: включена — папка «${backupDirName}»`);
    syncBackupToFolder(); /* сразу актуализируем копию */
    return;
  }
  if (perm !== 'prompt') {
    setBackupStatus(`⚠️ Доступ к папке «${backupDirName}» запрещён — выберите папку заново`, 'err');
    return;
  }
  /* браузер требует подтверждение: запросим его при первом действии пользователя */
  setBackupStatus(`🔄 Автокопия: подтвердите доступ к папке «${backupDirName}» — кликните в любом месте страницы`);
  const ask = async () => {
    document.removeEventListener('pointerdown', ask);
    document.removeEventListener('keydown', ask);
    try {
      const p = await backupDir.requestPermission({ mode: 'readwrite' });
      if (p === 'granted') {
        setBackupStatus(`🔄 Автокопия: включена — папка «${backupDirName}»`);
        syncBackupToFolder();
      } else {
        setBackupStatus(`⚠️ Доступ к папке «${backupDirName}» запрещён — выберите папку заново`, 'err');
      }
    } catch (e) {
      console.warn('подтверждение доступа к папке не удалось', e);
    }
  };
  document.addEventListener('pointerdown', ask);
  document.addEventListener('keydown', ask);
}

/* копия db.json и всех фото в папку, выбранную пользователем (File System Access API);
   после выбора папка запоминается — копия обновляется автоматически */
async function saveCopyToFolder() {
  /* выбор папки — сразу по клику, пока браузер считает действие «живым» */
  let dir = null;
  if (window.showDirectoryPicker) {
    try {
      dir = await window.showDirectoryPicker({ id: 'budget-backup', mode: 'readwrite' });
    } catch (e) {
      if (e && e.name === 'AbortError') return; /* пользователь отменил */
      console.warn('выбор папки недоступен', e);
    }
  }

  if (dir) {
    try {
      const { photos, budget } = await writeFullBackup(dir);
      /* запоминаем папку и включаем автообновление копии */
      backupDir = dir;
      backupDirName = dir.name;
      backupBroken = false;
      try { await idbPutConfig(BACKUP_DIR_KEY, { dir, name: dir.name }); }
      catch (e) { console.warn('не удалось запомнить папку для автокопии', e); }
      const label = 'db.json' + (budget ? ' + budget.json' : '') + (photos ? ` + ${photos} фото` : '');
      setBackupStatus(backupStatusText());
      toast(`Копия сохранена: ${label}. Теперь всё будет обновляться автоматически`, 'ok');
      return;
    } catch (e) {
      console.warn('не удалось записать в папку', e);
      toast('Не удалось записать в папку — скачиваю db.json файлом', 'err');
    }
  }

  /* фолбэк: обычное скачивание файлов — db.json (вишлист) и отдельный budget.json */
  const downloadJson = (name, obj) => {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };
  try {
    const res = await fetch(API_DB, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const dbJson = await res.json();
    if (dbJson && dbJson.state) delete dbJson.state.budget;
    downloadJson('db.json', dbJson);
  } catch (e) {
    toast('Не удалось прочитать базу: ' + e.message, 'err');
    return;
  }
  try {
    const bres = await fetch(API_BUDGET, { cache: 'no-store' });
    if (bres.ok) downloadJson('budget.json', await bres.json());
  } catch (e) { console.warn('не удалось скачать budget.json', e); }
  toast('Копии скачаны файлами: db.json и budget.json', 'ok');
}

/* ---------------- резервные копии ---------------- */
async function exportBackup() {
  try {
    const assets = ASSETS;
    const budget = getBudget();
    const payload = {
      app: 'wishlist',
      version: 2,
      exportedAt: new Date().toISOString(),
      config: { state: dbStateSnapshot(), skipped: getSkipped() },
      budget: { initial: budget.initial, transactions: budget.transactions, investments: budget.investments, cardBanks: budget.cardBanks, cashDenoms: budget.cashDenoms, otherAssets: budget.otherAssets, year: budget.year },
      assets,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wishlist-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast(`Резервная копия скачана (${assets.length} записей в базе)`, 'ok');
  } catch (e) {
    toast('Ошибка экспорта: ' + e.message, 'err');
  }
}

async function importBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    /* принимаем и файл-копию db.json ({state, skipped, assets}), и старый формат экспорта */
    const cfgState = data.config ? data.config.state : data.state;
    const cfgSkipped = data.config ? data.config.skipped : data.skipped;
    if (!cfgState && !Array.isArray(data.assets)) {
      throw new Error('это не копия базы Wishlist');
    }
    /* бюджет: новый формат (отдельное поле) или старый (внутри state) */
    let budgetData = data.budget || null;
    let cleanState = cfgState;
    if (cleanState && cleanState.budget != null) {
      if (!budgetData) budgetData = cleanState.budget;
      cleanState = Object.assign({}, cleanState);
      delete cleanState.budget;
    }
    if (!confirm('Заменить все текущие данные копии? Отменить будет нельзя.')) return;
    await apiPut(API_DB, {
      state: cleanState,
      skipped: cfgSkipped || [],
      assets: data.assets || [],
    });
    if (budgetData) await apiPut(API_BUDGET, budgetData);
    ASSETS = data.assets || [];
    if (cleanState) state = Object.assign(defaultState(), cleanState);
    if (budgetData) state.budget = budgetData;
    toast('Копия восстановлена. Перезагружаю…', 'ok');
    setTimeout(() => location.reload(), 700);
  } catch (e) {
    toast('Не удалось прочитать копию: ' + e.message, 'err');
  } finally {
    $('#importFile').value = '';
  }
}

/* ---------------- инициализация ---------------- */
function setupUploadZone(zoneSel, inputSel, kind) {
  const zone = $(zoneSel), fileInput = $(inputSel);
  if (!zone || !fileInput) return;
  zone.addEventListener('click', () => fileInput.click());
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('dragover'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
  zone.addEventListener('drop', e => {
    e.preventDefault();
    zone.classList.remove('dragover');
    handleFiles(e.dataTransfer.files, kind);
  });
  fileInput.addEventListener('change', () => { handleFiles(fileInput.files, kind); fileInput.value = ''; });
}

function renderYearLabel() {
  $('#yearLabel').textContent = state.year;
  $('#yearPrev').disabled = state.year <= MIN_YEAR;
}

function bindStaticEvents() {
  const bi = $('#capitalBaseInput');
  bi.addEventListener('input', e => {
    state.capitalStart = e.target.value.trim() === '' ? 0 : parseNum(e.target.value);
    saveState();
    patchComputed();
  });
  bi.addEventListener('focus', () => { bi.value = bi.value.replace(/[\s\u00A0]/g, ''); });
  bi.addEventListener('blur', () => { bi.value = state.capitalStart ? fmtPlain(state.capitalStart) : ''; });

  $('#rateInput').addEventListener('input', e => {
    ensureYearSettings(state.year).rate = e.target.value.trim() === '' ? 0 : parseNum(e.target.value);
    saveState();
    patchComputed();
  });

  const gi = $('#goalInput');
  gi.addEventListener('input', e => {
    ensureYearSettings(state.year).goal = e.target.value.trim() === '' ? 0 : parseNum(e.target.value);
    saveState();
    patchComputed();
  });
  gi.addEventListener('focus', () => { gi.value = gi.value.replace(/[\s\u00A0]/g, ''); });
  gi.addEventListener('blur', () => { gi.value = yearGoal(state.year) ? fmtPlain(yearGoal(state.year)) : ''; });

  $('#yearPrev').addEventListener('click', () => {
    if (state.year <= MIN_YEAR) return;
    state.year--; stampCurrentYear(); renderYearLabel(); buildLedger();
  });
  $('#yearNext').addEventListener('click', () => {
    state.year++; stampCurrentYear(); renderYearLabel(); buildLedger();
  });
  $('#yearToday').addEventListener('click', () => {
    state.year = Math.max(MIN_YEAR, new Date().getFullYear());
    stampCurrentYear(); renderYearLabel(); buildLedger();
  });

  /* год на вкладке «Ассеты» — независимый от главной страницы */
  $('#assetsYearPrev').addEventListener('click', () => {
    if (getAssetsYear() <= MIN_YEAR) return;
    setAssetsYear(getAssetsYear() - 1);
  });
  $('#assetsYearNext').addEventListener('click', () => setAssetsYear(getAssetsYear() + 1));
  $('#assetsYearToday').addEventListener('click', () => setAssetsYear(Math.max(MIN_YEAR, new Date().getFullYear())));

  /* год на вкладке «Финансы» — независимый от главной страницы */
  $('#incomeYearPrev').addEventListener('click', () => {
    if (getIncomeYear() <= MIN_YEAR) return;
    setIncomeYear(getIncomeYear() - 1);
  });
  $('#incomeYearNext').addEventListener('click', () => setIncomeYear(getIncomeYear() + 1));
  $('#incomeYearToday').addEventListener('click', () => setIncomeYear(Math.max(MIN_YEAR, new Date().getFullYear())));

  setupUploadZone('#uploadZone', '#fileInput', 'expense');
  setupUploadZone('#uploadZoneIn', '#fileInputIn', 'income');

  /* вставка фото из буфера обмена по Ctrl+V на вкладке «Ассеты» */
  document.addEventListener('paste', e => {
    if (currentView !== 'assets') return;
    const dt = e.clipboardData;
    if (!dt || !dt.items) return;
    const files = [];
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length) return; /* в буфере нет картинки — не мешаем обычной вставке текста */
    e.preventDefault();
    handleFiles(files, 'expense');
    toast(`Из буфера обмена добавлено фото: ${files.length}. Укажите стоимость и нажмите «Сохранить все ассеты».`, 'ok');
  });

  /* поиск по названию в боковой панели — фильтрует оба списка */
  $('#railSearch').addEventListener('input', e => {
    railSearchQuery = e.target.value.trim().toLowerCase();
    renderRails();
  });

  /* форма транзакций бюджета */
  const btMethod=$('#btMethod');
  if(btMethod) btMethod.innerHTML=BUDGET_METHODS.map(m=>`<option value="${esc(m)}">${esc(m)}</option>`).join('');
  const btCategory=$('#btCategory');
  if(btCategory) btCategory.innerHTML='<option value="" disabled selected>Выберите…</option>'+BUDGET_CATEGORIES.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join('');
  const btDate=$('#btDate');
  if(btDate && !btDate.value){ const d=new Date(); btDate.value=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
  const btForm=$('#budgetForm');
  if(btForm) btForm.addEventListener('submit', e => { e.preventDefault(); addBudgetTransaction(); });

  /* меню выбора года (рядом с заголовком «Бюджет») */
  const yearSel=$('#budgetYearSel');
  if(yearSel) yearSel.addEventListener('change',()=>{ const y=parseInt(yearSel.value,10); if(y){ getBudget().year=y; saveBudget(); renderBudgetPage(); } });

  /* вкладка «Инвестиции»: «Бюджет» — возврат к транзакциям, табы, операции, позиции */
  const bhBtn=$('#budgetHomeBtn'); if(bhBtn) bhBtn.addEventListener('click',()=>setBudgetTab('main'));
  $$('.budget-tab[data-tab]').forEach(b=>b.addEventListener('click',()=>setBudgetTab(b.getAttribute('data-tab'))));
  const bioDate=$('#bioDate');
  if(bioDate&&!bioDate.value){ const d=new Date(); bioDate.value=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
  const bioForm=$('#bioForm'); if(bioForm) bioForm.addEventListener('submit',e=>{e.preventDefault(); addBudgetOperation();});
  const bpForm=$('#bposForm'); if(bpForm) bpForm.addEventListener('submit',e=>{e.preventDefault(); addBudgetPosition();});
  const bpKind=$('#bpKind');
  if(bpKind) bpKind.addEventListener('change',()=>{ const fw=$('#bpFaceWrap'); if(fw) fw.classList.toggle('hidden', bpKind.value!=='bond'); const sb=$('#bpSuggest'); if(sb) sb.classList.add('hidden'); });
  const bpSec=$('#bpSec'); if(bpSec) bpSec.addEventListener('input', bpOnInput);
  const posRefresh=$('#posRefresh');
  if(posRefresh) posRefresh.addEventListener('click',()=>{ ensureMoexPrices().then(()=>{ renderBudgetInv(); updateBudgetSummary(); }); toast('Цены обновлены','ok'); });

  /* редактирование начальных остатков (вкладки аккаунтов и «Инвестиции»), через форму подтверждения */
  $$('[data-initedit]').forEach(btn=>btn.addEventListener('click',()=>openInitialEditModal(INIT_EDIT_FIELDS[btn.getAttribute('data-initedit')]||[])));

  /* карты по банкам */
  const bankAddForm=$('#bankAddForm');
  if(bankAddForm) bankAddForm.addEventListener('submit',e=>{e.preventDefault(); addBank();});
  renderBankOptions();

  /* детализация наличных: купюры и монеты (сохранение через форму подтверждения) */
  const cashSaveBtn=$('#cashDenomSave');
  if(cashSaveBtn) cashSaveBtn.addEventListener('click', saveCashDenoms);

  /* «Прочее»: крипта / валюта / золото */
  const opCoinSel=$('#opCoin');
  if(opCoinSel) opCoinSel.innerHTML=OTHER_COINS.map(c=>`<option value="${esc(c.symbol)}">${esc(c.label)}</option>`).join('');
  const opCurSel=$('#opCur');
  if(opCurSel) opCurSel.innerHTML=OTHER_CURRENCIES.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join('');
  const opKindSel=$('#opKind');
  if(opKindSel) opKindSel.addEventListener('change',()=>{
    const k=opKindSel.value;
    const cw=$('#opCoinWrap'), uw=$('#opCurWrap'), nw=$('#opNameWrap'), vw=$('#opValueWrap'), iw=$('#opInitialWrap');
    if(cw) cw.classList.toggle('hidden', k!=='crypto');
    if(uw) uw.classList.toggle('hidden', k!=='currency');
    if(nw) nw.classList.toggle('hidden', k!=='frozen');
    if(vw) vw.classList.toggle('hidden', k!=='frozen');
    if(iw) iw.classList.toggle('hidden', k!=='frozen');
  });
  const otherAddForm=$('#otherAddForm');
  if(otherAddForm) otherAddForm.addEventListener('submit',e=>{e.preventDefault(); addOtherPosition();});

  /* экспорт всего бюджета в Excel (все вкладки — отдельные листы) */
  const exBtn=$('#budgetExportBtn');
  if(exBtn) exBtn.addEventListener('click',()=>{ const a=document.createElement('a'); a.href='api/export'; a.download='budget.xlsx'; document.body.appendChild(a); a.click(); a.remove(); toast('Экспорт в Excel запущен','ok'); });

  $('#savePendingBtn').addEventListener('click', () => savePendingUploads('expense'));
  $('#savePendingBtnIn').addEventListener('click', () => savePendingUploads('income'));
  $('#addEmojiBtn').addEventListener('click', () => addEmojiTag('expense'));
  $('#addEmojiBtnIn').addEventListener('click', () => addEmojiTag('income'));

  $('#exportBtn').addEventListener('click', exportBackup);
  $('#saveCopyBtn').addEventListener('click', saveCopyToFolder);
  $('#importBtn').addEventListener('click', () => $('#importFile').click());
  $('#importFile').addEventListener('change', e => { if (e.target.files[0]) importBackup(e.target.files[0]); });

  window.addEventListener('hashchange', route);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    closeExpPop();
    closeLightbox();
    if (document.querySelector('.costs-modal')) closeModal();
  });
}

(async function init() {
  await loadPersisted();
  bindStaticEvents();
  restoreBackupHandle(); /* запоминаем папку автокопии, если она уже выбиралась */
  /* страховка: копия актуализируется и без локальных изменений (другие вкладки/устройства) */
  setInterval(() => { if (document.visibilityState === 'visible') syncBackupToFolder(); }, 120000);
  $('#capitalBaseInput').value = state.capitalStart ? fmtPlain(state.capitalStart) : '';
  $('#rateInput').value = String(yearRate(state.year));
  $('#goalInput').value = yearGoal(state.year) ? fmtPlain(yearGoal(state.year)) : '';
  renderYearLabel();
  stampCurrentYear();

  try {
    await seedFromFolder();
    backfillLegacyTagLinks();
  } catch (e) {
    console.warn('assets init failed', e);
  }

  route();
})();