import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client";

export type Source<T> =
  | { status: "idle" }
  | { status: "loading"; data?: T }
  | { status: "error"; message: string }
  | { status: "ready"; data: T };

/**
 * Loads one dashboard source on its own, so a failing report never blanks
 * the rest of the page. `fetcher` null = not applicable (e.g. no project).
 */
export function useSource<T>(fetcher: (() => Promise<T>) | null, deps: unknown[]): [Source<T>, () => void] {
  const [state, setState] = useState<Source<T>>(fetcher ? { status: "loading" } : { status: "idle" });
  const [tick, setTick] = useState(0);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;

  useEffect(() => {
    const f = fetchRef.current;
    if (!f) {
      setState({ status: "idle" });
      return;
    }
    let cancelled = false;
    setState((prev) => ({ status: "loading", data: prev.status === "ready" ? prev.data : undefined }));
    f()
      .then((data) => !cancelled && setState({ status: "ready", data }))
      .catch((err) => {
        if (cancelled) return;
        setState({ status: "error", message: err instanceof ApiError ? err.message : "Could not load this report." });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, fetcher === null]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return [state, reload];
}

export function dataOf<T>(s: Source<T>): T | null {
  if (s.status === "ready") return s.data;
  if (s.status === "loading" && s.data !== undefined) return s.data;
  return null;
}
