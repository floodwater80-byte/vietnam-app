/**
 * 비엣남 본점 앱 → 구글 시트 자동 내보내기 (피클이 읽는 시트)
 *
 * 앱 데이터(Firebase Firestore, 프로젝트 vietnam-app-7efde)를 읽기만 해서
 * 이 시트의 탭(매출, 판매량, 가계부, 메뉴원가, 재료단가)에 매일 새로 채워요.
 * 앱 DB에는 아무것도 쓰지 않아요.
 *
 * 처음 한 번: 위쪽 함수 선택 칸에서 setup 선택 → 실행 → 구글 권한 허용.
 * 그러면 지금 한 번 내보내고, 매일 새벽 5시(한국 시간)에 자동으로 다시 내보내요.
 */

const PROJECT = 'vietnam-app-7efde';
const BASE = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/';

function setup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'exportAll')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('exportAll').timeBased().everyDays(1).atHour(5).inTimezone('Asia/Seoul').create();
  exportAll();
}

function exportAll() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const est = list_('est');
  const estById = {};
  est.forEach(d => { estById[d.id] = d.data; });

  // 1) 매출 (직원 마감 보고 + Claude가 넣은 POS 합계)
  const reports = list_('reports').map(d => d.data).filter(r => r.date)
    .sort((a, b) => a.date < b.date ? 1 : -1);
  write_(ss, '매출', ['날짜', '요일', '총매출', '카드', '현금', '배달', '기타', '메모', '입력자'],
    reports.map(r => [r.date, dow_(r.date), num_(r.total), num_(r.card), num_(r.cash), num_(r.deliv), num_(r.etc), r.note || '', r.by || '']));

  // 2) 메뉴별 판매량 (POS 캡처)
  const sales = [];
  est.filter(d => d.id.indexOf('_sales_') === 0).forEach(d => {
    const date = d.data.date || d.id.slice(7);
    const items = d.data.items || {};
    Object.keys(items).forEach(menu => sales.push([date, dow_(date), menu, num_(items[menu])]));
  });
  sales.sort((a, b) => a[0] === b[0] ? b[3] - a[3] : (a[0] < b[0] ? 1 : -1));
  write_(ss, '판매량', ['날짜', '요일', '메뉴', '수량'], sales);

  // 3) 가계부 (지출)
  const ledger = list_('ledger').map(d => Object.assign({ id: d.id }, d.data)).filter(x => x.date)
    .sort((a, b) => a.date < b.date ? 1 : -1);
  write_(ss, '가계부', ['날짜', '월', '거래처', '분류', '금액', '출처', '품목', '메모', 'ID'],
    ledger.map(x => [x.date, x.month || String(x.date).slice(0, 7), x.vendor || '', x.cat || '', num_(x.total), x.source || '',
      (x.items || []).map(i => i.n + (i.q ? ' ' + i.q : '') + (i.amt ? ' (' + i.amt + '원)' : '')).join(' / '), x.note || '', x.id]));

  // 4) 메뉴 원가 (앱이 계산해 둔 값: 원하님이 앱을 열면 갱신돼요)
  const costs = estById['_costs'] || {};
  const costAt = costs.at ? Utilities.formatDate(new Date(Number(costs.at)), 'Asia/Seoul', 'yyyy-MM-dd HH:mm') : '';
  write_(ss, '메뉴원가', ['메뉴', '판매가', '원가', '원가율', '단가 없는 재료', '앱 계산 시각'],
    (costs.menu || []).map(m => [m.name, num_(m.price), num_(m.cost), Number(m.rate) || 0, (m.miss || []).join(', '), costAt]));
  const mc = ss.getSheetByName('메뉴원가');
  if (mc.getLastRow() > 1) mc.getRange(2, 4, mc.getLastRow() - 1, 1).setNumberFormat('0.0%');

  // 5) 재료 단가
  const px = (estById['_prices'] || {}).items || {};
  write_(ss, '재료단가', ['재료', '단가(원)', '단위', '메모'],
    Object.keys(px).sort().map(n => { const v = px[n] || {}; return [n, Number(v.per) || 0, v.u || '', v.note || v.src || '']; }));

  // 안내 탭
  const now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
  write_(ss, '안내', ['항목', '내용'], [
    ['마지막 갱신', now + ' (한국 시간, 매일 새벽 5시 자동)'],
    ['매출', '날짜별 매출. 총매출 = 카드+현금+배달+기타. 직원 마감 보고 또는 POS 합계'],
    ['판매량', '날짜별 메뉴 판매 수량 (POS 메뉴별 판매 캡처)'],
    ['가계부', '지출 내역. 분류 = 식자재/소모품 등, 금액 단위 원'],
    ['메뉴원가', '메뉴 1개당 재료 원가와 원가율. 단가 없는 재료가 있으면 원가가 실제보다 낮음'],
    ['재료단가', '재료별 단가. 단위 g/ml면 1g·1ml당 원'],
    ['출처', '비엣남 본점 앱 (읽기 전용 내보내기)']
  ]);
}

// ---- 도우미 ----
function list_(col) {
  const out = [];
  let token = '';
  do {
    const url = BASE + col + '?pageSize=300' + (token ? '&pageToken=' + encodeURIComponent(token) : '');
    const res = UrlFetchApp.fetch(url, {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Goog-User-Project': PROJECT },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) throw new Error(col + ' 읽기 실패 (' + res.getResponseCode() + '): ' + res.getContentText().slice(0, 300));
    const j = JSON.parse(res.getContentText());
    (j.documents || []).forEach(d => out.push({ id: d.name.split('/').pop(), data: fields_(d.fields || {}) }));
    token = j.nextPageToken || '';
  } while (token);
  return out;
}

function fields_(f) { const o = {}; Object.keys(f).forEach(k => { o[k] = val_(f[k]); }); return o; }

function val_(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('mapValue' in v) return fields_(v.mapValue.fields || {});
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(val_);
  return '';
}

function write_(ss, name, head, rows) {
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  sh.clearContents();
  const data = [head].concat(rows);
  sh.getRange(1, 1, data.length, head.length).setValues(data);
  sh.setFrozenRows(1);
  sh.getRange(1, 1, 1, head.length).setFontWeight('bold');
}

function num_(x) { return Number(String(x == null ? '' : x).replace(/[^\d.-]/g, '')) || 0; }

function dow_(d) { const t = Date.parse(d + 'T12:00:00Z'); return isNaN(t) ? '' : '일월화수목금토'.charAt(new Date(t).getUTCDay()); }
