// The legacy status→tone helpers in components/Badge.tsx (discoveredOrgStatusTone,
// sourceConfidenceTone, contactVerificationTone, statusTone, fitTone) return
// "neutral" | "info" | "success" | "warn" | "danger" — one spelling short of
// src/ui/Badge's BadgeTone ("warning" instead of "warn"). Rather than edit
// the shared (off-limits) components/Badge.tsx helpers, this just adapts
// their output so the new ui/Badge can render them.
import type { BadgeTone } from "../../ui/Badge";

export function toUiTone(tone: "neutral" | "info" | "success" | "warn" | "danger"): BadgeTone {
  return tone === "warn" ? "warning" : tone;
}
