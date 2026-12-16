/**
 * 다인에듀 출석부 — Google Apps Script 서버
 * 사용법: 구글 시트 → 확장 프로그램 → Apps Script → 이 코드 전체 붙여넣기 → ADMIN_PIN 변경 → 배포
 */

// ▼▼▼ 선생님(관리자) PIN — 꼭 바꿔 주세요 (숫자 6자리 이상 권장). 학부모 화면에는 필요 없습니다.
//     반드시 따옴표 안에 쓰세요: '070112' (O)  /  070112 (X — 0으로 시작하는 숫자는 다른 값으로 바뀝니다)
//     PIN을 바꾼 뒤에는 [배포 → 배포 관리 → ✏️ → 버전: 새 버전 → 배포]를 해야 적용됩니다.
const ADMIN_PIN = 'CHANGE_ME';
// ▲▲▲

const TABLES = {
  students:   ['id', 'token', 'name', 'course', 'teacher', 'contact', 'memo', 'active', 'created', 'schedule'],
  payments:   ['id', 'sid', 'date', 'months', 'perWeek', 'sessions', 'amount', 'memo', 'created'],
  attendance: ['id', 'sid', 'date', 'status', 'memo', 'created']
};
const SHEET_NAMES = { students: '수강생', payments: '결제', attendance: '출결' };
const STATUS_OK = ['P', 'L', 'M', 'A', 'E'];

/* ---------- 입구 ---------- */
function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    if (p.action === 'ping') return out_({ ok: true, app: 'dainedu-attendance' });
    if (p.action === 'student') return out_(studentView_(p.token));
    return out_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  }
}

function doPost(e) {
  try {
    const b = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    checkPin_(b.pin);
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try { return out_(handle_(b)); }
    finally { lock.releaseLock(); }
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  }
}

/* ---------- 요청 처리 ---------- */
function handle_(b) {
  switch (b.action) {
    case 'login': return { ok: true };
    case 'all': return { ok: true, data: all_() };

    case 'saveStudent': {
      const s = clean_(b.student, 'students');
      if (!s.name) throw new Error('이름이 비어 있어요');
      const existing = s.id ? find_('students', s.id) : null;
      if (existing) {
        s.token = existing.token; s.created = existing.created;   // 링크 토큰은 절대 바뀌지 않음
      } else {
        s.id = uid_(10); s.token = uid_(16); s.created = new Date().toISOString();
        if (!s.active) s.active = 'Y';
      }
      upsert_('students', merge_(existing, s));
      if (b.payment) {
        const p = clean_(b.payment, 'payments');
        p.sid = s.id; p.id = uid_(10); p.created = new Date().toISOString();
        upsert_('payments', p);
      }
      return { ok: true, id: s.id, data: all_() };
    }
    case 'deleteStudent': {
      removeWhere_('students', r => r.id === b.id);
      removeWhere_('payments', r => r.sid === b.id);
      removeWhere_('attendance', r => r.sid === b.id);
      return { ok: true, data: all_() };
    }
    case 'savePayment': {
      const p = clean_(b.payment, 'payments');
      if (!p.sid || !find_('students', p.sid)) throw new Error('학생을 찾을 수 없어요');
      const existing = p.id && !String(p.id).startsWith('tmp_') ? find_('payments', p.id) : null;
      if (!existing) { p.id = uid_(10); p.created = new Date().toISOString(); }
      upsert_('payments', merge_(existing, p));
      return { ok: true, data: all_() };
    }
    case 'deletePayment': {
      removeWhere_('payments', r => r.id === b.id);
      return { ok: true, data: all_() };
    }
    case 'mark': {
      const r = clean_(b.record, 'attendance');
      if (!r.sid || !find_('students', r.sid)) throw new Error('학생을 찾을 수 없어요');
      if (STATUS_OK.indexOf(r.status) < 0) r.status = 'P';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) throw new Error('날짜 형식 오류');
      const existing = r.id && !String(r.id).startsWith('tmp_') ? find_('attendance', r.id) : null;
      if (!existing) { r.id = uid_(10); r.created = new Date().toISOString(); }
      upsert_('attendance', merge_(existing, r));
      return { ok: true, id: r.id, data: all_() };
    }
    case 'deleteAttendance': {
      removeWhere_('attendance', r => r.id === b.id);
      return { ok: true, data: all_() };
    }
  }
  return { ok: false, error: 'unknown_action' };
}

