// The swing zone on the preflight's Safety step: the room the payload needs, as a glass dome with a fine graticule
// and a slow rising scan, a hatched keep-clear band on the ground, and the two ways the tube can move. Built at
// radius 1 around the altitude axis and scaled to the payload's reach. It turns red while E-STOP is active.
import * as THREE from "three";

const DEG = Math.PI / 180;
const WHITE = 0xffffff;
const RED = 0xff453a;
const SKIRT = 12; // degrees the dome reaches below the altitude axis
export const BAND = 1.18; // outer edge of the keep-clear band, in swing radii
const SCAN_SECONDS = 4.5;

const DOME_VERTEX = `
  varying vec3 vP; varying vec3 vN; varying vec3 vView;
  void main() {
    vP = position;
    vN = normalize(normalMatrix * normal);
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vView = -mv.xyz;
    gl_Position = projectionMatrix * mv;
  }`;

const DOME_FRAGMENT = `
  uniform vec3 uColor; uniform float uOpacity; uniform float uBoost; uniform float uScan;
  varying vec3 vP; varying vec3 vN; varying vec3 vView;
  float grid(float v) { return 1.0 - min(abs(fract(v - 0.5) - 0.5) / max(fwidth(v), 1e-4), 1.0); }
  void main() {
    vec3 p = normalize(vP);
    float rim = pow(1.0 - abs(dot(normalize(vN), normalize(vView))), 2.6);
    float el = asin(clamp(p.y, -1.0, 1.0)) / ${(15 * DEG).toFixed(6)};
    float az = atan(p.x, -p.z) / ${(15 * DEG).toFixed(6)};
    float fine = max(grid(el), grid(az) * step(p.y, 0.97));
    float major = max(grid(el / 3.0), grid(az / 6.0) * step(p.y, 0.99));
    float behind = gl_FrontFacing ? 1.0 : 0.45;
    float scan = 0.0;
    if (uScan >= 0.0) {
      float d = uScan - p.y;
      scan = (d >= 0.0 ? exp(-d * 11.0) : exp(d * 90.0)) * (1.0 - uScan) * 0.3;
    }
    float a = 0.012 + rim * 0.34 + (fine * 0.07 + major * 0.11) * behind + scan * behind;
    gl_FragColor = vec4(uColor, a * uBoost * uOpacity);
  }`;

