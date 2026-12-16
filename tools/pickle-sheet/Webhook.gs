/**
 * 피클 → 앱 DB 웹훅 (Apps Script 웹 앱)
 *
 * 피클이 POST로 보낸 매출·판매량·가계부를 앱과 같은 형식으로
 * Firebase Firestore(vietnam-app-7efde)에 저장하고, '피클입력' 탭에 기록을 남겨요.
 *   매출   → reports/{날짜}          같은 날짜는 덮어써요 (하루 1개)
 *   판매량 → est/_sales_{날짜}       같은 날짜는 덮어써요 (하루 1개)
 *   가계부 → ledger/{id}             같은 id는 덮어쓰고, 같은 날짜·같은 금액·비슷한 거래처가
 *                                    이미 있으면 '중복'으로 건너뛰어요 (force:true면 저장)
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
    const items = (Array.isArray(d.items) ? d.items : []).map(i => ({ n: String(i.n || i.name || ''), q: String(i.q == null ? '' : i.q), amt: num_(i.amt) }))
      .filter(i => i.n);
    const id = String(d.id || ('pk_' + date.replace(/-/g, '') + '_' + hash_(vendor + '|' + total))).replace(/\//g, '_');
    const doc = { date: date, month: date.slice(0, 7), vendor: vendor, total: total, cat: cat, source: String(d.source || '피클'),
      items: items, note: String(d.note || ''), by: by, at: at };
    const prev = get_('ledger', id);
    if (!prev && d.force !== true) {
      const dup = sameDay_(date).filter(x => num_(x.total) === total && similar_(x.vendor, vendor))[0];
      if (dup) return { type: '가계부', date: date, id: id, status: 'duplicate', existing: dup.id, existingVendor: dup.vendor };
    }
    if (!dry) set_('ledger', id, doc);
    return { type: '가계부', date: date, id: id, status: prev ? 'updated' : 'saved', total: total };
  }

  throw new Error('type은 매출 / 판매량 / 가계부 중 하나여야 해요');
}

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
  if (sh.getLastRow() === 0) sh.appendRow(['받은 시각', '종류', '날짜', '결과', '앱 DB 문서', '내용(JSON)']);
  const now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  const data = rows.map((r, i) => [now, (r && r.type) || '', (r && r.date) || '', results[i].status + (results[i].error ? ': ' + results[i].error : ''),
    results[i].id || results[i].existing || '', JSON.stringify((r && r.data) || r).slice(0, 45000)]);
  if (data.length) sh.getRange(sh.getLastRow() + 1, 1, data.length, 6).setValues(data);
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/** 편집기에서 실행해 보는 시험용: 실제로 저장하지 않고(dryRun) 결과만 로그에 찍어요. */
function testWebhook() {
  const e = { postData: { contents: JSON.stringify({ token: TOKEN, dryRun: true, rows: [
    { type: '매출', date: '2026-12-15', data: { card: 1000000, cash: 50000, deliv: 200000, etc: 0, note: '시험' } },
    { type: '판매량', date: '2026-12-15', data: { items: { '비엣남 보양쌀국수': 20, '분짜': 5 } } },
    { type: '가계부', date: '2026-12-15', data: { vendor: '쿠팡 · 칠리갈릭', total: 12345, cat: '식자재', items: [{ n: '칠리갈릭 소스', q: '1', amt: 12345 }] } }
  ] }) } };
  Logger.log(doPost(e).getContent());
}
