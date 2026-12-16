/**
 * 피클 → 앱 DB 웹훅 (Apps Script 웹 앱)
 *
 * 피클이 POST로 보낸 매출·판매량·가계부를 앱과 같은 형식으로
 * Firebase Firestore(vietnam-app-7efde)에 저장하고, '피클입력' 탭에 기록을 남겨요.
 *   매출   → reports/{날짜}          같은 날짜는 덮어써요 (하루 1개)
 *   판매량 → est/_sales_{날짜}       같은 날짜는 덮어써요 (하루 1개)
 *   가계부 → ledger/{id}             같은 id는 덮어쓰고, 같은 날짜·같은 금액·비슷한 거래처가
 *                                    이미 있으면 '중복'으로 건너뛰어요 (force:true면 저장)
 *   가계부 품목줄 → 재고: 앱은 가계부 품목 이름을 재고표(발주표) 품목과 맞춰 입고량을 자동으로 더해요.
 *                 웹훅은 품목마다 어느 재고 품목에 몇 개가 더해지는지(또는 못 맞췄는지) 결과로 알려줘요.
 *                 stockName을 주면 그 재고 품목으로 확실히 잡혀요.
 *   가계부 품목줄 → 재료 단가(est/_prices): size(총 g·ml·개)를 주면 금액÷size로 단가를 갱신해요.
 *                 이전 단가의 절반 미만·두 배 초과면 바꾸지 않고 price_check로 알려줘요 (priceForce:true면 바꿈).
 *   GET ?token=…  → 앱의 재고 품목·재료 단가 이름 목록 (피클이 이름 맞출 때 씀)
 * Code.gs의 PROJECT, BASE, list_, val_, fields_, num_ 를 같이 써요 (같은 프로젝트에 있어야 해요).
 */

const TOKEN = '여기에-아무도-모를-긴-문자열';   // 바꾸고 저장 → 새 버전 배포
const CATS = ['식자재', '소모품', '주류·음료', '배달·수수료', '공과금·임대료', '인건비', '기타'];

function doPost(e) {
  let body;
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
  catch (err) { return out_({ ok: false, error: 'JSON 형식 오류' }); }
  if (!TOKEN || TOKEN.indexOf('여기에') === 0 || body.token !== TOKEN) return out_({ ok: false, error: 'bad token' });

  const rows = Array.isArray(body.rows) ? body.rows : [body];
  const dry = body.dryRun === true;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const results = rows.map(r => {
      try { return handle_(r, dry); }
      catch (err) { return { type: r && r.type, date: r && r.date, status: 'error', error: String(err.message || err) }; }
    });
    if (!dry) log_(rows, results);
    return out_({ ok: results.every(x => x.status !== 'error'), dryRun: dry, results: results });
  } finally { lock.releaseLock(); }
}

