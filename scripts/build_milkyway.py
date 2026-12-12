#!/usr/bin/env python3
"""Build the Milky Way map used by the sky map (frontend/src/sky/milkyway.png).

Source: `milkyway_2020_4k_print.jpg` (1024 x 512) from NASA SVS "Deep Star Maps 2020", https://svs.gsfc.nasa.gov/4851.
Credit: NASA/Goddard Space Flight Center Scientific Visualization Studio; Gaia DR2: ESA/Gaia/DPAC. Gaia data are
distributed under CC BY-NC 3.0 IGO (non-commercial), see THIRD_PARTY_NOTICES.md.

The source is equirectangular in J2000 RA/Dec with RA 0h at the centre and RA increasing to the left.

Output: 8-bit RGB equirectangular image of the same size. Column i covers RA (i + 0.5) * 360 / width degrees (RA
increasing to the right), row j covers Dec 90 - (j + 0.5) * 180 / height degrees. A light blur removes JPEG noise,
and the levels are stretched so that the sky far from the band is black.

Usage (standard library only):
    sips -s format bmp milkyway_2020_4k_print.jpg --out mw.bmp   # or any other JPEG to 24-bit BMP converter
    python3 scripts/build_milkyway.py mw.bmp frontend/src/sky/milkyway.png
"""

from __future__ import annotations

import struct
import sys
import zlib

FLOOR, CEIL, GAMMA = 24, 180, 1.0  # source luminance mapped to black and to full brightness

Image = list[list[tuple[int, int, int]]]


def read_bmp(path: str) -> Image:
    with open(path, "rb") as fh:
        d = fh.read()
    offset = struct.unpack_from("<I", d, 10)[0]
    width, height = struct.unpack_from("<ii", d, 18)
    bpp = struct.unpack_from("<H", d, 28)[0]
    if d[:2] != b"BM" or bpp not in (24, 32):
        raise SystemExit("expected a 24 or 32 bit BMP")
    step = bpp // 8
    stride = (width * step + 3) // 4 * 4
    rows = []
    for y in range(abs(height)):
        start = offset + y * stride
        rows.append([(d[p + 2], d[p + 1], d[p]) for p in range(start, start + width * step, step)])
    return rows if height < 0 else rows[::-1]  # a positive height means the rows are stored bottom-up


def blur(img: Image) -> Image:
    """3 x 3 binomial blur, wrapping in RA and clamped at the poles."""
    h, w = len(img), len(img[0])
    out = []
    for y in range(h):
        three = (img[max(y - 1, 0)], img[y], img[min(y + 1, h - 1)])
        row = []
        for x in range(w):
            acc = [0, 0, 0]
            for wy, src in zip((1, 2, 1), three):
                for wx, dx in ((1, -1), (2, 0), (1, 1)):
                    px = src[(x + dx) % w]
                    for c in range(3):
                        acc[c] += wy * wx * px[c]
            row.append((acc[0] / 16, acc[1] / 16, acc[2] / 16))
        out.append(row)
    return out


def stretch(px: tuple[float, float, float]) -> tuple[int, int, int]:
    lum = 0.3 * px[0] + 0.59 * px[1] + 0.11 * px[2]
    if lum <= FLOOR:
        return (0, 0, 0)
    target = min(1.0, (lum - FLOOR) / (CEIL - FLOOR)) ** GAMMA * 255
    k = target / lum  # one factor for all channels keeps the colour
    return (min(255, round(px[0] * k)), min(255, round(px[1] * k)), min(255, round(px[2] * k)))


def write_png(path: str, img: Image) -> None:
    h, w = len(img), len(img[0])
    raw = bytearray()
    prev = bytes(w * 3)
    for row in img:
        line = bytes(v for px in row for v in px)
        raw.append(2)  # "up" filter
        raw.extend((a - b) & 255 for a, b in zip(line, prev))
        prev = line

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    with open(path, "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\n")
        fh.write(chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)))
        fh.write(chunk(b"IDAT", zlib.compress(bytes(raw), 9)))
        fh.write(chunk(b"IEND", b""))


def main(src: str, dst: str) -> None:
    img = blur(read_bmp(src))
    w = len(img[0])
    # Output column i is RA (i + 0.5) * 360 / w; in the source that RA is in column w / 2 - 1 - i (RA 0h in the middle).
    write_png(dst, [[stretch(row[(w // 2 - 1 - i) % w]) for i in range(w)] for row in img])
    print(f"wrote {dst}", file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
