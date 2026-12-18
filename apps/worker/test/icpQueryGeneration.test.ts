import { describe, it, expect } from "vitest";
import { generateIcpSearchQueries, generateIcpEvidenceTerms } from "../src/agents/icpQueryGeneration.js";

const ENGINEERING_ICP = {
  name: "Engineering Colleges & Placement Offices (Bulk Academy Seats)",
  firmographics: { geography: "India" },
};

describe("generateIcpSearchQueries — Sprint 1.6", () => {
  it("strips a trailing parenthetical qualifier and appends the target geography", () => {
    const queries = generateIcpSearchQueries(ENGINEERING_ICP);
    expect(queries[0]).toBe("Engineering Colleges & Placement Offices in India");
  });

  it("also generates narrower queries for each compound component (live root-cause fix: a bare 'college placement departments' query matched MBA colleges too)", () => {
    const queries = generateIcpSearchQueries(ENGINEERING_ICP);
    expect(queries).toContain("Engineering Colleges in India");
    expect(queries).toContain("Placement Offices in India");
    expect(queries).not.toContain("college training and placement departments India");
  });

  it("works for a completely different ICP name without any engineering-specific hardcoding", () => {
    const retailIcp = { name: "Boutique Fashion Retailers", firmographics: { geography: "Austin, Texas" } };
    const queries = generateIcpSearchQueries(retailIcp);
    expect(queries[0]).toBe("Boutique Fashion Retailers in Austin, Texas");
  });

  it("omits the geography suffix when none is set on the ICP", () => {
    const noGeo = { name: "Engineering Colleges", firmographics: null };
    expect(generateIcpSearchQueries(noGeo)).toEqual(["Engineering Colleges"]);
  });

  it("respects the maxQueries cap", () => {
    const threeWay = { name: "Colleges & Universities and Institutes", firmographics: { geography: "India" } };
    const queries = generateIcpSearchQueries(threeWay, 2);
    expect(queries).toHaveLength(2);
  });

  it("never duplicates a query that's identical across the combined and single-part cases", () => {
    const singlePart = { name: "Engineering Colleges", firmographics: { geography: "India" } };
    const queries = generateIcpSearchQueries(singlePart);
    expect(queries).toEqual(["Engineering Colleges in India"]);
  });
});

describe("generateIcpEvidenceTerms — Sprint 1.6", () => {
  it("derives lowercase evidence terms from the ICP's own compound name", () => {
    expect(generateIcpEvidenceTerms(ENGINEERING_ICP)).toEqual(["engineering colleges", "placement offices"]);
  });

  it("works for a non-education ICP without any hardcoded vertical", () => {
    const icp = { name: "Boutique Fashion Retailers", firmographics: null };
    expect(generateIcpEvidenceTerms(icp)).toEqual(["boutique fashion retailers"]);
  });
});
