import { describe, expect, it } from "vitest";
import { MONGOLIA_BBOX, buildMapLinks, formatCoordinates, positionInBox, toDegrees } from "../src/map/links";

const UB = { latE7: 479_188_730, lonE7: 1_069_175_720 };

describe("map links", () => {
  it("converts 1e-7 degrees and rejects impossible positions", () => {
    expect(toDegrees(UB)).toEqual({ lat: 47.918873, lon: 106.917572 });
    expect(toDegrees({ latE7: -335_000_000, lonE7: -705_000_000 })).toEqual({ lat: -33.5, lon: -70.5 });
    expect(toDegrees({ latE7: 0, lonE7: 0 })).toBeNull();
    expect(toDegrees({ latE7: 900_000_001, lonE7: 0 })).toBeNull();
    expect(toDegrees({ latE7: 1, lonE7: 1_800_000_001 })).toBeNull();
    expect(toDegrees({ latE7: 1.5, lonE7: 1 })).toBeNull();
  });

  it("formats coordinates with 6 decimals", () => {
    expect(formatCoordinates({ lat: 47.918873, lon: 106.917572 })).toBe("47.918873, 106.917572");
    expect(formatCoordinates({ lat: -1.5, lon: 2 })).toBe("-1.500000, 2.000000");
  });

  it("builds geo:, Apple Maps and OpenStreetMap links with coordinates only", () => {
    const osm = "https://www.openstreetmap.org/?mlat=47.918873&mlon=106.917572#map=16/47.918873/106.917572";
    expect(buildMapLinks(UB, "android")).toEqual({
      native: "geo:47.918873,106.917572?q=47.918873,106.917572",
      web: osm,
    });
    expect(buildMapLinks(UB, "ios")).toEqual({
      native: "https://maps.apple.com/?ll=47.918873,106.917572&q=47.918873,106.917572&z=16",
      web: osm,
    });
    expect(buildMapLinks(UB, "web")).toEqual({ native: osm, web: osm });
    expect(buildMapLinks(UB, "web", 99)?.web).toContain("#map=19/");
    expect(buildMapLinks({ latE7: 0, lonE7: 0 }, "android")).toBeNull();
  });

  it("places a point inside Mongolia's box for the static view", () => {
    const ub = positionInBox({ lat: 47.918873, lon: 106.917572 })!;
    expect(ub.x).toBeGreaterThan(0.55);
    expect(ub.x).toBeLessThan(0.65);
    expect(ub.y).toBeGreaterThan(0.35);
    expect(ub.y).toBeLessThan(0.45);
    expect(positionInBox({ lat: MONGOLIA_BBOX.north, lon: MONGOLIA_BBOX.west })).toEqual({ x: 0, y: 0 });
    expect(positionInBox({ lat: MONGOLIA_BBOX.south, lon: MONGOLIA_BBOX.east })).toEqual({ x: 1, y: 1 });
    expect(positionInBox({ lat: 39.9, lon: 116.4 })).toBeNull();
  });
});
