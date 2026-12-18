import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Compass,
  ExternalLink,
  Eye,
  FileWarning,
  GitCompareArrows,
  Globe,
  Lightbulb,
  ListChecks,
  MapPin,
  Package,
  Pencil,
  PlusCircle,
  Quote,
  RadarIcon,
  RefreshCw,
  Search,
  Sparkles,
  Swords,
  Trash2,
  TriangleAlert,
  Users,
  Wand2,
} from "lucide-react";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { marketingTabs } from "./marketing/marketingTabs";
import { api, ApiError } from "../api/client";
import { startAndPollCompetitorDiscovery } from "../lib/pollCompetitorDiscovery";
import type {
  GrowthIntelligenceCompetitor,
  GrowthIntelligenceReport,
  GrowthIntelligenceTaggedItem,
  GrowthOpportunity,
  MarketResearchFinding,
  MarketResearchListResponse,
  MarketResearchRunResponse,
  Project,
} from "../api/types";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  ConfirmDialog,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerDescription,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Textarea,
  SkeletonCards,
  SkeletonTable,
  SkeletonText,
  StatCard,
  StatGrid,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  toast,
  type BadgeTone,
  type ColumnDef,
} from "../ui";
import {
  buildRecommendedActions,
  filterKeywords,
  honestIssueTitle,
  humanizeIssueType,
  isLimitedCoverage,
  isPhraseKeyword,
  isSiteAuditIssueArray,
  limitedCoverageMessage,
  type SiteAuditIssueLike,
} from "./market-intelligence/websiteAnalysisLogic";

// ===========================================================================
// This page absorbs the former GrowthAnalyzerPage.tsx ("Website Analysis")
// and CompetitorIntelligencePage.tsx ("Competitors" / "Discovery" / "Keyword
// Opportunities") into one unified "Market Intelligence" workspace, per
// docs/DECISIONS.md's Market Intelligence entry. Both source pages' own API
// calls and backend logic are reused as-is (apps/api/src/routes/
// growthAnalyzer.ts and apps/api/src/routes/competitors.ts) — nothing here
// adds a new backend endpoint. Shapes below mirror those route files and
// packages/db migrations 066-069/260-261 exactly; nothing is fabricated.
// The old /growth-analyzer and /competitor-intelligence routes still exist
// in App.tsx, redirecting here (?tab=website-analysis / ?tab=competitors)
// so old deep links keep working.
//
// This page also absorbs the standalone GrowthIntelligenceReportPage.tsx
// (the "Growth Intelligence Report" tab below) — see docs/DECISIONS.md. It
// reuses GET .../growth-intelligence-report (apps/api/src/routes/
// growthIntelligenceReport.ts) as-is; nothing here adds new backend logic.
// The old /growth-intelligence-report route redirects here
// (?tab=growth-intelligence-report), same pattern as above. Sections that
// duplicate another tab's better-integrated view (recommended ICPs,
// competitor intelligence, keyword opportunities, conversion opportunities)
// are shown as compact counts with a cross-link to that tab rather than a
// second rendering of the same rows; sections genuinely unique to this report
// (the AI-labeled executive summary, explicit fact/signal/recommendation
// tagging, SEO findings from the independent seo_audits table, and
// Growth-Advisor-sourced recommended actions) are rendered in full.
// ===========================================================================

/* ---------------------------------------------------------------------- */
/* Website Analysis (formerly GrowthAnalyzerPage.tsx) types               */

interface ExtractedKeyword {
  keyword: string;
  frequency: number;
}

interface SiteAuditIssue {
  issueType: string;
  url: string;
  detail: string;
  severity: "low" | "medium" | "high";
}

interface RecommendedIcp {
  industries: string[];
  geographies: string[];
  segments: string[];
  rationale: string;
}

interface ContentGap {
  competitorName: string;
  gapKeywords: string[];
}

type GrowthAnalysisStatus = "completed" | "partial" | "failed";

interface GrowthAnalysis {
  id: string;
  tenant_id: string;
  project_id: string;
  domain: string;
  status: GrowthAnalysisStatus;
  pages_discovered: number;
  pages_crawled: number;
  crawl_error: string | null;
  sitemap_found: boolean;
  robots_found: boolean;
  extracted_keywords: ExtractedKeyword[];
  products_services: string[];
  value_propositions: string[];
  target_audience_signals: string[];
  recommended_icp: RecommendedIcp;
  content_gaps: ContentGap[];
  conversion_opportunities: SiteAuditIssue[];
  growth_plan_summary: string;
  created_at: string;
}

type GrowthRecommendationType = "icp" | "content_gap" | "conversion_opportunity" | "competitor_opportunity";

interface GrowthRecommendation {
  id: string;
  growth_analysis_id: string;
  recommendation_type: GrowthRecommendationType;
  title: string;
  detail: Record<string, unknown>;
  accepted: boolean;
  accepted_at: string | null;
  accepted_icp_profile_id: string | null;
  /** Added by packages/db/migrations/652_icp_review_workflow.sql — a human's explicit "no thanks" on an ICP suggestion, parallel to accepted_at. */
  dismissed_at?: string | null;
  created_at: string;
}

interface AnalyzeResult {
  analysis: GrowthAnalysis;
  recommendations: GrowthRecommendation[];
}

function growthStatusTone(status: GrowthAnalysisStatus): "neutral" | "success" | "warning" | "danger" {
  switch (status) {
    case "completed":
      return "success";
    case "partial":
      return "warning";
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

/** Honest status label — a failed analysis is always labeled "Failed", never "Completed". */
function growthStatusLabel(status: GrowthAnalysisStatus): string {
  switch (status) {
    case "completed":
      return "Completed";
    case "partial":
      return "Partial";
    case "failed":
      return "Failed";
    default:
      return status;
  }
}

/**
 * A capped, expandable badge list — used for products/services, geographies,
 * industries and audience signals so a site with many real extracted terms
 * doesn't turn into an unreadable wall of chips (per this round's "avoid
 * excessive chips" UI convention). Nothing is hidden permanently — "+N more"
 * always reveals the rest of the real list.
 */
function ExpandableBadgeList({
  items,
  tone = "neutral",
  limit = 10,
  emptyLabel = "None detected.",
}: {
  items: string[];
  tone?: BadgeTone;
  limit?: number;
  emptyLabel?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) {
    return <p className="m-0 text-body-sm text-muted-foreground">{emptyLabel}</p>;
  }
  const shown = expanded ? items : items.slice(0, limit);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {shown.map((item, i) => (
        <Badge key={`${item}-${i}`} tone={tone}>
          {item}
        </Badge>
      ))}
      {items.length > limit ? (
        <Button size="sm" variant="ghost" onClick={() => setExpanded((e) => !e)}>
          {expanded ? "Show less" : `+${items.length - limit} more`}
        </Button>
      ) : null}
    </div>
  );
}

/** One real, non-fabricated fact tile used in the report header strip. */
function ReportFact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-control border border-border bg-surface-muted px-3 py-2.5">
      <span className="text-caption font-medium tracking-wide text-muted-foreground uppercase">{label}</span>
      <span className="text-body-sm font-semibold text-foreground">{value}</span>
    </div>
  );
}

/** A single executive-summary tile — content is always a real, derived fact, never a generated narrative. */
function SummaryCard({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <Card className="flex flex-col gap-2 p-4">
      <div className="flex items-center gap-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary-text [&_svg]:size-3.5" aria-hidden="true">
          {icon}
        </span>
        <p className="m-0 font-heading text-body-sm font-semibold text-foreground">{title}</p>
      </div>
      <div className="text-body-sm text-muted-foreground">{children}</div>
    </Card>
  );
}

/* ---------------------------------------------------------------------- */
/* Overview tab (redesigned as a compact KPI dashboard) helpers            */

/** The Growth Intelligence Report's TaggedItem.evidence for conversion/SEO findings is a free-text "severity: {level}" string (see apps/api/src/routes/growthIntelligenceReport.ts), not a clean field — parsed honestly here rather than guessed. */
function parseSeverityFromEvidence(evidence?: string): "low" | "medium" | "high" | null {
  const match = /severity:\s*(low|medium|high)/i.exec(evidence ?? "");
  return match ? (match[1].toLowerCase() as "low" | "medium" | "high") : null;
}

function severityTone(severity: "low" | "medium" | "high"): "neutral" | "warning" | "danger" {
  return severity === "high" ? "danger" : severity === "medium" ? "warning" : "neutral";
}

/**
 * One technical issue card — used for both real SiteAuditIssue rows
 * (Website Analysis's conversion_opportunities) and SEO findings
 * (Growth Intelligence Report's seoFindings), which this page maps to the
 * same {severity, title, url?, detail} shape rather than rendering raw JSON
 * (see honestIssueTitle/isSiteAuditIssueArray in websiteAnalysisLogic.ts for
 * why that mattered). `title` must already be honestly derived by the
 * caller — this component never guesses "broken link" on its own.
 */
interface IssueCardProps {
  severity: "low" | "medium" | "high";
  title: string;
  url?: string | null;
  detail: string;
}

function IssueCard({ severity, title, url, detail }: IssueCardProps) {
  return (
    <li className="list-none rounded-control border border-border px-3.5 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Badge tone={severityTone(severity)}>{severity}</Badge>
          <span className="truncate font-medium text-foreground">{title}</span>
        </div>
        {url ? (
          <Button size="sm" variant="ghost" asChild>
            <a href={url} target="_blank" rel="noreferrer">
              View details
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          </Button>
        ) : null}
      </div>
      {url ? <p className="m-0 mt-1.5 truncate text-caption text-muted-foreground">{url}</p> : null}
      <p className="m-0 mt-1 text-body-sm text-foreground">{detail}</p>
    </li>
  );
}

/** Adapts a real SiteAuditIssue (conversion_opportunities) to IssueCard's props, applying the honest confirmed-vs-inconclusive broken_link title. */
function conversionIssueToCardProps(issue: SiteAuditIssueLike): IssueCardProps {
  return { severity: issue.severity, title: honestIssueTitle(issue.issueType, issue.detail), url: issue.url, detail: issue.detail };
}

/** Adapts a real Growth Intelligence Report SEO finding (TaggedItem) to IssueCard's props — field/value/sourceUrl/evidence map 1:1 to issueType/detail/url/severity, nothing invented. */
function seoFindingToCardProps(item: GrowthIntelligenceTaggedItem): IssueCardProps {
  const severity = parseSeverityFromEvidence(item.evidence) ?? "low";
  return { severity, title: humanizeIssueType(item.field), url: item.sourceUrl ?? null, detail: item.value };
}

/** A short line of text with a real "View all"/"Show less" expand toggle — used for the Business Understanding summary, which is often several sentences long. Never truncates data, only its initial display. */
function ExpandableText({ text, lines = 2 }: { text: string; lines?: number }) {
  const [expanded, setExpanded] = useState(false);
  const isLong = text.length > 180;
  return (
    <div>
      <p
        className="m-0 text-body-sm text-foreground"
        style={!expanded && isLong ? { display: "-webkit-box", WebkitLineClamp: lines, WebkitBoxOrient: "vertical", overflow: "hidden" } : undefined}
      >
        {text}
      </p>
      {isLong ? (
        <Button size="sm" variant="ghost" className="mt-1" onClick={() => setExpanded((e) => !e)}>
          {expanded ? "Show less" : "View all"}
        </Button>
      ) : null}
    </div>
  );
}

/** Honest label for the Growth Intelligence Report's crawlCoverage.status, which (unlike GrowthAnalysis.status) can also be "not_analyzed". */
function crawlCoverageStatusLabel(status: string): string {
  switch (status) {
    case "completed":
      return "Completed";
    case "partial":
      return "Partial";
    case "failed":
      return "Failed";
    case "not_analyzed":
      return "Not analyzed yet";
    default:
      return status;
  }
}

