import { describe, expect, it, vi } from "vitest";
import { syncCampaignExecutionStatusForProject } from "../src/lib/campaignExecutionStatus.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";

function baseRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "33333333-3333-3333-3333-333333333333",
    channel: "social",
    status: "approved",
    post_count: 0,
    post_queued_count: 0,
    post_published_count: 0,
    post_failed_count: 0,
    sequence_enrollment_count: 0,
    sequence_active_count: 0,
    sequence_completed_count: 0,
    bounced_count: 0,
    ...overrides,
  };
}

describe("syncCampaignExecutionStatusForProject", () => {
  it("leaves an approved campaign with no execution evidence untouched", async () => {
    const queryMock = vi.fn().mockResolvedValueOnce({ rows: [baseRow()] });
    const tenantDb = { query: queryMock } as never;

    const result = await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result).toEqual({ synced: 1, updated: 0 });
    expect(queryMock).toHaveBeenCalledTimes(1); // only the SELECT — no UPDATE attempted
  });

  it("marks a social campaign 'published' once every post is confirmed published", async () => {
    const row = baseRow({ post_count: 2, post_published_count: 2 });
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: row.id }] }) // UPDATE
      .mockResolvedValueOnce({ rows: [] }); // audit_events INSERT
    const tenantDb = { query: queryMock } as never;

    const result = await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result).toEqual({ synced: 1, updated: 1 });
    const [updateSql, updateParams] = queryMock.mock.calls[1] as [string, unknown[]];
    expect(updateSql).toContain("UPDATE campaigns");
    expect(updateParams[2]).toBe("published");
  });

  it("marks a social campaign 'completed' on a mixed published+failed outcome", async () => {
    const row = baseRow({ post_count: 3, post_published_count: 2, post_failed_count: 1 });
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: row.id }] })
      .mockResolvedValueOnce({ rows: [] });
    const tenantDb = { query: queryMock } as never;

    await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    const [, updateParams] = queryMock.mock.calls[1] as [string, unknown[]];
    expect(updateParams[2]).toBe("completed");
  });

  it("marks a social campaign 'failed' when every post failed and none published", async () => {
    const row = baseRow({ post_count: 2, post_failed_count: 2 });
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: row.id }] })
      .mockResolvedValueOnce({ rows: [] });
    const tenantDb = { query: queryMock } as never;

    await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    const [, updateParams] = queryMock.mock.calls[1] as [string, unknown[]];
    expect(updateParams[2]).toBe("failed");
  });

  it("marks an email campaign 'running' while any enrollment is still active", async () => {
    const row = baseRow({ channel: "email", sequence_enrollment_count: 5, sequence_active_count: 2 });
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: row.id }] })
      .mockResolvedValueOnce({ rows: [] });
    const tenantDb = { query: queryMock } as never;

    await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    const [, updateParams] = queryMock.mock.calls[1] as [string, unknown[]];
    expect(updateParams[2]).toBe("running");
  });

  it("marks an email campaign 'sent' once every enrollment finished with zero bounces", async () => {
    const row = baseRow({ channel: "email", sequence_enrollment_count: 4, sequence_active_count: 0, bounced_count: 0 });
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: row.id }] })
      .mockResolvedValueOnce({ rows: [] });
    const tenantDb = { query: queryMock } as never;

    await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    const [, updateParams] = queryMock.mock.calls[1] as [string, unknown[]];
    expect(updateParams[2]).toBe("sent");
  });

  it("marks an email campaign 'completed' (not a clean 'sent') once finished with at least one bounce", async () => {
    const row = baseRow({ channel: "email", sequence_enrollment_count: 4, sequence_active_count: 0, bounced_count: 1 });
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: row.id }] })
      .mockResolvedValueOnce({ rows: [] });
    const tenantDb = { query: queryMock } as never;

    await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    const [, updateParams] = queryMock.mock.calls[1] as [string, unknown[]];
    expect(updateParams[2]).toBe("completed");
  });

  it("never moves a campaign backward or re-writes an already-matching status", async () => {
    const row = baseRow({ status: "published", post_count: 2, post_published_count: 2 });
    const queryMock = vi.fn().mockResolvedValueOnce({ rows: [row] });
    const tenantDb = { query: queryMock } as never;

    const result = await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result).toEqual({ synced: 1, updated: 0 });
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it("never throws when the lookup query fails — returns zeroed counts instead", async () => {
    const queryMock = vi.fn().mockRejectedValueOnce(new Error("db down"));
    const tenantDb = { query: queryMock } as never;

    const result = await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result).toEqual({ synced: 0, updated: 0 });
  });

  it("continues syncing remaining campaigns when one row's update throws", async () => {
    const rowA = baseRow({ id: "aaaaaaaa-0000-0000-0000-000000000000", post_count: 1, post_published_count: 1 });
    const rowB = baseRow({ id: "bbbbbbbb-0000-0000-0000-000000000000", post_count: 1, post_failed_count: 1 });
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [rowA, rowB] })
      .mockRejectedValueOnce(new Error("update failed for rowA"))
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: rowB.id }] })
      .mockResolvedValueOnce({ rows: [] });
    const tenantDb = { query: queryMock } as never;

    const result = await syncCampaignExecutionStatusForProject(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result).toEqual({ synced: 2, updated: 1 });
  });
});
