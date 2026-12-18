// The Engagement workspace's tab list (Growth Workspace Consolidation,
// phase 2 — mirrors acquisitionTabs.ts). Each tab is a real, pre-existing
// route/page — see WorkspaceTabs.tsx for why these are plain links, not
// client-side tabs.
import type { WorkspaceTabItem } from "../../components/page/WorkspaceTabs";

export type EngagementTabId =
  | "overview"
  | "campaigns"
  | "chatbot"
  | "widget"
  | "listmonk"
  | "chatwoot"
  | "postiz"
  | "sending-setup"
  | "email-outreach"
  | "follow-ups";

export function engagementTabs(tenantId: string | undefined, projectId: string | undefined): WorkspaceTabItem[] {
  const p = `/tenants/${tenantId}/projects/${projectId}`;
  return [
    { id: "overview", label: "Overview", to: `${p}/engagement` },
    { id: "campaigns", label: "Campaigns", to: `${p}/campaigns` },
    { id: "chatbot", label: "AI Chatbot", to: `${p}/chatbot` },
    { id: "widget", label: "Website Widget", to: `${p}/widget-settings` },
    { id: "listmonk", label: "Listmonk", to: `${p}/integrations/listmonk` },
    { id: "chatwoot", label: "Chatwoot", to: `${p}/integrations/chatwoot` },
    { id: "postiz", label: "Postiz", to: `${p}/integrations/postiz` },
    { id: "sending-setup", label: "Sending Setup", to: `${p}/sending-setup` },
    { id: "email-outreach", label: "Email Outreach", to: `${p}/email-outreach` },
    { id: "follow-ups", label: "Follow-up Sequences", to: `${p}/follow-ups` },
  ];
}
