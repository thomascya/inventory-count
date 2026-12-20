// Inventory count app: counting screen, progress and export.
// Data model: an append-only list of events stored on this phone. Each event has a
// unique id, so phones are merged through the Google Sheet without duplicates.
(() => {
  'use strict';
  const S = window.Search;
  const LOW_VALUE = 200;   // ₪ value in the previous count below which an estimate is enough
  const PAGE = 100;        // rows rendered per page
  const K_EVENTS = 'ic.events', K_DEVICE = 'ic.device', K_WHO = 'ic.who', K_KB = 'ic.kb';
  const K_SYNC = 'ic.sync', K_PENDING = 'ic.pending', K_POS = 'ic.pos', K_LAST = 'ic.lastSync';
  const SYNC_EVERY = 30000;  // ms between background syncs while the app is open
  const BATCH = 400;         // events per request

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  let index = [], byCode = new Map();
  let events = [];
  let state = new Map();       // code -> { q, ts, day, by, note, d }
  let current = { query: '', res: null, showHidden: false, limit: PAGE };

  // ---------- dates ----------
  const pad = (n) => String(n).padStart(2, '0');
  const dayOf = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const today = () => dayOf(Date.now());
  const ddmmyy = (day) => { const [y, m, d] = day.split('-'); return `${d}/${m}/${y.slice(2)}`; };
  const ddmm = (day) => { const [, m, d] = day.split('-'); return `${d}/${m}`; };
  const hhmm = (ts) => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const fmtQ = (q) => (Math.round(q * 1000) / 1000).toString();
  const money = (v) => Math.round(v).toLocaleString('he-IL') + ' ₪';

  // ---------- storage ----------
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const device = localStorage.getItem(K_DEVICE) || (() => { const d = uid().slice(0, 8); localStorage.setItem(K_DEVICE, d); return d; })();
  let who = localStorage.getItem(K_WHO) || '';

  let ids = new Set();         // ids of all events on this phone
  let pending = new Set();     // ids not yet stored in the Google Sheet

  function loadEvents() {
    try { events = JSON.parse(localStorage.getItem(K_EVENTS) || '[]'); } catch { events = []; }
    ids = new Set(events.map((e) => e.id));
    let p = null;
    try { p = JSON.parse(localStorage.getItem(K_PENDING)); } catch { p = null; }
    pending = new Set((Array.isArray(p) ? p : events.map((e) => e.id)).filter((id) => ids.has(id)));
  }
  function persist() { localStorage.setItem(K_EVENTS, JSON.stringify(events)); }
  const savePending = () => localStorage.setItem(K_PENDING, JSON.stringify([...pending]));

  function addEvent(e) {
    const ev = { id: uid(), ts: Date.now(), dev: device, by: who, ...e };
    events.push(ev);
    ids.add(ev.id);
    pending.add(ev.id);
    persist();
    savePending();
    apply(ev);
    scheduleSync();
    return ev;
  }

  function apply(ev) {
    const s = state.get(ev.c) || {};
    if (ev.d) s.d = ev.d;
    if (ev.t === 'ok') delete s.clash;
    else if (ev.t === 'note') s.note = ev.n;
    else {
      const prev = s.q !== undefined ? { q: s.q, by: s.by, dev: s.dev, day: s.day } : null;
      if (ev.t === 'set') s.q = ev.q;
      else if (ev.t === 'add') s.q = (s.q || 0) + ev.q;
      else if (ev.t === 'clear') { delete s.q; delete s.day; delete s.ts; delete s.by; delete s.dev; }
      if (ev.t !== 'clear') { s.ts = ev.ts; s.day = dayOf(ev.ts); s.by = ev.by; s.dev = ev.dev; }
      // Two phones counted the same item on the same day without seeing each other's count
      // (both offline, or at the same moment). The later count wins, so flag it for checking.
      if (ev.t === 'set' && prev && prev.dev !== ev.dev && prev.day === s.day && !ev.seen) s.clash = { q: prev.q, by: prev.by };
      else delete s.clash;
    }
    state.set(ev.c, s);
  }

  function rebuildState() {
    events.sort((a, b) => a.ts - b.ts);
    state = new Map();
    events.forEach(apply);
  }

  const isCounted = (code) => { const s = state.get(code); return !!s && s.q !== undefined; };

  // ---------- modal / toast ----------
  function ask({ text, inputs = [], buttons }) {
    return new Promise((resolve) => {
      $('modalText').textContent = text;
      const box = $('modalInputs');
      box.innerHTML = '';
      const fields = {};
      for (const f of inputs) {
        const lab = el('label', null, f.label);
        const inp = f.type === 'textarea' ? el('textarea') : el('input');
        if (f.type !== 'textarea') inp.type = 'text';
        if (f.inputmode) inp.inputMode = f.inputmode;
        if (f.dir) inp.dir = f.dir;
        inp.value = f.value ?? '';
        fields[f.id] = inp;
        box.append(lab, inp);
      }
      const btns = $('modalBtns');
      btns.innerHTML = '';
      const done = (value) => {
        $('modal').classList.add('hidden');
        const vals = {};
        for (const k in fields) vals[k] = fields[k].value;
        resolve({ value, inputs: vals });
      };
      for (const b of buttons) {
        const btn = el('button', b.main ? 'main' : '', b.label);
        btn.onclick = () => done(b.value);
        btns.append(btn);
      }
      $('modal').classList.remove('hidden');
      const first = inputs.length ? fields[inputs[0].id] : btns.querySelector('.main') || btns.firstChild;
      setTimeout(() => first && first.focus(), 30);
    });
  }

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2200);
  }

  // ---------- who is counting ----------
  async function askWho(force) {
    if (who && !force) return;
    const r = await ask({
      text: 'מי סופר בטלפון הזה?',
      inputs: [{ id: 'name', label: 'שם', value: who }],
      buttons: [{ label: 'שמירה', value: 'ok', main: true }],
    });
    const name = r.inputs.name.trim();
    if (name) { who = name; localStorage.setItem(K_WHO, who); }
    $('whoBtn').textContent = who || 'מי סופר?';
  }

  // ---------- counting ----------
  function parseQty(raw) {
    const s = String(raw).trim().replace(',', '.');
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  }

  // Returns true when the value was saved (or nothing needed saving).
  async function commitQty(code, input) {
    if (input.dataset.busy) return false;
    const raw = input.value;
    if (raw === input.dataset.saved) return true;
    const q = parseQty(raw);
    const s = state.get(code);
    const had = s && s.q !== undefined;

    if (Number.isNaN(q)) {
      toast('כמות לא תקינה');
      input.value = input.dataset.saved || '';
      return false;
    }
    input.dataset.busy = '1';
    try {
      if (q === null) {
        if (!had) return true;
        const r = await ask({
          text: `למחוק את הספירה של ${code}? (כמות ${fmtQ(s.q)})\nכדי לסמן שאין במדף, מקלידים 0.`,
          buttons: [{ label: 'מחיקה', value: 'clear' }, { label: 'ביטול', value: 'no', main: true }],
        });
        if (r.value === 'clear') addEvent({ t: 'clear', c: code });
        else input.value = input.dataset.saved || '';
      } else if (had && (s.day !== today() || s.dev !== device)) {
        // Counted on an earlier day, or by another phone: maybe the item is in two places.
        const when = s.day === today() ? `היום ב־${hhmm(s.ts)}` : `ב־${ddmm(s.day)}`;
        const r = await ask({
          text: `${code} כבר נספר ${when} עם כמות ${fmtQ(s.q)}${s.by ? ` (${s.by})` : ''}.\nלהוסיף ${fmtQ(q)} או להחליף?`,
          buttons: [
            { label: `להוסיף (=${fmtQ(s.q + q)})`, value: 'add', main: true },
            { label: `להחליף (=${fmtQ(q)})`, value: 'set' },
            { label: 'ביטול', value: 'no' },
          ],
        });
        if (r.value === 'add') addEvent({ t: 'add', c: code, q, seen: 1 });
        else if (r.value === 'set') addEvent({ t: 'set', c: code, q, seen: 1 });
        else { input.value = input.dataset.saved || ''; return false; }
      } else {
        addEvent({ t: 'set', c: code, q });
      }
      refreshRow(code);
      updateProgressMini();
      updateResultInfo();
      return true;
    } finally {
      delete input.dataset.busy;
    }
  }

  async function editNote(code) {
    const s = state.get(code) || {};
    const it = byCode.get(code);
    const r = await ask({
      text: `הערה ל־${code}${it ? ' · ' + it.desc : ''}`,
      inputs: [{ id: 'n', label: '', type: 'textarea', value: s.note || '' }],
      buttons: [{ label: 'שמירה', value: 'ok', main: true }, { label: 'ביטול', value: 'no' }],
    });
    if (r.value !== 'ok') return;
    const n = r.inputs.n.trim();
    if (n !== (s.note || '')) addEvent({ t: 'note', c: code, n });
    refreshRow(code);
  }

  // ---------- rendering the result rows ----------
  function rowMeta(it, meta) {
    meta.innerHTML = '';
    meta.append(el('span', 'code', it.code));
    if (it.flags & S.F_PREV && it.prev < LOW_VALUE) meta.append(el('span', 'badge b-est', 'מספיקה הערכה'));
    if (it.flags & S.F_INACTIVE) meta.append(el('span', 'badge b-warn', 'לא פעיל'));
    const s = state.get(it.code);
    if (s && s.q !== undefined) {
      const when = s.day === today() ? 'היום ' + hhmm(s.ts) : ddmm(s.day);
      meta.append(el('span', 'counted', `✓ ${when}${s.by ? ' · ' + s.by : ''}`));
    }
  }

  function rowEl(it, exact) {
    const li = el('li');
    li.dataset.code = it.code;
    const s = state.get(it.code);
    if (s && s.q !== undefined) li.classList.add('done');
    if (it.flags & S.F_RARE) li.classList.add('rare');
    if (exact) li.classList.add('exact');

    li.append(el('div', 'desc', it.desc));
    const box = el('div', 'qtybox');
    const inp = el('input', 'qty');
    inp.type = 'text';
    inp.inputMode = 'decimal';
    inp.enterKeyHint = 'next';
    inp.autocomplete = 'off';
    inp.value = s && s.q !== undefined ? fmtQ(s.q) : '';
    inp.dataset.saved = inp.value;
    inp.placeholder = '—';
    inp.addEventListener('keydown', async (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const ok = await commitQty(it.code, inp);
      if (ok) focusNext(li);
    });
    inp.addEventListener('change', () => commitQty(it.code, inp));
    inp.addEventListener('focus', () => inp.select());
    const note = el('button', 'notebtn' + (s && s.note ? ' has' : ''), '✎');
    note.title = 'הערה';
    note.onclick = () => editNote(it.code);
    box.append(inp, el('span', 'unit', it.unit), note);
    li.append(box);
    const meta = el('div', 'meta');
    rowMeta(it, meta);
    li.append(meta);
    return li;
  }

  function refreshRow(code) {
    const li = $('results').querySelector(`li[data-code="${CSS.escape(code)}"]`);
    if (!li) return;
    const it = byCode.get(code);
    const s = state.get(code);
    const counted = s && s.q !== undefined;
    li.classList.toggle('done', counted);
    const inp = li.querySelector('.qty');
    inp.value = counted ? fmtQ(s.q) : '';
    inp.dataset.saved = inp.value;
    li.querySelector('.notebtn').classList.toggle('has', !!(s && s.note));
    rowMeta(it, li.querySelector('.meta'));
  }

  function focusNext(li) {
    let n = li.nextElementSibling;
    while (n && !n.querySelector('.qty')) n = n.nextElementSibling;
    if (n) {
      const q = n.querySelector('.qty');
      q.focus();
      n.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else {
      document.activeElement.blur();
      toast('סוף הרשימה');
    }
  }

  function runSearch(keepLimit) {
    const query = $('q').value;
    if (query !== current.query) { current.showHidden = false; if (!keepLimit) current.limit = PAGE; }
    current.query = query;
    const res = S.search(index, query);
    current.res = res;

    const chips = $('chips');
    chips.innerHTML = '';
    for (const sg of S.suggest(res.shown.concat(res.hidden), query)) {
      const b = el('button', null, sg.label);
      b.onclick = () => { $('q').value = sg.text + ' '; runSearch(); $('q').focus(); };
      chips.append(b);
    }

    const list = $('results');
    list.innerHTML = '';
    const rows = current.showHidden ? res.shown.concat(res.hidden) : res.shown;
    rows.slice(0, current.limit).forEach((it) => list.append(rowEl(it, res.exact === it)));

    const more = $('moreBox');
    more.innerHTML = '';
    if (rows.length > current.limit) {
      const b = el('button', 'morebtn', `הצג עוד ${Math.min(PAGE, rows.length - current.limit)} (מתוך ${rows.length})`);
      b.onclick = () => { current.limit += PAGE; runSearch(true); };
      more.append(b);
    }
    if (res.hidden.length && !current.showHidden) {
      const b = el('button', 'morebtn', `+${res.hidden.length} תוצאות נוספות (פריטים מוסתרים)`);
      b.onclick = () => { current.showHidden = true; runSearch(true); };
      more.append(b);
    }

    updateResultInfo();
  }

  function updateResultInfo() {
    const info = $('resultInfo');
    const q = S.norm(current.query);
    const res = current.res;
    const rows = res ? (current.showHidden ? res.shown.concat(res.hidden) : res.shown) : [];
    if (!q) info.textContent = 'מקלידים תיאור או מק"ט. לחיצה על Enter עוברת לשורה הבאה.';
    else if (!rows.length && !res.hidden.length) {
      info.textContent = /^\d{1,4}$/.test(q) ? 'אין תוצאות. לחיפוש לפי מק"ט מקלידים לפחות 5 ספרות.' : 'אין תוצאות.';
    } else if (!rows.length) {
      info.textContent = 'אין תוצאות ברשימה העיקרית.';
    } else {
      const done = rows.filter((it) => isCounted(it.code)).length;
      info.textContent = `${rows.length} תוצאות · ${done} נספרו`;
    }
  }

  // ---------- free items (not in the list) ----------
  async function addFree(existingCode) {
    const s = existingCode ? state.get(existingCode) : null;
    const r = await ask({
      text: existingCode ? 'עריכת פריט שלא ברשימה' : 'פריט שלא ברשימה',
      inputs: [
        { id: 'd', label: 'תיאור', value: s ? s.d : $('q').value.trim() },
        { id: 'q', label: 'כמות', value: s && s.q !== undefined ? fmtQ(s.q) : '', inputmode: 'decimal' },
        { id: 'n', label: 'הערה', value: s ? s.note || '' : '' },
      ],
      buttons: [{ label: 'שמירה', value: 'ok', main: true }, { label: 'ביטול', value: 'no' }],
    });
    if (r.value !== 'ok') return;
    const d = r.inputs.d.trim();
    const q = parseQty(r.inputs.q);
    if (!d) return toast('חסר תיאור');
    if (q === null || Number.isNaN(q)) return toast('כמות לא תקינה');
    const code = existingCode || 'F-' + uid().slice(0, 8);
    addEvent({ t: 'set', c: code, q, d });
    if (r.inputs.n.trim() !== ((s && s.note) || '')) addEvent({ t: 'note', c: code, n: r.inputs.n.trim() });
    toast('נשמר');
    renderProgress();
  }

  // ---------- progress ----------
  const isTarget = (it) => !(it.flags & (S.F_HIDDEN | S.F_RARE));

  function updateProgressMini() {
    let t = 0, c = 0;
    for (const it of index) if (isTarget(it)) { t++; if (isCounted(it.code)) c++; }
    $('progressMini').textContent = `נספרו ${c} / ${t}`;
  }

  function renderProgress() {
    let target = 0, done = 0, v = 0, vDone = 0, extra = 0, todayN = 0;
    const td = today();
    for (const it of index) {
      const counted = isCounted(it.code);
      if (counted && state.get(it.code).day === td) todayN++;
      if (!isTarget(it)) { if (counted) extra++; continue; }
      target++; v += it.prev;
      if (counted) { done++; vDone += it.prev; }
    }
    const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
    const stat = (big, small, p) => {
      const d = el('div', 'stat');
      d.append(el('b', null, big), el('small', null, small));
      if (p != null) { const bar = el('div', 'bar'); const i = el('i'); i.style.width = p + '%'; bar.append(i); d.append(bar); }
      return d;
    };
    const st = $('stats');
    st.innerHTML = '';
    st.append(
      stat(`${done} / ${target}`, `פריטים עיקריים (${pct(done, target)}%)`, pct(done, target)),
      ...(v ? [stat(`${pct(vDone, v)}%`, `משווי הספירה הקודמת (${money(vDone)} מתוך ${money(v)})`, pct(vDone, v))] : []),
      stat(String(todayN), 'נספרו היום'),
      stat(String(extra), 'נספרו מחוץ לרשימה העיקרית (פריטים מוסתרים ולא פעילים)'),
    );

    const onlyValuable = $('onlyValuable').checked;
    const sortBy = $('sortMissing').value;
    let miss = index.filter((it) => isTarget(it) && !isCounted(it.code) && (!onlyValuable || it.prev >= LOW_VALUE));
    miss.sort(sortBy === 'value' ? (a, b) => b.prev - a.prev : (a, b) => (a.code < b.code ? -1 : 1));
    const ul = $('missing');
    ul.innerHTML = '';
    miss.slice(0, 300).forEach((it) => {
      const li = el('li');
      li.append(el('span', 'code', it.code), el('span', null, it.desc), el('span', null, it.prev ? money(it.prev) : ''));
      li.onclick = () => goToCode(it.code);
      ul.append(li);
    });
    if (miss.length > 300) ul.append(el('li', null, `ועוד ${miss.length - 300}…`));
    if (!miss.length) ul.append(el('li', null, 'הכול נספר 🎉'));

    const fl = $('freeList');
    fl.innerHTML = '';
    for (const [code, s] of state) {
      if (!code.startsWith('F-') || s.q === undefined) continue;
      const li = el('li');
      li.append(el('span', 'code', fmtQ(s.q)), el('span', null, s.d + (s.note ? ` (${s.note})` : '')), el('span', null, ddmm(s.day)));
      li.onclick = () => addFree(code);
      fl.append(li);
    }
    if (!fl.children.length) fl.append(el('li', null, 'אין'));

    const cb = $('clashBox');
    cb.innerHTML = '';
    const clashes = [...state].filter(([, s]) => s.clash && s.q !== undefined);
    if (clashes.length) {
      cb.append(el('h3', 'warn', `לבדוק: נספרו בשני טלפונים באותו יום (${clashes.length})`));
      const ul = el('ul', 'plain');
      for (const [code, s] of clashes) {
        const it = byCode.get(code);
        const li = el('li');
        li.append(el('span', 'code', code), el('span', null, it ? it.desc : s.d || ''),
          el('span', null, `${fmtQ(s.clash.q)} (${s.clash.by || '?'}) ← ${fmtQ(s.q)} (${s.by || '?'})`));
        li.onclick = () => resolveClash(code);
        ul.append(li);
      }
      cb.append(ul);
    }
  }

  async function resolveClash(code) {
    const s = state.get(code);
    const it = byCode.get(code);
    const r = await ask({
      text: `${code}${it ? ' · ' + it.desc : ''}\nנספר פעמיים היום: ${s.clash.by || '?'} ספר ${fmtQ(s.clash.q)}, ואחר כך ${s.by || '?'} ספר ${fmtQ(s.q)}. כרגע נשמר ${fmtQ(s.q)}.`,
      buttons: [
        { label: `לחבר (=${fmtQ(s.clash.q + s.q)})`, value: 'sum' },
        { label: `להשאיר ${fmtQ(s.q)}`, value: 'keep' },
        { label: 'לספור שוב', value: 'recount', main: true },
        { label: 'ביטול', value: 'no' },
      ],
    });
    if (r.value === 'sum') addEvent({ t: 'set', c: code, q: s.clash.q + s.q, seen: 1 });
    else if (r.value === 'keep') addEvent({ t: 'ok', c: code });
    else if (r.value === 'recount') return goToCode(code);
    else return;
    renderProgress();
  }

  function goToCode(code) {
    switchTab('count');
    $('q').value = code;
    runSearch();
    const inp = $('results').querySelector('.qty');
    if (inp) inp.focus();
  }

  // ---------- export ----------
  // Days already copied to the stock system. Kept on this computer only, apart from the counts
  // (never synced, never touches ic.events): day -> { at: time of last copy, q: { code: qty copied } }.
  const K_COPIED = 'ic.copied';
  let copied = {};
  try { copied = JSON.parse(localStorage.getItem(K_COPIED)) || {}; } catch { copied = {}; }

  // Counted after the day was copied, or counted again with another quantity.
  const isNewSinceCopy = (day, code, q) => { const c = copied[day]; return !c || !c.q || c.q[code] === undefined || fmtQ(c.q[code]) !== fmtQ(q); };

  // Rows of the selected day(s) that were not copied yet. When every row was already
  // copied, all rows are offered again (for example, if the paste failed).
  function pasteLines() {
    const from = $('fromDate').value || today();
    const to = $('toDate').value || from;
    const all = [];
    for (const [code, s] of state) {
      if (code.startsWith('F-') || s.q === undefined || s.day < from || s.day > to) continue;
      all.push([s.day, code, s.q]);
    }
    all.sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1));
    const fresh = all.filter(([d, c, q]) => isNewSinceCopy(d, c, q));
    const again = !fresh.length && all.length > 0;
    const rows = again ? all : fresh;
    const warn = [];
    for (const [, code] of rows) {
      const it = byCode.get(code);
      if (it && it.flags & S.F_INACTIVE) warn.push(code);
    }
    return {
      rows, n: rows.length, again, done: all.length - fresh.length, warn,
      text: rows.map(([, c, q]) => `${c}\t${fmtQ(q)}`).join('\n'),                    // copied: SKU, quantity
      preview: rows.map(([d, c, q]) => `${ddmmyy(d)}   ${c}   ${fmtQ(q)}`).join('\n'),  // shown: with the count date
    };
  }

  function renderPaste() {
    const p = pasteLines();
    $('pastePreview').value = p.preview;
    let msg = p.again ? `כל ${p.n} השורות כבר הועתקו. לחיצה על הכפתור תעתיק את כולן שוב` : `${p.n} שורות להעתקה`;
    if (!p.again && p.done) msg += ` · ${p.done} כבר הועתקו קודם`;
    if (p.warn.length) msg += ` · שימו לב: ${p.warn.length} מק"טים לא פעילים (${p.warn.slice(0, 5).join(', ')}${p.warn.length > 5 ? '…' : ''})`;
    $('pasteInfo').textContent = msg;
    renderDays();
  }

  // One line per count day: how many rows, and whether the day was copied.
  function renderDays() {
    const days = new Map();
    for (const [code, s] of state) {
      if (code.startsWith('F-') || s.q === undefined) continue;
      const d = days.get(s.day) || { n: 0, fresh: 0 };
      d.n++;
      if (isNewSinceCopy(s.day, code, s.q)) d.fresh++;
      days.set(s.day, d);
    }
    const ul = $('daysList');
    ul.innerHTML = '';
    const sel = $('fromDate').value;
    for (const day of [...days.keys()].sort().reverse()) {
      const d = days.get(day);
      const c = copied[day];
      let status;
      if (!c) status = 'לא הועתק';
      else if (!d.fresh) status = `✓ הועתק (${ddmm(dayOf(c.at))} ${hhmm(c.at)})`;
      else status = `✓ הועתק · ${d.fresh} חדשים מאז ההעתקה`;
      const li = el('li', (!c ? 'day-todo' : d.fresh ? 'day-more' : 'day-done') + (day === sel && $('toDate').value === day ? ' day-sel' : ''));
      li.append(el('span', 'code', ddmmyy(day)), el('span', null, `${d.n} שורות`), el('span', null, status));
      li.onclick = () => { $('fromDate').value = $('toDate').value = day; renderPaste(); };
      ul.append(li);
    }
    if (!days.size) ul.append(el('li', null, 'עוד אין ספירות'));
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = el('textarea');
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  }

  async function copyPaste() {
    const p = pasteLines();
    if (!p.n) return toast('אין שורות ביום הזה');
    await copyText(p.text);
    const at = Date.now();
    for (const [day, code, q] of p.rows) {
      const c = copied[day] || (copied[day] = { q: {} });
      c.at = at;
      c.q[code] = q;
    }
    localStorage.setItem(K_COPIED, JSON.stringify(copied));
    toast(`הועתקו ${p.n} שורות`);
    renderPaste();
  }

  function download(blob, name) {
    const a = el('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function exportXlsx() {
    const rows = [['מק"ט', 'תאור', 'כמות', 'מחיר', 'ערך', 'תאריך ספירה', 'הערה']];
    const list = [];
    for (const [code, s] of state) {
      if (s.q === undefined || s.q === 0) continue;
      const it = byCode.get(code);
      const free = code.startsWith('F-');
      const price = it ? it.price : null;
      list.push([free ? '' : code, it ? it.desc : s.d, s.q, price || null, price ? Math.round(s.q * price * 100) / 100 : null, ddmmyy(s.day), s.note || '']);
    }
    list.sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : a[0] < b[0] ? -1 : 1));
    rows.push(...list);
    const total = list.reduce((sum, r) => sum + (r[4] || 0), 0);
    const last = rows.length;
    rows.push(['', 'סה"כ', null, null, { f: `SUM(E2:E${last})`, v: Math.round(total * 100) / 100 }, '', '']);
    const blob = Xlsx.build(rows, { sheetName: 'ספירה', boldRows: [0, rows.length - 1], colWidths: [12, 42, 9, 9, 11, 12, 30] });
    download(blob, `ספירת מלאי ${today()}.xlsx`);
  }

  function backup() {
    const data = JSON.stringify({ app: 'inventory-count', device, who, exported: new Date().toISOString(), events }, null, 1);
    download(new Blob([data], { type: 'application/json' }), `גיבוי ספירה ${who || device} ${today()}.json`);
  }

  async function restore(file) {
    try {
      const data = JSON.parse(await file.text());
      if (!Array.isArray(data.events)) throw new Error('bad file');
      const fresh = data.events.filter((e) => e && e.id && !ids.has(e.id));
      events.push(...fresh);
      fresh.forEach((e) => { ids.add(e.id); pending.add(e.id); });
      persist();
      savePending();
      scheduleSync();
      rebuildState();
      runSearch(true);
      updateProgressMini();
      toast(`נוספו ${fresh.length} רשומות`);
    } catch {
      toast('קובץ גיבוי לא תקין');
    }
  }

  // ---------- sync with the Google Sheet (server/Code.gs) ----------
  // Each request sends the events this phone has not stored yet, and gets back every event
  // the sheet received since the last request (`since` = rows already seen). Events are
  // merged by id, so a repeated request never creates duplicates. Offline, events wait in
  // `pending` and go out on the next successful request.
  let sync = null;             // { url, key }
  try { sync = JSON.parse(localStorage.getItem(K_SYNC)); } catch { sync = null; }
  let syncPos = Number(localStorage.getItem(K_POS)) || 0;
  const syncSt = { busy: false, again: false, err: '', last: Number(localStorage.getItem(K_LAST)) || 0 };
  let syncTimer;

  function setSync(cfg) {
    if (!cfg) {
      sync = null;
      localStorage.removeItem(K_SYNC);
    } else {
      if (!sync || sync.url !== cfg.url) {
        // A new sheet: send everything this phone has and read the sheet from the start.
        syncPos = 0;
        localStorage.setItem(K_POS, '0');
        events.forEach((e) => pending.add(e.id));
        savePending();
      }
      sync = cfg;
      localStorage.setItem(K_SYNC, JSON.stringify(cfg));
    }
    syncSt.err = '';
    renderSyncStatus();
  }

  function scheduleSync(ms = 1500) {
    if (!sync) return renderSyncStatus();
    clearTimeout(syncTimer);
    syncTimer = setTimeout(runSync, ms);
    renderSyncStatus();
  }

  async function postSync(body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    try {
      // text/plain avoids a CORS preflight, which Apps Script does not answer.
      const res = await fetch(sync.url, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, signal: ctl.signal });
      if (!res.ok) throw new Error(`השרת החזיר שגיאה ${res.status}`);
      let data;
      try { data = await res.json(); } catch { throw new Error('תשובה לא צפויה מהשרת. לבדוק שהכתובת נכונה ושהגישה היא "Anyone"'); }
      if (!data.ok) throw new Error(data.error === 'key' ? 'המפתח לא נכון' : data.error || 'שגיאה בשרת');
      return data;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('השרת לא ענה');
      if (e instanceof TypeError) throw new Error(navigator.onLine === false ? 'אין אינטרנט' : 'אין חיבור לשרת');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async function runSync() {
    if (!sync) return renderSyncStatus();
    if (syncSt.busy) { syncSt.again = true; return; }
    clearTimeout(syncTimer);
    syncSt.busy = true;
    renderSyncStatus();
    try {
      do {
        syncSt.again = false;
        const batch = events.filter((e) => pending.has(e.id)).slice(0, BATCH);
        const data = await postSync({ key: sync.key, since: syncPos, events: batch });
        batch.forEach((e) => pending.delete(e.id));
        if (data.total < syncPos) {
          // The sheet has fewer rows than we already read: it was emptied or replaced.
          // Send everything again (the sheet drops what it already has) and read it all.
          events.forEach((e) => pending.add(e.id));
          syncPos = 0;
          syncSt.again = true;
        } else {
          const fresh = (data.events || []).filter((e) => e && e.id && e.c && !ids.has(e.id));
          if (fresh.length) {
            fresh.forEach((e) => { ids.add(e.id); events.push(e); });
            persist();
            rebuildState();
            onRemote(new Set(fresh.map((e) => e.c)));
          }
          syncPos = data.total;
          if (events.some((e) => pending.has(e.id))) syncSt.again = true;
        }
        localStorage.setItem(K_POS, String(syncPos));
        savePending();
      } while (syncSt.again);
      syncSt.err = '';
      syncSt.last = Date.now();
      localStorage.setItem(K_LAST, String(syncSt.last));
    } catch (e) {
      syncSt.err = e.message || 'שגיאה';
    } finally {
      syncSt.busy = false;
      renderSyncStatus();
    }
  }

  // Counts from other phones arrived: refresh what is on screen, but never the row being typed in.
  function onRemote(codes) {
    const active = document.activeElement;
    for (const code of codes) {
      const li = $('results').querySelector(`li[data-code="${CSS.escape(code)}"]`);
      if (li && li.contains(active)) continue;
      refreshRow(code);
    }
    updateProgressMini();
    updateResultInfo();
    const tab = document.querySelector('.tab.active');
    if (tab && tab.id === 'tab-progress') renderProgress();
    if (tab && tab.id === 'tab-export') renderPaste();
  }

  function renderSyncStatus() {
    const b = $('syncBtn');
    if (!b) return;
    const n = pending.size;
    let text, cls;
    if (!sync) { text = 'לא מסונכרן'; cls = 'off'; }
    else if (syncSt.err) { text = n ? `⚠ ${n} ממתינים` : '⚠ אין חיבור'; cls = 'err'; }
    else if (syncSt.busy || n) { text = n ? `⏳ ${n}` : '⏳'; cls = 'wait'; }
    else { text = '✓ מסונכרן'; cls = 'ok'; }
    b.textContent = text;
    b.className = 'sync ' + cls;
  }

  const setupLink = () => `${location.origin}${location.pathname}#sync=${encodeURIComponent(sync.url)}&key=${encodeURIComponent(sync.key)}`;

  // Reads a setup link (opened directly, or pasted into the address field).
  function parseSetup(text) {
    const m = String(text).match(/#sync=([^&\s]+)&key=([^&\s]*)/);
    return m ? { url: decodeURIComponent(m[1]), key: decodeURIComponent(m[2]) } : null;
  }

  async function openSync() {
    for (;;) {
      const lines = [];
      if (!sync) lines.push('הסנכרון עוד לא הוגדר בטלפון הזה. מדביקים כאן את קישור ההגדרה (או את כתובת השרת והמפתח).');
      else {
        lines.push(syncSt.err ? `בעיה בסנכרון: ${syncSt.err}` : 'הסנכרון פועל.');
        lines.push(pending.size ? `${pending.size} פעולות ממתינות לשליחה. הן שמורות בטלפון ויישלחו כשיהיה חיבור.` : 'כל הספירות של הטלפון הזה שמורות בגוגל שיטס.');
        if (syncSt.last) lines.push(`סנכרון אחרון: ${ddmm(dayOf(syncSt.last))} ${hhmm(syncSt.last)}`);
      }
      const buttons = [{ label: sync ? 'סנכרון עכשיו' : 'שמירה', value: 'save', main: true }];
      if (sync) buttons.push({ label: 'העתקת קישור הגדרה לטלפונים', value: 'link' });
      buttons.push({ label: 'סגירה', value: 'close' });
      const r = await ask({
        text: lines.join('\n'),
        inputs: [
          { id: 'url', label: 'כתובת השרת או קישור הגדרה', value: sync ? sync.url : '', dir: 'ltr' },
          { id: 'key', label: 'מפתח', value: sync ? sync.key : '', dir: 'ltr' },
        ],
        buttons,
      });
      if (r.value === 'link') {
        await copyText(setupLink());
        toast('הקישור הועתק. שולחים אותו לסופרים (למשל בוואטסאפ)');
        return;
      }
      if (r.value !== 'save') return;
      let cfg = parseSetup(r.inputs.url) || { url: r.inputs.url.trim(), key: r.inputs.key.trim() };
      if (!cfg.url) { setSync(null); return; }
      if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(cfg.url)) { toast('הכתובת צריכה להתחיל ב־https://'); continue; }
      setSync(cfg);
      await runSync();
      if (!syncSt.err) { toast('מסונכרן ✓'); return; }
    }
  }

  // ---------- tabs ----------
  function switchTab(name) {
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
    if (name === 'progress') renderProgress();
    if (name === 'export') renderPaste();
    if (name === 'count') runSearch(true);
  }

  // ---------- keyboard toggle ----------
  function setKb(mode) {
    const q = $('q');
    q.inputMode = mode;
    $('kbBtn').textContent = mode === 'numeric' ? 'אבג' : '123';
    localStorage.setItem(K_KB, mode);
  }

  // ---------- start ----------
  async function init() {
    loadEvents();
    rebuildState();
    $('whoBtn').textContent = who || 'מי סופר?';

    const res = await fetch('items.json');
    const data = await res.json();
    index = S.buildIndex(data.items);
    byCode = new Map(index.map((it) => [it.code, it]));
    // Without values from a previous count there is nothing to filter or sort by value.
    if (!index.some((it) => it.prev > 0)) {
      $('valueFilters').hidden = true;
      $('onlyValuable').checked = false;
      $('sortMissing').value = 'code';
    }
    updateProgressMini();

    const q = $('q');
    q.addEventListener('input', () => runSearch());
    q.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = $('results').querySelector('.qty');
      if (first) first.focus();
    });
    setKb(localStorage.getItem(K_KB) || 'text');
    $('kbBtn').onclick = () => { setKb(q.inputMode === 'numeric' ? 'text' : 'numeric'); q.blur(); setTimeout(() => q.focus(), 50); };
    $('clearBtn').onclick = () => { q.value = ''; runSearch(); q.focus(); };
    $('addFreeBtn').onclick = () => addFree();
    $('whoBtn').onclick = () => askWho(true);
    $('syncBtn').onclick = openSync;
    document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));
    $('onlyValuable').onchange = renderProgress;
    $('sortMissing').onchange = renderProgress;
    // The stock system runs on the office computer, so copy-paste is offered only there.
    const isPhone = matchMedia('(pointer: coarse)').matches;
    $('prioritySection').hidden = isPhone;
    $('priorityPhoneNote').hidden = !isPhone;
    $('fromDate').value = $('toDate').value = today();
    $('fromDate').onchange = () => { if ($('toDate').value < $('fromDate').value) $('toDate').value = $('fromDate').value; renderPaste(); };
    $('toDate').onchange = renderPaste;
    $('copyBtn').onclick = copyPaste;
    $('xlsxBtn').onclick = exportXlsx;
    $('backupBtn').onclick = backup;
    $('restoreFile').onchange = (e) => { if (e.target.files[0]) restore(e.target.files[0]); e.target.value = ''; };

    runSearch();

    // Sync: a setup link (#sync=...&key=...) configures this phone, then sync runs on
    // every change, every 30 seconds while the app is open, and when the connection returns.
    const cfg = parseSetup(location.hash);
    if (cfg) { history.replaceState(null, '', location.pathname + location.search); setSync(cfg); toast('הסנכרון הוגדר'); }
    renderSyncStatus();
    runSync();
    setInterval(() => { if (document.visibilityState === 'visible') runSync(); }, SYNC_EVERY);
    addEventListener('online', () => runSync());
    document.addEventListener('visibilitychange', () => runSync());

    await askWho(false);
    q.focus();

    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  init();
})();
