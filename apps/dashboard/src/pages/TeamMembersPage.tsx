import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useParams } from "react-router-dom";
import { Layout } from "../components/Layout";
import { EmptyState } from "../components/EmptyState";
import { ErrorBanner } from "../components/ErrorBanner";
import { Badge } from "../components/Badge";
import { useAuth } from "../auth/AuthContext";
import { api, ApiError } from "../api/client";
import type { Tenant, TeamMember } from "../api/types";

// Mirrors the server's ROLES list (apps/api/src/middleware/rbac.ts) — same
// convention as salesConversionShared.ts mirroring DEAL_STAGES. "owner" is
// assignable here too (role changes, not just invites, use this same list;
// the server itself guards against demoting the tenant's last active owner).
const ROLES = ["owner", "admin", "marketer", "sales", "analyst", "viewer"] as const;
type Role = (typeof ROLES)[number];

function roleTone(role: string): "neutral" | "info" | "success" {
  if (role === "owner") return "success";
  if (role === "admin") return "info";
  return "neutral";
}

function statusTone(status: string): "neutral" | "success" | "warn" {
  if (status === "active") return "success";
  if (status === "invited") return "warn";
  return "neutral";
}

/**
 * Real team roster: GET/POST/PATCH/DELETE
 * /tenants/:tenantId/memberships (apps/api/src/routes/memberships.ts) — all
 * already real and permission-gated server-side (owner/admin only for
 * invite/role-change/remove). This page is the missing UI for that existing
 * backend; the viewer's own role (from their own real memberships, via
 * useAuth()) decides which controls render, as a courtesy — the server
 * enforces the real gate regardless, so a stale/misread role here can
 * only hide a button a viewer couldn't have used anyway, never grant one.
 */
export function TeamMembersPage() {
  const { tenantId } = useParams<{ tenantId: string }>();
  const { memberships: myMemberships } = useAuth();
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [members, setMembers] = useState<TeamMember[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<Role>("viewer");
  const [inviting, setInviting] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const myRole = myMemberships.find((m) => m.tenantId === tenantId)?.role;
  const canManage = myRole === "owner" || myRole === "admin";

  const load = useCallback(async () => {
    if (!tenantId) return;
    try {
      const res = await api.get<{ memberships: TeamMember[] }>(`/tenants/${tenantId}/memberships`);
      setMembers(res.memberships);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load the team roster.");
    }
  }, [tenantId]);

  useEffect(() => {
    if (!tenantId) return;
    api
      .get<{ tenant: Tenant }>(`/tenants/${tenantId}`)
      .then((res) => setTenant(res.tenant))
      .catch(() => undefined);
  }, [tenantId]);

  useEffect(() => {
    load();
  }, [load]);

  async function invite(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !inviteEmail.trim()) return;
    setInviting(true);
    setInviteError(null);
    try {
      await api.post(`/tenants/${tenantId}/memberships`, { email: inviteEmail.trim(), role: inviteRole });
      setInviteEmail("");
      setInviteRole("viewer");
      await load();
    } catch (err) {
      setInviteError(err instanceof ApiError ? err.message : "Could not invite this member.");
    } finally {
      setInviting(false);
    }
  }

  async function changeRole(membershipId: string, role: Role) {
    if (!tenantId) return;
    setBusyId(membershipId);
    setActionError(null);
    try {
      await api.patch(`/tenants/${tenantId}/memberships/${membershipId}`, { role });
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not change this member's role.");
    } finally {
      setBusyId(null);
    }
  }

  async function remove(membershipId: string) {
    if (!tenantId) return;
    setBusyId(membershipId);
    setActionError(null);
    try {
      await api.delete(`/tenants/${tenantId}/memberships/${membershipId}`);
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not remove this member.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: tenant?.name ?? "...", to: `/tenants/${tenantId}` },
        { label: "Team & Members" },
      ]}
      tenantName={tenant?.name}
    >
      <section className="panel">
        <h1>Team & Members</h1>
        <p className="muted">Everyone with access to {tenant?.name ?? "this workspace"}, and their role.</p>

        <ErrorBanner message={loadError} />
        <ErrorBanner message={actionError} />

        {canManage ? (
          <form onSubmit={invite} className="form form-inline" style={{ marginTop: 12 }}>
            <label className="field">
              <span>Invite by email</span>
              <input
                type="email"
                required
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="name@company.com"
              />
            </label>
            <label className="field">
              <span>Role</span>
              <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value as Role)}>
                {ROLES.filter((r) => r !== "owner").map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="btn btn-primary" disabled={inviting}>
              {inviting ? "Inviting..." : "Invite"}
            </button>
          </form>
        ) : null}
        <ErrorBanner message={inviteError} />
        {canManage ? (
          <p className="muted" style={{ fontSize: "0.85rem" }}>
            Only an existing user's email can be invited — there's no invite-email delivery in this app yet, so a new
            person must sign up first.
          </p>
        ) : null}

        {members === null ? (
          <p className="muted">Loading...</p>
        ) : members.length === 0 ? (
          <EmptyState title="No team members yet" />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Email</th>
                <th>Role</th>
                <th>Status</th>
                {canManage ? <th>Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.id}>
                  <td>{m.full_name ?? "—"}</td>
                  <td>{m.email}</td>
                  <td>
                    <Badge tone={roleTone(m.role)}>{m.role}</Badge>
                  </td>
                  <td>
                    <Badge tone={statusTone(m.status)}>{m.status}</Badge>
                  </td>
                  {canManage ? (
                    <td>
                      <div className="form-inline">
                        <select
                          value={ROLES.includes(m.role as Role) ? m.role : "viewer"}
                          disabled={busyId === m.id}
                          onChange={(e) => changeRole(m.id, e.target.value as Role)}
                        >
                          {ROLES.map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={busyId === m.id}
                          onClick={() => remove(m.id)}
                        >
                          Remove
                        </button>
                      </div>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Layout>
  );
}
