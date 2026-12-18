-- Up Migration
--
-- Stage 6 hardening (docs/STAGE_6_7_GAP_REPORT.md): "a campaign's real-world
-- outcome (posts sent, landing pages published) can't be derived from the
-- campaigns row itself" — there was no FK from a postiz_social_posts row or
-- a landing_pages row back to the campaign it belongs to, so the
-- campaign_attribution view (276_create_campaign_attribution.sql) could
-- only roll up sequence_enrollments/lead_replies, never social posts or
-- landing pages. Both are nullable: a post/landing page not created as part
-- of any campaign (the common case today, since neither creation route
-- required one before this change) is simply not attributed to one, never
-- forced into a fabricated association.
ALTER TABLE postiz_social_posts ADD COLUMN campaign_id uuid REFERENCES campaigns (id) ON DELETE SET NULL;
CREATE INDEX idx_postiz_social_posts_campaign_id ON postiz_social_posts (campaign_id) WHERE campaign_id IS NOT NULL;

ALTER TABLE landing_pages ADD COLUMN campaign_id uuid REFERENCES campaigns (id) ON DELETE SET NULL;
CREATE INDEX idx_landing_pages_campaign_id ON landing_pages (campaign_id) WHERE campaign_id IS NOT NULL;

-- Real execution-evidence counts, same honest-COUNT convention as the rest
-- of this view — a post that was only ever 'queued' (745's status) is
-- never counted as published; only a sync-confirmed 'published' row is.
-- NOTE: this intentionally omits `c.project_id` from the SELECT (GROUP BY
-- still references it, which is harmless), matching the shape apps/api/src/
-- lib/campaignAttribution.ts already works around via an explicit
-- `JOIN campaigns c ON ...` for project_id. Whether the view *actually*
-- applied to a given environment's 276_create_campaign_attribution.sql
-- carries a project_id column or not has drifted across environments, and
-- CREATE OR REPLACE VIEW can only ever APPEND new columns, never
-- rename/reorder/insert one in the middle of existing ones ("cannot change
-- name of view column" from Postgres otherwise). DROP + CREATE sidesteps
-- that column-shape assumption entirely, so this migration applies
-- regardless of which shape a given environment's view started in.
DROP VIEW IF EXISTS campaign_attribution;
CREATE VIEW campaign_attribution AS
SELECT
  c.tenant_id,
  c.id                                                                       AS campaign_id,
  c.name                                                                     AS campaign_name,
  c.status                                                                   AS campaign_status,
  c.channel                                                                  AS campaign_channel,
  COUNT(DISTINCT cm.lead_id)                                                 AS member_count,
  COUNT(DISTINCT cm.lead_id) FILTER (WHERE cm.status = 'active')             AS active_member_count,
  COUNT(DISTINCT se.id)                                                      AS sequence_enrollment_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'active')                 AS sequence_active_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'completed')               AS sequence_completed_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'stopped_meeting_booked')  AS conversion_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'stopped_unsubscribed')    AS unsubscribed_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'stopped_bounced')         AS bounced_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'stopped_replied')         AS stopped_for_reply_count,
  COUNT(DISTINCT lr.id)                                                      AS reply_count,
  COUNT(DISTINCT lr.id) FILTER (WHERE lr.classification = 'interested')      AS interested_reply_count,
  COUNT(DISTINCT lr.id) FILTER (WHERE lr.classification = 'unsubscribe')     AS unsubscribe_reply_count,
  COUNT(DISTINCT lr.id) FILTER (WHERE lr.classification = 'not_now')         AS not_now_reply_count,
  COUNT(DISTINCT lr.id) FILTER (WHERE lr.classification = 'wrong_person')    AS wrong_person_reply_count,
  COUNT(DISTINCT sp.id)                                                      AS post_count,
  COUNT(DISTINCT sp.id) FILTER (WHERE sp.status IN ('queued', 'scheduled'))  AS post_queued_count,
  COUNT(DISTINCT sp.id) FILTER (WHERE sp.status = 'published')              AS post_published_count,
  COUNT(DISTINCT sp.id) FILTER (WHERE sp.status = 'failed')                 AS post_failed_count,
  COUNT(DISTINCT lp.id)                                                      AS landing_page_count
FROM campaigns c
LEFT JOIN campaign_members cm
  ON cm.tenant_id = c.tenant_id AND cm.campaign_id = c.id
LEFT JOIN sequence_enrollments se
  ON se.tenant_id = cm.tenant_id AND se.lead_id = cm.lead_id
LEFT JOIN lead_replies lr
  ON lr.tenant_id = cm.tenant_id AND lr.lead_id = cm.lead_id
LEFT JOIN postiz_social_posts sp
  ON sp.tenant_id = c.tenant_id AND sp.campaign_id = c.id
LEFT JOIN landing_pages lp
  ON lp.tenant_id = c.tenant_id AND lp.campaign_id = c.id
GROUP BY c.tenant_id, c.project_id, c.id, c.name, c.status, c.channel;

-- Down Migration

DROP VIEW IF EXISTS campaign_attribution;
CREATE VIEW campaign_attribution AS
SELECT
  c.tenant_id,
  c.id                                                                       AS campaign_id,
  c.name                                                                     AS campaign_name,
  c.status                                                                   AS campaign_status,
  c.channel                                                                  AS campaign_channel,
  COUNT(DISTINCT cm.lead_id)                                                 AS member_count,
  COUNT(DISTINCT cm.lead_id) FILTER (WHERE cm.status = 'active')             AS active_member_count,
  COUNT(DISTINCT se.id)                                                      AS sequence_enrollment_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'active')                 AS sequence_active_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'completed')               AS sequence_completed_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'stopped_meeting_booked')  AS conversion_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'stopped_unsubscribed')    AS unsubscribed_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'stopped_bounced')         AS bounced_count,
  COUNT(DISTINCT se.id) FILTER (WHERE se.status = 'stopped_replied')         AS stopped_for_reply_count,
  COUNT(DISTINCT lr.id)                                                      AS reply_count,
  COUNT(DISTINCT lr.id) FILTER (WHERE lr.classification = 'interested')      AS interested_reply_count,
  COUNT(DISTINCT lr.id) FILTER (WHERE lr.classification = 'unsubscribe')     AS unsubscribe_reply_count,
  COUNT(DISTINCT lr.id) FILTER (WHERE lr.classification = 'not_now')         AS not_now_reply_count,
  COUNT(DISTINCT lr.id) FILTER (WHERE lr.classification = 'wrong_person')    AS wrong_person_reply_count
FROM campaigns c
LEFT JOIN campaign_members cm
  ON cm.tenant_id = c.tenant_id AND cm.campaign_id = c.id
LEFT JOIN sequence_enrollments se
  ON se.tenant_id = cm.tenant_id AND se.lead_id = cm.lead_id
LEFT JOIN lead_replies lr
  ON lr.tenant_id = cm.tenant_id AND lr.lead_id = cm.lead_id
GROUP BY c.tenant_id, c.id, c.name, c.status, c.channel;

DROP INDEX IF EXISTS idx_landing_pages_campaign_id;
ALTER TABLE landing_pages DROP COLUMN IF EXISTS campaign_id;

DROP INDEX IF EXISTS idx_postiz_social_posts_campaign_id;
ALTER TABLE postiz_social_posts DROP COLUMN IF EXISTS campaign_id;
