/**
 * 직원 출퇴근 → 관리자 휴대폰 알림 (FCM 웹 푸시)
 *
 * 1분마다 Firestore punches에서 새 출근·퇴근 기록을 찾아
 * 앱에서 '이 휴대폰에서 알림 받기'를 누른 휴대폰(est/_push.tokens)으로 알림을 보내요.
 * 원하님 구글 계정(Firebase 소유자) 권한으로 보내서 따로 서버가 필요 없어요.
 *
 * 처음 한 번: 함수 선택 칸에서 setupPush 선택 → ▶ 실행 → 권한 허용(알림 보내기 권한이 새로 추가돼요).
 * Code.gs의 PROJECT, BASE, fields_ 를 같이 써요 (같은 프로젝트에 있어야 해요).
 */

const PUSH_WINDOW_MS = 20 * 60 * 1000;   // 퇴근 시간은 앱이 15분 단위로 올려서 저장해요 → 20분 여유

function setupPush() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'checkPunches')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkPunches').timeBased().everyMinutes(1).create();
  const p = PropertiesService.getScriptProperties();
  p.deleteProperty('pushAt'); p.deleteProperty('pushSent');
  checkPunches();   // 지금 있는 기록은 보낸 걸로 표시만 (옛날 기록 알림 폭탄 방지)
  const n = pushSend_('비엣남 본점', '출퇴근 알림 설정 완료 · 이제 직원이 출근·퇴근하면 여기로 와요', 'vn-setup');
  Logger.log('알림 받는 휴대폰 ' + n.total + '대 중 ' + n.ok + '대에 테스트 알림을 보냈어요.' + (n.err ? ' 오류: ' + n.err : ''));
}

function checkPunches() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const p = PropertiesService.getScriptProperties();
    const now = Date.now();
    const first = !p.getProperty('pushAt');
    const since = (Number(p.getProperty('pushAt')) || now) - PUSH_WINDOW_MS;
    let sent = {};
    try { sent = JSON.parse(p.getProperty('pushSent') || '{}'); } catch (e) { sent = {}; }

    const rows = pushQuery_([{ fieldFilter: { field: { fieldPath: 'at' }, op: 'GREATER_THAN_OR_EQUAL', value: { integerValue: String(since) } } }]);
    const fresh = rows.filter(r => !sent[r.id]).sort((a, b) => (Number(a.data.at) || 0) - (Number(b.data.at) || 0));
    for (const r of fresh) {
      sent[r.id] = Number(r.data.at) || now;
      if (first) continue;
      const x = r.data;
      if (x.by === 'mgr') continue;   // 관리자가 고친 기록은 알리지 않아요
      const inn = x.type === 'in';
      const tm = Utilities.formatDate(new Date(Number(x.at)), 'Asia/Seoul', 'HH:mm');
      let body = '비엣남 본점';
      if (!inn) {
        const w = pushWorked_(x);
        if (w) body += ' · 근무 ' + w;
      }
      if (x.by === 'edit') body += ' · 직접 입력한 시간';
      pushSend_((x.name || '직원') + ' ' + (inn ? '출근' : '퇴근') + ' ' + tm, body, r.id);
    }
    // 이틀 지난 건 정리
    Object.keys(sent).forEach(k => { if (sent[k] < now - 2 * 864e5) delete sent[k]; });
    p.setProperty('pushSent', JSON.stringify(sent));
    p.setProperty('pushAt', String(now));
  } finally {
    lock.releaseLock();
  }
}

// 같은 날 같은 직원의 마지막 출근 → 이번 퇴근까지
function pushWorked_(o) {
  const l = pushQuery_([
    { fieldFilter: { field: { fieldPath: 'sid' }, op: 'EQUAL', value: { stringValue: String(o.sid) } } },
    { fieldFilter: { field: { fieldPath: 'day' }, op: 'EQUAL', value: { stringValue: String(o.day) } } }
  ]).map(r => r.data).filter(x => x.type === 'in' && Number(x.at) < Number(o.at)).sort((a, b) => b.at - a.at);
  if (!l.length) return '';
  const m = Math.round((Number(o.at) - Number(l[0].at)) / 60000);
  if (m <= 0 || m > 20 * 60) return '';
  return Math.floor(m / 60) + '시간' + (m % 60 ? ' ' + (m % 60) + '분' : '');
}

function pushQuery_(filters) {
  const url = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents:runQuery';
  const where = filters.length === 1 ? filters[0] : { compositeFilter: { op: 'AND', filters: filters } };
  const res = UrlFetchApp.fetch(url, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Goog-User-Project': PROJECT },
    payload: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'punches' }], where: where } })
  });
  if (res.getResponseCode() !== 200) throw new Error('punches 읽기 실패 (' + res.getResponseCode() + '): ' + res.getContentText().slice(0, 300));
  return JSON.parse(res.getContentText()).filter(x => x.document)
    .map(x => ({ id: x.document.name.split('/').pop(), data: fields_(x.document.fields || {}) }));
}

function pushSend_(title, body, tag) {
  const hdr = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Goog-User-Project': PROJECT };
  const doc = UrlFetchApp.fetch(BASE + 'est/_push', { headers: hdr, muteHttpExceptions: true });
  if (doc.getResponseCode() === 404) return { total: 0, ok: 0, err: '앱에서 알림 받기를 켠 휴대폰이 없어요' };
  if (doc.getResponseCode() !== 200) throw new Error('est/_push 읽기 실패 (' + doc.getResponseCode() + '): ' + doc.getContentText().slice(0, 300));
  const toks = (fields_(JSON.parse(doc.getContentText()).fields || {}).tokens) || {};
  const keys = Object.keys(toks);
  let ok = 0, err = '';
  for (const k of keys) {
    const t = toks[k] && toks[k].t;
    if (!t) continue;
    const res = UrlFetchApp.fetch('https://fcm.googleapis.com/v1/projects/' + PROJECT + '/messages:send', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: hdr,
      payload: JSON.stringify({ message: { token: t,
        data: { title: title, body: body, tag: String(tag || ''), url: './' },
        webpush: { headers: { Urgency: 'high', TTL: '3600' } } } })
    });
    const c = res.getResponseCode();
    if (c === 200) { ok++; continue; }
    const txt = res.getContentText();
    // 앱을 지웠거나 알림을 끈 휴대폰 → 목록에서 빼요
    if (c === 404 || /UNREGISTERED|registration-token-not-registered/.test(txt)) {
      UrlFetchApp.fetch(BASE + 'est/_push?updateMask.fieldPaths=' + encodeURIComponent('tokens.' + k), {
        method: 'patch', contentType: 'application/json', muteHttpExceptions: true, headers: hdr, payload: JSON.stringify({ fields: {} }) });
      continue;
    }
    err = c + ' ' + txt.slice(0, 300);
    console.error('알림 보내기 실패 ' + err);
  }
  return { total: keys.length, ok: ok, err: err };
}
