/**
 * Generic contract for an "official directory" evidence source: a
 * government- or regulator-published directory of real-world organizations
 * (an education regulator's institution directory, a company-registrar
 * directory, a healthcare-facility registry, etc.) that can corroborate — or
 * contradict — a discovered_organizations row's identity, independently of
 * apps/worker's own crawl-based verification (companyVerification.ts).
 *
 * Lives in packages/agent-sdk (not apps/api/src/lib, where it originated) so
 * both apps/api and apps/worker can depend on it — same reasoning as this
 * package's existing lead-discovery connectors (see this package's index.ts
 * header comment): apps/worker's weeklyDiscoveryCron.ts is where
 * organization verification actually runs, and apps/worker has no build
 * dependency on apps/api.
 *
 * Deliberately NOT education-specific: `aisheDirectoryConnector.ts` (the
 * AISHE Higher Education Directory, via the Government of India's AIKosh
 * dataset platform) is the first implementation of this interface, built
 * because Phase A research found it to be the one source, of the three
 * investigated for the Engineering College Placement Officers ICP
 * (AISHE/UGC/AICTE), with a real, legitimately-accessible, structured,
 * openly-licensed directory. A future industry's own regulator directory
 * (e.g. a manufacturing-sector licensing registry) would implement this same
 * `OfficialDirectorySource` interface rather than inventing a parallel
 * architecture.
 *
 * An implementation must NEVER fabricate a result: when the source is
 * unreachable, unconfigured (e.g. missing an API key/registration this
 * environment does not have), or has no matching record, `lookup()` returns
 * a `DirectoryLookupOutcome` whose `status` says so honestly — it never
 * invents a plausible-looking match. See aisheDirectoryConnector.ts's own
 * doc comment for the concrete "not configured" case this guards against.
 */

/** One real, extracted field the source actually published — never a field
 * the source doesn't provide, and never a guessed/interpolated value. */
export interface DirectoryRecordFields {
  /** The institution/organization name exactly as the source published it. */
  publishedName: string;
  /** Free-text category the source uses (e.g. AISHE's "College"/"University"/
   * "Standalone Institution"), or null when the source doesn't classify. */
  category: string | null;
  /** State/district/city, in whatever granularity the source publishes. */
  location: string | null;
  /** The official website the source recorded for this institution, if any —
   * never inferred, only what the source itself lists. */
  officialWebsite: string | null;
  /** Recognition/affiliation/approval status exactly as the source states it
   * (e.g. an affiliated-university name, an approval/recognition label).
   * null when the source doesn't publish this. */
  recognitionStatus: string | null;
  /** Any other source-specific identifier (e.g. AISHE Code) worth keeping,
   * as an opaque string — never parsed or re-derived by the consumer. */
  sourceIdentifier: string | null;
}

export type DirectoryLookupStatus =
  /** A real record was found and extracted from the source. */
  | "matched"
  /** The source was queried successfully and genuinely has no matching
   * record — a real, settled negative result, not a failure. */
  | "no_match"
  /** This connector has no usable credentials/registration in this
   * environment. No network call was attempted (or it was attempted and
   * rejected for auth reasons) — this is a configuration gap, not evidence
   * about the organization, and must never be recorded as "contradicts". */
  | "not_configured"
  /** The source was reachable in principle but the call failed (network
   * error, timeout, non-auth HTTP error) — a transient failure, not
   * evidence about the organization. */
  | "source_unreachable";

export interface DirectoryLookupOutcome {
  status: DirectoryLookupStatus;
  /** Present only when status === "matched". */
  record: DirectoryRecordFields | null;
  /** The exact URL the data was retrieved from (a specific resource/API
   * response URL, not just the source's homepage), for evidence_url. */
  sourceUrl: string;
  /** The source's own stated dataset version/edition/last-updated marker,
   * exactly as published — e.g. an AISHE survey cycle or a dataset
   * "updated" date shown by the publisher. null when the source does not
   * state one. Never invented when the source is silent on it. */
  sourceVersion: string | null;
  /** ISO 8601 timestamp of when THIS lookup was performed (not when the
   * source's data was last refreshed — see sourceVersion/freshnessNote for
   * that distinction). */
  retrievedAt: string;
  /** Plain-language, honest statement of how fresh/stale this data actually
   * is, for surfacing wherever this evidence is shown — e.g. "AISHE
   * institutional directory, a periodically (not real-time) updated
   * government dataset; treat as a historical snapshot, not a live
   * registry." Must never claim real-time currency the source doesn't
   * provide. */
  freshnessNote: string;
  /** Human-readable reason, filled for every non-"matched" status (and
   * optionally for "matched" too) — surfaced in rejection_reason. */
  reason: string | null;
}

export interface DirectoryLookupGeography {
  state?: string;
  district?: string;
  city?: string;
}

export interface OfficialDirectorySource {
  /** Stable machine-readable identifier, used as organization_verification_
   * evidence.source_provider (e.g. "aishe_aikosh"). */
  readonly name: string;
  /** Human-readable label for display (e.g. "AISHE Higher Education
   * Directory (via AIKosh)"). */
  readonly displayName: string;
  /** Broad category this source covers (e.g. "india_higher_education"),
   * purely descriptive — never used for access control. */
  readonly category: string;

  lookup(
    institutionName: string,
    geography?: DirectoryLookupGeography,
  ): Promise<DirectoryLookupOutcome>;
}
