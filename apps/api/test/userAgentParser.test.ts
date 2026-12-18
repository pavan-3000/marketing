import { describe, it, expect } from "vitest";
import { parseUserAgent } from "../src/lib/userAgentParser.js";

describe("parseUserAgent", () => {
  it("classifies Chrome on Windows desktop", () => {
    const ua =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36";
    expect(parseUserAgent(ua)).toEqual({ deviceType: "desktop", browser: "chrome", os: "windows" });
  });

  it("classifies Safari on macOS desktop", () => {
    const ua =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
    expect(parseUserAgent(ua)).toEqual({ deviceType: "desktop", browser: "safari", os: "macos" });
  });

  it("classifies mobile Safari on iPhone (iOS) as mobile, not macOS", () => {
    const ua =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    expect(parseUserAgent(ua)).toEqual({ deviceType: "mobile", browser: "safari", os: "ios" });
  });

  it("classifies iPad Safari as tablet/iOS", () => {
    const ua =
      "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    expect(parseUserAgent(ua)).toEqual({ deviceType: "tablet", browser: "safari", os: "ios" });
  });

  it("classifies Chrome on Android mobile", () => {
    const ua =
      "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36";
    expect(parseUserAgent(ua)).toEqual({ deviceType: "mobile", browser: "chrome", os: "android" });
  });

  it("classifies Firefox on Linux desktop", () => {
    const ua = "Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0";
    expect(parseUserAgent(ua)).toEqual({ deviceType: "desktop", browser: "firefox", os: "linux" });
  });

  it("classifies modern Edge on Windows desktop (not misreported as Chrome)", () => {
    const ua =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36 Edg/119.0.0.0";
    expect(parseUserAgent(ua)).toEqual({ deviceType: "desktop", browser: "edge", os: "windows" });
  });

  it("returns 'other' browser for a known-but-uncategorized browser (Opera) rather than misreporting it as Chrome", () => {
    const ua =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36 OPR/105.0.0.0";
    const result = parseUserAgent(ua);
    expect(result.browser).toBe("other");
    expect(result.os).toBe("windows");
  });

  it("returns all-unknown for a missing/empty User-Agent rather than guessing", () => {
    expect(parseUserAgent(null)).toEqual({ deviceType: "unknown", browser: "unknown", os: "unknown" });
    expect(parseUserAgent(undefined)).toEqual({ deviceType: "unknown", browser: "unknown", os: "unknown" });
    expect(parseUserAgent("")).toEqual({ deviceType: "unknown", browser: "unknown", os: "unknown" });
  });

  it("falls back to 'other' os/browser for an unrecognized UA string rather than guessing a known one", () => {
    const result = parseUserAgent("SomeTotallyUnknownClient/1.0");
    expect(result.browser).toBe("other");
    expect(result.os).toBe("other");
    expect(result.deviceType).toBe("desktop");
  });
});
