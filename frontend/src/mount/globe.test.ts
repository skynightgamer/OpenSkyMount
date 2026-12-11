import { describe, expect, it } from "vitest";
import { geoToVec, isLand, landDots, subsolarPoint } from "./globe";

const utc = (s: string) => Date.parse(s) / 1000;

describe("subsolarPoint", () => {
  // Solstice and equinox instants from the US Naval Observatory's 2024 table (to the minute).
  it("reaches the tropics at the solstices and the equator at the equinox", () => {
    expect(subsolarPoint(utc("2024-06-20T20:51:00Z")).lat).toBeCloseTo(23.44, 1);
    expect(subsolarPoint(utc("2024-12-21T09:21:00Z")).lat).toBeCloseTo(-23.44, 1);
    expect(Math.abs(subsolarPoint(utc("2024-03-20T03:06:00Z")).lat)).toBeLessThan(0.05);
  });

  // At 12:00 UTC the Sun is overhead at longitude -15° per hour of the equation of time (apparent minus mean solar
  // time): +16 min 26 s on 3 November, -14 min 13 s on 11 February (published equation-of-time tables).
  it("follows the equation of time in longitude", () => {
    expect(subsolarPoint(utc("2024-11-03T12:00:00Z")).lon).toBeCloseTo(-(16 + 26 / 60) / 4, 1);
    expect(subsolarPoint(utc("2024-02-11T12:00:00Z")).lon).toBeCloseTo((14 + 13 / 60) / 4, 1);
  });

  it("moves 15° west per hour", () => {
    const a = subsolarPoint(utc("2024-11-03T12:00:00Z")).lon;
    const b = subsolarPoint(utc("2024-11-03T13:00:00Z")).lon;
    expect(a - b).toBeCloseTo(15, 1);
  });
});

describe("land mask", () => {
  it("knows land from sea", () => {
    for (const [lat, lon] of [[52.52, 13.405], [23, 10], [-25, 134], [72, -40], [-85, 0], [40, -100], [-10, -55]]) expect(isLand(lat, lon), `${lat},${lon}`).toBe(true);
    for (const [lat, lon] of [[0, -150], [30, -40], [-40, 80], [10, 160], [-60, -30], [85, 0]]) expect(isLand(lat, lon), `${lat},${lon}`).toBe(false);
  });

  it("covers about 29 % of the sphere, as land does", () => {
    const n = 20000;
    expect(landDots(n).length / 3 / n).toBeGreaterThan(0.26);
    expect(landDots(n).length / 3 / n).toBeLessThan(0.32);
  });
});

describe("geoToVec", () => {
  it("puts north up, 0° E toward +z and 90° E toward +x", () => {
    const close = (v: { x: number; y: number; z: number }, x: number, y: number, z: number) => {
      expect(v.x).toBeCloseTo(x, 9);
      expect(v.y).toBeCloseTo(y, 9);
      expect(v.z).toBeCloseTo(z, 9);
    };
    close(geoToVec(0, 0), 0, 0, 1);
    close(geoToVec(0, 90), 1, 0, 0);
    close(geoToVec(90, 45), 0, 1, 0);
    expect(geoToVec(10, 20, 2).length()).toBeCloseTo(2, 9);
  });
});
