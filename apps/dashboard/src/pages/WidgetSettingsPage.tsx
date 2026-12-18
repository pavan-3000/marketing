import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { CheckCircle2, Circle, Globe, Laptop, Smartphone, TriangleAlert } from "lucide-react";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { engagementTabs } from "./engagement/engagementTabs";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  CodeBlock,
  CopyField,
  Field,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Stepper,
  Switch,
  Textarea,
  type Step,
} from "../ui";
import { api, ApiError, API_BASE_URL } from "../api/client";
import type { Project } from "../api/types";

/* ------------------------------------------------------------------ */
/* Website Lead Capture Studio                                         */
/*                                                                      */
/* Redesign of the old minimal Website Widget settings page into a      */
/* 4-step, beginner-friendly form builder. Backed by TWO new real,      */
/* additive project columns (packages/db/migrations/                   */
/* 731_add_widget_form_builder.sql): widget_form_fields (the dynamic    */
/* field list) and widget_appearance (layout/color/copy), plus the      */
/* existing widget_booking_link_url/widget_thank_you_message columns    */
/* (065) which are reused unchanged. A project with none of this saved  */
/* yet (every project created before this change) still renders and     */
/* works via the server-side legacy fallback (apps/api/src/lib/         */
/* widgetFormFields.ts's legacyFieldsFor()).                            */
/* ------------------------------------------------------------------ */

type FieldType = "text" | "email" | "tel" | "textarea" | "select" | "checkbox";
type MapsTo = "name" | "email" | "company" | "message" | null;

interface WidgetField {
  id: string;
  mapsTo: MapsTo;
  type: FieldType;
  label: string;
  placeholder?: string;
  required: boolean;
  options?: string[];
}

interface WidgetAppearance {
  layout: "inline" | "popup";
  title?: string;
  description?: string;
  submitButtonText?: string;
  brandColor?: string;
  borderRadius?: number;
  theme: "light" | "dark";
  logoUrl?: string;
}

interface ProjectWithStudioConfig extends Project {
  widget_qualifying_question: string | null;
  widget_booking_link_url: string | null;
  widget_thank_you_message: string | null;
  widget_form_fields: WidgetField[] | null;
  widget_appearance: WidgetAppearance | null;
  widget_template: string | null;
}

interface AnalyticsSummary {
  viewsTracked: boolean;
  views: number;
  submissions: number;
  testSubmissions: number;
  conversionRate: number | null;
  installationStatus: "not_installed" | "detected" | "verified";
}

const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  text: "Short text",
  email: "Email address",
  tel: "Phone number",
  textarea: "Long text (paragraph)",
  select: "Dropdown",
  checkbox: "Checkbox",
};

