import type { LucideIcon } from "lucide-react";
import {
  BadgeCheck,
  BarChart3,
  Bot,
  Building2,
  CalendarCheck,
  CalendarDays,
  ClipboardList,
  Compass,
  Contact,
  CreditCard,
  Crosshair,
  FileSearch,
  FileText,
  FlaskConical,
  Gauge,
  Handshake,
  HeartPulse,
  Home,
  KanbanSquare,
  ListOrdered,
  Magnet,
  Mail,
  Megaphone,
  MessageCircle,
  MessagesSquare,
  GitBranch,
  History,
  LayoutDashboard,
  LineChart,
  Map,
  MessageSquareText,
  MousePointerClick,
  Palette,
  PieChart,
  Plug,
  Radar,
  Repeat,
  Rocket,
  ScrollText,
  Search,
  Send,
  Settings,
  Share2,
  Sparkles,
  Swords,
  Target,
  TrendingUp,
  Users,
  Workflow,
} from "lucide-react";

/**
 * Sidebar navigation, grouped as in the product brief. Every item points at a
 * route that already exists in App.tsx (or an in-page section of one).
 * Menu items from the brief that have no page yet are listed with
 * `soon: true` — shown with a "Coming soon" tag and never linked.
 */
export interface NavItem {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Full path, optionally with a #section anchor. Empty for "Coming soon" items. */
  to: string;
  /** In the brief but no page exists yet: shown with a "Coming soon" tag, not clickable. */
  soon?: boolean;
  /** Only highlight on an exact path match (overview pages). */
  exact?: boolean;
  /** Extra words for the Ctrl+K page search. */
  keywords?: string;
  /** Sub-section id inside a group that has `sections` (My Workspace). */
  section?: string;
  /** Sub-group id inside a group that has `subgroups` (e.g. AI Center's
   * Automation / Optimization & Insights). Unlike `section`/`sections`
   * (one open at a time, My Workspace only), subgroups open independently
   * of each other and of everything else in the sidebar. */
  subgroup?: string;
}

export interface NavSection {
  id: string;
  label: string;
  icon: LucideIcon;
}

/** A collapsible sub-group of items within a NavGroup, e.g. AI Center's
 * "Automation" (Workflow Automation, Autonomous Agents) and "Optimization &
 * Insights" (Growth Experiments, Feedback & Surveys). Collapsed by default;
 * each expands/collapses independently and remembers its own state. */
export interface NavSubgroup {
  id: string;
  label: string;
}

export interface NavGroup {
  id: string;
  label: string;
  items: NavItem[];
  /** Optional sub-sections; each item names its section via `item.section`. */
  sections?: NavSection[];
  /** Optional sub-groups; each item names its subgroup via `item.subgroup`. */
  subgroups?: NavSubgroup[];
  /** Icon for the collapsed rail, where the group becomes one menu button. */
  icon?: LucideIcon;
}

function soon(id: string, label: string, icon: LucideIcon): NavItem {
  return { id, label, icon, to: "", soon: true };
}

