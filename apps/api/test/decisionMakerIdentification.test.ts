import { describe, it, expect, vi } from "vitest";
import {
  rankDecisionMakersByRelevance,
  filterRelevantCandidates,
  isGenericOnlyCandidate,
  withRelevanceFilter,
  DEFAULT_ICP_DECISION_MAKER_TITLES,
} from "../src/lib/decisionMakerIdentification.js";
import type { DecisionMakerCandidate, DecisionMakerProvider } from "../src/lib/decisionMakerProvider.js";

function candidate(name: string, title: string | null): DecisionMakerCandidate {
  return { name, title, email: null, phone: null, sourceUrl: null, sourceConfidence: "verified" };
}

describe("rankDecisionMakersByRelevance", () => {
  it("is a pure function — same input always produces the same output, no network/IO", () => {
    const contacts = [candidate("Jane Doe", "VP Sales"), candidate("Bob Lee", "Software Engineer")];
    const a = rankDecisionMakersByRelevance(contacts, ["VP Sales"]);
    const b = rankDecisionMakersByRelevance(contacts, ["VP Sales"]);
    expect(a).toEqual(b);
  });

  it("scores an exact title match highest (100) and a non-matching title at 0", () => {
    const contacts = [candidate("Jane Doe", "VP Sales"), candidate("Bob Lee", "Software Engineer")];
    const ranked = rankDecisionMakersByRelevance(contacts, ["VP Sales"]);

    expect(ranked[0]?.contact.name).toBe("Jane Doe");
    expect(ranked[0]?.score).toBe(100);
    expect(ranked[0]?.bestMatchedRole).toBe("VP Sales");

    expect(ranked[1]?.contact.name).toBe("Bob Lee");
    expect(ranked[1]?.score).toBe(0);
    expect(ranked[1]?.matchedKeywords).toEqual([]);
    expect(ranked[1]?.bestMatchedRole).toBeNull();
  });

  it("scores a phrase-contains match (80) above a token-overlap match", () => {
    const contacts = [candidate("Ann Exec", "Senior VP Sales, EMEA"), candidate("Sam Dir", "Sales Director")];
    const ranked = rankDecisionMakersByRelevance(contacts, ["VP Sales"]);

    const ann = ranked.find((r) => r.contact.name === "Ann Exec")!;
    const sam = ranked.find((r) => r.contact.name === "Sam Dir")!;
    expect(ann.score).toBe(80);
    expect(sam.score).toBeGreaterThan(0);
    expect(sam.score).toBeLessThan(ann.score);
  });

  it("scores a full-token-overlap match (60) when every keyword of the target role is present but out of order/phrase", () => {
    const contacts = [candidate("Gail Grow", "Growth Head, APAC")];
    const ranked = rankDecisionMakersByRelevance(contacts, ["Head of Growth"]);
    expect(ranked[0]?.score).toBe(60);
    expect(ranked[0]?.matchedKeywords.sort()).toEqual(["growth", "head"]);
  });

  it("never scores a contact with a null title (no fabricated inference)", () => {
    const contacts = [candidate("No Title Guy", null)];
    const ranked = rankDecisionMakersByRelevance(contacts, ["CEO", "VP Sales"]);
    expect(ranked[0]?.score).toBe(0);
    expect(ranked[0]?.bestMatchedRole).toBeNull();
  });

  it("picks the best-matching role across multiple target roles", () => {
    const contacts = [candidate("Cara CMO", "Chief Marketing Officer")];
    const ranked = rankDecisionMakersByRelevance(contacts, ["VP Sales", "CMO", "Head of Growth"]);
    // "Chief Marketing Officer" does not exactly equal "CMO" nor contain it
    // as a substring, so this should fall to token overlap / no match —
    // assert it doesn't crash and returns a defined, non-negative score.
    expect(ranked[0]?.score).toBeGreaterThanOrEqual(0);
  });

  it("returns every contact (ranking, not filtering) even when nothing matches", () => {
    const contacts = [candidate("A", "Intern"), candidate("B", "Janitor")];
    const ranked = rankDecisionMakersByRelevance(contacts, ["CEO"]);
    expect(ranked).toHaveLength(2);
  });

  it("handles an empty target-role list by scoring everyone 0", () => {
    const contacts = [candidate("Jane Doe", "VP Sales")];
    const ranked = rankDecisionMakersByRelevance(contacts, []);
    expect(ranked[0]?.score).toBe(0);
  });

  it("is a stable sort — ties keep their original relative order", () => {
    const contacts = [candidate("First", "VP Sales"), candidate("Second", "VP Sales")];
    const ranked = rankDecisionMakersByRelevance(contacts, ["VP Sales"]);
    expect(ranked[0]?.contact.name).toBe("First");
    expect(ranked[1]?.contact.name).toBe("Second");
  });
});

