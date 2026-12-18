import type { ReactNode } from "react";

export type ViewState = "loading" | "empty" | "error" | "ready";

/**
 * Picks one of the four required screen states. Every data screen renders
 * through this (or an equivalent) so none of the states can be forgotten.
 */
export function StateView({
  state,
  loading,
  empty,
  error,
  children,
}: {
  state: ViewState;
  loading: ReactNode;
  empty: ReactNode;
  error: ReactNode;
  children: ReactNode;
}) {
  return (
    <div aria-busy={state === "loading" || undefined}>
      {state === "loading" ? loading : state === "empty" ? empty : state === "error" ? error : children}
    </div>
  );
}

/** Derives a ViewState from the usual loading / error / list values. */
export function viewStateOf({ loading, error, isEmpty }: { loading: boolean; error: unknown; isEmpty: boolean }): ViewState {
  if (loading) return "loading";
  if (error) return "error";
  if (isEmpty) return "empty";
  return "ready";
}
