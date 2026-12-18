import { useId, useMemo, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { LucideIcon } from "lucide-react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FolderKanban,
  LayoutGrid,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  Star,
} from "lucide-react";
import type { Project, User } from "../../api/types";
import { cn } from "../../ui/cn";
import { Tooltip } from "../../ui/Tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../ui/DropdownMenu";
import { LogoMark } from "../brand/GrowthGraphics";
import {
  isNavItemActive,
  navItemContextLabels,
  navItemsByPath,
  navItemsByTarget,
  type NavGroup,
  type NavItem,
  type NavSection,
  type NavSubgroup,
} from "./navConfig";
import { useSidebarNavScroll } from "./useSidebarNavScroll";

export function initialsFor(fullName: string | null | undefined, email: string | undefined): string {
  if (fullName && fullName.trim()) {
    const parts = fullName.trim().split(/\s+/);
    const first = parts[0]?.[0] ?? "";
    const last = parts.length > 1 ? parts[parts.length - 1]?.[0] ?? "" : "";
    return (first + last).toUpperCase() || "?";
  }
  return email?.[0]?.toUpperCase() ?? "?";
}

interface SidebarProps {
  groups: NavGroup[];
  pathname: string;
  /** Icon-only mode (desktop). Never used inside the mobile drawer. */
  collapsed: boolean;
  onToggleCollapsed?: () => void;
  isGroupOpen: (groupId: string) => boolean;
  onToggleGroup: (groupId: string) => void;
  tenantId?: string;
  tenantName?: string;
  logoUrl?: string | null;
  projects: Project[] | null;
  currentProjectId?: string;
  user: User | null;
  onNavigate?: () => void;
  /** `item.to` (#section included) of every starred nav target. */
  favorites?: string[];
  isFavorite?: (to: string) => boolean;
  onToggleFavorite?: (to: string) => void;
  /** Last-visited pathnames, most recent first (see useRecents). */
  recents?: string[];
  /** Most-visited pathnames, most used first (see useVisitCounts). */
  frequent?: string[];
  /** Whether the Quick access block (favorites / recent / frequent) is expanded. */
  quickOpen?: boolean;
  onToggleQuick?: () => void;
  /** My Workspace sub-sections: only one is open at a time. */
  isSectionOpen?: (sectionId: string) => boolean;
  onToggleSection?: (sectionId: string) => void;
  /** AI Center sub-groups (Automation / Optimization & Insights): each opens independently. */
  isSubgroupOpen?: (subgroupId: string) => boolean;
  onToggleSubgroup?: (subgroupId: string) => void;
  onLogout?: () => void;
  /**
   * Level 2 (GCC-style contextual module sidebar): when set, `groups` holds
   * only the current module's own group and this renders a small header
   * above the nav list naming it, with a control that opens the Level 1
   * global drawer (`onOpenDrawer`) instead of a workspace-wide group list.
   * Omitted entirely for the Level 1 drawer itself, which always receives
   * every group.
   */
  scopedModule?: { label: string; icon?: LucideIcon };
  onOpenDrawer?: () => void;
  /** Favorites / Recently visited: shown in the Level 1 drawer, not the
   * Level 2 module panel (default true — pass false for the scoped panel). */
  showQuickAccess?: boolean;
  /** Level 2 module panel: its one group's sections/subgroups are always
   * open (nothing else to collapse into), and the redundant per-group
   * header button (replaced by `scopedModule`'s own header) is skipped. */
  forceOpenGroups?: boolean;
}