function newFieldId(): string {
  return `f_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function mkField(id: string, mapsTo: MapsTo, type: FieldType, label: string, required: boolean, placeholder?: string): WidgetField {
  return { id, mapsTo, type, label, required, placeholder };
}

const TEMPLATES: Record<string, { label: string; description: string; recommended?: boolean; build: () => WidgetField[] }> = {
  quick_contact: {
    label: "Quick Contact",
    description: "Full name, business email, and a message box.",
    build: () => [
      mkField("name", "name", "text", "Full name", true),
      mkField("email", "email", "email", "Business email", true),
      mkField("message", "message", "textarea", "Message", true, "How can we help?"),
    ],
  },
  consultation: {
    label: "Get a Consultation",
    description: "Recommended for most businesses — enough detail to follow up well.",
    recommended: true,
    build: () => [
      mkField("name", "name", "text", "Full name", true),
      mkField("email", "email", "email", "Business email", true),
      mkField("company", "company", "text", "Company name", false),
      mkField("phone", null, "tel", "Phone number", false),
      mkField("help_needed", null, "textarea", "What would you like help with?", false),
    ],
  },
  quote: {
    label: "Request a Quote",
    description: "For visitors ready to describe a project and get pricing.",
    build: () => [
      mkField("name", "name", "text", "Full name", true),
      mkField("email", "email", "email", "Business email", true),
      mkField("company", "company", "text", "Company name", false),
      mkField("phone", null, "tel", "Phone number", false),
      mkField("project_details", null, "textarea", "Describe your project or requirements", true),
    ],
  },
  custom: {
    label: "Custom Form",
    description: "Start from a blank form and build it your own way.",
    build: () => [mkField("name", "name", "text", "Full name", true), mkField("email", "email", "email", "Business email", true)],
  },
};

const DEFAULT_APPEARANCE: WidgetAppearance = {
  layout: "inline",
  title: "Get in touch",
  description: "We'd love to hear from you. Fill out the form and we'll be in touch soon.",
  submitButtonText: "Send",
  theme: "light",
  borderRadius: 8,
};

function hasIdentityField(fields: WidgetField[]): boolean {
  return fields.some((f) => f.mapsTo === "name" || f.mapsTo === "email");
}

function isValidHexColor(v: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(v);
}

function isValidHttpUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function apiOrigin(): string {
  return API_BASE_URL.replace(/\/api\/v1\/?$/, "");
}

/* ------------------------------ Preview ------------------------------ */

function FieldPreview({ field, value, onChange, error }: { field: WidgetField; value: string; onChange: (v: string) => void; error?: string }) {
  const commonProps = { "aria-invalid": error ? true : undefined } as const;
  return (
    <label className="flex flex-col gap-1 text-left">
      <span className="text-body-sm font-medium text-foreground">
        {field.label}
        {field.required ? (
          <span className="ml-0.5 text-danger-fg" aria-hidden="true">
            *
          </span>
        ) : null}
      </span>
      {field.type === "textarea" ? (
        <Textarea value={value} onChange={(e) => onChange(e.target.value)} placeholder={field.placeholder} rows={3} {...commonProps} />
      ) : field.type === "select" ? (
        <select
          className="h-9 w-full rounded-control border border-border-strong bg-surface px-3 font-sans text-body text-foreground shadow-xs"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">{field.placeholder ?? "Choose one..."}</option>
          {(field.options ?? []).map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      ) : field.type === "checkbox" ? (
        <span className="flex items-center gap-2">
          <Checkbox checked={value === "true"} onCheckedChange={(c) => onChange(c === true ? "true" : "false")} />
          <span className="text-body-sm text-muted-foreground">{field.placeholder ?? "Yes"}</span>
        </span>
      ) : (
        <Input type={field.type === "email" ? "email" : field.type === "tel" ? "tel" : "text"} value={value} onChange={(e) => onChange(e.target.value)} placeholder={field.placeholder} {...commonProps} />
      )}
      {error ? (
        <span role="alert" className="text-caption font-medium text-danger-fg">
          {error}
        </span>
      ) : null}
    </label>
  );
}

function LivePreviewForm({
  fields,
  appearance,
  values,
  onChange,
  errors,
  onSubmit,
  submitting,
  thankYou,
  logoUrl,
}: {
  fields: WidgetField[];
  appearance: WidgetAppearance;
  values: Record<string, string>;
  onChange: (id: string, v: string) => void;
  errors: Record<string, string>;
  onSubmit: () => void;
  submitting: boolean;
  thankYou: string | null;
  logoUrl: string | null;
}) {
  const radius = appearance.borderRadius ?? 8;
  const isDark = appearance.theme === "dark";
  return (
    <div
      style={{ borderRadius: radius }}
      className={`mx-auto w-full max-w-md border p-5 shadow-card ${isDark ? "border-neutral-700 bg-neutral-900 text-neutral-50" : "border-border bg-surface text-foreground"}`}
    >
      {logoUrl ? <img src={logoUrl} alt="" className="mb-3 h-8 object-contain" /> : null}
      <h3 className="m-0 font-heading text-title-sm font-semibold">{appearance.title || "Get in touch"}</h3>
      {appearance.description ? <p className={`mt-1 mb-4 text-body-sm ${isDark ? "text-neutral-300" : "text-muted-foreground"}`}>{appearance.description}</p> : null}
      {thankYou ? (
        <div className={`rounded-control px-3 py-3 text-body-sm ${isDark ? "bg-neutral-800" : "bg-success-bg text-success-fg"}`}>
          <Badge tone="success" className="mb-2">
            Test submission
          </Badge>
          <p className="m-0">{thankYou}</p>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {fields.map((field) => (
            <FieldPreview key={field.id} field={field} value={values[field.id] ?? ""} onChange={(v) => onChange(field.id, v)} error={errors[field.id]} />
          ))}
          <Button
            type="button"
            onClick={onSubmit}
            loading={submitting}
            style={appearance.brandColor ? { backgroundColor: appearance.brandColor, borderColor: appearance.brandColor } : undefined}
            className="mt-1 w-full"
          >
            {appearance.submitButtonText || "Send"}
          </Button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------ Page ------------------------------ */

export function WidgetSettingsPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<ProjectWithStudioConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);

  const [step, setStep] = useState(0);
  const [template, setTemplate] = useState<string>("consultation");
  const [fields, setFields] = useState<WidgetField[]>(TEMPLATES.consultation!.build());
  const [appearance, setAppearance] = useState<WidgetAppearance>(DEFAULT_APPEARANCE);
  const [bookingLinkUrl, setBookingLinkUrl] = useState("");
  const [thankYouMessage, setThankYouMessage] = useState("");

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const [previewMode, setPreviewMode] = useState<"desktop" | "mobile">("desktop");
  const [previewValues, setPreviewValues] = useState<Record<string, string>>({});
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});
  const [testThankYou, setTestThankYou] = useState<string | null>(null);
  const [testSubmitting, setTestSubmitting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [projectRes, analyticsRes] = await Promise.all([
        api.get<{ project: ProjectWithStudioConfig }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ analytics: AnalyticsSummary }>(`/tenants/${tenantId}/projects/${projectId}/widget/analytics`).catch(() => null),
      ]);
      const p = projectRes.project;
      setProject(p);
      setBookingLinkUrl(p.widget_booking_link_url ?? "");
      setThankYouMessage(p.widget_thank_you_message ?? "");
      if (p.widget_form_fields && p.widget_form_fields.length > 0) {
        setFields(p.widget_form_fields);
        setTemplate(p.widget_template ?? "custom");
      } else if (p.widget_qualifying_question) {
        // Legacy project: synthesize the same baseline the server would
        // (name/email/company/message + the one legacy question) so an
        // existing tenant sees what's actually live today, not an empty form.
        setFields([
          mkField("name", "name", "text", "Full name", false),
          mkField("email", "email", "email", "Business email", false),
          mkField("company", "company", "text", "Company name", false),
          mkField("message", "message", "textarea", "Message", false),
          mkField("devlaunch_qualifying_answer", null, "text", p.widget_qualifying_question, false),
        ]);
        setTemplate("custom");
      }
      if (p.widget_appearance) setAppearance({ ...DEFAULT_APPEARANCE, ...p.widget_appearance });
      if (analyticsRes) setAnalytics(analyticsRes.analytics);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load this project's lead capture form.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const identityOk = hasIdentityField(fields);
  const fieldIdsSeen = useMemo(() => new Set<string>(), [fields]);
  const duplicateIds = fields.filter((f) => {
    if (fieldIdsSeen.has(f.id)) return true;
    fieldIdsSeen.add(f.id);
    return false;
  });

  function applyTemplate(key: string) {
    setTemplate(key);
    const builder = TEMPLATES[key];
    if (builder) setFields(builder.build());
  }

  function updateField(id: string, patch: Partial<WidgetField>) {
    setFields((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  }

  function removeField(id: string) {
    setFields((prev) => {
      const next = prev.filter((f) => f.id !== id);
      if (!hasIdentityField(next)) return prev; // guard: never drop the last identity field
      return next;
    });
  }

  function addField() {
    setFields((prev) => [...prev, mkField(newFieldId(), null, "text", "Untitled question", false)]);
  }

  function moveField(index: number, dir: -1 | 1) {
    setFields((prev) => {
      const next = [...prev];
      const target = index + dir;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });
  }

  const brandColorError = appearance.brandColor && !isValidHexColor(appearance.brandColor) ? "Enter a 6-digit hex color like #1a73e8." : null;
  const logoUrlError = appearance.logoUrl && !isValidHttpUrl(appearance.logoUrl) ? "Enter a full URL, like https://cdn.example.com/logo.png." : null;
  const bookingLinkError = bookingLinkUrl.trim() && !isValidHttpUrl(bookingLinkUrl.trim()) ? "Enter a full URL, like https://cal.example.com/your-team." : null;

  const canSave = identityOk && duplicateIds.length === 0 && !brandColorError && !logoUrlError && !bookingLinkError && !saving;

  async function handleSave() {
    if (!tenantId || !projectId || !canSave) return;
    setSaveError(null);
    setSaving(true);
    try {
      const res = await api.patch<{ project: ProjectWithStudioConfig }>(`/tenants/${tenantId}/projects/${projectId}`, {
        widgetFormFields: fields,
        widgetAppearance: appearance,
        widgetTemplate: template,
        widgetBookingLinkUrl: bookingLinkUrl.trim() ? bookingLinkUrl.trim() : null,
        widgetThankYouMessage: thankYouMessage.trim() ? thankYouMessage.trim() : null,
      });
      setProject(res.project);
      setSavedAt(Date.now());
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Could not save your form. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleTestSubmit() {
    if (!tenantId || !projectId) return;
    setTestError(null);
    const errs: Record<string, string> = {};
    for (const f of fields) {
      if (f.required && !(previewValues[f.id] ?? "").trim()) errs[f.id] = "This field is required.";
    }
    setPreviewErrors(errs);
    if (Object.keys(errs).length > 0) return;

    setTestSubmitting(true);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/widget/test-submit`, { values: previewValues });
      setTestThankYou(thankYouMessage.trim() || "Thanks! We'll be in touch.");
    } catch (err) {
      setTestError(err instanceof ApiError ? err.message : "The test submission failed. Please try again.");
    } finally {
      setTestSubmitting(false);
    }
  }

  const snippetBase = apiOrigin();
  const publicKey = project?.public_api_key ?? "";

  function fieldHtml(f: WidgetField): string {
    const req = f.required ? " required" : "";
    const ph = f.placeholder ? ` placeholder="${f.placeholder.replace(/"/g, "&quot;")}"` : "";
    if (f.type === "textarea") return `  <label>${f.label}<textarea name="${f.id}"${req}${ph}></textarea></label>`;
    if (f.type === "select") {
      const opts = (f.options ?? []).map((o) => `    <option value="${o}">${o}</option>`).join("\n");
      return `  <label>${f.label}<select name="${f.id}"${req}>\n${opts}\n  </select></label>`;
    }
    if (f.type === "checkbox") return `  <label><input type="checkbox" name="${f.id}" value="true"${req}> ${f.label}</label>`;
    return `  <label>${f.label}<input type="${f.type}" name="${f.id}"${req}${ph}></label>`;
  }

  const installSnippet = useMemo(() => {
    if (!publicKey) return "";
    const formFieldsHtml = fields.map(fieldHtml).join("\n");
    return `<form data-devlaunch-lead-form
  data-api-base="${snippetBase}"
  data-project-key="${publicKey}"
  data-success-message="${(thankYouMessage || "Thanks! We'll be in touch.").replace(/"/g, "&quot;")}">
${formFieldsHtml}
  <button type="submit">${appearance.submitButtonText || "Send"}</button>
</form>
<script src="${snippetBase}/embed/embed.js" defer></script>`;
  }, [publicKey, fields, snippetBase, thankYouMessage, appearance.submitButtonText]);

  const steps: Step[] = [
    { label: "Build your form", description: "Choose what to ask" },
    { label: "Customize", description: "Make it match your brand" },
    { label: "Preview & test", description: "See it live" },
    { label: "Add to website", description: "Install & verify" },
  ];

  if (loadError && !project) {
    return (
      <Layout crumbs={moduleCrumbs(tenantId, projectId, "widget")}>
        <p role="alert" className="text-body-sm font-medium text-danger-fg">
          {loadError}
        </p>
      </Layout>
    );
  }

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "widget")}
      projectName={project?.name}
      secondaryNav={<WorkspaceTabs items={engagementTabs(tenantId, projectId)} activeId="widget" />}
    >
      <div data-ui className="flex flex-col gap-6 font-sans">
        <PageHeader guideId="widget" tenantId={tenantId} projectId={projectId} />
        <header className="rounded-card border border-border bg-surface p-5 shadow-card">
          <h1 className="m-0 font-heading text-title-lg font-semibold text-foreground">Turn website visitors into customers</h1>
          <p className="mt-1.5 mb-3 max-w-2xl text-body text-muted-foreground">
            Create a simple contact form for your website. Visitors can share their details, tell you what they need and become leads in
            your DevLauch workspace. No coding required.
          </p>
          <div className="flex flex-wrap items-center gap-2 text-caption font-medium text-muted-foreground">
            <span className="rounded-full bg-primary-soft px-2.5 py-1 text-primary-text">1. Create your form</span>
            <span aria-hidden="true">&rarr;</span>
            <span className="rounded-full bg-primary-soft px-2.5 py-1 text-primary-text">2. Add it to your website</span>
            <span aria-hidden="true">&rarr;</span>
            <span className="rounded-full bg-primary-soft px-2.5 py-1 text-primary-text">3. Start collecting leads</span>
          </div>
        </header>

        {project === null ? (
          <p className="text-body-sm text-muted-foreground">Loading...</p>
        ) : (
          <>
            <Card>
              <CardContent className="py-5">
                <Stepper steps={steps} current={step} />
              </CardContent>
            </Card>

            {step === 0 ? (
              <Card>
                <CardHeader>
                  <CardTitle>What would you like to ask your visitors?</CardTitle>
                  <CardDescription>Choose the information you need from potential customers. You can change these fields anytime.</CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-5">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    {Object.entries(TEMPLATES).map(([key, t]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => applyTemplate(key)}
                        className={`focus-ring flex flex-col gap-1 rounded-control border p-3 text-left ${template === key ? "border-primary bg-primary-soft/40" : "border-border-strong bg-surface hover:bg-surface-sunken"}`}
                      >
                        <span className="flex items-center gap-1.5 text-body-sm font-semibold text-foreground">
                          {t.label}
                          {t.recommended ? <Badge tone="brand">Recommended</Badge> : null}
                        </span>
                        <span className="text-caption text-muted-foreground">{t.description}</span>
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-col gap-3">
                    {fields.map((f, i) => (
                      <div key={f.id} className="flex flex-col gap-2 rounded-control border border-border bg-surface p-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <Input value={f.label} onChange={(e) => updateField(f.id, { label: e.target.value })} className="max-w-xs" aria-label="Field label" />
                          <Select value={f.type} onValueChange={(v) => updateField(f.id, { type: v as FieldType })}>
                            <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              {Object.entries(FIELD_TYPE_LABELS).map(([val, label]) => (
                                <SelectItem key={val} value={val}>{label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <label className="flex items-center gap-1.5 text-body-sm">
                            <Checkbox checked={f.required} onCheckedChange={(c) => updateField(f.id, { required: c === true })} />
                            Required
                          </label>
                          {f.mapsTo ? <Badge tone="info">Maps to: {f.mapsTo}</Badge> : null}
                          <div className="ml-auto flex items-center gap-1">
                            <Button variant="ghost" size="icon-sm" onClick={() => moveField(i, -1)} disabled={i === 0} aria-label="Move up">↑</Button>
                            <Button variant="ghost" size="icon-sm" onClick={() => moveField(i, 1)} disabled={i === fields.length - 1} aria-label="Move down">↓</Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => removeField(f.id)}
                              disabled={f.mapsTo !== null && fields.filter((x) => x.mapsTo === "name" || x.mapsTo === "email").length <= 1 && (f.mapsTo === "name" || f.mapsTo === "email")}
                            >
                              Remove
                            </Button>
                          </div>
                        </div>
                        <Input
                          value={f.placeholder ?? ""}
                          onChange={(e) => updateField(f.id, { placeholder: e.target.value })}
                          placeholder="Placeholder text (optional)"
                          className="max-w-sm"
                        />
                        {f.type === "select" ? (
                          <Input
                            value={(f.options ?? []).join(", ")}
                            onChange={(e) => updateField(f.id, { options: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })}
                            placeholder="Dropdown options, comma separated"
                          />
                        ) : null}
                      </div>
                    ))}
                    <Button variant="secondary" onClick={addField} className="w-fit">+ Add a field</Button>
                  </div>

                  {!identityOk ? (
                    <p role="alert" className="flex items-center gap-1.5 text-caption font-medium text-danger-fg">
                      <TriangleAlert className="size-4" aria-hidden="true" /> Your form needs at least a name or an email field so leads can be identified.
                    </p>
                  ) : null}
                </CardContent>
              </Card>
            ) : null}

            {step === 1 ? (
              <Card>
                <CardHeader>
                  <CardTitle>Make the form look like your brand</CardTitle>
                  <CardDescription>These settings only affect this form — your overall workspace branding stays in Branding &amp; Profile.</CardDescription>
                </CardHeader>
                <CardContent className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <Field label="Layout">
                    <Select value={appearance.layout} onValueChange={(v) => setAppearance((a) => ({ ...a, layout: v as "inline" | "popup" }))}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="inline">Embedded in the page</SelectItem>
                        <SelectItem value="popup">Floating popup</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Appearance">
                    <Select value={appearance.theme} onValueChange={(v) => setAppearance((a) => ({ ...a, theme: v as "light" | "dark" }))}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="light">Light</SelectItem>
                        <SelectItem value="dark">Dark</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Form title">
                    <Input value={appearance.title ?? ""} onChange={(e) => setAppearance((a) => ({ ...a, title: e.target.value }))} maxLength={200} />
                  </Field>
                  <Field label="Submit button text">
                    <Input value={appearance.submitButtonText ?? ""} onChange={(e) => setAppearance((a) => ({ ...a, submitButtonText: e.target.value }))} maxLength={60} />
                  </Field>
                  <Field label="Short description" className="lg:col-span-2">
                    <Textarea value={appearance.description ?? ""} onChange={(e) => setAppearance((a) => ({ ...a, description: e.target.value }))} maxLength={1000} rows={2} />
                  </Field>
                  <Field label="Brand color" help="Leave blank to use your workspace's default color (see Branding &amp; Profile)." error={brandColorError}>
                    <Input value={appearance.brandColor ?? ""} onChange={(e) => setAppearance((a) => ({ ...a, brandColor: e.target.value }))} placeholder="#1a73e8" maxLength={7} />
                  </Field>
                  <Field label="Logo URL" help="Leave blank to use your workspace logo." error={logoUrlError}>
                    <Input value={appearance.logoUrl ?? ""} onChange={(e) => setAppearance((a) => ({ ...a, logoUrl: e.target.value }))} placeholder="https://cdn.example.com/logo.png" maxLength={1000} />
                  </Field>
                  <Field label="Border radius" help="How rounded the form's corners are, in pixels.">
                    <Input type="number" min={0} max={32} value={appearance.borderRadius ?? 8} onChange={(e) => setAppearance((a) => ({ ...a, borderRadius: Number(e.target.value) }))} />
                  </Field>
                  <Field label="Booking link URL (optional)" help="Shown after a visitor submits, so they can book a call." error={bookingLinkError} className="lg:col-span-2">
                    <Input value={bookingLinkUrl} onChange={(e) => setBookingLinkUrl(e.target.value)} placeholder="https://cal.example.com/your-team" maxLength={500} />
                  </Field>
                  <Field label="Thank-you message" className="lg:col-span-2">
                    <Textarea value={thankYouMessage} onChange={(e) => setThankYouMessage(e.target.value)} placeholder="Thanks! We'll be in touch." maxLength={2000} rows={2} />
                  </Field>
                </CardContent>
              </Card>
            ) : null}

            {step === 2 ? (
              <Card>
                <CardHeader>
                  <CardTitle>See what your visitors will experience</CardTitle>
                  <CardDescription>This preview updates instantly. Try a real test submission — it's saved as a lead but never counted as a real conversion.</CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  <div className="flex items-center gap-2">
                    <Button variant={previewMode === "desktop" ? "primary" : "secondary"} size="sm" onClick={() => setPreviewMode("desktop")}>
                      <Laptop /> Desktop
                    </Button>
                    <Button variant={previewMode === "mobile" ? "primary" : "secondary"} size="sm" onClick={() => setPreviewMode("mobile")}>
                      <Smartphone /> Mobile
                    </Button>
                  </div>
                  <div className={previewMode === "mobile" ? "mx-auto w-[380px] rounded-[24px] border-8 border-neutral-800 bg-neutral-800 p-2" : "w-full"}>
                    <LivePreviewForm
                      fields={fields}
                      appearance={appearance}
                      values={previewValues}
                      onChange={(id, v) => setPreviewValues((p) => ({ ...p, [id]: v }))}
                      errors={previewErrors}
                      onSubmit={handleTestSubmit}
                      submitting={testSubmitting}
                      thankYou={testThankYou}
                      logoUrl={appearance.logoUrl ?? null}
                    />
                  </div>
                  {testError ? (
                    <p role="alert" className="text-center text-caption font-medium text-danger-fg">{testError}</p>
                  ) : null}
                  {testThankYou ? (
                    <div className="flex flex-col items-center gap-2">
                      <p className="text-center text-caption text-muted-foreground">
                        This test lead was saved to your CRM and marked as a test — it will never be counted in your conversion analytics.
                      </p>
                      <Button variant="ghost" size="sm" onClick={() => { setTestThankYou(null); setPreviewValues({}); }}>
                        Try again
                      </Button>
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            ) : null}

            {step === 3 ? (
              <>
                <Card>
                  <CardHeader>
                    <CardTitle>Your form is ready. Let's add it to your website.</CardTitle>
                    <CardDescription>Paste this where you want the form to appear on your site — no other setup needed.</CardDescription>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-4">
                    {!publicKey ? (
                      <p className="text-body-sm text-muted-foreground">Save your form first to generate install code.</p>
                    ) : (
                      <>
                        <CodeBlock code={installSnippet} language="HTML" title="Paste this into your website" />
                        <CopyField label="Form widget URL (public key)" value={publicKey} />
                        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                          <div className="rounded-control border border-border bg-surface-muted p-3 text-body-sm">
                            <p className="m-0 font-semibold text-foreground">Plain HTML / any website</p>
                            <p className="mt-1 mb-0 text-muted-foreground">Paste the code above right before the closing <code>&lt;/body&gt;</code> tag, or anywhere you want the form to appear.</p>
                          </div>
                          <div className="rounded-control border border-border bg-surface-muted p-3 text-body-sm">
                            <p className="m-0 font-semibold text-foreground">WordPress</p>
                            <p className="mt-1 mb-0 text-muted-foreground">Add a "Custom HTML" block in the page editor and paste the code above into it.</p>
                          </div>
                          <div className="rounded-control border border-border bg-surface-muted p-3 text-body-sm lg:col-span-2">
                            <p className="m-0 font-semibold text-foreground">React / Next.js</p>
                            <p className="mt-1 mb-0 text-muted-foreground">
                              Render the same markup inside your component with <code>dangerouslySetInnerHTML</code> or as plain JSX, and load{" "}
                              <code>{snippetBase}/embed/embed.js</code> once via <code>next/script</code> (or a <code>&lt;script&gt;</code> tag) with the{" "}
                              <code>defer</code> attribute.
                            </p>
                          </div>
                        </div>
                      </>
                    )}

                    <div className="rounded-control border border-border p-3">
                      <p className="m-0 text-body-sm font-semibold text-foreground">Installation status</p>
                      {!project.public_widget_enabled ? (
                        <Badge tone="warning" className="mt-2">Public form is turned off — turn it on below to go live</Badge>
                      ) : analytics?.installationStatus === "verified" ? (
                        <Badge tone="success" className="mt-2"><CheckCircle2 /> Installation verified — at least one real visitor has submitted this form</Badge>
                      ) : analytics?.installationStatus === "detected" ? (
                        <Badge tone="info" className="mt-2"><Globe /> Installation detected — your website has fetched this form's settings, but no one has submitted it yet</Badge>
                      ) : (
                        <Badge tone="neutral" className="mt-2"><Circle /> Not installed yet — we haven't seen your website request this form's settings</Badge>
                      )}
                      <p className="mt-2 mb-0 text-caption text-muted-foreground">
                        "Detected" and "Verified" are based on real activity only — never guessed. If visitors can't see your form, make sure your
                        site's exact web address is on the allowed list in this project's settings, and that the public form is turned on.
                      </p>
                    </div>

                    <div className="flex items-center gap-3 rounded-control border border-border p-3">
                      <Switch
                        checked={Boolean(project.public_widget_enabled)}
                        onCheckedChange={async (checked) => {
                          if (!tenantId || !projectId) return;
                          const res = await api.patch<{ project: ProjectWithStudioConfig }>(`/tenants/${tenantId}/projects/${projectId}`, { publicWidgetEnabled: checked });
                          setProject(res.project);
                        }}
                      />
                      <div>
                        <p className="m-0 text-body-sm font-medium text-foreground">Publicly accept submissions</p>
                        <p className="m-0 text-caption text-muted-foreground">Turn this off at any time to stop collecting new leads from this form.</p>
                      </div>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle>Performance</CardTitle>
                    <CardDescription>Real numbers only — nothing here is estimated or sampled.</CardDescription>
                  </CardHeader>
                  <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <div className="rounded-control border border-border p-3">
                      <p className="m-0 text-caption text-muted-foreground">Form views</p>
                      <p className="m-0 font-heading text-title-sm font-semibold">{analytics?.viewsTracked ? analytics.views : "Not tracked yet"}</p>
                    </div>
                    <div className="rounded-control border border-border p-3">
                      <p className="m-0 text-caption text-muted-foreground">Submissions (new leads)</p>
                      <p className="m-0 font-heading text-title-sm font-semibold">{analytics?.submissions ?? 0}</p>
                      {analytics && analytics.testSubmissions > 0 ? (
                        <p className="m-0 text-caption text-muted-foreground">+{analytics.testSubmissions} test submission(s), not counted</p>
                      ) : null}
                    </div>
                    <div className="rounded-control border border-border p-3">
                      <p className="m-0 text-caption text-muted-foreground">Conversion rate</p>
                      <p className="m-0 font-heading text-title-sm font-semibold">
                        {analytics?.conversionRate !== null && analytics?.conversionRate !== undefined ? `${(analytics.conversionRate * 100).toFixed(1)}%` : "Not available"}
                      </p>
                    </div>
                  </CardContent>
                </Card>
              </>
            ) : null}

            <div className="flex items-center justify-between gap-3 rounded-card border border-border bg-surface p-4 shadow-card">
              <div>
                {saveError ? <p role="alert" className="m-0 text-body-sm font-medium text-danger-fg">{saveError}</p> : null}
                {savedAt && !saveError ? <p className="m-0 text-body-sm text-success-fg">Saved.</p> : null}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="secondary" onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0}>
                  Back
                </Button>
                <Button onClick={handleSave} loading={saving} disabled={!canSave} variant="secondary">
                  Save progress
                </Button>
                {step < 3 ? (
                  <Button onClick={async () => { await handleSave(); setStep((s) => Math.min(3, s + 1)); }} disabled={!canSave}>
                    Continue
                  </Button>
                ) : null}
              </div>
            </div>
          </>
        )}
      </div>
    </Layout>
  );
}
