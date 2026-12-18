// Pure helpers for the Growth Command Center. Every number they return is
// derived from API values passed in — nothing is estimated or filled in.

/** 12.5K / 1.2M style for counts; exact below 10,000. */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs < 10_000) return Math.round(n).toLocaleString("en-US");
  if (abs < 1_000_000) return `${trim(n / 1_000)}K`;
  return `${trim(n / 1_000_000)}M`;
}

/** Currency from whole units (not cents). $48.2K style above $10,000. */
export function formatMoney(amount: number, currency = "USD"): string {
  if (!Number.isFinite(amount)) return "—";
  const abs = Math.abs(amount);
  const symbol = currencySymbol(currency);
  if (abs < 10_000) return `${amount < 0 ? "-" : ""}${symbol}${Math.round(abs).toLocaleString("en-US")}`;
  return `${amount < 0 ? "-" : ""}${symbol}${formatCount(abs)}`;
}

function currencySymbol(currency: string): string {
  const map: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", INR: "₹" };
  return map[currency.toUpperCase()] ?? `${currency.toUpperCase()} `;
}

function trim(n: number): string {
  return (Math.round(n * 10) / 10).toString();
}

/** Percentage change, or null when there is no previous value to compare with. */
export function percentChange(current: number | null | undefined, previous: number | null | undefined): number | null {
  if (current == null || previous == null || previous === 0) return null;
  return ((current - previous) / previous) * 100;
}

/** Share of `part` in `whole`, as a percentage, or null when `whole` is 0/unknown. */
export function percentOf(part: number | null | undefined, whole: number | null | undefined): number | null {
  if (part == null || whole == null || whole <= 0) return null;
  return (part / whole) * 100;
}

export function formatPercent(p: number | null, digits = 1): string {
  if (p == null || !Number.isFinite(p)) return "—";
  const r = Math.round(p * 10 ** digits) / 10 ** digits;
  return `${r}%`;
}

export interface FunnelStageInput {
  key: string;
  label: string;
  /** null = this stage isn't measured (no data source connected). */
  value: number | null;
}

export interface FunnelStage extends FunnelStageInput {
  /** Conversion from the previous measured stage (%), null for the first or when unknown. */
  conversion: number | null;
  /** Records lost since the previous measured stage, null when unknown. */
  dropOff: number | null;
  /** Width relative to the largest stage (0..100), for the bar. */
  width: number;
}

export function buildFunnel(stages: FunnelStageInput[]): FunnelStage[] {
  const max = Math.max(0, ...stages.map((s) => s.value ?? 0));
  let prev: number | null = null;
  return stages.map((s, i) => {
    const conversion = i === 0 ? null : percentOf(s.value, prev);
    const dropOff = i === 0 || s.value == null || prev == null ? null : Math.max(0, prev - s.value);
    if (s.value != null) prev = s.value;
    const width = s.value == null || max === 0 ? 0 : Math.max(4, (s.value / max) * 100);
    return { ...s, conversion, dropOff, width };
  });
}

/** Sum of a numeric field; null when the list is null (not loaded / failed). */
export function sumBy<T>(rows: T[] | null | undefined, pick: (row: T) => number | null | undefined): number | null {
  if (!rows) return null;
  return rows.reduce((acc, r) => acc + (Number(pick(r)) || 0), 0);
}

/** Count of rows matching a predicate; null when the list is null. */
export function countWhere<T>(rows: T[] | null | undefined, pred: (row: T) => boolean): number | null {
  if (!rows) return null;
  return rows.filter(pred).length;
}

/** Splits a per-day series into the current and previous window of `days` each. */
export function splitWindows<T extends { day: string }>(
  series: T[],
  days: number,
  value: (row: T) => number,
  now: Date = new Date(),
): { current: number; previous: number | null; daily: number[] } {
  const dayMs = 86_400_000;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + dayMs;
  const curStart = end - days * dayMs;
  const prevStart = curStart - days * dayMs;
  let current = 0;
  let previous = 0;
  let hasPrevious = false;
  const daily = new Array<number>(days).fill(0);
  for (const row of series) {
    const t = Date.parse(row.day);
    if (Number.isNaN(t)) continue;
    const v = value(row) || 0;
    if (t >= curStart && t < end) {
      current += v;
      const idx = Math.floor((t - curStart) / dayMs);
      if (idx >= 0 && idx < days) daily[idx] = (daily[idx] ?? 0) + v;
    } else if (t >= prevStart && t < curStart) {
      previous += v;
      hasPrevious = true;
    }
  }
  return { current, previous: hasPrevious ? previous : null, daily };
}

/**
 * Groups dated values into `buckets` equal slices covering the last `days`
 * days (oldest first). Rows outside the window are ignored.
 */
export function bucketByDate<T>(
  rows: T[],
  days: number,
  buckets: number,
  date: (row: T) => string,
  value: (row: T) => number,
  now: Date = new Date(),
): { start: Date; value: number }[] {
  const dayMs = 86_400_000;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + dayMs;
  const start = end - days * dayMs;
  const size = (days * dayMs) / buckets;
  const out = Array.from({ length: buckets }, (_, i) => ({ start: new Date(start + i * size), value: 0 }));
  for (const row of rows) {
    const t = Date.parse(date(row));
    if (Number.isNaN(t) || t < start || t >= end) continue;
    const idx = Math.min(buckets - 1, Math.floor((t - start) / size));
    const bucket = out[idx];
    if (bucket) bucket.value += Number(value(row)) || 0;
  }
  return out;
}

/** Deals still open (not won/lost) whose stage hasn't changed for `days` days. */
export function stalledDeals<T extends { stage: string; stage_changed_at: string }>(deals: T[], days = 7, now: Date = new Date()): T[] {
  const cutoff = now.getTime() - days * 86_400_000;
  return deals.filter((d) => d.stage !== "won" && d.stage !== "lost" && Date.parse(d.stage_changed_at) < cutoff);
}

/** "lead.created" / "campaign_submitted" -> "Lead created" / "Campaign submitted". */
export function humanizeAction(action: string): string {
  const s = action.replace(/[._:-]+/g, " ").trim().toLowerCase();
  return s ? s[0]!.toUpperCase() + s.slice(1) : action;
}
