import { describe, it, expect } from "vitest";
import {
  extractIcpGeographyTexts,
  resolveIcpGeographyText,
  parseGeographyAreas,
  resolveIcpGeographyAreas,
} from "../src/lib/icpGeographyResolution.js";

describe("extractIcpGeographyTexts / resolveIcpGeographyText (dual firmographics shape)", () => {
  it("reads the singular `geography` string shape (dashboard editor / AI ICP generator)", () => {
    expect(resolveIcpGeographyText({ geography: "India" })).toBe("India");
  });

  it("reads the plural `geographies` array shape (growthAnalyzer's accept-ICP flow)", () => {
    expect(resolveIcpGeographyText({ geographies: ["Austin, TX"] })).toBe("Austin, TX");
  });

  it("prefers the singular shape when both are somehow present, merging both as distinct entries", () => {
    expect(extractIcpGeographyTexts({ geography: "India", geographies: ["Germany"] })).toEqual(["India", "Germany"]);
  });

  it("returns null/[] when firmographics has no real geography at all", () => {
    expect(resolveIcpGeographyText(null)).toBeNull();
    expect(resolveIcpGeographyText({})).toBeNull();
    expect(resolveIcpGeographyText({ geography: "" })).toBeNull();
    expect(extractIcpGeographyTexts(undefined)).toEqual([]);
  });

  it("never treats recommendIcp's 'Global (...)' placeholder as a real geography", () => {
    expect(resolveIcpGeographyText({ geography: "Global (no specific geography detected)" })).toBeNull();
    expect(resolveIcpGeographyText({ geographies: ["Global (no specific geography detected)"] })).toBeNull();
  });
});

describe("parseGeographyAreas (the composite-string Overpass can't match)", () => {
  it("splits the exact live-reported composite geography into its real cities, dropping 'nationwide remote'", () => {
    const raw = "India (Bengaluru, Hyderabad, Chennai, Mumbai, Pune, Delhi NCR, and nationwide remote)";
    expect(parseGeographyAreas(raw)).toEqual(["Bengaluru", "Hyderabad", "Chennai", "Mumbai", "Pune", "Delhi NCR"]);
  });

  it("resolves a country-only geography (no parenthetical) to itself, unchanged", () => {
    expect(parseGeographyAreas("India")).toEqual(["India"]);
  });

  it("resolves a city-only geography (no parenthetical) to itself, unchanged", () => {
    expect(parseGeographyAreas("Chennai")).toEqual(["Chennai"]);
  });

  it("falls back to the bare country when the parenthetical has no real city, only a remote/nationwide fragment", () => {
    expect(parseGeographyAreas("India (nationwide remote)")).toEqual(["India"]);
    expect(parseGeographyAreas("India (remote)")).toEqual(["India"]);
  });

  it("never treats 'remote'/'nationwide remote' alone (no country) as a physical location", () => {
    expect(parseGeographyAreas("remote")).toEqual([]);
    expect(parseGeographyAreas("nationwide remote")).toEqual([]);
    expect(parseGeographyAreas("")).toEqual([]);
  });

  it("splits on 'and' as well as commas, and dedupes case-insensitively", () => {
    expect(parseGeographyAreas("USA (Austin and Dallas)")).toEqual(["Austin", "Dallas"]);
    expect(parseGeographyAreas("India (Chennai, chennai, Pune)")).toEqual(["Chennai", "Pune"]);
  });
});

describe("resolveIcpGeographyAreas (full resolution from firmographics)", () => {
  it("resolves the real live scenario end to end: singular composite geography -> 6 real cities", () => {
    const firmographics = {
      geography: "India (Bengaluru, Hyderabad, Chennai, Mumbai, Pune, Delhi NCR, and nationwide remote)",
    };
    expect(resolveIcpGeographyAreas(firmographics)).toEqual([
      "Bengaluru",
      "Hyderabad",
      "Chennai",
      "Mumbai",
      "Pune",
      "Delhi NCR",
    ]);
  });

  it("resolves a country-only ICP geography", () => {
    expect(resolveIcpGeographyAreas({ geography: "India" })).toEqual(["India"]);
  });

  it("resolves a city-only ICP geography", () => {
    expect(resolveIcpGeographyAreas({ geography: "Chennai" })).toEqual(["Chennai"]);
  });

  it("returns [] (never fabricates a place) when the ICP has no saved geography at all", () => {
    expect(resolveIcpGeographyAreas(null)).toEqual([]);
    expect(resolveIcpGeographyAreas({})).toEqual([]);
    expect(resolveIcpGeographyAreas({ geography: "" })).toEqual([]);
  });

  it("returns [] when the ICP only ever said 'nationwide remote', never guessing the user's own location", () => {
    expect(resolveIcpGeographyAreas({ geography: "nationwide remote" })).toEqual([]);
  });

  it("also resolves the plural geographies[] shape into real areas", () => {
    expect(resolveIcpGeographyAreas({ geographies: ["USA (Austin, Dallas)"] })).toEqual(["Austin", "Dallas"]);
  });
});
