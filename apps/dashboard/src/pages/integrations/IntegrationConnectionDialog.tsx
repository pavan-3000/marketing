// Provider-aware connection dialog for the Integrations marketplace.
// Replaces the old generic "paste raw JSON config + secret" form
// (apps/dashboard/src/pages/IntegrationsPage.tsx, pre-redesign) with real
// per-provider fields built from each provider's actual backend handler
// (see providerMeta.ts's doc comment for exactly which files were
// inspected). Every action here calls a real, existing endpoint — nothing
// here invents a new API, changes a provider's identifier, or fabricates a
// success/health state.
import { useEffect, useId, useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/Dialog";
import { Button } from "../../ui/Button";
import { Field, Label } from "../../ui/Field";
import { Input, Textarea } from "../../ui/Input";
import { Collapsible } from "../../ui/Collapsible";
import { Badge } from "../../ui/Badge";
import { api, ApiError } from "../../api/client";
import type { IntegrationConnectResponse, IntegrationEntry, IntegrationHealthCheckResponse } from "../../api/types";
import { categoryLabel, fallbackRealProviderSpec, PROVIDER_FORM_SPECS, providerIcon } from "./providerMeta";
import { IntegrationStatusBadge } from "./IntegrationStatusBadge";

interface PostizStatus {
  provider: "postiz";
  status: string;
  baseUrl: string | null;
  organization: { id: string; name: string } | null;
  updatedAt: string | null;
}

export function IntegrationConnectionDialog({
  integration,
  tenantId,
  projectId,
  onOpenChange,
  onChanged,
}: {
  /** null closes the dialog. */
  integration: IntegrationEntry | null;
  tenantId: string;
  projectId: string;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void | Promise<void>;
}) {
  const open = integration !== null;
  const base = `/tenants/${tenantId}/projects/${projectId}/integrations`;
  const secretInputId = useId();

  const [configValues, setConfigValues] = useState<Record<string, string>>({});
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedValue, setAdvancedValue] = useState(""); // listmonk: JSON textarea; chatwoot: plain token text
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [lastHealth, setLastHealth] = useState<IntegrationHealthCheckResponse | null>(null);

  const [disconnecting, setDisconnecting] = useState(false);

  const [postizStatus, setPostizStatus] = useState<PostizStatus | null>(null);

  const provider = integration?.provider ?? null;
  const spec = integration
    ? (PROVIDER_FORM_SPECS[integration.provider] ?? (integration.real ? fallbackRealProviderSpec(integration.label) : null))
    : null;
  const isPostiz = provider === "postiz";

  // Reset all draft state whenever the dialog opens for a (possibly new) provider.
  useEffect(() => {
    if (!integration) return;
    const initialConfig: Record<string, string> = {};
    for (const f of spec?.configFields ?? []) {
      const v = integration.config?.[f.key];
      initialConfig[f.key] = typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
    }
    setConfigValues(initialConfig);
    setSecret("");
    setShowSecret(false);
    setAdvancedOpen(false);
    setAdvancedValue("");
    setFieldErrors({});
    setSaveError(null);
    setTestError(null);
    setLastHealth(null);
    setPostizStatus(null);

    if (integration.provider === "postiz") {
      api
        .get<PostizStatus>(`${base}/postiz`)
        .then(setPostizStatus)
        .catch(() => {
          // Non-fatal: the card's own status badge already came from the
          // real registry GET; this just adds the organization name when
          // available. A failure here never blocks the dialog.
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [integration?.provider, open]);

  if (!integration || !spec) return null;

  const Icon = providerIcon(integration.provider, integration.category);
  const postizConnected = isPostiz && (postizStatus?.status === "connected" || integration.status === "connected");

  function setConfigField(key: string, value: string) {
    setConfigValues((prev) => ({ ...prev, [key]: value }));
  }

  async function handleSave() {
    if (!integration || !spec) return;
    setSaveError(null);

    // Validate required config fields.
    const errors: Record<string, string> = {};
    for (const f of spec.configFields) {
      if (f.required && !configValues[f.key]?.trim()) errors[f.key] = `${f.label} is required.`;
    }

    if (isPostiz) {
      const baseUrl = configValues.baseUrl?.trim();
      const apiKey = secret.trim();
      if (!baseUrl) errors.baseUrl = "Base URL is required.";
      if (!apiKey) errors.secret = "API key is required to connect Postiz.";
      setFieldErrors(errors);
      if (Object.keys(errors).length > 0) return;

      setSaving(true);
      try {
        await api.post<{ integration: { id: string; provider: string; status: string }; organization: { id: string; name: string } }>(
          `${base}/postiz/connect`,
          { baseUrl, apiKey },
        );
        setSecret("");
        await onChanged();
        onOpenChange(false);
      } catch (err) {
        setSaveError(err instanceof ApiError ? err.message : "Could not connect Postiz.");
      } finally {
        setSaving(false);
      }
      return;
    }

    // Advanced extra-credential field requires a fresh secret too — there is
    // no way to update it alone while preserving an existing encrypted
    // secret (the backend only ever stores ONE opaque secret string).
    if (advancedValue.trim() && !secret.trim()) {
      errors.advanced = "Enter your API key/token above to also save this advanced field.";
    }

    let parsedAdvanced: unknown;
    if (advancedValue.trim() && integration.provider === "listmonk") {
      try {
        parsedAdvanced = JSON.parse(advancedValue);
      } catch {
        errors.advanced = "Advanced field must be valid JSON, e.g. {\"sendgridPublicKey\": \"...\"}.";
      }
    }

    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    const config: Record<string, unknown> = {};
    for (const f of spec.configFields) {
      const v = configValues[f.key]?.trim();
      if (v) config[f.key] = v;
    }

    let secretPayload: string | undefined;
    const trimmedSecret = secret.trim();
    if (trimmedSecret) {
      if (advancedValue.trim() && integration.provider === "listmonk") {
        secretPayload = JSON.stringify({ apiKey: trimmedSecret, webhookVerification: parsedAdvanced });
      } else if (advancedValue.trim() && integration.provider === "chatwoot") {
        secretPayload = JSON.stringify({ apiAccessToken: trimmedSecret, widgetHmacToken: advancedValue.trim() });
      } else {
        secretPayload = trimmedSecret;
      }
    }

    setSaving(true);
    try {
      await api.post<IntegrationConnectResponse>(`${base}/${integration.provider}/connect`, {
        config,
        ...(secretPayload !== undefined ? { secret: secretPayload } : {}),
      });
      setSecret("");
      setAdvancedValue("");
      await onChanged();
      onOpenChange(false);
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Could not save this integration.");
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    if (!integration) return;
    setTestError(null);
    setTesting(true);
    try {
      const res = await api.post<IntegrationHealthCheckResponse>(`${base}/${integration.provider}/health-check`);
      setLastHealth(res);
      await onChanged();
    } catch (err) {
      setTestError(err instanceof ApiError ? err.message : "Could not run the health check.");
    } finally {
      setTesting(false);
    }
  }

  async function handleDisconnect() {
    setSaveError(null);
    setDisconnecting(true);
    try {
      await api.post(`${base}/postiz/disconnect`);
      await onChanged();
      onOpenChange(false);
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Could not disconnect Postiz.");
    } finally {
      setDisconnecting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && !disconnecting && onOpenChange(next)}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="flex size-9 items-center justify-center rounded-control bg-surface-muted text-muted-foreground [&_svg]:size-4.5" aria-hidden="true">
              <Icon />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <DialogTitle>{integration.label}</DialogTitle>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone="outline">{categoryLabel(integration.category)}</Badge>
                <IntegrationStatusBadge integration={integration} />
              </div>
            </div>
          </div>
          <DialogDescription>{spec.description}</DialogDescription>
        </DialogHeader>

        {isPostiz && postizConnected ? (
          <section className="flex flex-col gap-3 rounded-control border border-border bg-surface-muted px-4 py-3.5">
            <h4 className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Connection</h4>
            <p className="m-0 text-body-sm text-foreground">
              Connected to Postiz organization{" "}
              <strong>{postizStatus?.organization?.name ?? "(name not loaded)"}</strong>
              {postizStatus?.baseUrl ? (
                <>
                  {" "}at <span className="font-mono text-body-sm">{postizStatus.baseUrl}</span>
                </>
              ) : null}
              .
            </p>
            <p className="m-0 text-caption text-muted-foreground">
              Postiz allows only one connected organization per workspace. Disconnect before connecting a different
              one.
            </p>
          </section>
        ) : (
          <>
            {spec.configFields.length > 0 ? (
              <section className="flex flex-col gap-3">
                <h4 className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Connection configuration</h4>
                {spec.configFields.map((f) => (
                  <Field key={f.key} label={f.label} required={f.required} error={fieldErrors[f.key]}>
                    <Input
                      value={configValues[f.key] ?? ""}
                      onChange={(e) => setConfigField(f.key, e.target.value)}
                      placeholder={f.placeholder}
                      type={f.type === "url" ? "url" : "text"}
                    />
                  </Field>
                ))}
              </section>
            ) : null}

            <section className="flex flex-col gap-3">
              <h4 className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Credentials</h4>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={secretInputId}>
                  {spec.secretLabel}
                  {isPostiz ? (
                    <span className="ml-0.5 text-danger-fg" aria-hidden="true">
                      *
                    </span>
                  ) : null}
                </Label>
                <div className="relative">
                  <Input
                    id={secretInputId}
                    type={showSecret ? "text" : "password"}
                    value={secret}
                    onChange={(e) => setSecret(e.target.value)}
                    placeholder={integration.hasSecret ? "Leave blank to keep the existing credential" : spec.secretPlaceholder}
                    autoComplete="off"
                    className="pr-10"
                    aria-describedby={`${secretInputId}-help`}
                    aria-invalid={fieldErrors.secret ? true : undefined}
                    aria-required={isPostiz || undefined}
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret((v) => !v)}
                    aria-label={showSecret ? "Hide credential" : "Show credential"}
                    className="focus-ring absolute top-1/2 right-2 -translate-y-1/2 rounded-control p-1 text-muted-foreground hover:text-foreground"
                  >
                    {showSecret ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
                  </button>
                </div>
                <p id={`${secretInputId}-help`} className="m-0 text-caption text-muted-foreground">
                  {spec.secretHelp}
                </p>
                {fieldErrors.secret ? (
                  <p role="alert" className="m-0 text-caption font-medium text-danger-fg">
                    {fieldErrors.secret}
                  </p>
                ) : null}
              </div>
              {integration.hasSecret ? (
                <p className="m-0 text-caption text-muted-foreground">
                  A credential is already on file (encrypted — never shown again). Leave this blank to keep it and
                  only update the fields above.
                </p>
              ) : null}
            </section>

            {(integration.provider === "listmonk" || integration.provider === "chatwoot") && !isPostiz ? (
              <Collapsible
                title="Advanced"
                description={
                  integration.provider === "listmonk"
                    ? "Optional bounce/complaint webhook verification material (SendGrid/Postmark), as JSON"
                    : "Optional widget identity-verification HMAC token"
                }
                open={advancedOpen}
                onOpenChange={setAdvancedOpen}
              >
                <Field
                  label={integration.provider === "listmonk" ? "Webhook verification (JSON)" : "Widget HMAC token"}
                  error={fieldErrors.advanced}
                  help="Requires entering your API key/token above too — the stored credential is a single encrypted value, so both are saved together."
                >
                  {integration.provider === "listmonk" ? (
                    <Textarea
                      value={advancedValue}
                      onChange={(e) => setAdvancedValue(e.target.value)}
                      placeholder='{"sendgridPublicKey": "..."} or {"postmarkUsername": "...", "postmarkPassword": "..."}'
                      rows={3}
                    />
                  ) : (
                    <Input value={advancedValue} onChange={(e) => setAdvancedValue(e.target.value)} placeholder="Widget HMAC token" />
                  )}
                </Field>
              </Collapsible>
            ) : null}
          </>
        )}

        <section className="flex flex-col gap-2 rounded-control border border-border bg-surface-muted px-4 py-3.5">
          <h4 className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Connection health</h4>
          {lastHealth ? (
            <p className="m-0 text-body-sm text-foreground">
              Last check just now:{" "}
              <strong>
                {lastHealth.status === "connected"
                  ? "Connected"
                  : lastHealth.status === "integration_not_yet_implemented"
                    ? "Not yet implemented"
                    : lastHealth.status === "not_configured"
                      ? "Not configured"
                      : "Error"}
              </strong>
              {lastHealth.detail ? ` — ${lastHealth.detail}` : ""}
              {lastHealth.note ? ` ${lastHealth.note}` : ""}
            </p>
          ) : (
            <p className="m-0 text-body-sm text-muted-foreground">
              {integration.status === "connected"
                ? "This integration last passed a real health check."
                : integration.status === "error"
                  ? "The last real health check failed. Fix the credential above, then retry."
                  : integration.status === "pending_setup"
                    ? "Saved, but not yet verified — run Test Connection to confirm it actually works."
                    : "Not connected yet."}
            </p>
          )}
          {testError ? <p className="m-0 text-body-sm text-danger-fg">{testError}</p> : null}
        </section>

        {saveError ? <p role="alert" className="m-0 rounded-control bg-danger-bg px-3 py-2.5 text-body text-danger-fg">{saveError}</p> : null}

        <DialogFooter>
          {isPostiz && postizConnected ? (
            <Button variant="danger" onClick={handleDisconnect} loading={disconnecting} disabled={saving || testing}>
              Disconnect
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={saving || testing || disconnecting}>
            Cancel
          </Button>
          <Button variant="secondary" onClick={handleTest} loading={testing} disabled={saving || disconnecting || integration.status === "not_connected"}>
            Test Connection
          </Button>
          {!(isPostiz && postizConnected) ? (
            <Button onClick={handleSave} loading={saving} disabled={testing || disconnecting}>
              {isPostiz ? "Connect & Verify" : "Save Connection"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
