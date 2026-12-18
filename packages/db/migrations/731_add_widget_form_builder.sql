-- Up Migration
--
-- Website Lead Capture Studio (redesign of the Website Widget module):
-- replaces the single hardcoded qualifying-question field with a real,
-- per-project configurable form-field list, plus a small appearance
-- config and a record of which starter template was used. All additive
-- and nullable, so an existing project with none of this configured keeps
-- working exactly as before:
--   - widget_form_fields IS NULL -> the public config endpoint and
--     embed.js fall back to today's single hardcoded
--     name/email/company/message fields (+ the legacy
--     widget_qualifying_question text, if set). See
--     apps/api/src/lib/widgetFormFields.ts.
--   - widget_appearance IS NULL  -> embed.js/dashboard preview use the
--     existing default copy/colors (unchanged visual behavior).
--   - widget_template is purely informational (which starter template the
--     tenant picked in the dashboard), never read by any public endpoint.
--
-- widget_booking_link_url and widget_thank_you_message (065) are
-- deliberately NOT duplicated here -- they remain the single source of
-- truth for those two settings.
ALTER TABLE projects
  ADD COLUMN widget_form_fields jsonb,
  ADD COLUMN widget_appearance jsonb,
  ADD COLUMN widget_template text;

-- A real is_test flag so a business owner's in-dashboard test submission
-- (Step 3 "Preview and test") can be stored for real (visible in the CRM
-- list, scoped exactly like any other lead) while being excluded from
-- conversion-rate / "new leads" analytics. Defaults to false so every
-- existing and future ordinary lead is unaffected.
ALTER TABLE leads
  ADD COLUMN is_test boolean NOT NULL DEFAULT false;

CREATE INDEX idx_leads_tenant_project_is_test ON leads (tenant_id, project_id, is_test);

-- Down Migration

DROP INDEX IF EXISTS idx_leads_tenant_project_is_test;

ALTER TABLE leads
  DROP COLUMN IF EXISTS is_test;

ALTER TABLE projects
  DROP COLUMN IF EXISTS widget_template,
  DROP COLUMN IF EXISTS widget_appearance,
  DROP COLUMN IF EXISTS widget_form_fields;
