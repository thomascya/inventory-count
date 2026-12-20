"""Draw the app icon as PNG files (iPhone ignores SVG icons). No dependencies.
Same design as app/icon.svg, on a full square (the phone rounds the corners).
Run from the project folder:  python tools/make_icons.py
"""
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BLUE, WHITE, LIGHT, MID = (0x1F, 0x4E, 0x79), (255, 255, 255), (0xCF, 0xE0, 0xF1), (0x9F, 0xB9, 0xD3)


def in_rrect(x, y, x0, y0, x1, y1, r):
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def in_line(x, y, x0, x1, ly, w):
    cx = min(max(x, x0), x1)
    return (x - cx) ** 2 + (y - ly) ** 2 <= (w / 2) ** 2


# Shapes in the 512x512 SVG coordinate system, painted in order.
SHAPES = [
    (WHITE, lambda x, y: in_rrect(x, y, 120, 110, 392, 430, 24)),
    (LIGHT, lambda x, y: in_rrect(x, y, 190, 84, 322, 140, 16)),
    (BLUE, lambda x, y: any(in_line(x, y, 170, 210, ly, 22) for ly in (220, 290, 360))),
    (MID, lambda x, y: in_line(x, y, 240, 340, 220, 22) or in_line(x, y, 240, 340, 290, 22) or in_line(x, y, 240, 310, 360, 22)),
]


def color_at(x, y):
    c = BLUE
    for col, test in SHAPES:
        if test(x, y):
            c = col
    return c


def render(size, ss=3):
    scale = 512 / size
    rows = []
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            acc = [0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    c = color_at((px + (sx + 0.5) / ss) * scale, (py + (sy + 0.5) / ss) * scale)
                    for k in range(3):
                        acc[k] += c[k]
            row += bytes(round(a / (ss * ss)) for a in acc)
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


for n in (180, 192, 512):
    path = os.path.join(ROOT, "app", f"icon-{n}.png")
    with open(path, "wb") as f:
        f.write(render(n, 3 if n < 512 else 2))
    print("wrote", path)
