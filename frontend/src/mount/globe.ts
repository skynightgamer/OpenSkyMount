// The Earth of the preflight check's Site & time step (D61): a dot-matrix globe of Natural Earth's 1:110m land
// (scripts/build_land.py), lit by the Sun at the simulation time, with the observing site pinned on it. Radius 1 =
// Earth radius; +y is the north pole, +z is 0° N 0° E and +x is 0° N 90° E. Every material follows one fade value,
// so the globe can be blended over the ground scene during the zoom out.
import * as THREE from "three";
import land from "./land.json";

const DEG = Math.PI / 180;
export const EARTH_KM = 6371;

/** Point on (or above, r > 1) the globe for a latitude and longitude in degrees. */
export function geoToVec(lat: number, lon: number, r = 1): THREE.Vector3 {
  const a = lat * DEG;
  const o = lon * DEG;
  return new THREE.Vector3(r * Math.cos(a) * Math.sin(o), r * Math.sin(a), r * Math.cos(a) * Math.cos(o));
}

const RES = land.res;
const COLS = 360 * RES;
let cells: Uint8Array | null = null;
function landCells(): Uint8Array {
  if (cells) return cells;
  const c = new Uint8Array(COLS * 180 * RES);
  land.rows.forEach((runs, row) => {
    for (let i = 0; i < runs.length; i += 2) c.fill(1, row * COLS + runs[i], row * COLS + runs[i] + runs[i + 1]);
  });
  return (cells = c);
}

/** True where Natural Earth's 1:110m land covers the 0.5° cell around a place. */
export function isLand(lat: number, lon: number): boolean {
  const row = Math.min(180 * RES - 1, Math.max(0, Math.floor((90 - lat) * RES)));
  const col = (((Math.floor((lon + 180) * RES) % COLS) + COLS) % COLS);
  return landCells()[row * COLS + col] === 1;
}

/** Where the Sun stands overhead at a Unix time, in degrees (low-precision solar formulae, about 0.1°: enough to
 * draw day and night). */
export function subsolarPoint(unix: number): { lat: number; lon: number } {
  const n = unix / 86400 - 10957.5; // days since 2000-01-01 12:00 UTC
  const L = 280.46 + 0.9856474 * n;
  const g = (357.528 + 0.9856003 * n) * DEG;
  const lam = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const eps = (23.439 - 4e-7 * n) * DEG;
  const dec = Math.asin(Math.sin(eps) * Math.sin(lam)) / DEG;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)) / DEG;
  const gmst = 280.46061837 + 360.98564736629 * n;
  return { lat: dec, lon: ((((ra - gmst) % 360) + 540) % 360) - 180 };
}

/** Points of a Fibonacci sphere (n in all) that fall on land, as x, y, z triples on the unit sphere. */
export function landDots(n: number): Float32Array {
  const out: number[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - y * y);
    const x = Math.cos(golden * i) * r;
    const z = Math.sin(golden * i) * r;
    if (isLand(Math.asin(y) / DEG, Math.atan2(x, z) / DEG)) out.push(x, y, z);
  }
  return new Float32Array(out);
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Day factor shared by the shaders: 0 on the night side, 1 in daylight, a soft band across the terminator.
const DAY = "float dayOf(vec3 n) { return smoothstep(-0.12, 0.22, dot(normalize(n), uSun)); }";

export interface Globe {
  scene: THREE.Scene;
  /** The site marker, where its name tag goes. */
  labelPoint: THREE.Vector3;
  setSun(unix: number): void;
  setSite(lat: number, lon: number): void;
  setFade(f: number): void;
  /** Once per drawn frame: the marker pulses and keeps the same size on screen. */
  tick(seconds: number, camera: THREE.PerspectiveCamera, pointScale: number, pixelRatio: number): void;
  dispose(): void;
}