export function buildNavGroups(tenantId: string | undefined, projectId: string | undefined): NavGroup[] {
  if (!tenantId) return [];
  const t = `/tenants/${tenantId}`;
  const p = projectId ? `${t}/projects/${projectId}` : null;

  // The real Growth Journey page (setup-only, always revisitable) needs a
  // project — without one it stays a "Coming soon" placeholder.
  const growthJourney: NavItem[] = p
    ? [{ id: "growth-journey", label: "Growth Journey", icon: Map, to: `${p}/growth-journey`, exact: true, keywords: "onboarding guided growth plan stages" }]
    : [soon("growth-journey", "Growth Journey", Map)];

  // Growth Overview (the former Growth Command Center): the permanent,
  // always-available live-metrics page for a project. Same project-required
  // branching as Growth Journey above.
  const growthOverview: NavItem[] = p
    ? [{ id: "growth-overview", label: "Growth Overview", icon: Home, to: `${p}/growth-overview`, exact: true, keywords: "command center dashboard metrics pipeline funnel" }]
    : [soon("growth-overview", "Growth Overview", Home)];

  const settings: NavItem[] = [
    { id: "branding", label: "Branding & Profile", icon: Palette, to: `${t}/branding`, keywords: "logo color organization" },
    { id: "usage", label: "Usage", icon: Gauge, to: `${t}/usage` },
    { id: "plan-usage", label: "Plan & Usage", icon: PieChart, to: `${t}/plan-usage`, keywords: "limits" },
    { id: "billing", label: "Plans & Billing", icon: CreditCard, to: `${t}/billing`, keywords: "invoice subscription" },
    { id: "audit-log", label: "Audit Log", icon: ScrollText, to: `${t}/audit-log`, keywords: "history security" },
  ];


  if (!p) {
    // No project selected: only tenant-level surfaces exist, so show the
    // Growth Overview and Growth Journey placeholders (tenant-wide entry
    // points) and Settings.
    return [
      { id: "growth-overview", label: "Growth Overview", items: growthOverview },
      { id: "growth-journey", label: "Growth Journey", items: growthJourney },
      { id: "settings", label: "Settings", icon: Settings, items: settings },
    ];
  }

  return [
    {
      id: "growth-overview",
      label: "Growth Overview",
      items: growthOverview,
    },
    {
      // Project Overview used to live inside Settings, which buried the
      // project's own dashboard behind a "configuration" label. It's a
      // single top-level destination now (Navigation & Account redesign) —
      // same single-item-group pattern as Growth Overview/Growth Journey.
      // Reuses the existing route/component unchanged (ProjectPage.tsx) —
      // only where it's linked from changed, not what it renders.
      id: "project-overview",
      label: "Project Overview",
      items: [{ id: "project", label: "Project Overview", icon: LayoutDashboard, to: p, exact: true, keywords: "projects dashboard" }],
    },
    {
      id: "growth-journey",
      label: "Growth Journey",
      items: growthJourney,
    },
    // My Workspace's old single combined group (one "My Workspace" entry
    // holding all four areas as collapsible sections) is retired in favor of
    // one top-level expandable group per area — same plain flat-list pattern
    // as Settings below (chevron, no sections/subgroups). Each area's own
    // overview page also carries a WorkspaceTabs strip to the same pages
    // (acquisitionTabs.ts/marketingTabs.ts/engagementTabs.ts/salesTabs.ts),
    // so a page is reachable both from the sidebar and from inside the area.
    {
      id: "acquisition",
      label: "Acquisition",
      icon: Compass,
      items: [
        {
          id: "acquisition-overview",
          label: "Overview",
          icon: Compass,
          to: `${p}/acquisition`,
          exact: true,
          keywords: "prospects leads summary ideal customer profile icp discovery qualification prospecting campaigns company intelligence",
        },
        { id: "discovery", label: "Lead Discovery", icon: Compass, to: `${p}/discovery`, keywords: "find prospects" },
        { id: "prospecting", label: "Prospecting Campaigns", icon: Radar, to: `${p}/prospecting-campaigns` },
        { id: "leads", label: "Leads", icon: Users, to: `${p}#leads-section`, keywords: "contacts" },
        { id: "priority-queue", label: "Priority Queue", icon: ListOrdered, to: `${p}/priority-queue`, keywords: "fit score rubric" },
        { id: "lead-intelligence", label: "Lead Intelligence", icon: FileSearch, to: `${p}/lead-intelligence` },
        { id: "icp-builder", label: "ICP Workspace", icon: Crosshair, to: `${p}/icp-workspace`, keywords: "ideal customer profile draft approved archived" },
        { id: "qualified-leads", label: "Qualified Leads", icon: BadgeCheck, to: `${p}/qualified-leads`, keywords: "qualification queue verified decision maker" },
      ],
    },
    {
      id: "marketing",
      label: "Marketing",
      icon: Megaphone,
      items: [
        { id: "marketing-overview", label: "Overview", icon: Megaphone, to: `${p}/marketing`, exact: true, keywords: "inbound demand summary" },
        { id: "market-intelligence", label: "Market Intelligence", icon: Swords, to: `${p}/market-intelligence`, keywords: "growth analyzer competitor intelligence website analysis keyword opportunities discovery growth intelligence report business understanding icp seo conversion recommended actions summary" },
        { id: "landing-pages", label: "Landing Pages", icon: MousePointerClick, to: `${p}/landing-pages`, keywords: "forms builder" },
        { id: "content-strategy", label: "Content Strategy", icon: ClipboardList, to: `${p}/content-strategy` },
        { id: "seo", label: "Technical SEO", icon: Search, to: `${p}/seo`, keywords: "audit" },
        { id: "competitor-monitoring", label: "Competitor Monitoring", icon: Target, to: `${p}/competitor-monitoring` },
        { id: "conversion", label: "Conversion Optimization", icon: TrendingUp, to: `${p}/conversion-optimization`, keywords: "landing page audit funnel" },
        { id: "social-calendar", label: "Social Content Calendar", icon: CalendarDays, to: `${p}/social-content-calendar` },
        soon("lead-magnets", "Lead Magnets", Magnet),
      ],
    },
    {
      id: "engagement",
      label: "Engagement",
      icon: MessagesSquare,
      items: [
        { id: "engagement-overview", label: "Overview", icon: MessagesSquare, to: `${p}/engagement`, exact: true, keywords: "outreach channels summary" },
        { id: "campaigns", label: "Campaigns", icon: Send, to: `${p}/campaigns`, keywords: "email outreach" },
        { id: "chatbot", label: "AI Chatbot", icon: Bot, to: `${p}/chatbot` },
        { id: "widget", label: "Website Widget", icon: Rocket, to: `${p}/widget-settings`, keywords: "embed key" },
        { id: "listmonk", label: "Listmonk", icon: Mail, to: `${p}/integrations/listmonk`, keywords: "email newsletter" },
        { id: "chatwoot", label: "Chatwoot", icon: MessageCircle, to: `${p}/integrations/chatwoot`, keywords: "live chat" },
        { id: "postiz", label: "Postiz", icon: Share2, to: `${p}/integrations/postiz`, keywords: "social" },
        { id: "sending-setup", label: "Sending Setup", icon: Settings, to: `${p}/sending-setup`, keywords: "smtp domain" },
        { id: "email-outreach", label: "Email Outreach", icon: Mail, to: `${p}/email-outreach`, keywords: "message drafts approval" },
        { id: "follow-ups", label: "Follow-up Sequences", icon: Repeat, to: `${p}/follow-ups`, keywords: "cadence enrollment" },
      ],
    },
    {
      id: "sales",
      label: "Sales & CRM",
      icon: Handshake,
      items: [
        { id: "sales-overview", label: "Overview", icon: Handshake, to: `${p}/sales-crm`, exact: true, keywords: "customers revenue summary" },
        { id: "pipeline", label: "Sales Conversion", icon: KanbanSquare, to: `${p}/sales-pipeline`, keywords: "deals meetings tasks pipeline revenue" },
        { id: "companies", label: "Companies", icon: Building2, to: `${p}/companies`, keywords: "contacts accounts" },
        { id: "crm", label: "CRM Dashboard", icon: BarChart3, to: `${p}/crm-dashboard` },
        { id: "revenue", label: "Revenue Intelligence", icon: LineChart, to: `${p}/revenue-intelligence`, keywords: "forecast" },
        soon("contacts", "Contacts", Contact),
        soon("meetings", "Meetings & Tasks", CalendarCheck),
        soon("deal-health", "Deal Health", HeartPulse),
      ],
    },
    {
      id: "ai-center",
      icon: Sparkles,
      label: "AI Center",
      // Workflow Builder and Approval Center (brief items) have no route or
      // page component at all yet — hidden from customer navigation rather
      // than shown as "Soon" placeholders forever. Nothing to remove: no
      // route or backend code exists for either, so there's nothing left
      // behind. Re-add them here (with a real `to`) once they ship.
      subgroups: [
        { id: "automation", label: "Automation" },
        { id: "optimization", label: "Optimization & Insights" },
      ],
      items: [
        { id: "growth-advisor", label: "Growth Advisor", icon: Sparkles, to: `${p}/growth-advisor`, keywords: "ai recommendations" },
        { id: "growth-assistant", label: "AI Growth Assistant", icon: Bot, to: `${p}/growth-assistant`, keywords: "ai question marketing intelligence agents ask devlauch agent center" },
        { id: "executions", label: "Agent Execution History", icon: History, to: `${p}#agents-section`, keywords: "runs" },
        {
          id: "workflow-automation",
          label: "Workflow Automation",
          icon: Workflow,
          to: `${p}/workflow-automation`,
          keywords: "event triggered conditions actions business processes",
          subgroup: "automation",
        },
        {
          id: "workflows",
          label: "Autonomous Agents",
          icon: GitBranch,
          to: `${p}/workflows`,
          keywords: "workflow runs approval autonomous pipeline ai agent orchestration multi-step execution",
          subgroup: "automation",
        },
        {
          id: "experiments",
          label: "Growth Experiments",
          icon: FlaskConical,
          to: `${p}/growth-experiments`,
          keywords: "ab test conversion statistical analysis",
          subgroup: "optimization",
        },
        {
          id: "feedback",
          label: "Feedback & Surveys",
          icon: MessageSquareText,
          to: `${p}/feedback-surveys`,
          keywords: "nps csat survey customer feedback",
          subgroup: "optimization",
        },
      ],
    },
    {
      // Analytics Center redesign: "Overview" (the `analytics` item, no
      // subgroup) is the flagship landing item; everything else maps onto
      // the recommended 6-section IA via subgroups. Every `to` is UNCHANGED
      // from before this round — this is a navigation/grouping change only,
      // no route was renamed, so no redirect is needed. The two former
      // `soon()` placeholders are removed, not left as dead "Coming soon"
      // entries: "Funnel Analytics" is now genuinely covered by
      // `advanced-analytics` (relabeled "Funnel & Retention" below), and
      // "Campaign Performance" has no backend/route to point to yet — it
      // will be re-added here once one ships, per this file's own
      // established "nothing to remove, re-add once it ships" convention
      // (see the ai-center group's own comment above for the same rule).
      id: "analytics",
      icon: BarChart3,
      label: "Analytics",
      subgroups: [
        { id: "performance", label: "Business Performance" },
        { id: "website", label: "Website Intelligence" },
        { id: "attribution", label: "Attribution" },
        { id: "funnel", label: "Funnel & Retention" },
      ],
      items: [
        { id: "analytics", label: "Overview", icon: BarChart3, to: `${p}/analytics` },
        {
          id: "growth-optimization",
          label: "Growth Analytics & Optimization",
          icon: TrendingUp,
          to: `${p}/growth-optimization`,
          keywords: "experiments ab test advisor",
          subgroup: "performance",
        },
        { id: "growth-analytics", label: "Growth Analytics", icon: TrendingUp, to: `${p}/growth-analytics`, subgroup: "performance" },
        {
          id: "site-analytics",
          label: "Site Analytics",
          icon: LineChart,
          to: `${p}/site-analytics`,
          keywords: "visitors sessions page views",
          subgroup: "website",
        },
        { id: "attribution", label: "Visitor Attribution", icon: Target, to: `${p}/visitor-attribution`, subgroup: "attribution" },
        {
          id: "advanced-analytics",
          label: "Funnel & Retention",
          icon: PieChart,
          to: `${p}/advanced-analytics`,
          keywords: "cohorts funnel advanced analytics",
          subgroup: "funnel",
        },
      ],
    },
    {
      id: "settings",
      icon: Settings,
      label: "Settings",
      items: [
        { id: "project-setup", label: "Project Setup", icon: Rocket, to: `${p}/onboarding`, keywords: "onboarding wizard" },
        { id: "integrations", label: "Integrations", icon: Plug, to: `${p}/integrations`, keywords: "connect providers" },
        ...settings,
        { id: "reports", label: "Reports", icon: FileText, to: `${p}/reports`, keywords: "export download" },
        { id: "project-settings", label: "Project Settings", icon: Settings, to: `${p}#settings-section` },
        soon("organization", "Organization", Building2),
      ],
    },
  ];
}

