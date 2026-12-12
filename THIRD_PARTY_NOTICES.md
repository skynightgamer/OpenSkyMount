# Third-party notices

| Component | Use | License |
|---|---|---|
| d3-celestial data (Olaf Frohn) | Star positions/magnitudes/names, constellation lines, Messier list → `backend/openskymount/data/catalog.json` (converted by `scripts/build_catalog.py`) | BSD-3-Clause, full text in `backend/openskymount/data/LICENSE.d3-celestial` |
| NASA SVS "Deep Star Maps 2020", Milky Way layer (https://svs.gsfc.nasa.gov/4851). Credit: NASA/Goddard Space Flight Center Scientific Visualization Studio; Gaia DR2: ESA/Gaia/DPAC | Milky Way band in the sky map → `frontend/src/sky/milkyway.png` (converted by `scripts/build_milkyway.py`) | NASA media usage guidelines; the underlying Gaia data are CC BY-NC 3.0 IGO (**non-commercial**) |
| Hipparcos, the New Reduction (van Leeuwen 2007, ESA; CDS I/311), taken from the MIT-licensed PyPI package `hipparcos-catalog` | Star astrometry: positions, proper motions, parallaxes (merged into `catalog.json`) | Public ESA scientific data |
| JPL DE421 ephemeris (via `skyfield-data`) | Planet/Sun/Moon positions | Public domain (NASA/JPL); skyfield-data is MIT |
| Skyfield, jplephem, sgp4 | Astronomy computations | MIT |
| FastAPI, Starlette, Uvicorn, Pydantic | Web server | MIT / BSD-3-Clause |
| NumPy | Numerics | BSD-3-Clause |
| Stellarium constellation illustrations (modern sky culture) and their anchor stars | The "Figures" layer of the sky map → `frontend/public/figures/*.png` and `frontend/src/sky/figures.json` (fetched by `scripts/build_figures.py`) | Pictures: Free Art License (copyleft, attribution kept in `frontend/public/figures/NOTICE.md`); anchor data: CC BY-SA 4.0 |
| Natural Earth 1:110m land polygons (naturalearthdata.com, via the nvkelso/natural-earth-vector repository) | Continents and coastlines of the globe in the preflight check → `frontend/src/mount/land.json` (land mask and simplified coastlines built by `scripts/build_land.py`) | Public domain |
| React, React-DOM | UI | MIT |
| three.js | 3D view | MIT |
| Vite, TypeScript, Vitest | Build/test tooling (not shipped) | MIT / Apache-2.0 |
| cedar-solve (fork of ESA tetra3) — *optional, not bundled* | Plate-solving proof of concept | Apache-2.0 (tetra3 derivative of MIT-licensed Tetra) |
| Astropy — *optional, tests only* | Independent cross-check | BSD-3-Clause |

The source code is MIT. The Milky Way map (`frontend/src/sky/milkyway.png`) is derived from Gaia data and is for
non-commercial use only (CC BY-NC 3.0 IGO). The constellation pictures are a separate, copyleft-licensed asset (Free Art License): they
are shipped as their own files with their notice, and removing them does not affect the program. No code was copied
from GPL-licensed projects (Stellarium, OnStepX, INDI, astrometry.net were evaluated; only Stellarium's constellation
pictures and their anchor data are used, see above).