export function buildGlobe(): Globe {
  const scene = new THREE.Scene();
  const fade = { value: 0 };
  const sun = { value: new THREE.Vector3(0, 0, 1) };
  const pointScale = { value: 800 };
  const pr = { value: 1 };
  // Land dots are 65 km apart: from low down they look like stray stars, so they come in as the camera climbs.
  const dotFade = { value: 1 };
  const shared = { uFade: fade, uSun: sun };

  // Ocean: near black, a little lighter by day, with a thin haze toward the limb.
  const ocean = new THREE.Mesh(
    new THREE.SphereGeometry(1, 128, 96),
    new THREE.ShaderMaterial({
      uniforms: shared,
      transparent: true,
      vertexShader: `varying vec3 vN; varying vec3 vW;
        void main() { vN = normal; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: `uniform vec3 uSun; uniform float uFade; varying vec3 vN; varying vec3 vW; ${DAY}
        void main() {
          float day = dayOf(vN);
          vec3 v = normalize(cameraPosition - vW);
          float rim = pow(1.0 - max(dot(normalize(vN), v), 0.0), 3.0);
          vec3 c = mix(vec3(0.010), vec3(0.052, 0.055, 0.062), day) + rim * mix(0.05, 0.22, day);
          gl_FragColor = vec4(c, uFade);
        }`,
    }),
  );
  ocean.renderOrder = 0;
  scene.add(ocean);

  // Land as round dots, white by day and grey by night.
  const dotGeo = new THREE.BufferGeometry();
  dotGeo.setAttribute("position", new THREE.BufferAttribute(landDots(140000).map((v) => v * 1.0008), 3));
  const dots = new THREE.Points(
    dotGeo,
    new THREE.ShaderMaterial({
      uniforms: { ...shared, uScale: pointScale, uPr: pr, uDots: dotFade },
      transparent: true,
      vertexShader: `uniform vec3 uSun; uniform float uScale; uniform float uPr; varying float vL; ${DAY}
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vL = mix(0.24, 0.94, dayOf(position));
          gl_PointSize = clamp(0.0058 * uScale / -mv.z, 1.0 * uPr, 6.5 * uPr);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `uniform float uFade; uniform float uDots; varying float vL;
        void main() {
          float r = length(gl_PointCoord - 0.5);
          if (r > 0.5) discard;
          gl_FragColor = vec4(vec3(vL), smoothstep(0.5, 0.3, r) * uFade * uDots);
        }`,
    }),
  );
  dots.renderOrder = 1;
  scene.add(dots);

  // Coastlines and a 15° graticule, as line segments just above the surface.
  const lineMat = (lo: number, hi: number) =>
    new THREE.ShaderMaterial({
      uniforms: { ...shared, uLo: { value: lo }, uHi: { value: hi } },
      transparent: true,
      depthWrite: false,
      vertexShader: `uniform vec3 uSun; varying float vDay; ${DAY}
        void main() { vDay = dayOf(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform float uFade; uniform float uLo; uniform float uHi; varying float vDay;
        void main() { gl_FragColor = vec4(vec3(1.0), mix(uLo, uHi, vDay) * uFade); }`,
    });
  const coastPts: number[] = [];
  const pushArc = (a: THREE.Vector3, b: THREE.Vector3, r: number) => {
    const steps = Math.max(1, Math.ceil(a.angleTo(b) / (1.5 * DEG)));
    let prev = a.clone().setLength(r);
    for (let i = 1; i <= steps; i++) {
      const p = a.clone().lerp(b, i / steps).setLength(r);
      coastPts.push(prev.x, prev.y, prev.z, p.x, p.y, p.z);
      prev = p;
    }
  };
  for (const ring of land.coast) {
    for (let i = 2; i < ring.length; i += 2) {
      pushArc(geoToVec(ring[i - 1] / 10, ring[i - 2] / 10), geoToVec(ring[i + 1] / 10, ring[i] / 10), 1.0012);
    }
  }
  const coastGeo = new THREE.BufferGeometry();
  coastGeo.setAttribute("position", new THREE.Float32BufferAttribute(coastPts, 3));
  const coast = new THREE.LineSegments(coastGeo, lineMat(0.16, 0.5));
  coast.renderOrder = 2;
  scene.add(coast);

  coastPts.length = 0;
  for (let lat = -75; lat <= 75; lat += 15)
    for (let lon = -180; lon < 180; lon += 3) pushArc(geoToVec(lat, lon), geoToVec(lat, lon + 3), 1.0006);
  for (let lon = -180; lon < 180; lon += 15)
    for (let lat = -87; lat < 87; lat += 3) pushArc(geoToVec(lat, lon), geoToVec(lat + 3, lon), 1.0006);
  const gridGeo = new THREE.BufferGeometry();
  gridGeo.setAttribute("position", new THREE.Float32BufferAttribute(coastPts, 3));
  const grid = new THREE.LineSegments(gridGeo, lineMat(0.035, 0.07));
  grid.renderOrder = 2;
  scene.add(grid);

  // Atmosphere: a back-facing shell, brightest at the Earth's limb, fading out at its own edge.
  const atmo = new THREE.Mesh(
    new THREE.SphereGeometry(1.045, 96, 64),
    new THREE.ShaderMaterial({
      uniforms: shared,
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: `varying vec3 vN; varying vec3 vV; varying vec3 vWN;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); vWN = normal;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `uniform vec3 uSun; uniform float uFade; varying vec3 vN; varying vec3 vV; varying vec3 vWN; ${DAY}
        void main() {
          float k = clamp(-dot(vN, vV) / 0.29, 0.0, 1.0);
          float i = pow(k, 1.6) * mix(0.18, 0.75, dayOf(vWN));
          gl_FragColor = vec4(vec3(0.9, 0.93, 1.0) * i * uFade, 1.0);
        }`,
    }),
  );
  atmo.renderOrder = 3;
  scene.add(atmo);

  // Background stars (decorative, fixed seed).
  const rnd = mulberry32(7);
  const starPos: number[] = [];
  const starA: number[] = [];
  for (let i = 0; i < 1800; i++) {
    const v = new THREE.Vector3(rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1);
    if (v.lengthSq() > 1 || v.lengthSq() < 0.01) continue;
    v.setLength(60);
    starPos.push(v.x, v.y, v.z);
    starA.push(0.15 + 0.85 * rnd() ** 3);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute("position", new THREE.Float32BufferAttribute(starPos, 3));
  starGeo.setAttribute("a", new THREE.Float32BufferAttribute(starA, 1));
  const stars = new THREE.Points(
    starGeo,
    new THREE.ShaderMaterial({
      uniforms: { uFade: fade, uPr: pr },
      transparent: true,
      depthWrite: false,
      vertexShader: `attribute float a; uniform float uPr; varying float vA;
        void main() { vA = a; gl_PointSize = (1.0 + a * 1.6) * uPr; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform float uFade; varying float vA;
        void main() { float r = length(gl_PointCoord - 0.5); if (r > 0.5) discard; gl_FragColor = vec4(vec3(1.0), vA * smoothstep(0.5, 0.2, r) * uFade); }`,
    }),
  );
  stars.renderOrder = -1;
  scene.add(stars);

  // Site marker: a white dot in a dark collar and a pulse ring. Local +z = outward normal.
  const marker = new THREE.Group();
  const basic = (color: number, opacity = 1) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide });
  const collar = new THREE.Mesh(new THREE.CircleGeometry(1.55, 40), basic(0x000000, 0.75));
  const dot = new THREE.Mesh(new THREE.CircleGeometry(1, 40), basic(0xffffff));
  const pulse = new THREE.Mesh(new THREE.RingGeometry(0.92, 1, 64), basic(0xffffff, 0.8));
  const markerMats = [collar.material, dot.material, pulse.material] as (THREE.Material & { opacity: number })[];
  const markerBase = markerMats.map((m) => m.opacity);
  marker.add(collar, dot, pulse);
  marker.traverse((o) => (o.renderOrder = 4));
  dot.renderOrder = 5; // drawn over its collar (same plane; neither writes depth)
  scene.add(marker);
  const site = new THREE.Vector3(0, 0, 1);
  const labelPoint = new THREE.Vector3();
  let pulseT = 0;

  return {
    scene,
    labelPoint,
    setSun(unix) {
      const s = subsolarPoint(unix);
      sun.value.copy(geoToVec(s.lat, s.lon));
    },
    setSite(lat, lon) {
      site.copy(geoToVec(lat, lon));
      marker.position.copy(site).multiplyScalar(1.0016);
      marker.lookAt(site.clone().multiplyScalar(2));
    },
    setFade(f) {
      fade.value = f;
      markerMats.forEach((m, i) => (m.opacity = markerBase[i] * f));
    },
    tick(seconds, camera, scale, pixelRatio) {
      pointScale.value = scale;
      pr.value = pixelRatio;
      const d = camera.position.distanceTo(marker.position);
      const s = d * 0.0062; // about 6 px radius whatever the zoom
      collar.scale.setScalar(s);
      dot.scale.setScalar(s);
      const alt = camera.position.length() - 1;
      dotFade.value = Math.min(1, Math.max(0, (alt - 0.03) / 0.1));
      pulseT = (seconds % 2.2) / 2.2;
      pulse.scale.setScalar(s * (1.6 + 3.2 * pulseT));
      (pulse.material as THREE.MeshBasicMaterial).opacity = 0.8 * (1 - pulseT) ** 1.5 * fade.value;
      labelPoint.copy(marker.position);
    },
    dispose() {
      scene.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.Line || o instanceof THREE.Points) {
          o.geometry.dispose();
          (o.material as THREE.Material).dispose();
        }
      });
    },
  };
}
