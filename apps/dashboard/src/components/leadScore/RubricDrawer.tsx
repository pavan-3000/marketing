import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button } from "../../ui/Button";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerDescription, DrawerTrigger } from "../../ui/Drawer";
import { EmptyState } from "../EmptyState";
import { ErrorBanner } from "../ErrorBanner";
import { Badge } from "../Badge";
import { api, ApiError } from "../../api/client";

/**
 * Rubric CRUD, carried over from the now-removed standalone Lead Scoring
 * page (ScoringPage.tsx) almost unchanged — same state shape, same
 * create/edit/activate handlers, same endpoints
 * (apps/api/src/routes/scoring.ts's scoringRubricsRouter, backed by the
 * scoring_rubrics table, packages/db/migrations 031/033/034) — just wrapped
 * in a Drawer so it's reachable from wherever a rubric needs editing
 * (Prospect Discovery, Priority Queue) instead of being its own nav
 * destination. No new rubric storage or calculation logic of any kind.
 */

interface RubricCriterion {
  key: string;
  label: string;
  weight: number;
  description?: string;
}

interface ScoringRubric {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  criteria: RubricCriterion[];
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

type CriterionDraft = { key: string; label: string; weight: string; description: string };

const EMPTY_CRITERION_DRAFT: CriterionDraft = { key: "", label: "", weight: "", description: "" };

function emptyRubricForm(): { name: string; criteria: CriterionDraft[] } {
  return { name: "", criteria: [{ ...EMPTY_CRITERION_DRAFT }] };
}

export function RubricDrawer({
  tenantId,
  projectId,
  trigger,
  onRubricsChanged,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  /** Custom trigger element (wrapped in DrawerTrigger asChild). Defaults to a "Scoring rubric" button. */
  trigger?: React.ReactNode;
  /** Called after a rubric is created/edited/activated, so the caller can refresh any score data it's showing. */
  onRubricsChanged?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [rubrics, setRubrics] = useState<ScoringRubric[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingRubricId, setEditingRubricId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyRubricForm());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [activateError, setActivateError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const res = await api.get<{ scoringRubrics: ScoringRubric[] }>(
        `/tenants/${tenantId}/projects/${projectId}/scoring-rubrics`,
      );
      setRubrics(res.scoringRubrics);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load scoring rubrics for this project.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  function openCreateForm() {
    setEditingRubricId(null);
    setForm(emptyRubricForm());
    setSaveError(null);
    setFormOpen(true);
  }

  function openEditForm(rubric: ScoringRubric) {
    setEditingRubricId(rubric.id);
    setForm({
      name: rubric.name,
      criteria: rubric.criteria.map((c) => ({
        key: c.key,
        label: c.label,
        weight: String(c.weight),
        description: c.description ?? "",
      })),
    });
    setSaveError(null);
    setFormOpen(true);
  }

  function updateCriterionDraft(index: number, patch: Partial<CriterionDraft>) {
    setForm((f) => ({
      ...f,
      criteria: f.criteria.map((c, i) => (i === index ? { ...c, ...patch } : c)),
    }));
  }

  function addCriterionRow() {
    setForm((f) => ({ ...f, criteria: [...f.criteria, { ...EMPTY_CRITERION_DRAFT }] }));
  }

  function removeCriterionRow(index: number) {
    setForm((f) => ({ ...f, criteria: f.criteria.filter((_, i) => i !== index) }));
  }

  async function handleSaveRubric(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId) return;
    setSaveError(null);

    const criteria = form.criteria.map((c) => ({
      key: c.key.trim(),
      label: c.label.trim(),
      weight: Number(c.weight),
      ...(c.description.trim() ? { description: c.description.trim() } : {}),
    }));
    if (criteria.length === 0 || criteria.some((c) => !c.key || !c.label || !(c.weight > 0))) {
      setSaveError("Every criterion needs a key, a label, and a positive weight.");
      return;
    }

    setSaving(true);
    try {
      if (editingRubricId) {
        await api.patch(`/tenants/${tenantId}/projects/${projectId}/scoring-rubrics/${editingRubricId}`, {
          name: form.name.trim(),
          criteria,
        });
      } else {
        await api.post(`/tenants/${tenantId}/projects/${projectId}/scoring-rubrics`, {
          name: form.name.trim(),
          criteria,
        });
      }
      setFormOpen(false);
      setForm(emptyRubricForm());
      setEditingRubricId(null);
      await load();
      onRubricsChanged?.();
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Could not save this rubric.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSetActive(rubric: ScoringRubric) {
    if (!tenantId || !projectId) return;
    setActivateError(null);
    setActivatingId(rubric.id);
    try {
      await api.patch(`/tenants/${tenantId}/projects/${projectId}/scoring-rubrics/${rubric.id}`, {
        isActive: true,
      });
      await load();
      onRubricsChanged?.();
    } catch (err) {
      setActivateError(err instanceof ApiError ? err.message : "Could not activate this rubric.");
    } finally {
      setActivatingId(null);
    }
  }

  return (
    <Drawer open={open} onOpenChange={setOpen}>
      <DrawerTrigger asChild>
        {trigger ?? <Button variant="secondary">Scoring rubric</Button>}
      </DrawerTrigger>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Scoring rubric</DrawerTitle>
          <DrawerDescription>
            Decide what makes a lead a good fit, then score each lead against those rules. A rule gets full points
            only when real evidence is found on the lead or its discovered company, and zero when it isn't — no
            partial or guessed points.
          </DrawerDescription>
        </DrawerHeader>

        <ErrorBanner message={loadError} />

        {rubrics === null ? (
          <p className="muted">Loading...</p>
        ) : rubrics.length === 0 ? (
          <EmptyState title="No scoring rubric yet" hint="Create one below before recomputing any lead's score." />
        ) : (
          <ul className="card-list card-list-static">
            {rubrics.map((rubric) => (
              <li key={rubric.id} className="card-list-item card-list-item-static">
                <div>
                  <strong>{rubric.name}</strong>
                  <span className="muted"> · {rubric.criteria.length} criteria</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <Badge tone={rubric.is_active ? "success" : "neutral"}>
                    {rubric.is_active ? "active" : "inactive"}
                  </Badge>
                  <button type="button" className="btn btn-secondary btn-small" onClick={() => openEditForm(rubric)}>
                    Edit
                  </button>
                  {!rubric.is_active ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      disabled={activatingId === rubric.id}
                      onClick={() => handleSetActive(rubric)}
                    >
                      {activatingId === rubric.id ? "Activating..." : "Set active"}
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}

        <ErrorBanner message={activateError} />

        {!formOpen ? (
          <button type="button" className="btn btn-primary" onClick={openCreateForm}>
            New rubric
          </button>
        ) : (
          <form className="form" onSubmit={handleSaveRubric}>
            <ErrorBanner message={saveError} />
            <label className="field">
              <span>Rubric name</span>
              <input
                required
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="e.g. Default ICP fit"
              />
            </label>

            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Key</th>
                    <th>Label</th>
                    <th>Weight</th>
                    <th>Description</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {form.criteria.map((c, i) => (
                    <tr key={i}>
                      <td>
                        <input
                          required
                          value={c.key}
                          onChange={(e) => updateCriterionDraft(i, { key: e.target.value })}
                          placeholder="budget_confirmed"
                        />
                      </td>
                      <td>
                        <input
                          required
                          value={c.label}
                          onChange={(e) => updateCriterionDraft(i, { label: e.target.value })}
                          placeholder="Budget confirmed"
                        />
                      </td>
                      <td>
                        <input
                          required
                          type="number"
                          min={1}
                          value={c.weight}
                          onChange={(e) => updateCriterionDraft(i, { weight: e.target.value })}
                          placeholder="40"
                          style={{ width: 80 }}
                        />
                      </td>
                      <td>
                        <input
                          value={c.description}
                          onChange={(e) => updateCriterionDraft(i, { description: e.target.value })}
                          placeholder="optional"
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          disabled={form.criteria.length <= 1}
                          onClick={() => removeCriterionRow(i)}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="form-actions">
              <button type="button" className="btn btn-secondary btn-small" onClick={addCriterionRow}>
                Add criterion
              </button>
            </div>

            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? "Saving..." : editingRubricId ? "Save changes" : "Create rubric"}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setFormOpen(false);
                  setEditingRubricId(null);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </DrawerContent>
    </Drawer>
  );
}
