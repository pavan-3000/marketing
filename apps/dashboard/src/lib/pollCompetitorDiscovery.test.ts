import { describe, it, expect, vi, beforeEach } from "vitest";

const apiPost = vi.fn();
const apiGet = vi.fn();
vi.mock("../api/client", () => ({
  api: {
    post: (...args: unknown[]) => apiPost(...args),
    get: (...args: unknown[]) => apiGet(...args),
  },
}));

const { startAndPollCompetitorDiscovery } = await import("./pollCompetitorDiscovery");

beforeEach(() => {
  apiPost.mockReset();
  apiGet.mockReset();
});

describe("startAndPollCompetitorDiscovery", () => {
  it("passes through the synchronous 'no growth analysis yet' short-circuit without polling", async () => {
    apiPost.mockResolvedValue({ configured: true, message: "no growth analysis", queriesRun: [], candidates: [] });

    const result = await startAndPollCompetitorDiscovery("/tenants/t1/projects/p1");

    expect(result).toEqual({ configured: true, message: "no growth analysis", queriesRun: [], candidates: [] });
    expect(apiGet).not.toHaveBeenCalled();
  });

  it("polls until the run completes, then resolves with the real result", async () => {
    apiPost.mockResolvedValue({ runId: "run-1", status: "pending", alreadyRunning: false });
    apiGet
      .mockResolvedValueOnce({ runId: "run-1", status: "running", result: null, errorMessage: null })
      .mockResolvedValueOnce({ runId: "run-1", status: "completed", result: { configured: true, candidates: [{ domain: "x.com" }] }, errorMessage: null });

    const result = await startAndPollCompetitorDiscovery("/tenants/t1/projects/p1", { pollIntervalMs: 1 });

    expect(result).toEqual({ configured: true, candidates: [{ domain: "x.com" }] });
    expect(apiGet).toHaveBeenCalledTimes(2);
    expect(apiGet).toHaveBeenCalledWith("/tenants/t1/projects/p1/competitors/discover/runs/run-1");
  });

  it("passes the chosen Competitor Intelligence preset through to the discover POST, and omits it entirely when none is chosen (server defaults to 'balanced')", async () => {
    apiPost.mockResolvedValue({ runId: "run-4", status: "pending", alreadyRunning: false, preset: "deep" });
    apiGet.mockResolvedValueOnce({ runId: "run-4", status: "completed", result: { configured: true, candidates: [] }, errorMessage: null });

    await startAndPollCompetitorDiscovery("/tenants/t1/projects/p1", { pollIntervalMs: 1, preset: "deep" });
    expect(apiPost).toHaveBeenCalledWith("/tenants/t1/projects/p1/competitors/discover", { preset: "deep" });

    apiPost.mockClear();
    apiPost.mockResolvedValue({ runId: "run-5", status: "pending", alreadyRunning: false });
    apiGet.mockResolvedValueOnce({ runId: "run-5", status: "completed", result: { configured: true, candidates: [] }, errorMessage: null });
    await startAndPollCompetitorDiscovery("/tenants/t1/projects/p1", { pollIntervalMs: 1 });
    expect(apiPost).toHaveBeenCalledWith("/tenants/t1/projects/p1/competitors/discover", {});
  });

  it("throws the real error message when the run fails, never fabricating a result", async () => {
    apiPost.mockResolvedValue({ runId: "run-2", status: "pending", alreadyRunning: false });
    apiGet.mockResolvedValueOnce({ runId: "run-2", status: "failed", result: null, errorMessage: "search provider down" });

    await expect(startAndPollCompetitorDiscovery("/tenants/t1/projects/p1", { pollIntervalMs: 1 })).rejects.toThrow(
      "search provider down",
    );
  });

  it("fails fast (never loops to the 5-minute deadline) when a run is 'completed' but carries no result", async () => {
    apiPost.mockResolvedValue({ runId: "run-6", status: "pending", alreadyRunning: false });
    apiGet.mockResolvedValueOnce({ runId: "run-6", status: "completed", result: null, errorMessage: null });

    await expect(startAndPollCompetitorDiscovery("/tenants/t1/projects/p1", { pollIntervalMs: 1 })).rejects.toThrow(
      /no result/,
    );
    // Exactly one poll — proves this didn't fall through to the sleep/retry loop.
    expect(apiGet).toHaveBeenCalledTimes(1);
  });

  it("times out honestly rather than polling forever", async () => {
    apiPost.mockResolvedValue({ runId: "run-3", status: "pending", alreadyRunning: false });
    apiGet.mockResolvedValue({ runId: "run-3", status: "running", result: null, errorMessage: null });

    await expect(
      startAndPollCompetitorDiscovery("/tenants/t1/projects/p1", { pollIntervalMs: 1, maxPollMs: 5 }),
    ).rejects.toThrow(/taking longer than expected/);
  });
});