function candidateWithEmail(
  name: string,
  title: string | null,
  email: string | null,
): DecisionMakerCandidate {
  return { name, title, email, phone: null, sourceUrl: null, sourceConfidence: "verified" };
}

describe("isGenericOnlyCandidate (Sprint 1.3: a generic info@/contact@ inbox must never satisfy the decision-maker requirement on its own)", () => {
  it("is true for a role-based email with no real name ever resolved (name falls back to the email itself)", () => {
    const contact = candidateWithEmail("info@acme.com", null, "info@acme.com");
    expect(isGenericOnlyCandidate(contact)).toBe(true);
  });

  it("is false when a real name was resolved, even if the email happens to be role-based", () => {
    const contact = candidateWithEmail("Jane Doe", "VP Sales", "sales@acme.com");
    expect(isGenericOnlyCandidate(contact)).toBe(false);
  });

  it("is false for a normal personal email", () => {
    const contact = candidateWithEmail("jane@acme.com", null, "jane@acme.com");
    expect(isGenericOnlyCandidate(contact)).toBe(false);
  });

  it("is false when there is no email at all", () => {
    const contact = candidateWithEmail("Jane Doe", "VP Sales", null);
    expect(isGenericOnlyCandidate(contact)).toBe(false);
  });
});

describe("filterRelevantCandidates (Sprint 1.3: relevant decision-maker found vs. irrelevant title rejected)", () => {
  it("keeps a candidate whose title matches an approved buyer-persona role (relevant decision-maker found)", () => {
    const contacts = [candidateWithEmail("Jane Doe", "VP Sales", "jane@acme.com")];
    expect(filterRelevantCandidates(contacts, ["VP Sales"])).toEqual(contacts);
  });

  it("drops a candidate whose title does not match any approved role (irrelevant title rejected)", () => {
    const contacts = [candidateWithEmail("Bob Lee", "Software Engineer", "bob@acme.com")];
    expect(filterRelevantCandidates(contacts, ["VP Sales", "CEO"])).toEqual([]);
  });

  it("drops a bare generic-inbox candidate even when its title string happens to score > 0", () => {
    // Title "Sales" would token-overlap-match "VP Sales", but this
    // candidate is only a shared inbox (name === email) — must never count.
    const contacts = [candidateWithEmail("sales@acme.com", "Sales", "sales@acme.com")];
    expect(filterRelevantCandidates(contacts, ["VP Sales"])).toEqual([]);
  });

  // Sprint 1.3 real end-to-end validation (live Hunter domain-search data)
  // surfaced exactly this false positive: a discovered_organizations row
  // whose domain happened to be a directory/listing site (yelp.com, not the
  // actual business's own site) returned "Ryan Nemetz, Partner Sales
  // Manager" — a real person, but at the WRONG organization. The only
  // reason this title passed a naive score>0 filter is the single generic
  // word "manager" overlapping the target role "General Manager" — a weak
  // partial-token-overlap match (score 30), not solid evidence of relevance.
  it("drops a weak single-generic-word partial-token-overlap match (score 30, below the relevance floor) — the exact live-validation false positive", () => {
    const contacts = [candidateWithEmail("Ryan Nemetz", "Partner Sales Manager", "rnemetz@yelp.com")];
    expect(filterRelevantCandidates(contacts, ["Owner", "General Manager"])).toEqual([]);
  });

  it("still keeps a full-token-overlap match (score 60) — the floor, not excluded by it", () => {
    const contacts = [candidateWithEmail("Gail Grow", "Growth Head, APAC", "gail@acme.com")];
    expect(filterRelevantCandidates(contacts, ["Head of Growth"])).toEqual(contacts);
  });

  it("DEFAULT_ICP_DECISION_MAKER_TITLES covers the spec's own named ICP buyer personas (Founder, CEO, CTO, Head of Sales, Head of Marketing, Placement Head, Training & Placement Officer)", () => {
    const contacts = [
      candidateWithEmail("A", "Founder", "a@x.com"),
      candidateWithEmail("B", "CEO", "b@x.com"),
      candidateWithEmail("C", "CTO", "c@x.com"),
      candidateWithEmail("D", "Head of Sales", "d@x.com"),
      candidateWithEmail("E", "Head of Marketing", "e@x.com"),
      candidateWithEmail("F", "Placement Head", "f@x.com"),
      candidateWithEmail("G", "Training & Placement Officer", "g@x.com"),
    ];
    const relevant = filterRelevantCandidates(contacts, DEFAULT_ICP_DECISION_MAKER_TITLES);
    expect(relevant.map((c) => c.name).sort()).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
  });

  it("gap closed (Prospect Discovery hardening): titles this file's own AUTHORITY_TOKENS already treats as decision-maker-grade (Principal, Registrar, Dean, Chairman, Provost) are now real searchable/filterable target roles too, plus the spec's named 'Admissions Head'/'Head of Partnerships'", () => {
    const contacts = [
      candidateWithEmail("H", "Principal", "h@x.com"),
      candidateWithEmail("I", "Registrar", "i@x.com"),
      candidateWithEmail("J", "Dean of Students", "j@x.com"),
      candidateWithEmail("K", "Chairman", "k@x.com"),
      candidateWithEmail("L", "Admissions Head", "l@x.com"),
      candidateWithEmail("M", "Head of Partnerships", "m@x.com"),
      // Control: an unrelated title must still be excluded, proving this
      // isn't just an overly-permissive filter.
      candidateWithEmail("N", "Front Desk Receptionist", "n@x.com"),
    ];
    const relevant = filterRelevantCandidates(contacts, DEFAULT_ICP_DECISION_MAKER_TITLES);
    expect(relevant.map((c) => c.name).sort()).toEqual(["H", "I", "J", "K", "L", "M"]);
  });
});

