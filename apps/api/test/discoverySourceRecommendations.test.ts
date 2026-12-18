import { describe, it, expect } from "vitest";
import {
  resolveIcpDirectoryCategory,
  resolveIcpGeography,
  resolveIcpGeographyAreasFor,
  buildIcpSearchQuery,
  type IcpForRecommendations,
} from "../src/lib/discoverySourceRecommendations.js";

function icp(overrides: Partial<IcpForRecommendations> = {}): IcpForRecommendations {
  return {
    name: "Engineering College Placement Officers",
    firmographics: { industries: ["engineering college"], geographies: ["India"] },
    ...overrides,
  };
}

describe("resolveIcpDirectoryCategory", () => {
  it("matches a real OSM category via the ICP's saved industries", () => {
    const result = resolveIcpDirectoryCategory(icp());
    expect(result.category).toBe("college");
  });

  it("matches via the ICP's own name when firmographics has no industries", () => {
    const result = resolveIcpDirectoryCategory(
      icp({ name: "University Research Offices", firmographics: { industries: [], geographies: [] } }),
    );
    expect(result.category).toBe("university");
  });

  it("maps a common education synonym to its closest real supported category", () => {
    const result = resolveIcpDirectoryCategory(
      icp({ name: "Corporate Training Providers", firmographics: { industries: ["training"], geographies: [] } }),
    );
    expect(result.category).toBe("school");
  });

  it("never guesses an unrelated category for an industry with no real match", () => {
    const result = resolveIcpDirectoryCategory(
      icp({ name: "Mobile Game Studios", firmographics: { industries: ["mobile gaming"], geographies: [] } }),
    );
    expect(result.category).toBeNull();
    expect(result.matchedFrom).toBeNull();
  });

  it("tolerates a missing firmographics row entirely", () => {
    const result = resolveIcpDirectoryCategory({ name: "Restaurants", firmographics: null });
    expect(result.category).toBe("restaurant");
  });
});

describe("resolveIcpGeography", () => {
  it("returns the ICP's own saved geography", () => {
    expect(resolveIcpGeography(icp())).toBe("India");
  });

  it("returns null for the recommendIcp placeholder 'Global (...)' rather than passing it to a connector as a real place", () => {
    expect(resolveIcpGeography(icp({ firmographics: { geographies: ["Global (no region detected)"] } }))).toBeNull();
  });

  it("returns null when nothing was saved", () => {
    expect(resolveIcpGeography(icp({ firmographics: { industries: [] } }))).toBeNull();
    expect(resolveIcpGeography({ name: "X", firmographics: null })).toBeNull();
  });

  it("also reads the singular `firmographics.geography` string shape (dashboard editor / AI ICP generator) — live bug fix: this shape was previously silently dropped", () => {
    expect(
      resolveIcpGeography(icp({ firmographics: { industries: ["engineering college"], geography: "India" } })),
    ).toBe("India");
  });
});

describe("resolveIcpGeographyAreasFor", () => {
  it("expands the live-reported composite geography into its real cities for a singular-shape ICP, dropping 'nationwide remote'", () => {
    const result = resolveIcpGeographyAreasFor(
      icp({
        firmographics: {
          industries: ["engineering college"],
          geography: "India (Bengaluru, Hyderabad, Chennai, Mumbai, Pune, Delhi NCR, and nationwide remote)",
        },
      }),
    );
    expect(result).toEqual(["Bengaluru", "Hyderabad", "Chennai", "Mumbai", "Pune", "Delhi NCR"]);
  });

  it("resolves a plain country-level ICP geography to itself", () => {
    expect(resolveIcpGeographyAreasFor(icp())).toEqual(["India"]);
  });

  it("resolves a plain city-level ICP geography to itself", () => {
    expect(
      resolveIcpGeographyAreasFor(icp({ firmographics: { industries: [], geography: "Chennai" } })),
    ).toEqual(["Chennai"]);
  });

  it("returns [] (never fabricates a place) when the ICP has no resolvable geography", () => {
    expect(resolveIcpGeographyAreasFor(icp({ firmographics: { industries: [] } }))).toEqual([]);
    expect(resolveIcpGeographyAreasFor({ name: "X", firmographics: null })).toEqual([]);
  });
});

describe("buildIcpSearchQuery", () => {
  it("builds a real, ICP-specific query combining name and geography", () => {
    expect(buildIcpSearchQuery(icp())).toBe("Engineering College Placement Officers in India");
  });

  it("splits a compound ICP name on '&' into its real components", () => {
    const query = buildIcpSearchQuery(
      icp({ name: "Engineering Colleges & Placement Offices", firmographics: { geographies: ["India"] } }),
    );
    expect(query).toBe("Engineering Colleges Placement Offices in India");
  });

  it("strips a trailing operator-bookkeeping parenthetical before building the query", () => {
    const query = buildIcpSearchQuery(
      icp({ name: "Engineering Colleges (Bulk Academy Seats)", firmographics: { geographies: [] } }),
    );
    expect(query).toBe("Engineering Colleges");
  });

  it("omits geography entirely when none is saved, never fabricating a placeholder location", () => {
    expect(buildIcpSearchQuery({ name: "Dental Clinics", firmographics: null })).toBe("Dental Clinics");
  });
});
