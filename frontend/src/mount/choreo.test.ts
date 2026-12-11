import { describe, expect, it } from "vitest";
import { ALT_HIGH, ALT_LOW, DUR, SHOTS, alignShot, orbitLerp, toGlobeAt, toGroundAt, type Shot, type Vec } from "./choreo";

const dist = (a: Vec, b: Vec) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

describe("orbitLerp", () => {
  const a: Shot = { pos: [1, 1, 1], target: [0, 0.5, 0] };
  const b: Shot = { pos: [-2, 3, 0.5], target: [0, 1, -0.2] };

  it("starts and ends on the shots", () => {
    const s = orbitLerp(a, b, 0);
    const e = orbitLerp(a, b, 1);
    expect(dist(s.pos, a.pos)).toBeLessThan(1e-9);
    expect(dist(e.pos, b.pos)).toBeLessThan(1e-9);
    expect(dist(e.target, b.target)).toBeLessThan(1e-9);
  });

  it("changes distance geometrically, so it never cuts through the mount", () => {
    const near: Shot = { pos: [0, 0, 1], target: [0, 0, 0] };
    const far: Shot = { pos: [0, 0, 4], target: [0, 0, 0] };
    expect(dist(orbitLerp(near, far, 0.5).pos, [0, 0, 0])).toBeCloseTo(2, 9);
    for (let u = 0; u <= 1; u += 0.05) {
      const p = orbitLerp(a, b, u);
      expect(dist(p.pos, p.target)).toBeGreaterThanOrEqual(Math.min(dist(a.pos, a.target), dist(b.pos, b.target)) - 1e-9);
    }
  });

  it("swings round the shorter way", () => {
    const deg = Math.PI / 180;
    const at = (az: number): Shot => ({ pos: [Math.sin(az * deg), 0, Math.cos(az * deg)], target: [0, 0, 0] });
    const mid = orbitLerp(at(170), at(-170), 0.5).pos; // through 180°, not through 0°
    expect(mid[0]).toBeCloseTo(0, 9);
    expect(mid[2]).toBeCloseTo(-1, 9);
  });
});

describe("zoom to the globe and back", () => {
  it("fades over and climbs from low altitude to the near face", () => {
    const s = toGlobeAt(0);
    expect(s).toMatchObject({ ground: 0, fade: 0 });
    expect(s.alt).toBeCloseTo(ALT_LOW, 12);
    const e = toGlobeAt(DUR.toGlobe);
    expect(e).toMatchObject({ ground: 1, fade: 1 });
    expect(e.alt).toBeCloseTo(ALT_HIGH, 12);
    let prev = 0;
    for (let t = 0; t <= DUR.toGlobe; t += 0.1) {
      const k = toGlobeAt(t);
      expect(k.alt).toBeGreaterThanOrEqual(prev);
      prev = k.alt;
    }
  });

  it("starts from wherever the person left the globe and lands on the ground shot", () => {
    const s = toGroundAt(0, 2.5);
    expect(s.fade).toBe(1);
    expect(s.alt).toBeCloseTo(2.5, 12);
    expect(s.ground).toBe(0);
    const e = toGroundAt(DUR.toGround, 2.5);
    expect(e).toMatchObject({ fade: 0, ground: 1, turn: 1 });
    expect(e.alt).toBeCloseTo(ALT_LOW, 12);
  });
});

describe("shots", () => {
  it("has one for every preflight step", () => {
    for (const id of ["connect", "safety", "site", "level", "moves", "align", "ready"]) expect(SHOTS[id], id).toBeDefined();
    expect(SHOTS.site).toBe("globe");
  });

  it("keeps every ground camera above the ground", () => {
    for (const s of Object.values(SHOTS)) if (s !== "globe") expect(s.pos[1]).toBeGreaterThan(0.1);
  });

  it("turns the Align shot toward the stars", () => {
    const s = alignShot(1, 0); // stars toward the east (+x)
    expect(s.pos[0]).toBeLessThan(0); // camera west of the mount
    expect(s.target[0]).toBeGreaterThan(0); // looking east, upward
    expect(s.target[1]).toBeGreaterThan(s.pos[1]);
  });
});
