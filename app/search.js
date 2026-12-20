// Search engine: normalisation, matching, ranking and completion chips.
// Works in the browser (window.Search) and in Node (module.exports) for tests.
(function (root) {
  // Item flags (bit field), set by tools/build_items.py.
  const F_HIDDEN = 2, F_INACTIVE = 4, F_RARE = 16, F_PREV = 32;
  const FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };

  // Spelling differences we ignore: x X * × are the same; quotes, dashes and
  // brackets are dropped; Hebrew final letters become regular letters.
  function norm(s) {
    return String(s)
      .toLowerCase()
      .replace(/[×*]/g, 'x')
      .replace(/[ךםןףץ]/g, (m) => FINALS[m])
      .replace(/["'`׳״]/g, '')
      .replace(/[-–—_()[\]{}.,/\\:;+!?|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const isNum = (t) => /^\d+$/.test(t);

  function buildIndex(raw) {
    return raw.map((r, i) => ({
      i,
      code: r[0],
      desc: r[1],
      unit: r[2],
      price: r[3],
      prev: r[4],   // value in the previous count (quantity x price), 0 if unknown
      flags: r[5],
      words: norm(r[1]).split(' ').filter(Boolean),
      codeN: norm(r[0]).replace(/ /g, ''),
    }));
  }

  // tok matches if some word of the description starts with it, or (for
  // numbers) the item code starts with it.
  function tokenMatch(it, tok, allowCode) {
    if (allowCode && it.codeN.startsWith(tok)) return 2;
    for (const w of it.words) if (w.startsWith(tok)) return 1;
    return 0;
  }

  /**
   * Returns { exact, shown:[items], hidden:[items] }.
   * shown = exact code first, then regular items, then rare ones; each by code.
   * hidden = matches among items marked hidden (for example a supplier
   * catalog that is rarely on the shelf), shown behind "+N more".
   */
  function search(index, query) {
    const q = norm(query);
    if (!q) return { shown: [], hidden: [], tokens: [] };
    const tokens = q.split(' ');
    const single = tokens.length === 1;
    const qCode = q.replace(/ /g, '');
    const matched = [];
    for (const it of index) {
      let ok = true;
      let codeHits = 0;
      for (const t of tokens) {
        // Long numbers (5+ digits) are code prefixes; short ones (101, 9001)
        // are a model or colour and are looked up in the description.
        const allowCode = isNum(t) && t.length >= 5;
        const m = tokenMatch(it, t, allowCode);
        if (!m) { ok = false; break; }
        if (m === 2) codeHits++;
      }
      if (!ok) {
        if (it.codeN === qCode) matched.push({ it, rank: 0 });
        continue;
      }
      let rank;
      if (it.codeN === qCode) rank = 0;
      else if (it.flags & F_RARE) rank = 3;
      else rank = codeHits ? 1 : 2;
      matched.push({ it, rank });
    }
    // Regular items (code or description match) share one group sorted by
    // code, so a shelf of variants keeps its order (right, left, colours).
    const grp = (r) => (r === 0 ? 0 : r === 3 ? 2 : 1);
    matched.sort((a, b) => grp(a.rank) - grp(b.rank) || (a.it.code < b.it.code ? -1 : a.it.code > b.it.code ? 1 : 0));
    const shown = [], hidden = [];
    for (const m of matched) {
      if (m.rank !== 0 && (m.it.flags & F_HIDDEN)) hidden.push(m.it);
      else shown.push(m.it);
    }
    return { shown, hidden, tokens, exact: matched.length && matched[0].rank === 0 ? matched[0].it : null };
  }

  // Completion chips: phrases (1-2 words) from the matching descriptions that
  // extend the word being typed. E.g. "מנו" -> "מנוף כיס", "מנוף כיס 1200".
  function suggest(results, query, max = 6) {
    const q = norm(query);
    if (!q) return [];
    const tokens = q.split(' ');
    const last = tokens[tokens.length - 1];
    if (isNum(last) && last.length >= 5) return [];
    const before = tokens.slice(0, -1);
    const counts = new Map();
    const add = (key, label) => {
      const c = counts.get(key);
      if (c) c.n++; else counts.set(key, { n: 1, label });
    };
    for (const it of results.slice(0, 400)) {
      const origWords = it.desc.split(/[\s\-–—()[\]/\\,:;+]+/).filter((w) => norm(w));
      const normWords = origWords.map(norm);
      const n = normWords.length;
      for (let k = 0; k < n; k++) {
        if (!normWords[k].startsWith(last)) continue;
        if (normWords[k] !== last) add(normWords[k], origWords[k]);
        if (k + 1 < n) {
          add(normWords[k] + ' ' + normWords[k + 1], origWords[k] + ' ' + origWords[k + 1]);
          // three words when the second is short ("מנוף כיס 1200") or the third is a number
          if (k + 2 < n && (normWords[k + 1].length <= 4 || isNum(normWords[k + 2]))) {
            add(normWords.slice(k, k + 3).join(' '), origWords.slice(k, k + 3).join(' '));
          }
        }
        break;
      }
    }
    const total = Math.min(results.length, 400);
    const typed = new Set(before);
    return [...counts.entries()]
      .filter(([key, v]) => v.n >= 2 && v.n < total && !key.split(' ').slice(1).some((w) => typed.has(w)))
      .sort((a, b) => b[1].n - a[1].n || a[0].length - b[0].length)
      .slice(0, max)
      .map(([key, v]) => ({ text: (before.length ? before.join(' ') + ' ' : '') + key, label: v.label, n: v.n }));
  }

  const api = { norm, buildIndex, search, suggest, F_HIDDEN, F_INACTIVE, F_RARE, F_PREV };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Search = api;
})(typeof window !== 'undefined' ? window : globalThis);
