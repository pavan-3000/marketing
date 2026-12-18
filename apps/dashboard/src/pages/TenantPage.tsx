import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Navigate, useParams } from "react-router-dom";
import { FolderKanban, Plus } from "lucide-react";
import { Layout } from "../components/Layout";
import { api, ApiError } from "../api/client";
import type { JourneyResponse, Project, Tenant } from "../api/types";
import { setLastActiveTenantId } from "../lib/lastActiveTenant";
import { Button } from "../ui/Button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/Dialog";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { Skeleton } from "../ui/Skeleton";
import { useSource } from "./command-center/useSource";
import { InlineError } from "./command-center/widgets";
import { journeyMode } from "./growth-journey/journeyLogic";

const lastProjectKey = (tenantId: string) => `devlauch.lastProject.${tenantId}`;

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Tenant home: resolves which project to show (last active, else the
 * owner's first project), then sends the user into either that project's
 * Growth Journey (while any stage is still actionable) or its Growth
 * Overview (the former Command Center, once setup is done) — see
 * journeyMode() in growth-journey/journeyLogic.ts for the guided/condensed
 * decision, computed from the same GET .../journey data Growth Journey
 * itself uses. This page's own job beyond that redirect decision is just:
 * load the tenant's projects, and offer to create one if there are none yet.
 */
export function TenantPage() {
  const { tenantId } = useParams<{ tenantId: string }>();

  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId) return;
    setLoadError(null);
    try {
      const [tenantRes, projectsRes] = await Promise.all([
        api.get<{ tenant: Tenant }>(`/tenants/${tenantId}`),
        api.get<{ projects: Project[] }>(`/tenants/${tenantId}/projects`),
      ]);
      setTenant(tenantRes.tenant);
      setProjects(projectsRes.projects);
      setLastActiveTenantId(tenantId);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load this workspace.");
    }
  }, [tenantId]);

  useEffect(() => {
    load();
  }, [load]);

  const project = useMemo(() => {
    if (!tenantId || !projects || projects.length === 0) return null;
    if (justCreatedId) {
      const created = projects.find((p) => p.id === justCreatedId);
      if (created) return created;
    }
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(lastProjectKey(tenantId));
    } catch {
      stored = null;
    }
    return projects.find((p) => p.id === stored) ?? projects[0] ?? null;
  }, [tenantId, projects, justCreatedId]);

  const projectBase = tenantId && project ? `/tenants/${tenantId}/projects/${project.id}` : null;
  const [journey] = useSource(projectBase ? () => api.get<JourneyResponse>(`${projectBase}/journey`) : null, [projectBase]);

  if (projectBase) {
    // While the journey status is still loading (or failed to load), default
    // to Growth Journey — it's the safer landing spot (it handles its own
    // loading/error state), and most projects start out needing it anyway.
    const destination =
      journey.status === "ready" && journeyMode(journey.data.stages) === "condensed" ? "growth-overview" : "growth-journey";
    return <Navigate to={`${projectBase}/${destination}`} replace />;
  }

  return (
    <Layout crumbs={[{ label: tenant?.name ?? "Workspace" }]} tenantName={tenant?.name}>
      <div data-ui className="flex flex-col gap-5 font-sans">
        {loadError ? <InlineError message={loadError} onRetry={load} /> : null}

        {projects && projects.length === 0 ? (
          <NoProjectYet onCreate={() => setCreateOpen(true)} />
        ) : projects === null && !loadError ? (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-32 rounded-card" />
            ))}
          </div>
        ) : null}
      </div>

      {tenantId ? (
        <CreateProjectDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          tenantId={tenantId}
          onCreated={async (p) => {
            await load();
            setJustCreatedId(p.id);
          }}
        />
      ) : null}
    </Layout>
  );
}

function NoProjectYet({ onCreate }: { onCreate: () => void }) {
  return (
    <section data-ui className="rounded-card border border-dashed border-border-strong bg-surface px-6 py-12 text-center shadow-card">
      <span className="mx-auto grid size-12 place-items-center rounded-full bg-primary-soft text-primary-text">
        <FolderKanban className="size-6" />
      </span>
      <h2 className="mt-4 font-heading text-title font-semibold">Create your first project</h2>
      <p className="mx-auto mt-1 max-w-md text-body text-muted-foreground">
        A project is one website or product you want to grow. Once it exists, you'll land on its Growth Journey — a
        guided set of steps, then your visitors, leads, pipeline and AI recommendations.
      </p>
      <Button className="mt-5" onClick={onCreate}>
        <Plus /> Create project
      </Button>
    </section>
  );
}

function CreateProjectDialog({
  open,
  onOpenChange,
  tenantId,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  tenantId: string;
  onCreated: (p: Project) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setCreating(true);
    try {
      const res = await api.post<{ project: Project }>(`/tenants/${tenantId}/projects`, { name, slug });
      setName("");
      setSlug("");
      setSlugTouched(false);
      onOpenChange(false);
      await onCreated(res.project);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create project.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={handleCreate} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Create a project</DialogTitle>
            <DialogDescription>One website or product you want to grow. You'll get its lead-capture widget next.</DialogDescription>
          </DialogHeader>
          {error ? <InlineError message={error} /> : null}
          <Field label="Name">
            <Input
              required
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (!slugTouched) setSlug(slugify(e.target.value));
              }}
              placeholder="My Website"
            />
          </Field>
          <Field label="Slug" help="Lowercase letters, numbers and dashes">
            <Input
              required
              pattern="[a-z0-9]+(-[a-z0-9]+)*"
              value={slug}
              onChange={(e) => {
                setSlug(e.target.value);
                setSlugTouched(true);
              }}
              placeholder="my-website"
            />
          </Field>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={creating}>
              Create project
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
