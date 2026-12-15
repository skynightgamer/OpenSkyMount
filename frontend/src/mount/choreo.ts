// Camera work of the preflight check's 3D stage (D61): one shot per step, smooth flights between them, and the zoom
// out from the mount to the globe (and back) on the Site & time step. Pure functions, so they can be unit tested.
// Ground frame (three.js): +x east, +y up, -z north, metres; the mount stands at the origin.

export type Vec = [number, number, number];

export interface Shot {
  pos: Vec;
  target: Vec;
  /** Slow automatic orbit (OrbitControls autoRotateSpeed); none when absent. */
  spin?: number;
  /** Lowest the camera may be dragged, as OrbitControls' maxPolarAngle in fractions of pi. */
  maxPolar?: number;
}

/** Where the first flight starts: far out and high, so the stage opens by flying in to the mount. */
export const INTRO: Shot = { pos: [7.5, 5.8, 9.5], target: [0, 0.7, 0] };
/** Straight above the mount, north up on screen, the hand-over point to the globe. */
export const TOP_DOWN: Shot = { pos: [0, 26, 0.06], target: [0, 0.45, 0] };

/** Shots by step id; "globe" puts the step on the Earth. */
export const SHOTS: Record<string, Shot | "globe"> = {
  connect: { pos: [1.75, 1.3, 2.35], target: [0, 0.62, 0], spin: 0.5 },
  safety: { pos: [1.7, 1.75, 1.95], target: [0, 0.68, 0] },
  site: "globe",
  level: { pos: [-1.65, 1.6, 2.05], target: [0, 0.42, -0.3] },
  moves: { pos: [0.3, 3.15, -3.85], target: [0, 1.1, 0.3] },
  align: { pos: [0.95, 0.45, 1.75], target: [0, 1.05, -0.4], maxPolar: 0.7 },
  ready: { pos: [2.3, 1.45, 2.6], target: [0, 0.75, 0], spin: 0.35 },
};

/** The Align shot turned toward where the bright stars are: low on the far side of the mount, looking up past it
 * toward the mean horizontal direction (x, z) of the stars. */
export function alignShot(x: number, z: number): Shot {
  const n = Math.hypot(x, z);
  if (n < 1e-6) return SHOTS.align as Shot;
  const [ux, uz] = [x / n, z / n];
  return { pos: [-ux * 2.6 - uz * 0.7, 0.2, -uz * 2.6 + ux * 0.7], target: [ux * 0.5, 1.5, uz * 0.5], maxPolar: 0.75 };
}

/** Globe camera altitudes, in Earth radii: where the zoom out starts and where it settles (the near face only). */
export const ALT_LOW = 0.01;
export const ALT_HIGH = 1.35;

/** Nominal durations in seconds (scaled down when the person prefers reduced motion). */
export const DUR = { intro: 2.6, ground: 1.8, toGlobe: 3.2, toGround: 3.0 };

export const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
export const phase = (t: number, a: number, b: number) => clamp01((t - a) / (b - a));
export const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
export const easeIn = (t: number) => t * t * t;
export const easeOut = (t: number) => 1 - (1 - t) ** 3;
/** Geometric interpolation: equal ratios in equal times, the feel of a map zoom. */
export const logLerp = (a: number, b: number, u: number) => a * (b / a) ** u;

function toSpherical(o: Vec): [number, number, number] {
  const r = Math.hypot(o[0], o[1], o[2]);
  return [r, Math.atan2(o[0], o[2]), Math.asin(Math.max(-1, Math.min(1, o[1] / r)))];
}

/** Camera between two shots: the look-at point moves in a straight line while the camera swings around it (azimuth
 * the shorter way, elevation linearly, distance geometrically), so a flight never cuts through the mount. */
export function orbitLerp(a: Shot, b: Shot, u: number): { pos: Vec; target: Vec } {
  const target: Vec = [0, 1, 2].map((i) => a.target[i] + (b.target[i] - a.target[i]) * u) as Vec;
  const [ra, aa, ea] = toSpherical([a.pos[0] - a.target[0], a.pos[1] - a.target[1], a.pos[2] - a.target[2]]);
  const [rb, ab, eb] = toSpherical([b.pos[0] - b.target[0], b.pos[1] - b.target[1], b.pos[2] - b.target[2]]);
  let d = ab - aa;
  d = ((((d + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
  const r = logLerp(ra, rb, u);
  const az = aa + d * u;
  const el = ea + (eb - ea) * u;
  return { target, pos: [target[0] + r * Math.cos(el) * Math.sin(az), target[1] + r * Math.sin(el), target[2] + r * Math.cos(el) * Math.cos(az)] };
}

/** Zoom out, t seconds in: ground camera progress toward TOP_DOWN, globe fade (from fade0) and globe altitude. */
export function toGlobeAt(t: number, fade0 = 0): { ground: number; fade: number; alt: number } {
  return {
    ground: easeIn(phase(t, 0, 1.0)),
    fade: fade0 + (1 - fade0) * easeInOut(phase(t, 0.75, 1.1)),
    alt: logLerp(ALT_LOW, ALT_HIGH, easeOut(phase(t, 0.8, DUR.toGlobe))),
  };
}

/** Zoom back in, t seconds in: the globe turns to the site and descends, fades out, then the ground camera flies from
 * TOP_DOWN to the next shot. */
export function toGroundAt(t: number, alt0: number, fade0 = 1): { turn: number; alt: number; fade: number; ground: number } {
  return {
    turn: easeInOut(phase(t, 0, 1.2)),
    alt: logLerp(alt0, ALT_LOW, easeIn(phase(t, 0, 1.5))),
    fade: fade0 * (1 - easeInOut(phase(t, 1.3, 1.65))),
    ground: easeOut(phase(t, 1.4, DUR.toGround)),
  };
}
