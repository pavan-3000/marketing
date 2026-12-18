import { useEffect, useRef, useState, useCallback } from "react";
import { api, ApiError } from "../../api/client";
import type { DiscoveryRunProgressResponse } from "../../api/types";

/**
 * Polling hook for the Live Discovery Progress Center. No SSE/WebSocket
 * infrastructure exists anywhere in this codebase (confirmed before
 * building this), so lightweight polling of the dedicated run-status
 * endpoint (GET .../discovery-automation/runs/:runId/progress) is the
 * spec-sanctioned real-time mechanism. Polls while the run is non-terminal,
 * stops once it reaches a terminal state, and survives transient network
 * errors by keeping the last known good snapshot on screen rather than
 * blanking it — a reconnect message is shown instead.
 */

const POLL_INTERVAL_MS = 4000;
const TERMINAL_STATUSES = new Set(["completed", "failed", "partial", "cancelled"]);

export function useDiscoveryRunProgress(tenantId: string | undefined, projectId: string | undefined, runId: string | null) {
  const [progress, setProgress] = useState<DiscoveryRunProgressResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stoppedRef = useRef(false);

  const fetchOnce = useCallback(async () => {
    if (!tenantId || !projectId || !runId) return;
    try {
      const res = await api.get<DiscoveryRunProgressResponse>(
        `/tenants/${tenantId}/projects/${projectId}/discovery-automation/runs/${runId}/progress`,
      );
      setProgress(res);
      setError(null);
      setReconnecting(false);
      return res;
    } catch (err) {
      // Keep the last known good snapshot visible — a transient network
      // blip never blanks real progress the user was already looking at.
      setReconnecting(true);
      setError(err instanceof ApiError ? err.message : "Could not reach the discovery progress endpoint.");
      return null;
    } finally {
      setLoading(false);
    }
  }, [tenantId, projectId, runId]);

  useEffect(() => {
    stoppedRef.current = false;
    if (timerRef.current) clearTimeout(timerRef.current);
    setProgress(null);
    setError(null);
    setReconnecting(false);

    if (!runId) return;
    setLoading(true);

    async function tick() {
      const res = await fetchOnce();
      if (stoppedRef.current) return;
      const terminal = res ? TERMINAL_STATUSES.has(res.run.status) : false;
      if (!terminal) {
        timerRef.current = setTimeout(tick, POLL_INTERVAL_MS);
      }
    }
    void tick();

    return () => {
      stoppedRef.current = true;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [runId, fetchOnce]);

  return { progress, loading, error, reconnecting, refetch: fetchOnce };
}
