// The Marketing workspace's tab list (Growth Workspace Consolidation,
// phase 2 — mirrors acquisitionTabs.ts). Each tab is a real, pre-existing
// route/page — see WorkspaceTabs.tsx for why these are plain links, not
// client-side tabs.
import type { WorkspaceTabItem } from "../../components/page/WorkspaceTabs";

export type MarketingTabId =
  | "overview"
  | "market-intelligence"
  | "landing-pages"
  | "content-strategy"
  | "seo"
  | "competitor-monitoring"
  | "conversion"
  | "social-calendar";

export function marketingTabs(tenantId: string | undefined, projectId: string | undefined): WorkspaceTabItem[] {
  const p = `/tenants/${tenantId}/projects/${projectId}`;
  return [
    { id: "overview", label: "Overview", to: `${p}/marketing` },
    { id: "market-intelligence", label: "Market Intelligence", to: `${p}/market-intelligence` },
    { id: "landing-pages", label: "Landing Pages", to: `${p}/landing-pages` },
    { id: "content-strategy", label: "Content Strategy", to: `${p}/content-strategy` },
    { id: "seo", label: "Technical SEO", to: `${p}/seo` },
    { id: "competitor-monitoring", label: "Competitor Monitoring", to: `${p}/competitor-monitoring` },
    { id: "conversion", label: "Conversion Optimization", to: `${p}/conversion-optimization` },
    { id: "social-calendar", label: "Social Content Calendar", to: `${p}/social-content-calendar` },
  ];
}