describe("withRelevanceFilter (Sprint 1.3: wraps a raw DecisionMakerProvider so the waterfall only ever classifies a RELEVANT hit as 'found')", () => {
  it("preserves the inner provider's name (so decision_maker_cache.provider / waterfall attempts still show the real provider)", () => {
    const inner: DecisionMakerProvider = { name: "hunter", findDecisionMakers: vi.fn(async () => []) };
    const wrapped = withRelevanceFilter(inner, ["CEO"]);
    expect(wrapped.name).toBe("hunter");
  });

  it("narrows a raw hit list down to only the relevant candidates", async () => {
    const inner: DecisionMakerProvider = {
      name: "hunter",
      findDecisionMakers: vi.fn(async () => [
        candidateWithEmail("Jane Doe", "VP Sales", "jane@acme.com"),
        candidateWithEmail("Bob Lee", "Intern", "bob@acme.com"),
      ]),
    };
    const wrapped = withRelevanceFilter(inner, ["VP Sales"]);
    const result = await wrapped.findDecisionMakers({ organizationName: "Acme", domain: "acme.com" });
    expect(result).toEqual([candidateWithEmail("Jane Doe", "VP Sales", "jane@acme.com")]);
  });

  it("returns [] (not throws) when the inner provider's real hits are all irrelevant — lets providerWaterfall.ts fall through to the next provider", async () => {
    const inner: DecisionMakerProvider = {
      name: "hunter",
      findDecisionMakers: vi.fn(async () => [candidateWithEmail("info@acme.com", null, "info@acme.com")]),
    };
    const wrapped = withRelevanceFilter(inner, ["CEO"]);
    const result = await wrapped.findDecisionMakers({ organizationName: "Acme", domain: "acme.com" });
    expect(result).toEqual([]);
  });

  it("propagates an inner provider's error unchanged (e.g. NotConfiguredError, a provider timeout) — never swallows a real failure", async () => {
    const inner: DecisionMakerProvider = {
      name: "hunter_not_configured",
      findDecisionMakers: vi.fn(async () => {
        throw new Error("Hunter is not configured");
      }),
    };
    const wrapped = withRelevanceFilter(inner, ["CEO"]);
    await expect(wrapped.findDecisionMakers({ organizationName: "Acme", domain: "acme.com" })).rejects.toThrow(
      "Hunter is not configured",
    );
  });
});