/** Path part of a nav target, without its #section. */
export function navPath(item: NavItem): string {
  return item.to.split("#")[0] ?? item.to;
}

/** All clickable (non "Coming soon") items across every group, for lookups by target. */
export function flattenNavItems(groups: NavGroup[]): NavItem[] {
  return groups.flatMap((group) => group.items.filter((item) => !item.soon));
}

/**
 * Resolves a stored favorite (the exact `item.to`, #section included) back to
 * its NavItem so the sidebar can render its label/icon.
 */
export function navItemsByTarget(groups: NavGroup[]): Map<string, NavItem> {
  // `Map` the lucide-react icon is imported above and shadows the global constructor in this module.
  const map = new globalThis.Map<string, NavItem>();
  for (const item of flattenNavItems(groups)) {
    if (!map.has(item.to)) map.set(item.to, item);
  }
  return map;
}

/**
 * Resolves a visited pathname (no #section, as `location.pathname` gives it)
 * back to its NavItem for the Recently visited list.
 */
export function navItemsByPath(groups: NavGroup[]): Map<string, NavItem> {
  const map = new globalThis.Map<string, NavItem>();
  for (const item of flattenNavItems(groups)) {
    const path = navPath(item);
    if (!map.has(path)) map.set(path, item);
  }
  return map;
}

