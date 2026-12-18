import { describe, it, expect } from "vitest";
import {
  detectEngineeringEducationEvidence,
  detectPlacementDepartmentEvidence,
  detectGeographyEvidence,
  detectIcpEvidence,
} from "../src/agents/institutionEvidence.js";

describe("detectEngineeringEducationEvidence — Sprint 1.5", () => {
  it("matches when the literal phrase 'engineering college' is present", () => {
    const result = detectEngineeringEducationEvidence("Welcome to ABC Engineering College, Chennai.");
    expect(result.matched).toBe(true);
    expect(result.matchedTerms).toContain("engineering college");
  });

  it("matches alternate terminology without requiring the literal phrase (spec: Institute of Technology, Polytechnic, School of Engineering)", () => {
    expect(detectEngineeringEducationEvidence("XYZ Institute of Technology offers B.Tech programs.").matched).toBe(true);
    expect(detectEngineeringEducationEvidence("ABC Polytechnic, established 1985.").matched).toBe(true);
    expect(detectEngineeringEducationEvidence("The School of Engineering welcomes new students.").matched).toBe(true);
  });

  it("does not match unrelated institutional text (a school with no engineering signal)", () => {
    const result = detectEngineeringEducationEvidence("Springdales School offers CBSE curriculum for grades 1-12.");
    expect(result.matched).toBe(false);
    expect(result.matchedTerms).toEqual([]);
  });
});

describe("detectIcpEvidence — Sprint 1.6 (ICP-reusable, never hardcoded to one vertical)", () => {
  it("matches on the fixed engineering synonym list exactly like detectEngineeringEducationEvidence when no ICP terms are given", () => {
    const result = detectIcpEvidence("XYZ Polytechnic offers diploma programs.");
    expect(result.matched).toBe(true);
    expect(result.matchedTerms).toContain("polytechnic");
  });

  it("also matches on ICP-derived terms for a DIFFERENT vertical that the fixed engineering list would never catch", () => {
    const result = detectIcpEvidence("We are one of the leading boutique fashion retailers in the region.", [
      "boutique fashion retailers",
    ]);
    expect(result.matched).toBe(true);
    expect(result.matchedTerms).toContain("boutique fashion retailers");
  });

  it("does not match when the text carries neither the fixed nor the ICP-derived terms", () => {
    const result = detectIcpEvidence("Generic corporate homepage with no distinguishing content.", ["boutique fashion retailers"]);
    expect(result.matched).toBe(false);
  });
});

describe("detectPlacementDepartmentEvidence", () => {
  it("matches common placement-cell terminology", () => {
    expect(detectPlacementDepartmentEvidence("Our Training and Placement Cell has 95% placement record.").matched).toBe(true);
  });

  it("does not match when no placement terminology appears", () => {
    expect(detectPlacementDepartmentEvidence("We offer undergraduate and postgraduate programs.").matched).toBe(false);
  });
});

describe("detectGeographyEvidence", () => {
  it("matches when the geography string appears in the crawled text", () => {
    expect(detectGeographyEvidence("Located in Chennai, Tamil Nadu, India.", "India")).toBe(true);
  });

  it("does not match when the geography is absent", () => {
    expect(detectGeographyEvidence("Located in Toronto, Canada.", "India")).toBe(false);
  });
});
