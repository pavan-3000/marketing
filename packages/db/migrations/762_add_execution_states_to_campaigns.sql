-- Up Migration
-- Stage 6 Marketing & Engagement: campaign lifecycle now distinguishes
-- approval (draft/pending_approval/approved/rejected/archived — human
-- decisions, unchanged) from real execution evidence (queued/running/
-- published/sent/failed/paused/completed — set only by
-- campaignExecutionStatus.ts from genuine postiz_social_posts /
-- sequence_enrollments state, never by mere approval).
ALTER TABLE campaigns DROP CONSTRAINT IF EXISTS campaigns_status_check;
ALTER TABLE campaigns ADD CONSTRAINT campaigns_status_check
  CHECK (status = ANY (ARRAY[
    'draft', 'pending_approval', 'approved', 'rejected', 'archived',
    'queued', 'running', 'published', 'sent', 'failed', 'paused', 'completed'
  ]::text[]));

-- Down Migration
ALTER TABLE campaigns DROP CONSTRAINT IF EXISTS campaigns_status_check;
ALTER TABLE campaigns ADD CONSTRAINT campaigns_status_check
  CHECK (status = ANY (ARRAY['draft', 'pending_approval', 'approved', 'rejected', 'archived']::text[]));
