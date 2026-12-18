import type { PoolClient } from "pg";
import { runWorkflow } from "./workflowEngine.js";
import { logger } from "./logger.js";

/**
 * The real missing piece 610_create_workflow_definitions.sql's own doc
 * comment names but never wires: "'event' ... fired directly by a future
 * caller via runWorkflow() ... present for completeness, not polled." This
 * is that caller. Any real domain occurrence (today: a lead being captured,
 * a lead newly joining a named audience segment) calls emitWorkflowEvent()
 * with the event's name — this looks up every 'active' workflow_definitions
 * row whose trigger_config.eventName matches and runs it.
 *
 * Never throws: a broken/misconfigured workflow definition must never take
 * down the real domain action (lead capture, segment recompute) that
 * triggered it — each definition's runWorkflow() call is individually
 * try/caught and logged, same "swallow and log" convention
 * leadIngestion.ts's own Chatwoot-sync call already uses.
 */
export async function emitWorkflowEvent(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  eventName: string,
  payload: Record<string, unknown> & { leadId?: string },
): Promise<void> {
  let definitions: Array<{ id: string }>;
  try {
    const result = await tenantDb.query<{ id: string }>(
      `SELECT id FROM workflow_definitions
       WHERE tenant_id = $1 AND project_id = $2 AND status = 'active' AND trigger_type = 'event'
         AND trigger_config->>'eventName' = $3`,
      [tenantId, projectId, eventName],
    );
    definitions = result.rows;
  } catch (err) {
    logger.error({ err, tenantId, projectId, eventName }, "emitWorkflowEvent: failed to look up matching workflow definitions");
    return;
  }

  for (const def of definitions) {
    try {
      await runWorkflow(
        def.id,
        { eventName, ...payload },
        { tenantDb, tenantId, projectId, leadId: payload.leadId },
      );
    } catch (err) {
      logger.error({ err, tenantId, projectId, eventName, workflowId: def.id }, "emitWorkflowEvent: runWorkflow failed for a matching definition");
    }
  }
}
