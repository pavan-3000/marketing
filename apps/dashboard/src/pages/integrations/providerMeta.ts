// Presentation-only metadata for the Integrations marketplace
// (apps/dashboard/src/pages/IntegrationsPage.tsx +
// IntegrationConnectionDialog.tsx). Nothing here invents a capability or a
// connection state — every status/real/category value still comes from the
// GET /tenants/:tenantId/projects/:projectId/integrations response
// (apps/api/src/routes/integrations.ts). This file only adds copy, an
// icon, a friendly category label, and — for the 8 providers with a real
// per-tenant connection form — the exact non-secret config fields their
// backend handler actually reads, so the generic JSON textarea can be
// replaced with real fields instead of guessed ones.
//
// Verified against the backend (see apps/api/src/lib/<provider>Client.ts)
// on 2026-11-26:
//   - listmonk/chatwoot/postiz/hunter/apollo/google/people_data_labs/
//     abstract_api: a real `<provider>Client.ts` exports `checkHealth`, so
//     POST .../health-check can genuinely reach "connected"/"error".
//   - clearbit/google_ads/meta_ads/whatsapp_business: apps/api/src/routes/
//     integrations.ts's REAL_PROVIDERS set (and this entry's `real: true`)
//     DOES accept and encrypt a real per-tenant credential the same way,
//     but no `<provider>Client.ts` exists yet — POST .../health-check will
//     always honestly answer "integration_not_yet_implemented" for these
//     four, same as a registry-only provider. The UI never hardcodes this
//     as a separate badge; it just never claims "healthy" until a real
//     "connected" status comes back, which these four structurally never
//     will until that client module ships.
//   - twenty/mautic/posthog/formbricks: registry-only, `real: false`.
//
// Postiz is a further special case: apps/api/src/app.ts mounts a dedicated
// `postizIntegrationRouter` at .../integrations/postiz BEFORE the generic
// `integrationsRouter`, and that dedicated router defines its own
// POST /connect (body `{ baseUrl, apiKey }`, flat — not the generic
// `{ config, secret }` shape) and POST /disconnect. A request to
// .../integrations/postiz/connect never reaches the generic handler, so
// this dialog calls the dedicated endpoint for postiz specifically (see
// `POSTIZ_CONNECT_PATH` usage in IntegrationConnectionDialog.tsx). Its
// generic POST .../postiz/health-check still works (that route doesn't
// exist on the dedicated router, so Express falls through) and is used for
// Test Connection the same as every other real provider.
import type { ComponentType } from "react";
import {
  BarChart3,
  Building2,
  Contact,
  Mail,
  MessageCircle,
  MessageSquareText,
  Megaphone,
  Plug,
  Search,
  Share2,
  ShieldCheck,
} from "lucide-react";
import type { IntegrationProvider } from "../../api/types";

export interface ConfigFieldSpec {
  key: string;
  label: string;
  placeholder?: string;
  help?: string;
  required?: boolean;
  type?: "text" | "url";
}

export interface ProviderFormSpec {
  /** One sentence describing what connecting this provider actually does. */
  description: string;
  /** Non-secret `config` fields this provider's real handler reads. Empty for secret-only providers (hunter/apollo/people_data_labs/abstract_api). */
  configFields: ConfigFieldSpec[];
  /** Label for the secret input — always password-type, never prepopulated. */
  secretLabel: string;
  secretPlaceholder?: string;
  secretHelp: string;
  /** Postiz only: its dedicated connect/disconnect endpoints take a flat { baseUrl, apiKey } body and real backend support for Disconnect. */
  connectStyle: "generic" | "postiz";
}

/** Friendly display name for a real backend category string — humanizes, never invents. */
const CATEGORY_LABELS: Record<string, string> = {
  crm: "CRM",
  email_marketing: "Email & Newsletter",
  newsletter: "Email & Newsletter",
  social: "Social Media",
  chat: "Customer Messaging",
  messaging: "Customer Messaging",
  analytics: "Analytics",
  feedback: "Analytics",
  enrichment: "Contact Enrichment",
  ads: "Advertising",
  discovery: "Discovery",
  verification: "Verification",
};

export function categoryLabel(category: string): string {
  return (
    CATEGORY_LABELS[category] ??
    category
      .split("_")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ")
  );
}

const CATEGORY_ICONS: Record<string, ComponentType<{ className?: string }>> = {
  crm: Building2,
  email_marketing: Mail,
  newsletter: Mail,
  social: Share2,
  chat: MessageCircle,
  messaging: MessageCircle,
  analytics: BarChart3,
  feedback: MessageSquareText,
  enrichment: Contact,
  ads: Megaphone,
  discovery: Search,
  verification: ShieldCheck,
};

export function providerIcon(_provider: IntegrationProvider, category: string): ComponentType<{ className?: string }> {
  return CATEGORY_ICONS[category] ?? Plug;
}

