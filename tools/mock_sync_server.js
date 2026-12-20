// Local stand-in for the Google Apps Script web app, for testing sync without Google.
// Runs the real server/Code.gs against an in-memory sheet.
//   node tools/mock_sync_server.js [port]      (default 8790)
// In the app: sync address http://localhost:8790/ , key: test
// GET /reset empties the sheet, GET /dump shows its rows, GET /summary runs updateSummary.
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function makeSheet() {
  const rows = [];
  const sheet = {
    rows,
    getLastRow: () => rows.length,
    getRange: (r, c, nr = 1, nc = 1) => ({
      getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => (rows[r - 1 + i] || [])[c - 1 + j] ?? '')),
      setValues: (vals) => { vals.forEach((v, i) => { const row = rows[r - 1 + i] || (rows[r - 1 + i] = []); v.forEach((x, j) => (row[c - 1 + j] = x)); }); return sheet.getRange(r, c, nr, nc); },
      setFontWeight: () => {},
    }),
    setFrozenRows() {}, setRightToLeft() {}, hideColumns() {}, clear() { rows.length = 0; },
  };
  return sheet;
}

let sheets = {};
const ctx = {
  SpreadsheetApp: {
    getActiveSpreadsheet: () => ({
      getSheetByName: (n) => sheets[n] || null,
      insertSheet: (n) => (sheets[n] = makeSheet()),
      toast() {},
    }),
  },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ text: t, setMimeType() { return this; } }) },
  JSON, Date, Math, Number, String, Set, Object, Array,
};
vm.createContext(ctx);
const code = fs.readFileSync(path.join(__dirname, '..', 'server', 'Code.gs'), 'utf8');
vm.runInContext(code.replace(/^const KEY = .*$/m, "const KEY = 'test';"), ctx);

const port = Number(process.argv[2]) || 8790;
http.createServer((req, res) => {
  const send = (code, text) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }); res.end(text); };
  if (req.method === 'GET' && req.url.startsWith('/reset')) { sheets = {}; return send(200, '{"ok":true,"reset":true}'); }
  if (req.method === 'GET' && req.url.startsWith('/dump')) { const s = sheets['אירועים']; return send(200, JSON.stringify(s ? s.rows.map((r) => r.slice(2)) : [], null, 1)); }
  if (req.method === 'GET' && req.url.startsWith('/summary')) { ctx.updateSummary(); return send(200, JSON.stringify(sheets['סיכום'].rows, null, 1)); }
  if (req.method === 'GET') return send(200, ctx.doGet().text);
  if (req.method !== 'POST') return send(405, '{}');
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => send(200, ctx.doPost({ postData: { contents: body } }).text));
}).listen(port, () => console.log(`mock sync server on http://localhost:${port}/`));
