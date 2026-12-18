import { describe, expect, it } from "vitest";
import { bucketByDate, buildFunnel, formatCount, formatMoney, percentChange, splitWindows, stalledDeals } from "./metrics";

describe("command center numbers", () => {
  it("formats counts and money compactly", () => {
    expect(formatCount(842)).toBe("842");
    expect(formatCount(12_500)).toBe("12.5K");
    expect(formatMoney(48_200)).toBe("$48.2K");
    expect(formatMoney(950)).toBe("$950");
  });

  it("shows no change when there is no previous period", () => {
    expect(percentChange(10, null)).toBeNull();
    expect(percentChange(10, 0)).toBeNull();
    expect(percentChange(15, 10)).toBe(50);
  });

  it("funnel conversion and drop-off come from the stage values", () => {
    const f = buildFunnel([
      { key: "v", label: "Visitors", value: 1000 },
      { key: "l", label: "Leads", value: 100 },
      { key: "q", label: "Qualified", value: null },
      { key: "c", label: "Customers", value: 10 },
    ]);
    expect(f[1]?.conversion).toBe(10);
    expect(f[1]?.dropOff).toBe(900);
    expect(f[2]?.conversion).toBeNull();
    // unmeasured stage is skipped: customers compare with leads
    expect(f[3]?.conversion).toBe(10);
  });

  it("splits a daily series into this and the previous window", () => {
    const now = new Date("2026-11-23T12:00:00Z");
    const r = splitWindows(
      [
        { day: "2026-11-23", n: 2 },
        { day: "2026-11-20", n: 3 },
        { day: "2026-11-14", n: 4 },
      ],
      7,
      (x) => x.n,
      now,
    );
    expect(r.current).toBe(5);
    expect(r.previous).toBe(4);
    expect(r.daily).toHaveLength(7);
  });

  it("buckets won revenue by date and ignores older deals", () => {
    const now = new Date("2026-11-23T12:00:00Z");
    const b = bucketByDate(
      [
        { at: "2026-11-23T10:00:00Z", v: 100 },
        { at: "2026-11-17T10:00:00Z", v: 50 },
        { at: "2026-10-01T10:00:00Z", v: 999 },
      ],
      7,
      7,
      (r) => r.at,
      (r) => r.v,
      now,
    );
    expect(b.reduce((s, x) => s + x.value, 0)).toBe(150);
    expect(b[6]?.value).toBe(100);
  });

  it("counts open deals unchanged for 7+ days as stalled", () => {
    const now = new Date("2026-11-23T00:00:00Z");
    const deals = [
      { stage: "proposal", stage_changed_at: "2026-11-10T00:00:00Z" },
      { stage: "proposal", stage_changed_at: "2026-11-20T00:00:00Z" },
      { stage: "won", stage_changed_at: "2026-11-01T00:00:00Z" },
    ];
    expect(stalledDeals(deals, 7, now)).toHaveLength(1);
  });
});
