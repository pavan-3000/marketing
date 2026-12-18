import { api } from "../api/client";

/**
 * POST .../competitors/discover now runs as a background job
 * (competitor_discovery_runs — see apps/api/src/routes/competitors.ts) since
 * the full search + up-to-12-candidate crawl pipeline can easily exceed
 * Cloudflare's own edge proxy timeout (~100s, observed in production as a
 * 524) regardless of nginx's own timeout config. The route now returns
 * `{ runId, status: "pending" | "running", alreadyRunning }` immediately;
 * this polls GET .../competitors/discover/runs/:runId until it reaches
 * "completed" or "failed", then resolves with EXACTLY the same result shape
 * the endpoint used to return synchronously — callers need no other change.
 */

export interface CompetitorDiscoveryRunStatus<TResult> {
  runId: string;
  status: "pending" | "running" | "completed" | "failed";
  result: TResult | null;
  errorMessage: string | null;
}

const POLL_INTERVAL_MS = 2500;
const MAX_POLL_MS = 5 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startAndPollCompetitorDiscovery<TResult>(
  base: string,
  opts: { pollIntervalMs?: number; maxPollMs?: number; preset?: "incremental" | "quick" | "balanced" | "deep" } = {},
): Promise<TResult> {
  const pollIntervalMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS;
  const maxPollMs = opts.maxPollMs ?? MAX_POLL_MS;
  const started = await api.post<{ runId: string; status: string; alreadyRunning: boolean; preset?: string }>(
    `${base}/competitors/discover`,
    opts.preset ? { preset: opts.preset } : {},
  );

  // The "no growth analysis yet" honest short-circuit (routes/competitors.ts)
  // still returns its full result inline (200, no runId) — pass it through
  // unchanged rather than trying to poll a run that was never created.
  if (!("runId" in started) || !started.runId) {
    return started as unknown as TResult;
  }

  const deadline = Date.now() + maxPollMs;
  let runId = started.runId;
  for (;;) {
    const run = await api.get<CompetitorDiscoveryRunStatus<TResult>>(`${base}/competitors/discover/runs/${runId}`);
    if (run.status === "completed") {
      // A 'completed' run always carries a result (see routes/competitors.ts's
      // runCompetitorDiscoveryInBackground, which only ever writes
      // status='completed' together with the result in the same UPDATE) —
      // but this is checked explicitly rather than assumed, so a future
      // caller change elsewhere can never silently turn this into an
      // infinite poll of an already-terminal run (it previously could,
      // looping until the 5-minute deadline instead of failing fast).
      if (run.result) return run.result;
      throw new Error("Competitor discovery finished but returned no result — please try again.");
    }
    if (run.status === "failed") {
      throw new Error(run.errorMessage ?? "Competitor discovery failed.");
    }
    if (Date.now() > deadline) {
      throw new Error("Competitor discovery is taking longer than expected — check back shortly.");
    }
    await sleep(pollIntervalMs);
    runId = run.runId;
  }
}