function handle_(r, dry) {
  const type = String(r.type || '').trim();
  const date = String(r.date || '').trim();
  const d = r.data || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date는 YYYY-MM-DD 형식이어야 해요');
  const by = '피클';
  const at = Date.now();

  if (type === '매출' || type === 'sales_total' || type === 'report') {
    const doc = { date: date, month: date.slice(0, 7), card: num_(d.card), cash: num_(d.cash), deliv: num_(d.deliv), etc: num_(d.etc),
      note: String(d.note || ''), by: by, at: at };
    doc.total = d.total != null ? num_(d.total) : doc.card + doc.cash + doc.deliv + doc.etc;
    if (!doc.total) throw new Error('매출 금액이 0이에요');
    const prev = get_('reports', date);
    if (!dry) set_('reports', date, doc);
    return { type: '매출', date: date, id: date, status: prev ? 'updated' : 'saved', before: prev ? num_(prev.total) : null, total: doc.total };
  }

  if (type === '판매량' || type === 'menu_sales') {
    const src = d.items || d;
    const items = {};
    Object.keys(src).forEach(k => { const q = num_(src[k]); if (k && q) items[String(k).trim()] = q; });
    if (!Object.keys(items).length) throw new Error('판매 메뉴가 없어요');
    const id = '_sales_' + date;
    const prev = get_('est', id);
    if (!dry) set_('est', id, { date: date, items: items, at: at, by: by });
    return { type: '판매량', date: date, id: id, status: prev ? 'updated' : 'saved', menus: Object.keys(items).length };
  }

  if (type === '가계부' || type === 'ledger') {
    const total = num_(d.total);
    const vendor = String(d.vendor || '').trim();
    if (!vendor || !total) throw new Error('가계부는 vendor(거래처)와 total(금액)이 필요해요');
    const cat = CATS.indexOf(d.cat) >= 0 ? d.cat : '기타';
    const raw = Array.isArray(d.items) ? d.items : [];
    const items = raw.map(i => {
      const n0 = String(i.n || i.name || '').trim();
      const sn = String(i.stockName || '').trim();
      return { n: sn && nrmV_(sn) !== nrmV_(n0) ? sn + ' (' + n0 + ')' : n0, q: String(i.q == null ? '' : i.q), amt: num_(i.amt) };
    }).filter(i => i.n);
    const id = String(d.id || ('pk_' + date.replace(/-/g, '') + '_' + hash_(vendor + '|' + total))).replace(/\//g, '_');
    const doc = { date: date, month: date.slice(0, 7), vendor: vendor, total: total, cat: cat, source: String(d.source || '피클'),
      items: items, note: String(d.note || ''), by: by, at: at };
    const prev = get_('ledger', id);
    if (!prev && d.force !== true) {
      const dup = sameDay_(date).filter(x => num_(x.total) === total && similar_(x.vendor, vendor))[0];
      if (dup) return { type: '가계부', date: date, id: id, status: 'duplicate', existing: dup.id, existingVendor: dup.vendor };
    }
    const sum = items.reduce((a, i) => a + i.amt, 0);
    if (!dry) set_('ledger', id, doc);
    const ctx = appCtx_();
    const stock = items.map(i => stockOf_(ctx, i));
    const prices = priceUpdates_(ctx, raw, date, vendor, dry);
    return { type: '가계부', date: date, id: id, status: prev ? 'updated' : 'saved', total: total,
      itemsSum: sum, sumMatches: !items.length || sum === total, stock: stock, prices: prices };
  }

  throw new Error('type은 매출 / 판매량 / 가계부 중 하나여야 해요');
}

// ---- 앱 품목 이름 목록 (GET) ----
function doGet(e) {
  if (!TOKEN || TOKEN.indexOf('여기에') === 0 || !e || !e.parameter || e.parameter.token !== TOKEN) return out_({ ok: false, error: 'bad token' });
  const c = appCtx_();
  return out_({ ok: true,
    stockItems: c.orders.map(o => ({ name: o.name, unit: o.unit || '' })),
    estimateItems: c.est.map(x => ({ name: x.name, unit: x.unit || '', match: x.match || [] })),
    prices: Object.keys(c.prices).sort().map(k => ({ name: k, per: c.prices[k].per, u: c.prices[k].u })) });
}

// ---- 재고 매칭 (앱 index.html의 ledOrd·ordQty·estParse와 같은 규칙) ----
let CTX_ = null;
function appCtx_() {
  if (CTX_) return CTX_;
  const est = list_('est');
  const P = (est.filter(d => d.id === '_prices')[0] || { data: {} }).data;
  CTX_ = { orders: list_('orders').map(d => Object.assign({ id: d.id }, d.data)),
    est: est.filter(d => d.id.charAt(0) !== '_').map(d => Object.assign({ id: d.id }, d.data)),
    pricesDoc: P, prices: Object.assign({}, P.items || {}) };
  return CTX_;
}
const LED_ALIAS_ = [[/후라이드\s*갈릭|fried\s*garlic|튀긴\s*마늘|toi\s*phi/i, 'i032'], [/식용유|대두유|콩기름/, 'i065'], [/깐풍기/, 'i092']];
function lcs_(a, b) { let m = 0; for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) { let k = 0; while (a[i + k] && a[i + k] === b[j + k]) k++; if (k > m) m = k; } return m; }
function ledOrd_(orders, n) {
  const al = LED_ALIAS_.filter(a => a[0].test(String(n || '')))[0];
  if (al) { const o = orders.filter(z => z.id === al[1])[0]; if (o) return o; }
  const n0 = String(n || '').replace(/\s/g, ''); n = n0.replace(/\(.*?\)/g, '') || n0; if (n.length < 2) return null;
  const nm = o => String(o.name || '').replace(/\(.*?\)/g, '').replace(/\s/g, '');
  const ex = orders.filter(o => nm(o) === n); if (ex.length === 1) return ex[0];
  const c = orders.filter(o => { const a = nm(o); return a.length >= 2 && (n.indexOf(a) >= 0 || a.indexOf(n) >= 0); });
  if (c.length === 1) return c[0]; if (c.length > 1) return null;
  const h = n.replace(/[^가-힣]/g, ''); let best = 0, hit = [];
  orders.forEach(o => { const a = nm(o).replace(/[^가-힣]/g, ''); if (a.length < 2) return; const l = lcs_(h, a); if (l < 2 || l / a.length < .6) return;
    if (l > best) { best = l; hit = [o]; } else if (l === best) hit.push(o); });
  return hit.length === 1 ? hit[0] : null;
}
function ordQty_(o, q) {
  const s = String(q || '').replace(/,/g, ''); const m = s.match(/-?[\d.]+/); if (!m) return 1; const n = +m[0];
  const kg = /\d\s*(kg|k(?![a-z]))/i.test(s), g = /\d\s*g(?![a-z])/i.test(s) && !kg; const u = String(o.unit || ''); const p = u.match(/([\d.]+)\s*(kg|g)\b/i);
  if ((kg || g) && p) { const per = p[2].toLowerCase() === 'kg' ? +p[1] : p[1] / 1000; return (g ? n / 1000 : n) / per; }
  if ((kg || g) && !/kg|g\b/i.test(u)) { const x = s.match(/[x×*]\s*(\d+)/i) || s.match(/(\d+)\s*(개|봉|팩|통|병|캔|박스|box|b|ea)(?![가-힣a-z])/i); return x ? +x[1] : 1; }
  return n;
}
function estParse_(q, it) {
  const s = String(q || '').replace(/,/g, ''); let m;
  if (it.unit === 'kg') { if ((m = s.match(/(-?[\d.]+)\s*(kg|k(?![a-z]))/i))) return +m[1]; if ((m = s.match(/(-?[\d.]+)\s*g(?![a-z])/i))) return m[1] / 1000; }
  else { if ((m = s.match(/(-?[\d.]+)\s*(개|마리|캔|알|ea)/i))) return +m[1]; if (it.ml && (m = s.match(/(-?[\d.]+)\s*(ml|l)(?![a-z])/i))) return m[1] * (m[2].toLowerCase() === 'l' ? 1000 : 1) / it.ml; }
  m = s.match(/-?[\d.]+/); return (m ? +m[0] : 1) * (Number(it.box) || 1);
}
function round_(x) { return Math.round(x * 100) / 100; }
function stockOf_(ctx, i) {
  const r = { n: i.n };
  const o = ledOrd_(ctx.orders, i.n);
  if (o) r.stock = { item: o.name, add: round_(ordQty_(o, i.q)), unit: o.unit || '' };
  const e = ctx.est.filter(x => (x.match || []).filter(Boolean).some(k => String(i.n).indexOf(k) >= 0));
  if (e.length) r.estimate = e.map(x => ({ item: x.name, add: round_(estParse_(i.q, x)), unit: x.unit || '' }));
  if (!o && !e.length) r.stock = 'unmatched';
  return r;
}

