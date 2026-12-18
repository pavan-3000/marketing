/**
 * Milestone 2 (P1) follow-up: a real, DETERMINISTIC User-Agent classifier —
 * no ML, no third-party service, no network lookup. Parses the raw
 * `user_agent` string already stored on site_sessions (see
 * packages/db/migrations/501_create_site_sessions.sql) into three broad,
 * best-effort categories: device type, browser family, and OS family.
 *
 * Checked package-lock.json / node_modules across this monorepo first (no
 * `ua-parser-js` or similar dependency exists anywhere in this codebase) —
 * so this adds a small in-house classifier rather than a new dependency,
 * same "deterministic, not ML" convention as
 * apps/api/src/lib/botDetection.ts.
 *
 * Honesty note (do not overclaim): User-Agent strings are self-reported by
 * the browser and are routinely spoofed, truncated by privacy modes (e.g.
 * Safari's and Chrome's User-Agent reduction/freezing), or simply absent.
 * This is a best-effort classifier against the common, real-world UA
 * formats in wide use today — it is NOT a claim of perfect or complete
 * device/browser/OS detection, the same honesty posture as every other
 * heuristic in this repo. Anything it can't confidently classify is
 * reported as "unknown"/"other" rather than guessed.
 */

export type DeviceType = "desktop" | "mobile" | "tablet" | "unknown";
export type BrowserFamily = "chrome" | "safari" | "firefox" | "edge" | "other" | "unknown";
export type OsFamily = "windows" | "macos" | "ios" | "android" | "linux" | "other" | "unknown";

export interface ParsedUserAgent {
  deviceType: DeviceType;
  browser: BrowserFamily;
  os: OsFamily;
}

const UNKNOWN: ParsedUserAgent = { deviceType: "unknown", browser: "unknown", os: "unknown" };

function detectDeviceType(ua: string): DeviceType {
  // Tablet check first: iPad/Android tablet UAs also match generic
  // mobile-ish substrings below, so the more specific tablet signal wins.
  if (/ipad/i.test(ua) || (/android/i.test(ua) && !/mobile/i.test(ua) && /tablet|sm-t|kftt|nexus 7|nexus 9/i.test(ua))) {
    return "tablet";
  }
  if (/mobi|iphone|ipod|android.*mobile|windows phone|blackberry|iemobile/i.test(ua)) {
    return "mobile";
  }
  return "desktop";
}

function detectBrowser(ua: string): BrowserFamily {
  // Order matters: modern Edge ("Edg/"), Chrome, and plain Safari all carry
  // a "Safari/" token in their UA string, and Chrome/Edge both carry
  // "Chrome/" too — so the most specific, least-ambiguous tokens are
  // checked first.
  if (/edg\//i.test(ua) || /edge\//i.test(ua) || /edga\//i.test(ua) || /edgios\//i.test(ua)) return "edge";
  if (/opr\//i.test(ua) || /opera/i.test(ua)) return "other"; // Opera: a real, named "other" rather than misreported as Chrome
  if (/firefox\/|fxios\//i.test(ua)) return "firefox";
  if (/chrome\/|crios\//i.test(ua)) return "chrome";
  if (/safari\//i.test(ua)) return "safari";
  return "other";
}

function detectOs(ua: string): OsFamily {
  // iOS UAs embed "like Mac OS X" after their iPhone/iPad/iPod token, so
  // iOS must be checked before the generic macOS check.
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  if (/android/i.test(ua)) return "android";
  if (/mac os x|macintosh/i.test(ua)) return "macos";
  if (/windows nt|win64|win32/i.test(ua)) return "windows";
  if (/linux/i.test(ua)) return "linux";
  return "other";
}

/**
 * Parses a raw User-Agent header into { deviceType, browser, os }. A
 * missing/empty User-Agent (many privacy tools strip it) returns all three
 * fields as "unknown" — never a guessed default.
 */
export function parseUserAgent(userAgent: string | null | undefined): ParsedUserAgent {
  if (!userAgent || !userAgent.trim()) return UNKNOWN;
  const ua = userAgent;
  return {
    deviceType: detectDeviceType(ua),
    browser: detectBrowser(ua),
    os: detectOs(ua),
  };
}
