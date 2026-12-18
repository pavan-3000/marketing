import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { ConnectionDiagnosticsPanel } from "./GuidedSiteSetup";

// Real "Test Website Connection" diagnostics panel — redesigned for
// non-technical customers: one simple status + one explanation + one fix,
// with the full check-by-check breakdown tucked behind "Technical details".
// Growth Journey Stage 3 fix: "tracking_setup_verified" is reached WITHOUT a
// real visitor — a real visitor's arrival is a separate, secondary line.
// Honesty requirements: never shows a status the backend didn't send, never
// shows "Passed" text by default (it's collapsed), always offers Retry.

const apiPost = vi.fn();

vi.mock("../../api/client", async () => {
  const actual = await vi.importActual<typeof import("../../api/client")>("../../api/client");
  return {
    ...actual,
    api: { ...actual.api, post: (...args: unknown[]) => apiPost(...args) },
  };
});

afterEach(() => {
  apiPost.mockReset();
  vi.useRealTimers();
});

function renderPanel(props: Parameters<typeof ConnectionDiagnosticsPanel>[0]) {
  return render(
    <MemoryRouter>
      <ConnectionDiagnosticsPanel {...props} />
    </MemoryRouter>,
  );
}

function result(overrides: {
  simpleStatus?: "website_not_connected" | "website_connected" | "tracking_setup_verified";
  simpleTitle?: string;
  fix?: string | null;
  checksOverrides?: Partial<Record<string, unknown>>;
}) {
  return {
    testConnection: {
      testedAt: "2026-11-30T12:00:00.000Z",
      websiteUrl: "https://devlauch.com",
      simple: {
        status: overrides.simpleStatus ?? "tracking_setup_verified",
        title: overrides.simpleTitle ?? "Tracking setup verified",
        description: "Your website is connected and ready to collect visitor data.",
        fix: overrides.fix ?? null,
      },
      checks: {
        websiteReachable: { status: "passed", httpStatus: 200, finalUrl: "https://devlauch.com/", message: "Website responded with HTTP 200." },
        scriptInstalled: { status: "passed", message: "Found the DevLaunch tracking script with this project's key on the page." },
        scriptAccessible: { status: "passed", httpStatus: 200, scriptUrl: "https://growth.devlauch.com/embed/analytics.js", message: "Tracking script endpoint responded with HTTP 200." },
        projectKeyConfigured: { status: "passed", message: "A tracking key is configured for this project." },
        trackingVerified: { status: "passed", message: "A real diagnostic event was successfully sent to and accepted by DevLaunch's tracking endpoint." },
        visitorEventReceived: { status: "waiting", lastEventAt: null, message: "Waiting for first visitor." },
        ...overrides.checksOverrides,
      },
    },
  };
}

