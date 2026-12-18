import { useEffect, useMemo, useRef, useState } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useNavigate } from "react-router-dom";
import { Building2, CornerDownLeft, FileText, Loader2, Search, Send, Users, type LucideIcon } from "lucide-react";
import { api } from "../../api/client";
import type { Campaign, Company, GeneratedReport, Lead } from "../../api/types";
import { DialogOverlay } from "../../ui/Dialog";
import { cn } from "../../ui/cn";
import { searchNav, type NavGroup } from "./navConfig";
import { RECORD_CATEGORY_LABEL, searchRecords, type PaletteRecords, type RecordCategory } from "./paletteSearch";

/**
 * Ctrl+K / Cmd+K search. Pages and settings come from the menu; leads,
 * companies, campaigns and reports come from the project's existing list
 * endpoints (read-only GETs, loaded when the palette opens). Results are
 * grouped by category and fully keyboard-navigable.
 */

const RECORD_ICON: Record<RecordCategory, LucideIcon> = {
  leads: Users,
  companies: Building2,
  campaigns: Send,
  reports: FileText,
};

interface Row {
  key: string;
  category: string;
  label: string;
  detail: string;
  icon: LucideIcon;
  to: string;
}

type LoadState = "idle" | "loading" | "done";

export function CommandPalette({
  open,
  onOpenChange,
  groups,
  tenantId,
  projectId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: NavGroup[];
  tenantId?: string;
  projectId?: string;
}) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [records, setRecords] = useState<PaletteRecords>({});
  const [loadState, setLoadState] = useState<LoadState>("idle");
  const [failed, setFailed] = useState<string[]>([]);
  const loadedFor = useRef<{ key: string; at: number } | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const projectBase = tenantId && projectId ? `/tenants/${tenantId}/projects/${projectId}` : null;

  useEffect(() => {
    if (open) {
      setQuery("");
      setIndex(0);
    }
  }, [open]);
  useEffect(() => setIndex(0), [query]);

  // Load searchable records when opened (reused for a minute per project).
  useEffect(() => {
    if (!open || !projectBase) return;
    const fresh = loadedFor.current && loadedFor.current.key === projectBase && Date.now() - loadedFor.current.at < 60_000;
    if (fresh) return;
    let cancelled = false;
    setLoadState("loading");
    const sources: [RecordCategory, Promise<unknown>][] = [
      ["leads", api.get<{ leads: Lead[] }>(`${projectBase}/leads`).then((r) => r.leads)],
      ["companies", api.get<{ companies: Company[] }>(`${projectBase}/companies`).then((r) => r.companies)],
      ["campaigns", api.get<{ campaigns: Campaign[] }>(`${projectBase}/campaigns`).then((r) => r.campaigns)],
      ["reports", api.get<{ reports: GeneratedReport[] }>(`${projectBase}/reports`).then((r) => r.reports)],
    ];
    Promise.allSettled(sources.map(([, p]) => p)).then((results) => {
      if (cancelled) return;
      const next: PaletteRecords = {};
      const bad: string[] = [];
      results.forEach((res, i) => {
        const cat = sources[i]![0];
        if (res.status === "fulfilled" && Array.isArray(res.value)) (next as Record<string, unknown>)[cat] = res.value;
        else bad.push(RECORD_CATEGORY_LABEL[cat]);
      });
      setRecords(next);
      setFailed(bad);
      setLoadState("done");
      loadedFor.current = { key: projectBase, at: Date.now() };
    });
    return () => {
      cancelled = true;
    };
  }, [open, projectBase]);

  const rows = useMemo<Row[]>(() => {
    const pages = searchNav(groups, query);
    const pageRows: Row[] = pages.map(({ item, group }) => ({
      key: `page-${group.id}-${item.id}`,
      category: group.id === "settings" ? "Settings" : "Pages",
      label: item.label,
      detail: group.id === "settings" ? "" : (group.sections?.find((s) => s.id === item.section)?.label ?? group.label),
      icon: item.icon,
      to: item.to,
    }));
    // Keep pages before settings so categories stay contiguous.
    pageRows.sort((a, b) => Number(a.category === "Settings") - Number(b.category === "Settings"));
    const recordRows: Row[] = projectBase
      ? searchRecords(records, query, projectBase).map((h) => ({
          key: `${h.category}-${h.id}`,
          category: RECORD_CATEGORY_LABEL[h.category],
          label: h.label,
          detail: h.detail,
          icon: RECORD_ICON[h.category],
          to: h.to,
        }))
      : [];
    return [...pageRows.slice(0, query.trim() ? 8 : 40), ...recordRows];
  }, [groups, query, records, projectBase]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  function go(i: number) {
    const row = rows[i];
    if (!row) return;
    onOpenChange(false);
    navigate(row.to);
  }

  const searchingRecords = query.trim().length >= 2 && !!projectBase;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogOverlay />
        <DialogPrimitive.Content
          data-ui
          aria-describedby={undefined}
          className="fixed top-[12vh] left-1/2 z-50 w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 overflow-hidden rounded-card border border-border bg-surface font-sans shadow-overlay"
        >
          <DialogPrimitive.Title className="sr-only">Search DevLauch</DialogPrimitive.Title>
          <div className="flex items-center gap-3 border-b border-border px-4">
            <Search className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setIndex((i) => Math.min(i + 1, rows.length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setIndex((i) => Math.max(i - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  go(index);
                }
              }}
              placeholder={projectBase ? "Search pages, leads, companies, campaigns…" : "Search pages and settings…"}
              aria-label="Search"
              role="combobox"
              aria-expanded="true"
              aria-controls="command-palette-results"
              aria-activedescendant={rows[index] ? `cp-row-${index}` : undefined}
              className="h-12 w-full border-0 bg-transparent text-body text-foreground outline-none placeholder:text-subtle-foreground"
            />
            {loadState === "loading" && searchingRecords ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-subtle-foreground" aria-label="Loading records" />
            ) : null}
            <kbd className="rounded-[4px] border border-border px-1.5 py-0.5 text-caption text-subtle-foreground">Esc</kbd>
          </div>
          <ul ref={listRef} id="command-palette-results" role="listbox" aria-label="Results" className="max-h-[55vh] overflow-y-auto p-2">
            {rows.length === 0 ? (
              <li className="px-3 py-6 text-center text-body text-muted-foreground">
                {loadState === "loading" && searchingRecords ? "Searching…" : `Nothing matches “${query}”.`}
              </li>
            ) : (
              rows.map((row, i) => {
                const Icon = row.icon;
                const header = i === 0 || rows[i - 1]?.category !== row.category;
                return (
                  <li key={row.key} role="presentation">
                    {header ? (
                      <div className={cn("px-3 pt-2 pb-1 text-[11px] font-semibold tracking-wider text-subtle-foreground uppercase", i > 0 && "mt-1 border-t border-border pt-3")}>
                        {row.category}
                      </div>
                    ) : null}
                    <button
                      type="button"
                      id={`cp-row-${i}`}
                      data-index={i}
                      role="option"
                      aria-selected={i === index}
                      onMouseMove={() => setIndex(i)}
                      onClick={() => go(i)}
                      className={cn(
                        "flex w-full items-center gap-3 rounded-control px-3 py-2 text-left text-body text-foreground",
                        i === index && "bg-surface-sunken",
                      )}
                    >
                      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{row.label}</span>
                      {row.detail ? <span className="max-w-[45%] truncate text-caption text-subtle-foreground">{row.detail}</span> : null}
                      {i === index ? <CornerDownLeft className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" /> : null}
                    </button>
                  </li>
                );
              })
            )}
          </ul>
          {searchingRecords && loadState === "done" && failed.length > 0 ? (
            <p className="border-t border-border px-4 py-2 text-caption text-muted-foreground">
              Couldn’t search {failed.join(", ").toLowerCase()} right now. Pages are still searchable.
            </p>
          ) : null}
          {!projectBase ? (
            <p className="border-t border-border px-4 py-2 text-caption text-muted-foreground">Open a project to also search its leads, companies and campaigns.</p>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
