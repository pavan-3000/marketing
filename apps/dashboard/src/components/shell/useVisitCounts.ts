import { useEffect, useMemo, useState } from "react";

/**
 * How often each nav path was opened, so the sidebar can show a short
 * "Frequently used" list. Counts live in localStorage per workspace/user;
 * nothing is sent to the server.
 */

export interface VisitStat {
  n: number;
  /** Last visit, ms since epoch. */
  t: number;
}

export type VisitCounts = Record<string, VisitStat>;

const MAX_TRACKED = 40;

export function visitCountsStorageKey(scopeKey: string): string {
  return `devlauch.visitCounts.${scopeKey}`;
}

function read(scopeKey: string): VisitCounts {
  try {
    const raw = localStorage.getItem(visitCountsStorageKey(scopeKey));
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: VisitCounts = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const s = v as Partial<VisitStat> | null;
      if (s && typeof s.n === "number" && typeof s.t === "number") out[k] = { n: s.n, t: s.t };
    }
    return out;
  } catch {
    return {};
  }
}

/** Pure: count one visit, keeping at most `max` paths (least used, then oldest, dropped first). */
export function addVisit(counts: VisitCounts, path: string, now: number, max = MAX_TRACKED): VisitCounts {
  const prev = counts[path];
  const next: VisitCounts = { ...counts, [path]: { n: (prev?.n ?? 0) + 1, t: now } };
  const keys = Object.keys(next);
  if (keys.length <= max) return next;
  const drop = keys
    .filter((k) => k !== path)
    .sort((a, b) => (next[a]!.n - next[b]!.n) || (next[a]!.t - next[b]!.t))
    .slice(0, keys.length - max);
  for (const k of drop) delete next[k];
  return next;
}

/** Pure: most-visited paths (at least `minVisits` visits), skipping `exclude`. */
export function topFrequent(counts: VisitCounts, exclude: Iterable<string>, limit = 3, minVisits = 3): string[] {
  const skip = new Set(exclude);
  return Object.entries(counts)
    .filter(([path, s]) => s.n >= minVisits && !skip.has(path))
    .sort(([, a], [, b]) => b.n - a.n || b.t - a.t)
    .slice(0, limit)
    .map(([path]) => path);
}

export function useVisitCounts(scopeKey: string, currentPath: string): VisitCounts {
  const [counts, setCounts] = useState<VisitCounts>(() => read(scopeKey));

  useEffect(() => setCounts(read(scopeKey)), [scopeKey]);

  useEffect(() => {
    if (!currentPath) return;
    setCounts((prev) => {
      const next = addVisit(prev, currentPath, Date.now());
      try {
        localStorage.setItem(visitCountsStorageKey(scopeKey), JSON.stringify(next));
      } catch {
        // storage blocked: counts only last for this session
      }
      return next;
    });
  }, [scopeKey, currentPath]);

  return useMemo(() => counts, [counts]);
}