/**
 * The label shown under an item's own name in the Favorites/Recently
 * visited flyouts (GCP-console style: "Linked account" over "Billing") — the
 * most specific thing that actually places it: its section label (My
 * Workspace), else its subgroup label (AI Center), else its group's own
 * label. Keyed by `item.to` (not path), matching `navItemsByTarget`.
 */
export function navItemContextLabels(groups: NavGroup[]): Map<string, string> {
  const map = new globalThis.Map<string, string>();
  for (const group of groups) {
    for (const item of group.items) {
      if (map.has(item.to)) continue;
      const sectionLabel = item.section ? group.sections?.find((s) => s.id === item.section)?.label : undefined;
      const subgroupLabel = item.subgroup ? group.subgroups?.find((s) => s.id === item.subgroup)?.label : undefined;
      map.set(item.to, sectionLabel ?? subgroupLabel ?? group.label);
    }
  }
  return map;
}

/** Whether a nav item is the current page. In-page sections are never "current". */
export function isNavItemActive(item: NavItem, pathname: string): boolean {
  if (item.soon || item.to.includes("#")) return false;
  if (item.exact) return pathname === item.to;
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

/** The My Workspace sub-section holding the current page, if any (longest match wins). */
export function activeSectionId(groups: NavGroup[], pathname: string): string | undefined {
  let best: { id: string; len: number } | undefined;
  for (const g of groups) {
    for (const item of g.items) {
      if (item.section && isNavItemActive(item, pathname) && (!best || item.to.length > best.len)) {
        best = { id: item.section, len: item.to.length };
      }
    }
  }
  return best?.id;
}

/** The subgroup (e.g. AI Center's Automation) holding the current page, if any (longest match wins). */
export function activeSubgroupId(groups: NavGroup[], pathname: string): string | undefined {
  let best: { id: string; len: number } | undefined;
  for (const g of groups) {
    for (const item of g.items) {
      if (item.subgroup && isNavItemActive(item, pathname) && (!best || item.to.length > best.len)) {
        best = { id: item.subgroup, len: item.to.length };
      }
    }
  }
  return best?.id;
}

/** The group holding the current page, if any. */
export function activeGroupId(groups: NavGroup[], pathname: string): string | undefined {
  // Longest match wins so /campaigns/:id highlights Campaigns, not the project overview.
  let best: { id: string; len: number } | undefined;
  for (const g of groups) {
    for (const item of g.items) {
      if (isNavItemActive(item, pathname) && (!best || item.to.length > best.len)) best = { id: g.id, len: item.to.length };
    }
  }
  return best?.id;
}

/** Case-insensitive page search over labels, group names and keywords. "Coming soon" items are skipped. */
export function searchNav(groups: NavGroup[], query: string): { item: NavItem; group: NavGroup }[] {
  const q = query.trim().toLowerCase();
  const all = groups.flatMap((group) => group.items.filter((item) => !item.soon).map((item) => ({ item, group })));
  if (!q) return all;
  const words = q.split(/\s+/);
  const hits = all.filter(({ item, group }) => {
    const hay = `${item.label} ${group.label} ${item.keywords ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  // Pages whose own name has a word starting with the query come first.
  const rank = (label: string) => {
    const l = label.toLowerCase();
    if (l.startsWith(q)) return 0;
    if (l.split(/\s+/).some((w) => w.startsWith(words[0] ?? q))) return 1;
    return 2;
  };
  return hits.map((h, i) => ({ h, i, r: rank(h.item.label) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.h);
}
