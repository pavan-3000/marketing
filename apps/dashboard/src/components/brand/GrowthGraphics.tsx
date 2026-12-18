import { useId } from "react";
import { ChevronDown, TrendingUp } from "lucide-react";
import { cn } from "../../ui";

/*
  Shared marketing graphics for the public pages (home, sign-in, sign-up).
  The dashboard is a decorative picture with SAMPLE numbers, and it always
  carries a visible "Sample data" badge so nobody reads it as real results.
*/

// Decorative blurred-office photo, served from public/.
export const BACKDROP_URL = "/home-backdrop.webp";

export function LogoMark({ className }: { className?: string }) {
  // Unique gradient id per instance: an id inside a hidden copy would blank the others.
  const gradId = `logo-grad-${useId().replace(/:/g, "")}`;
  return (
    <svg viewBox="0 0 48 40" className={className} aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="var(--primary-text)" />
          <stop offset="1" stopColor="var(--primary)" />
        </linearGradient>
      </defs>
      <rect x="2" y="26" width="8" height="12" rx="1.5" fill={`url(#${gradId})`} />
      <rect x="13" y="20" width="8" height="18" rx="1.5" fill={`url(#${gradId})`} />
      <rect x="24" y="14" width="8" height="24" rx="1.5" fill={`url(#${gradId})`} />
      <rect x="35" y="8" width="8" height="30" rx="1.5" fill={`url(#${gradId})`} />
      <path d="M3 21 L16 12 L24 15 L39 4" fill="none" stroke={`url(#${gradId})`} strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M32 3 L40 3 L40 11" fill="none" stroke={`url(#${gradId})`} strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Sparkline({ tone }: { tone: string }) {
  const id = `spark-${useId().replace(/:/g, "")}`;
  return (
    <svg viewBox="0 0 100 40" className="h-10 w-full" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={tone} stopOpacity="0.35" />
          <stop offset="1" stopColor={tone} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d="M2 34 C14 30, 20 24, 30 27 C40 30, 46 20, 56 22 C66 24, 74 14, 84 12 C90 10, 94 6, 98 3 L98 40 L2 40 Z" fill={`url(#${id})`} />
      <path d="M2 34 C14 30, 20 24, 30 27 C40 30, 46 20, 56 22 C66 24, 74 14, 84 12 C90 10, 94 6, 98 3" fill="none" stroke={tone} strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

/* Sample numbers for the picture only (not real customer results). */
const KPIS = [
  { label: "Website Visitors", value: "12.5K", trend: "14%", tone: "var(--primary)" },
  { label: "Leads", value: "842", trend: "18%", tone: "var(--ui-chart-blue)" },
  { label: "Customers", value: "214", trend: "23%", tone: "var(--ui-chart-violet)" },
  { label: "Revenue", value: "$48.2K", trend: "40%", tone: "var(--primary)" },
];

const FUNNEL = [
  { label: "Visitors", value: "12.5K", dot: "bg-chart-blue" },
  { label: "Leads", value: "842", dot: "bg-chart-violet" },
  { label: "Customers", value: "214", dot: "bg-primary" },
];

const CHANNELS = [
  { label: "Organic", value: "47%", dot: "bg-chart-blue" },
  { label: "Social", value: "33%", dot: "bg-danger" },
  { label: "Referrals", value: "20%", dot: "bg-primary" },
];

export function GrowthDashboardIllustration({ compact = false }: { compact?: boolean }) {
  return (
    <figure
      aria-label="Example dashboard with sample data"
      className="m-0 rounded-[22px] border border-surface/30 bg-surface/15 p-4 shadow-overlay backdrop-blur-md sm:p-5"
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <span className="flex items-center gap-2 text-title-sm font-semibold text-sidebar-text sm:text-title">
          <LogoMark className="h-6 w-7" />
          Growth Dashboard
        </span>
        <span className="inline-flex items-center gap-1 rounded-control border border-surface/25 bg-surface/10 px-3 py-1 text-caption text-sidebar-text">
          Sample data
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </span>
      </div>

      <div className={cn("grid grid-cols-2 gap-2.5", !compact && "sm:grid-cols-4")}>
        {KPIS.map((k) => (
          <div key={k.label} className="flex flex-col gap-0.5 rounded-control bg-surface/95 p-3">
            <span className="text-title font-extrabold tracking-tight text-foreground sm:text-[1.45rem]">{k.value}</span>
            <span className="text-caption font-medium text-foreground">{k.label}</span>
            <span className="flex items-center gap-1 text-caption font-semibold text-primary-text">
              <TrendingUp className="size-3" aria-hidden="true" />
              {k.trend}
            </span>
            <Sparkline tone={k.tone} />
          </div>
        ))}
      </div>

      <div className={cn("mt-2.5 grid gap-2.5", !compact && "sm:grid-cols-[1.15fr_1fr]")}>
        <div className="flex flex-col gap-3 rounded-control bg-surface/95 p-3.5">
          <span className="text-body font-semibold text-foreground">Growth Funnel</span>
          <div className="flex items-center gap-4">
            <svg viewBox="0 0 80 72" className="size-20 shrink-0" aria-hidden="true">
              <polygon points="2,2 78,2 68,24 12,24" fill="var(--ui-chart-blue)" />
              <polygon points="14,27 66,27 58,48 22,48" fill="var(--ui-info)" />
              <polygon points="24,51 56,51 49,70 31,70" fill="var(--primary)" />
            </svg>
            <ul className="m-0 flex flex-1 list-none flex-col gap-2.5 p-0">
              {FUNNEL.map((f) => (
                <li key={f.label} className="flex items-center gap-2 text-caption text-foreground">
                  <span className={cn("size-2.5 shrink-0 rounded-[3px]", f.dot)} aria-hidden="true" />
                  <span className="flex-1">{f.label}</span>
                  <span className="font-bold">{f.value}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <div className="flex flex-col gap-3 rounded-control bg-surface/95 p-3.5">
          <span className="text-body font-semibold text-foreground">Top Channels</span>
          <div className="flex items-center gap-4">
            {/* circumference ≈ 81.7: 47% / 33% / 20% */}
            <svg viewBox="0 0 36 36" className="size-20 shrink-0" aria-hidden="true">
              <circle cx="18" cy="18" r="13" fill="none" stroke="var(--ui-chart-blue)" strokeWidth="6" strokeDasharray="38.4 43.3" transform="rotate(-90 18 18)" />
              <circle cx="18" cy="18" r="13" fill="none" stroke="var(--ui-info)" strokeWidth="6" strokeDasharray="27 54.7" strokeDashoffset="-38.4" transform="rotate(-90 18 18)" />
              <circle cx="18" cy="18" r="13" fill="none" stroke="var(--primary)" strokeWidth="6" strokeDasharray="16.3 65.4" strokeDashoffset="-65.4" transform="rotate(-90 18 18)" />
            </svg>
            <ul className="m-0 flex flex-1 list-none flex-col gap-2.5 p-0">
              {CHANNELS.map((c) => (
                <li key={c.label} className="flex items-center gap-2 text-caption text-foreground">
                  <span className={cn("size-2.5 shrink-0 rounded-full", c.dot)} aria-hidden="true" />
                  <span className="flex-1">{c.label}</span>
                  <span className="font-bold">{c.value}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </figure>
  );
}
