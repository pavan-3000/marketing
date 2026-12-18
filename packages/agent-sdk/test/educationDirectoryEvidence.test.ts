import { describe, it, expect, vi } from "vitest";
import {
  recordDirectoryEvidence,
  recordDirectoryEvidenceIfApplicable,
} from "../src/lib/educationDirectoryEvidence.js";
import type { OfficialDirectorySource, DirectoryLookupOutcome } from "../src/connectors/officialDirectorySource.js";

const ORG = { tenantId: "t1", projectId: "p1", organizationId: "o1" };

function fakeSource(): OfficialDirectorySource {
  return {
    name: "aishe_aikosh",
    displayName: "AISHE Higher Education Directory (via Government of India AIKosh)",
    category: "india_higher_education",
    lookup: vi.fn(),
  };
}

function matchedOutcome(overrides: Partial<DirectoryLookupOutcome> = {}): DirectoryLookupOutcome {
  return {
    status: "matched",
    record: {
      publishedName: "Test Engineering College",
      category: "Engineering",
      location: "Pune, Maharashtra",
      officialWebsite: null,
      recognitionStatus: "Affiliated to: University of Pune (State University)",
      sourceIdentifier: "C-12345",
    },
    sourceUrl: "https://aikosh.indiaai.gov.in/home/datasets/details/all_colleges_as_per_aishe_dashboard_3.html",
    sourceVersion: "27 Nov 2026",
    retrievedAt: "2026-12-02T10:00:00.000Z",
    freshnessNote: "AISHE institutional directory data ... not a real-time registry.",
    reason: null,
    ...overrides,
  };
}

describe("recordDirectoryEvidence", () => {
  it("inserts a single organization_verification_evidence row with evidence_type official_directory_match", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const source = fakeSource();

    await recordDirectoryEvidence({ query }, ORG, source, matchedOutcome());

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO organization_verification_evidence/);
    expect(params).toEqual([
      "t1",
      "p1",
      "o1",
      "official_directory_match",
      "https://aikosh.indiaai.gov.in/home/datasets/details/all_colleges_as_per_aishe_dashboard_3.html",
      "aishe_aikosh",
      expect.stringContaining("Test Engineering College"),
      expect.stringContaining("not a real-time registry"),
      "supports",
      "medium",
      null,
    ]);
  });

  it("maps a no_match outcome to verification_result=inconclusive, confidence=low", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const source = fakeSource();
    const outcome: DirectoryLookupOutcome = {
      status: "no_match",
      record: null,
      sourceUrl: "https://aikosh.indiaai.gov.in/home/datasets/details/all_colleges_as_per_aishe_dashboard_3.html",
      sourceVersion: null,
      retrievedAt: "2026-12-02T10:00:00.000Z",
      freshnessNote: "note",
      reason: "No match found.",
    };

    await recordDirectoryEvidence({ query }, ORG, source, outcome);

    const [, params] = query.mock.calls[0];
    expect(params[8]).toBe("inconclusive");
    expect(params[9]).toBe("low");
  });
});

describe("recordDirectoryEvidenceIfApplicable", () => {
  it("skips writing evidence (but still returns the outcome) when the source reports not_configured", async () => {
    const query = vi.fn();
    const source = fakeSource();
    (source.lookup as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "not_configured",
      record: null,
      sourceUrl: "https://aikosh.indiaai.gov.in/",
      sourceVersion: null,
      retrievedAt: "2026-12-02T10:00:00.000Z",
      freshnessNote: "note",
      reason: "No snapshot configured.",
    } satisfies DirectoryLookupOutcome);

    const outcome = await recordDirectoryEvidenceIfApplicable({ query }, ORG, source, "Test College");

    expect(query).not.toHaveBeenCalled();
    expect(outcome.status).toBe("not_configured");
  });

  it("skips writing evidence when the source is unreachable (never records a transient failure as contradicting evidence)", async () => {
    const query = vi.fn();
    const source = fakeSource();
    (source.lookup as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "source_unreachable",
      record: null,
      sourceUrl: "https://aikosh.indiaai.gov.in/",
      sourceVersion: null,
      retrievedAt: "2026-12-02T10:00:00.000Z",
      freshnessNote: "note",
      reason: "Network error.",
    } satisfies DirectoryLookupOutcome);

    await recordDirectoryEvidenceIfApplicable({ query }, ORG, source, "Test College");
    expect(query).not.toHaveBeenCalled();
  });

  it("writes evidence for a real matched outcome", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const source = fakeSource();
    (source.lookup as ReturnType<typeof vi.fn>).mockResolvedValue(matchedOutcome());

    const outcome = await recordDirectoryEvidenceIfApplicable({ query }, ORG, source, "Test Engineering College", {
      state: "Maharashtra",
    });

    expect(query).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe("matched");
    expect(source.lookup).toHaveBeenCalledWith("Test Engineering College", { state: "Maharashtra" });
  });
});