/* 학부모 화면: 토큰 하나로 그 학생 정보만. 결제 금액·내부 메모·연락처는 보내지 않음 */
function studentView_(token) {
  token = String(token || '');
  if (token.length < 8) return { ok: false, error: 'not_found' };
  const s = rows_('students').filter(r => r.token === token)[0];
  if (!s) return { ok: false, error: 'not_found' };
  return {
    ok: true,
    student: { name: s.name, course: s.course, teacher: s.teacher, active: s.active, schedule: s.schedule },
    payments: rows_('payments').filter(r => r.sid === s.id).map(r => ({ date: r.date, months: r.months, perWeek: r.perWeek, sessions: r.sessions })),
    attendance: rows_('attendance').filter(r => r.sid === s.id).map(r => ({ date: r.date, status: r.status, created: r.created }))
  };
}

/* ---------- PIN 확인 (10분에 10번 틀리면 잠금) ---------- */
function checkPin_(pin) {
  if (!ADMIN_PIN || ADMIN_PIN === 'CHANGE_ME') throw new Error('pin_not_set');
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('pin_fails') || 0);
  if (fails >= 10) throw new Error('locked');
  if (String(pin || '') !== String(ADMIN_PIN)) {
    cache.put('pin_fails', String(fails + 1), 600);
    throw new Error('bad_pin');
  }
}

/* ---------- 시트 도우미 ---------- */
function sheet_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const title = SHEET_NAMES[name];
  let sh = ss.getSheetByName(title);
  if (!sh) {
    sh = ss.insertSheet(title);
    const h = TABLES[name];
    sh.getRange(1, 1, sh.getMaxRows(), h.length).setNumberFormat('@');  // 모든 값을 글자로 저장(날짜 자동변환 방지)
    sh.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold').setBackground('#eef3ff');
    sh.setFrozenRows(1);
  } else if (sh.getLastColumn() < TABLES[name].length) {
    // 새 칸(예: 수업 일정 schedule)이 추가된 경우 머리글을 채워 넣음
    const h = TABLES[name];
    sh.getRange(1, 1, sh.getMaxRows(), h.length).setNumberFormat('@');
    sh.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold').setBackground('#eef3ff');
  }
  return sh;
}
function rows_(name) {
  const sh = sheet_(name), h = TABLES[name];
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, h.length).getDisplayValues()
    .filter(r => r[0] !== '')
    .map(r => { const o = {}; h.forEach((k, i) => o[k] = r[i]); return o; });
}
function all_() {
  return { students: rows_('students'), payments: rows_('payments'), attendance: rows_('attendance') };
}
function find_(name, id) {
  return rows_(name).filter(r => r.id === String(id))[0] || null;
}
function upsert_(name, obj) {
  const sh = sheet_(name), h = TABLES[name];
  const row = h.map(k => obj[k] == null ? '' : String(obj[k]));
  const last = sh.getLastRow();
  const ids = last >= 2 ? sh.getRange(2, 1, last - 1, 1).getDisplayValues().map(r => r[0]) : [];
  const i = ids.indexOf(String(obj.id));
  const target = i >= 0 ? i + 2 : last + 1;
  const rng = sh.getRange(target, 1, 1, h.length);
  rng.setNumberFormat('@');
  rng.setValues([row]);
}
function removeWhere_(name, pred) {
  const sh = sheet_(name);
  const list = rows_(name);
  for (let i = list.length - 1; i >= 0; i--) if (pred(list[i])) sh.deleteRow(i + 2);
}
function clean_(obj, name) {
  const o = {};
  TABLES[name].forEach(k => { if (obj && obj[k] != null) o[k] = String(obj[k]).slice(0, 1000); });
  return o;
}
function merge_(existing, incoming) {
  return Object.assign({}, existing || {}, incoming);
}
function uid_(n) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  let s = '';
  for (let i = 0; i < n; i++) s += chars[parseInt(bytes.substr(i * 2, 2), 16) % chars.length];
  return s;
}
function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* 처음 한 번 실행하면 시트 탭 3개(수강생·결제·출결)를 만들어 줍니다 */
function setup() {
  Object.keys(TABLES).forEach(sheet_);
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const def = ss.getSheetByName('시트1') || ss.getSheetByName('Sheet1');
  if (def && ss.getSheets().length > 1 && def.getLastRow() === 0) ss.deleteSheet(def);
}
