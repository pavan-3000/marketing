/**
 * Privacy gate for the website-tracker's custom-event `properties` bag
 * (apps/api/src/routes/publicAnalytics.ts's `site_events.properties` jsonb
 * column, populated from a customer's own `window.devlaunchAnalytics.track(
 * eventName, properties)` call — see packages/embed-widget/analytics.js).
 *
 * Spec requirement this exists to satisfy: "no collection of sensitive form
 * data." Before this module existed, `properties` was written verbatim —
 * nothing stopped a customer's own (careless or malicious) site code from
 * calling `track('form_submit', { password: 'hunter2', ssn: '123-45-6789' })`
 * and having that land, unredacted, in the database.
 *
 * Deliberately a KEY-NAME blocklist, not a content-sniffing scanner: this
 * platform has no reliable way to tell "this string is a credit-card number"
 * from "this string is a SKU" by VALUE alone without false positives that
 * would corrupt legitimate analytics properties, but a key literally named
 * `password`/`ssn`/`cardNumber`/etc. is an honest, low-false-positive signal
 * that the value is almost certainly sensitive. Matches case-insensitively
 * and tolerates snake_case/camelCase/kebab-case key spellings. Nested
 * objects/arrays are walked recursively (one level of defense is not enough
 * if a site wraps its form data in a nested object). Never throws; a
 * property this module cannot safely classify is passed through unchanged
 * (this is a redaction net, not a lossy data-stripper for ordinary
 * analytics properties like `buttonId`/`plan`/`utmTerm`).
 */

const SENSITIVE_KEY_PATTERNS: RegExp[] = [
  /password/i,
  /\bpass[-_]?wd\b/i,
  /\bpasscode\b/i,
  /\bpin\b/i,
  /\bssn\b/i,
  /social[-_ ]?security/i,
  /\bcard[-_ ]?number\b/i,
  /\bcard[-_ ]?num\b/i,
  /\bcvv\b/i,
  /\bcvc\b/i,
  /\bcc[-_ ]?number\b/i,
  /credit[-_ ]?card/i,
  /\biban\b/i,
  /\brouting[-_ ]?number\b/i,
  /\baccount[-_ ]?number\b/i,
  /bank[-_ ]?account/i,
  /\bsecret\b/i,
  /\btoken\b/i,
  /api[-_ ]?key/i,
  /\bauth(orization)?[-_ ]?header\b/i,
  /\bdob\b/i,
  /date[-_ ]?of[-_ ]?birth/i,
  /\btax[-_ ]?id\b/i,
  /\bpassport\b/i,
  /driver.?s?[-_ ]?licen[cs]e/i,
];

const REDACTED = "[redacted]";
const MAX_DEPTH = 5;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    return redactObject(value as Record<string, unknown>, depth);
  }
  return value;
}

function redactObject(obj: Record<string, unknown>, depth: number): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (isSensitiveKey(key)) {
      result[key] = REDACTED;
      continue;
    }
    result[key] = redactValue(value, depth + 1);
  }
  return result;
}

/**
 * Returns a new object with every value whose key looks like sensitive form
 * data replaced by the literal string "[redacted]" (never dropped silently —
 * the key stays, so a tenant inspecting their own event properties can see
 * that redaction happened rather than wondering where a field went).
 */
export function redactSensitiveProperties(properties: Record<string, unknown>): Record<string, unknown> {
  if (!properties || typeof properties !== "object") return {};
  return redactObject(properties, 0);
}
