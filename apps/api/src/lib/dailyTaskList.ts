import type { PoolClient } from "pg";

/**
 * dailyTaskList.ts: Stage 7 ("Conversations and Follow-up Management") —
 * "a clear daily task list: follow-ups due today, new interested prospects,
 * replies awaiting response, meetings scheduled, overdue follow-ups, and
 * prospects requiring manual attention."
 *
 * This is NOT a second CRM and introduces NO new table. It is a read-only
 * composition over tables that already exist and are already written by
 * real features in this codebase:
 *   - crm_tasks       (049_create_crm_tasks.sql)      — follow-up tasks,
 *     written by salesPipeline.ts's automatic stalled-deal/meeting-outcome
 *     checks and by replies.ts's "review positive reply" task.
 *   - meetings        (280_create_meetings.sql)       — scheduled meetings,
 *     written by apps/api/src/routes/meetings.ts.
 *   - lead_replies    (058_create_lead_replies.sql)   — classified replies,
 *     written by apps/api/src/routes/replies.ts using the existing, real
 *     classifyReply.ts classifier (interested / not_now / wrong_person /
 *     unsubscribe / unclassified). No new classifier is introduced here.
 *
 * Every query is tenant_id + project_id scoped and every list is capped by
 * `listLimit`. A section with nothing to show returns an empty array, never
 * a fabricated item — same convention as crmDashboard.ts.
 *
 * "Prospects requiring manual attention" is deliberately the honest,
 * already-real signal this schema can support without guessing: a reply
 * classifyReply.ts could not confidently bucket (classification =
 * 'unclassified') that has not yet produced any CRM follow-up
 * (crm_task_id IS NULL) — exactly the case classifyReply.ts's own doc
 * comment calls "the honest 'a human should read this' bucket, not a
 * forced guess." This never invents a risk score or a deal-health
 * threshold that this module doesn't already compute (dealHealth.ts stays
 * the single source of truth for per-deal health, see dealHealthRouter).
 */

export interface DailyTaskListOptions {
  /** Max rows returned per section. Default 20. */
  listLimit?: number;
}

export interface FollowUpTaskItem {
  id: string;
  leadId: string;
  leadName: string | null;
  taskType: string;
  title: string;
  dueAt: string;
}

export interface MeetingItem {
  id: string;
  leadId: string;
  leadName: string | null;
  type: string;
  scheduledAt: string;
}

export interface ReplyItem {
  id: string;
  leadId: string;
  leadName: string | null;
  channel: string;
  classification: string;
  confidence: string;
  receivedAt: string;
}

export interface DailyTaskList {
  generatedAt: string;
  followUpsDueToday: FollowUpTaskItem[];
  overdueFollowUps: FollowUpTaskItem[];
  meetingsToday: MeetingItem[];
  newInterestedReplies: ReplyItem[];
  repliesAwaitingResponse: ReplyItem[];
  repliesNeedingManualReview: ReplyItem[];
}

interface FollowUpRow {
  id: string;
  lead_id: string;
  lead_name: string | null;
  task_type: string;
  title: string;
  due_at: string;
}

interface MeetingRow {
  id: string;
  lead_id: string;
  lead_name: string | null;
  type: string;
  scheduled_at: string;
}

interface ReplyRow {
  id: string;
  lead_id: string;
  lead_name: string | null;
  channel: string;
  classification: string;
  confidence: string;
  received_at: string;
}

function toFollowUpItem(r: FollowUpRow): FollowUpTaskItem {
  return { id: r.id, leadId: r.lead_id, leadName: r.lead_name, taskType: r.task_type, title: r.title, dueAt: r.due_at };
}

function toMeetingItem(r: MeetingRow): MeetingItem {
  return { id: r.id, leadId: r.lead_id, leadName: r.lead_name, type: r.type, scheduledAt: r.scheduled_at };
}

function toReplyItem(r: ReplyRow): ReplyItem {
  return {
    id: r.id,
    leadId: r.lead_id,
    leadName: r.lead_name,
    channel: r.channel,
    classification: r.classification,
    confidence: r.confidence,
    receivedAt: r.received_at,
  };
}

