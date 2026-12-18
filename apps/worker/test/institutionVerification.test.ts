import { describe, it, expect } from "vitest";
import { classifyInstitutionVerification } from "../src/agents/institutionVerification.js";

describe("classifyInstitutionVerification — Sprint 1.5", () => {
  it("returns 'needs_review' when no official domain was identified", () => {
    const result = classifyInstitutionVerification({ officialDomain: null, identityVerified: false, engineeringEvidence: [] });
    expect(result.status).toBe("needs_review");
    expect(result.reason).toContain("No official website");
  });

  it("returns 'needs_review' when a domain resolved but identity was never confirmed (never promotes on an unconfirmed crawl)", () => {
    const result = classifyInstitutionVerification({
      officialDomain: "example-college.edu",
      identityVerified: false,
      engineeringEvidence: [],
    });
    expect(result.status).toBe("needs_review");
    expect(result.reason).toContain("did not confirm");
  });

  it("returns 'needs_review' when identity is confirmed but no engineering-education evidence is found (e.g. a non-engineering school)", () => {
    const result = classifyInstitutionVerification({
      officialDomain: "springdales.example",
      identityVerified: true,
      engineeringEvidence: [],
    });
    expect(result.status).toBe("needs_review");
    expect(result.reason).toContain("no engineering/technical-education evidence");
  });

  it("returns 'verified_match' only when ALL three gates pass: domain resolved, identity confirmed, engineering evidence found", () => {
    const result = classifyInstitutionVerification({
      officialDomain: "vit.ac.in",
      identityVerified: true,
      engineeringEvidence: ["institute of technology", "b.tech"],
    });
    expect(result.status).toBe("verified_match");
    expect(result.reason).toContain("vit.ac.in");
    expect(result.reason).toContain("institute of technology");
  });

  it("never collapses the three distinct failure reasons into one generic message", () => {
    const noDomain = classifyInstitutionVerification({ officialDomain: null, identityVerified: false, engineeringEvidence: [] });
    const noIdentity = classifyInstitutionVerification({ officialDomain: "x.example", identityVerified: false, engineeringEvidence: [] });
    const noEvidence = classifyInstitutionVerification({ officialDomain: "x.example", identityVerified: true, engineeringEvidence: [] });
    const reasons = new Set([noDomain.reason, noIdentity.reason, noEvidence.reason]);
    expect(reasons.size).toBe(3);
  });
});
