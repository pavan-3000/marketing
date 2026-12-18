// The Acquisition workspace's tab list (Growth Workspace Consolidation,
// phase 1). Each tab is a real, pre-existing route/page — see
// WorkspaceTabs.tsx for why these are plain links, not client-side tabs.
//
// Deliberately NOT a 1:1 copy of the original brief's proposed tab names:
// the repo audit (see docs/WORKSPACE_CONSOLIDATION.md) found three genuinely
// different "lead quality" concepts that the brief's single "Qualification"
// tab would have silently collapsed together — Priority Queue (0-100 fit
// score), Qualified Leads (pass/fail verification gate) and Lead
// Intelligence (ICP-fit % + buying signals) are NOT duplicates of each
// other, so they get their own clearly-labeled tabs rather than being
// merged or hidden behind one ambiguous name.
import type { WorkspaceTabItem } from "../../components/page/WorkspaceTabs";

export type AcquisitionTabId =
  | "overview"
  | "icp"
  | "discovery"
  | "prospecting"
  | "priority-queue"
  | "qualified-leads"
  | "lead-intelligence";

export function acquisitionTabs(tenantId: string | undefined, projectId: string | undefined): WorkspaceTabItem[] {
  const p = `/tenants/${tenantId}/projects/${projectId}`;
  return [
    { id: "overview", label: "Overview", to: `${p}/acquisition` },
    { id: "icp", label: "Strategy & ICP", to: `${p}/icp-workspace` },
    { id: "discovery", label: "Lead Discovery", to: `${p}/discovery` },
    { id: "prospecting", label: "Prospecting Campaigns", to: `${p}/prospecting-campaigns` },
    { id: "priority-queue", label: "Priority Queue", to: `${p}/priority-queue` },
    { id: "qualified-leads", label: "Qualified Leads", to: `${p}/qualified-leads` },
    { id: "lead-intelligence", label: "Company Intelligence", to: `${p}/lead-intelligence` },
  ];
}