function crawlCoverageStatusTone(status: string): "neutral" | "success" | "warning" | "danger" {
  switch (status) {
    case "completed":
      return "success";
    case "partial":
      return "warning";
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

/* ---------------------------------------------------------------------- */
/* Growth Intelligence Report tab                                         */
/* (formerly the standalone GrowthIntelligenceReportPage.tsx) helpers      */

/** fact/signal/recommendation badge styling — ported from the retired GrowthIntelligenceReportPage.tsx, restyled to this page's Badge/Card conventions. */
const KIND_BADGE: Record<GrowthIntelligenceTaggedItem["kind"], { tone: BadgeTone; label: string }> = {
  fact: { tone: "neutral", label: "Fact" },
  signal: { tone: "outline", label: "Signal" },
  recommendation: { tone: "brand", label: "Recommendation" },
};

/** One tagged businessUnderstanding/productsServices/targetAudience/seoFindings row. */
function TaggedItemList({ items, emptyLabel }: { items: GrowthIntelligenceTaggedItem[]; emptyLabel: string }) {
  if (items.length === 0) return <EmptyState title={emptyLabel} />;
  return (
    <ul className="m-0 flex flex-col gap-2 pl-0">
      {items.map((item, i) => {
        const b = KIND_BADGE[item.kind] ?? KIND_BADGE.fact;
        return (
          <li key={`${item.field}-${i}`} className="flex list-none flex-col gap-1 rounded-control border border-border px-3.5 py-2.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <p className="m-0 min-w-0 text-body-sm font-medium text-foreground">{item.value}</p>
              <Badge tone={b.tone}>{b.label}</Badge>
            </div>
            <p className="m-0 text-caption text-muted-foreground capitalize">{item.field.replace(/_/g, " ")}</p>
            {item.evidence ? <p className="m-0 text-caption text-muted-foreground">{item.evidence}</p> : null}
            {item.sourceUrl ? (
              <a
                href={item.sourceUrl.startsWith("http") ? item.sourceUrl : `https://${item.sourceUrl}`}
                target="_blank"
                rel="noreferrer"
                className="focus-ring mt-0.5 inline-flex w-fit items-center gap-1 rounded-[4px] text-caption font-medium text-primary-text hover:underline"
              >
                View source
              </a>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** `detail` is free-form jsonb — never assume a flat string; show a known `description` field when present, else a compact JSON fallback. Ported from GrowthIntelligenceReportPage.tsx. */
function actionDetailText(detail: unknown): string | null {
  if (detail == null) return null;
  if (typeof detail === "string") return detail;
  if (typeof detail === "object") {
    const d = detail as Record<string, unknown>;
    if (typeof d.description === "string") return d.description;
    if (typeof d.detail === "string") return d.detail;
  }
  try {
    const text = JSON.stringify(detail);
    return text === "{}" ? null : text;
  } catch {
    return null;
  }
}

/**
 * Shared columns for the Growth Intelligence Report's compact Keyword
 * Intelligence table (keywordOpportunities) — every field maps 1:1 to the
 * real GrowthIntelligenceTaggedItem shape, nothing invented. Module-level
 * (not recreated per render) like KIND_BADGE above.
 */
const keywordOpportunityColumns: ColumnDef<GrowthIntelligenceTaggedItem, unknown>[] = [
  {
    id: "value",
    header: "Keyword opportunity",
    accessorFn: (row) => row.value,
    cell: ({ row }) => (
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium text-foreground">{row.original.value}</span>
        {row.original.evidence ? <span className="truncate text-caption text-muted-foreground">{row.original.evidence}</span> : null}
      </div>
    ),
  },
  {
    id: "kind",
    header: "Type",
    accessorFn: (row) => row.kind,
    cell: ({ row }) => {
      const b = KIND_BADGE[row.original.kind] ?? KIND_BADGE.fact;
      return <Badge tone={b.tone}>{b.label}</Badge>;
    },
  },
  {
    id: "source",
    header: "Source",
    enableSorting: false,
    accessorFn: (row) => row.sourceUrl ?? "",
    cell: ({ row }) =>
      row.original.sourceUrl ? (
        <a
          href={row.original.sourceUrl.startsWith("http") ? row.original.sourceUrl : `https://${row.original.sourceUrl}`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-caption font-medium text-primary-text hover:underline"
        >
          View
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      ) : (
        <span className="text-caption text-muted-foreground">—</span>
      ),
  },
];

/** Same source data/shape as keywordOpportunityColumns but for seoFindings, with an added parsed-severity column (see parseSeverityFromEvidence's own doc comment on why severity is embedded in the free-text evidence field rather than its own column). */
const seoFindingColumns: ColumnDef<GrowthIntelligenceTaggedItem, unknown>[] = [
  {
    id: "value",
    header: "Finding",
    accessorFn: (row) => row.value,
    cell: ({ row }) => (
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium text-foreground">{humanizeIssueType(row.original.field)}</span>
        <span className="truncate text-caption text-muted-foreground">{row.original.value}</span>
      </div>
    ),
  },
  {
    id: "severity",
    header: "Severity",
    accessorFn: (row) => parseSeverityFromEvidence(row.evidence) ?? "low",
    cell: ({ getValue }) => {
      const severity = getValue() as "low" | "medium" | "high";
      return <Badge tone={severityTone(severity)}>{severity}</Badge>;
    },
  },
  {
    id: "source",
    header: "Page",
    enableSorting: false,
    accessorFn: (row) => row.sourceUrl ?? "",
    cell: ({ row }) =>
      row.original.sourceUrl ? (
        <a href={row.original.sourceUrl} target="_blank" rel="noreferrer" className="block max-w-xs truncate text-caption font-medium text-primary-text hover:underline">
          {row.original.sourceUrl}
        </a>
      ) : (
        <span className="text-caption text-muted-foreground">—</span>
      ),
  },
];

/** Growth Intelligence Report's own compact competitor table — same real competitorIntelligence rows the cross-link summary used to only count, now genuinely browsable (search/sort) without leaving this tab. "View competitors" still links out to the full Competitors tab for crawling/editing. */
const girCompetitorColumns: ColumnDef<GrowthIntelligenceCompetitor, unknown>[] = [
  {
    id: "name",
    header: "Competitor",
    accessorFn: (row) => row.name,
    cell: ({ row }) => (
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium text-foreground">{row.original.name}</span>
        <span className="truncate text-caption text-muted-foreground">{row.original.domain}</span>
      </div>
    ),
  },
  {
    id: "keywordsTracked",
    header: "Keywords tracked",
    accessorFn: (row) => row.keywordsTracked,
  },
  {
    id: "lastCrawledAt",
    header: "Last analyzed",
    accessorFn: (row) => row.lastCrawledAt ?? "",
    cell: ({ row }) => (row.original.lastCrawledAt ? formatDateTime(row.original.lastCrawledAt) : "Never"),
  },
];

/* ---------------------------------------------------------------------- */
/* Competitors / Discovery / Keyword Opportunities                        */
/* (formerly CompetitorIntelligencePage.tsx) types                        */

interface Competitor {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  domain: string;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  last_crawled_at: string | null;
  has_been_analyzed: boolean;
}

interface SnapshotPage {
  url: string;
  pageType: string;
  title?: string;
  extractedText: string;
  contentHash: string;
}

interface CompetitorSnapshot {
  id: string;
  competitor_id: string;
  crawled_at: string;
  pages: SnapshotPage[];
  extracted_keywords: ExtractedKeyword[];
  raw_metadata: Record<string, unknown>;
  created_at: string;
}

type CompetitorChangeType = "new_page" | "content_changed" | "page_removed";

interface CompetitorChange {
  id: string;
  competitor_id: string;
  change_type: CompetitorChangeType;
  page_url: string;
  diff_summary: string;
  detected_at: string;
}

interface CompetitorCrawlResult {
  snapshot: CompetitorSnapshot;
  changesDetected: CompetitorChange[];
}

interface PricingSignal {
  sentence: string;
  pageUrl: string;
}

interface CompetitorReport {
  competitor: Competitor;
  latestSnapshot: CompetitorSnapshot | null;
  recentChanges: CompetitorChange[];
  topKeywords: ExtractedKeyword[];
  positioningSummary: string;
  pricingSignals: PricingSignal[];
}

interface CompetitorCandidate {
  domain: string;
  title: string | null;
  snippet: string | null;
  matchedQuery: string;
  sourceUrl: string | null;
  /** Real, explainable reasons this candidate scored as relevant (competitorRelevanceScoring.ts) — the "why" shown to the user; empty for an unverified/rejected candidate. */
  reasons?: string[];
  /** 'verified' once crawled and scored; undefined for a raw/uncrawled candidate. */
  verificationStatus?: "verified" | "unverified";
  classification?: "strong" | "possible" | "rejected";
  provider?: string | null;
}

interface DiscoveryResult {
  configured: boolean;
  message: string;
  queriesRun: string[];
  candidates: CompetitorCandidate[];
  /** Crawled + scored, genuinely relevant candidates from THIS batch — the count shown as "N competitors discovered" (candidates also includes unverified/rejected noise and shouldn't be counted for that). */
  verifiedRelevant: CompetitorCandidate[];
}

interface KeywordOpportunity {
  keyword: string;
  competitorCount: number;
  combinedFrequency: number;
  competitors: Array<{ competitorName: string; frequency: number }>;
  /** Real crawled page URLs this term was actually found on (empty for snapshots taken before this was tracked). */
  sourcePages: string[];
  /** 'pending' | 'accepted' (tracked) — 'dismissed' opportunities are excluded from the list entirely by the API. */
  status: "pending" | "accepted" | "dismissed";
  /** Whether this exact term already has a keyword_rankings row (routes/seo.ts's existing keyword-tracking feature). */
  alreadyTrackedAsKeyword: boolean;
}

interface KeywordOpportunitiesResult {
  hasOwnSiteData: boolean;
  hasCompetitorData: boolean;
  opportunities: KeywordOpportunity[];
}

/* ---------------------------------------------------------------------- */
/* Comparison tab: "my website vs. my tracked competitors", side by side. */
/* Shapes mirror apps/api/src/lib/competitorComparison.ts exactly — every  */
/* field is REAL (growth_analyses / competitor_snapshots /                */
/* competitor_changes), never fabricated. A dimension this platform       */
/* genuinely can't back with real data today (competitor value            */
/* propositions, the tenant's own pricing signals, the tenant's own       */
/* recent-changes timeline) comes back with source: "not_available" and a */
/* real, honest `note` explaining why — rendered as-is, never hidden.     */

type ComparisonSource = "growth_analyses" | "competitor_snapshots" | "competitor_changes" | "not_available";

interface SourcedField<T> {
  values: T;
  source: ComparisonSource;
  lastUpdatedAt: string | null;
  note?: string;
}

interface ComparisonChangeRow {
  id: string;
  changeType: string;
  pageUrl: string;
  diffSummary: string;
  detectedAt: string;
}

interface OwnSiteComparison {
  domain: string | null;
  analyzedAt: string | null;
  productsServices: SourcedField<string[]>;
  valuePropositions: SourcedField<string[]>;
  pricingSignals: SourcedField<PricingSignal[]>;
  topKeywords: SourcedField<ExtractedKeyword[]>;
  recentChanges: SourcedField<ComparisonChangeRow[]>;
}

interface CompetitorComparisonEntry {
  competitorId: string;
  name: string;
  domain: string;
  snapshotCrawledAt: string | null;
  productsServices: SourcedField<string[]>;
  valuePropositions: SourcedField<string[]>;
  pricingSignals: SourcedField<PricingSignal[]>;
  topKeywords: SourcedField<ExtractedKeyword[]>;
  recentChanges: SourcedField<ComparisonChangeRow[]>;
}

interface ComparisonContentGap {
  competitorName: string;
  gapKeywords: string[];
}

interface ComparisonResult {
  ownSite: OwnSiteComparison;
  competitors: CompetitorComparisonEntry[];
  contentGaps: ComparisonContentGap[];
  recommendedActions: string[];
  limitations: string[];
}

function sourceLabel(source: ComparisonSource): string {
  switch (source) {
    case "growth_analyses":
      return "Your website analysis";
    case "competitor_snapshots":
      return "Competitor crawl";
    case "competitor_changes":
      return "Detected changes";
    default:
      return "Not available";
  }
}

/** Real source + last-updated caption — spec requirement: every observation shows its real source and last-updated time. */
function SourceCaption({ field }: { field: SourcedField<unknown> }) {
  return (
    <p className="m-0 mt-1 text-caption text-muted-foreground">
      Source: {sourceLabel(field.source)}
      {field.lastUpdatedAt ? ` · Updated ${formatDateTime(field.lastUpdatedAt)}` : ""}
    </p>
  );
}

function NotAvailableCell({ note }: { note?: string }) {
  return (
    <div>
      <Badge tone="outline">Not available</Badge>
      <p className="m-0 mt-1 text-caption text-muted-foreground">{note ?? "No data yet."}</p>
    </div>
  );
}

function ComparisonListField({ field }: { field: SourcedField<string[]> }) {
  if (field.source === "not_available" || field.values.length === 0) {
    return <NotAvailableCell note={field.note ?? (field.values.length === 0 ? "None detected." : undefined)} />;
  }
  return (
    <div>
      <div className="flex flex-wrap gap-1">
        {field.values.slice(0, 10).map((v, i) => (
          <Badge key={`${v}-${i}`} tone="neutral">
            {v}
          </Badge>
        ))}
      </div>
      <SourceCaption field={field} />
      {field.note ? <p className="m-0 mt-1 text-caption text-muted-foreground">{field.note}</p> : null}
    </div>
  );
}

function ComparisonKeywordField({ field }: { field: SourcedField<ExtractedKeyword[]> }) {
  if (field.source === "not_available" || field.values.length === 0) {
    return <NotAvailableCell note={field.note ?? "No keywords extracted yet."} />;
  }
  return (
    <div>
      <div className="flex flex-wrap gap-1">
        {field.values.slice(0, 10).map((k) => (
          <Badge key={k.keyword} tone="neutral">
            {k.keyword} · {k.frequency}
          </Badge>
        ))}
      </div>
      <SourceCaption field={field} />
    </div>
  );
}

function ComparisonPricingField({ field }: { field: SourcedField<PricingSignal[]> }) {
  if (field.source === "not_available" || field.values.length === 0) {
    return <NotAvailableCell note={field.note ?? "No pricing/plan language found."} />;
  }
  return (
    <div className="flex flex-col gap-1.5">
      {field.values.slice(0, 3).map((s, i) => (
        <p key={i} className="m-0 text-body-sm text-foreground">
          &ldquo;{s.sentence}&rdquo;
        </p>
      ))}
      <SourceCaption field={field} />
    </div>
  );
}

function ComparisonChangesField({ field }: { field: SourcedField<ComparisonChangeRow[]> }) {
  if (field.source === "not_available" || field.values.length === 0) {
    return <NotAvailableCell note={field.note ?? "No changes detected in the last 30 days."} />;
  }
  return (
    <div className="flex flex-col gap-1">
      {field.values.slice(0, 3).map((c) => (
        <p key={c.id} className="m-0 text-body-sm text-foreground">
          {changeTypeLabel(c.changeType as CompetitorChangeType)}: {c.diffSummary}
        </p>
      ))}
      <SourceCaption field={field} />
    </div>
  );
}

function ComparisonEntityHeader({ label, domain }: { label: string; domain?: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <p className="m-0 font-heading text-body-sm font-semibold text-foreground">{label}</p>
      {domain ? <p className="m-0 text-caption text-muted-foreground">{domain}</p> : null}
    </div>
  );
}

/** Shared grid shell for one dimension's side-by-side row: "Your site" column + one column per included competitor. */
function ComparisonDimensionGrid({
  comparison,
  ownCell,
  competitorCell,
}: {
  comparison: ComparisonResult;
  ownCell: ReactNode;
  competitorCell: (c: CompetitorComparisonEntry) => ReactNode;
}) {
  const columnCount = 1 + comparison.competitors.length;
  return (
    <div className="grid gap-4" style={{ gridTemplateColumns: `repeat(${Math.min(columnCount, 4)}, minmax(0, 1fr))` }}>
      <div className="flex flex-col gap-1.5">
        <ComparisonEntityHeader label="Your site" domain={comparison.ownSite.domain ?? undefined} />
        {ownCell}
      </div>
      {comparison.competitors.map((c) => (
        <div key={c.competitorId} className="flex flex-col gap-1.5">
          <ComparisonEntityHeader label={c.name} domain={c.domain} />
          {competitorCell(c)}
        </div>
      ))}
    </div>
  );
}

/** Thin Card wrapper around a ComparisonDimensionGrid, keyed by a plain dimension title. */
function ComparisonDimensionCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

// Genuinely LLM-backed (calls getLlmProvider()) — honestly reports
// "not_configured" rather than fabricating a result. See
// apps/api/src/lib/agentPlatform/agents/competitorIntelligenceAgent.ts.
type AgentRunStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

interface CompetitorIntelligenceAgentOutput {
  summary: string;
  positioningSignals: string[];
  recentChanges: string[];
  evidence: string[];
}

interface AgentRunResult {
  status: AgentRunStatus;
  output: CompetitorIntelligenceAgentOutput | null;
  error?: string;
}

type AiInsightState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "not_configured" }
  | { status: "budget_exceeded" }
  | { status: "error"; message: string }
  | { status: "ok"; output: CompetitorIntelligenceAgentOutput };

function changeTypeTone(changeType: CompetitorChangeType): "neutral" | "info" | "success" | "warning" | "danger" {
  switch (changeType) {
    case "new_page":
      return "success";
    case "content_changed":
      return "info";
    case "page_removed":
      return "warning";
    default:
      return "neutral";
  }
}

function changeTypeLabel(changeType: CompetitorChangeType): string {
  switch (changeType) {
    case "new_page":
      return "New page";
    case "content_changed":
      return "Content changed";
    case "page_removed":
      return "Page removed";
    default:
      return changeType;
  }
}

/** Accepts "acme.com" or "https://acme.com/path" — mirrors the backend's own normalizeDomainToOrigin leniency. */
function isLikelyDomainOrUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const withoutProtocol = trimmed.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(withoutProtocol);
}

function displayDomain(domain: string): string {
  return domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

/**
 * The form accepts "acme.com" or "https://acme.com/path" (isLikelyDomainOrUrl), but
 * /growth-analyses/analyze's zod schema only accepts a bare host (no protocol, path,
 * or trailing slash) — strip down to that before sending, or the API 400s with
 * "Request validation failed" on anything pasted with a scheme or trailing path.
 */
function normalizeDomainForAnalysis(value: string): string {
  return value
    .trim()
    .replace(/^https?:\/\//i, "")
    .split(/[/?#]/)[0]
    .replace(/\.+$/, "");
}

function faviconUrl(domain: string): string {
  return `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(displayDomain(domain))}`;
}

function formatDateTime(value: string | null): string {
  if (!value) return "Never";
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

interface CompetitorFormValues {
  name: string;
  domain: string;
  notes: string;
}

const EMPTY_FORM: CompetitorFormValues = { name: "", domain: "", notes: "" };

type TabId =
  | "overview"
  | "website-analysis"
  | "competitors"
  | "keyword-opportunities"
  | "comparison"
  | "growth-intelligence-report"
  | "market-research"
  | "growth-opportunities";
const TAB_IDS: TabId[] = [
  "overview",
  "website-analysis",
  "competitors",
  "keyword-opportunities",
  "comparison",
  "growth-intelligence-report",
  "market-research",
  "growth-opportunities",
];

const RESEARCH_TYPE_LABELS: Record<string, string> = {
  industry_overview: "Industry overview",
  industry_segments: "Industry segments",
  market_trends: "Market trends",
  customer_problems: "Customer problems",
  buyer_behavior: "Buyer behavior",
  emerging_opportunities: "Emerging opportunities",
  competitive_landscape: "Competitive landscape",
  market_positioning: "Market positioning",
  geographic_markets: "Geographic markets",
  industry_terminology: "Industry terminology",
  regulatory: "Regulatory",
};

const OPPORTUNITY_CATEGORY_LABELS: Record<string, string> = {
  underserved_segment: "Underserved segment",
  geographic_expansion: "Geographic expansion",
  product_positioning: "Product positioning",
  competitor_weakness: "Competitor weakness",
  keyword_gap: "Keyword gap",
  content_gap: "Content gap",
  conversion_improvement: "Conversion improvement",
  new_use_case: "New use case",
  partnership: "Partnership",
  pricing_packaging: "Pricing & packaging",
};

function impactTone(value: "low" | "medium" | "high" | null): "neutral" | "warning" | "danger" {
  return value === "high" ? "danger" : value === "medium" ? "warning" : "neutral";
}

export function MarketIntelligencePage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const base = `/tenants/${tenantId}/projects/${projectId}`;
  const [searchParams, setSearchParams] = useSearchParams();

  // "keyword-opportunities" used to be its own tab; it's now merged into
  // "competitors" (Competitor Intelligence) as one unified workflow. Normalize
  // any old bookmarked/shared link so it still lands on the right place.
  const requestedTabRaw = searchParams.get("tab");
  const requestedTab = requestedTabRaw === "keyword-opportunities" ? "competitors" : requestedTabRaw;
  const tab: TabId = TAB_IDS.includes(requestedTab as TabId) ? (requestedTab as TabId) : "overview";
  function setTab(next: TabId) {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      params.set("tab", next);
      return params;
    });
  }

  const [project, setProject] = useState<Project | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  /* ---------------- Website Analysis state ---------------- */
  const [analyses, setAnalyses] = useState<GrowthAnalysis[] | null>(null);
  const [domain, setDomain] = useState("");
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [selectedAnalysisId, setSelectedAnalysisId] = useState<string | null>(null);
  const [removeAnalysisTarget, setRemoveAnalysisTarget] = useState<GrowthAnalysis | null>(null);
  const [analysisRecommendations, setAnalysisRecommendations] = useState<GrowthRecommendation[] | null>(null);
  const [analysisDetailError, setAnalysisDetailError] = useState<string | null>(null);
  const [analysisDetailLoading, setAnalysisDetailLoading] = useState(false);
  const [acceptingId, setAcceptingId] = useState<string | null>(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [reanalyzing, setReanalyzing] = useState(false);
  const [keywordQuery, setKeywordQuery] = useState("");
  const [icpEditOpen, setIcpEditOpen] = useState(false);
  const [icpEditForm, setIcpEditForm] = useState({ industries: "", geographies: "", segments: "" });
  const [dismissIcpTarget, setDismissIcpTarget] = useState<{ analysisId: string; recommendationId: string } | null>(null);

  /* ---------------- Competitors state ---------------- */
  const [competitors, setCompetitors] = useState<Competitor[] | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState<"create" | "edit">("create");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<CompetitorFormValues>(EMPTY_FORM);
  const [formErrors, setFormErrors] = useState<{ name?: string; domain?: string }>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Competitor | null>(null);
  const [crawlingId, setCrawlingId] = useState<string | null>(null);

  const [selectedCompetitorId, setSelectedCompetitorId] = useState<string | null>(null);
  const [changes, setChanges] = useState<CompetitorChange[] | null>(null);
  const [report, setReport] = useState<CompetitorReport | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [aiInsight, setAiInsight] = useState<AiInsightState>({ status: "idle" });

  /* ---------------- Discovery state ---------------- */
  const [discovering, setDiscovering] = useState(false);
  const [discoveryResult, setDiscoveryResult] = useState<DiscoveryResult | null>(null);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  /** Accumulated across every "Discover competitors"/"Search Again" click this session, deduped by domain — a later search's failure never clears what an earlier one already found. */
  const [discoveredCandidates, setDiscoveredCandidates] = useState<CompetitorCandidate[]>([]);
  const [hasSearchedOnce, setHasSearchedOnce] = useState(false);

  /* ---------------- Keyword opportunities state ---------------- */
  const [opportunities, setOpportunities] = useState<KeywordOpportunitiesResult | null>(null);
  const [opportunitiesError, setOpportunitiesError] = useState<string | null>(null);
  const [opportunitiesLoading, setOpportunitiesLoading] = useState(true);
  const [keywordActionTarget, setKeywordActionTarget] = useState<string | null>(null);
  const [keywordActionError, setKeywordActionError] = useState<string | null>(null);

  /* ---------------- Growth Intelligence Report state ---------------- */
  const [girReport, setGirReport] = useState<GrowthIntelligenceReport | null>(null);
  const [girError, setGirError] = useState<string | null>(null);
  const [girLoading, setGirLoading] = useState(true);
  // Compact-dashboard redesign: which inner section of the Growth
  // Intelligence Report tab is showing. Local-only (not URL-persisted, as
  // this page's outer `tab` is) -- this is a within-tab detail view, not a
  // separate navigable page.
  const [girSubTab, setGirSubTab] = useState<"overview" | "business" | "icp" | "keywords" | "seo" | "competitors">(
    "overview",
  );

  /* ---------------- Comparison state ---------------- */
  const [comparison, setComparison] = useState<ComparisonResult | null>(null);
  const [comparisonError, setComparisonError] = useState<string | null>(null);
  const [comparisonLoading, setComparisonLoading] = useState(true);
  // Empty selection means "every active tracked competitor" (the backend's own default) — never a hidden filter.
  const [selectedComparisonIds, setSelectedComparisonIds] = useState<string[]>([]);

  /* ---------------- Market Research state ---------------- */
  const [marketResearch, setMarketResearch] = useState<MarketResearchListResponse | null>(null);
  const [marketResearchLoading, setMarketResearchLoading] = useState(true);
  const [marketResearchError, setMarketResearchError] = useState<string | null>(null);
  const [runningResearch, setRunningResearch] = useState(false);
  const [lastResearchRun, setLastResearchRun] = useState<MarketResearchRunResponse | null>(null);

  /* ---------------- Growth Opportunities state ---------------- */
  const [opportunitiesList, setOpportunitiesList] = useState<GrowthOpportunity[] | null>(null);
  const [opportunitiesListLoading, setOpportunitiesListLoading] = useState(true);
  const [opportunitiesListError, setOpportunitiesListError] = useState<string | null>(null);
  const [generatingOpportunities, setGeneratingOpportunities] = useState(false);
  const [updatingOpportunityId, setUpdatingOpportunityId] = useState<string | null>(null);

  /* ================= Loaders ================= */

  const loadCore = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setListLoading(true);
    setLoadError(null);
    try {
      const [projectRes, analysesRes, competitorsRes] = await Promise.all([
        api.get<{ project: Project }>(`${base}`),
        api.get<{ analyses: GrowthAnalysis[] }>(`${base}/growth-analyses`),
        api.get<{ competitors: Competitor[] }>(`${base}/competitors`),
      ]);
      setProject(projectRes.project);
      setAnalyses(analysesRes.analyses);
      setCompetitors(competitorsRes.competitors);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load this project's market intelligence data.");
    } finally {
      setListLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    loadCore();
  }, [loadCore]);

  const loadOpportunities = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setOpportunitiesError(null);
    setOpportunitiesLoading(true);
    try {
      const result = await api.get<KeywordOpportunitiesResult>(`${base}/competitors/keyword-opportunities`);
      setOpportunities(result);
    } catch (err) {
      setOpportunitiesError(err instanceof ApiError ? err.message : "Could not load keyword opportunities.");
    } finally {
      setOpportunitiesLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    loadOpportunities();
  }, [loadOpportunities]);

  async function handleKeywordOpportunityStatus(keyword: string, status: "accepted" | "dismissed") {
    if (!tenantId || !projectId) return;
    setKeywordActionError(null);
    setKeywordActionTarget(keyword);
    try {
      await api.patch(`${base}/competitors/keyword-opportunities/${encodeURIComponent(keyword)}`, { status });
      await loadOpportunities();
    } catch (err) {
      setKeywordActionError(err instanceof ApiError ? err.message : "Could not update this keyword opportunity.");
    } finally {
      setKeywordActionTarget(null);
    }
  }

  async function handleAddKeywordToTracking(keyword: string) {
    if (!tenantId || !projectId) return;
    setKeywordActionError(null);
    setKeywordActionTarget(keyword);
    try {
      await api.post(`${base}/seo/keyword-rankings`, { keyword });
      await loadOpportunities();
    } catch (err) {
      setKeywordActionError(err instanceof ApiError ? err.message : "Could not add this keyword to tracking.");
    } finally {
      setKeywordActionTarget(null);
    }
  }

  const loadGrowthIntelligenceReport = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setGirError(null);
    setGirLoading(true);
    try {
      const result = await api.get<GrowthIntelligenceReport>(`${base}/growth-intelligence-report`);
      setGirReport(result);
    } catch (err) {
      setGirError(err instanceof ApiError ? err.message : "Could not load the growth intelligence report.");
    } finally {
      setGirLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    loadGrowthIntelligenceReport();
  }, [loadGrowthIntelligenceReport]);

  const loadComparison = useCallback(
    async (competitorIds?: string[]) => {
      if (!tenantId || !projectId) return;
      setComparisonError(null);
      setComparisonLoading(true);
      try {
        const ids = competitorIds && competitorIds.length > 0 ? competitorIds : undefined;
        const query = ids ? `?competitorIds=${ids.map(encodeURIComponent).join(",")}` : "";
        const result = await api.get<ComparisonResult>(`${base}/competitors/comparison${query}`);
        setComparison(result);
      } catch (err) {
        setComparisonError(err instanceof ApiError ? err.message : "Could not load the competitor comparison.");
      } finally {
        setComparisonLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tenantId, projectId],
  );

  useEffect(() => {
    loadComparison();
  }, [loadComparison]);

  function toggleComparisonCompetitor(id: string) {
    setSelectedComparisonIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  const loadMarketResearch = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setMarketResearchError(null);
    setMarketResearchLoading(true);
    try {
      const result = await api.get<MarketResearchListResponse>(`${base}/market-research`);
      setMarketResearch(result);
    } catch (err) {
      setMarketResearchError(err instanceof ApiError ? err.message : "Could not load market research.");
    } finally {
      setMarketResearchLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    loadMarketResearch();
  }, [loadMarketResearch]);

  const loadGrowthOpportunities = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setOpportunitiesListError(null);
    setOpportunitiesListLoading(true);
    try {
      const result = await api.get<{ opportunities: GrowthOpportunity[] }>(`${base}/growth-opportunities`);
      setOpportunitiesList(result.opportunities);
    } catch (err) {
      setOpportunitiesListError(err instanceof ApiError ? err.message : "Could not load growth opportunities.");
    } finally {
      setOpportunitiesListLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, projectId]);

  useEffect(() => {
    loadGrowthOpportunities();
  }, [loadGrowthOpportunities]);

  const loadAnalysisDetail = useCallback(
    async (analysisId: string) => {
      if (!tenantId || !projectId) return;
      setAnalysisDetailError(null);
      setAnalysisDetailLoading(true);
      try {
        const detail = await api.get<{ analysis: GrowthAnalysis; recommendations: GrowthRecommendation[] }>(
          `${base}/growth-analyses/${analysisId}`,
        );
        setAnalysisRecommendations(detail.recommendations);
        setAnalyses((prev) => (prev ? prev.map((a) => (a.id === analysisId ? detail.analysis : a)) : prev));
      } catch (err) {
        setAnalysisDetailError(err instanceof ApiError ? err.message : "Could not load this analysis's detail.");
      } finally {
        setAnalysisDetailLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tenantId, projectId],
  );

  const loadCompetitorDetail = useCallback(
    async (competitorId: string) => {
      if (!tenantId || !projectId) return;
      setDetailError(null);
      setDetailLoading(true);
      try {
        const [changesRes, reportRes] = await Promise.all([
          api.get<{ changes: CompetitorChange[] }>(`${base}/competitors/${competitorId}/changes`),
          api.get<CompetitorReport>(`${base}/competitors/${competitorId}/report`),
        ]);
        setChanges(changesRes.changes);
        setReport(reportRes);
      } catch (err) {
        setDetailError(err instanceof ApiError ? err.message : "Could not load this competitor's report.");
      } finally {
        setDetailLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tenantId, projectId],
  );

  /* ================= Website Analysis handlers ================= */

  async function handleAnalyze(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId) return;
    setAnalyzeError(null);
    setAnalyzing(true);
    try {
      const result = await api.post<AnalyzeResult>(`${base}/growth-analyses/analyze`, {
        domain: normalizeDomainForAnalysis(domain),
      });
      setDomain("");
      await loadCore();
      setSelectedAnalysisId(result.analysis.id);
      setAnalysisRecommendations(result.recommendations);
      toast.success("Website analysis complete", { description: `${result.analysis.domain} was analyzed successfully.` });
    } catch (err) {
      setAnalyzeError(err instanceof ApiError ? err.message : "This analysis failed to run.");
    } finally {
      setAnalyzing(false);
    }
  }

  function selectAnalysis(analysisId: string) {
    setSelectedAnalysisId(analysisId);
    setAnalysisRecommendations(null);
    setAcceptError(null);
    setKeywordQuery("");
    loadAnalysisDetail(analysisId);
  }

  async function handleRemoveAnalysis() {
    if (!tenantId || !projectId || !removeAnalysisTarget) return;
    await api.delete(`${base}/growth-analyses/${removeAnalysisTarget.id}`);
    toast.success("Analysis removed", { description: `The ${removeAnalysisTarget.domain} run from ${new Date(removeAnalysisTarget.created_at).toLocaleString()} was deleted.` });
    setAnalyses((prev) => (prev ? prev.filter((a) => a.id !== removeAnalysisTarget.id) : prev));
    if (selectedAnalysisId === removeAnalysisTarget.id) {
      setSelectedAnalysisId(null);
      setAnalysisRecommendations(null);
    }
    setRemoveAnalysisTarget(null);
  }

  /** Re-runs the same real analyze call used by the form above, for a domain that was already analyzed before — this is the report header's "Re-run analysis" action, not a new backend capability. */
  async function handleReanalyze(domainToAnalyze: string) {
    if (!tenantId || !projectId) return;
    setAnalyzeError(null);
    setReanalyzing(true);
    try {
      const result = await api.post<AnalyzeResult>(`${base}/growth-analyses/analyze`, {
        domain: normalizeDomainForAnalysis(domainToAnalyze),
      });
      await loadCore();
      setSelectedAnalysisId(result.analysis.id);
      setAnalysisRecommendations(result.recommendations);
      setKeywordQuery("");
      toast.success("Website analysis complete", { description: `${result.analysis.domain} was analyzed successfully.` });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "This analysis failed to run.";
      setAnalyzeError(message);
      toast.error("Analysis failed", { description: message });
    } finally {
      setReanalyzing(false);
    }
  }

  async function handleAcceptIcp(
    analysisId: string,
    recommendationId: string,
    overrides?: { industries?: string[]; geographies?: string[]; segments?: string[] },
  ) {
    if (!tenantId || !projectId) return;
    setAcceptError(null);
    setAcceptingId(recommendationId);
    try {
      await api.post(`${base}/growth-analyses/${analysisId}/accept-icp`, { recommendationId, ...overrides });
      await loadAnalysisDetail(analysisId);
      setIcpEditOpen(false);
      toast.success("Accepted into ICP profiles");
    } catch (err) {
      setAcceptError(err instanceof ApiError ? err.message : "Could not accept this ICP suggestion.");
    } finally {
      setAcceptingId(null);
    }
  }

  function parseCommaList(value: string): string[] {
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function openIcpEditDialog() {
    if (!selectedAnalysis) return;
    setIcpEditForm({
      industries: selectedAnalysis.recommended_icp.industries.join(", "),
      geographies: selectedAnalysis.recommended_icp.geographies.join(", "),
      segments: selectedAnalysis.recommended_icp.segments.join(", "),
    });
    setIcpEditOpen(true);
  }

  async function handleSaveIcpEdit() {
    if (!selectedAnalysis || !icpRecommendation) return;
    await handleAcceptIcp(selectedAnalysis.id, icpRecommendation.id, {
      industries: parseCommaList(icpEditForm.industries),
      geographies: parseCommaList(icpEditForm.geographies),
      segments: parseCommaList(icpEditForm.segments),
    });
  }

  /**
   * Explicit "no thanks" on an ICP suggestion — real backend endpoint added
   * alongside this redesign (POST .../growth-analyses/:id/dismiss-icp,
   * packages/db/migrations/652_icp_review_workflow.sql's dismissed_at
   * column), following accept-icp's exact pattern. Never fakes this: if the
   * call fails, ConfirmDialog shows the real error inline and nothing
   * changes.
   */
  async function handleDismissIcp() {
    if (!tenantId || !projectId || !dismissIcpTarget) return;
    await api.post(`${base}/growth-analyses/${dismissIcpTarget.analysisId}/dismiss-icp`, {
      recommendationId: dismissIcpTarget.recommendationId,
    });
    await loadAnalysisDetail(dismissIcpTarget.analysisId);
    toast.success("ICP suggestion dismissed");
  }

  /* ================= Competitors handlers ================= */

  function openAddDialog() {
    setFormMode("create");
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFormErrors({});
    setSaveError(null);
    setFormOpen(true);
  }

  function openEditDialog(c: Competitor) {
    setFormMode("edit");
    setEditingId(c.id);
    setForm({ name: c.name, domain: c.domain, notes: c.notes ?? "" });
    setFormErrors({});
    setSaveError(null);
    setFormOpen(true);
  }

  function openAddFromCandidate(candidate: CompetitorCandidate) {
    setFormMode("create");
    setEditingId(null);
    setForm({
      name: candidate.title ?? candidate.domain,
      domain: candidate.domain,
      notes: `Found via competitor auto-discovery (query: ${candidate.matchedQuery}).`,
    });
    setFormErrors({});
    setSaveError(null);
    setFormOpen(true);
  }

  function validateForm(values: CompetitorFormValues): boolean {
    const errors: { name?: string; domain?: string } = {};
    if (!values.name.trim()) errors.name = "Enter a competitor name.";
    if (!values.domain.trim()) errors.domain = "Enter a website domain or URL.";
    else if (!isLikelyDomainOrUrl(values.domain)) errors.domain = "Enter a valid domain, e.g. acme.com or https://acme.com.";
    setFormErrors(errors);
    return Object.keys(errors).length === 0;
  }

  async function handleSaveCompetitor() {
    if (!tenantId || !projectId) return;
    if (!validateForm(form)) return;
    setSaveError(null);
    setSaving(true);
    try {
      if (formMode === "create") {
        await api.post(`${base}/competitors`, {
          name: form.name.trim(),
          domain: form.domain.trim(),
          notes: form.notes.trim() || undefined,
        });
        toast.success("Competitor added", { description: `${form.name.trim()} is now being tracked.` });
        // Now tracked — stop showing it in the discovery candidates list.
        const addedDomain = form.domain.trim();
        setDiscoveredCandidates((prev) => prev.filter((c) => c.domain !== addedDomain));
      } else if (editingId) {
        await api.patch(`${base}/competitors/${editingId}`, {
          name: form.name.trim(),
          domain: form.domain.trim(),
          notes: form.notes.trim(),
        });
        toast.success("Competitor updated");
      }
      setFormOpen(false);
      await loadCore();
    } catch (err) {
      setSaveError(
        err instanceof ApiError ? err.message : `Could not ${formMode === "create" ? "add" : "update"} this competitor.`,
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleRemoveCompetitor() {
    if (!tenantId || !projectId || !removeTarget) return;
    await api.delete(`${base}/competitors/${removeTarget.id}`);
    toast.success("Competitor removed", { description: `${removeTarget.name} is no longer tracked.` });
    if (selectedCompetitorId === removeTarget.id) {
      setSelectedCompetitorId(null);
      setReport(null);
      setChanges(null);
    }
    await loadCore();
  }

  async function handleCrawl(competitor: Competitor) {
    if (!tenantId || !projectId) return;
    setCrawlingId(competitor.id);
    try {
      const result = await api.post<CompetitorCrawlResult>(`${base}/competitors/${competitor.id}/crawl`);
      toast.success("Analysis complete", {
        description: `Captured ${result.snapshot.pages.length} page(s) and detected ${result.changesDetected.length} change(s).`,
      });
      await loadCore();
      if (selectedCompetitorId === competitor.id) await loadCompetitorDetail(competitor.id);
    } catch (err) {
      toast.error("Analysis failed", {
        description: err instanceof ApiError ? err.message : "This competitor's website could not be analyzed.",
      });
    } finally {
      setCrawlingId(null);
    }
  }

  function openCompetitorDetail(competitor: Competitor) {
    setSelectedCompetitorId(competitor.id);
    setChanges(null);
    setReport(null);
    setAiInsight({ status: "idle" });
    loadCompetitorDetail(competitor.id);
  }

  async function handleGenerateAiInsight() {
    if (!tenantId || !projectId || !selectedCompetitorId) return;
    setAiInsight({ status: "loading" });
    try {
      const res = await api.post<{ run: AgentRunResult }>(`${base}/agents/competitor_intelligence/run`, {
        competitorId: selectedCompetitorId,
      });
      const run = res.run;
      if (run.status === "ok" && run.output) {
        setAiInsight({ status: "ok", output: run.output });
      } else if (run.status === "not_configured") {
        setAiInsight({ status: "not_configured" });
      } else if (run.status === "budget_exceeded") {
        setAiInsight({ status: "budget_exceeded" });
      } else {
        setAiInsight({ status: "error", message: run.error ?? "The AI agent could not produce an insight." });
      }
    } catch (err) {
      setAiInsight({ status: "error", message: err instanceof ApiError ? err.message : "The AI insight request failed." });
    }
  }

  /* ================= Discovery handlers ================= */

  async function handleDiscover() {
    if (!tenantId || !projectId) return;
    setDiscoveryError(null);
    setDiscovering(true);
    setHasSearchedOnce(true);
    try {
      // Each click runs one small, bounded batch (the 'incremental' preset —
      // up to 3 queries, stopping once 2 verified-relevant candidates are
      // found) rather than one large discovery operation — the backend
      // additionally excludes every domain any PAST run for this project
      // already surfaced, so repeated clicks ("Search Again") genuinely look
      // for new candidates instead of re-finding the same ones.
      const result = await startAndPollCompetitorDiscovery<DiscoveryResult>(base, { preset: "incremental" });
      setDiscoveryResult(result);
      // Accumulate across searches, deduped by domain — a result already
      // present in an earlier batch (possible if the exclude list missed a
      // domain) is never shown twice.
      setDiscoveredCandidates((prev) => {
        const seen = new Set(prev.map((c) => c.domain));
        const fresh = result.verifiedRelevant.filter((c) => !seen.has(c.domain));
        return [...prev, ...fresh];
      });
    } catch (err) {
      // Not just ApiError: startAndPollCompetitorDiscovery throws a plain
      // Error carrying the background run's real, persisted error message
      // (competitor_discovery_runs.error_message) once polling detects a
      // failed run — that must surface here too, not just HTTP-level
      // ApiErrors from the initial POST. Deliberately does NOT clear
      // discoveryResult/discoveredCandidates — a failed "Search Again" must
      // never erase what an earlier successful search already found.
      setDiscoveryError(err instanceof Error ? err.message : "Competitor discovery failed.");
    } finally {
      setDiscovering(false);
    }
  }

  /* ================= Market Research handlers ================= */

  async function handleRunMarketResearch() {
    if (!tenantId || !projectId) return;
    setMarketResearchError(null);
    setRunningResearch(true);
    try {
      const result = await api.post<MarketResearchRunResponse>(`${base}/market-research/run`);
      setLastResearchRun(result);
      await loadMarketResearch();
      toast.success("Market research run complete", {
        description: `${result.findingsUpserted} finding(s) from ${result.queriesRun.length} real quer${result.queriesRun.length === 1 ? "y" : "ies"}.`,
      });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Market research run failed.";
      setMarketResearchError(message);
      toast.error("Market research run failed", { description: message });
    } finally {
      setRunningResearch(false);
    }
  }

  /* ================= Growth Opportunities handlers ================= */

  async function handleGenerateOpportunities() {
    if (!tenantId || !projectId) return;
    setOpportunitiesListError(null);
    setGeneratingOpportunities(true);
    try {
      const result = await api.post<{ opportunitiesUpserted: number; message?: string }>(`${base}/growth-opportunities/generate`);
      await loadGrowthOpportunities();
      if (result.message) {
        toast.info("No new opportunities", { description: result.message });
      } else {
        toast.success("Growth opportunities updated", { description: `${result.opportunitiesUpserted} opportunity/opportunities refreshed.` });
      }
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Could not generate growth opportunities.";
      setOpportunitiesListError(message);
      toast.error("Could not generate growth opportunities", { description: message });
    } finally {
      setGeneratingOpportunities(false);
    }
  }

  async function handleUpdateOpportunityStatus(opportunity: GrowthOpportunity, status: GrowthOpportunity["status"]) {
    if (!tenantId || !projectId) return;
    setUpdatingOpportunityId(opportunity.id);
    try {
      await api.patch(`${base}/growth-opportunities/${opportunity.id}`, { status });
      await loadGrowthOpportunities();
    } catch (err) {
      toast.error("Could not update this opportunity", { description: err instanceof ApiError ? err.message : undefined });
    } finally {
      setUpdatingOpportunityId(null);
    }
  }

  /* ================= Derived values ================= */

  const selectedAnalysis = analyses?.find((a) => a.id === selectedAnalysisId) ?? null;
  const icpRecommendation = analysisRecommendations?.find((r) => r.recommendation_type === "icp") ?? null;
  const selectedCompetitor = competitors?.find((c) => c.id === selectedCompetitorId) ?? null;

  const trackedCount = competitors?.length ?? null;
  const analyzedCount = competitors ? competitors.filter((c) => c.has_been_analyzed).length : null;
  const keywordOpportunityCount = opportunities ? opportunities.opportunities.length : null;

  // Overview tab (KPI dashboard): /growth-analyses already returns its rows
  // ORDER BY created_at DESC (apps/api/src/routes/growthAnalyzer.ts), so
  // analyses[0] is the same "latest analysis" row the Growth Intelligence
  // Report's crawlCoverage/businessUnderstanding are built from — reusing
  // it here (already fetched by loadCore) avoids a second data source for
  // the same real facts.
  const latestAnalysis = analyses && analyses.length > 0 ? analyses[0] : null;

  const acceptedIcpCount = girReport ? girReport.recommendedIcps.filter((r) => r.status === "accepted").length : null;
  const pendingIcpCount = girReport ? girReport.recommendedIcps.filter((r) => r.status === "pending").length : null;
  const dismissedIcpCount = girReport ? girReport.recommendedIcps.filter((r) => r.status === "dismissed").length : null;

  const conversionSeverityCounts = useMemo(() => {
    const issues = latestAnalysis?.conversion_opportunities ?? [];
    return {
      high: issues.filter((i) => i.severity === "high").length,
      medium: issues.filter((i) => i.severity === "medium").length,
      low: issues.filter((i) => i.severity === "low").length,
    };
  }, [latestAnalysis]);

  const seoFindingsList = girReport && Array.isArray(girReport.seoFindings) ? girReport.seoFindings : [];
  const seoSeverityCounts = useMemo(() => {
    const severities = seoFindingsList.map((item) => parseSeverityFromEvidence(item.evidence) ?? "low");
    return {
      high: severities.filter((s) => s === "high").length,
      medium: severities.filter((s) => s === "medium").length,
      low: severities.filter((s) => s === "low").length,
    };
  }, [seoFindingsList]);

  const combinedSeverityCounts = {
    high: conversionSeverityCounts.high + seoSeverityCounts.high,
    medium: conversionSeverityCounts.medium + seoSeverityCounts.medium,
    low: conversionSeverityCounts.low + seoSeverityCounts.low,
  };

  /** The single most important technical issue across both conversion_opportunities and SEO findings — highest severity first, conversion issues (more actionable, with a real page URL) before SEO findings on a tie. */
  const mostImportantIssue = useMemo(() => {
    const conversionIssues = (latestAnalysis?.conversion_opportunities ?? []).map(conversionIssueToCardProps);
    const seoIssues = seoFindingsList.map(seoFindingToCardProps);
    const bySeverity = (list: IssueCardProps[]) =>
      list.find((i) => i.severity === "high") ?? list.find((i) => i.severity === "medium") ?? list[0] ?? null;
    return bySeverity(conversionIssues) ?? bySeverity(seoIssues) ?? null;
  }, [latestAnalysis, seoFindingsList]);
  // Real, non-fabricated guided-workflow progress. Step 5 deliberately has
  // no "done" signal — reviewing insights isn't something the backend
  // tracks, and a page visit is never treated as completion.
  const step1Done = (analyses?.length ?? 0) > 0;
  const step2Done = (competitors?.length ?? 0) > 0;
  const step3Done = (competitors ?? []).some((c) => c.has_been_analyzed);
  const step4Done = !!opportunities?.hasOwnSiteData && !!opportunities?.hasCompetitorData;

  const columns: ColumnDef<Competitor, unknown>[] = useMemo(
    () => [
      {
        id: "name",
        accessorKey: "name",
        header: "Competitor",
        cell: ({ row }) => {
          const c = row.original;
          return (
            <div className="flex min-w-0 items-center gap-3">
              <img
                src={faviconUrl(c.domain)}
                alt=""
                aria-hidden="true"
                className="size-7 shrink-0 rounded-[6px] border border-border bg-surface-muted object-contain p-1"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
                }}
              />
              <div className="min-w-0">
                <p className="m-0 truncate font-medium text-foreground">{c.name}</p>
                <a
                  href={displayDomain(c.domain).startsWith("http") ? c.domain : `https://${displayDomain(c.domain)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="focus-ring inline-flex items-center gap-1 truncate rounded-[4px] text-caption text-muted-foreground hover:text-primary-text hover:underline"
                  onClick={(e) => e.stopPropagation()}
                >
                  {displayDomain(c.domain)}
                  <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                </a>
              </div>
            </div>
          );
        },
      },
      {
        id: "status",
        header: "Analysis status",
        accessorFn: (c) => (c.has_been_analyzed ? "analyzed" : "not_analyzed"),
        cell: ({ row }) =>
          row.original.has_been_analyzed ? (
            <Badge tone="success">
              <CheckCircle2 className="size-3" aria-hidden="true" />
              Analyzed
            </Badge>
          ) : (
            <Badge tone="outline">Not analyzed yet</Badge>
          ),
      },
      {
        id: "last_crawled_at",
        header: "Last analyzed",
        accessorFn: (c) => c.last_crawled_at ?? "",
        cell: ({ row }) => (
          <span className="text-body-sm text-muted-foreground">{formatDateTime(row.original.last_crawled_at)}</span>
        ),
      },
      {
        id: "is_active",
        header: "Tracking",
        accessorFn: (c) => (c.is_active ? "active" : "inactive"),
        cell: ({ row }) => <Badge tone={row.original.is_active ? "success" : "neutral"}>{row.original.is_active ? "Active" : "Inactive"}</Badge>,
      },
      {
        id: "actions",
        header: "",
        enableSorting: false,
        cell: ({ row }) => {
          const c = row.original;
          return (
            <div className="flex justify-end" onClick={(e) => e.stopPropagation()}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" aria-label={`Actions for ${c.name}`}>
                    Actions
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => openCompetitorDetail(c)}>
                    <Eye aria-hidden="true" />
                    View details
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={crawlingId === c.id} onSelect={() => handleCrawl(c)}>
                    <RefreshCw className={crawlingId === c.id ? "animate-spin" : undefined} aria-hidden="true" />
                    {crawlingId === c.id ? "Analyzing…" : "Analyze website"}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => openEditDialog(c)}>
                    <Pencil aria-hidden="true" />
                    Edit
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="text-danger-fg" onSelect={() => setRemoveTarget(c)}>
                    <Trash2 aria-hidden="true" />
                    Remove
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [crawlingId],
  );

  const keywordColumns: ColumnDef<KeywordOpportunity, unknown>[] = useMemo(
    () => [
      { id: "keyword", accessorKey: "keyword", header: "Keyword" },
      {
        id: "competitors",
        header: "Found on competitors",
        accessorFn: (o) => o.competitors.map((c) => c.competitorName).join(", "),
        cell: ({ row }) => (
          <div className="flex flex-wrap gap-1">
            {row.original.competitors.map((c) => (
              <Badge key={c.competitorName} tone="neutral">
                {c.competitorName} · {c.frequency}
              </Badge>
            ))}
          </div>
        ),
      },
      {
        id: "combinedFrequency",
        header: () => (
          <Tooltip content="Real, observed word-count across tracked competitors' crawled pages. Not a paid SEO tool — no search-volume or ranking data.">
            <span className="cursor-help underline decoration-dotted">Combined term frequency</span>
          </Tooltip>
        ),
        accessorKey: "combinedFrequency",
        cell: ({ row }) => <Badge tone="brand">{row.original.combinedFrequency}</Badge>,
      },
      {
        id: "sourcePages",
        header: "Source pages",
        accessorFn: (o) => o.sourcePages.join(", "),
        cell: ({ row }) =>
          row.original.sourcePages.length > 0 ? (
            <div className="flex max-w-xs flex-col gap-0.5">
              {row.original.sourcePages.slice(0, 3).map((url) => (
                <a
                  key={url}
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="focus-ring truncate rounded-[4px] text-caption text-muted-foreground hover:text-primary-text hover:underline"
                >
                  {url}
                </a>
              ))}
              {row.original.sourcePages.length > 3 ? (
                <span className="text-caption text-muted-foreground">+{row.original.sourcePages.length - 3} more</span>
              ) : null}
            </div>
          ) : (
            <span className="text-caption text-muted-foreground">Re-analyze to see source pages</span>
          ),
      },
      {
        id: "status",
        header: "Status",
        accessorKey: "status",
        cell: ({ row }) =>
          row.original.status === "accepted" ? (
            <Badge tone="success">Tracked</Badge>
          ) : (
            <Badge tone="outline">New</Badge>
          ),
      },
      {
        id: "actions",
        header: "",
        enableSorting: false,
        cell: ({ row }) => {
          const o = row.original;
          const busy = keywordActionTarget === o.keyword;
          return (
            <div className="flex flex-wrap justify-end gap-1" onClick={(e) => e.stopPropagation()}>
              {o.status !== "accepted" ? (
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => handleKeywordOpportunityStatus(o.keyword, "accepted")}>
                  <Check aria-hidden="true" />
                  Track
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || o.alreadyTrackedAsKeyword}
                onClick={() => handleAddKeywordToTracking(o.keyword)}
              >
                <PlusCircle aria-hidden="true" />
                {o.alreadyTrackedAsKeyword ? "In SEO tracking" : "Add to SEO tracking"}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => handleKeywordOpportunityStatus(o.keyword, "dismissed")}>
                <Trash2 aria-hidden="true" />
                Dismiss
              </Button>
            </div>
          );
        },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [keywordActionTarget],
  );

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "market-intelligence")}
      projectName={project?.name}
      secondaryNav={<WorkspaceTabs items={marketingTabs(tenantId, projectId)} activeId="market-intelligence" />}
    >
      <PageHeader
        guideId="market-intelligence"
        tenantId={tenantId}
        projectId={projectId}
        actions={
          <Button onClick={() => setTab("website-analysis")} variant={tab === "overview" ? "primary" : "secondary"}>
            <Wand2 aria-hidden="true" />
            Analyze website
          </Button>
        }
      />

      {loadError ? <ErrorState compact title="Couldn't load market intelligence" message={loadError} onRetry={loadCore} className="mb-4" /> : null}

      <Tabs value={tab} onValueChange={(v) => setTab(v as TabId)}>
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="website-analysis">Website Analysis</TabsTrigger>
          <TabsTrigger value="competitors">Competitor Intelligence</TabsTrigger>
          <TabsTrigger value="comparison">Positioning</TabsTrigger>
          <TabsTrigger value="market-research">Market Research</TabsTrigger>
          <TabsTrigger value="growth-opportunities">
            Growth Opportunities
            {opportunitiesList && opportunitiesList.filter((o) => o.status === "pending").length > 0 ? (
              <Badge tone="brand">{opportunitiesList.filter((o) => o.status === "pending").length}</Badge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger value="growth-intelligence-report">Growth Intelligence Report</TabsTrigger>
        </TabsList>

        {/* ================= A. Overview ================= */}
        <TabsContent value="overview">
          {/* ---- KPI strip: every number below is a real field from an existing API call — growth-analyses, competitors, keyword-opportunities or growth-intelligence-report — never a placeholder. ---- */}
          {listLoading ? (
            <SkeletonCards count={6} />
          ) : (
            <StatGrid className="sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
              <StatCard
                label="Website analysis"
                value={girLoading ? null : crawlCoverageStatusLabel(girReport?.crawlCoverage.status ?? "not_analyzed")}
                loading={girLoading}
                icon={<Wand2 />}
                badge={
                  !girLoading && girReport ? (
                    <Badge tone={crawlCoverageStatusTone(girReport.crawlCoverage.status)}>{crawlCoverageStatusLabel(girReport.crawlCoverage.status)}</Badge>
                  ) : undefined
                }
              />
              <StatCard
                label="Pages crawled / failed"
                value={girLoading ? null : girReport ? `${girReport.crawlCoverage.pagesCrawled} / ${girReport.crawlCoverage.pagesFailed}` : "0 / 0"}
                loading={girLoading}
                help={girReport ? `of ${girReport.crawlCoverage.pagesDiscovered} discovered` : undefined}
                icon={<Globe />}
              />
              <StatCard
                label="Products & services"
                value={girLoading ? null : girReport?.productsServices.length ?? 0}
                loading={girLoading}
                help="Extracted from your site"
                icon={<Package />}
              />
              <StatCard
                label="Accepted ICP profiles"
                value={girLoading ? null : acceptedIcpCount}
                loading={girLoading}
                help={pendingIcpCount ? `${pendingIcpCount} pending review` : undefined}
                icon={<Users />}
              />
              <StatCard label="Tracked competitors" value={listLoading ? null : trackedCount} icon={<Swords />} />
              <StatCard
                label="Research completed"
                value={girLoading ? null : girReport?.researchTypesCompleted ?? 0}
                loading={girLoading}
                help="Research category/categories covered"
                icon={<Search />}
              />
              <StatCard
                label="Opportunities identified"
                value={girLoading ? null : girReport?.pendingGrowthOpportunities ?? 0}
                loading={girLoading}
                help="Pending review"
                icon={<Lightbulb />}
              />
              <StatCard
                label="Open recommendations"
                value={girLoading ? null : girReport?.recommendedActions.length ?? 0}
                loading={girLoading}
                icon={<Lightbulb />}
              />
            </StatGrid>
          )}

          {/* First-time empty state (spec: no fabricated charts/counts/summary — just the
              three real next actions). Shown only until the user has done at least one of
              them; each Collapsible below still carries its own honest per-section empty
              state once this banner is gone. */}
          {!listLoading && !step1Done && !step2Done ? (
            <Card className="mt-4">
              <CardContent className="py-8">
                <EmptyState
                  icon={<Swords />}
                  title="Your market intelligence starts here."
                  description="Add competitors and analyze your website to discover where your business can stand out."
                  action={
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        onClick={() => {
                          setTab("competitors");
                          openAddDialog();
                        }}
                      >
                        <Swords aria-hidden="true" />
                        Add competitors
                      </Button>
                      <Button variant="secondary" onClick={() => setTab("comparison")}>
                        <GitCompareArrows aria-hidden="true" />
                        Review competitor positioning
                      </Button>
                      <Button variant="secondary" onClick={() => setTab("website-analysis")}>
                        <Wand2 aria-hidden="true" />
                        Run website analysis
                      </Button>
                    </div>
                  }
                />
              </CardContent>
            </Card>
          ) : null}

          {/* ---- Guided workflow: unchanged logic, compacted into a single-row strip under the KPIs. ---- */}
          <Card className="mt-4">
            <CardContent className="py-3.5">
              <ol className="grid gap-2.5 sm:grid-cols-5">
                {[
                  { n: 1, title: "Analyze your website", done: step1Done, go: "website-analysis" as TabId },
                  { n: 2, title: "Add or discover competitors", done: step2Done, go: "competitors" as TabId },
                  { n: 3, title: "Analyze competitor websites", done: step3Done, go: "competitors" as TabId },
                  { n: 4, title: "Compare keywords & positioning", done: step4Done, go: "competitors" as TabId },
                  { n: 5, title: "Review opportunities", done: null, go: "growth-intelligence-report" as TabId },
                ].map((s) => (
                  <li key={s.n}>
                    <button
                      type="button"
                      onClick={() => setTab(s.go)}
                      className={`focus-ring flex w-full items-center gap-2 rounded-control border px-2.5 py-2 text-left ${s.done ? "border-success/30 bg-success-bg/40" : "border-border bg-surface-muted"}`}
                    >
                      <span
                        className={`grid size-6 shrink-0 place-items-center rounded-full text-caption font-semibold ${s.done ? "bg-success text-primary-foreground" : "border border-border-strong bg-surface text-foreground"}`}
                        aria-hidden="true"
                      >
                        {s.done ? <Check className="size-3.5" /> : s.n}
                      </span>
                      <span className="min-w-0 truncate text-caption font-medium text-foreground">{s.title}</span>
                    </button>
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>

          {/* ---- Compact detail cards, two-column on desktop, one column on mobile. ---- */}
          <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
            {/* Section C — Website Growth Analysis ("Find opportunities on your website"). Expanded by default. */}
            <Collapsible
              title="Find opportunities on your website"
              description="Analyze your website to understand its positioning, messaging and growth opportunities."
              defaultOpen
            >
              {girLoading ? (
                <SkeletonText lines={4} />
              ) : !latestAnalysis ? (
                <EmptyState
                  className="py-6"
                  title="No website analysis yet"
                  action={
                    <Button size="sm" onClick={() => setTab("website-analysis")}>
                      Run website analysis
                    </Button>
                  }
                />
              ) : (
                <div className="flex flex-col gap-4">
                  <div>
                    <p className="m-0 mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Summary</p>
                    <ExpandableText text={latestAnalysis.growth_plan_summary || "No growth plan summary available for this run."} />
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <p className="m-0 mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Industry</p>
                      <ExpandableBadgeList items={latestAnalysis.recommended_icp.industries} tone="outline" limit={4} emptyLabel="None detected." />
                    </div>
                    <div>
                      <p className="m-0 mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Geography</p>
                      <ExpandableBadgeList items={latestAnalysis.recommended_icp.geographies} tone="outline" limit={4} emptyLabel="None detected." />
                    </div>
                    <div>
                      <p className="m-0 mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Target audience</p>
                      <ExpandableBadgeList items={latestAnalysis.target_audience_signals} limit={4} emptyLabel="None detected." />
                    </div>
                    <div>
                      <p className="m-0 mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Products &amp; services</p>
                      <ExpandableBadgeList items={latestAnalysis.products_services} limit={4} emptyLabel="None detected." />
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="self-start"
                    onClick={() => {
                      selectAnalysis(latestAnalysis.id);
                      setTab("website-analysis");
                    }}
                  >
                    View full analysis
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              )}
            </Collapsible>

            {/* ICP Recommendations — collapsed when nothing is pending. */}
            <Collapsible
              title="ICP recommendations"
              description="Accepted, pending and dismissed suggestions from your website analyses."
              defaultOpen={(pendingIcpCount ?? 0) > 0}
              headerExtra={
                !girLoading && girReport ? (
                  <Badge tone={(pendingIcpCount ?? 0) > 0 ? "warning" : "neutral"}>{pendingIcpCount ?? 0} pending</Badge>
                ) : undefined
              }
            >
              {girLoading ? (
                <SkeletonText lines={3} />
              ) : !girReport || girReport.recommendedIcps.length === 0 ? (
                <EmptyState
                  className="py-6"
                  title="No ICP suggestions yet"
                  description="Run a website analysis to get an ICP suggestion."
                  action={
                    <Button size="sm" onClick={() => setTab("website-analysis")}>
                      Analyze your website
                    </Button>
                  }
                />
              ) : (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="success">{acceptedIcpCount} accepted</Badge>
                    <Badge tone="warning">{pendingIcpCount} pending</Badge>
                    <Badge tone="neutral">{dismissedIcpCount} dismissed</Badge>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="self-start"
                    onClick={() => {
                      setTab("website-analysis");
                      if (latestAnalysis) selectAnalysis(latestAnalysis.id);
                    }}
                  >
                    Review ICP suggestions
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              )}
            </Collapsible>

            {/* Section A — Competitor Tracking ("Understand your competitors"). */}
            <Collapsible
              title="Understand your competitors"
              description="Add businesses competing for the same customers and compare their market positioning."
              headerExtra={!listLoading ? <Badge tone="neutral">{trackedCount ?? 0} tracked</Badge> : undefined}
            >
              {listLoading ? (
                <SkeletonText lines={2} />
              ) : (trackedCount ?? 0) === 0 ? (
                <EmptyState
                  className="py-6"
                  icon={<Swords />}
                  title="No competitors tracked yet."
                  description="Add your first competitor to start understanding your competitive landscape."
                  action={
                    <Button
                      size="sm"
                      onClick={() => {
                        setTab("competitors");
                        openAddDialog();
                      }}
                    >
                      Add competitor
                    </Button>
                  }
                />
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="m-0 text-body-sm text-foreground">
                    <span className="font-semibold">{trackedCount}</span> competitor{trackedCount === 1 ? "" : "s"} tracked ·{" "}
                    <span className="font-semibold">{analyzedCount ?? 0}</span> snapshot{analyzedCount === 1 ? "" : "s"} crawled.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setTab("competitors")}>
                      Add competitor
                    </Button>
                    <Button size="sm" variant="secondary" onClick={() => setTab("comparison")}>
                      View competitor positioning
                      <ArrowRight className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              )}
            </Collapsible>

            {/* Keyword Opportunities — compact. */}
            <Collapsible
              title="Keyword opportunities"
              description="Recurring terms tracked competitors use that your site doesn't."
              headerExtra={!opportunitiesLoading ? <Badge tone="neutral">{keywordOpportunityCount ?? 0} found</Badge> : undefined}
            >
              {opportunitiesLoading ? (
                <SkeletonText lines={2} />
              ) : !opportunities || opportunities.opportunities.length === 0 ? (
                <EmptyState
                  className="py-6"
                  icon={<Lightbulb />}
                  title="No keyword opportunities yet"
                  description={
                    !opportunities?.hasOwnSiteData
                      ? "Analyze your website first."
                      : !opportunities?.hasCompetitorData
                        ? "Analyze at least one tracked competitor to compare keyword coverage."
                        : "No gaps found between your site and tracked competitors."
                  }
                  action={
                    <Button size="sm" variant="secondary" onClick={() => setTab(!opportunities?.hasOwnSiteData ? "website-analysis" : "competitors")}>
                      {!opportunities?.hasOwnSiteData ? "Analyze your website" : "Go to Competitors"}
                    </Button>
                  }
                />
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="m-0 text-body-sm text-foreground">
                    <span className="font-semibold">{keywordOpportunityCount}</span> keyword{keywordOpportunityCount === 1 ? "" : "s"} your tracked
                    competitors use that your site doesn't yet.
                  </p>
                  <Button size="sm" variant="secondary" onClick={() => setTab("competitors")}>
                    View keyword opportunities
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              )}
            </Collapsible>

            {/* Conversion & SEO — most important issue shown directly. */}
            <Collapsible
              title="Conversion & SEO"
              description="Real technical-SEO findings from your site audit, by severity."
              headerExtra={
                !girLoading ? (
                  <div className="flex items-center gap-1.5">
                    {combinedSeverityCounts.high > 0 ? <Badge tone="danger">{combinedSeverityCounts.high} high</Badge> : null}
                    {combinedSeverityCounts.medium > 0 ? <Badge tone="warning">{combinedSeverityCounts.medium} medium</Badge> : null}
                    {combinedSeverityCounts.high === 0 && combinedSeverityCounts.medium === 0 ? (
                      <Badge tone={combinedSeverityCounts.low > 0 ? "neutral" : "success"}>{combinedSeverityCounts.low} low</Badge>
                    ) : null}
                  </div>
                ) : undefined
              }
            >
              {girLoading ? (
                <SkeletonText lines={3} />
              ) : !mostImportantIssue ? (
                <EmptyState className="py-6" title="No conversion or SEO issues found" />
              ) : (
                <div className="flex flex-col gap-3">
                  <ul className="m-0 flex flex-col gap-2 pl-0">
                    <IssueCard {...mostImportantIssue} />
                  </ul>
                  {combinedSeverityCounts.high + combinedSeverityCounts.medium + combinedSeverityCounts.low > 1 ? (
                    <p className="m-0 text-caption text-muted-foreground">
                      {combinedSeverityCounts.high + combinedSeverityCounts.medium + combinedSeverityCounts.low - 1} more issue(s) not shown here.
                    </p>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setTab("website-analysis")}>
                      View conversion issues
                    </Button>
                    <Button size="sm" variant="secondary" onClick={() => setTab("growth-intelligence-report")}>
                      View SEO findings
                    </Button>
                  </div>
                </div>
              )}
            </Collapsible>

            {/* Recommended Growth Actions — top 2-3, "View all" into the full report. */}
            <Collapsible
              title="Recommended growth actions"
              description="Open recommendations from the growth analyzer and Growth Advisor."
              headerExtra={!girLoading ? <Badge tone="neutral">{girReport?.recommendedActions.length ?? 0} open</Badge> : undefined}
            >
              {girLoading ? (
                <SkeletonText lines={3} />
              ) : !girReport || girReport.recommendedActions.length === 0 ? (
                <EmptyState className="py-6" title="No open recommendations" description="Nothing is currently waiting for review." />
              ) : (
                <div className="flex flex-col gap-3">
                  <ul className="m-0 flex flex-col gap-2 pl-0">
                    {girReport.recommendedActions.slice(0, 3).map((action) => (
                      <li key={action.id} className="list-none rounded-control border border-border px-3.5 py-3">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <p className="m-0 font-medium text-foreground">{action.title}</p>
                          <Badge tone={action.source === "growth_advisor" ? "outline" : "neutral"}>
                            {action.source === "growth_advisor" ? "Growth Advisor" : "Growth Analyzer"}
                          </Badge>
                        </div>
                        {/* Honest fix for the raw-JSON bug: a 'conversion_opportunity' row's detail is a real JSON array of SiteAuditIssue objects (see isSiteAuditIssueArray), never a flat description — show its real count instead of JSON.stringify-ing it. */}
                        {isSiteAuditIssueArray(action.detail) ? (
                          <p className="m-0 mt-1 text-body-sm text-muted-foreground">
                            {action.detail.length} high-severity technical issue{action.detail.length === 1 ? "" : "s"} — see Conversion &amp; SEO above.
                          </p>
                        ) : actionDetailText(action.detail) ? (
                          <p className="m-0 mt-1 text-body-sm text-muted-foreground">{actionDetailText(action.detail)}</p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                  {girReport.recommendedActions.length > 3 ? (
                    <Button size="sm" variant="secondary" className="self-start" onClick={() => setTab("growth-intelligence-report")}>
                      View all {girReport.recommendedActions.length}
                      <ArrowRight className="size-3.5" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              )}
            </Collapsible>
          </div>
        </TabsContent>

        {/* ================= B. Website Analysis ================= */}
        <TabsContent value="website-analysis">
          <Card>
            <CardHeader>
              <CardTitle>Analyze your website</CardTitle>
              <CardDescription>
                Reads your whole site to find products/services, value propositions, audience signals and keywords, and suggests an ideal customer profile.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form className="flex flex-wrap items-end gap-3" onSubmit={handleAnalyze}>
                <Field label="Domain to analyze" required className="min-w-64 flex-1">
                  <Input required value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="e.g. client-site.com" />
                </Field>
                <Button type="submit" disabled={analyzing} loading={analyzing}>
                  {analyzing ? "Analyzing…" : "Run website analysis"}
                </Button>
              </form>
              {analyzeError ? <ErrorState compact message={analyzeError} className="mt-3" /> : null}
            </CardContent>
          </Card>

          <Card className="mt-6">
            <CardHeader>
              <CardTitle>Analysis history</CardTitle>
              <CardDescription>Every website analysis run for this project, most recent first.</CardDescription>
            </CardHeader>
            <CardContent>
              {analyses === null ? (
                <SkeletonTable rows={3} columns={3} />
              ) : analyses.length === 0 ? (
                <EmptyState icon={<Wand2 />} title="No analyses yet" description="Run one above to get a growth plan for this project's site." />
              ) : (
                <ul className="m-0 flex max-h-96 flex-col gap-2 overflow-y-auto pl-0 pr-1">
                  {analyses.map((a) => (
                    <li
                      key={a.id}
                      className="flex list-none flex-wrap items-center justify-between gap-3 rounded-control border border-border px-4 py-3"
                    >
                      <div className="min-w-0">
                        <p className="m-0 font-medium text-foreground">{a.domain}</p>
                        <p className="m-0 text-caption text-muted-foreground">{new Date(a.created_at).toLocaleString()}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge tone={growthStatusTone(a.status)}>{a.status}</Badge>
                        <Button size="sm" variant="secondary" onClick={() => selectAnalysis(a.id)}>
                          {selectedAnalysisId === a.id ? "Viewing" : "View growth plan"}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Delete analysis of ${a.domain} from ${new Date(a.created_at).toLocaleString()}`}
                          onClick={() => setRemoveAnalysisTarget(a)}
                        >
                          <Trash2 aria-hidden="true" />
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {selectedAnalysis ? (
            <div className="mt-6 flex flex-col gap-6">
              {/* ---- Report header ---- */}
              <Card>
                <CardContent className="flex flex-col gap-4 py-5">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="flex min-w-0 items-center gap-3">
                      <img
                        src={faviconUrl(selectedAnalysis.domain)}
                        alt=""
                        aria-hidden="true"
                        className="size-9 shrink-0 rounded-[8px] border border-border bg-surface-muted object-contain p-1.5"
                        onError={(e) => {
                          (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
                        }}
                      />
                      <div className="min-w-0">
                        <p className="m-0 font-heading text-title-sm font-semibold text-foreground">Growth Intelligence Report</p>
                        <p className="m-0 truncate text-body-sm text-muted-foreground">{displayDomain(selectedAnalysis.domain)}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone={growthStatusTone(selectedAnalysis.status)}>{growthStatusLabel(selectedAnalysis.status)}</Badge>
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={reanalyzing}
                        onClick={() => handleReanalyze(selectedAnalysis.domain)}
                      >
                        <RefreshCw className={reanalyzing ? "animate-spin" : undefined} aria-hidden="true" />
                        {reanalyzing ? "Running…" : "Re-run analysis"}
                      </Button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <ReportFact label="Last analyzed" value={formatDateTime(selectedAnalysis.created_at)} />
                    <ReportFact label="Pages crawled" value={`${selectedAnalysis.pages_crawled} of ${selectedAnalysis.pages_discovered} discovered`} />
                    <ReportFact label="Sitemap" value={selectedAnalysis.sitemap_found ? "Found" : "Not found"} />
                    <ReportFact label="Robots.txt" value={selectedAnalysis.robots_found ? "Found" : "Not found"} />
                  </div>

                  {selectedAnalysis.crawl_error ? <ErrorState compact title="Crawl issue" message={selectedAnalysis.crawl_error} /> : null}
                  {selectedAnalysis.status !== "failed" && isLimitedCoverage(selectedAnalysis.pages_crawled) ? (
                    <div className="flex items-start gap-2 rounded-control border border-warning/30 bg-warning-bg px-3.5 py-2.5 text-body-sm text-warning-fg">
                      <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                      <span>{limitedCoverageMessage(selectedAnalysis.pages_crawled, selectedAnalysis.pages_discovered)}</span>
                    </div>
                  ) : null}
                </CardContent>
              </Card>

              {analysisDetailError ? <ErrorState compact message={analysisDetailError} /> : null}

              {analysisDetailLoading ? (
                <Card>
                  <CardContent className="py-5">
                    <SkeletonText lines={6} />
                  </CardContent>
                </Card>
              ) : selectedAnalysis.status === "failed" ? (
                <Card>
                  <CardContent className="py-8">
                    <EmptyState
                      icon={<FileWarning />}
                      title="This analysis could not be completed"
                      description={
                        selectedAnalysis.crawl_error ??
                        "The site couldn't be crawled, so no products, value propositions, keywords or ICP signal are available for this run."
                      }
                      action={
                        <Button loading={reanalyzing} onClick={() => handleReanalyze(selectedAnalysis.domain)}>
                          <RefreshCw aria-hidden="true" />
                          Re-run analysis
                        </Button>
                      }
                    />
                  </CardContent>
                </Card>
              ) : (
                <>
                  {/* ---- Executive summary ---- */}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                    <SummaryCard icon={<Globe />} title="Business summary">
                      {selectedAnalysis.pages_crawled} page{selectedAnalysis.pages_crawled === 1 ? "" : "s"} crawled of{" "}
                      {selectedAnalysis.pages_discovered} discovered. Sitemap {selectedAnalysis.sitemap_found ? "found" : "not found"}, robots.txt{" "}
                      {selectedAnalysis.robots_found ? "found" : "not found"}.
                    </SummaryCard>
                    <SummaryCard icon={<ListChecks />} title="Key findings">
                      {selectedAnalysis.products_services.length} product/service term(s), {selectedAnalysis.value_propositions.length}{" "}
                      value-proposition sentence(s), and {selectedAnalysis.extracted_keywords.length} keyword(s)/phrase(s) extracted.
                    </SummaryCard>
                    <SummaryCard icon={<Lightbulb />} title="Opportunities">
                      {selectedAnalysis.content_gaps.length} content gap{selectedAnalysis.content_gaps.length === 1 ? "" : "s"} vs. tracked
                      competitors.{" "}
                      {selectedAnalysis.conversion_opportunities.filter((i) => i.severity === "high").length} high-severity technical issue(s)
                      found.
                    </SummaryCard>
                    <SummaryCard icon={<TriangleAlert />} title="Limitations">
                      {selectedAnalysis.status === "partial" ? "Crawl stopped early — treat this as a partial result. " : ""}
                      {isLimitedCoverage(selectedAnalysis.pages_crawled)
                        ? "Only 1 page was crawled."
                        : `Based on ${selectedAnalysis.pages_crawled} crawled pages.`}{" "}
                      No per-keyword source page or numeric confidence is available — see each section below for what's real.
                    </SummaryCard>
                  </div>

                  {/* ---- Business intelligence ---- */}
                  <Card>
                    <CardHeader>
                      <CardTitle>Business intelligence</CardTitle>
                      <CardDescription>
                        Extracted facts are verbatim/frequency results from the {selectedAnalysis.pages_crawled} crawled page(s). Inferred
                        signals are dictionary-matched suggestions — always review before relying on them.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-5">
                      <div>
                        <div className="mb-2 flex items-center gap-2">
                          <Package className="size-4 text-subtle-foreground" aria-hidden="true" />
                          <h3 className="m-0 text-body-sm font-semibold text-foreground">Products &amp; services (extracted)</h3>
                        </div>
                        <ExpandableBadgeList items={selectedAnalysis.products_services} emptyLabel="No recurring product/service terms extracted." />
                      </div>

                      <div>
                        <div className="mb-2 flex items-center gap-2">
                          <Quote className="size-4 text-subtle-foreground" aria-hidden="true" />
                          <h3 className="m-0 text-body-sm font-semibold text-foreground">Value propositions (extracted, verbatim)</h3>
                        </div>
                        {selectedAnalysis.value_propositions.length === 0 ? (
                          <p className="m-0 text-body-sm text-muted-foreground">No explicit value-proposition language detected.</p>
                        ) : (
                          <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-body-sm text-foreground">
                            {selectedAnalysis.value_propositions.map((v, i) => (
                              <li key={i}>{v}</li>
                            ))}
                          </ul>
                        )}
                      </div>

                      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                        <div>
                          <div className="mb-2 flex items-center gap-2">
                            <Users className="size-4 text-subtle-foreground" aria-hidden="true" />
                            <h3 className="m-0 text-body-sm font-semibold text-foreground">Audience phrases (extracted)</h3>
                          </div>
                          <ExpandableBadgeList
                            items={selectedAnalysis.target_audience_signals}
                            emptyLabel="No audience phrases found on the site."
                          />
                        </div>
                        <div>
                          <div className="mb-2 flex items-center gap-2">
                            <MapPin className="size-4 text-subtle-foreground" aria-hidden="true" />
                            <h3 className="m-0 text-body-sm font-semibold text-foreground">Geography mentions (extracted)</h3>
                          </div>
                          <ExpandableBadgeList
                            items={selectedAnalysis.recommended_icp.geographies.filter((g) => !g.toLowerCase().startsWith("global"))}
                            emptyLabel="No specific geography mentioned on the site."
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                        <div>
                          <div className="mb-2 flex items-center gap-2">
                            <Sparkles className="size-4 text-subtle-foreground" aria-hidden="true" />
                            <h3 className="m-0 text-body-sm font-semibold text-foreground">Industry signal (inferred)</h3>
                          </div>
                          <ExpandableBadgeList
                            items={selectedAnalysis.recommended_icp.industries}
                            tone="outline"
                            emptyLabel="No industry keyword matched a small fixed dictionary — not a confident signal."
                          />
                        </div>
                        <div>
                          <div className="mb-2 flex items-center gap-2">
                            <Users className="size-4 text-subtle-foreground" aria-hidden="true" />
                            <h3 className="m-0 text-body-sm font-semibold text-foreground">Customer segments (inferred)</h3>
                          </div>
                          <ExpandableBadgeList
                            items={selectedAnalysis.recommended_icp.segments}
                            tone="outline"
                            emptyLabel="No company-size/segment language matched a small fixed dictionary."
                          />
                        </div>
                      </div>
                    </CardContent>
                  </Card>

                  {/* ---- ICP recommendation ---- */}
                  <Card>
                    <CardHeader>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <CardTitle>Recommended ICP</CardTitle>
                        <Badge tone="outline">Suggestion — human review required</Badge>
                      </div>
                      <CardDescription>
                        A deterministic keyword-dictionary match (not AI) over this site's crawled text — always review before accepting.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-4">
                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                        <div>
                          <p className="m-0 mb-1.5 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Industries</p>
                          <ExpandableBadgeList items={selectedAnalysis.recommended_icp.industries} tone="brand" limit={6} emptyLabel="None detected." />
                        </div>
                        <div>
                          <p className="m-0 mb-1.5 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Geographies</p>
                          <ExpandableBadgeList items={selectedAnalysis.recommended_icp.geographies} tone="brand" limit={6} emptyLabel="None detected." />
                        </div>
                        <div>
                          <p className="m-0 mb-1.5 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Segments</p>
                          <ExpandableBadgeList items={selectedAnalysis.recommended_icp.segments} tone="brand" limit={6} emptyLabel="None detected." />
                        </div>
                      </div>
                      <div className="rounded-control bg-surface-muted px-3.5 py-3">
                        <p className="m-0 mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Rationale (evidence)</p>
                        <p className="m-0 text-body-sm text-foreground">{selectedAnalysis.recommended_icp.rationale}</p>
                      </div>

                      {acceptError ? <ErrorState compact message={acceptError} /> : null}

                      {icpRecommendation ? (
                        icpRecommendation.accepted ? (
                          <Badge tone="success" className="w-fit">
                            <CheckCircle2 className="size-3" aria-hidden="true" />
                            Accepted into ICP profiles
                          </Badge>
                        ) : icpRecommendation.dismissed_at ? (
                          <Badge tone="neutral" className="w-fit">
                            Dismissed — not accepted
                          </Badge>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <Button size="sm" loading={acceptingId === icpRecommendation.id} onClick={() => handleAcceptIcp(selectedAnalysis.id, icpRecommendation.id)}>
                              Accept into ICP profiles
                            </Button>
                            <Button size="sm" variant="secondary" onClick={openIcpEditDialog}>
                              <Pencil aria-hidden="true" />
                              Edit before accepting
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setDismissIcpTarget({ analysisId: selectedAnalysis.id, recommendationId: icpRecommendation.id })}
                            >
                              Dismiss
                            </Button>
                          </div>
                        )
                      ) : null}
                    </CardContent>
                  </Card>

                  {/* ---- Keyword intelligence ---- */}
                  <Card>
                    <CardHeader>
                      <CardTitle>Keyword intelligence</CardTitle>
                      <CardDescription>
                        Real term/phrase frequency aggregated across all {selectedAnalysis.pages_crawled} crawled page(s) combined — not a
                        paid SEO tool, and never a per-page or search-volume figure.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-3">
                      {selectedAnalysis.extracted_keywords.length === 0 ? (
                        <EmptyState title="No keywords extracted" description="This site's crawled pages didn't yield any recurring terms." />
                      ) : (
                        <>
                          <Field label="Filter keywords" className="max-w-xs">
                            <Input
                              value={keywordQuery}
                              onChange={(e) => setKeywordQuery(e.target.value)}
                              placeholder="e.g. training, academy…"
                            />
                          </Field>
                          {(() => {
                            const filtered = filterKeywords(selectedAnalysis.extracted_keywords, keywordQuery);
                            if (filtered.length === 0) {
                              return <EmptyState title="No keywords match this filter" />;
                            }
                            return (
                              <ul className="m-0 flex max-h-80 flex-col gap-1 overflow-y-auto pl-0">
                                {filtered.map((k) => (
                                  <li
                                    key={k.keyword}
                                    className="flex list-none items-center justify-between gap-3 rounded-control border border-border px-3 py-2"
                                  >
                                    <div className="flex min-w-0 items-center gap-2">
                                      <span className="truncate text-body-sm font-medium text-foreground">{k.keyword}</span>
                                      <Badge tone={isPhraseKeyword(k.keyword) ? "brand" : "outline"}>
                                        {isPhraseKeyword(k.keyword) ? "Phrase" : "Term"}
                                      </Badge>
                                    </div>
                                    <Tooltip content="Real, observed count across all crawled pages combined — not search volume.">
                                      <Badge tone="neutral" className="cursor-help">
                                        {k.frequency} mention{k.frequency === 1 ? "" : "s"}
                                      </Badge>
                                    </Tooltip>
                                  </li>
                                ))}
                              </ul>
                            );
                          })()}
                        </>
                      )}
                    </CardContent>
                  </Card>

                  {/* ---- Conversion opportunities ---- */}
                  <Card>
                    <CardHeader>
                      <CardTitle>Conversion opportunities</CardTitle>
                      <CardDescription>Real technical-SEO findings from the site audit — each with its actual affected page and evidence.</CardDescription>
                    </CardHeader>
                    <CardContent>
                      {selectedAnalysis.conversion_opportunities.length === 0 ? (
                        <EmptyState title="No technical conversion issues found" />
                      ) : (
                        <ul className="m-0 flex max-h-96 flex-col gap-2 overflow-y-auto pl-0 pr-1">
                          {selectedAnalysis.conversion_opportunities.map((issue, i) => (
                            <IssueCard key={i} {...conversionIssueToCardProps(issue)} />
                          ))}
                        </ul>
                      )}
                    </CardContent>
                  </Card>

                  {/* ---- Competitor intelligence (content gaps) ---- */}
                  <Card>
                    <CardHeader>
                      <CardTitle>Competitor content gaps</CardTitle>
                      <CardDescription>Real recurring terms tracked competitors use that don't appear on this site yet.</CardDescription>
                    </CardHeader>
                    <CardContent>
                      {(competitors?.length ?? 0) === 0 ? (
                        <EmptyState
                          icon={<Swords />}
                          title="No competitors tracked yet"
                          description="Add a competitor to start comparing content and finding real gaps."
                          action={
                            <Button
                              onClick={() => {
                                setTab("competitors");
                                openAddDialog();
                              }}
                            >
                              <PlusCircle aria-hidden="true" />
                              Add competitor
                            </Button>
                          }
                        />
                      ) : selectedAnalysis.content_gaps.length === 0 ? (
                        <EmptyState
                          title="No content gaps found"
                          description="Either no tracked competitor has been analyzed yet, or none use a recurring term this site doesn't."
                          action={
                            <Button variant="secondary" onClick={() => setTab("competitors")}>
                              Go to competitors
                              <ArrowRight className="size-3.5" aria-hidden="true" />
                            </Button>
                          }
                        />
                      ) : (
                        <ul className="m-0 flex flex-col gap-2 pl-0">
                          {selectedAnalysis.content_gaps.map((gap) => (
                            <li key={gap.competitorName} className="list-none rounded-control border border-border px-3.5 py-3">
                              <p className="m-0 font-medium text-foreground">{gap.competitorName}</p>
                              <div className="mt-1.5 flex flex-wrap gap-1.5">
                                {gap.gapKeywords.map((kw) => (
                                  <Badge key={kw} tone="neutral">
                                    {kw}
                                  </Badge>
                                ))}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </CardContent>
                  </Card>

                  {/* ---- Recommended actions ---- */}
                  {(() => {
                    const actions = buildRecommendedActions({
                      analysis: selectedAnalysis,
                      icpReviewed: !!(icpRecommendation?.accepted || icpRecommendation?.dismissed_at),
                      trackedCompetitorsCount: competitors?.length ?? null,
                    });
                    return (
                      <Card>
                        <CardHeader>
                          <CardTitle>Recommended actions</CardTitle>
                          <CardDescription>Prioritized, built from this report's real findings — nothing here runs automatically.</CardDescription>
                        </CardHeader>
                        <CardContent>
                          {actions.length === 0 ? (
                            <EmptyState title="Nothing outstanding" description="Every real finding in this report has already been reviewed or addressed." />
                          ) : (
                            <ul className="m-0 flex flex-col gap-2 pl-0">
                              {actions.map((action) => (
                                <li
                                  key={action.id}
                                  className="flex list-none flex-wrap items-center justify-between gap-3 rounded-control border border-border px-3.5 py-3"
                                >
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                      <Badge tone={action.tone}>{action.tone === "danger" ? "High priority" : action.tone === "warning" ? "Attention" : "Suggested"}</Badge>
                                      <p className="m-0 font-medium text-foreground">{action.title}</p>
                                    </div>
                                    <p className="m-0 mt-1 text-body-sm text-muted-foreground">{action.description}</p>
                                  </div>
                                  {action.goTab === tab ? (
                                    <Badge tone="outline">See above</Badge>
                                  ) : (
                                    <Button size="sm" variant="secondary" onClick={() => setTab(action.goTab)}>
                                      {action.ctaLabel}
                                      <ArrowRight className="size-3.5" aria-hidden="true" />
                                    </Button>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                        </CardContent>
                      </Card>
                    );
                  })()}
                </>
              )}
            </div>
          ) : null}
        </TabsContent>

        {/* ================= C. Competitor Intelligence (unified: discovery -> tracking -> crawl status -> keyword opportunities) ================= */}
        <TabsContent value="competitors">
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <span className="flex size-8 items-center justify-center rounded-full bg-primary-soft text-primary-text" aria-hidden="true">
                  <RadarIcon className="size-4" />
                </span>
                <CardTitle>Discover competitors</CardTitle>
              </div>
              <CardDescription>Find potential competitors using your website's existing growth analysis and configured search provider.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" disabled={discovering} onClick={handleDiscover}>
                  {discovering ? <RefreshCw className="animate-spin" aria-hidden="true" /> : <Search aria-hidden="true" />}
                  {discovering ? "Searching…" : hasSearchedOnce ? "Search again" : "Discover competitors"}
                </Button>
                {discoveryResult ? (
                  <Badge tone={discoveryResult.configured ? "success" : "warning"}>
                    {discoveryResult.configured ? "Search provider configured" : "Search provider not configured"}
                  </Badge>
                ) : null}
                {discoveredCandidates.length > 0 ? (
                  <span className="text-body-sm text-muted-foreground">
                    {discoveredCandidates.length} competitor{discoveredCandidates.length === 1 ? "" : "s"} discovered
                  </span>
                ) : null}
              </div>

              {discovering ? (
                <p className="m-0 text-body-sm text-muted-foreground">Searching for competitors…</p>
              ) : null}

              {discoveryError ? (
                <ErrorState
                  compact
                  message={
                    /search provider|not configured|unavailable|timed out|taking longer/i.test(discoveryError)
                      ? "Search provider temporarily unavailable — please try again shortly."
                      : discoveryError
                  }
                  onRetry={handleDiscover}
                />
              ) : null}

              {!discovering && !discoveryError && discoveryResult && !discoveryResult.configured ? (
                <EmptyState
                  icon={<Compass />}
                  title="Discovery needs a website analysis or search provider"
                  description={discoveryResult.message}
                  action={
                    discoveryResult.message.toLowerCase().includes("growth analysis") ? (
                      <Button variant="secondary" onClick={() => setTab("website-analysis")}>
                        Go to Website Analysis
                        <ExternalLink aria-hidden="true" />
                      </Button>
                    ) : undefined
                  }
                />
              ) : null}

              {!discovering && !discoveryError && discoveryResult && discoveryResult.configured && discoveryResult.verifiedRelevant.length === 0 ? (
                <p className="m-0 text-body-sm text-muted-foreground">No new competitors found in this search — try "Search again" for another batch.</p>
              ) : null}

              {discoveredCandidates.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {discoveredCandidates.map((c) => (
                    <div key={c.domain} className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-border bg-surface-muted px-4 py-3">
                      <div className="min-w-0">
                        <p className="m-0 font-medium text-foreground">{c.title ?? c.domain}</p>
                        <p className="m-0 text-body-sm text-muted-foreground">{c.domain}</p>
                        {c.reasons && c.reasons.length > 0 ? (
                          <p className="m-0 mt-1 text-body-sm text-muted-foreground">Why: {c.reasons.join("; ")}</p>
                        ) : c.snippet ? (
                          <p className="m-0 mt-1 text-body-sm text-muted-foreground">{c.snippet}</p>
                        ) : null}
                        <p className="m-0 mt-1 text-caption text-muted-foreground">
                          Found via: {c.matchedQuery}
                          {c.provider ? ` (${c.provider})` : ""}
                          {c.sourceUrl ? (
                            <>
                              {" · "}
                              <a href={c.sourceUrl} target="_blank" rel="noreferrer" className="underline">
                                source
                              </a>
                            </>
                          ) : null}
                        </p>
                      </div>
                      <Button size="sm" variant="secondary" onClick={() => openAddFromCandidate(c)}>
                        <PlusCircle aria-hidden="true" />
                        Add as competitor
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}

              <p className="m-0 text-caption text-muted-foreground">
                Each search looks for 1-2 new competitors at a time using real search results for this project's own
                extracted keywords — nothing is guessed, and no candidate is ever added automatically. Use "Search
                again" to keep finding more; already-discovered and already-tracked competitors are never repeated.
              </p>
            </CardContent>
          </Card>

          <Card className="mt-6">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle>Tracked competitors</CardTitle>
                  <CardDescription>Everyone you're watching, with their analysis status and last-crawl time.</CardDescription>
                </div>
                <Button onClick={openAddDialog}>
                  <PlusCircle aria-hidden="true" />
                  Add competitor
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {listLoading ? (
                <SkeletonTable rows={4} columns={5} />
              ) : !competitors || competitors.length === 0 ? (
                <EmptyState
                  icon={<Swords />}
                  title="Start tracking your competitors"
                  description="Add businesses you compete with, or add one of the discovered candidates above, to understand their positioning, website content and keyword opportunities."
                  action={
                    <Button onClick={openAddDialog}>
                      <PlusCircle aria-hidden="true" />
                      Add your first competitor
                    </Button>
                  }
                />
              ) : (
                <DataTable
                  label="Tracked competitors"
                  columns={columns}
                  data={competitors}
                  getRowId={(c) => c.id}
                  searchPlaceholder="Search competitors…"
                  onRowClick={openCompetitorDetail}
                />
              )}
            </CardContent>
          </Card>

          <Card className="mt-6">
            <CardHeader>
              <CardTitle>Keyword opportunities</CardTitle>
              <CardDescription>
                Real keywords found on tracked competitors' crawled pages that don't appear on your own site yet, ranked by how many competitors use the
                term and their combined term frequency. Only ACTIVE (tracked) competitors contribute here.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {keywordActionError ? (
                <ErrorState compact message={keywordActionError} onRetry={() => setKeywordActionError(null)} className="mb-3" />
              ) : null}
              {opportunitiesLoading ? (
                <SkeletonText lines={4} />
              ) : opportunitiesError ? (
                <ErrorState compact message={opportunitiesError} onRetry={loadOpportunities} />
              ) : !opportunities || !opportunities.hasOwnSiteData ? (
                <EmptyState
                  icon={<Lightbulb />}
                  title="Keyword intelligence will appear after your website and competitors have been analyzed."
                  description="Run a website analysis to extract this site's own keywords."
                  action={
                    <Button variant="secondary" onClick={() => setTab("website-analysis")}>
                      Go to Website Analysis
                      <ExternalLink aria-hidden="true" />
                    </Button>
                  }
                />
              ) : !opportunities.hasCompetitorData ? (
                <EmptyState
                  icon={<Lightbulb />}
                  title="Keyword intelligence will appear after your website and competitors have been analyzed."
                  description="Track and analyze a competitor above to compare keywords."
                  action={
                    <Button onClick={openAddDialog}>
                      <PlusCircle aria-hidden="true" />
                      Add a competitor
                    </Button>
                  }
                />
              ) : opportunities.opportunities.length === 0 ? (
                <EmptyState icon={<Lightbulb />} title="No keyword gaps found" description="Tracked competitors don't use any terms your own site doesn't already use." />
              ) : (
                <DataTable
                  label="Keyword opportunities"
                  columns={keywordColumns}
                  data={opportunities.opportunities}
                  getRowId={(o) => o.keyword}
                  searchPlaceholder="Search keywords…"
                />
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ================= E2. Comparison ================= */}
        {/* "My website vs. my tracked competitors", side by side — closes the
            gap where GET /:id/report (Competitors tab) only ever reports on
            ONE competitor at a time. Every dimension below reuses an
            existing, already-computed source (see
            apps/api/src/lib/competitorComparison.ts); a dimension this
            platform genuinely can't back with real data today is shown as an
            honest "Not available" cell with its real reason, never
            fabricated or silently hidden. */}
        <TabsContent value="comparison">
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <span className="flex size-8 items-center justify-center rounded-full bg-primary-soft text-primary-text" aria-hidden="true">
                  <GitCompareArrows className="size-4" />
                </span>
                <CardTitle>Compare market positioning</CardTitle>
              </div>
              <CardDescription>
                Choose which tracked competitors to include — leaving none selected compares against every active tracked
                competitor. Every field below shows its real data source and when it was last updated, and honestly says
                "Not available" when this platform doesn't have that signal yet.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {competitors && competitors.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  {competitors.map((c) => {
                    const selected = selectedComparisonIds.length === 0 || selectedComparisonIds.includes(c.id);
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => toggleComparisonCompetitor(c.id)}
                        className="focus-ring rounded-full"
                        aria-pressed={selected}
                      >
                        <Badge tone={selected ? "brand" : "outline"} className="cursor-pointer select-none">
                          {c.name}
                        </Badge>
                      </button>
                    );
                  })}
                  <Button size="sm" variant="secondary" onClick={() => loadComparison(selectedComparisonIds)} disabled={comparisonLoading}>
                    <RefreshCw className={comparisonLoading ? "animate-spin" : undefined} aria-hidden="true" />
                    {comparisonLoading ? "Comparing…" : "Refresh comparison"}
                  </Button>
                </div>
              ) : (
                <EmptyState
                  icon={<Swords />}
                  title="No tracked competitors yet"
                  description="Add competitors in the Competitors tab to build a side-by-side comparison."
                  action={
                    <Button onClick={() => setTab("competitors")}>
                      <PlusCircle aria-hidden="true" />
                      Go to Competitors
                    </Button>
                  }
                />
              )}
            </CardContent>
          </Card>

          {comparisonError ? <ErrorState compact message={comparisonError} onRetry={() => loadComparison(selectedComparisonIds)} className="mt-6" /> : null}

          {comparisonLoading && !comparison ? (
            <Card className="mt-6">
              <CardContent className="py-6">
                <SkeletonText lines={6} />
              </CardContent>
            </Card>
          ) : comparison ? (
            <div className="mt-6 flex flex-col gap-6">
              {!comparison.ownSite.domain ? (
                <EmptyState
                  icon={<Wand2 />}
                  title="Analyze your website for a complete comparison"
                  description="Your site's half of this comparison is empty because no website analysis has been run yet."
                  action={
                    <Button onClick={() => setTab("website-analysis")}>
                      <Wand2 aria-hidden="true" />
                      Analyze your website
                    </Button>
                  }
                />
              ) : null}

              <ComparisonDimensionCard title="Products & services">
                <ComparisonDimensionGrid
                  comparison={comparison}
                  ownCell={<ComparisonListField field={comparison.ownSite.productsServices} />}
                  competitorCell={(c) => <ComparisonListField field={c.productsServices} />}
                />
              </ComparisonDimensionCard>

              <ComparisonDimensionCard title="Value propositions">
                <ComparisonDimensionGrid
                  comparison={comparison}
                  ownCell={<ComparisonListField field={comparison.ownSite.valuePropositions} />}
                  competitorCell={(c) => <ComparisonListField field={c.valuePropositions} />}
                />
              </ComparisonDimensionCard>

              <ComparisonDimensionCard title="Pricing signals">
                <ComparisonDimensionGrid
                  comparison={comparison}
                  ownCell={<ComparisonPricingField field={comparison.ownSite.pricingSignals} />}
                  competitorCell={(c) => <ComparisonPricingField field={c.pricingSignals} />}
                />
              </ComparisonDimensionCard>

              <ComparisonDimensionCard title="Top keywords / content topics">
                <ComparisonDimensionGrid
                  comparison={comparison}
                  ownCell={<ComparisonKeywordField field={comparison.ownSite.topKeywords} />}
                  competitorCell={(c) => <ComparisonKeywordField field={c.topKeywords} />}
                />
              </ComparisonDimensionCard>

              <ComparisonDimensionCard title="Recent website changes (last 30 days)">
                <ComparisonDimensionGrid
                  comparison={comparison}
                  ownCell={<ComparisonChangesField field={comparison.ownSite.recentChanges} />}
                  competitorCell={(c) => <ComparisonChangesField field={c.recentChanges} />}
                />
              </ComparisonDimensionCard>

              <Card>
                <CardHeader>
                  <CardTitle>Content gaps</CardTitle>
                  <CardDescription>
                    Real keywords each competitor's crawled content uses that your own site's extracted keywords don't —
                    reuses the same content-gap computation as Website Analysis, not reimplemented here.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {comparison.contentGaps.length === 0 ? (
                    <EmptyState title="No keyword gaps found" description="Either no gaps exist yet, or your website / the selected competitors haven't been analyzed." />
                  ) : (
                    <ul className="m-0 flex flex-col gap-2 pl-0">
                      {comparison.contentGaps.map((gap) => (
                        <li key={gap.competitorName} className="list-none rounded-control border border-border px-3.5 py-2.5">
                          <p className="m-0 text-body-sm font-medium text-foreground">{gap.competitorName}</p>
                          <div className="mt-1 flex flex-wrap gap-1">
                            {gap.gapKeywords.map((k, i) => (
                              <Badge key={`${k}-${i}`} tone="neutral">
                                {k}
                              </Badge>
                            ))}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle>Recommended actions</CardTitle>
                    <Badge tone="outline">Rule-based</Badge>
                  </div>
                  <CardDescription>Deterministic, templated text derived directly from the real data above — never AI-written.</CardDescription>
                </CardHeader>
                <CardContent>
                  {comparison.recommendedActions.length === 0 ? (
                    <EmptyState title="No recommendations yet" />
                  ) : (
                    <ul className="m-0 flex flex-col gap-2 pl-4">
                      {comparison.recommendedActions.map((action, i) => (
                        <li key={i} className="text-body-sm text-foreground">
                          {action}
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>

              <Card className="border-dashed">
                <CardHeader>
                  <CardTitle>Known limitations</CardTitle>
                  <CardDescription>What this comparison honestly can't show yet, and why — nothing below is invented to fill the gap.</CardDescription>
                </CardHeader>
                <CardContent>
                  <ul className="m-0 flex flex-col gap-2 pl-4">
                    {comparison.limitations.map((limitation, i) => (
                      <li key={i} className="text-body-sm text-muted-foreground">
                        {limitation}
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            </div>
          ) : null}
        </TabsContent>

        {/* ================= E3. Market Research ================= */}
        <TabsContent value="market-research">
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle>Market research</CardTitle>
                  <CardDescription>
                    Real, source-attributed findings from running this project's detected industry/geography through configured
                    search providers — never a fabricated market-size figure or statistic.
                  </CardDescription>
                </div>
                <Button onClick={handleRunMarketResearch} loading={runningResearch} disabled={runningResearch}>
                  <Search aria-hidden="true" />
                  {runningResearch ? "Researching…" : "Run market research"}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {marketResearchError ? <ErrorState compact message={marketResearchError} onRetry={loadMarketResearch} /> : null}

              <div className="flex flex-wrap items-center gap-1.5">
                {(marketResearch?.providerStatuses ?? []).map((p) => (
                  <Badge key={p.provider} tone={p.status === "not_configured" ? "outline" : "success"}>
                    {p.provider}: {p.status.replace(/_/g, " ")}
                  </Badge>
                ))}
              </div>

              {lastResearchRun ? (
                <p className="m-0 text-caption text-muted-foreground">
                  Last run: {lastResearchRun.queriesRun.length} real quer{lastResearchRun.queriesRun.length === 1 ? "y" : "ies"} executed,{" "}
                  {lastResearchRun.findingsUpserted} finding(s) saved.
                  {lastResearchRun.findingsUpserted === 0 ? " No configured provider returned results — see provider status above." : ""}
                </p>
              ) : null}

              {marketResearchLoading ? (
                <SkeletonText lines={4} />
              ) : !marketResearch || marketResearch.findings.length === 0 ? (
                <EmptyState
                  icon={<Search />}
                  title="No market research findings yet"
                  description={
                    !latestAnalysis
                      ? "Run a website analysis first so market research has a real detected industry to work from."
                      : "Run market research to search for industry trends, buyer behavior, and the competitive landscape using your configured search provider(s)."
                  }
                  action={
                    !latestAnalysis ? (
                      <Button variant="secondary" onClick={() => setTab("website-analysis")}>
                        Go to Website Analysis
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <ul className="m-0 flex flex-col gap-2 pl-0">
                  {marketResearch.findings.map((f: MarketResearchFinding) => (
                    <li key={f.id} className="list-none rounded-control border border-border px-3.5 py-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone="outline">{RESEARCH_TYPE_LABELS[f.research_type] ?? f.research_type}</Badge>
                            {f.title ? <span className="font-medium text-foreground">{f.title}</span> : null}
                          </div>
                          <p className="m-0 mt-1 text-body-sm text-foreground">{f.summary}</p>
                        </div>
                        {f.source_url ? (
                          <Button size="sm" variant="ghost" asChild>
                            <a href={f.source_url} target="_blank" rel="noreferrer">
                              Source
                              <ExternalLink className="size-3.5" aria-hidden="true" />
                            </a>
                          </Button>
                        ) : null}
                      </div>
                      <p className="m-0 mt-1.5 text-caption text-muted-foreground">
                        Query: &ldquo;{f.query}&rdquo; · Source: {f.source}
                        {f.confidence ? ` · Confidence: ${Math.round(Number(f.confidence) * 100)}%` : ""}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ================= E4. Growth Opportunities ================= */}
        <TabsContent value="growth-opportunities">
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle>Growth opportunities</CardTitle>
                  <CardDescription>
                    Evidence-backed opportunities mapped from this project's real keyword gaps, conversion issues and market
                    research findings — each with its own evidence, estimated impact/effort and a recommended action.
                  </CardDescription>
                </div>
                <Button onClick={handleGenerateOpportunities} loading={generatingOpportunities} disabled={generatingOpportunities}>
                  <RefreshCw className={generatingOpportunities ? "animate-spin" : undefined} aria-hidden="true" />
                  {generatingOpportunities ? "Generating…" : "Refresh opportunities"}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {opportunitiesListError ? <ErrorState compact message={opportunitiesListError} onRetry={loadGrowthOpportunities} /> : null}

              {opportunitiesListLoading ? (
                <SkeletonCards count={3} />
              ) : !opportunitiesList || opportunitiesList.length === 0 ? (
                <EmptyState
                  icon={<Lightbulb />}
                  title="No growth opportunities yet"
                  description="Refresh opportunities to map your real keyword gaps, conversion issues and market research findings into prioritized, actionable opportunities."
                  action={
                    <Button onClick={handleGenerateOpportunities} loading={generatingOpportunities}>
                      Generate opportunities
                    </Button>
                  }
                />
              ) : (
                <ul className="m-0 flex flex-col gap-2 pl-0">
                  {opportunitiesList.map((o) => (
                    <li key={o.id} className="list-none rounded-control border border-border px-3.5 py-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone="outline">{OPPORTUNITY_CATEGORY_LABELS[o.category] ?? o.category}</Badge>
                            <Badge tone={o.priority === "high" ? "danger" : o.priority === "medium" ? "warning" : "neutral"}>
                              {o.priority} priority
                            </Badge>
                            {o.status !== "pending" ? (
                              <Badge tone={o.status === "accepted" ? "success" : o.status === "completed" ? "success" : "neutral"}>
                                {o.status}
                              </Badge>
                            ) : null}
                          </div>
                          <p className="m-0 mt-1 font-medium text-foreground">{o.title}</p>
                          <p className="m-0 mt-1 text-body-sm text-muted-foreground">{o.description}</p>
                          <p className="m-0 mt-1.5 text-caption text-muted-foreground">Evidence: {o.evidence}</p>
                          <p className="m-0 mt-1 text-body-sm text-foreground">{o.recommended_action}</p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            {o.estimated_impact ? <Badge tone={impactTone(o.estimated_impact)}>Impact: {o.estimated_impact}</Badge> : null}
                            {o.effort ? <Badge tone="outline">Effort: {o.effort}</Badge> : null}
                          </div>
                        </div>
                        {o.status === "pending" ? (
                          <div className="flex shrink-0 flex-wrap gap-2">
                            <Button
                              size="sm"
                              loading={updatingOpportunityId === o.id}
                              onClick={() => handleUpdateOpportunityStatus(o, "accepted")}
                            >
                              Accept
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={updatingOpportunityId === o.id}
                              onClick={() => handleUpdateOpportunityStatus(o, "dismissed")}
                            >
                              Dismiss
                            </Button>
                          </div>
                        ) : o.status === "accepted" ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={updatingOpportunityId === o.id}
                            onClick={() => handleUpdateOpportunityStatus(o, "completed")}
                          >
                            Mark completed
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ================= F. Growth Intelligence Report ================= */}
        {/* Absorbs the former standalone GrowthIntelligenceReportPage.tsx — see
            docs/DECISIONS.md. Fetches GET .../growth-intelligence-report (its
            same existing endpoint, unchanged) and shows only what's genuinely
            new here (AI-labeled executive summary, explicit fact/signal/
            recommendation tagging, the independent SEO audit, and
            Growth-Advisor-sourced recommended actions); everything else this
            report returns that another tab already shows better (ICP review,
            the competitor table, keyword opportunities, conversion-opportunity
            detail) is a compact count + cross-link instead of a second
            rendering of the same rows. */}
        <TabsContent value="growth-intelligence-report">
          {girError ? <ErrorState compact message={girError} onRetry={loadGrowthIntelligenceReport} className="mb-4" /> : null}

          {girLoading && !girReport ? (
            <Card>
              <CardContent className="py-6">
                <SkeletonText lines={8} />
              </CardContent>
            </Card>
          ) : girReport ? (
            <div className="flex flex-col gap-4">
              {/* Compact sticky header: title, status, last-analyzed, and the
                  one real primary action this report supports (re-run the
                  same analyze call Website Analysis uses). There is no
                  download/export endpoint for this specific report (only the
                  separate scheduled-PDF Reports feature exists, for a
                  different report type) — per spec, no fake "Download
                  Report" button is added here. */}
              <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-control border border-border bg-surface px-4 py-3 shadow-card">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="m-0 font-heading text-body font-semibold text-foreground">Growth Intelligence Report</p>
                    <Badge tone={crawlCoverageStatusTone(girReport.crawlCoverage.status)}>
                      {crawlCoverageStatusLabel(girReport.crawlCoverage.status)}
                    </Badge>
                  </div>
                  <p className="m-0 text-caption text-muted-foreground">
                    Last analyzed {girReport.crawlCoverage.lastRunAt ? formatDateTime(girReport.crawlCoverage.lastRunAt) : "Never"}
                  </p>
                </div>
                {latestAnalysis ? (
                  <Button size="sm" variant="secondary" onClick={() => handleReanalyze(latestAnalysis.domain)} loading={reanalyzing}>
                    <Wand2 className="size-3.5" aria-hidden="true" />
                    Analyze Website
                  </Button>
                ) : null}
              </div>

              {/* Compact KPI row. */}
              <StatGrid>
                <StatCard
                  label="Pages crawled"
                  value={girReport.crawlCoverage.pagesCrawled}
                  help={`of ${girReport.crawlCoverage.pagesDiscovered} discovered`}
                />
                <StatCard label="Keyword opportunities" value={girReport.keywordOpportunities.length} />
                <StatCard label="Products &amp; services" value={girReport.productsServices.length} />
                <StatCard
                  label="SEO issues"
                  value={Array.isArray(girReport.seoFindings) ? girReport.seoFindings.length : null}
                  help={Array.isArray(girReport.seoFindings) ? undefined : "Not analyzed yet"}
                />
              </StatGrid>

              {girReport.crawlCoverage.status === "not_analyzed" ? (
                <Card>
                  <CardContent className="py-8">
                    <EmptyState
                      icon={<Globe />}
                      title="This project hasn't been analyzed yet"
                      description="Run a website analysis to populate this report."
                      action={
                        <Button onClick={() => setTab("website-analysis")}>
                          <Wand2 aria-hidden="true" />
                          Run website analysis
                        </Button>
                      }
                    />
                  </CardContent>
                </Card>
              ) : (
                <Tabs value={girSubTab} onValueChange={(v) => setGirSubTab(v as typeof girSubTab)}>
                  <TabsList>
                    <TabsTrigger value="overview">Overview</TabsTrigger>
                    <TabsTrigger value="business">Business Intelligence</TabsTrigger>
                    <TabsTrigger value="icp">
                      ICP Recommendations
                      {girReport.recommendedIcps.filter((i) => i.status === "pending").length > 0 ? (
                        <Badge tone="brand">{girReport.recommendedIcps.filter((i) => i.status === "pending").length}</Badge>
                      ) : null}
                    </TabsTrigger>
                    <TabsTrigger value="keywords">Keyword Intelligence</TabsTrigger>
                    <TabsTrigger value="seo">SEO Audit</TabsTrigger>
                    <TabsTrigger value="competitors">Competitors</TabsTrigger>
                  </TabsList>

                  <TabsContent value="overview">
                    <div className="flex flex-col gap-4">
                      <Collapsible
                        title="Crawl coverage"
                        description="This project's latest website analysis, regardless of which run is selected in Website Analysis."
                        defaultOpen
                        headerExtra={
                          <div className="hidden items-center gap-1.5 sm:flex">
                            {girReport.crawlCoverage.sitemapFound ? <Badge tone="success">Sitemap</Badge> : <Badge tone="outline">No sitemap</Badge>}
                            {girReport.crawlCoverage.robotsFound ? <Badge tone="success">robots.txt</Badge> : <Badge tone="outline">No robots.txt</Badge>}
                          </div>
                        }
                      >
                        <div className="flex flex-col gap-3">
                          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                            <ReportFact label="Pages discovered" value={girReport.crawlCoverage.pagesDiscovered} />
                            <ReportFact label="Pages crawled" value={girReport.crawlCoverage.pagesCrawled} />
                            <ReportFact label="Pages failed" value={girReport.crawlCoverage.pagesFailed} />
                            <ReportFact label="Last run" value={girReport.crawlCoverage.lastRunAt ? formatDateTime(girReport.crawlCoverage.lastRunAt) : "Never"} />
                          </div>
                          {girReport.crawlCoverage.crawlError ? <ErrorState compact title="Crawl issue" message={girReport.crawlCoverage.crawlError} /> : null}
                        </div>
                      </Collapsible>

                      <Card>
                        <CardHeader>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <CardTitle>Executive summary</CardTitle>
                            {girReport.executiveSummary.source === "ai_generated" ? (
                              <Badge tone="brand">
                                <Sparkles className="size-3" aria-hidden="true" />
                                AI-generated
                              </Badge>
                            ) : (
                              <Badge tone="outline">Deterministic summary</Badge>
                            )}
                          </div>
                        </CardHeader>
                        <CardContent>
                          <p className="m-0 text-body-sm text-foreground">{girReport.executiveSummary.text}</p>
                        </CardContent>
                      </Card>

                      {/* Conversion opportunities: a count + cross-link only —
                          Website Analysis's own card already shows each
                          issue's real page/severity/evidence; not worth its
                          own tab in this compact layout. */}
                      {girReport.conversionOpportunities.length > 0 ? (
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-border px-4 py-3">
                          <p className="m-0 text-body-sm text-foreground">
                            <span className="font-semibold">{girReport.conversionOpportunities.length}</span> technical conversion issue
                            {girReport.conversionOpportunities.length === 1 ? "" : "s"} found.
                          </p>
                          <Button size="sm" variant="secondary" onClick={() => setTab("website-analysis")}>
                            View in Website Analysis
                            <ArrowRight className="size-3.5" aria-hidden="true" />
                          </Button>
                        </div>
                      ) : null}

                      <Collapsible
                        title="Recommended growth actions"
                        description="Open recommendations from the growth analyzer and Growth Advisor."
                        defaultOpen
                        headerExtra={<Badge tone="neutral">{girReport.recommendedActions.length} open</Badge>}
                      >
                        {girReport.recommendedActions.length === 0 ? (
                          <EmptyState title="No open recommendations" description="Nothing is currently waiting for review." />
                        ) : (
                          <ul className="m-0 flex flex-col gap-2 pl-0">
                            {girReport.recommendedActions.map((action) => {
                              // Honest fix for the raw-JSON bug: a
                              // 'conversion_opportunity' row's `detail`
                              // (growth_recommendations.detail jsonb) is a
                              // real JSON array of SiteAuditIssue objects —
                              // see apps/api/src/routes/growthAnalyzer.ts's
                              // `JSON.stringify(highSeverityIssues)` — not a
                              // `{ description }`-shaped object like every
                              // other recommendation type.
                              // isSiteAuditIssueArray detects that real shape
                              // so each item renders as a proper issue card
                              // instead of raw JSON text.
                              if (isSiteAuditIssueArray(action.detail)) {
                                return (
                                  <li key={action.id} className="flex list-none flex-col gap-2 rounded-control border border-border px-3.5 py-3">
                                    <div className="flex flex-wrap items-start justify-between gap-2">
                                      <p className="m-0 font-medium text-foreground">{action.title}</p>
                                      <Badge tone={action.source === "growth_advisor" ? "outline" : "neutral"}>
                                        {action.source === "growth_advisor" ? "Growth Advisor" : "Growth Analyzer"}
                                      </Badge>
                                    </div>
                                    <ul className="m-0 flex flex-col gap-2 pl-0">
                                      {action.detail.map((issue, i) => (
                                        <IssueCard key={i} {...conversionIssueToCardProps(issue)} />
                                      ))}
                                    </ul>
                                  </li>
                                );
                              }
                              return (
                                <li key={action.id} className="flex list-none flex-col gap-1 rounded-control border border-border px-3.5 py-3">
                                  <div className="flex flex-wrap items-start justify-between gap-2">
                                    <p className="m-0 font-medium text-foreground">{action.title}</p>
                                    <Badge tone={action.source === "growth_advisor" ? "outline" : "neutral"}>
                                      {action.source === "growth_advisor" ? "Growth Advisor" : "Growth Analyzer"}
                                    </Badge>
                                  </div>
                                  <p className="m-0 text-caption text-muted-foreground capitalize">{action.type.replace(/_/g, " ")}</p>
                                  {actionDetailText(action.detail) ? <p className="m-0 text-body-sm text-foreground">{actionDetailText(action.detail)}</p> : null}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </Collapsible>
                    </div>
                  </TabsContent>

                  <TabsContent value="business">
                    <div className="flex flex-col gap-4">
                      <Collapsible
                        title="Business understanding"
                        description="Each item tagged as an extracted fact, an inferred signal, or a recommendation — never blended together."
                        defaultOpen
                      >
                        <TaggedItemList items={girReport.businessUnderstanding} emptyLabel="No business understanding yet." />
                      </Collapsible>
                      <Collapsible title="Products &amp; services" defaultOpen>
                        <TaggedItemList items={girReport.productsServices} emptyLabel="No products or services found yet." />
                      </Collapsible>
                      <Collapsible title="Target audience">
                        <TaggedItemList items={girReport.targetAudience} emptyLabel="No target audience signals yet." />
                      </Collapsible>
                    </div>
                  </TabsContent>

                  <TabsContent value="icp">
                    <Card>
                      <CardHeader>
                        <CardTitle>Recommended ICPs</CardTitle>
                        <CardDescription>Reviewed in the Website Analysis tab — accept, edit before accepting, or dismiss there.</CardDescription>
                      </CardHeader>
                      <CardContent>
                        {girReport.recommendedIcps.length === 0 ? (
                          <EmptyState title="No ICP suggestions yet" description="Run a website analysis to get an ICP recommendation." />
                        ) : (
                          <div className="flex flex-col gap-3">
                            <p className="m-0 text-body-sm text-foreground">
                              <span className="font-semibold">{girReport.recommendedIcps.filter((i) => i.status === "pending").length}</span> pending,{" "}
                              <span className="font-semibold">{girReport.recommendedIcps.filter((i) => i.status === "accepted").length}</span> accepted,{" "}
                              <span className="font-semibold">{girReport.recommendedIcps.filter((i) => i.status === "dismissed").length}</span> dismissed — of{" "}
                              {girReport.recommendedIcps.length} suggestion{girReport.recommendedIcps.length === 1 ? "" : "s"} across this project's analyses.
                            </p>
                            {(() => {
                              const pending = girReport.recommendedIcps.find((i) => i.status === "pending");
                              return (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  className="w-fit"
                                  onClick={() => {
                                    setTab("website-analysis");
                                    if (pending) selectAnalysis(pending.growthAnalysisId);
                                  }}
                                >
                                  {pending ? "Review pending ICP suggestion" : "View in Website Analysis"}
                                  <ArrowRight className="size-3.5" aria-hidden="true" />
                                </Button>
                              );
                            })()}
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  </TabsContent>

                  <TabsContent value="keywords">
                    <DataTable
                      label="Keyword opportunities"
                      columns={keywordOpportunityColumns}
                      data={girReport.keywordOpportunities}
                      getRowId={(row, i) => `${row.field}-${i}`}
                      searchPlaceholder="Search keyword opportunities…"
                      filters={[
                        {
                          columnId: "kind",
                          label: "Type",
                          options: [
                            { label: "Fact", value: "fact" },
                            { label: "Signal", value: "signal" },
                            { label: "Recommendation", value: "recommendation" },
                          ],
                        },
                      ]}
                      empty={
                        <EmptyState
                          title="No keyword opportunities yet"
                          description="Track at least one competitor and analyze their site to compare keyword coverage."
                        />
                      }
                    />
                  </TabsContent>

                  <TabsContent value="seo">
                    {Array.isArray(girReport.seoFindings) ? (
                      <DataTable
                        label="SEO findings"
                        columns={seoFindingColumns}
                        data={girReport.seoFindings}
                        getRowId={(row, i) => `${row.field}-${i}`}
                        searchPlaceholder="Search SEO findings…"
                        filters={[
                          {
                            columnId: "severity",
                            label: "Severity",
                            options: [
                              { label: "High", value: "high" },
                              { label: "Medium", value: "medium" },
                              { label: "Low", value: "low" },
                            ],
                          },
                        ]}
                        empty={<EmptyState title="Analyzed — no issues found" description="The most recent SEO audit found nothing to report." />}
                      />
                    ) : (
                      <Card>
                        <CardContent className="py-8">
                          <EmptyState
                            icon={<Search />}
                            title="Not analyzed yet"
                            description="No technical SEO audit has run for this project yet."
                            action={
                              <Button asChild variant="secondary">
                                <Link to={`${base}/seo`} className="no-underline">
                                  <Search aria-hidden="true" />
                                  Run a technical SEO audit
                                </Link>
                              </Button>
                            }
                          />
                        </CardContent>
                      </Card>
                    )}
                  </TabsContent>

                  <TabsContent value="competitors">
                    <DataTable
                      label="Competitor intelligence"
                      columns={girCompetitorColumns}
                      data={girReport.competitorIntelligence}
                      getRowId={(row) => row.competitorId}
                      searchPlaceholder="Search competitors…"
                      empty={
                        <EmptyState
                          title="No competitors tracked yet"
                          description="Add a competitor from the Competitors tab to compare keyword coverage."
                          action={
                            <Button variant="secondary" onClick={() => setTab("competitors")}>
                              Go to Competitors
                            </Button>
                          }
                        />
                      }
                    />
                  </TabsContent>
                </Tabs>
              )}
            </div>
          ) : null}
        </TabsContent>
      </Tabs>

      {/* Add / edit competitor dialog */}
      <Dialog open={formOpen} onOpenChange={(open) => !saving && setFormOpen(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{formMode === "create" ? "Add competitor" : "Edit competitor"}</DialogTitle>
            <DialogDescription>
              {formMode === "create"
                ? "Track a business you compete with to see its positioning, keywords and site changes over time."
                : "Update this competitor's details."}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4">
            <Field label="Competitor name" required error={formErrors.name}>
              <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. Acme Inc" autoFocus />
            </Field>
            <Field label="Website URL" required error={formErrors.domain} help="e.g. acme.com or https://acme.com">
              <Input value={form.domain} onChange={(e) => setForm((f) => ({ ...f, domain: e.target.value }))} placeholder="acme.com" />
            </Field>
            <Field label="Description (optional)" help="Why you're watching them — stored as this competitor's notes.">
              <Textarea
                value={form.notes}
                onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
                placeholder="e.g. Closest competitor in the mid-market segment"
                rows={3}
              />
            </Field>
            {saveError ? (
              <p role="alert" className="m-0 rounded-control bg-danger-bg px-3 py-2.5 text-body text-danger-fg">
                {saveError}
              </p>
            ) : null}
          </div>

          <DialogFooter>
            <Button variant="secondary" onClick={() => setFormOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={handleSaveCompetitor} loading={saving}>
              {formMode === "create" ? "Add competitor" : "Save changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit ICP suggestion before accepting */}
      <Dialog open={icpEditOpen} onOpenChange={(open) => !acceptingId && setIcpEditOpen(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit ICP suggestion before accepting</DialogTitle>
            <DialogDescription>
              Comma-separated lists. This only changes what gets copied into the new ICP profile — the original analysis and its
              recommendation stay unchanged.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <Field label="Industries" help="e.g. SaaS / Software, Healthcare">
              <Input
                value={icpEditForm.industries}
                onChange={(e) => setIcpEditForm((f) => ({ ...f, industries: e.target.value }))}
              />
            </Field>
            <Field label="Geographies" help="e.g. United States, Canada">
              <Input
                value={icpEditForm.geographies}
                onChange={(e) => setIcpEditForm((f) => ({ ...f, geographies: e.target.value }))}
              />
            </Field>
            <Field label="Segments" help="e.g. Enterprise, Startups">
              <Input
                value={icpEditForm.segments}
                onChange={(e) => setIcpEditForm((f) => ({ ...f, segments: e.target.value }))}
              />
            </Field>
            {acceptError ? <ErrorState compact message={acceptError} /> : null}
          </div>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setIcpEditOpen(false)} disabled={!!acceptingId}>
              Cancel
            </Button>
            <Button onClick={handleSaveIcpEdit} loading={!!acceptingId}>
              Accept edited ICP
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dismiss ICP suggestion confirmation */}
      <ConfirmDialog
        open={!!dismissIcpTarget}
        onOpenChange={(open) => !open && setDismissIcpTarget(null)}
        title="Dismiss this ICP suggestion?"
        description="This marks the suggestion as reviewed and declined. It never creates an ICP profile, and can't be undone from here."
        confirmLabel="Dismiss suggestion"
        onConfirm={handleDismissIcp}
      />

      {/* Remove confirmation */}
      <ConfirmDialog
        open={!!removeTarget}
        onOpenChange={(open) => !open && setRemoveTarget(null)}
        title="Remove this competitor?"
        description={`${removeTarget?.name ?? "This competitor"} will no longer be tracked. Its past snapshots and changes stay in history but won't be shown here.`}
        destructive
        confirmLabel="Remove competitor"
        onConfirm={handleRemoveCompetitor}
      />

      {/* Remove analysis confirmation */}
      <ConfirmDialog
        open={!!removeAnalysisTarget}
        onOpenChange={(open) => !open && setRemoveAnalysisTarget(null)}
        title="Delete this analysis?"
        description={`The ${removeAnalysisTarget?.domain ?? "selected"} run from ${removeAnalysisTarget ? new Date(removeAnalysisTarget.created_at).toLocaleString() : "this date"} and its recommendations will be permanently deleted. This can't be undone.`}
        destructive
        confirmLabel="Delete analysis"
        onConfirm={handleRemoveAnalysis}
      />

      {/* Competitor detail / intelligence insights drawer — reachable from both the Competitors tab and the Insights tab */}
      <Drawer open={!!selectedCompetitor} onOpenChange={(open) => !open && setSelectedCompetitorId(null)}>
        <DrawerContent className="max-w-xl">
          {selectedCompetitor ? (
            <>
              <DrawerHeader>
                <div className="flex items-center gap-3">
                  <img
                    src={faviconUrl(selectedCompetitor.domain)}
                    alt=""
                    aria-hidden="true"
                    className="size-8 shrink-0 rounded-[6px] border border-border bg-surface-muted object-contain p-1"
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
                    }}
                  />
                  <div>
                    <DrawerTitle>{selectedCompetitor.name}</DrawerTitle>
                    <DrawerDescription>{displayDomain(selectedCompetitor.domain)}</DrawerDescription>
                  </div>
                </div>
              </DrawerHeader>

              {detailError ? <ErrorState compact message={detailError} onRetry={() => loadCompetitorDetail(selectedCompetitor.id)} /> : null}

              {detailLoading ? (
                <SkeletonText lines={6} />
              ) : !report ? null : !report.latestSnapshot ? (
                <EmptyState
                  icon={<RefreshCw />}
                  title="No analysis yet"
                  description="Analyze this competitor's website to generate a report."
                  action={
                    <Button onClick={() => handleCrawl(selectedCompetitor)} loading={crawlingId === selectedCompetitor.id}>
                      Analyze website
                    </Button>
                  }
                />
              ) : (
                <div className="flex flex-col gap-5">
                  <section className="rounded-control border border-border bg-surface-muted p-4">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h3 className="m-0 text-body-sm font-semibold text-foreground">Positioning summary</h3>
                      <Badge tone="outline">Rule-based</Badge>
                    </div>
                    <p className="m-0 text-body text-foreground">{report.positioningSummary}</p>
                  </section>

                  <section className="rounded-control border border-border p-4">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h3 className="m-0 text-body-sm font-semibold text-foreground">AI competitive brief</h3>
                      {aiInsight.status === "ok" ? (
                        <Badge tone="brand">
                          <Sparkles className="size-3" aria-hidden="true" />
                          AI-generated
                        </Badge>
                      ) : null}
                    </div>
                    {aiInsight.status === "idle" ? (
                      <Button size="sm" variant="secondary" onClick={handleGenerateAiInsight}>
                        <Sparkles aria-hidden="true" />
                        Generate AI insight
                      </Button>
                    ) : null}
                    {aiInsight.status === "loading" ? <SkeletonText lines={3} /> : null}
                    {aiInsight.status === "not_configured" ? (
                      <EmptyState title="AI insights are currently unavailable." description="Configure an AI provider to enable AI-generated competitive briefs." />
                    ) : null}
                    {aiInsight.status === "budget_exceeded" ? (
                      <p className="m-0 text-body-sm text-muted-foreground">This project's AI budget has been reached, so no new AI insight can be generated right now.</p>
                    ) : null}
                    {aiInsight.status === "error" ? <ErrorState compact message={aiInsight.message} onRetry={handleGenerateAiInsight} /> : null}
                    {aiInsight.status === "ok" ? (
                      <div className="flex flex-col gap-3">
                        <p className="m-0 text-body text-foreground">{aiInsight.output.summary}</p>
                        {aiInsight.output.positioningSignals.length > 0 ? (
                          <div>
                            <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Positioning signals</p>
                            <ul className="m-0 mt-1 flex list-disc flex-col gap-1 pl-4 text-body-sm text-foreground">
                              {aiInsight.output.positioningSignals.map((s, i) => (
                                <li key={i}>{s}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {aiInsight.output.evidence.length > 0 ? (
                          <div>
                            <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Evidence</p>
                            <ul className="m-0 mt-1 flex list-disc flex-col gap-1 pl-4 text-body-sm text-muted-foreground">
                              {aiInsight.output.evidence.map((s, i) => (
                                <li key={i}>{s}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </section>

                  <section>
                    <h3 className="mb-2 text-body-sm font-semibold text-foreground">Top keywords</h3>
                    {report.topKeywords.length === 0 ? (
                      <EmptyState title="No keywords extracted yet" />
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {report.topKeywords.slice(0, 15).map((k) => (
                          <Badge key={k.keyword} tone="neutral">
                            {k.keyword} · {k.frequency}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2 text-body-sm font-semibold text-foreground">Pricing &amp; positioning signals</h3>
                    {report.pricingSignals.length === 0 ? (
                      <EmptyState title="No pricing/plan language found" description="This competitor's crawled pages don't mention pricing, plans or tiers, or it hasn't been analyzed yet." />
                    ) : (
                      <ul className="m-0 flex flex-col gap-2 pl-0">
                        {report.pricingSignals.map((signal, i) => (
                          <li key={i} className="list-none rounded-control border border-border bg-surface-muted px-3 py-2.5">
                            <p className="m-0 text-body-sm text-foreground">&ldquo;{signal.sentence}&rdquo;</p>
                            <a
                              href={signal.pageUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="focus-ring mt-1 inline-flex items-center gap-1 rounded-[4px] text-caption text-muted-foreground hover:text-primary-text hover:underline"
                            >
                              {signal.pageUrl}
                              <ExternalLink className="size-3" aria-hidden="true" />
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2 text-body-sm font-semibold text-foreground">Changes timeline</h3>
                    {changes === null ? (
                      <SkeletonText lines={2} />
                    ) : changes.length === 0 ? (
                      <EmptyState title="No changes detected yet" description="Analyze again later to detect changes over time." />
                    ) : (
                      <ul className="m-0 flex flex-col gap-2 pl-0">
                        {changes.map((change) => (
                          <li key={change.id} className="list-none rounded-control border border-border px-3 py-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <Badge tone={changeTypeTone(change.change_type)}>{changeTypeLabel(change.change_type)}</Badge>
                              <span className="text-caption text-muted-foreground">{new Date(change.detected_at).toLocaleString()}</span>
                            </div>
                            <p className="m-0 mt-1.5 text-body-sm text-foreground">{change.diff_summary}</p>
                            <a
                              href={change.page_url}
                              target="_blank"
                              rel="noreferrer"
                              className="focus-ring mt-1 inline-flex items-center gap-1 rounded-[4px] text-caption text-muted-foreground hover:text-primary-text hover:underline"
                            >
                              {change.page_url}
                              <ExternalLink className="size-3" aria-hidden="true" />
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </div>
              )}
            </>
          ) : null}
        </DrawerContent>
      </Drawer>
    </Layout>
  );
}
