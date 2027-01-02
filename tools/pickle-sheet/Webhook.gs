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
 *   GET ?token=…&what=calib → 예상 재고 품목별 보정률·최근 실사·오차 (앱 '맞는지 점검'과 같은 계산)
 *   보정 → est/{id}.factor 만 바꿈 (실사 1번당 1번, ±15%, 같은 방향 2번 연속 틀린 품목만), 기록 est/_calibLog
 *   보정되돌리기 → 피클이 마지막으로 바꾼 값을 이전 값으로
 *   GET ?token=…&what=ledger&from=&to= → 가계부 목록 (id·입력자, 같은 날 같은 금액 중복 후보)
 *   가계부삭제 → 피클이 넣은 가계부만 지움, 원본은 ledgerTrash에 보관, 그 내역이 바꾼 단가도 이전 값으로
 *   가계부복원 → 지운 가계부를 되살리고 단가도 다시 적용 (GET what=trash 로 삭제 기록 보기)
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
  if (!/^보정|^calib|^가계부삭제|^가계부복원|^ledger_/.test(type) && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date는 YYYY-MM-DD 형식이어야 해요');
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
    const prices = priceUpdates_(ctx, raw, date, vendor, dry, id);
    return { type: '가계부', date: date, id: id, status: prev ? 'updated' : 'saved', total: total,
      itemsSum: sum, sumMatches: !items.length || sum === total, stock: stock, prices: prices };
  }

  if (type === '보정' || type === 'calib') return calib_(r, dry);
  if (type === '보정되돌리기' || type === 'calib_undo') return calibUndo_(r, dry);
  if (type === '가계부삭제' || type === 'ledger_delete') return ledDelete_(r, dry);
  if (type === '가계부복원' || type === 'ledger_restore') return ledRestore_(r, dry);

  throw new Error('type은 매출 / 판매량 / 가계부 / 가계부삭제 / 가계부복원 / 보정 / 보정되돌리기 중 하나여야 해요');
}

