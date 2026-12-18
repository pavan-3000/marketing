#!/usr/bin/env node
// Company-identity-resolution P0 remediation (docs/PROSPECT_DISCOVERY_
// PRODUCTION_READINESS.md §8a/§9): a one-time (and safely re-runnable) audit
// over EVERY tenant's discovered_organizations, flagging rows whose
// `domain` is actually a known third-party directory/listing/review-
// aggregator or social-media host (e.g. a Yelp/Justdial/Google Maps listing
// URL's hostname that was — before this fix — persisted as if it were the
// organization's own official website).
//
// This is deliberately NOT a database migration: it mutates data (not
// schema), and per the task's own rules must never silently rewrite or
// delete a historical organization. For every contaminated row it finds, it
// only ever:
//   1. moves discovered_organizations.verification_state to 'needs_review'
//      (a real, pre-existing state in 741_create_organization_verification_
//      evidence.sql's state machine — never invented here) with a
//      rejection_reason explaining why, UNLESS the row is already
//      'rejected' or already 'needs_review' (idempotent — a repeat run
//      changes nothing for a row it already flagged).
//   2. inserts ONE organization_verification_evidence row recording the
//      real finding (evidence_type='name_domain_match',
//      verification_result='contradicts' — the domain on record contradicts
//      the organization's own identity, confidence='high' since a known
//      directory host list match is unambiguous).
//   3. inserts ONE audit_events row ('organization.identity_flagged_for_
//      review') so this remediation itself is part of the tenant's real
//      audit history, not a silent background mutation.
// It NEVER touches qualified_leads.status, NEVER deletes/edits a `leads`
// row, and NEVER rewrites `domain`/`name` — an operator reviewing a flagged
// organization decides what (if anything) to do with it next. Already-
// promoted/qualified rows are left exactly as they were in the CRM; the
// NEW qualification-gate code (leadQualification.ts) is what actually stops
// a flagged organization from qualifying/promoting again going forward —
// this script's job is only to surface and evidence the historical ones,
// never to re-litigate ones that already have more recent/better evidence.
//
// Connects directly via DATABASE_URL (same convention as packages/db's own
// migration runner) — this is an operator/admin tool run against the real
// superuser-owned connection, not something the running api/worker
// services ever invoke themselves, so it does not need the devlaunch_app
// RLS-bypass SECURITY DEFINER treatment 748_add_rls_safe_cross_tenant_scan_
// functions.sql added for routine cron scans.
//
// Run: DATABASE_URL=postgres://... node scripts/audit-discovery-identity-contamination.mjs [--dry-run]

import pg from "pg";

const DRY_RUN = process.argv.includes("--dry-run");

// Kept in sync with packages/agent-sdk/src/lib/sourceClassification.ts's
// DIRECTORY_HOSTS/SOCIAL_HOSTS — duplicated here (not imported) because this
// is a plain, dependency-free ops script with no build step, not app code;
// the authoritative, single source of truth for ALL runtime decisions
// (discovery-time classification AND the qualification gate) remains that
// one TypeScript module. If that list changes, update this one too.
const KNOWN_LISTING_HOSTS = [
  "yelp.com", "justdial.com", "google.com", "goo.gl", "maps.app.goo.gl",
  "tripadvisor.com", "yellowpages.com", "yelp.ca", "bbb.org", "foursquare.com",
  "zomato.com", "opentable.com", "angi.com", "angieslist.com", "thumbtack.com",
  "manta.com", "crunchbase.com", "glassdoor.com", "indeed.com", "mapquest.com",
  "bing.com", "waze.com", "shiksha.com", "collegedunia.com", "careers360.com",
  "getmyuni.com", "collegedekho.com", "collegesearch.in", "rocketreach.co",
  "zoominfo.com", "lusha.com",
  "facebook.com", "instagram.com", "linkedin.com", "twitter.com", "x.com",
  "tiktok.com", "pinterest.com", "youtube.com", "threads.net",
];

function isKnownListingHost(domain) {
  if (!domain) return false;
  const host = domain.trim().replace(/^www\./, "").toLowerCase();
  return KNOWN_LISTING_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is required (same connection the migrate service uses).");
    process.exit(1);
  }

  const pool = new pg.Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, tenant_id, project_id, name, domain, verification_state
       FROM discovered_organizations
       WHERE domain IS NOT NULL`,
    );

    const contaminated = rows.filter((r) => isKnownListingHost(r.domain));
    console.log(`Scanned ${rows.length} discovered_organizations rows with a domain; found ${contaminated.length} with a known directory/listing/social-media domain.`);

    let flagged = 0;
    let alreadyFlagged = 0;

    for (const org of contaminated) {
      if (org.verification_state === "needs_review" || org.verification_state === "rejected") {
        alreadyFlagged += 1;
        continue;
      }

      console.log(
        `${DRY_RUN ? "[dry-run] would flag" : "Flagging"}: org ${org.id} ("${org.name}", domain="${org.domain}", tenant ${org.tenant_id}) — verification_state ${org.verification_state} -> needs_review`,
      );
      if (DRY_RUN) {
        flagged += 1;
        continue;
      }

      const reason = `Automated identity audit (scripts/audit-discovery-identity-contamination.mjs): domain "${org.domain}" is a known third-party directory/listing/review-aggregator or social-media host, not this organization's own official website. Flagged for manual review — not automatically disqualified or rewritten.`;

      await client.query("BEGIN");
      try {
        await client.query(
          `UPDATE discovered_organizations
           SET verification_state = 'needs_review', rejection_reason = $2
           WHERE id = $1`,
          [org.id, reason],
        );
        await client.query(
          `INSERT INTO organization_verification_evidence
             (tenant_id, project_id, organization_id, evidence_type, evidence_url, source_provider,
              extracted_claim, verification_result, confidence, rejection_reason)
           VALUES ($1, $2, $3, 'name_domain_match', NULL, 'identity_audit_script',
                   $4, 'contradicts', 'high', $5)`,
          [
            org.tenant_id,
            org.project_id,
            org.id,
            `Recorded domain "${org.domain}" matches a known directory/listing/social-media host, not an independent organization domain.`,
            reason,
          ],
        );
        await client.query(
          `INSERT INTO audit_events (tenant_id, actor_type, action, entity_type, entity_id, metadata)
           VALUES ($1, 'system', 'organization.identity_flagged_for_review', 'discovered_organization', $2, $3::jsonb)`,
          [org.tenant_id, org.id, JSON.stringify({ domain: org.domain, reason })],
        );
        await client.query("COMMIT");
        flagged += 1;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    console.log(`Done. ${flagged} row(s) ${DRY_RUN ? "would be" : "were"} flagged, ${alreadyFlagged} already flagged previously (untouched).`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
