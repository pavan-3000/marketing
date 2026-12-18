import { useEffect, useMemo, useState } from "react";

/**
 * Last-visited nav paths, most recent first, capped at 5 with no duplicate
 * entries. This hook only tracks paths — resolving a path back to a label/icon
 * (and deciding which paths are "real" nav items worth tracking) is left to
 * whoever renders the list, via navConfig's existing lookups.
 */

const MAX_RECENTS = 5;

export function recentsStorageKey(scopeKey: string): string {
  return `devlaunch.recents.${scopeKey}`;
}

function readRecents(scopeKey: string): string[] {
  try {
    const raw = localStorage.getItem(recentsStorageKey(scopeKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function writeRecents(scopeKey: string, list: string[]): void {
  try {
    localStorage.setItem(recentsStorageKey(scopeKey), JSON.stringify(list));
  } catch {
    // storage blocked: recents just live in memory for this session
  }
}

/** Pure "add/move to front" logic, exported for unit testing without a React/DOM harness. */
export function computeAddRecent(list: string[], path: string, max = MAX_RECENTS): string[] {
  const next = [path, ...list.filter((item) => item !== path)];
  return next.slice(0, max);
}

export interface UseRecentsResult {
  recents: string[];
}

export function useRecents(scopeKey: string, currentPath: string): UseRecentsResult {
  const [recents, setRecents] = useState<string[]>(() => readRecents(scopeKey));

  useEffect(() => {
    if (!currentPath) return;
    setRecents((prev) => {
      const next = computeAddRecent(prev, currentPath);
      if (next.length === prev.length && next.every((p, i) => p === prev[i])) return prev;
      writeRecents(scopeKey, next);
      return next;
    });
  }, [scopeKey, currentPath]);

  return useMemo(() => ({ recents }), [recents]);
}
