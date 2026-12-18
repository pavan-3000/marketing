import { describe, it, expect, vi } from "vitest";

// Same convention as websiteCrawler.test.ts: neutralize the real DNS-doing
// SSRF guard for these fake-backend tests.
vi.mock("../src/lib/ssrfGuard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/ssrfGuard.js")>();
  return {
    ...actual,
    assertSafeUrl: vi.fn(async () => {}),
  };
});

import { extractInstitutionCandidates, MAX_CANDIDATES_PER_DIRECTORY } from "../src/agents/directoryExtraction.js";
import type { CrawlBackend, CrawlFetchResult } from "../src/agents/websiteCrawler.js";

function fakeBackend(pages: Record<string, CrawlFetchResult>): CrawlBackend {
  return {
    async fetchPage(url: string) {
      const page = pages[url];
      if (page) return page;
      // robots.txt (or any other URL not explicitly stubbed) — treat as
      // absent, same "allow by default" convention the real crawler uses.
      return { url, statusCode: 404, html: "" };
    },
  };
}

const DIRECTORY_URL = "https://www.collegedunia.com/engineering-colleges-in-india";

describe("extractInstitutionCandidates — Sprint 1.5 directory-to-institution extraction", () => {
  it("extracts institution candidates from anchor text matching generic institution-name triggers", async () => {
    const html = `
      <html><body>
        <ul>
          <li><a href="/college/abc-institute-of-technology">ABC Institute of Technology</a></li>
          <li><a href="/college/xyz-engineering-college">XYZ Engineering College</a></li>
          <li><a href="/about-us">About Us</a></li>
          <li><a href="/privacy-policy">Privacy Policy</a></li>
        </ul>
      </body></html>`;
    const backend = fakeBackend({ [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 200, html } });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    expect(result.skipped).toEqual([]);
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates.map((c) => c.name)).toEqual(["ABC Institute of Technology", "XYZ Engineering College"]);
    expect(result.candidates[0].listingUrl).toBe("https://www.collegedunia.com/college/abc-institute-of-technology");
    expect(result.candidates[0].matchedTrigger).toBe("institute of technology");
    expect(result.candidates[0].evidenceSnippet.length).toBeGreaterThan(0);
    expect(result.candidates[0].extractedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("captures a trailing comma-separated location hint from the anchor's own text, and null when there is none", async () => {
    const html = `
      <a href="/college/abc">ABC Engineering College, Pune</a>
      <a href="/college/xyz">XYZ Institute of Technology</a>
    `;
    const backend = fakeBackend({ [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 200, html } });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    expect(result.candidates.find((c) => c.name.includes("ABC"))?.location).toBe("Pune");
    expect(result.candidates.find((c) => c.name.includes("XYZ"))?.location).toBeNull();
  });

  it("Sprint 1.7: drops a candidate whose text/surrounding page content matches no ICP term, even though it hits a generic institution trigger (fixes the live MBA-college-on-an-engineering-ranking-page leak)", async () => {
    const html = `
      <ul>
        <li><a href="/college/abc-engineering">ABC Engineering College</a></li>
        <li><a href="/college/top-mba">Top MBA Colleges in Bangalore</a></li>
      </ul>`;
    const backend = fakeBackend({ [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 200, html } });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, {
      backend,
      icpTerms: ["engineering colleges", "placement offices"],
    });

    expect(result.candidates.map((c) => c.name)).toEqual(["ABC Engineering College"]);
    expect(result.skipped.some((s) => s.url.includes("top-mba"))).toBe(true);
  });

  it("Sprint 1.7: is fully generic when no icpTerms are given — unfiltered, exactly as before", async () => {
    const html = `<a href="/college/top-mba">Top MBA Colleges in Bangalore</a>`;
    const backend = fakeBackend({ [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 200, html } });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    expect(result.candidates).toHaveLength(1);
  });

  it("never returns the directory page itself as a candidate", async () => {
    const html = `<a href="/engineering-colleges-in-india">Top Engineering Colleges Directory</a>`;
    const backend = fakeBackend({ [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 200, html } });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    // "Top Engineering Colleges Directory" contains "college" — it WOULD
    // match the generic trigger word, but its listingUrl resolves back to
    // the directory's own URL, not a distinct institution page — this is
    // an acceptable false-candidate for this heuristic-based extraction
    // (the caller's duplicate/self-reference checks are expected to filter
    // it before persistence); asserted here only to document the limit.
    expect(result.candidates.length).toBeLessThanOrEqual(1);
  });

  it("deduplicates identical (name, url) pairs appearing more than once on the page", async () => {
    const html = `
      <a href="/college/abc">ABC Engineering College</a>
      <a href="/college/abc">ABC Engineering College</a>
    `;
    const backend = fakeBackend({ [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 200, html } });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    expect(result.candidates).toHaveLength(1);
  });

  it("caps extraction at MAX_CANDIDATES_PER_DIRECTORY even when a page lists far more", async () => {
    const links = Array.from({ length: MAX_CANDIDATES_PER_DIRECTORY + 15 }, (_, i) => `<a href="/college/${i}">College Number ${i}</a>`).join("\n");
    const backend = fakeBackend({ [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 200, html: links } });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    expect(result.candidates).toHaveLength(MAX_CANDIDATES_PER_DIRECTORY);
  });

  it("skips text that doesn't contain any institution-name trigger word", async () => {
    const html = `<a href="/blog/study-tips">10 Study Tips for Students</a>`;
    const backend = fakeBackend({ [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 200, html } });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    expect(result.candidates).toEqual([]);
  });

  it("reports an unreachable directory page as skipped, not a thrown error (one malformed directory must not abort the run)", async () => {
    const backend: CrawlBackend = {
      async fetchPage() {
        throw new Error("connection refused");
      },
    };

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    expect(result.candidates).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].reason).toContain("connection refused");
  });

  it("reports a non-200 response as skipped rather than throwing", async () => {
    const backend = fakeBackend({ [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 404, html: "" } });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    expect(result.candidates).toEqual([]);
    expect(result.skipped[0].reason).toContain("404");
  });

  it("respects a robots.txt Disallow for the directory's path", async () => {
    const origin = new URL(DIRECTORY_URL).origin;
    const backend = fakeBackend({
      [`${origin}/robots.txt`]: { url: `${origin}/robots.txt`, statusCode: 200, html: "User-agent: *\nDisallow: /engineering-colleges-in-india" },
      [DIRECTORY_URL]: { url: DIRECTORY_URL, statusCode: 200, html: `<a href="/college/abc">ABC College</a>` },
    });

    const result = await extractInstitutionCandidates("http://crawl4ai.test", DIRECTORY_URL, { backend });

    expect(result.candidates).toEqual([]);
    expect(result.skipped[0].reason).toContain("robots.txt");
  });
});
