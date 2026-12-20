// Sync server for the inventory-count app. Paste into the Google Sheet:
// Extensions > Apps Script, replace everything with this file, then Deploy > New deployment
// (type: Web app, Execute as: Me, Who has access: Anyone). Details in README.md, section "סנכרון".
//
// Every count on every phone is an event with a unique id. Phones send events they have
// not sent yet and receive the events they have not seen. The sheet "אירועים" stores each
// event once (duplicates are dropped by id), so sending twice is harmless.
// Do not edit, sort or delete rows in "אירועים". To look at the counts use the menu
// "ספירה > עדכון סיכום", which writes the sheet "סיכום".

// Choose your own secret key (letters and digits, 16 or more) and type the same key in the app.
// While it is 'CHANGE_ME' the server refuses every request.
const KEY = 'CHANGE_ME';
const SHEET = 'אירועים';
const HEAD = ['id', 'json', 'זמן', 'סופר', 'פעולה', 'מק"ט', 'כמות', 'הערה / תיאור'];
const ACTION = { set: 'ספירה', add: 'הוספה', clear: 'מחיקה', note: 'הערה', ok: 'אישור כפילות' };

function doGet() {
  return out({ ok: true, msg: 'שרת הסנכרון עובד' });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return out({ ok: false, error: 'bad request' }); }
  if (KEY === 'CHANGE_ME' || req.key !== KEY) return out({ ok: false, error: 'key' });
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const sh = eventsSheet();
    const last = sh.getLastRow();               // includes the header row
    const have = new Set(last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues().map((r) => String(r[0])) : []);
    const rows = [];
    for (const ev of req.events || []) {
      if (!ev || !ev.id || have.has(String(ev.id))) continue;
      have.add(String(ev.id));
      rows.push(toRow(ev));
    }
    if (rows.length) sh.getRange(last + 1, 1, rows.length, HEAD.length).setValues(rows);
    const total = last - 1 + rows.length;
    const since = Math.max(0, Math.floor(Number(req.since) || 0));
    let events = [];
    if (since < total) {
      events = sh.getRange(2 + since, 2, total - since, 1).getValues()
        .map((r) => { try { return JSON.parse(r[0]); } catch (err) { return null; } })
        .filter(Boolean);
    }
    return out({ ok: true, total: total, added: rows.length, events: events });
  } finally {
    lock.releaseLock();
  }
}

function toRow(ev) {
  return [
    String(ev.id),
    JSON.stringify(ev),
    new Date(Number(ev.ts) || Date.now()),
    ev.by || ev.dev || '',
    ACTION[ev.t] || ev.t || '',
    "'" + (ev.c || ''),                         // leading ' keeps the code as text
    ev.q === undefined || ev.q === null ? '' : ev.q,
    ev.n !== undefined ? ev.n : ev.d || '',
  ];
}

function eventsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET);
  if (!sh) {
    sh = ss.insertSheet(SHEET);
    sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.setRightToLeft(true);
    sh.hideColumns(1, 2);                       // id and json are for the app only
  }
  return sh;
}

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- readable summary (menu) ----------
function onOpen() {
  SpreadsheetApp.getUi().createMenu('ספירה').addItem('עדכון סיכום', 'updateSummary').addToUi();
}

// Same rules as the app: events in time order, set / add / clear / note.
function fold(events) {
  events.sort((a, b) => a.ts - b.ts);
  const state = {};
  for (const ev of events) {
    const s = state[ev.c] || (state[ev.c] = {});
    if (ev.d) s.d = ev.d;
    if (ev.t === 'ok') continue;
    if (ev.t === 'note') { s.note = ev.n; continue; }
    if (ev.t === 'set') s.q = ev.q;
    else if (ev.t === 'add') s.q = (s.q || 0) + ev.q;
    else if (ev.t === 'clear') { delete s.q; delete s.ts; delete s.by; continue; }
    s.ts = ev.ts; s.by = ev.by || ev.dev;
  }
  return state;
}

function updateSummary() {
  const sh = eventsSheet();
  const last = sh.getLastRow();
  const events = last > 1 ? sh.getRange(2, 2, last - 1, 1).getValues().map((r) => JSON.parse(r[0])) : [];
  const state = fold(events);
  const rows = Object.keys(state).filter((c) => state[c].q !== undefined).sort().map((c) => {
    const s = state[c];
    return [c.indexOf('F-') === 0 ? '' : "'" + c, s.d || '', s.q, new Date(s.ts), s.by || '', s.note || ''];
  });
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sum = ss.getSheetByName('סיכום') || ss.insertSheet('סיכום');
  sum.clear();
  sum.setRightToLeft(true);
  sum.getRange(1, 1, 1, 6).setValues([['מק"ט', 'תיאור (פריט שלא ברשימה)', 'כמות', 'נספר', 'סופר', 'הערה']]).setFontWeight('bold');
  sum.setFrozenRows(1);
  if (rows.length) sum.getRange(2, 1, rows.length, 6).setValues(rows);
  SpreadsheetApp.getActiveSpreadsheet().toast(rows.length + ' מק"טים נספרו');
}
