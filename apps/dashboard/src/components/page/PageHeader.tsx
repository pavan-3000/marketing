// Shared header for module pages: area link + journey stage, title, plain
// description, why it matters, primary action(s) and a "How this works"
// panel (when to use it, what you need, what you get, good to know).
// Breadcrumbs come from Layout via `moduleCrumbs`.
import { useId, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, HelpCircle } from "lucide-react";
import { Badge } from "../../ui/Badge";
import { cn } from "../../ui/cn";
import { STAGE_LABELS } from "../../pages/growth-journey/journeyLogic";
import { AREA_COPY, areaPath } from "../../pages/workspace/areaConfig";
import { PAGE_GUIDES, type PageGuide } from "./pageGuides";

const projectBase = (tenantId: string, projectId: string) => `/tenants/${tenantId}/projects/${projectId}`;

/** Breadcrumbs for a module page: Workspace › Area › Page. */
export function moduleCrumbs(tenantId: string | undefined, projectId: string | undefined, guideId: string): { label: string; to?: string }[] {
  const guide = PAGE_GUIDES[guideId];
  if (!tenantId || !projectId || !guide) return [{ label: guide?.title ?? "" }];
  return [
    { label: "Workspace", to: `/tenants/${tenantId}` },
    { label: AREA_COPY[guide.area].title, to: areaPath(guide.area, projectBase(tenantId, projectId)) },
    { label: guide.title },
  ];
}

export function PageHeader({
  guideId,
  tenantId,
  projectId,
  actions,
}: {
  guideId: string;
  tenantId: string | undefined;
  projectId: string | undefined;
  actions?: ReactNode;
}) {
  const guide = PAGE_GUIDES[guideId] as PageGuide | undefined;
  const [open, setOpen] = useState(false);
  const panelId = useId();
  if (!guide) return null;
  const areaTo = tenantId && projectId ? areaPath(guide.area, projectBase(tenantId, projectId)) : null;

  return (
    <header data-ui className="mb-4 rounded-card border border-border bg-surface p-5 font-sans shadow-card">
      <div className="flex flex-wrap items-center gap-2">
        {areaTo ? (
          <Link to={areaTo} className="focus-ring rounded-[4px] text-caption font-semibold tracking-wide text-primary-text uppercase no-underline hover:underline">
            {AREA_COPY[guide.area].title}
          </Link>
        ) : null}
        <Badge tone="neutral">Journey stage: {STAGE_LABELS[guide.stage]}</Badge>
      </div>
      <div className="mt-2 flex flex-col flex-wrap gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 max-w-3xl flex-1 basis-full lg:basis-auto">
          <h1 className="m-0 font-heading text-title-lg font-semibold text-foreground">{guide.title}</h1>
          <p className="mt-1.5 mb-0 text-body text-muted-foreground">{guide.description}</p>
          <p className="mt-1 mb-0 text-body-sm text-foreground">
            <span className="font-medium">Why it matters: </span>
            {guide.why}
          </p>
        </div>
        {/* No `shrink-0` here (unlike the title block's sibling): at a
           width like the 1024px tablet collapsed-sidebar case, 6 header
           actions plus "How this works" can legitimately be wider than the
           space left next to the title on one line. `flex-wrap` above
           already drops this whole block onto its own row when it doesn't
           fit next to the title, but `shrink-0` was forcing it to keep its
           full natural (max-content) width even on that own row, pushing it
           past the content area's right edge instead of letting its own
           inner `flex-wrap` reflow the individual buttons across more than
           one line. `min-w-0` lets it actually shrink to the row's real
           available width so that reflow can happen. */}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {actions}
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-controls={panelId}
            className="focus-ring inline-flex h-9 items-center gap-1.5 rounded-control border border-border bg-surface px-3 text-body-sm font-medium text-foreground hover:bg-surface-sunken"
          >
            <HelpCircle className="size-4 text-muted-foreground" aria-hidden="true" />
            How this works
            <ChevronDown className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden="true" />
          </button>
        </div>
      </div>
      {open ? (
        <div id={panelId} className="mt-4 grid gap-3 border-t border-border pt-4 sm:grid-cols-2 xl:grid-cols-4">
          <HelpItem title="When to use it">{guide.when}</HelpItem>
          <HelpItem title="What you need first">{guide.needs}</HelpItem>
          <HelpItem title="What you get">{guide.result}</HelpItem>
          {guide.notes?.length ? (
            <HelpItem title="Good to know">
              <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
                {guide.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </HelpItem>
          ) : null}
        </div>
      ) : null}
    </header>
  );
}

function HelpItem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-control bg-surface-muted px-3.5 py-3">
      <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">{title}</p>
      <div className="mt-1 text-body-sm text-foreground">{children}</div>
    </div>
  );
}

/** Opens a page's create form (via its own state setter) and scrolls it into view. */
export function revealSection(id: string) {
  window.setTimeout(() => {
    const el = document.getElementById(id);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
    el?.querySelector<HTMLElement>("input, select, textarea")?.focus({ preventScroll: true });
  }, 60);
}
