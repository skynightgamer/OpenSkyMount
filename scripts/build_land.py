#!/usr/bin/env python3
"""Build the land mask and coastlines of the globe shown by the preflight check (Site & time step).

Source: Natural Earth 1:110m land polygons (public domain, https://www.naturalearthdata.com), from the
nvkelso/natural-earth-vector repository at a pinned commit so the result is reproducible.

Writes frontend/src/mount/land.json:
  res    cells per degree of the land mask
  rows   one list per row of cells, north to south (row 0 is just below 90° N); each row is a flat list of
         [first cell, cell count, first cell, cell count, ...] runs of land, cell 0 starting at 180° W
  coast  coastlines as flat [lon*10, lat*10, lon*10, lat*10, ...] integer lists, one per polygon ring

Usage: python3 scripts/build_land.py   (needs network; stdlib only)
"""
from __future__ import annotations

import json
import sys
import urllib.request
from pathlib import Path

COMMIT = "ca96624a56bd078437bca8184e78163e5039ad19"
URL = f"https://raw.githubusercontent.com/nvkelso/natural-earth-vector/{COMMIT}/geojson/ne_110m_land.geojson"
OUT = Path(__file__).resolve().parent.parent / "frontend" / "src" / "mount" / "land.json"
RES = 2  # cells per degree: 720 x 360 cells of 0.5°
MIN_STEP = 0.25  # drop coastline points closer than this (degrees) to the previous kept point


def get(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as r:  # fixed https URL on raw.githubusercontent.com
        return r.read()


def rings(geo: dict) -> list[list[tuple[float, float]]]:
    out = []
    for f in geo["features"]:
        g = f["geometry"]
        polys = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
        for poly in polys:
            for ring in poly:
                out.append([(float(x), float(y)) for x, y in ring])
    return out


def mask_rows(all_rings: list[list[tuple[float, float]]]) -> list[list[int]]:
    """Even-odd scanline fill at each cell centre (Natural Earth land polygons do not overlap)."""
    edges = [(r[i], r[i + 1]) for r in all_rings for i in range(len(r) - 1)]
    cols = 360 * RES
    rows = []
    for row in range(180 * RES):
        lat = 90 - (row + 0.5) / RES
        xs = sorted(
            x1 + (lat - y1) * (x2 - x1) / (y2 - y1)
            for (x1, y1), (x2, y2) in edges
            if (y1 <= lat < y2) or (y2 <= lat < y1)
        )
        cells = bytearray(cols)
        for a, b in zip(xs[0::2], xs[1::2]):
            c0 = max(0, int((a + 180) * RES + 0.5))
            c1 = min(cols, int((b + 180) * RES + 0.5))
            for c in range(c0, c1):
                cells[c] = 1
        runs: list[int] = []
        c = 0
        while c < cols:
            if cells[c]:
                s = c
                while c < cols and cells[c]:
                    c += 1
                runs += [s, c - s]
            else:
                c += 1
        rows.append(runs)
    return rows


def coastlines(all_rings: list[list[tuple[float, float]]]) -> list[list[int]]:
    out = []
    for r in all_rings:
        kept = [r[0]]
        for p in r[1:]:
            if max(abs(p[0] - kept[-1][0]), abs(p[1] - kept[-1][1])) >= MIN_STEP:
                kept.append(p)
        if kept[-1] != r[-1]:
            kept.append(r[-1])
        if len(kept) < 4:
            continue
        flat: list[int] = []
        for x, y in kept:
            flat += [round(x * 10), round(y * 10)]
        out.append(flat)
    return out


def main() -> int:
    geo = json.loads(get(URL))
    rs = rings(geo)
    rows = mask_rows(rs)
    data = {"source": "Natural Earth 1:110m land (public domain), " + COMMIT[:7], "res": RES, "rows": rows, "coast": coastlines(rs)}
    OUT.write_text(json.dumps(data, separators=(",", ":")) + "\n")
    land = sum(sum(r[1::2]) for r in rows)
    print(f"{OUT}: {len(rs)} rings, {land} land cells of {360 * RES * 180 * RES}, {OUT.stat().st_size // 1024} KiB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
