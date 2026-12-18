# Overpass Discovery P0 — Live Diagnosis (2026-11-26)

## Observed symptom

Stage 5 discovery against a `public_directory` source failed with all three
configured Overpass mirrors unreachable:

- `overpass-api.de` — 406 Not Acceptable
- `overpass.kumi.systems` — timeout
- `overpass.private.coffee` — timeout

## What was tested

Tested directly from inside the running `worker` container (not just the
host), against the real endpoints, with the exact query shape
`OverpassDirectoryApiClient` sends:

| Endpoint | Result from worker container |
|---|---|
| `overpass-api.de` | `502 Bad Gateway` — body: *"This Overpass API server is currently at capacity. All query workers are busy and the request queue is full... Retry your request using exponential backoff."* Also observed a bare connection timeout and, from a different source IP (host machine, different NAT path), a `406 Not Acceptable`. |
| `overpass.kumi.systems` | Connection succeeds (TLS handshake, HTTP/2 negotiated fine) but the query request itself times out at 20s; with a 40s timeout it eventually returned `504 Gateway Timeout`. |
| `overpass.private.coffee` | Timeout, same symptom as kumi. |
| `example.com`, plain `GET /` to `overpass.kumi.systems` | Both succeeded in ~1.3s — general container egress/DNS/TLS is fine. |
| 5-attempt exponential backoff (2s/4s/8s/16s/32s wait) against `overpass-api.de` | Still `502`/timeout on every attempt — the overload was sustained for the ~60s+ test window, not a one-off blip. |

## Root cause

**Not** a bug in this codebase's request construction, DNS, TLS, proxying, or
worker container networking — all of those check out. The three free, public
Overpass API mirrors are themselves overloaded/degraded: `overpass-api.de`'s
own response body explicitly tells callers *"retry using exponential
backoff"*, which the connector was not doing (it tried each mirror exactly
once, then gave up). `overpass-api.de` is also independently known to apply
IP-level 406 bans at its nginx front end for clients it has throttled
(confirmed by the Overpass maintainers: github.com/drolbr/Overpass-API/issues/791),
which is a related but distinct failure mode from the capacity-based 502s
seen from the worker's own egress IP.

A prior sprint ("Restore Reliable Live Company Discovery", see
`packages/agent-sdk/src/connectors/tavilySearchConnector.ts`'s doc comment)
had already independently reached the same conclusion about Overpass
reliability and added `TavilySearchConnector` as a working `licensed_api`
alternative. That connector is unaffected by this P0 (different provider,
different code path) and remains available as a `licensed_api` /
`provider: "tavily"` discovery source if a tenant wants a second, independent
path — out of scope for this fix, which targets the existing
`public_directory` (Overpass) connector directly per the bug's request.

## Fix implemented

In `OverpassDirectoryApiClient`
(`packages/agent-sdk/src/connectors/publicDirectoryConnector.ts`):

- Bounded retries (default 3) per endpoint with exponential backoff + jitter,
  for genuinely transient failures (timeout, 429, 5xx) — doing exactly what
  the mirrors' own error bodies ask for.
- `Retry-After` header honored when a mirror sends one, falling back to
  backoff otherwise.
- 406 is classified separately from 5xx/timeout: treated as a standing,
  non-transient ban rather than retried, and given a much longer cooldown.
- Any other non-retryable 4xx (e.g. a malformed query → 400) is surfaced
  immediately with no retries and no fallthrough to other mirrors, since an
  invalid query fails identically everywhere ("do not retry permanently
  invalid queries").
- Per-endpoint health/cooldown state persists on the client instance (which
  is constructed once at process start via the connector registry and reused
  for the process lifetime), so a mirror that just failed is skipped on the
  next discovery run instead of being retried immediately.
- An overall `totalBudgetMs` (default 45s) bounds the whole `search()` call,
  since `discover()` runs synchronously inside the `POST
  /discovery-sources/:id/run` HTTP request (no job queue in front of it) —
  unbounded retries × 3 mirrors could otherwise hang that request for
  minutes.

## What this does and does not fix

This makes the connector behave correctly under transient overload and
avoids wasting retries on a standing ban — but it cannot force a free,
third-party public API to have spare capacity. If all three mirrors are
saturated for the entire `totalBudgetMs` window (as observed during this
diagnosis, where `overpass-api.de` stayed overloaded through a 32s backoff
test), discovery will still report zero organizations for that run, honestly,
rather than fabricating results. See the "Remaining infrastructure blocker"
note in the sprint report for current live status.