export async function computeDailyTaskList(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  opts: DailyTaskListOptions = {},
): Promise<DailyTaskList> {
  const listLimit = opts.listLimit ?? 20;

  const followUpsDueTodayResult = await tenantDb.query<FollowUpRow>(
    `SELECT ct.id, ct.lead_id, l.name AS lead_name, ct.task_type, ct.title, ct.due_at
     FROM crm_tasks ct
     JOIN leads l ON l.id = ct.lead_id
     WHERE ct.tenant_id = $1 AND ct.project_id = $2
       AND ct.status = 'open' AND ct.due_at IS NOT NULL
       AND ct.due_at >= date_trunc('day', now()) AND ct.due_at < date_trunc('day', now()) + interval '1 day'
     ORDER BY ct.due_at ASC
     LIMIT $3`,
    [tenantId, projectId, listLimit],
  );

  const overdueFollowUpsResult = await tenantDb.query<FollowUpRow>(
    `SELECT ct.id, ct.lead_id, l.name AS lead_name, ct.task_type, ct.title, ct.due_at
     FROM crm_tasks ct
     JOIN leads l ON l.id = ct.lead_id
     WHERE ct.tenant_id = $1 AND ct.project_id = $2
       AND ct.status = 'open' AND ct.due_at IS NOT NULL AND ct.due_at < now()
     ORDER BY ct.due_at ASC
     LIMIT $3`,
    [tenantId, projectId, listLimit],
  );

  const meetingsTodayResult = await tenantDb.query<MeetingRow>(
    `SELECT m.id, m.lead_id, l.name AS lead_name, m.type, m.scheduled_at
     FROM meetings m
     JOIN leads l ON l.id = m.lead_id
     WHERE m.tenant_id = $1 AND m.project_id = $2
       AND m.status = 'scheduled'
       AND m.scheduled_at >= date_trunc('day', now()) AND m.scheduled_at < date_trunc('day', now()) + interval '1 day'
     ORDER BY m.scheduled_at ASC
     LIMIT $3`,
    [tenantId, projectId, listLimit],
  );

  const newInterestedRepliesResult = await tenantDb.query<ReplyRow>(
    `SELECT lr.id, lr.lead_id, l.name AS lead_name, lr.channel, lr.classification,
            lr.classification_confidence AS confidence, lr.received_at
     FROM lead_replies lr
     JOIN leads l ON l.id = lr.lead_id
     WHERE lr.tenant_id = $1 AND lr.project_id = $2
       AND lr.classification = 'interested'
       AND lr.received_at >= now() - interval '1 day'
     ORDER BY lr.received_at DESC
     LIMIT $3`,
    [tenantId, projectId, listLimit],
  );

  const repliesAwaitingResponseResult = await tenantDb.query<ReplyRow>(
    `SELECT lr.id, lr.lead_id, l.name AS lead_name, lr.channel, lr.classification,
            lr.classification_confidence AS confidence, lr.received_at
     FROM lead_replies lr
     JOIN leads l ON l.id = lr.lead_id
     JOIN crm_tasks ct ON ct.id = lr.crm_task_id
     WHERE lr.tenant_id = $1 AND lr.project_id = $2
       AND lr.classification = 'interested' AND ct.status = 'open'
     ORDER BY lr.received_at ASC
     LIMIT $3`,
    [tenantId, projectId, listLimit],
  );

  const repliesNeedingManualReviewResult = await tenantDb.query<ReplyRow>(
    `SELECT lr.id, lr.lead_id, l.name AS lead_name, lr.channel, lr.classification,
            lr.classification_confidence AS confidence, lr.received_at
     FROM lead_replies lr
     JOIN leads l ON l.id = lr.lead_id
     WHERE lr.tenant_id = $1 AND lr.project_id = $2
       AND lr.classification = 'unclassified' AND lr.crm_task_id IS NULL
     ORDER BY lr.received_at DESC
     LIMIT $3`,
    [tenantId, projectId, listLimit],
  );

  return {
    generatedAt: new Date().toISOString(),
    followUpsDueToday: followUpsDueTodayResult.rows.map(toFollowUpItem),
    overdueFollowUps: overdueFollowUpsResult.rows.map(toFollowUpItem),
    meetingsToday: meetingsTodayResult.rows.map(toMeetingItem),
    newInterestedReplies: newInterestedRepliesResult.rows.map(toReplyItem),
    repliesAwaitingResponse: repliesAwaitingResponseResult.rows.map(toReplyItem),
    repliesNeedingManualReview: repliesNeedingManualReviewResult.rows.map(toReplyItem),
  };
}
