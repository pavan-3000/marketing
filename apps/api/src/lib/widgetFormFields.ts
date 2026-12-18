import { z } from "zod";

/**
 * Website Lead Capture Studio form-field system.
 *
 * Backs the new `projects.widget_form_fields` jsonb column
 * (731_add_widget_form_builder.sql). Replaces the old single hardcoded
 * qualifying-question field with a real, reorderable, per-project list of
 * fields a business owner builds in the dashboard (Step 1 of the Studio).
 *
 * Each field optionally `mapsTo` one of the `leads` table's real identity
 * columns (name/email/company/message); a field with no mapping is a
 * "custom question" whose answer is stored in `leads.custom_fields`,
 * keyed by the field's id. This is how the dynamic form reuses the
 * EXISTING lead data model (apps/api/src/lib/leadIngestion.ts) instead of
 * inventing a parallel one.
 *
 * Backward compatibility: a project with `widget_form_fields IS NULL`
 * (every project created before this change) has no stored field list.
 * `legacyFieldsFor()` synthesizes the exact fields the OLD hardcoded
 * embed.js rendered (name, email, company, message, + the single
 * `widget_qualifying_question` as a custom question) so old installs keep
 * rendering identically.
 */

export const FIELD_TYPES = ["text", "email", "tel", "textarea", "select", "checkbox"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

// Only these four map to a real `leads` column. Anything else (including
// "phone", which `leads` has no dedicated column for) is a custom field
// stored in `leads.custom_fields`.
export const IDENTITY_MAPPINGS = ["name", "email", "company", "message"] as const;
export type IdentityMapping = (typeof IDENTITY_MAPPINGS)[number];

export const widgetFieldSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9_-]+$/, "Field id must be lowercase letters, numbers, - or _"),
  mapsTo: z.enum(IDENTITY_MAPPINGS).nullable().default(null),
  type: z.enum(FIELD_TYPES),
  label: z.string().trim().min(1).max(200),
  placeholder: z.string().trim().max(200).optional(),
  required: z.boolean().default(false),
  options: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
});
export type WidgetField = z.infer<typeof widgetFieldSchema>;

export const widgetFormFieldsSchema = z
  .array(widgetFieldSchema)
  .min(1, "A form must have at least one field")
  .max(20, "A form can have at most 20 fields")
  .superRefine((fields, ctx) => {
    const ids = new Set<string>();
    for (const field of fields) {
      if (ids.has(field.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate field id "${field.id}"` });
      }
      ids.add(field.id);
      if (field.type === "select" && (!field.options || field.options.length === 0)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Dropdown field "${field.id}" needs at least one option`,
        });
      }
    }
    // Lead identification guard (spec section 3): never allow a form that
    // can't identify a lead at all. `leads_identity_present` (015) already
    // enforces "name or email" at the DB level; this mirrors that at
    // config-save time so the tenant gets a clear error instead of a
    // confusing 500/constraint violation the first time someone submits.
    const hasIdentity = fields.some((f) => f.mapsTo === "name" || f.mapsTo === "email");
    if (!hasIdentity) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A form must include at least a name or an email field so leads can be identified",
      });
    }
  });

export const widgetAppearanceSchema = z.object({
  layout: z.enum(["inline", "popup"]).default("inline"),
  title: z.string().trim().max(200).optional(),
  description: z.string().trim().max(1000).optional(),
  submitButtonText: z.string().trim().max(60).optional(),
  brandColor: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, "Brand color must be a hex color like #1a73e8")
    .optional(),
  borderRadius: z.number().int().min(0).max(32).optional(),
  theme: z.enum(["light", "dark"]).default("light"),
  logoUrl: z
    .string()
    .trim()
    .max(1000)
    .refine(
      (v) => {
        if (!v) return true;
        try {
          const u = new URL(v);
          return u.protocol === "https:" || u.protocol === "http:";
        } catch {
          return false;
        }
      },
      { message: "Logo URL must be a valid http(s) URL" },
    )
    .optional(),
});
export type WidgetAppearance = z.infer<typeof widgetAppearanceSchema>;

export const WIDGET_TEMPLATES = ["quick_contact", "consultation", "quote", "custom"] as const;
export type WidgetTemplate = (typeof WIDGET_TEMPLATES)[number];

/**
 * The exact fields the OLD hardcoded embed.js collected (name/email/
 * company/message, known field names from collectFields()), plus the
 * legacy single qualifying question as a custom field — used only when a
 * project has no widget_form_fields configured yet.
 */
export function legacyFieldsFor(qualifyingQuestion: string | null): WidgetField[] {
  const fields: WidgetField[] = [
    { id: "name", mapsTo: "name", type: "text", label: "Full name", required: false },
    { id: "email", mapsTo: "email", type: "email", label: "Business email", required: false },
    { id: "company", mapsTo: "company", type: "text", label: "Company name", required: false },
    { id: "message", mapsTo: "message", type: "textarea", label: "Message", required: false },
  ];
  if (qualifyingQuestion) {
    fields.push({
      id: "devlaunch_qualifying_answer",
      mapsTo: null,
      type: "text",
      label: qualifyingQuestion,
      required: false,
    });
  }
  return fields;
}

/**
 * Maps a public submission's `{ fieldId: value }` map onto the shape
 * ingestLead()/leadInputSchema already expects, validating every value
 * against the project's OWN stored field config server-side (never
 * trusting a client-sent "mapsTo" or field type) so a visitor cannot, say,
 * invent a fake "email" mapping that was never actually configured.
 */
export function mapSubmittedValues(
  fields: WidgetField[],
  values: Record<string, unknown>,
): {
  name?: string;
  email?: string;
  company?: string;
  message?: string;
  customFields: Record<string, string>;
} {
  const out: {
    name?: string;
    email?: string;
    company?: string;
    message?: string;
    customFields: Record<string, string>;
  } = { customFields: {} };

  for (const field of fields) {
    const raw = values[field.id];
    if (raw === undefined || raw === null) continue;
    const value = typeof raw === "boolean" ? String(raw) : String(raw).trim().slice(0, 5000);
    if (!value) continue;

    if (field.mapsTo === "name") out.name = value.slice(0, 200);
    else if (field.mapsTo === "email") out.email = value.slice(0, 320);
    else if (field.mapsTo === "company") out.company = value.slice(0, 200);
    else if (field.mapsTo === "message") out.message = value.slice(0, 5000);
    else out.customFields[field.id] = value;
  }

  return out;
}
