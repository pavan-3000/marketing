import { describe, it, expect } from "vitest";
import {
  brokenLinkStatusCode,
  buildRecommendedActions,
  filterKeywords,
  honestIssueTitle,
  humanizeIssueType,
  isInconclusiveLinkCheck,
  isLimitedCoverage,
  isPhraseKeyword,
  isSiteAuditIssueArray,
  limitedCoverageMessage,
  type GrowthAnalysisLike,
} from "./websiteAnalysisLogic";

describe("humanizeIssueType", () => {
  it("maps known SiteAuditIssue issueType values to a readable title", () => {
    expect(humanizeIssueType("broken_link")).toBe("Broken link");
    expect(humanizeIssueType("missing_meta_description")).toBe("Missing meta description");
    expect(humanizeIssueType("missing_sitemap")).toBe("No sitemap.xml found");
  });

  it("falls back to a readable title-case version for an unrecognized issueType rather than hiding it", () => {
    expect(humanizeIssueType("some_new_issue")).toBe("Some New Issue");
  });
});

describe("honestIssueTitle / isInconclusiveLinkCheck / brokenLinkStatusCode", () => {
  it("never labels an inconclusive network failure as a confirmed broken link — real siteAudit.ts detail text for linkStatus.status === 0", () => {
    const detail = "Request failed (network error, timeout, or unreachable).";
    expect(isInconclusiveLinkCheck(detail)).toBe(true);
    expect(brokenLinkStatusCode(detail)).toBeNull();
    expect(honestIssueTitle("broken_link", detail)).toBe("Could not verify this URL (network error/timeout)");
  });

  it("also treats a thrown fetch exception as inconclusive, not a confirmed broken link", () => {
    const detail = "Could not fetch page content: AbortError: The operation was aborted.";
    expect(isInconclusiveLinkCheck(detail)).toBe(true);
    expect(honestIssueTitle("broken_link", detail)).toBe("Could not verify this URL (network error/timeout)");
  });

  it("labels a real non-2xx HTTP response as a confirmed broken link with its real status code", () => {
    expect(brokenLinkStatusCode("Returned HTTP 404.")).toBe(404);
    expect(honestIssueTitle("broken_link", "Returned HTTP 404.")).toBe("Confirmed broken link (HTTP 404)");
    expect(honestIssueTitle("broken_link", "Returned HTTP 500 on GET.")).toBe("Confirmed broken link (HTTP 500)");
  });

  it("leaves every other issueType's title unchanged", () => {
    expect(honestIssueTitle("missing_title", "Page has no <title> element (or it is empty).")).toBe("Missing page title");
  });
});

describe("isSiteAuditIssueArray", () => {
  it("detects the real raw shape growth_recommendations.detail takes for a 'conversion_opportunity' row (JSON.stringify(highSeverityIssues) in apps/api/src/routes/growthAnalyzer.ts) — this is the exact bug from the reported raw-JSON issue card", () => {
    const detail = [
      {
        url: "https://devlauch.com",
        detail: "Request failed (network error, timeout, or unreachable).",
        severity: "high",
        issueType: "broken_link",
      },
    ];
    expect(isSiteAuditIssueArray(detail)).toBe(true);
  });

  it("rejects a plain { description } detail object (every other recommendation type) and an empty array", () => {
    expect(isSiteAuditIssueArray({ description: "Some recommendation detail" })).toBe(false);
    expect(isSiteAuditIssueArray([])).toBe(false);
    expect(isSiteAuditIssueArray(null)).toBe(false);
    expect(isSiteAuditIssueArray("a string")).toBe(false);
  });
});

describe("isLimitedCoverage / limitedCoverageMessage", () => {
  it("flags 0 or 1 crawled pages as limited coverage", () => {
    expect(isLimitedCoverage(0)).toBe(true);
    expect(isLimitedCoverage(1)).toBe(true);
    expect(isLimitedCoverage(2)).toBe(false);
  });

  it("gives an honest, distinct message for zero vs one crawled page", () => {
    expect(limitedCoverageMessage(0, 0)).toMatch(/No pages were crawled/);
    expect(limitedCoverageMessage(1, 5)).toMatch(/Only 1 page was crawled/);
    expect(limitedCoverageMessage(1, 5)).toMatch(/5 pages were discovered/);
  });
});

describe("isPhraseKeyword", () => {
  it("classifies a keyword as a phrase purely by whether it contains a space", () => {
    expect(isPhraseKeyword("devops training")).toBe(true);
    expect(isPhraseKeyword("devops")).toBe(false);
  });
});

