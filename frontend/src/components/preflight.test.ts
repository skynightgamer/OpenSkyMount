import { beforeEach, describe, expect, it } from "vitest";
import type { MountSnapshot } from "../store";
import { RANGE_STOPS, arrivedAt, azDiff, setTourAtStartup, tourAtStartup } from "./Preflight";

/** The fixed position an "altaz:alt,az" id names. */
function fixed(id: string): { alt: number; az: number } {
  const [alt, az] = id.slice(6).split(",").map(Number);
  return { alt, az };
}

function mount(mode: string, alt: number, az: number, target: string | null, moving = false): MountSnapshot {
  return {
    mode,
    driver: { alt_moving: moving, az_moving: moving },
    position: { alt, az, alt_axis: alt, az_axis: az, alt_rate: 0, az_rate: 0 },
    target: target ? { id: target, name: target, kind: "altaz", type: "", magnitude: null, constellation: null, ...fixed(target), alt_rate: 0, az_rate: 0 } : null,
  } as unknown as MountSnapshot;
}

describe("preflight range stops", () => {
  it("measures azimuth differences across north", () => {
    expect(azDiff(359.5, 0.5)).toBeCloseTo(1);
    expect(azDiff(10, 350)).toBeCloseTo(20);
    expect(azDiff(90, 270)).toBeCloseTo(180);
    expect(azDiff(-90, 270)).toBeCloseTo(0);
  });

  it("counts a stop only once the mount has stopped on it", () => {
    const east = RANGE_STOPS[0];
    expect(arrivedAt(mount("slewing", 30, 90, east.id), east)).toBe(false);
    expect(arrivedAt(mount("emergency_stop", 30, 90, east.id), east)).toBe(false);
    expect(arrivedAt(mount("idle", 30, 90, east.id, true), east)).toBe(false);
    expect(arrivedAt(mount("idle", 30.2, 89.6, east.id), east)).toBe(true);
    expect(arrivedAt(mount("idle", 30, 90, "altaz:30.0000,90.0000"), east)).toBe(true); // id as the server writes it
    expect(arrivedAt(mount("idle", 30, 90, "altaz:45,180"), RANGE_STOPS[1])).toBe(false); // target elsewhere
    expect(arrivedAt(mount("idle", 25, 90, east.id), east)).toBe(false);
    expect(arrivedAt(null, east)).toBe(false);
  });

  it("keeps every stop well above the horizon and spread in azimuth", () => {
    for (const s of RANGE_STOPS) expect(s.alt).toBeGreaterThanOrEqual(30);
    expect(new Set(RANGE_STOPS.map((s) => s.az)).size).toBe(RANGE_STOPS.length);
  });
});

describe("startup preference", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
  });

  it("opens at startup by default and can be turned off and on", () => {
    expect(tourAtStartup()).toBe(true);
    setTourAtStartup(false);
    expect(tourAtStartup()).toBe(false);
    setTourAtStartup(true);
    expect(tourAtStartup()).toBe(true);
  });
});
