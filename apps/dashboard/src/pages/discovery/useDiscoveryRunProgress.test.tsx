import { renderHook, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const apiGet = vi.fn();
vi.mock("../../api/client", async () => {
  const actual = await vi.importActual<typeof import("../../api/client")>("../../api/client");
  return { ...actual, api: { get: (...args: unknown[]) => apiGet(...args) } };
});

const { useDiscoveryRunProgress } = await import("./useDiscoveryRunProgress");

function baseProgress(status: string) {
  return {
    run: {
      id: "run-1",
      status,
      icpProfileId: null,
      icpProfileName: null,
      weekStartDate: "2026-01-05",
      organizationsDiscovered: 0,
      organizationsQualified: 0,
      errorMessage: null,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: status === "completed" ? new Date().toISOString() : null,
      lastHeartbeatAt: new Date().toISOString(),
    },
    stale: false,
    currentStage: null,
    stages: [],
    counters: { organizationsDiscovered: 0, companiesVerified: 0, decisionMakersIdentified: 0, contactsVerified: 0, qualifiedLeads: 0, disqualified: 0 },
    sources: [],
    activity: [],
  };
}

beforeEach(() => {
  apiGet.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useDiscoveryRunProgress", () => {
  it("does nothing when runId is null", () => {
    const { result } = renderHook(() => useDiscoveryRunProgress("t1", "p1", null));
    expect(result.current.progress).toBeNull();
    expect(apiGet).not.toHaveBeenCalled();
  });

  it("fetches immediately on mount and keeps polling while the run is non-terminal", async () => {
    apiGet.mockResolvedValue(baseProgress("running"));
    renderHook(() => useDiscoveryRunProgress("t1", "p1", "run-1"));

    await act(async () => {
      await Promise.resolve();
    });
    expect(apiGet).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(apiGet).toHaveBeenCalledTimes(2);
  });

  it("stops polling once the run reaches a terminal status", async () => {
    apiGet.mockResolvedValue(baseProgress("completed"));
    renderHook(() => useDiscoveryRunProgress("t1", "p1", "run-1"));

    await act(async () => {
      await Promise.resolve();
    });
    expect(apiGet).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    // No further fetch — a terminal run never keeps polling forever.
    expect(apiGet).toHaveBeenCalledTimes(1);
  });

  it("keeps the last known good snapshot on screen when a poll fails, and reports reconnecting", async () => {
    apiGet.mockResolvedValueOnce(baseProgress("running"));
    apiGet.mockRejectedValueOnce(new Error("network error"));
    const { result } = renderHook(() => useDiscoveryRunProgress("t1", "p1", "run-1"));

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.progress?.run.status).toBe("running");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(result.current.reconnecting).toBe(true);
    // The prior real snapshot is still there — never blanked by a transient error.
    expect(result.current.progress?.run.status).toBe("running");
  });
});
