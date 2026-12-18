import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  Bell,
  BookOpen,
  Compass,
  FlaskConical,
  FolderPlus,
  Info,
  Keyboard,
  LogOut,
  Menu,
  MessageSquareText,
  MousePointerClick,
  Palette,
  CreditCard,
  Plus,
  Rocket,
  Search,
  Send,
  Sparkle,
  UserRound,
  Users,
  Workflow,
  X,
} from "lucide-react";
import { useAuth } from "../auth/AuthContext";
import { LogoMark } from "./brand/GrowthGraphics";
import { NotificationBell, type NotificationBellHandle } from "./NotificationBell";
import { api, ApiError } from "../api/client";
import type { Project, Tenant } from "../api/types";
import { applyBrandToDocument, brandCssVars } from "../lib/theme";
import { Breadcrumbs } from "../ui/Breadcrumbs";
import { Button } from "../ui/Button";
import { DialogOverlay } from "../ui/Dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/DropdownMenu";
import { cn } from "../ui/cn";
import { TooltipProvider } from "../ui/Tooltip";
import { SidebarContent, initialsFor } from "./shell/AppSidebar";
import { CommandPalette } from "./shell/CommandPalette";
import { activeGroupId, activeSectionId, activeSubgroupId, buildNavGroups } from "./shell/navConfig";
import { useFavorites } from "./shell/useFavorites";
import { useRecents } from "./shell/useRecents";
import { topFrequent, useVisitCounts } from "./shell/useVisitCounts";

const SIDEBAR_COLLAPSED_KEY = "devlaunch.sidebarCollapsed";
const NAV_OPEN_GROUP_KEY = "devlauch.navOpenGroup";
const NAV_OPEN_SECTION_KEY = "devlauch.navOpenSection";
/** AI Center sub-groups (Automation / Optimization & Insights): any number
 * open at once, unlike the single-open accordion above — stored as an array
 * of open subgroup ids. Collapsed by default (empty array). */
const NAV_OPEN_SUBGROUPS_KEY = "devlauch.navOpenSubgroups";
const NAV_QUICK_OPEN_KEY = "devlauch.navQuickOpen";
const lastProjectKey = (tenantId: string) => `devlauch.lastProject.${tenantId}`;
/** Scopes favorites/recents per workspace + signed-in user, same shape as lastProjectKey above. */
const sidebarScopeKey = (tenantId: string | undefined, userId: string | undefined) =>
  `${tenantId ?? "no-tenant"}.${userId ?? "anon"}`;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage blocked: the preference just isn't remembered
  }
}

export interface LayoutProps {
  children: ReactNode;
  crumbs?: { label: string; to?: string }[];
  /** Workspace (organization) name; falls back to the name loaded by the shell. */
  tenantName?: string;
  /** Project name (kept for existing callers; the sidebar shows the loaded project list). */
  projectName?: string;
  /** Kept for existing callers. */
  hasLeads?: boolean;
  /**
   * Optional horizontal tab strip rendered full-width between the header and
   * the page content — used by consolidated workspaces (e.g. Acquisition)
   * whose "tabs" are real routes rendered by separate page components, each
   * independently wrapped in its own <Layout>. Passing the same strip (see
   * components/page/WorkspaceTabs.tsx) from every page in a workspace keeps
   * real browser navigation (back/forward, refresh, bookmarks) working for
   * each tab, rather than merging them into one component with client-side
   * tab state.
   */
  secondaryNav?: ReactNode;
}

const iconBtn =
  "focus-ring grid size-9 place-items-center rounded-control text-muted-foreground hover:bg-surface-sunken hover:text-foreground";

