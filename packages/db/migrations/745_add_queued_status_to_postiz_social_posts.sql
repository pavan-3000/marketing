-- Up Migration
--
-- Stage 6 hardening: closes the confirmed "Postiz published conflation" gap
-- (docs/STAGE_6_7_GAP_REPORT.md). postizIntegration.ts's POST .../publish
-- previously set status straight to 'published' the instant Postiz's
-- POST /public/v1/posts call returned any postId — never checking Postiz's
-- own real per-post state (QUEUE | PUBLISHED | ERROR | DRAFT, confirmed
-- against a read-only clone of gitroomhq/postiz-app's prisma schema). An
-- immediate ('now') post is handed to Postiz's own async publishing
-- pipeline and is genuinely in Postiz's QUEUE state the moment the create
-- call returns, not yet PUBLISHED.
--
-- 'queued' is the new, honest status for "Postiz accepted the create
-- request; we have not yet confirmed real publication" — the counterpart
-- to the pre-existing 'scheduled' (a future-dated post Postiz hasn't
-- reached yet). Only POST .../posts/:postId/sync, after actually reading
-- the post's real state back from Postiz (GET /public/v1/posts), may move
-- a row to 'published' (state=PUBLISHED) or 'failed' (state=ERROR).
ALTER TABLE postiz_social_posts DROP CONSTRAINT postiz_social_posts_status_check;
ALTER TABLE postiz_social_posts ADD CONSTRAINT postiz_social_posts_status_check CHECK (
  status IN ('draft', 'pending_approval', 'approved', 'rejected', 'scheduled', 'queued', 'published', 'failed')
);

-- The same conflation existed a second time in lib/socialContentCalendar.ts
-- (requestCalendarApprovalAndPublish()), which independently calls the same
-- SocialPostProvider.publish() and, until this change, wrote
-- published_status straight to 'published'/'scheduled' off the same
-- accepted-not-confirmed response. Same fix, same reasoning.
ALTER TABLE social_content_calendar DROP CONSTRAINT social_content_calendar_published_status_check;
ALTER TABLE social_content_calendar ADD CONSTRAINT social_content_calendar_published_status_check CHECK (
  published_status IN ('not_published', 'scheduled', 'queued', 'published', 'failed')
);

-- Down Migration

ALTER TABLE postiz_social_posts DROP CONSTRAINT postiz_social_posts_status_check;
ALTER TABLE postiz_social_posts ADD CONSTRAINT postiz_social_posts_status_check CHECK (
  status IN ('draft', 'pending_approval', 'approved', 'rejected', 'scheduled', 'published', 'failed')
);

ALTER TABLE social_content_calendar DROP CONSTRAINT social_content_calendar_published_status_check;
ALTER TABLE social_content_calendar ADD CONSTRAINT social_content_calendar_published_status_check CHECK (
  published_status IN ('not_published', 'scheduled', 'published', 'failed')
);
