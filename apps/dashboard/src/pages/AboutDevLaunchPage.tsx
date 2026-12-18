import { useParams } from "react-router-dom";
import { Layout } from "../components/Layout";
import { LogoMark } from "../components/brand/GrowthGraphics";
import pkg from "../../package.json";

/**
 * Static product-info page. Every fact here is real and verifiable:
 * - Version comes straight from this app's own package.json at build time
 *   (not a hand-typed number that can drift out of sync).
 * - The "Built with" list names only dependencies actually declared in
 *   package.json.
 * - No Privacy Policy / Terms of Service / Documentation / Contact Support
 *   links are shown as live links — none of those destinations exist in
 *   this app yet (confirmed: no such routes, no real URLs referenced
 *   anywhere in the codebase besides one `.example` placeholder email on
 *   PlanUsagePage). They're listed, visibly disabled and labeled "Coming
 *   soon" — the same convention navConfig.ts already uses for features
 *   without a page yet — rather than silently omitted or linked to a made-up
 *   URL.
 */
export function AboutDevLaunchPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const pBase = tenantId && projectId ? `/tenants/${tenantId}/projects/${projectId}` : null;

  return (
    <Layout crumbs={[{ label: "Organizations", to: "/" }, { label: "About DevLauch" }]}>
      <section className="panel">
        <div className="form-inline" style={{ alignItems: "center", gap: 12 }}>
          <LogoMark className="size-10" />
          <div>
            <h1 style={{ margin: 0 }}>DevLauch Growth Engine</h1>
            <p className="muted" style={{ margin: 0 }}>
              Version {pkg.version}
            </p>
          </div>
        </div>

        <p style={{ marginTop: 16 }}>
          An intelligent growth platform that helps businesses discover customers, understand markets, automate
          engagement and manage growth through connected workflows and AI-powered capabilities.
        </p>

        <h2 style={{ marginTop: 24 }}>Useful links</h2>
        <ul style={{ paddingLeft: 20 }}>
          {pBase ? (
            <li>
              <a href={`${pBase}/onboarding`}>Project setup guide</a>
            </li>
          ) : null}
          {pBase ? (
            <li>
              <a href={`${pBase}/sending-setup`}>How sending works</a>
            </li>
          ) : null}
          {tenantId ? (
            <li>
              <a href={`/tenants/${tenantId}/whats-new`}>What's New</a>
            </li>
          ) : null}
          <li className="muted">Documentation — Coming soon</li>
          <li className="muted">Help & Support — Coming soon</li>
          <li className="muted">Contact Support — Coming soon</li>
          <li className="muted">Privacy Policy — Coming soon</li>
          <li className="muted">Terms of Service — Coming soon</li>
        </ul>

        <h2 style={{ marginTop: 24 }}>Built with</h2>
        <p className="muted">
          React, Vite and TypeScript (frontend); Express and PostgreSQL (backend); Radix UI and Tailwind CSS
          (components). Open-source, with thanks to their maintainers.
        </p>
      </section>
    </Layout>
  );
}