export function Layout({ children, crumbs, tenantName, secondaryNav }: LayoutProps) {
  // Accepted for backward compatibility with every page still passing it,
  // but intentionally not rendered — see the comment above <main> below.
  void secondaryNav;
  const { user, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const { tenantId, projectId } = useParams<{ tenantId?: string; projectId?: string }>();

  // Level 1: the full workspace menu, hidden by default at every width,
  // opened by the header hamburger as a slide-over overlay, and closed again
  // after navigating (see the effect below) — GCP-console-style.
  const [navOpen, setNavOpen] = useState(false);
  // Level 2: a persistent panel scoped to just the current module (desktop
  // only — mobile/tablet rely on the Level 1 overlay alone, same as GCP's
  // own per-product nav never appearing on narrow screens), collapsible to
  // an icon-only rail.
  const [collapsed, setCollapsed] = useState(() => readJson<number>(SIDEBAR_COLLAPSED_KEY, 0) === 1);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // One menu group and one My Workspace section open at a time (accordion), remembered across reloads.
  const [openGroup, setOpenGroup] = useState<string | null>(() => readJson<string | null>(NAV_OPEN_GROUP_KEY, "growth-journey"));
  const [openSection, setOpenSection] = useState<string | null>(() => readJson<string | null>(NAV_OPEN_SECTION_KEY, null));
  const [openSubgroups, setOpenSubgroups] = useState<string[]>(() => readJson<string[]>(NAV_OPEN_SUBGROUPS_KEY, []));
  const [quickOpen, setQuickOpen] = useState(() => readJson<number>(NAV_QUICK_OPEN_KEY, 1) === 1);
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const notificationBellRef = useRef<NotificationBellHandle>(null);

  // Workspace details (name + white-label brand) and its projects, for the
  // sidebar. Both are non-fatal: the page itself still renders if they fail.
  useEffect(() => {
    let cancelled = false;
    setTenant(null);
    setProjects(null);
    if (!tenantId) return;
    api
      .get<{ tenant: Tenant }>(`/tenants/${tenantId}`)
      .then((res) => !cancelled && setTenant(res.tenant))
      .catch((err) => {
        if (!(err instanceof ApiError)) throw err;
      });
    api
      .get<{ projects: Project[] }>(`/tenants/${tenantId}/projects`)
      .then((res) => !cancelled && setProjects(res.projects))
      .catch((err) => {
        if (!cancelled) setProjects([]);
        if (!(err instanceof ApiError)) throw err;
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId]);

  // Remember the last project per workspace so workspace-level pages still
  // show the full project menu.
  useEffect(() => {
    if (tenantId && projectId) write(lastProjectKey(tenantId), projectId);
  }, [tenantId, projectId]);

  const navProjectId = useMemo(() => {
    if (projectId) return projectId;
    if (!tenantId || !projects || projects.length === 0) return undefined;
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(lastProjectKey(tenantId));
    } catch {
      stored = null;
    }
    return projects.find((p) => p.id === stored)?.id ?? projects[0]?.id;
  }, [projectId, tenantId, projects]);

  const groups = useMemo(() => buildNavGroups(tenantId, navProjectId), [tenantId, navProjectId]);
  const activeGroup = activeGroupId(groups, location.pathname);
  const activeSection = activeSectionId(groups, location.pathname);
  const activeSubgroup = activeSubgroupId(groups, location.pathname);

  // Navigating to a page opens its group/section so the current page is always visible.
  useEffect(() => {
    if (!activeGroup) return;
    setOpenGroup(activeGroup);
    write(NAV_OPEN_GROUP_KEY, JSON.stringify(activeGroup));
  }, [activeGroup]);
  useEffect(() => {
    if (!activeSection) return;
    setOpenSection(activeSection);
    write(NAV_OPEN_SECTION_KEY, JSON.stringify(activeSection));
  }, [activeSection]);
  // Same auto-expand as above, but additive (subgroups don't close each
  // other out) — navigating into Automation never collapses an
  // already-open Optimization & Insights block.
  useEffect(() => {
    if (!activeSubgroup) return;
    setOpenSubgroups((prev) => {
      if (prev.includes(activeSubgroup)) return prev;
      const next = [...prev, activeSubgroup];
      write(NAV_OPEN_SUBGROUPS_KEY, JSON.stringify(next));
      return next;
    });
  }, [activeSubgroup]);

  // Favorites + recently-visited, scoped per workspace/user so switching
  // tenants or accounts doesn't leak another tenant's starred pages.
  const scopeKey = useMemo(() => sidebarScopeKey(tenantId, user?.id), [tenantId, user?.id]);
  const { favorites, isFavorite, toggleFavorite } = useFavorites(scopeKey);
  const { recents } = useRecents(scopeKey, location.pathname);
  const visitCounts = useVisitCounts(scopeKey, location.pathname);
  const frequent = useMemo(() => topFrequent(visitCounts, [], 8), [visitCounts]);
  const pBase = tenantId && navProjectId ? `/tenants/${tenantId}/projects/${navProjectId}` : null;
  const tBase = tenantId ? `/tenants/${tenantId}` : null;

  // Workspace brand color: on the shell, and on <html> so dialogs, menus and
  // toasts (rendered outside the shell) match too.
  const themeVars = brandCssVars(tenant?.primary_color);
  useEffect(() => {
    applyBrandToDocument(themeVars);
    return () => applyBrandToDocument(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenant?.primary_color]);

  // Dispatch a resize event once the Level 2 panel's width transition
  // finishes, so recharts ResponsiveContainer charts re-fit to the new
  // content width.
  useEffect(() => {
    const timer = setTimeout(() => window.dispatchEvent(new Event("resize")), 210);
    return () => clearTimeout(timer);
  }, [collapsed]);

  function toggleCollapsed() {
    setCollapsed((prev) => {
      write(SIDEBAR_COLLAPSED_KEY, prev ? "0" : "1");
      return !prev;
    });
  }

  // Close the nav overlay on navigation; scroll to #section links once the page has rendered it.
  useEffect(() => {
    setNavOpen(false);
    if (!location.hash) return;
    const id = decodeURIComponent(location.hash.slice(1));
    let tries = 0;
    const timer = setInterval(() => {
      const el = document.getElementById(id);
      if (el || ++tries > 20) {
        clearInterval(timer);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }, 150);
    return () => clearInterval(timer);
  }, [location.pathname, location.hash]);

  // Ctrl+K / Cmd+K opens page search.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const isGroupOpen = useCallback((id: string) => openGroup === id, [openGroup]);
  const toggleGroup = useCallback((id: string) => {
    setOpenGroup((prev) => {
      const next = prev === id ? null : id;
      write(NAV_OPEN_GROUP_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  const isSectionOpen = useCallback((id: string) => openSection === id, [openSection]);
  const toggleSection = useCallback((id: string) => {
    setOpenSection((prev) => {
      const next = prev === id ? null : id;
      write(NAV_OPEN_SECTION_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  const isSubgroupOpen = useCallback((id: string) => openSubgroups.includes(id), [openSubgroups]);
  const toggleSubgroup = useCallback((id: string) => {
    setOpenSubgroups((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      write(NAV_OPEN_SUBGROUPS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  const toggleQuick = useCallback(() => {
    setQuickOpen((prev) => {
      write(NAV_QUICK_OPEN_KEY, prev ? "0" : "1");
      return !prev;
    });
  }, []);

  const workspaceName = tenantName ?? tenant?.name;
  // Level 1 (global drawer): every group.
  const sidebarProps = {
    groups,
    pathname: location.pathname,
    isGroupOpen,
    onToggleGroup: toggleGroup,
    tenantId,
    tenantName: workspaceName,
    logoUrl: tenant?.logo_url ?? null,
    projects,
    currentProjectId: navProjectId,
    user,
    favorites,
    isFavorite,
    onToggleFavorite: toggleFavorite,
    recents,
    frequent,
    quickOpen,
    onToggleQuick: toggleQuick,
    isSectionOpen,
    onToggleSection: toggleSection,
    isSubgroupOpen,
    onToggleSubgroup: toggleSubgroup,
    onLogout: logout,
  };

  // Level 2 (GCP-console-style scoped module panel): a persistent desktop
  // panel narrowed to only the active group, with a header naming it and a
  // control that opens the Level 1 drawer to switch modules — only shown
  // once there's an actual module to scope to (a matched, multi-item group;
  // single-item groups like Growth Overview are standalone destinations, not
  // modules, so there's nothing meaningful to show a scoped panel for).
  const scopedGroups = useMemo(
    () => groups.filter((g) => g.id === activeGroup),
    [groups, activeGroup],
  );
  const scopedGroup = scopedGroups[0];
  const showScopedPanel = (scopedGroup?.items.length ?? 0) > 1;
  const scopedModule = scopedGroup ? { label: scopedGroup.label, icon: scopedGroup.icon } : undefined;
  const moduleSidebarProps = {
    ...sidebarProps,
    groups: scopedGroups,
    scopedModule,
    onOpenDrawer: () => setNavOpen(true),
    showQuickAccess: false,
    forceOpenGroups: true,
  };

  const quickCreate = [
    pBase && { label: "Find new leads", hint: "Lead Discovery", icon: Compass, to: `${pBase}/discovery` },
    pBase && { label: "Campaign", hint: "Campaigns", icon: Send, to: `${pBase}/campaigns` },
    pBase && { label: "Landing page", hint: "Landing Pages", icon: MousePointerClick, to: `${pBase}/landing-pages` },
    pBase && { label: "Workflow", hint: "Workflow Automation", icon: Workflow, to: `${pBase}/workflow-automation` },
    pBase && { label: "Experiment", hint: "Growth Experiments", icon: FlaskConical, to: `${pBase}/growth-experiments` },
    tBase && { label: "Project", hint: "Command Center", icon: FolderPlus, to: tBase },
  ].filter(Boolean) as { label: string; hint: string; icon: typeof Compass; to: string }[];

  return (
    <TooltipProvider delayDuration={300}>
    <div className="flex min-h-dvh bg-background" style={themeVars as CSSProperties | undefined}>
      {/* GCP-console-style nav: no persistent panel at any width — hidden by
          default, opened by the one header hamburger as a slide-over
          overlay, and closed again after navigating (see the effect above). */}
      <DialogPrimitive.Root open={navOpen} onOpenChange={setNavOpen}>
        <DialogPrimitive.Portal>
          <DialogOverlay />
          <DialogPrimitive.Content
            data-ui
            aria-describedby={undefined}
            className="fixed inset-y-0 left-0 z-50 w-[304px] max-w-[85vw] shadow-overlay"
            onOpenAutoFocus={(e) => {
              // Radix's default autofocus lands on the first focusable
              // descendant inside, which can be wrapped in a Tooltip whose own
              // Escape handler would otherwise consume the first Escape
              // keypress before it reaches the dialog. Focus the dialog
              // surface itself instead: still keyboard-reachable, and Escape
              // closes it on the first press.
              e.preventDefault();
              (e.target as HTMLElement)?.focus();
            }}
          >
            <DialogPrimitive.Title className="sr-only">Menu</DialogPrimitive.Title>
            <SidebarContent {...sidebarProps} collapsed={false} onNavigate={() => setNavOpen(false)} />
            <DialogPrimitive.Close
              aria-label="Close menu"
              className="focus-ring absolute top-4 right-3 grid size-8 place-items-center rounded-control text-nav-muted hover:bg-nav-hover hover:text-nav-text"
            >
              <X className="size-4" />
            </DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      {/* Level 2: persistent scoped module panel (desktop only) — appears
          once there's an actual module to scope to (see showScopedPanel
          above); hidden on the overview/home pages, same as GCP shows no
          per-product nav until you're inside a product. Collapsible to an
          icon-only rail; the header's "back" control re-opens the Level 1
          drawer to switch modules entirely. */}
      {showScopedPanel ? (
        <aside
          className={cn(
            "sticky top-0 hidden h-dvh shrink-0 transition-[width] duration-200 md:block",
            collapsed ? "w-[76px]" : "w-[260px]",
          )}
        >
          <SidebarContent {...moduleSidebarProps} collapsed={collapsed} onToggleCollapsed={toggleCollapsed} />
        </aside>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        <header
          data-ui
          className="sticky top-0 z-30 flex h-16 shrink-0 items-center gap-3 border-b border-border bg-surface/90 px-4 font-sans backdrop-blur md:px-6"
        >
          <button
            type="button"
            className={cn(iconBtn, "size-11")}
            aria-label="Open menu"
            onClick={() => setNavOpen(true)}
          >
            <Menu className="size-5" />
          </button>
          <LogoMark className="size-8 shrink-0" />

          <div className="hidden min-w-0 flex-1 md:block">
            {crumbs && crumbs.length > 0 ? <Breadcrumbs items={crumbs} collapse /> : null}
          </div>
          <div className="flex-1 md:hidden" />

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="focus-ring hidden h-9 w-52 items-center gap-2 rounded-control border border-border bg-surface-muted px-3 text-body-sm text-subtle-foreground hover:border-border-strong sm:flex xl:w-80"
          >
            <Search className="size-4" aria-hidden="true" />
            <span className="flex-1 truncate whitespace-nowrap text-left">Search…</span>
            <kbd className="hidden whitespace-nowrap rounded-[4px] border border-border bg-surface px-1.5 text-caption xl:inline">Ctrl K</kbd>
          </button>
          <button type="button" className={cn(iconBtn, "sm:hidden")} aria-label="Search" onClick={() => setPaletteOpen(true)}>
            <Search className="size-5" />
          </button>

          <div className="flex items-center gap-1">
            {pBase ? (
              <Button asChild variant="secondary" size="sm" className="hidden md:inline-flex">
                <Link to={`${pBase}/marketing-intelligence`} className="no-underline" aria-label="Ask DevLauch" title="Ask DevLauch">
                  <MessageSquareText className="text-primary-text" />
                  <span className="hidden xl:inline">Ask DevLauch</span>
                </Link>
              </Button>
            ) : null}

            {quickCreate.length > 0 ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" className="ml-1" aria-label="Create">
                    <Plus />
                    <span className="hidden sm:inline">Create</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72">
                  <DropdownMenuLabel>Create new</DropdownMenuLabel>
                  {quickCreate.map((q) => (
                    <DropdownMenuItem key={q.label} onSelect={() => navigate(q.to)}>
                      <q.icon />
                      <span className="flex-1">{q.label}</span>
                      <span className="whitespace-nowrap text-caption text-subtle-foreground">{q.hint}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}

            {tenantId ? <NotificationBell ref={notificationBellRef} tenantId={tenantId} /> : null}

            {user ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="Account menu"
                    title={user.fullName ?? user.email}
                    className="focus-ring ml-1 grid size-9 place-items-center rounded-full bg-sidebar text-body-sm font-semibold text-sidebar-text"
                  >
                    {initialsFor(user.fullName, user.email)}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72">
                  <DropdownMenuLabel>
                    <span className="block truncate text-body-sm font-medium text-foreground">{user.fullName ?? "Signed in"}</span>
                    <span className="block truncate text-caption font-normal text-muted-foreground">{user.email}</span>
                    {workspaceName ? (
                      <span className="block truncate text-caption font-normal text-subtle-foreground">{workspaceName}</span>
                    ) : null}
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />

                  <DropdownMenuLabel className="text-caption font-semibold tracking-wider text-subtle-foreground uppercase">
                    Account
                  </DropdownMenuLabel>
                  {tBase ? (
                    <DropdownMenuItem onSelect={() => navigate(`${tBase}/my-profile`)}>
                      <UserRound />
                      My Profile
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem onSelect={() => notificationBellRef.current?.open()}>
                    <Bell />
                    Notifications
                  </DropdownMenuItem>

                  {tBase ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuLabel className="text-caption font-semibold tracking-wider text-subtle-foreground uppercase">
                        Workspace
                      </DropdownMenuLabel>
                      <DropdownMenuItem onSelect={() => navigate(`${tBase}/team`)}>
                        <Users />
                        Team & Members
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => navigate(`${tBase}/billing`)}>
                        <CreditCard />
                        Plans & Billing
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => navigate(`${tBase}/branding`)}>
                        <Palette />
                        Branding & Profile
                      </DropdownMenuItem>
                    </>
                  ) : null}

                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-caption font-semibold tracking-wider text-subtle-foreground uppercase">
                    Help & information
                  </DropdownMenuLabel>
                  <DropdownMenuItem onSelect={() => setPaletteOpen(true)}>
                    <Keyboard />
                    <span className="flex-1">Search</span>
                    <kbd className="text-caption text-subtle-foreground">Ctrl K</kbd>
                  </DropdownMenuItem>
                  {pBase ? (
                    <>
                      <DropdownMenuItem onSelect={() => navigate(`${pBase}/onboarding`)}>
                        <Rocket />
                        Project setup guide
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => navigate(`${pBase}/sending-setup`)}>
                        <BookOpen />
                        How sending works
                      </DropdownMenuItem>
                    </>
                  ) : null}
                  {tBase ? (
                    <>
                      <DropdownMenuItem onSelect={() => navigate(`${tBase}/whats-new`)}>
                        <Sparkle />
                        What's New
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => navigate(`${tBase}/about`)}>
                        <Info />
                        About DevLauch
                      </DropdownMenuItem>
                    </>
                  ) : null}

                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={logout}>
                    <LogOut />
                    Sign out
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        </header>

        {/* secondaryNav intentionally not rendered: the sidebar's own My
            Workspace sections already cover this per-page tab bar's links,
            so showing both was redundant (user feedback). Pages still pass
            it in — see each page's `secondaryNav={<WorkspaceTabs .../>}`
            call — so this can be restored by rendering {secondaryNav} again
            if that changes. */}
        <main className="content">{children}</main>
      </div>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} groups={groups} tenantId={tenantId} projectId={navProjectId} />
    </div>
    </TooltipProvider>
  );
}