// ---- 앱 품목 이름 목록 (GET) ----
function doGet(e) {
  if (!TOKEN || TOKEN.indexOf('여기에') === 0 || !e || !e.parameter || e.parameter.token !== TOKEN) return out_({ ok: false, error: 'bad token' });
  if (e.parameter.what === 'calib') return out_(calibInfo_());
  if (e.parameter.what === 'ledger') return out_(ledList_(e.parameter.from, e.parameter.to));
  if (e.parameter.what === 'trash') return out_({ ok: true, trash: trashList_() });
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
    pricesDoc: P, prices: Object.assign({}, P.items || {}), estIds: est.map(d => d.id) };
  return CTX_;
}
const LED_ALIAS_ = [[/후라이드\s*갈릭|fried\s*garlic|튀긴\s*마늘|toi\s*phi/i, 'i032'], [/식용유|대두유|콩기름/, 'i065'], [/깐풍기/, 'i092'], [/^(?!.*(?:아롱|사태|스지)).*(?:차돌\s*양지|KILCOY)/i, 'i084b']];
function lcs_(a, b) { let m = 0; for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) { let k = 0; while (a[i + k] && a[i + k] === b[j + k]) k++; if (k > m) m = k; } return m; }
const NOT_STOCK_ = /김밥말이|젓가락|에스지/;   // 앱 index.html NOT_STOCK과 같게
// 카스 0.0(무알콜 330ml)은 일반 카스와 따로 (앱 CASS0·drinkQty와 같게)
const CASS0_ = /^(?!.*(?:물티슈|티슈|소독|세정|가글)).*(?:무\s*알[콜코]|논\s*알[콜코]|(?:^|[^\d.,])0\.0(?![\d]|\s*(?:kg|g|l|ml)(?![a-z]))|카스[^\d]{0,6}330)/i;
const DRINK_BOX_ = { d01: 24, d02: 24, d03: 24, d04: 24, d05: 24, d06: 24, d07: 24, d08: 20, d09: 20, d10: 20, d11: 20 };   // 1박스 = 몇 병·캔
function drinkQty_(q, box) {
  const s = String(q || '').replace(/,/g, '').replace(/[\d.]+\s*(?:ml|l|cc)(?![a-z])/gi, ' ');
  const c = s.match(/(-?[\d.]+)\s*(?:개|캔|병|ea|btl?)(?![a-z])/i), b = s.match(/(-?[\d.]+)\s*(?:박스|상자|짝|box)/i);
  if (c) return b && +b[1] > 1 && +c[1] === box ? b[1] * box : +c[1];
  if (b) return b[1] * box;
  const m = s.match(/-?[\d.]+/); const n = m ? +m[0] : 1; return Math.abs(n) >= box ? n : n * box;
}
// 차돌양지(KILCOY·호주산). 앱 BRIS·brisQty와 같게. KILCOY는 상표라 아롱사태·스지가 같이 적힌 줄은 빼요
const BRIS_ = /^(?!.*(?:아롱|사태|스지)).*(?:차돌\s*양지|KILCOY)/i;
function isBris_(x) { return /차돌\s*양지/.test(String(x.name || '')); }
function brisQty_(q, n, box) {   // 박스 무게가 매번 달라서 수량 칸에 kg가 없으면 품목명의 kg를 봐요
  q = String(q == null ? '' : q).replace(/,/g, '');
  const w = x => { const m = String(x || '').replace(/,/g, '').match(/(-?[\d.]+)\s*(kg|k(?![a-z])|g(?![a-z]))\s*(?:[x×*]\s*(\d+)(?![\d.]))?/i); return m ? m[1] * (/^k/i.test(m[2]) ? 1 : .001) * (m[3] ? +m[3] : 1) : null; };
  const a = w(q); if (a != null) return a;
  const m = q.match(/-?[\d.]+/), c = m ? +m[0] : 1, b = w(n);
  if (b != null) return Math.abs(c - b) < .01 || c % 1 || Math.abs(c) >= 5 ? c : c * b;
  return /박스|상자|box/i.test(q) || (!(c % 1) && Math.abs(c) < 5) ? c * (Number(box) || 1) : c;
}
function estHit_(x, n) {   // 예상 재고 품목 x가 가계부 품목명 n과 맞는지
  const kw = (x.match || []).filter(Boolean).some(k => n.indexOf(k) >= 0);
  return isBris_(x) ? BRIS_.test(n) || (kw && !/아롱|사태|스지/.test(n)) : !BRIS_.test(n) && kw;
}
function ledOrd_(orders, n) {
  if (NOT_STOCK_.test(String(n || ''))) return null;
  const c0 = o => CASS0_.test(String(o.name || ''));
  if (CASS0_.test(String(n || ''))) return orders.filter(c0)[0] || null;
  orders = orders.filter(o => !c0(o));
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
// 타이거새우 15미 → 마리. 명세서 1박스 = 10kg(150마리), 작은박스 = 1kg(15마리). 앱 shrimpQty와 같게
function shrimpQty_(q) {
  const s = String(q || '').replace(/,/g, ''); let m;
  if ((m = s.match(/(-?[\d.]+)\s*마리/))) return +m[1];
  if ((m = s.match(/(-?[\d.]+)\s*작은\s*박스/) || s.match(/작은\s*박스\s*(-?[\d.]+)/))) return m[1] * 15;
  if ((m = s.match(/(-?[\d.]+)\s*(?:개|ea)/i))) return +m[1];
  const b = s.match(/(-?[\d.]+)\s*(?:큰\s*)?(?:박스|box)/i), k = s.match(/(-?[\d.]+)\s*(kg|k(?![a-z])|g(?![a-z]))\s*(?:[x×*]\s*(\d+))?/i);
  if (k) { const kg = k[1] * (/^k/i.test(k[2]) ? 1 : .001) * (k[3] ? +k[3] : 1); return b && Math.abs(b[1]) > 1 && kg === 10 ? b[1] * 150 : kg * 15 * (b && b[1] < 0 && kg > 0 ? -1 : 1); }
  m = s.match(/-?[\d.]+/); return (m ? +m[0] : 1) * 150;
}
function ordQty_(o, q, n0) {
  if (o.id === 'i085') return shrimpQty_(q) / (/작은\s*박스|15\s*(?:미|마리)/.test(String(o.unit || '')) ? 15 : 1);
  if (isBris_(o)) return brisQty_(q, n0, 20);
  const bx = DRINK_BOX_[o.id], un = String(o.unit || '').replace(/\(.*\)/, '').trim();
  if (bx && /^(개|캔|병|박스)$/.test(un)) return drinkQty_(q, bx) / (un === '박스' ? bx : 1);
  const s = String(q || '').replace(/,/g, ''); const m = s.match(/-?[\d.]+/); if (!m) return 1; const n = +m[0];
  const kg = /\d\s*(kg|k(?![a-z]))/i.test(s), g = /\d\s*g(?![a-z])/i.test(s) && !kg; const u = String(o.unit || ''); const p = u.match(/([\d.]+)\s*(kg|g)\b/i);
  if ((kg || g) && p) { const per = p[2].toLowerCase() === 'kg' ? +p[1] : p[1] / 1000; return (g ? n / 1000 : n) / per; }
  if ((kg || g) && !/kg|g\b/i.test(u)) { const x = s.match(/[x×*]\s*(\d+)/i) || s.match(/(\d+)\s*(개|봉|팩|통|병|캔|박스|box|b|ea)(?![가-힣a-z])/i); return x ? +x[1] : 1; }
  return n;
}
function estParse_(q, it) {
  if (it.id === 'e05' && it.unit !== 'kg') return shrimpQty_(q);
  if (/^ed\d\d$/.test(it.id) && Number(it.box) > 1) return drinkQty_(q, Number(it.box));
  const s = String(q || '').replace(/,/g, ''); let m;
  if (it.unit === 'kg') { if ((m = s.match(/(-?[\d.]+)\s*(kg|k(?![a-z]))/i))) return +m[1]; if ((m = s.match(/(-?[\d.]+)\s*g(?![a-z])/i))) return m[1] / 1000; }
  else { if ((m = s.match(/(-?[\d.]+)\s*(개|마리|캔|알|ea)/i))) return +m[1]; if (it.ml && (m = s.match(/(-?[\d.]+)\s*(ml|l)(?![a-z])/i))) return m[1] * (m[2].toLowerCase() === 'l' ? 1000 : 1) / it.ml; }
  m = s.match(/-?[\d.]+/); return (m ? +m[0] : 1) * (Number(it.box) || 1);
}
function round_(x) { return Math.round(x * 100) / 100; }
function stockOf_(ctx, i) {
  const r = { n: i.n };
  const o = ledOrd_(ctx.orders, i.n);
  if (o) r.stock = { item: o.name, add: round_(ordQty_(o, i.q, i.n)), unit: o.unit || '' };
  const e = NOT_STOCK_.test(String(i.n)) ? [] : ctx.est.filter(x => CASS0_.test(String(i.n)) ? x.id === 'ed11' : x.id !== 'ed11' && estHit_(x, String(i.n)));
  if (e.length) r.estimate = e.map(x => ({ item: x.name, add: round_(isBris_(x) ? brisQty_(i.q, i.n, x.box) : estParse_(i.q, x)), unit: x.unit || '' }));
  if (!o && !e.length) r.stock = 'unmatched';
  return r;
}

// ---- 재료 단가 ----
function priceKey_(prices, name) {
  const k = nrmP_(name); if (k.length < 2) return null;
  const keys = Object.keys(prices).filter(m => CASS0_.test(m) === CASS0_.test(String(name || '')));   // 카스 0.0 단가와 일반 카스 단가를 섞지 않아요
  if (CASS0_.test(String(name || '')) && keys.length === 1) return keys[0];
  if (BRIS_.test(String(name || ''))) { const b = keys.filter(m => /차돌\s*양지/.test(m)); if (b.length === 1) return b[0]; }
  const ex = keys.filter(m => nrmP_(m) === k); if (ex.length === 1) return ex[0];
  const c = keys.filter(m => { const b = nrmP_(m); return b.length >= 2 && (k.indexOf(b) >= 0 || b.indexOf(k) >= 0); });
  return c.length === 1 ? c[0] : null;
}
function nrmP_(x) { return String(x || '').replace(/\(.*?\)|\[.*?\]/g, '').replace(/\s/g, ''); }
function priceUpdates_(ctx, raw, date, vendor, dry, ledId) {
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
    add[key] = { per: per, u: u, src: '피클 ' + date + ' ' + vendor, at: Date.now(), led: ledId, prev: old ? { per: old.per, u: old.u || '' } : null };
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

// ---- 예상 재고 보정률 (est/{id}.factor) ----
// 앱 계산: 예상 남은 양 = 마지막 실사 + 그 뒤 매입(가계부) − 판매량×메뉴별 사용량×보정률 − 만든 소스·육수
// 실사 때 앱이 보정률을 스스로 25~50% 옮겨요. 피클은 실사 1번당 1번, 15% 안에서, 같은 방향으로 2번 연속 틀린 품목만 더 옮겨요.
const CALIB_CAP = 0.15, CALIB_MIN_ERR = 0.2;
function errOf_(x) { return Math.abs(x.est - x.qty) / Math.max(Number(x.used) || 0, Number(x.qty) || 0, .001); }
function biasOf_(x) { return (x.est - x.qty) / Math.max(Number(x.used) || 0, Number(x.qty) || 0, .001); }
function calibLog_() { const d = get_('est', '_calibLog'); return (d && d.log) || []; }
function calibRow_(it, log) {
  const h = (it.hist || []).filter(x => x.est != null && x.qty != null);
  const r = { id: it.id, name: it.name, unit: it.unit || '', factor: Number(it.factor) || 1, perDay: Number(it.perDay) || 0, counts: h.length };
  if (it.base) { r.lastCount = { date: it.base.date, qty: it.base.qty }; r.daysSinceCount = Math.round((Date.now() - (it.base.at || 0)) / 864e5 * 10) / 10; }
  if (h.length) {
    const h3 = h.slice(0, 3);
    r.err = Math.round(h3.reduce((a, x) => a + errOf_(x), 0) / h3.length * 1000) / 1000;   // '맞는지 점검' 화면과 같은 계산 (최근 실사 3번 평균)
    r.recent = h3.map(x => ({ date: x.date, counted: x.qty, appExpected: x.est, usedReal: x.used, factorAfter: x.factor,
      err: Math.round(errOf_(x) * 1000) / 1000, bias: Math.round(biasOf_(x) * 1000) / 1000 }));
  }
  const mine = log.filter(l => l.id === it.id && !l.undone && it.base && l.baseAt === it.base.at)[0];
  if (mine) r.pickleAdjustedThisCount = { at: mine.at, old: mine.old, new: mine.new };
  r.canAdjust = calibCheck_(it, log).ok;
  return r;
}
function calibCheck_(it, log) {
  const h = (it.hist || []).filter(x => x.est != null && x.qty != null);
  if (!it.base || h.length < 2) return { ok: false, why: '실사 기록이 2번 이상 있어야 해요' };
  if (log.some(l => l.id === it.id && !l.undone && l.baseAt === it.base.at)) return { ok: false, why: '이번 실사 뒤에 이미 한 번 조절했어요. 다음 실사까지 기다려요' };
  const h3 = h.slice(0, 3); const e = h3.reduce((a, x) => a + errOf_(x), 0) / h3.length;
  if (e < CALIB_MIN_ERR) return { ok: false, why: '오차 ' + Math.round(e * 100) + '%라 조절할 필요 없어요 (20% 이상일 때만)' };
  const b0 = biasOf_(h[0]), b1 = biasOf_(h[1]);
  if (b0 * b1 <= 0) return { ok: false, why: '최근 실사 2번이 서로 반대 방향으로 틀렸어요. 보정률보다 입력 누락(판매·명세서·단위)을 먼저 봐요' };
  return { ok: true, dir: b0 > 0 ? 1 : -1, err: e };
}
function calibInfo_() {
  const c = appCtx_(); const log = calibLog_();
  const sales = new Set(list_ids_('est').filter(id => id.indexOf('_sales_') === 0).map(id => id.slice(7)));
  const miss = [];
  for (let i = 1; i <= 14; i++) { const k = Utilities.formatDate(new Date(Date.now() - i * 864e5), 'Asia/Seoul', 'yyyy-MM-dd'); if (!sales.has(k)) miss.push(k); }
  return { ok: true, note: 'bias>0: 앱 예상보다 실제로 더 씀 → 보정률 올림. bias<0: 덜 씀 → 내림. err는 맞는지 점검 화면과 같은 값',
    rules: { capPerChange: CALIB_CAP, minErr: CALIB_MIN_ERR, range: [0.2, 5], oncePerCount: true },
    missingSalesDays: miss.reverse(),
    items: c.est.slice().sort((a, b) => (a.order == null ? 99 : a.order) - (b.order == null ? 99 : b.order)).map(it => calibRow_(it, log)),
    recentLog: log.slice(0, 20) };
}
function list_ids_(col) { return (CTX_ && CTX_.estIds && col === 'est') ? CTX_.estIds : list_(col).map(d => d.id); }
function findEst_(c, d) {
  const id = String(d.id || '').trim(), nm = String(d.name || '').trim();
  return c.est.filter(x => x.id === id)[0] || c.est.filter(x => nm && nrmP_(x.name) === nrmP_(nm))[0] || null;
}
function calib_(r, dry) {
  const d = r.data || {}; const c = appCtx_(); const it = findEst_(c, d);
  if (!it) throw new Error('예상 재고 품목을 못 찾았어요 (GET what=calib 목록의 id를 써요)');
  const reason = String(d.reason || '').trim(); if (!reason) throw new Error('reason(왜 바꾸는지)이 필요해요');
  if (!it.base || String(d.basedOn || '') !== String(it.base.date)) return { type: '보정', id: it.id, name: it.name, status: 'stale', why: '그 사이 새 실사가 있었어요. GET what=calib로 다시 보고 basedOn에 lastCount.date를 넣어요', lastCount: it.base ? it.base.date : null };
  const log = calibLog_(); const chk = calibCheck_(it, log);
  if (!chk.ok) return { type: '보정', id: it.id, name: it.name, status: 'rejected', why: chk.why };
  const old = Number(it.factor) || 1; let want = Number(d.factor);
  if (!(want > 0)) throw new Error('factor(새 보정률)는 0보다 큰 숫자여야 해요');
  if ((want - old) * chk.dir <= 0) return { type: '보정', id: it.id, name: it.name, status: 'rejected', why: chk.dir > 0 ? '실제로 더 쓰고 있어서 올리는 쪽만 돼요' : '실제로 덜 쓰고 있어서 내리는 쪽만 돼요', old: old };
  let nf = Math.min(old * (1 + CALIB_CAP), Math.max(old * (1 - CALIB_CAP), want)); nf = Math.min(5, Math.max(0.2, nf)); nf = Math.round(nf * 1000) / 1000;
  const entry = { at: Date.now(), id: it.id, name: it.name, old: old, new: nf, asked: want, reason: reason, basedOn: it.base.date, baseAt: it.base.at, err: Math.round(chk.err * 1000) / 1000, by: '피클' };
  if (!dry) {
    patch_('est', it.id, { factor: nf });
    set_('est', '_calibLog', { at: entry.at, log: [entry].concat(log).slice(0, 200) });
    it.factor = nf;
  }
  return { type: '보정', id: it.id, name: it.name, status: nf !== want ? 'capped' : 'saved', old: old, new: nf, asked: want };
}
function calibUndo_(r, dry) {
  const d = r.data || {}; const c = appCtx_(); const it = findEst_(c, d);
  if (!it) throw new Error('예상 재고 품목을 못 찾았어요');
  const log = calibLog_(); const i = log.findIndex(l => l.id === it.id && !l.undone);
  if (i < 0) return { type: '보정되돌리기', id: it.id, status: 'nothing', why: '피클이 바꾼 기록이 없어요' };
  const l = log[i], cur = Number(it.factor) || 1;
  if (Math.abs(cur - l.new) > 0.0005) return { type: '보정되돌리기', id: it.id, name: it.name, status: 'changed_since', why: '그 뒤 실사로 앱이 보정률을 다시 바꿨어요. 되돌리면 실사 반영이 지워져서 안 해요', now: cur };
  if (!dry) {
    patch_('est', it.id, { factor: l.old });
    log[i] = Object.assign({}, l, { undone: Date.now() });
    set_('est', '_calibLog', { at: Date.now(), log: log });
  }
  return { type: '보정되돌리기', id: it.id, name: it.name, status: 'undone', from: cur, to: l.old };
}

// ---- 가계부 삭제 · 복원 (피클이 넣은 내역만) ----
// 지운 내역은 ledgerTrash/{id}_{시각} 에 원래 내용 그대로 보관 → 가계부복원으로 되살려요.
// 그 내역이 재료 단가를 바꿨으면(이전 값이 기록돼 있을 때) 단가도 이전 값으로 돌리고, 복원하면 다시 적용해요.
// 재고는 앱이 가계부에서 매번 다시 계산해서, 지우면 재고에서도 빠지고 복원하면 다시 더해져요.
function isPickle_(doc) { return String((doc && doc.by) || '').indexOf('피클') === 0; }
function ledList_(from, to) {
  const today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  const f = /^\d{4}-\d{2}-\d{2}$/.test(from || '') ? from : Utilities.formatDate(new Date(Date.now() - 14 * 864e5), 'Asia/Seoul', 'yyyy-MM-dd');
  const t = /^\d{4}-\d{2}-\d{2}$/.test(to || '') ? to : today;
  const q = { structuredQuery: { from: [{ collectionId: 'ledger' }], where: { compositeFilter: { op: 'AND', filters: [
    { fieldFilter: { field: { fieldPath: 'date' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: f } } },
    { fieldFilter: { field: { fieldPath: 'date' }, op: 'LESS_THAN_OR_EQUAL', value: { stringValue: t } } }] } } } };
  const res = req_('post', BASE.replace(/\/$/, '') + ':runQuery', q);
  if (res.getResponseCode() !== 200) throw new Error('가계부 목록 읽기 실패 ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
  const rows = JSON.parse(res.getContentText()).filter(x => x.document)
    .map(x => Object.assign({ id: x.document.name.split('/').pop() }, fields_(x.document.fields || {})))
    .map(x => ({ id: x.id, date: x.date, vendor: x.vendor || '', total: num_(x.total), cat: x.cat || '', source: x.source || '', by: x.by || '',
      byPickle: isPickle_(x), items: (x.items || []).map(i => i.n + (i.q ? ' ' + i.q : '') + (i.amt ? ' ' + i.amt + '원' : '')) }))
    .sort((a, b) => a.date === b.date ? (a.vendor < b.vendor ? -1 : 1) : (a.date < b.date ? 1 : -1));
  // 같은 날·같은 금액이 2건 이상이면 중복 후보로 묶어 줘요
  const g = {}; rows.forEach(x => { const k = x.date + '|' + x.total; (g[k] = g[k] || []).push(x.id); });
  rows.forEach(x => { const k = g[x.date + '|' + x.total]; if (k.length > 1) x.sameDaySameTotal = k.filter(id => id !== x.id); });
  return { ok: true, from: f, to: t, count: rows.length, ledger: rows };
}
function trashList_() {
  return list_('ledgerTrash').map(d => ({ trashId: d.id, id: d.data.id, deletedAt: d.data.deletedAt, reason: d.data.reason, restored: d.data.restored || null,
    date: (d.data.doc || {}).date, vendor: (d.data.doc || {}).vendor, total: num_((d.data.doc || {}).total) }))
    .sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0)).slice(0, 100);
}
function ledDelete_(r, dry) {
  const d = r.data || {}; const id = String(d.id || '').trim();
  if (!id) throw new Error('id(지울 가계부 id)가 필요해요. GET what=ledger 목록의 id를 써요');
  const reason = String(d.reason || '').trim(); if (!reason) throw new Error('reason(왜 지우는지)이 필요해요');
  const doc = get_('ledger', id);
  if (!doc) return { type: '가계부삭제', id: id, status: 'not_found' };
  if (!isPickle_(doc)) return { type: '가계부삭제', id: id, status: 'rejected', why: '피클이 넣은 내역이 아니에요 (입력: ' + (doc.by || '알 수 없음') + '). 앱에서 직접 지워 주세요', vendor: doc.vendor, total: num_(doc.total) };
  // 이 내역이 바꾼 단가 되돌리기
  const ctx = appCtx_(); const P = ctx.prices; const reverted = [], kept = [];
  Object.keys(P).forEach(k => { const v = P[k] || {};
    if (v.led !== id) return;
    if (v.prev && Number(v.prev.per) > 0) reverted.push({ name: k, from: v, to: v.prev }); else kept.push(k); });
  const now = Date.now(); const trashId = id + '_' + now;
  if (!dry) {
    set_('ledgerTrash', trashId, { id: id, doc: doc, deletedAt: now, reason: reason, by: '피클', prices: reverted });
    if (reverted.length) {
      const items = Object.assign({}, P); reverted.forEach(x => { items[x.name] = { per: Number(x.to.per), u: x.to.u || x.from.u || '', src: '피클 삭제로 되돌림 ' + id, at: now }; });
      const pd = Object.assign({}, ctx.pricesDoc, { items: items, at: now }); set_('est', '_prices', pd); ctx.prices = items; ctx.pricesDoc = pd;
    }
    del_('ledger', id);
  }
  return { type: '가계부삭제', id: id, status: 'deleted', trashId: trashId, date: doc.date, vendor: doc.vendor, total: num_(doc.total),
    pricesReverted: reverted.map(x => x.name + ' ' + x.from.per + ' → ' + x.to.per), pricesKept: kept };
}
function ledRestore_(r, dry) {
  const d = r.data || {}; const id = String(d.id || '').trim(); const tid = String(d.trashId || '').trim();
  if (!id && !tid) throw new Error('id 또는 trashId가 필요해요');
  const t = list_('ledgerTrash').filter(x => (tid ? x.id === tid : x.data.id === id) && !x.data.restored).sort((a, b) => (b.data.deletedAt || 0) - (a.data.deletedAt || 0))[0];
  if (!t) return { type: '가계부복원', id: id || tid, status: 'nothing', why: '되돌릴 삭제 기록이 없어요' };
  const lid = t.data.id;
  if (get_('ledger', lid)) return { type: '가계부복원', id: lid, status: 'exists', why: '같은 id 가계부가 이미 있어요' };
  const ctx = appCtx_(); const P = ctx.prices; const re = [], skip = [];
  (t.data.prices || []).forEach(x => { const cur = P[x.name];
    if (cur && Math.abs(Number(cur.per) - Number(x.to.per)) < 1e-9) re.push(x); else skip.push(x.name); });
  if (!dry) {
    set_('ledger', lid, t.data.doc);
    if (re.length) {
      const items = Object.assign({}, P); re.forEach(x => { items[x.name] = x.from; });
      const pd = Object.assign({}, ctx.pricesDoc, { items: items, at: Date.now() }); set_('est', '_prices', pd); ctx.prices = items; ctx.pricesDoc = pd;
    }
    patch_('ledgerTrash', t.id, { restored: Date.now() });
  }
  return { type: '가계부복원', id: lid, status: 'restored', date: t.data.doc.date, vendor: t.data.doc.vendor, total: num_(t.data.doc.total),
    pricesReapplied: re.map(x => x.name), pricesSkipped: skip };
}
function del_(col, id) {
  const res = req_('delete', BASE + col + '/' + encodeURIComponent(id));
  if (res.getResponseCode() !== 200) throw new Error(col + ' 삭제 실패 ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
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

function patch_(col, id, obj) {   // 주어진 칸만 바꿔요 (앱이 같은 문서를 동시에 고쳐도 다른 칸은 안 건드림)
  const mask = Object.keys(obj).map(k => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  const res = req_('patch', BASE + col + '/' + encodeURIComponent(id) + '?' + mask + '&currentDocument.exists=true', { fields: enc_(obj).mapValue.fields });
  if (res.getResponseCode() !== 200) throw new Error(col + ' 저장 실패 ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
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
  if (r.type === '가계부삭제' || r.type === '가계부복원') a.push((r.vendor || '') + ' ' + (r.total || '') + (r.why ? ' (' + r.why + ')' : '') + ((r.pricesReverted || []).length ? ' 단가 되돌림 ' + r.pricesReverted.join(', ') : ''));
  if (r.type === '보정' || r.type === '보정되돌리기') a.push((r.name || r.id || '') + ' ' + (r.new != null ? r.old + ' → ' + r.new : r.to != null ? r.from + ' → ' + r.to : '') + (r.why ? ' (' + r.why + ')' : ''));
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
