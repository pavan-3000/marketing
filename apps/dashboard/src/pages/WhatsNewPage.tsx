import { Layout } from "../components/Layout";
import { EmptyState } from "../components/EmptyState";

/**
 * Release notes. There is no changelog/release-notes data anywhere in this
 * codebase (no CHANGELOG file, no release_notes table, not a git repo with
 * history to mine either) — so this ships with an honest empty state
 * instead of invented historical entries, exactly as instructed: "do not
 * invent historical product releases; use clearly marked initial release
 * content only when genuinely available." Nothing is genuinely available
 * yet. The page itself is real and reachable now so a later release can
 * start publishing here.
 */
export function WhatsNewPage() {
  return (
    <Layout crumbs={[{ label: "Organizations", to: "/" }, { label: "What's New" }]}>
      <section className="panel">
        <h1>What's New</h1>
        <p className="muted">Product updates and release notes.</p>
        <EmptyState title="No release notes published yet" hint="Check back after the next update." />
      </section>
    </Layout>
  );
}
