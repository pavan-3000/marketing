import { useCallback, useState } from "react";
import { Button } from "../../ui/Button";
import { Badge } from "../../components/Badge";
import { EmptyState } from "../../ui/EmptyState";
import { ErrorBanner } from "../../components/ErrorBanner";
import { api, ApiError } from "../../api/client";
import type { CrmTask } from "../../api/types";
import { formatDate } from "./salesConversionShared";
import type { SalesConversionData } from "./useSalesConversionData";

/** Section 7 ("Tasks and follow-ups"): today's tasks, upcoming follow-ups,
 * overdue actions — every task here is a real crm_tasks row, grouped
 * client-side by its real due_at relative to "now", never a fabricated
 * bucket. */
export function TasksTab({
  tenantId,
  projectId,
  data,
  onLogActivity,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  data: SalesConversionData;
  onLogActivity: () => void;
}) {
  const [completingId, setCompletingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const tasks = data.tasks ?? [];

  const complete = useCallback(
    async (task: CrmTask) => {
      if (!tenantId || !projectId) return;
      setCompletingId(task.id);
      setActionError(null);
      try {
        await api.patch(`/tenants/${tenantId}/projects/${projectId}/crm-tasks/${task.id}/complete`, {
          status: "completed",
        });
        await data.reload();
      } catch (err) {
        setActionError(err instanceof ApiError ? err.message : "Could not complete this task.");
      } finally {
        setCompletingId(null);
      }
    },
    [tenantId, projectId, data],
  );

  if (data.tasks !== null && tasks.length === 0) {
    return (
      <EmptyState
        title="No tasks yet"
        description="Log a call, a follow-up, or any other sales activity."
        action={<Button onClick={onLogActivity}>Add sales activity</Button>}
      />
    );
  }

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endOfToday = new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);

  const open = tasks.filter((t) => t.status === "open");
  const overdue = open.filter((t) => t.due_at && new Date(t.due_at) < startOfToday);
  const today = open.filter((t) => t.due_at && new Date(t.due_at) >= startOfToday && new Date(t.due_at) < endOfToday);
  const upcoming = open.filter((t) => !t.due_at || new Date(t.due_at) >= endOfToday);
  const completed = tasks.filter((t) => t.status !== "open");

  function TaskGroup({ title, items, tone }: { title: string; items: CrmTask[]; tone: "neutral" | "info" | "success" | "warn" | "danger" }) {
    if (items.length === 0) return null;
    return (
      <section className="panel">
        <h2>
          {title} <Badge tone={tone}>{items.length}</Badge>
        </h2>
        <ul className="flex flex-col gap-2">
          {items.map((t) => {
            const lead = t.lead_id ? data.leadById.get(t.lead_id) : undefined;
            return (
              <li key={t.id} className="flex items-center justify-between gap-2 border-b border-border py-2 last:border-b-0">
                <div>
                  <p className="m-0 font-medium">{t.title}</p>
                  <p className="muted m-0 text-xs">
                    {t.task_type} {lead ? `· ${lead.name ?? lead.email}` : ""} {t.due_at ? `· due ${formatDate(t.due_at)}` : ""}
                  </p>
                </div>
                <Button size="sm" variant="secondary" onClick={() => complete(t)} loading={completingId === t.id}>
                  Complete
                </Button>
              </li>
            );
          })}
        </ul>
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-end">
        <Button onClick={onLogActivity}>Add sales activity</Button>
      </div>
      <ErrorBanner message={actionError} />
      <TaskGroup title="Overdue" items={overdue} tone="danger" />
      <TaskGroup title="Due today" items={today} tone="warn" />
      <TaskGroup title="Upcoming" items={upcoming} tone="info" />
      {completed.length > 0 ? (
        <section className="panel">
          <h2>Recently completed</h2>
          <ul>
            {completed.slice(0, 20).map((t) => (
              <li key={t.id} className="muted">
                {t.title} — <Badge tone={t.status === "completed" ? "success" : "neutral"}>{t.status}</Badge>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
