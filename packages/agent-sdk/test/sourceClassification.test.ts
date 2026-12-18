import { describe, it, expect } from "vitest";
import { classifySourceUrl, candidateDispositionFor, isKnownListingHost } from "../src/lib/sourceClassification.js";

/**
 * Sprint 1.4 P0 regression coverage — these exact URLs were confirmed live
 * as the 8 bad "discovered organizations" surfaced for the real Engineering
 * Colleges & Placement Offices ICP project (01c6d4da-5097-4e7f-ae30-
 * d55225210b58) before this fix.
 */
describe("classifySourceUrl / candidateDispositionFor — Sprint 1.4 P0 rejection rules", () => {
  it("rejects a Wikipedia article page", () => {
    const result = classifySourceUrl("https://en.wikipedia.org/wiki/Education_in_India");
    expect(result.classification).toBe("article_listicle");
    expect(candidateDispositionFor(result.classification)).toBe("reject");
  });

  it("rejects a Wikipedia category page", () => {
    const result = classifySourceUrl("https://en.wikipedia.org/wiki/Category:Engineering_universities_and_colleges_in_India");
    expect(result.classification).toBe("article_listicle");
    expect(candidateDispositionFor(result.classification)).toBe("reject");
  });

  it("rejects a ranking-article URL (path hint)", () => {
    const result = classifySourceUrl("https://iirfranking.com/ranking/top-engineering-colleges-in-india");
    expect(result.classification).toBe("article_listicle");
    expect(candidateDispositionFor(result.classification)).toBe("reject");
  });

  it("rejects a ranking site's bare homepage with no path hint, via an explicit host entry", () => {
    const result = classifySourceUrl("https://www.cforerankings.com");
    expect(result.classification).toBe("article_listicle");
    expect(candidateDispositionFor(result.classification)).toBe("reject");
  });

  it("rejects a 'Top N' listicle on a generic news host", () => {
    const result = classifySourceUrl("https://www.usnews.com/education/best-global-universities/india/eng-rankings");
    expect(result.classification).toBe("article_listicle");
    expect(candidateDispositionFor(result.classification)).toBe("reject");
  });

  it("rejects a PDF document download", () => {
    const result = classifySourceUrl(
      "https://buddy4study.s3.ap-southeast-1.amazonaws.com/upload/tata-aig-avanti-fellows-list-of-eligible-colleges-and-universities.pdf",
    );
    expect(result.classification).toBe("document_file");
    expect(candidateDispositionFor(result.classification)).toBe("reject");
  });

  it("rejects a document-sharing host (Scribd) regardless of extension", () => {
    const result = classifySourceUrl("https://www.scribd.com/document/48971248/Top-100-Engineering-Colleges");
    expect(result.classification).toBe("article_listicle");
    expect(candidateDispositionFor(result.classification)).toBe("reject");
  });

  it("flags an India education directory/ranking-aggregator listing as needs_review, not an outright reject (real institution names may be inside)", () => {
    const result = classifySourceUrl("https://www.collegedunia.com/college/some-engineering-college");
    expect(result.classification).toBe("directory_listing");
    expect(candidateDispositionFor(result.classification)).toBe("needs_review");
  });

  it("flags a people/company-lookup directory (RocketReach) as needs_review", () => {
    const result = classifySourceUrl("https://rocketreach.co/springdales-school-india-profile_b4537636fc81dd60");
    expect(result.classification).toBe("directory_listing");
    expect(candidateDispositionFor(result.classification)).toBe("needs_review");
  });

  it("rejects a ranking/survey product on a bespoke domain with no host/path signal, via its title (live-confirmed: Times Engineering Survey 2026)", () => {
    const withTitle = classifySourceUrl("https://times-engineering-survey.com/", "Welcome to Times Engineering Survey 2026");
    expect(withTitle.classification).toBe("article_listicle");
    expect(candidateDispositionFor(withTitle.classification)).toBe("reject");

    // Without a title, the same URL has no signal at all and is treated as
    // an ordinary candidate — the title heuristic only ever adds a reject,
    // never removes the URL-based one.
    const withoutTitle = classifySourceUrl("https://times-engineering-survey.com/");
    expect(withoutTitle.classification).toBe("unknown");
  });

  it("does not let the title heuristic override a URL that already classified another way", () => {
    const result = classifySourceUrl("https://www.yelp.com/biz/survey-engineering-college", "Best Engineering Colleges Survey");
    expect(result.classification).toBe("directory_listing"); // yelp.com wins, not re-labeled article_listicle
  });

  it("accepts a genuine college homepage as a normal candidate", () => {
    const result = classifySourceUrl("https://www.vit.ac.in/");
    expect(result.classification).toBe("unknown");
    expect(candidateDispositionFor(result.classification)).toBe("candidate");
  });

  it("distinguishes a school's own site from an engineering college's own site only by evidence, not by guessing — both classify identically as 'unknown' pending independent verification", () => {
    const school = classifySourceUrl("https://www.springdales.com/");
    const college = classifySourceUrl("https://www.vit.ac.in/");
    expect(school.classification).toBe("unknown");
    expect(college.classification).toBe("unknown");
    // Deliberately NOT asserting these differ — this module only answers
    // "is this a directory/social/article/document host", never "does this
    // institution's content match the ICP". That judgment belongs to
    // Crawl4AI content verification + ICP matching, not URL classification.
  });
});

describe("isKnownListingHost — company-identity-resolution P0 fix", () => {
  it("recognizes a bare domain (not a URL) matching a known directory/review-aggregator host", () => {
    expect(isKnownListingHost("yelp.com")).toBe(true);
    expect(isKnownListingHost("www.yelp.com")).toBe(true);
    expect(isKnownListingHost("justdial.com")).toBe(true);
    expect(isKnownListingHost("maps.google.com")).toBe(true);
  });

  it("recognizes a known social-media host the same way", () => {
    expect(isKnownListingHost("facebook.com")).toBe(true);
    expect(isKnownListingHost("linkedin.com")).toBe(true);
  });

  it("does not flag a genuine first-party organization domain", () => {
    expect(isKnownListingHost("hopdoddy.com")).toBe(false);
    expect(isKnownListingHost("acme.com")).toBe(false);
  });

  it("is case-insensitive and tolerates empty/whitespace input without throwing", () => {
    expect(isKnownListingHost("YELP.COM")).toBe(true);
    expect(isKnownListingHost("")).toBe(false);
    expect(isKnownListingHost("   ")).toBe(false);
  });
});