/** Collapsed rail: one icon per My Workspace section that opens a menu of its pages. */
function SectionRailMenu({
  section,
  items,
  pathname,
  onNavigate,
}: {
  section: NavSection;
  items: NavItem[];
  pathname: string;
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const Icon = section.icon;
  const active = items.some((i) => isNavItemActive(i, pathname));
  return (
    <DropdownMenu>
      <Tooltip content={section.label} side="right">
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`${section.label} pages`}
            className={cn(
              "focus-ring relative flex h-9 w-full items-center justify-center rounded-control transition-colors",
              active ? "bg-nav-active text-nav-text" : "text-nav-muted hover:bg-nav-hover hover:text-nav-text",
            )}
          >
            {active ? <span aria-hidden="true" className="absolute inset-y-2 left-0 w-[3px] rounded-r bg-primary" /> : null}
            <Icon className={cn("size-4", active && "text-primary")} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent side="right" align="start" className="w-60">
        <DropdownMenuLabel>{section.label}</DropdownMenuLabel>
        {items.map((item) => {
          const ItemIcon = item.icon;
          return (
            <DropdownMenuItem
              key={item.id}
              disabled={item.soon}
              onSelect={() => {
                if (item.soon) return;
                onNavigate?.();
                navigate(item.to);
              }}
            >
              <ItemIcon />
              <span className="flex-1 truncate">{item.label}</span>
              {item.soon ? <span className="text-caption text-subtle-foreground">Soon</span> : null}
              {isNavItemActive(item, pathname) ? <Check className="text-primary-text" /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Groups a multi-item group's items into labeled rows for a flyout: one row
 * per section/subgroup (its label as a heading), or a single unheaded row
 * when the group has neither. Mirrors `renderItemsWithSubgroups`'s grouping
 * logic but for a flat, always-fully-expanded flyout list rather than a
 * further-collapsible inline block (GCP's own flyouts — e.g. "IAM & Admin"
 * showing "Identity & Access" / "Resource Management" — never nest another
 * level of collapse inside themselves). */
function flyoutRows(group: NavGroup): { heading?: string; items: NavItem[] }[] {
  if (group.sections) {
    return group.sections.map((s) => ({ heading: s.label, items: group.items.filter((i) => i.section === s.id) }));
  }
  if (group.subgroups) {
    const seen = new Set<string>();
    const rows: { heading?: string; items: NavItem[] }[] = [];
    for (const item of group.items) {
      if (!item.subgroup) {
        rows.push({ items: [item] });
        continue;
      }
      if (seen.has(item.subgroup)) continue;
      seen.add(item.subgroup);
      const sg = group.subgroups.find((s) => s.id === item.subgroup);
      if (!sg) continue;
      rows.push({ heading: sg.label, items: group.items.filter((i) => i.subgroup === sg.id) });
    }
    return rows;
  }
  return [{ items: group.items }];
}

/** Level 1 (global drawer) multi-item group trigger: clicking it opens a
 * flyout to the right listing its pages, grouped under the same
 * section/subgroup headings the Level 2 scoped panel shows inline — a
 * GCP-console-style flyout (e.g. "Solutions", "IAM & Admin") rather than an
 * inline accordion that pushes the rest of the menu down. Never shown for
 * the Level 2 scoped panel (`forceOpenGroups`), which lists everything
 * inline instead since it already has nothing else competing for space. */
function GroupFlyout({
  group,
  pathname,
  onNavigate,
}: {
  group: NavGroup;
  pathname: string;
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const GroupIcon = group.icon;
  const hasActive = group.items.some((i) => isNavItemActive(i, pathname));
  const rows = useMemo(() => flyoutRows(group), [group]);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            "focus-ring flex h-9 w-full items-center gap-2 rounded-control px-3 text-left text-body-sm transition-colors",
            hasActive ? "bg-nav-active font-medium text-nav-text" : "text-nav-text hover:bg-nav-hover",
          )}
        >
          {GroupIcon ? <GroupIcon className={cn("size-4 shrink-0", hasActive ? "text-primary" : "text-nav-muted")} aria-hidden="true" /> : null}
          <span className="flex-1 truncate font-medium">{group.label}</span>
          <ChevronRight className="size-3.5 shrink-0 text-nav-muted" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="start" className="max-h-[70vh] w-64 overflow-y-auto">
        {rows.map((row, ri) => (
          <div key={row.heading ?? ri}>
            {row.heading ? <DropdownMenuLabel>{row.heading}</DropdownMenuLabel> : null}
            {row.items
              .filter((i) => !i.soon)
              .map((item) => {
                const ItemIcon = item.icon;
                return (
                  <DropdownMenuItem
                    key={item.id}
                    onSelect={() => {
                      onNavigate?.();
                      navigate(item.to);
                    }}
                  >
                    <ItemIcon />
                    <span className="flex-1 truncate">{item.label}</span>
                    {isNavItemActive(item, pathname) ? <Check className="text-primary-text" /> : null}
                  </DropdownMenuItem>
                );
              })}
            {ri < rows.length - 1 ? <DropdownMenuSeparator /> : null}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Favorites / Recently visited trigger row in the Level 1 drawer: same
 * flyout pattern as GroupFlyout, but each entry is two lines — the page's
 * own label, then the section/subgroup/group it actually lives in beneath
 * it in muted text (GCP-console style: "Linked account" over "Billing") —
 * needed here since favorited/recently-visited pages can come from any
 * group, unlike a GroupFlyout's own single, already-known group. */
function QuickAccessFlyout({
  label,
  icon: Icon,
  items,
  contextLabels,
  pathname,
  onNavigate,
}: {
  label: string;
  icon: LucideIcon;
  items: NavItem[];
  contextLabels: Map<string, string>;
  pathname: string;
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const hasActive = items.some((i) => isNavItemActive(i, pathname));
  if (items.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            "focus-ring flex h-9 w-full items-center gap-2 rounded-control px-3 text-left text-body-sm transition-colors",
            hasActive ? "bg-nav-active font-medium text-nav-text" : "text-nav-text hover:bg-nav-hover",
          )}
        >
          <Icon className={cn("size-4 shrink-0", hasActive ? "text-primary" : "text-nav-muted")} aria-hidden="true" />
          <span className="flex-1 truncate font-medium">{label}</span>
          <ChevronRight className="size-3.5 shrink-0 text-nav-muted" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="start" className="max-h-[70vh] w-64 overflow-y-auto">
        {items.map((item, i) => (
          <DropdownMenuItem
            key={`${item.id}-${i}`}
            onSelect={() => {
              onNavigate?.();
              navigate(item.to);
            }}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{item.label}</span>
              <span className="truncate text-caption text-subtle-foreground">{contextLabels.get(item.to) ?? ""}</span>
            </span>
            {isNavItemActive(item, pathname) ? <Check className="shrink-0 text-primary-text" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Small star button shown on a NavRow so it can be starred/unstarred without leaving the sidebar. */
function FavoriteToggle({ active, label, onToggle }: { active: boolean; label: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onToggle();
      }}
      aria-label={active ? `Remove ${label} from favorites` : `Add ${label} to favorites`}
      title={active ? "Remove from favorites" : "Add to favorites"}
      className={cn(
        "focus-ring ml-auto grid size-6 shrink-0 place-items-center rounded-control text-nav-muted hover:bg-nav-hover hover:text-nav-text",
        active ? "opacity-100 text-primary" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
      )}
    >
      <Star className={cn("size-3.5", active && "fill-current")} aria-hidden="true" />
    </button>
  );
}

function NavRow({
  item,
  active,
  collapsed,
  onNavigate,
  isFavorite,
  onToggleFavorite,
}: {
  item: NavItem;
  active: boolean;
  collapsed: boolean;
  onNavigate?: () => void;
  isFavorite?: boolean;
  onToggleFavorite?: (to: string) => void;
}) {
  const Icon = item.icon;
  if (item.soon) {
    return (
      <div
        aria-disabled="true"
        title={`${item.label} — coming soon`}
        className="flex h-9 cursor-not-allowed items-center gap-3 rounded-control px-3 text-body-sm text-nav-muted opacity-70"
      >
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        <span className="flex-1 truncate">{item.label}</span>
        <span className="rounded-full border border-nav-border px-1.5 py-px text-[10px] font-medium tracking-wide uppercase">Soon</span>
      </div>
    );
  }
  const link = (
    <Link
      to={item.to}
      onClick={onNavigate}
      aria-label={collapsed ? item.label : undefined}
      aria-current={active ? "page" : undefined}
      title={collapsed ? undefined : item.label}
      className={cn(
        "focus-ring group relative flex h-9 items-center gap-3 rounded-control px-3 text-body-sm no-underline transition-colors",
        collapsed && "justify-center px-0",
        active
          ? "bg-nav-active font-medium text-nav-text"
          : "text-nav-muted hover:bg-nav-hover hover:text-nav-text",
      )}
    >
      {active ? <span aria-hidden="true" className="absolute inset-y-2 left-0 w-[3px] rounded-r bg-primary" /> : null}
      <Icon className={cn("size-4 shrink-0", active && "text-primary")} aria-hidden="true" />
      {collapsed ? null : <span className="flex-1 truncate">{item.label}</span>}
      {!collapsed && onToggleFavorite ? (
        <FavoriteToggle active={!!isFavorite} label={item.label} onToggle={() => onToggleFavorite(item.to)} />
      ) : null}
    </Link>
  );
  return collapsed ? (
    <Tooltip content={item.label} side="right">
      {link}
    </Tooltip>
  ) : (
    link
  );
}

/** Renders a group's items in order, collapsing consecutive items that share
 * a `subgroup` into one independently-expandable block (first occurrence of
 * each subgroup id renders the whole block; later items with the same id are
 * skipped since they were already included). Items with no `subgroup` render
 * as plain rows, same as always. */
function renderItemsWithSubgroups({
  items,
  subgroups,
  pathname,
  onNavigate,
  isFavorite,
  onToggleFavorite,
  isSubgroupOpen,
  onToggleSubgroup,
}: {
  items: NavItem[];
  subgroups: NavSubgroup[];
  pathname: string;
  onNavigate?: () => void;
  isFavorite?: (to: string) => boolean;
  onToggleFavorite?: (to: string) => void;
  isSubgroupOpen?: (id: string) => boolean;
  onToggleSubgroup?: (id: string) => void;
}): ReactNode[] {
  const rendered = new Set<string>();
  return items
    .map((item) => {
      if (!item.subgroup) {
        return (
          <NavRow
            key={item.id}
            item={item}
            active={isNavItemActive(item, pathname)}
            collapsed={false}
            onNavigate={onNavigate}
            isFavorite={isFavorite?.(item.to)}
            onToggleFavorite={onToggleFavorite}
          />
        );
      }
      if (rendered.has(item.subgroup)) return null;
      rendered.add(item.subgroup);
      const subgroup = subgroups.find((s) => s.id === item.subgroup);
      if (!subgroup) return null;
      const subItems = items.filter((i) => i.subgroup === subgroup.id);
      const subOpen = isSubgroupOpen?.(subgroup.id) ?? false;
      const hasActive = subItems.some((i) => isNavItemActive(i, pathname));
      return (
        <div key={subgroup.id}>
          <button
            type="button"
            onClick={() => onToggleSubgroup?.(subgroup.id)}
            aria-expanded={subOpen}
            className={cn(
              "focus-ring flex h-8 w-full items-center gap-2 rounded-control px-3 text-caption font-semibold tracking-wider uppercase transition-colors",
              hasActive ? "text-nav-text" : "text-nav-muted hover:text-nav-text",
            )}
          >
            <span className="flex-1 truncate text-left">{subgroup.label}</span>
            <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !subOpen && "-rotate-90")} aria-hidden="true" />
          </button>
          {subOpen ? (
            <div className="mb-0.5 flex flex-col gap-0.5">
              {subItems.map((subItem) => (
                <NavRow
                  key={subItem.id}
                  item={subItem}
                  active={isNavItemActive(subItem, pathname)}
                  collapsed={false}
                  onNavigate={onNavigate}
                  isFavorite={isFavorite?.(subItem.to)}
                  onToggleFavorite={onToggleFavorite}
                />
              ))}
            </div>
          ) : null}
        </div>
      );
    })
    .filter((node): node is NonNullable<typeof node> => node !== null);
}

export function SidebarContent({
  groups,
  pathname,
  collapsed,
  onToggleCollapsed,
  isGroupOpen,
  onToggleGroup,
  tenantId,
  tenantName,
  logoUrl,
  projects,
  currentProjectId,
  user,
  onNavigate,
  favorites,
  isFavorite,
  onToggleFavorite,
  recents,
  isSectionOpen,
  onToggleSection,
  isSubgroupOpen,
  onToggleSubgroup,
  onLogout,
  scopedModule,
  onOpenDrawer,
  showQuickAccess = true,
  forceOpenGroups = false,
}: SidebarProps) {
  const navigate = useNavigate();
  const navId = useId();
  const currentProject = projects?.find((p) => p.id === currentProjectId);
  const workspaceLabel = tenantName ?? "Workspace";
  const tBase = tenantId ? `/tenants/${tenantId}` : "/";
  const { navRef, showTopShadow, showBottomShadow, isScrolling } = useSidebarNavScroll([groups, pathname]);

  // Resolve stored favorites (full `to`, #section included) back to their
  // NavItem for label/icon rendering, and recently-visited pathnames back to
  // their NavItem for the Level 1 drawer's "Recently visited" list (honest,
  // real navigation history — see useRecents — never fabricated entries).
  const byTarget = useMemo(() => navItemsByTarget(groups), [groups]);
  const byPath = useMemo(() => navItemsByPath(groups), [groups]);
  const contextLabels = useMemo(() => navItemContextLabels(groups), [groups]);
  const favoriteItems = useMemo(
    () =>
      (favorites ?? [])
        .slice()
        .reverse()
        .map((to) => byTarget.get(to))
        .filter((item): item is NavItem => !!item),
    [favorites, byTarget],
  );
  const recentItems = useMemo(
    () =>
      (recents ?? [])
        .map((path) => byPath.get(path))
        .filter((item): item is NavItem => !!item),
    [recents, byPath],
  );
  const hasQuick = showQuickAccess && (favoriteItems.length > 0 || recentItems.length > 0);

  return (
    <div data-ui className="flex h-full flex-col bg-nav text-nav-text">
      {/* Logo */}
      <div className={cn("flex h-16 shrink-0 items-center gap-2 px-4", collapsed && "justify-center px-0")}>
        <Link to="/" onClick={onNavigate} className="focus-ring flex min-w-0 items-center gap-2.5 rounded-control no-underline" aria-label="DevLauch home">
          {logoUrl ? (
            <img src={logoUrl} alt={workspaceLabel} className="h-8 max-w-[140px] object-contain" />
          ) : (
            <>
              <LogoMark className="size-8 shrink-0" />
              {collapsed ? null : (
                <span className="font-heading text-title-sm leading-tight font-semibold text-nav-text">
                  DevLauch
                  <span className="block text-caption font-normal text-nav-muted">Growth Engine</span>
                </span>
              )}
            </>
          )}
        </Link>
        {onToggleCollapsed && !collapsed ? (
          <Tooltip content="Collapse sidebar">
            <button
              type="button"
              onClick={onToggleCollapsed}
              aria-label="Collapse sidebar"
              aria-expanded={!collapsed}
              aria-controls={navId}
              className="focus-ring ml-auto grid size-7 place-items-center rounded-control text-nav-muted transition-colors hover:bg-nav-hover hover:text-nav-text"
            >
              <PanelLeftClose className="size-4" />
            </button>
          </Tooltip>
        ) : null}
      </div>

      {/* Workspace + project selector */}
      {tenantId ? (
        <div className={cn("px-3 pb-3", collapsed && "px-2")}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                title={collapsed ? `${workspaceLabel}${currentProject ? ` · ${currentProject.name}` : ""}` : undefined}
                className={cn(
                  "focus-ring flex w-full items-center gap-3 rounded-control border border-nav-border bg-nav-hover/60 p-2 text-left hover:bg-nav-hover",
                  collapsed && "justify-center p-1.5",
                )}
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-[6px] bg-primary font-heading text-body font-semibold text-primary-foreground">
                  {workspaceLabel[0]?.toUpperCase() ?? "W"}
                </span>
                {collapsed ? null : (
                  <>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body-sm font-semibold text-nav-text">{workspaceLabel}</span>
                      <span className="block truncate text-caption text-nav-muted">
                        {currentProject ? currentProject.name : projects && projects.length === 0 ? "No project yet" : "Select a project"}
                      </span>
                    </span>
                    <ChevronDown className="size-4 shrink-0 text-nav-muted" aria-hidden="true" />
                  </>
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side={collapsed ? "right" : "bottom"} className="w-64">
              <DropdownMenuLabel>Projects in {workspaceLabel}</DropdownMenuLabel>
              {projects === null ? (
                <DropdownMenuItem disabled>Loading projects…</DropdownMenuItem>
              ) : projects.length === 0 ? (
                <DropdownMenuItem disabled>No projects yet</DropdownMenuItem>
              ) : (
                projects.map((p) => (
                  <DropdownMenuItem
                    key={p.id}
                    onSelect={() => {
                      onNavigate?.();
                      navigate(`/tenants/${tenantId}/projects/${p.id}`);
                    }}
                  >
                    <FolderKanban />
                    <span className="flex-1 truncate">{p.name}</span>
                    {p.id === currentProjectId ? <Check className="text-primary-text" /> : null}
                  </DropdownMenuItem>
                ))
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  onNavigate?.();
                  navigate(tBase);
                }}
              >
                <Plus />
                New project
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : null}

      {/* Level 2 module header: only present on the contextual module sidebar
          (persistent desktop panel scoped to the active group), never on the
          Level 1 global drawer, which lists every group instead. */}
      {scopedModule ? (() => {
        const ModuleIcon = scopedModule.icon;
        return (
          <div className={cn("px-3 pb-2", collapsed && "px-2")}>
            {collapsed ? (
              <Tooltip content="All categories" side="right">
                <button
                  type="button"
                  onClick={onOpenDrawer}
                  aria-label="All categories"
                  className="focus-ring grid h-9 w-full place-items-center rounded-control text-nav-muted transition-colors hover:bg-nav-hover hover:text-nav-text"
                >
                  <LayoutGrid className="size-4" aria-hidden="true" />
                </button>
              </Tooltip>
            ) : (
              <button
                type="button"
                onClick={onOpenDrawer}
                aria-label="Back to all categories"
                title="Back to all categories"
                className="focus-ring flex h-9 w-full items-center gap-2 rounded-control px-2 text-left transition-colors hover:bg-nav-hover"
              >
                <ChevronLeft className="size-4 shrink-0 text-nav-muted" aria-hidden="true" />
                {ModuleIcon ? <ModuleIcon className="size-4 shrink-0 text-nav-muted" aria-hidden="true" /> : null}
                <span className="flex-1 truncate text-body-sm font-semibold text-nav-text">{scopedModule.label}</span>
              </button>
            )}
          </div>
        );
      })() : null}

      {/* Navigation — a persistent top border (on top of the on-scroll shadow
          below) keeps branding/workspace selection visually distinct from
          the scrollable nav at rest, not only once the user scrolls. */}
      <div className="relative min-h-0 flex-1 border-t border-nav-border">
        <div aria-hidden="true" className={cn("sidebar-nav-shadow sidebar-nav-shadow-top", showTopShadow && "is-visible")} />
        <nav
          id={navId}
          ref={navRef}
          aria-label="Main navigation"
          className={cn(
            "sidebar-nav-scroll h-full overflow-y-auto px-3 pb-4",
            collapsed && "px-2",
            isScrolling && "is-scrolling",
          )}
        >
        {/* Favorites + Recently visited: first thing in the scroll area,
            shown only in the Level 1 global drawer (showQuickAccess), never
            in the Level 2 module panel. Each is a flyout trigger (GCP-console
            style — e.g. hovering "Recently visited" opens a flyout) rather
            than expanding in place, since their entries can come from any
            group and each one needs its own two-line "page / where it lives"
            label — see QuickAccessFlyout. Recently visited (real tracked
            navigation history from useRecents, never fabricated) always
            shows when present. */}
        {!collapsed && hasQuick ? (
          <div className="mb-2 flex flex-col gap-0.5 border-b border-nav-border pb-2">
            <QuickAccessFlyout
              label="Favorites"
              icon={Star}
              items={favoriteItems}
              contextLabels={contextLabels}
              pathname={pathname}
              onNavigate={onNavigate}
            />
            <QuickAccessFlyout
              label="Recently visited"
              icon={Clock}
              items={recentItems}
              contextLabels={contextLabels}
              pathname={pathname}
              onNavigate={onNavigate}
            />
          </div>
        ) : null}
        {groups.map((group, gi) => {
          const open = collapsed || forceOpenGroups || isGroupOpen(group.id);
          const items = collapsed ? group.items.filter((i) => !i.soon) : group.items;
          // A group with exactly one destination and no sub-sections (Growth
          // Overview, Growth Journey) is a single main destination, not a
          // group — render it as one direct link instead of a
          // collapse/expand header hiding its only child behind an extra
          // click (the brief lists these alongside My Workspace/AI Center as
          // top-level destinations, not as collapsible categories).
          if (!group.sections && group.items.length === 1) {
            const [only] = group.items;
            return (
              <div key={group.id} className={cn(gi > 0 && "mt-1", collapsed && gi > 0 && "mt-2 border-t border-nav-border pt-2")}>
                <NavRow
                  item={only}
                  active={isNavItemActive(only, pathname)}
                  collapsed={collapsed}
                  onNavigate={onNavigate}
                  isFavorite={isFavorite?.(only.to)}
                  onToggleFavorite={onToggleFavorite}
                />
              </div>
            );
          }
          const GroupIcon = group.icon;
          // Level 1 (global drawer) only: a multi-item group is a flyout
          // trigger, not an inline accordion — matches GCP's own hamburger
          // menu (hover/click "Solutions" or "IAM & Admin" opens a flyout,
          // nothing expands in place). The Level 2 scoped panel
          // (`forceOpenGroups`) never reaches this branch — it always has
          // exactly one group, already fully expanded inline below.
          if (!collapsed && !forceOpenGroups) {
            return (
              <div key={group.id} className={gi > 0 ? "mt-1" : undefined}>
                <GroupFlyout group={group} pathname={pathname} onNavigate={onNavigate} />
              </div>
            );
          }
          return (
            <div key={group.id} className={cn(gi > 0 && "mt-1", collapsed && gi > 0 && "mt-2 border-t border-nav-border pt-2")}>
              {collapsed || forceOpenGroups ? null : (
                <button
                  type="button"
                  onClick={() => onToggleGroup(group.id)}
                  aria-expanded={open}
                  className="focus-ring flex h-8 w-full items-center gap-2 rounded-control px-3 text-caption font-semibold tracking-wider text-nav-muted uppercase hover:text-nav-text"
                >
                  {GroupIcon ? <GroupIcon className="size-3.5 shrink-0" aria-hidden="true" /> : null}
                  <span className="flex-1 truncate text-left">{group.label}</span>
                  <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !open && "-rotate-90")} aria-hidden="true" />
                </button>
              )}
              {collapsed && !group.sections && group.icon && items.length > 1 ? (
                <SectionRailMenu
                  section={{ id: group.id, label: group.label, icon: group.icon }}
                  items={group.items}
                  pathname={pathname}
                  onNavigate={onNavigate}
                />
              ) : open && group.sections && collapsed ? (
                <div className="flex flex-col gap-0.5">
                  {group.sections.map((section) => (
                    <SectionRailMenu
                      key={section.id}
                      section={section}
                      items={group.items.filter((i) => i.section === section.id)}
                      pathname={pathname}
                      onNavigate={onNavigate}
                    />
                  ))}
                </div>
              ) : open && group.sections ? (
                <div className="flex flex-col gap-0.5">
                  {group.sections.map((section) => {
                    const sectionItems = group.items.filter((i) => i.section === section.id);
                    const sectionOpen = isSectionOpen?.(section.id) ?? false;
                    const SectionIcon = section.icon;
                    const hasActive = sectionItems.some((i) => isNavItemActive(i, pathname));
                    const pageCount = sectionItems.filter((i) => !i.soon).length;
                    return (
                      <div key={section.id}>
                        <button
                          type="button"
                          onClick={() => onToggleSection?.(section.id)}
                          aria-expanded={sectionOpen}
                          className={cn(
                            "focus-ring flex h-9 w-full items-center gap-3 rounded-control px-3 text-left text-body-sm transition-colors",
                            hasActive && !sectionOpen
                              ? "bg-nav-active font-medium text-nav-text"
                              : "text-nav-text hover:bg-nav-hover",
                          )}
                        >
                          <SectionIcon className={cn("size-4 shrink-0", hasActive ? "text-primary" : "text-nav-muted")} aria-hidden="true" />
                          <span className="flex-1 truncate font-medium" title={section.label}>{section.label}</span>
                          <span className="grid h-4 min-w-4 shrink-0 place-items-center rounded-full bg-nav-hover px-1 text-[10px] font-medium text-nav-muted tabular-nums">
                            {pageCount}
                          </span>
                          <ChevronDown className={cn("size-3.5 shrink-0 text-nav-muted transition-transform", !sectionOpen && "-rotate-90")} aria-hidden="true" />
                        </button>
                        {sectionOpen ? (
                          <div className="mt-0.5 mb-1 ml-[1.15rem] flex flex-col gap-0.5 border-l border-nav-border pl-2">
                            {sectionItems.map((item) => (
                              <NavRow
                                key={item.id}
                                item={item}
                                active={isNavItemActive(item, pathname)}
                                collapsed={false}
                                onNavigate={onNavigate}
                                isFavorite={isFavorite?.(item.to)}
                                onToggleFavorite={onToggleFavorite}
                              />
                            ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : open ? (
                <div className="flex flex-col gap-0.5">
                  {group.subgroups && !collapsed
                    ? renderItemsWithSubgroups({
                        items,
                        subgroups: group.subgroups,
                        pathname,
                        onNavigate,
                        isFavorite,
                        onToggleFavorite,
                        isSubgroupOpen,
                        onToggleSubgroup,
                      })
                    : items.map((item) => (
                        <NavRow
                          key={item.id}
                          item={item}
                          active={isNavItemActive(item, pathname)}
                          collapsed={collapsed}
                          onNavigate={onNavigate}
                          isFavorite={isFavorite?.(item.to)}
                          onToggleFavorite={onToggleFavorite}
                        />
                      ))}
                </div>
              ) : null}
            </div>
          );
        })}
        </nav>
        <div aria-hidden="true" className={cn("sidebar-nav-shadow sidebar-nav-shadow-bottom", showBottomShadow && "is-visible")} />
      </div>

      {/* User + settings */}
      <div className={cn("shrink-0 border-t border-nav-border p-3", collapsed && "flex flex-col items-center gap-2 px-2")}>
        {collapsed && onToggleCollapsed ? (
          <Tooltip content="Expand sidebar" side="right">
            <button
              type="button"
              onClick={onToggleCollapsed}
              aria-label="Expand sidebar"
              aria-expanded={!collapsed}
              aria-controls={navId}
              className="focus-ring grid size-9 place-items-center rounded-control text-nav-muted transition-colors hover:bg-nav-hover hover:text-nav-text"
            >
              <PanelLeftOpen className="size-4" />
            </button>
          </Tooltip>
        ) : null}
        {user ? (
          <div className={cn("flex items-center gap-3", collapsed && "justify-center")}>
            <span
              title={collapsed ? (user.fullName ?? user.email) : undefined}
              className="grid size-9 shrink-0 place-items-center rounded-full bg-nav-hover text-body-sm font-semibold text-nav-text"
            >
              {initialsFor(user.fullName, user.email)}
            </span>
            {collapsed ? null : (
              <>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body-sm font-medium text-nav-text">{user.fullName ?? user.email}</span>
                  {user.fullName ? <span className="block truncate text-caption text-nav-muted">{user.email}</span> : null}
                </span>
                {tenantId ? (
                  <Link
                    to={`${tBase}/branding`}
                    onClick={onNavigate}
                    aria-label="Workspace settings"
                    title="Workspace settings"
                    className="focus-ring grid size-8 place-items-center rounded-control text-nav-muted hover:bg-nav-hover hover:text-nav-text"
                  >
                    <Settings className="size-4" />
                  </Link>
                ) : null}
                {onLogout ? (
                  <button
                    type="button"
                    onClick={onLogout}
                    aria-label="Sign out"
                    title="Sign out"
                    className="focus-ring grid size-8 shrink-0 place-items-center rounded-control text-nav-muted hover:bg-nav-hover hover:text-nav-text"
                  >
                    <LogOut className="size-4" />
                  </button>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