describe("filterKeywords", () => {
  const keywords = [
    { keyword: "devops training", frequency: 4 },
    { keyword: "pipeline", frequency: 10 },
    { keyword: "academy", frequency: 3 },
  ];

  it("returns everything for an empty query", () => {
    expect(filterKeywords(keywords, "")).toEqual(keywords);
  });

  it("filters case-insensitively by substring", () => {
    expect(filterKeywords(keywords, "DEVOPS")).toEqual([{ keyword: "devops training", frequency: 4 }]);
  });

  it("returns an empty array when nothing matches", () => {
    expect(filterKeywords(keywords, "nonexistent")).toEqual([]);
  });
});

function baseAnalysis(overrides: Partial<GrowthAnalysisLike> = {}): GrowthAnalysisLike {
  return {
    status: "completed",
    pages_crawled: 5,
    pages_discovered: 5,
    content_gaps: [],
    conversion_opportunities: [],
    recommended_icp: { industries: [], geographies: ["Global (no specific geography detected)"], segments: [], rationale: "" },
    ...overrides,
  };
}

describe("buildRecommendedActions", () => {
  it("returns only a re-run action for a failed analysis", () => {
    const actions = buildRecommendedActions({
      analysis: baseAnalysis({ status: "failed" }),
      icpReviewed: false,
      trackedCompetitorsCount: 0,
    });
    expect(actions).toHaveLength(1);
    expect(actions[0].id).toBe("retry-failed");
  });

  it("prioritizes high-severity conversion issues first", () => {
    const actions = buildRecommendedActions({
      analysis: baseAnalysis({ conversion_opportunities: [{ severity: "high" }, { severity: "low" }] }),
      icpReviewed: false,
      trackedCompetitorsCount: 1,
    });
    expect(actions[0].id).toBe("fix-high-severity");
    expect(actions[0].title).toMatch(/1 high-severity/);
  });

  it("suggests reviewing the ICP only when there is real signal and it hasn't been accepted yet", () => {
    const withSignal = buildRecommendedActions({
      analysis: baseAnalysis({ recommended_icp: { industries: ["SaaS / Software"], geographies: [], segments: [], rationale: "r" } }),
      icpReviewed: false,
      trackedCompetitorsCount: 1,
    });
    expect(withSignal.some((a) => a.id === "review-icp")).toBe(true);

    const noSignal = buildRecommendedActions({
      analysis: baseAnalysis(),
      icpReviewed: false,
      trackedCompetitorsCount: 1,
    });
    expect(noSignal.some((a) => a.id === "review-icp")).toBe(false);

    const alreadyAccepted = buildRecommendedActions({
      analysis: baseAnalysis({ recommended_icp: { industries: ["SaaS / Software"], geographies: [], segments: [], rationale: "r" } }),
      icpReviewed: true,
      trackedCompetitorsCount: 1,
    });
    expect(alreadyAccepted.some((a) => a.id === "review-icp")).toBe(false);
  });

  it("suggests adding competitors when none are tracked, or analyzing them when tracked but no content gaps exist", () => {
    const none = buildRecommendedActions({ analysis: baseAnalysis(), icpReviewed: true, trackedCompetitorsCount: 0 });
    expect(none.some((a) => a.id === "add-competitors")).toBe(true);

    const trackedNoGaps = buildRecommendedActions({ analysis: baseAnalysis(), icpReviewed: true, trackedCompetitorsCount: 2 });
    expect(trackedNoGaps.some((a) => a.id === "analyze-competitors")).toBe(true);

    const trackedWithGaps = buildRecommendedActions({
      analysis: baseAnalysis({ content_gaps: [{ competitorName: "Acme", gapKeywords: ["pricing"] }] }),
      icpReviewed: true,
      trackedCompetitorsCount: 2,
    });
    expect(trackedWithGaps.some((a) => a.id === "analyze-competitors")).toBe(false);
  });

  it("flags limited coverage when pages_crawled <= 1", () => {
    const actions = buildRecommendedActions({
      analysis: baseAnalysis({ pages_crawled: 1, pages_discovered: 1 }),
      icpReviewed: true,
      trackedCompetitorsCount: 1,
    });
    expect(actions.some((a) => a.id === "limited-coverage")).toBe(true);
  });

  it("returns an empty list for a healthy, fully-reviewed analysis with no issues", () => {
    const actions = buildRecommendedActions({
      analysis: baseAnalysis({ content_gaps: [{ competitorName: "Acme", gapKeywords: ["x"] }] }),
      icpReviewed: true,
      trackedCompetitorsCount: 2,
    });
    expect(actions).toEqual([]);
  });
});