// ---- 재료 단가 ----
function priceKey_(prices, name) {
  const k = nrmP_(name); if (k.length < 2) return null;
  const keys = Object.keys(prices);
  const ex = keys.filter(m => nrmP_(m) === k); if (ex.length === 1) return ex[0];
  const c = keys.filter(m => { const b = nrmP_(m); return b.length >= 2 && (k.indexOf(b) >= 0 || b.indexOf(k) >= 0); });
  return c.length === 1 ? c[0] : null;
}
function nrmP_(x) { return String(x || '').replace(/\(.*?\)|\[.*?\]/g, '').replace(/\s/g, ''); }
function priceUpdates_(ctx, raw, date, vendor, dry) {
  const out = [], add = {};
  raw.forEach(i => {
    const sz = i.size || null; const amt = num_(i.amt); const n = String(i.n || i.name || '');
    if (!sz || !amt) return;
    const total = num_(sz.total), u = String(sz.u || '').toLowerCase();
    if (!total || ['g', 'ml', '개'].indexOf(u) < 0) { out.push({ n: n, status: 'error', error: 'size는 {"total":숫자,"u":"g|ml|개"}' }); return; }
    const key = String(i.priceName || '').trim() || priceKey_(ctx.prices, i.stockName || n) || priceKey_(ctx.prices, n);
    if (!key) { out.push({ n: n, status: 'price_unmatched', per: round4_(amt / total), u: u, hint: 'priceName에 GET 목록의 이름을 넣어 다시 보내면 갱신돼요' }); return; }
    const per = round4_(amt / total), old = ctx.prices[key];
    if (old && String(old.u || '').toLowerCase() !== u && Number(old.per) > 0) { out.push({ n: n, priceName: key, status: 'price_check', reason: '단위 다름', old: old, per: per, u: u }); return; }
    if (old && Number(old.per) > 0 && (per < old.per / 2 || per > old.per * 2) && i.priceForce !== true) { out.push({ n: n, priceName: key, status: 'price_check', reason: '이전 단가와 2배 넘게 차이', old: old.per, per: per, u: u }); return; }
    add[key] = { per: per, u: u, src: '피클 ' + date + ' ' + vendor, at: Date.now() };
    out.push({ n: n, priceName: key, status: old ? (old.per === per ? 'same' : 'updated') : 'new', old: old ? old.per : null, per: per, u: u });
  });
  if (Object.keys(add).length && !dry) {
    const items = Object.assign({}, ctx.prices, add);
    const doc = Object.assign({}, ctx.pricesDoc, { items: items, at: Date.now() });
    set_('est', '_prices', doc);
    ctx.prices = items; ctx.pricesDoc = doc;
  }
  return out;
}
function round4_(x) { return Math.round(x * 10000) / 10000; }