describe("ConnectionDiagnosticsPanel", () => {
  it("shows a 'Test Connection' button before any run, and a 'Retry' button after", async () => {
    apiPost.mockResolvedValue(result({}));
    renderPanel({ tenantId: "t1", projectId: "p1" });

    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    await waitFor(() => expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument());
    expect(apiPost).toHaveBeenCalledWith("/tenants/t1/projects/p1/site-analytics/test-connection");
  });

  it("shows the one simple status, one explanation and one fix — never the raw per-check breakdown by default", async () => {
    apiPost.mockResolvedValue(
      result({
        simpleStatus: "website_connected",
        simpleTitle: "Website connected, but we can't find your tracking code yet",
        fix: "Make sure you've pasted the install snippet onto a real, published page of your site.",
      }),
    );
    renderPanel({ tenantId: "t1", projectId: "p1" });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    await waitFor(() => expect(screen.getByText(/can't find your tracking code/i)).toBeInTheDocument());
    expect(screen.getByText(/what to do:/i)).toBeInTheDocument();
    expect(screen.getByText(/pasted the install snippet/i)).toBeInTheDocument();
    // The check breakdown is collapsed by default — "Passed"/"Failed" badge text shouldn't be visible yet.
    expect(screen.queryByText("Passed")).not.toBeInTheDocument();
    expect(screen.getByText("Technical details")).toBeInTheDocument();
  });

  it("reveals the full check-by-check breakdown only when 'Technical details' is expanded", async () => {
    apiPost.mockResolvedValue(result({}));
    renderPanel({ tenantId: "t1", projectId: "p1" });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));
    await waitFor(() => expect(screen.getByText("Technical details")).toBeInTheDocument());

    fireEvent.click(screen.getByText("Technical details"));

    expect(screen.getAllByText("Passed").length).toBeGreaterThan(0);
    expect(screen.getByText(/tracking script installed on your site/i)).toBeInTheDocument();
  });

  it("shows the real last-tested time from the backend response", async () => {
    apiPost.mockResolvedValue(result({}));
    renderPanel({ tenantId: "t1", projectId: "p1" });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    await waitFor(() => expect(screen.getByText(/last tested:/i)).toBeInTheDocument());
  });

  it("completes setup (and calls onTrackingConfirmed) once a real diagnostic event is verified — with ZERO real visitors", async () => {
    const onTrackingConfirmed = vi.fn();
    apiPost.mockResolvedValue(result({ simpleStatus: "tracking_setup_verified" }));
    renderPanel({ tenantId: "t1", projectId: "p1", onTrackingConfirmed });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    await waitFor(() => expect(onTrackingConfirmed).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/waiting for your first visitor/i)).toBeInTheDocument();
  });

  it("shows real visitor data instead of 'waiting' once a real visitor event has actually arrived", async () => {
    apiPost.mockResolvedValue(
      result({
        simpleStatus: "tracking_setup_verified",
        checksOverrides: {
          visitorEventReceived: { status: "passed", lastEventAt: "2026-11-30T10:00:00.000Z", message: "Last real visitor event received." },
        },
      }),
    );
    renderPanel({ tenantId: "t1", projectId: "p1" });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    await waitFor(() => expect(screen.getByText(/real visitor data is already coming in/i)).toBeInTheDocument());
    expect(screen.queryByText(/waiting for your first visitor/i)).not.toBeInTheDocument();
  });

  it("offers a 'Continue to Stage 4' link to ICP once setup is verified, when a path was provided", async () => {
    apiPost.mockResolvedValue(result({ simpleStatus: "tracking_setup_verified" }));
    renderPanel({ tenantId: "t1", projectId: "p1", icpProfilesPath: "/tenants/t1/projects/p1/icp-profiles" });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    const link = await screen.findByRole("link", { name: /continue to stage 4/i });
    expect(link).toHaveAttribute("href", "/tenants/t1/projects/p1/icp-profiles");
  });

  it("does NOT call onTrackingConfirmed while setup is still not verified", async () => {
    const onTrackingConfirmed = vi.fn();
    apiPost.mockResolvedValue(
      result({ simpleStatus: "website_connected", simpleTitle: "We couldn't verify your tracking setup yet" }),
    );
    renderPanel({ tenantId: "t1", projectId: "p1", onTrackingConfirmed });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    await waitFor(() => expect(screen.getByText(/couldn't verify your tracking setup/i)).toBeInTheDocument());
    expect(onTrackingConfirmed).not.toHaveBeenCalled();
  });

  it("surfaces a request error without silently showing stale or fabricated results", async () => {
    apiPost.mockRejectedValue(new Error("network down"));
    renderPanel({ tenantId: "t1", projectId: "p1" });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    await waitFor(() => expect(screen.getByText(/could not run the connection test/i)).toBeInTheDocument());
    expect(screen.queryByText(/tracking setup verified/i)).not.toBeInTheDocument();
  });

  describe("auto-refresh while setup isn't verified yet", () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    it("automatically re-checks in the background while not yet verified, without a manual Retry click", async () => {
      apiPost.mockResolvedValue(
        result({ simpleStatus: "website_connected", simpleTitle: "We couldn't verify your tracking setup yet" }),
      );
      renderPanel({ tenantId: "t1", projectId: "p1" });
      fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

      await vi.waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));

      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
    });

    it("stops auto-refreshing as soon as tracking setup is verified", async () => {
      apiPost
        .mockResolvedValueOnce(
          result({ simpleStatus: "website_connected", simpleTitle: "We couldn't verify your tracking setup yet" }),
        )
        .mockResolvedValueOnce(result({ simpleStatus: "tracking_setup_verified" }));
      renderPanel({ tenantId: "t1", projectId: "p1" });
      fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

      await vi.waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));

      // A third tick must not fire another request — the verified result above should have stopped the loop.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(apiPost).toHaveBeenCalledTimes(2);
    });
  });
});
