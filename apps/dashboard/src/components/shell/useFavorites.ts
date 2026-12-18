import { useCallback, useMemo, useState } from "react";

/**
 * Favorited nav items, keyed by their `to` path (unique per navConfig.test.ts's
 * "no duplicate to targets" assertion). Persisted per tenant/user in
 * localStorage so a star survives reloads but not account switches.
 */

const MAX_FAVORITES = 20; // oldest (least-recently-starred) dropped first on overflow

export function favoritesStorageKey(scopeKey: string): string {
  return `devlaunch.favorites.${scopeKey}`;
}

function readFavorites(scopeKey: string): string[] {
  try {
    const raw = localStorage.getItem(favoritesStorageKey(scopeKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function writeFavorites(scopeKey: string, list: string[]): void {
  try {
    localStorage.setItem(favoritesStorageKey(scopeKey), JSON.stringify(list));
  } catch {
    // storage blocked (private browsing, quota, etc): favorites just live in memory for this session
  }
}

/** Pure toggle logic, exported for unit testing without a React/DOM harness. */
export function computeToggleFavorite(list: string[], to: string, max = MAX_FAVORITES): string[] {
  if (list.includes(to)) return list.filter((item) => item !== to);
  const next = [...list, to];
  return next.length > max ? next.slice(next.length - max) : next;
}

export interface UseFavoritesResult {
  favorites: string[];
  isFavorite: (to: string) => boolean;
  toggleFavorite: (to: string) => void;
  removeFavorite: (to: string) => void;
}

export function useFavorites(scopeKey: string): UseFavoritesResult {
  const [favorites, setFavorites] = useState<string[]>(() => readFavorites(scopeKey));

  const isFavorite = useCallback((to: string) => favorites.includes(to), [favorites]);

  const toggleFavorite = useCallback(
    (to: string) => {
      setFavorites((prev) => {
        const next = computeToggleFavorite(prev, to);
        writeFavorites(scopeKey, next);
        return next;
      });
    },
    [scopeKey],
  );

  const removeFavorite = useCallback(
    (to: string) => {
      setFavorites((prev) => {
        if (!prev.includes(to)) return prev;
        const next = prev.filter((item) => item !== to);
        writeFavorites(scopeKey, next);
        return next;
      });
    },
    [scopeKey],
  );

  return useMemo(() => ({ favorites, isFavorite, toggleFavorite, removeFavorite }), [favorites, isFavorite, toggleFavorite, removeFavorite]);
}
