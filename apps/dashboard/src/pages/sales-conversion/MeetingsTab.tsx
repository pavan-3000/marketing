import { useState } from "react";
import { Button } from "../../ui/Button";
import { Badge } from "../../components/Badge";
import { EmptyState } from "../../ui/EmptyState";
import type { Meeting } from "../../api/types";
import { formatDateTime } from "./salesConversionShared";
import type { SalesConversionData } from "./useSalesConversionData";
import { RecordMeetingOutcomeDialog } from "./ActionDialogs";

const STATUS_TONE: Record<Meeting["status"], "neutral" | "info" | "success" | "warn" | "danger"> = {
  scheduled: "info",
  completed: "success",
  no_show: "danger",
  rescheduled: "warn",
  cancelled: "neutral",
};

/** Section 6 ("Meetings"): list + outcome recording. Booking integration
 * status is read directly from GET .../meetings/booking-provider-status so
 * this never claims a calendar is connected when it isn't. */
export function MeetingsTab({
  tenantId,
  projectId,
  data,
  onScheduleMeeting,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  data: SalesConversionData;
  onScheduleMeeting: () => void;
}) {
  const [outcomeMeeting, setOutcomeMeeting] = useState<Meeting | null>(null);
  const meetings = data.meetings ?? [];

  if (data.meetings !== null && meetings.length === 0) {
    return (
      <EmptyState
        title="No meetings yet"
        description="Schedule a meeting linked to a lead and (optionally) a deal."
        action={<Button onClick={onScheduleMeeting}>Schedule meeting</Button>}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end">
        <Button onClick={onScheduleMeeting}>Schedule meeting</Button>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Lead</th>
            <th>Deal</th>
            <th>Type</th>
            <th>Scheduled</th>
            <th>Status</th>
            <th>Next step</th>
            <th>Source</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {meetings.map((m) => {
            const lead = data.leadById.get(m.lead_id);
            const deal = m.deal_id ? data.deals?.find((d) => d.id === m.deal_id) : null;
            return (
              <tr key={m.id}>
                <td>{lead?.name ?? lead?.email ?? "Unknown lead"}</td>
                <td>{deal ? deal.name ?? "Untitled deal" : "—"}</td>
                <td>{m.type}</td>
                <td>{formatDateTime(m.scheduled_at)}</td>
                <td>
                  <Badge tone={STATUS_TONE[m.status]}>{m.status.replace("_", " ")}</Badge>
                </td>
                <td>{m.next_step ?? "—"}</td>
                <td>{m.booking_provider === "manual" ? "Manual (CRM)" : "External calendar"}</td>
                <td>
                  {m.status === "scheduled" ? (
                    <Button size="sm" variant="secondary" onClick={() => setOutcomeMeeting(m)}>
                      Record outcome
                    </Button>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <RecordMeetingOutcomeDialog
        tenantId={tenantId}
        projectId={projectId}
        meeting={outcomeMeeting}
        open={outcomeMeeting !== null}
        onOpenChange={(o) => {
          if (!o) setOutcomeMeeting(null);
        }}
        onUpdated={() => {
          setOutcomeMeeting(null);
          data.reload();
        }}
      />
    </div>
  );
}
