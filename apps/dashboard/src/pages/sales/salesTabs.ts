// The Sales & CRM workspace's tab list (Growth Workspace Consolidation,
// phase 2 — mirrors acquisitionTabs.ts). Each tab is a real, pre-existing
// route/page — see WorkspaceTabs.tsx for why these are plain links, not
// client-side tabs.
import type { WorkspaceTabItem } from "../../components/page/WorkspaceTabs";

export type SalesTabId = "overview" | "pipeline" | "companies" | "crm" | "revenue";

export function salesTabs(tenantId: string | undefined, projectId: string | undefined): WorkspaceTabItem[] {
  const p = `/tenants/${tenantId}/projects/${projectId}`;
  return [
    { id: "overview", label: "Overview", to: `${p}/sales-crm` },
    { id: "pipeline", label: "Sales Conversion", to: `${p}/sales-pipeline` },
    { id: "companies", label: "Companies", to: `${p}/companies` },
    { id: "crm", label: "CRM Dashboard", to: `${p}/crm-dashboard` },
    { id: "revenue", label: "Revenue Intelligence", to: `${p}/revenue-intelligence` },
  ];
}