// ---- Firestore 쓰기·읽기 ----
function req_(method, url, payload) {
  const o = { method: method, muteHttpExceptions: true, contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Goog-User-Project': PROJECT } };
  if (payload) o.payload = JSON.stringify(payload);
  return UrlFetchApp.fetch(url, o);
}

function get_(col, id) {
  const res = req_('get', BASE + col + '/' + encodeURIComponent(id));
  if (res.getResponseCode() === 404) return null;
  if (res.getResponseCode() !== 200) throw new Error(col + ' 읽기 실패 ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
  return fields_(JSON.parse(res.getContentText()).fields || {});
}

function set_(col, id, obj) {
  const res = req_('patch', BASE + col + '/' + encodeURIComponent(id), { fields: enc_(obj).mapValue.fields });
  if (res.getResponseCode() !== 200) throw new Error(col + ' 저장 실패 ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
}

function sameDay_(date) {
  const q = { structuredQuery: { from: [{ collectionId: 'ledger' }],
    where: { fieldFilter: { field: { fieldPath: 'date' }, op: 'EQUAL', value: { stringValue: date } } } } };
  const res = req_('post', BASE.replace(/\/$/, '') + ':runQuery', q);
  if (res.getResponseCode() !== 200) throw new Error('가계부 중복 확인 실패 ' + res.getResponseCode());
  return JSON.parse(res.getContentText()).filter(x => x.document)
    .map(x => Object.assign({ id: x.document.name.split('/').pop() }, fields_(x.document.fields || {})));
}

function enc_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc_) } };
  const f = {};
  Object.keys(v).forEach(k => { f[k] = enc_(v[k]); });
  return { mapValue: { fields: f } };
}

// ---- 도우미 ----
function nrmV_(s) { return String(s || '').replace(/\(.*?\)|쿠팡|·|\s|주식회사|\(주\)/g, '').toLowerCase(); }
function similar_(a, b) { const x = nrmV_(a), y = nrmV_(b); return !x || !y || x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0; }
function hash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8)
    .slice(0, 4).map(b => ('0' + (b & 255).toString(16)).slice(-2)).join('');
}

function log_(rows, results) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('피클입력') || SpreadsheetApp.getActiveSpreadsheet().insertSheet('피클입력');
  sh.getRange(1, 1, 1, 7).setValues([['받은 시각', '종류', '날짜', '결과', '앱 DB 문서', '재고·단가', '내용(JSON)']]);
  const now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  const data = rows.map((r, i) => [now, (r && r.type) || '', (r && r.date) || '', results[i].status + (results[i].error ? ': ' + results[i].error : ''),
    results[i].id || results[i].existing || '', summary_(results[i]), JSON.stringify((r && r.data) || r).slice(0, 45000)]);
  if (data.length) sh.getRange(sh.getLastRow() + 1, 1, data.length, 7).setValues(data);
}
function summary_(r) {
  const a = [];
  (r.stock || []).forEach(x => { if (x.stock === 'unmatched') a.push('재고X ' + x.n); else if (x.stock) a.push(x.stock.item + ' +' + x.stock.add); });
  (r.prices || []).forEach(p => a.push('단가 ' + (p.priceName || p.n) + ' ' + p.status + (p.per != null ? ' ' + p.per + '/' + p.u : '')));
  return a.join(' / ').slice(0, 5000);
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/** 편집기에서 실행해 보는 시험용: 실제로 저장하지 않고(dryRun) 결과만 로그에 찍어요. */
function testWebhook() {
  const e = { postData: { contents: JSON.stringify({ token: TOKEN, dryRun: true, rows: [
    { type: '매출', date: '2026-12-15', data: { card: 1000000, cash: 50000, deliv: 200000, etc: 0, note: '시험' } },
    { type: '판매량', date: '2026-12-15', data: { items: { '비엣남 보양쌀국수': 20, '분짜': 5 } } },
    { type: '가계부', date: '2026-12-15', data: { vendor: '쿠팡 · 칠리갈릭', total: 12345, cat: '식자재', items: [{ n: '미담채 칠리갈릭소스 2.1kg×8', q: '1', amt: 12345, size: { total: 16800, u: 'g' } }] } }
  ] }) } };
  Logger.log(doPost(e).getContent());
}
