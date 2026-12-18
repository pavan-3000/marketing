import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarHint } from "./SidebarHint";

describe("SidebarHint", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is not rendered immediately, then appears after the show delay", () => {
    const onDismiss = vi.fn();
    render(<SidebarHint onDismiss={onDismiss} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.getByText(/collapse the sidebar/i)).toBeInTheDocument();
  });

  it("calls onDismiss when \"Got it\" is clicked", async () => {
    const onDismiss = vi.fn();
    render(<SidebarHint onDismiss={onDismiss} />);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    const button = screen.getByRole("button", { name: /got it/i });
    act(() => {
      button.click();
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("calls onDismiss on Escape, even before the hint is visible", () => {
    const onDismiss = vi.fn();
    render(<SidebarHint onDismiss={onDismiss} />);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