const BAND_VERTEX = `
  varying vec2 vP;
  void main() {
    vP = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

const BAND_FRAGMENT = `
  uniform vec3 uColor; uniform float uOpacity; uniform float uBoost;
  varying vec2 vP;
  void main() {
    float r = length(vP);
    float v = atan(vP.y, vP.x) * ${(72 / (2 * Math.PI)).toFixed(6)} + r * 9.0;
    float d = abs(fract(v) - 0.5) - 0.25;
    float stripe = clamp(0.5 - d / max(fwidth(v), 1e-4), 0.0, 1.0);
    float fade = 1.0 - smoothstep(1.08, ${BAND.toFixed(3)}, r);
    gl_FragColor = vec4(uColor, (0.03 + stripe * 0.14) * fade * uBoost * uOpacity);
  }`;

function shader(vertexShader: string, fragmentShader: string): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: { uColor: { value: new THREE.Color(WHITE) }, uOpacity: { value: 0 }, uBoost: { value: 1 }, uScan: { value: -1 } },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

const onCircle = (r: number, a: number, y = 0) => new THREE.Vector3(r * Math.sin(a), y, -r * Math.cos(a));

export function buildSwingZone() {
  const dome = new THREE.Group(); // centred on the altitude axis
  const ground = new THREE.Group();
  const turn = new THREE.Group(); // follows the azimuth axis
  dome.add(turn);

  const glass = shader(DOME_VERTEX, DOME_FRAGMENT);
  dome.add(new THREE.Mesh(new THREE.SphereGeometry(1, 96, 48, 0, Math.PI * 2, 0, (90 + SKIRT) * DEG), glass));
  const band = shader(BAND_VERTEX, BAND_FRAGMENT);
  const bandMesh = new THREE.Mesh(new THREE.RingGeometry(1, BAND, 128, 1), band);
  bandMesh.rotation.x = -Math.PI / 2;
  bandMesh.position.y = 0.003;
  ground.add(bandMesh);

  const flat: (THREE.LineBasicMaterial | THREE.MeshBasicMaterial)[] = [];
  const line = (opacity: number) => {
    const m = new THREE.LineBasicMaterial({ color: WHITE, transparent: true, opacity });
    flat.push(m);
    return m;
  };
  const solid = (opacity: number) => {
    const m = new THREE.MeshBasicMaterial({ color: WHITE, transparent: true, opacity, depthWrite: false });
    flat.push(m);
    return m;
  };
  const circle = (r: number, y: number, mat: THREE.LineBasicMaterial) =>
    new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(Array.from({ length: 144 }, (_, i) => onCircle(r, (i / 144) * 2 * Math.PI, y))), mat);

  // Ground: the edge of the swing zone with a tick every 5 degrees, and the outer limit of the band.
  ground.add(circle(1, 0.006, line(0.75)), circle(BAND, 0.006, line(0.22)));
  const ticks: THREE.Vector3[] = [];
  for (let d = 0; d < 360; d += 5) ticks.push(onCircle(1, d * DEG, 0.006), onCircle(d % 30 ? 1.035 : 1.08, d * DEG, 0.006));
  ground.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(ticks), line(0.4)));

  // The rim of the dome, and how the tube moves: over the top (altitude) and round (azimuth).
  dome.add(circle(1, Math.sin(-SKIRT * DEG), line(0.3)));
  const head = (at: THREE.Vector3, toward: THREE.Vector3) => {
    const cone = new THREE.Mesh(new THREE.ConeGeometry(0.028, 0.085, 16), solid(0.9));
    cone.position.copy(at);
    cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), toward.clone().normalize());
    return cone;
  };
  const over = (a: number) => new THREE.Vector3(0, Math.sin(a), -Math.cos(a)); // altitude a in the tube's plane
  const [lo, hi] = [6 * DEG, 84 * DEG];
  turn.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(Array.from({ length: 49 }, (_, i) => over(lo + ((hi - lo) * i) / 48))), line(0.85)));
  turn.add(head(over(hi), new THREE.Vector3(0, Math.cos(hi), Math.sin(hi))), head(over(lo), new THREE.Vector3(0, -Math.cos(lo), -Math.sin(lo))));
  const [from, to] = [20 * DEG, 85 * DEG];
  turn.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(Array.from({ length: 49 }, (_, i) => onCircle(1, from + ((to - from) * i) / 48))), line(0.85)));
  turn.add(head(onCircle(1, to), new THREE.Vector3(Math.cos(to), 0, Math.sin(to))), head(onCircle(1, from), new THREE.Vector3(-Math.cos(from), 0, -Math.sin(from))));

  return {
    dome,
    ground,
    setRadius(r: number) {
      dome.scale.setScalar(r);
      ground.scale.set(r, 1, r);
    },
    setHeading(rotationY: number) {
      turn.rotation.y = rotationY;
    },
    setStopped(on: boolean) {
      const color = on ? RED : WHITE;
      for (const m of flat) m.color.set(color);
      for (const m of [glass, band]) {
        m.uniforms.uColor.value.set(color);
        m.uniforms.uBoost.value = on ? 1.7 : 1;
      }
    },
    /** Call before each frame: copies the fade into the shaders and moves the scan (time < 0: no scan). */
    sync(time: number) {
      for (const m of [glass, band]) m.uniforms.uOpacity.value = m.opacity;
      glass.uniforms.uScan.value = time < 0 ? -1 : (time / SCAN_SECONDS) % 1;
    },
  };
}