/** Real per-tenant-connection providers only (see REAL_PROVIDERS in apps/api/src/routes/integrations.ts) — every other key falls back to a plain registry-only description built from the API's own label/category. */
export const PROVIDER_FORM_SPECS: Partial<Record<IntegrationProvider, ProviderFormSpec>> = {
  listmonk: {
    description: "Connect your own Listmonk server so its lists and campaigns can be used from this project.",
    configFields: [
      { key: "baseUrl", label: "Base URL", placeholder: "https://listmonk.yourcompany.example", required: true, type: "url" },
      { key: "apiUser", label: "API username", placeholder: "api-user", required: true },
    ],
    secretLabel: "API key",
    secretPlaceholder: "Listmonk API key",
    secretHelp: "Your API key is encrypted before storage and is never displayed again.",
    connectStyle: "generic",
  },
  chatwoot: {
    description: "Connect Chatwoot live chat so contacts from website conversations show up in this project's leads.",
    configFields: [
      { key: "baseUrl", label: "Base URL", placeholder: "https://chat.yourcompany.example", required: true, type: "url" },
      { key: "accountId", label: "Account ID", placeholder: "1", required: true },
      { key: "websiteToken", label: "Website token (optional)", placeholder: "For the chat widget embed snippet" },
    ],
    secretLabel: "API access token",
    secretPlaceholder: "Chatwoot API access token",
    secretHelp: "Your access token is encrypted before storage and is never displayed again.",
    connectStyle: "generic",
  },
  postiz: {
    description: "Connect the Postiz organization you've already created so approved social posts can be scheduled and published.",
    configFields: [{ key: "baseUrl", label: "Base URL", placeholder: "https://postiz.yourcompany.example", required: true, type: "url" }],
    secretLabel: "API key",
    secretPlaceholder: "Postiz API key",
    secretHelp: "Verified live against Postiz before it's stored — your key is encrypted at rest and never displayed again.",
    connectStyle: "postiz",
  },
  hunter: {
    description: "Find and verify email addresses for your prospects' companies via Hunter's Domain Search.",
    configFields: [],
    secretLabel: "API key",
    secretPlaceholder: "Hunter API key",
    secretHelp: "Your API key is encrypted before storage and is never displayed again.",
    connectStyle: "generic",
  },
  apollo: {
    description: "Search Apollo's people/company database to find decision-makers at your target companies.",
    configFields: [],
    secretLabel: "API key",
    secretPlaceholder: "Apollo API key",
    secretHelp: "Your API key is encrypted before storage and is never displayed again.",
    connectStyle: "generic",
  },
  google: {
    description: "Use Google Programmable Search to discover and research companies that match your ideal customer.",
    configFields: [{ key: "engineId", label: "Search Engine ID (cx)", placeholder: "Your Programmable Search Engine ID", required: true }],
    secretLabel: "API key",
    secretPlaceholder: "Google Custom Search API key",
    secretHelp: "Your API key is encrypted before storage and is never displayed again.",
    connectStyle: "generic",
  },
  people_data_labs: {
    description: "Enrich companies and contacts with firmographic and person data from People Data Labs.",
    configFields: [],
    secretLabel: "API key",
    secretPlaceholder: "People Data Labs API key",
    secretHelp: "Your API key is encrypted before storage and is never displayed again.",
    connectStyle: "generic",
  },
  abstract_api: {
    description: "Verify email addresses and phone numbers before they're used for outreach.",
    configFields: [],
    secretLabel: "API key",
    secretPlaceholder: "Abstract API key",
    secretHelp: "Your API key is encrypted before storage and is never displayed again.",
    connectStyle: "generic",
  },
};

/** Honest fallback copy for a `real: true` provider with no dedicated form spec yet (clearbit/google_ads/meta_ads/whatsapp_business) — a plain secret field only, since none of these need non-secret config today and none has a working health-check client module yet. */
export function fallbackRealProviderSpec(label: string): ProviderFormSpec {
  return {
    description: `Store a ${label} credential for this project. Automated health verification for ${label} is not implemented yet, so Test Connection will honestly report that until it is.`,
    configFields: [],
    secretLabel: "API key / token",
    secretPlaceholder: `${label} API key`,
    secretHelp: "Your credential is encrypted before storage and is never displayed again.",
    connectStyle: "generic",
  };
}

export const REGISTRY_ONLY_NOTE =
  "Available in the integration catalog. External connection support is not implemented yet.";

/** One-line card description — real spec copy when one exists, an honest fallback otherwise. Never invents a capability. */
export function cardDescription(integration: { provider: IntegrationProvider; label: string; real: boolean }): string {
  const spec = PROVIDER_FORM_SPECS[integration.provider];
  if (spec) return spec.description;
  if (integration.real) return fallbackRealProviderSpec(integration.label).description;
  return `${integration.label} is listed in the integration catalog.`;
}
