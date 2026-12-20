"""Build app/items.json from your own item list (Excel .xlsx or .csv).

Run from the project folder:
    python -X utf8 tools/build_items.py my-items.xlsx

The first row holds the column names. Columns are found by name, in any order:
    מק"ט     required  item code (SKU)
    תאור     required  description
    יחידה    optional  unit (יח', מטר, ק"ג ...)
    מחיר     optional  price per unit, used for the value in the accountant's file
    שווי קודם optional  value in the previous count (quantity x price): items worth
                        less than 200 get the badge "מספיקה הערכה", and the progress
                        tab can filter and sort by it
    מוסתר    optional  "כן": hidden behind "+N more" in search (for example a supplier
                        catalog you rarely stock)
    לא פעיל  optional  "כן": shown last, with a "לא פעיל" badge

Reading .xlsx needs openpyxl (pip install openpyxl). A .csv needs nothing; save it from
Excel as "CSV UTF-8".
"""
import csv
import datetime as dt
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "app", "items.json")

# Flags (bit field) - must match app/search.js
F_HIDDEN = 2
F_INACTIVE = 4
F_RARE = 16   # ranked after the other matches
F_PREV = 32   # has a value from the previous count

COLUMNS = {"code": 'מק"ט', "desc": "תאור", "unit": "יחידה", "price": "מחיר",
           "prev": "שווי קודם", "hidden": "מוסתר", "inactive": "לא פעיל"}


def read_rows(path):
    if path.lower().endswith(".csv"):
        with open(path, encoding="utf-8-sig", newline="") as f:
            return list(csv.reader(f))
    import openpyxl
    ws = openpyxl.load_workbook(path, read_only=True, data_only=True).worksheets[0]
    return [list(r) for r in ws.iter_rows(values_only=True)]


def num(v):
    try:
        return float(str(v).replace(",", "")) if v not in (None, "") else 0.0
    except ValueError:
        return 0.0


def yes(v):
    return str(v or "").strip() in ("כן", "1", "y", "Y", "yes", "TRUE", "True")


def main():
    if len(sys.argv) != 2:
        sys.exit("usage: python -X utf8 tools/build_items.py <items.xlsx | items.csv>")
    rows = read_rows(sys.argv[1])
    head = [str(h or "").strip() for h in rows[0]]
    col = {k: head.index(name) for k, name in COLUMNS.items() if name in head}
    for k in ("code", "desc"):
        if k not in col:
            sys.exit(f'missing column "{COLUMNS[k]}" in the first row; found: {head}')

    def get(r, k):
        i = col.get(k)
        return r[i] if i is not None and i < len(r) else None

    items, seen = [], set()
    for r in rows[1:]:
        code = get(r, "code")
        code = str(int(code)) if isinstance(code, float) and code.is_integer() else str(code or "").strip()
        if not code:
            continue
        if code in seen:
            sys.exit(f"item code {code} appears twice")
        seen.add(code)
        prev = num(get(r, "prev"))
        flags = 0
        if yes(get(r, "hidden")):
            flags |= F_HIDDEN
        if yes(get(r, "inactive")):
            flags |= F_INACTIVE | F_RARE
        if prev > 0:
            flags |= F_PREV
        items.append([
            code,
            str(get(r, "desc") or "").strip(),
            str(get(r, "unit") or "").strip(),
            round(num(get(r, "price")), 2),
            round(prev, 2),
            flags,
        ])

    items.sort(key=lambda x: x[0])
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump({"built": dt.date.today().isoformat(), "items": items}, f, ensure_ascii=False, separators=(",", ":"))

    hidden = sum(1 for i in items if i[5] & F_HIDDEN)
    no_price = sum(1 for i in items if not i[3])
    print(f"{len(items)} items written to {OUT}; {hidden} hidden; {no_price} without a price")


if __name__ == "__main__":
    main()
