import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Info, Mail, Plus, Radar, Send, Users } from "lucide-react";
import { applyBrandToDocument, brandCssVars } from "../../lib/theme";
import {
  Badge,
  Breadcrumbs,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  CodeBlock,
  ConfirmDialog,
  ConnectedBadge,
  CopyField,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Label,
  NeedsApprovalBadge,
  NotBuiltBadge,
  NotConnectedBadge,
  NotScoredBadge,
  ProgressBar,
  SampleDataBadge,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SendingOffBadge,
  Skeleton,
  SkeletonCards,
  SkeletonText,
  StatCard,
  StatGrid,
  StateView,
  StatusPill,
  Stepper,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  Toaster,
  Tooltip,
  TooltipProvider,
  toast,
  type ColumnDef,
  type ViewState,
} from "../../ui";

/*
  Design-system reference page (/dev/components).
  Everything shown here is EXAMPLE content for reviewing components — it is
  clearly labelled as such and never reaches a real workspace screen.
*/

const BRANDS = [
  { label: "Default emerald", value: null },
  { label: "Blue", value: "#2563eb" },
  { label: "Amber", value: "#f59e0b" },
  { label: "Rose", value: "#e11d48" },
  { label: "Near-white (contrast test)", value: "#f5f5f4" },
] as const;

type ExampleRow = { id: string; name: string; org: string; source: string; status: string; score: number | null };

const EXAMPLE_ROWS: ExampleRow[] = Array.from({ length: 32 }).map((_, i) => ({
  id: `ex-${i + 1}`,
  name: `Example lead ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? 2 : ""}`,
  org: `Example organization ${(i % 7) + 1}`,
  source: ["public_widget", "discovery", "manual"][i % 3] as string,
  status: ["new", "qualified", "contacted", "archived"][i % 4] as string,
  score: i % 5 === 0 ? null : (i * 37) % 100,
}));

const sourceLabel: Record<string, string> = { public_widget: "Website widget", discovery: "Discovery", manual: "Added by hand" };
const statusTone = { new: "info", qualified: "success", contacted: "brand", archived: "neutral" } as const;

function StateSwitch({ value, onChange }: { value: ViewState; onChange: (v: ViewState) => void }) {
  const opts: { v: ViewState; label: string }[] = [
    { v: "loading", label: "Loading" },
    { v: "empty", label: "Empty" },
    { v: "error", label: "Error" },
    { v: "ready", label: "Populated" },
  ];
  return (
    <div role="radiogroup" aria-label="Preview state" className="inline-flex rounded-control border border-border bg-surface p-0.5">
      {opts.map((o) => (
        <button
          key={o.v}
          type="button"
          role="radio"
          aria-checked={value === o.v}
          onClick={() => onChange(o.v)}
          className={`focus-ring rounded-[6px] px-2.5 py-1 text-body-sm font-medium ${
            value === o.v ? "bg-sidebar text-sidebar-text" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Section({ id, title, help, children, actions }: { id: string; title: string; help: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-20">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id={`${id}-title`} className="m-0 font-heading text-title font-semibold text-foreground">
            {title}
          </h2>
          <p className="m-0 text-body text-muted-foreground">{help}</p>
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

const NAV = [
  ["tokens", "Tokens"],
  ["buttons", "Buttons"],
  ["forms", "Form controls"],
  ["badges", "Badges & status"],
  ["cards", "Cards & stats"],
  ["table", "Data table"],
  ["states", "Screen states"],
  ["overlays", "Dialogs & drawers"],
  ["confirm", "Confirm (high risk)"],
  ["nav", "Navigation"],
  ["feedback", "Progress & toasts"],
  ["code", "Copy & code"],
] as const;

export function ComponentsShowcasePage() {
  const [brand, setBrand] = useState<string | null>(null);
  const [tableState, setTableState] = useState<ViewState>("ready");
  const [statState, setStatState] = useState<ViewState>("ready");
  const [listState, setListState] = useState<ViewState>("empty");
  const [confirmOpen, setConfirmOpen] = useState<null | "send" | "blocked" | "unknown" | "approve">(null);
  const [step, setStep] = useState(1);
  const [notify, setNotify] = useState(true);
  const [agree, setAgree] = useState(false);
  const [nameError, setNameError] = useState(false);

  useEffect(() => {
    document.title = "Components · DevLauch Growth Engine";
    let meta = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "robots";
      document.head.appendChild(meta);
    }
    meta.content = "noindex";
  }, []);

  // Apply the chosen brand both to <html> (so dialogs/toasts in portals get it)
  // — exactly what a workspace's saved brand color does.
  useEffect(() => {
    applyBrandToDocument(brandCssVars(brand));
    return () => applyBrandToDocument(null);
  }, [brand]);

  const columns = useMemo<ColumnDef<ExampleRow, unknown>[]>(
    () => [
      { accessorKey: "name", header: "Name", cell: (c) => <span className="font-medium">{String(c.getValue())}</span> },
      { accessorKey: "org", header: "Organization" },
      {
        accessorKey: "source",
        header: "Source",
        filterFn: "equals",
        cell: (c) => <Badge tone="outline">{sourceLabel[String(c.getValue())] ?? String(c.getValue())}</Badge>,
      },
      {
        accessorKey: "status",
        header: "Status",
        filterFn: "equals",
        cell: (c) => {
          const v = String(c.getValue()) as keyof typeof statusTone;
          return <StatusPill tone={statusTone[v]}>{v[0]?.toUpperCase() + v.slice(1)}</StatusPill>;
        },
      },
      {
        accessorKey: "score",
        header: "Score",
        sortUndefined: "last",
        cell: (c) => {
          const v = c.getValue() as number | null;
          return v === null ? (
            <span className="inline-flex items-center gap-2">
              <NotScoredBadge />
              <Button variant="link" size="sm" onClick={(e) => { e.stopPropagation(); toast("Run scoring (example)"); }}>
                Run scoring
              </Button>
            </span>
          ) : (
            <span className="tabular-nums">{v}</span>
          );
        },
      },
    ],
    [],
  );

  return (
    <TooltipProvider>
      <div data-ui className="ui-root min-h-screen bg-background">
        <header className="sticky top-0 z-20 border-b border-sidebar-border bg-sidebar text-sidebar-text">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-3 px-4 py-3 sm:px-6">
            <span className="flex size-8 items-center justify-center rounded-control bg-primary font-heading text-body-sm font-bold text-primary-foreground">
              DL
            </span>
            <div className="mr-auto">
              <p className="m-0 font-heading text-title-sm font-semibold">Design system</p>
              <p className="m-0 text-caption text-sidebar-muted">Components and states for the dashboard. Example content only.</p>
            </div>
            <label className="flex items-center gap-2 text-body-sm text-sidebar-muted" htmlFor="brand-select">
              Workspace brand
            </label>
            <select
              id="brand-select"
              value={brand ?? ""}
              onChange={(e) => setBrand(e.target.value || null)}
              className="!h-8 !rounded-control !border-sidebar-border !bg-sidebar-hover !py-0 !text-body-sm !text-sidebar-text"
            >
              {BRANDS.map((b) => (
                <option key={b.label} value={b.value ?? ""}>
                  {b.label}
                </option>
              ))}
            </select>
          </div>
        </header>

        <div className="mx-auto grid max-w-7xl gap-8 px-4 py-8 sm:px-6 lg:grid-cols-[12rem_1fr]">
          <nav aria-label="Sections" className="hidden lg:block">
            <ul className="sticky top-24 flex flex-col gap-0.5">
              {NAV.map(([id, label]) => (
                <li key={id}>
                  <a href={`#${id}`} className="focus-ring block rounded-[6px] px-2.5 py-1.5 text-body-sm text-muted-foreground no-underline hover:bg-surface-sunken hover:text-foreground">
                    {label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>

          <main className="flex min-w-0 flex-col gap-12">
            <div className="flex flex-col gap-1">
              <Breadcrumbs items={[{ label: "Developer", to: "/" }, { label: "Components" }]} />
              <h1 className="m-0 font-heading text-page-title font-semibold text-foreground">Components</h1>
              <p className="m-0 text-body text-muted-foreground">
                Every building block used by the dashboard, shown in loading, empty, error and populated states.
              </p>
            </div>

            <Section id="tokens" title="Tokens" help="Colors, type, radius and elevation. Brand colors change with the workspace brand.">
              <div className="grid gap-4 md:grid-cols-2">
                <Card>
                  <CardHeader><CardTitle>Color</CardTitle><CardDescription>Brand, surfaces and status colors.</CardDescription></CardHeader>
                  <CardContent className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                    {[
                      ["Primary", "bg-primary"],
                      ["Primary soft", "bg-primary-soft"],
                      ["Sidebar", "bg-sidebar"],
                      ["Success", "bg-success"],
                      ["Warning", "bg-warning"],
                      ["Danger", "bg-danger"],
                      ["Info", "bg-info"],
                      ["Surface", "bg-surface"],
                      ["Background", "bg-background"],
                    ].map(([name, cls]) => (
                      <div key={name} className="flex items-center gap-2">
                        <span className={`size-8 shrink-0 rounded-control border border-border ${cls}`} aria-hidden="true" />
                        <span className="text-body-sm text-foreground">{name}</span>
                      </div>
                    ))}
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader><CardTitle>Type & shape</CardTitle><CardDescription>Space Grotesk headings, Inter body. Radius 8 / 12.</CardDescription></CardHeader>
                  <CardContent className="flex flex-col gap-2">
                    <p className="font-heading text-page-title font-semibold">Page title 24</p>
                    <p className="font-heading text-title font-semibold">Section title 20</p>
                    <p className="font-heading text-title-sm font-semibold">Card title 16</p>
                    <p className="text-body">Body text 14 — default for tables and forms.</p>
                    <p className="text-body-sm text-muted-foreground">Secondary text 13</p>
                    <p className="text-caption text-subtle-foreground">Caption 12</p>
                    <p className="text-body text-primary-text">Brand-colored text (always AA on white)</p>
                    <div className="mt-2 flex gap-3">
                      <span className="flex h-12 w-20 items-center justify-center rounded-control border border-border bg-surface text-caption shadow-xs">8 · xs</span>
                      <span className="flex h-12 w-20 items-center justify-center rounded-card border border-border bg-surface text-caption shadow-card">12 · card</span>
                      <span className="flex h-12 w-20 items-center justify-center rounded-card border border-border bg-surface text-caption shadow-overlay">overlay</span>
                    </div>
                  </CardContent>
                </Card>
              </div>
            </Section>

            <Section id="buttons" title="Buttons" help="One primary action per page header. Icon-only buttons always have a label for screen readers.">
              <Card><CardContent className="flex flex-wrap items-center gap-3">
                <Button><Plus aria-hidden="true" />Add lead</Button>
                <Button variant="secondary">Export</Button>
                <Button variant="ghost">Cancel</Button>
                <Button variant="danger">Delete</Button>
                <Button variant="link">View details</Button>
                <Button loading>Saving</Button>
                <Button disabled>Disabled</Button>
                <Button size="sm">Small</Button>
                <Button size="lg">Large</Button>
                <Tooltip content="Invite a teammate">
                  <Button variant="secondary" size="icon" aria-label="Invite a teammate"><Users aria-hidden="true" /></Button>
                </Tooltip>
              </CardContent></Card>
            </Section>

            <Section id="forms" title="Form controls" help="Every control has a visible label. Help text sits under the field; errors are announced.">
              <Card>
                <CardContent className="grid gap-5 md:grid-cols-2">
                  <Field label="Project name" help="Shown to your team only." required error={nameError ? "Enter a project name." : undefined}>
                    <Input name="name" placeholder="e.g. Main website" onBlur={(e) => setNameError(e.target.value.trim() === "")} />
                  </Field>
                  <Field label="Lead source" help="Where this lead came from.">
                    <Select defaultValue="manual" name="source">
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="manual">Added by hand</SelectItem>
                        <SelectItem value="public_widget">Website widget</SelectItem>
                        <SelectItem value="discovery">Discovery</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Notes" help="Optional." className="md:col-span-2">
                    <Textarea name="notes" placeholder="Anything your team should know" />
                  </Field>
                  <div className="flex items-center gap-2">
                    <Checkbox id="agree" checked={agree} onCheckedChange={(v) => setAgree(v === true)} />
                    <Label htmlFor="agree">I have permission to contact this person</Label>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch id="notify" checked={notify} onCheckedChange={setNotify} />
                    <Label htmlFor="notify">Email me when a lead arrives ({notify ? "on" : "off"})</Label>
                  </div>
                </CardContent>
              </Card>
            </Section>

            <Section id="badges" title="Badges & status" help="Status always has text, never color alone. Honest badges replace missing or fake values.">
              <Card><CardContent className="flex flex-col gap-4">
                <div className="flex flex-wrap gap-2">
                  <StatusPill tone="info">New</StatusPill>
                  <StatusPill tone="success">Approved</StatusPill>
                  <StatusPill tone="warning">Waiting for approval</StatusPill>
                  <StatusPill tone="danger">Rejected</StatusPill>
                  <StatusPill tone="neutral">Archived</StatusPill>
                  <Badge tone="brand">Brand</Badge>
                  <Badge tone="outline">Outline</Badge>
                </div>
                <div className="flex flex-wrap gap-2">
                  <SampleDataBadge />
                  <NotScoredBadge />
                  <NotConnectedBadge />
                  <ConnectedBadge />
                  <NotBuiltBadge />
                  <SendingOffBadge />
                  <NeedsApprovalBadge />
                </div>
              </CardContent></Card>
            </Section>

            <Section
              id="cards"
              title="Cards & stats"
              help="Stat values come from the API. With no value the card says “No data yet” — never a made-up number."
              actions={<StateSwitch value={statState} onChange={setStatState} />}
            >
              <StateView
                state={statState}
                loading={<SkeletonCards />}
                error={<ErrorState title="Couldn't load overview" message="The server didn't respond." onRetry={() => setStatState("ready")} />}
                empty={
                  <StatGrid>
                    <StatCard label="Leads" value={null} help="Add the website widget to start collecting leads." />
                    <StatCard label="Campaigns" value={null} />
                    <StatCard label="Agent runs" value={null} />
                    <StatCard label="Waiting for approval" value={null} />
                  </StatGrid>
                }
              >
                <StatGrid>
                  <StatCard label="Leads (example)" value="42" icon={<Users />} help="Last 30 days" />
                  <StatCard label="Campaigns (example)" value="3" icon={<Mail />} />
                  <StatCard label="Agent runs (example)" value="7" icon={<Radar />} badge={<SampleDataBadge />} />
                  <StatCard label="Waiting for approval (example)" value="1" icon={<Send />} badge={<NeedsApprovalBadge />} />
                </StatGrid>
              </StateView>
              <Card className="mt-4">
                <CardHeader><CardTitle>Card with footer</CardTitle><CardDescription>Use for grouped settings or summaries.</CardDescription></CardHeader>
                <CardContent><SkeletonText lines={2} /></CardContent>
                <CardFooter><Button variant="ghost">Cancel</Button><Button>Save</Button></CardFooter>
              </Card>
            </Section>

            <Section
              id="table"
              title="Data table"
              help="Sort, search (debounced), filter, paginate, select rows for bulk actions, hide columns. Scrolls sideways on small screens."
              actions={<StateSwitch value={tableState} onChange={setTableState} />}
            >
              <DataTable<ExampleRow>
                label="Example leads"
                columns={columns}
                data={tableState === "empty" ? [] : EXAMPLE_ROWS}
                getRowId={(r) => r.id}
                loading={tableState === "loading"}
                error={tableState === "error" ? "The server returned an error (example)." : null}
                onRetry={() => setTableState("ready")}
                searchPlaceholder="Search leads"
                pageSize={10}
                enableSelection
                filters={[
                  { columnId: "status", label: "Statuses", options: ["new", "qualified", "contacted", "archived"].map((s) => ({ value: s, label: s[0]!.toUpperCase() + s.slice(1) })) },
                  { columnId: "source", label: "Sources", options: Object.entries(sourceLabel).map(([value, label]) => ({ value, label })) },
                ]}
                bulkActions={(rows, clear) => (
                  <>
                    <Button size="sm" variant="secondary" onClick={() => { toast.success(`${rows.length} example leads archived`); clear(); }}>Archive</Button>
                    <Button size="sm" variant="secondary" onClick={() => setConfirmOpen("send")}>Add to campaign…</Button>
                  </>
                )}
                empty={
                  <EmptyState
                    description="Leads appear here when someone fills in your website widget or you add them from Discovery."
                    action={<><Button><Plus aria-hidden="true" />Set up the widget</Button><Button variant="secondary">Open Discovery</Button></>}
                  />
                }
              />
            </Section>

            <Section
              id="states"
              title="Screen states"
              help="Every screen has these four. Switch to see each one."
              actions={<StateSwitch value={listState} onChange={setListState} />}
            >
              <StateView
                state={listState}
                loading={<Card><CardContent className="flex flex-col gap-3"><Skeleton className="h-5 w-40" /><SkeletonText lines={4} /></CardContent></Card>}
                empty={<EmptyState description="Nobody has approved or rejected anything yet." action={<Button variant="secondary">Go to campaigns</Button>} />}
                error={<ErrorState message="Network error: the server could not be reached." onRetry={() => setListState("ready")} />}
              >
                <Card><CardContent className="flex flex-col gap-2">
                  <p className="font-medium">Populated (example)</p>
                  <p className="text-body text-muted-foreground">Real content renders here once data arrives.</p>
                </CardContent></Card>
              </StateView>
              <div className="mt-4">
                <ErrorState compact title="Couldn't save" message="Your changes were not saved." onRetry={() => toast("Retrying (example)")} />
              </div>
            </Section>

            <Section id="overlays" title="Dialogs & drawers" help="Dialogs for focused tasks; drawers for details and filters. Esc closes; focus is trapped and restored.">
              <Card><CardContent className="flex flex-wrap gap-3">
                <Dialog>
                  <DialogTrigger asChild><Button variant="secondary">Open dialog</Button></DialogTrigger>
                  <DialogContent>
                    <DialogHeader>
                      <DialogTitle>Rename project</DialogTitle>
                      <DialogDescription>Only your team sees this name.</DialogDescription>
                    </DialogHeader>
                    <Field label="Project name"><Input name="name" defaultValue="Main website" /></Field>
                    <DialogFooter><Button variant="secondary">Cancel</Button><Button>Save</Button></DialogFooter>
                  </DialogContent>
                </Dialog>
                <Drawer>
                  <DrawerTrigger asChild><Button variant="secondary">Open drawer</Button></DrawerTrigger>
                  <DrawerContent>
                    <DrawerHeader>
                      <DrawerTitle>Example lead A</DrawerTitle>
                      <DrawerDescription>Quick look without leaving the list.</DrawerDescription>
                    </DrawerHeader>
                    <div className="flex flex-wrap gap-2"><StatusPill tone="info">New</StatusPill><NotScoredBadge /></div>
                    <SkeletonText lines={5} />
                    <DrawerFooter><Button variant="secondary">Open full page</Button></DrawerFooter>
                  </DrawerContent>
                </Drawer>
              </CardContent></Card>
            </Section>

            <Section
              id="confirm"
              title="Confirm dialog (high risk)"
              help="Required for every send, publish, export, connect and approval. Shows exactly what will happen and whether credentials are set up."
            >
              <Card><CardContent className="flex flex-wrap gap-3">
                <Button onClick={() => setConfirmOpen("send")}><Send aria-hidden="true" />Send campaign…</Button>
                <Button variant="secondary" onClick={() => setConfirmOpen("blocked")}>Send with no credentials…</Button>
                <Button variant="secondary" onClick={() => setConfirmOpen("unknown")}>Credentials unknown…</Button>
                <Button variant="secondary" onClick={() => setConfirmOpen("approve")}>Approve campaign…</Button>
              </CardContent></Card>
              <ConfirmDialog
                open={confirmOpen === "send" || confirmOpen === "blocked" || confirmOpen === "unknown"}
                onOpenChange={(o) => !o && setConfirmOpen(null)}
                risk="high"
                title="Send this campaign?"
                description="Emails go out to real people as soon as you confirm. This can't be undone."
                details={[
                  { label: "Campaign", value: "Example spring outreach" },
                  { label: "Channel", value: "Email" },
                  { label: "Recipients", value: "12 leads in “Example list” (3 skipped: unsubscribed)" },
                  { label: "Sender", value: "hello@example.com" },
                  { label: "Content", value: <span className="italic">“Hi {"{first_name}"}, we help engineering colleges…”</span> },
                ]}
                credentialsConfigured={confirmOpen === "send" ? true : confirmOpen === "blocked" ? false : null}
                credentialsLabel="the email sender"
                confirmLabel="Send to 12 recipients"
                onConfirm={() =>
                  new Promise<void>((resolve) => window.setTimeout(() => { toast.success("Example only — nothing was sent"); resolve(); }, 900))
                }
              />
              <ConfirmDialog
                open={confirmOpen === "approve"}
                onOpenChange={(o) => !o && setConfirmOpen(null)}
                risk="high"
                title="Approve this campaign?"
                description="Approving lets it move on to sending. It does not send anything by itself."
                details={[
                  { label: "Campaign", value: "Example spring outreach" },
                  { label: "Requested by", value: "teammate@example.com" },
                  { label: "After approval", value: "Status changes to Approved. Sending still needs a connected sender." },
                ]}
                typeToConfirm="APPROVE"
                confirmLabel="Approve"
                onConfirm={() => Promise.reject(new Error("Example error: the server rejected the request. Nothing was changed."))}
              />
            </Section>

            <Section id="nav" title="Navigation" help="Breadcrumbs on every page, tabs inside a page, steppers in wizards.">
              <Card><CardContent className="flex flex-col gap-6">
                <Breadcrumbs items={[{ label: "Example workspace", to: "/" }, { label: "Main website", to: "/" }, { label: "Leads", to: "/" }, { label: "Example lead A" }]} />
                <Tabs defaultValue="overview">
                  <TabsList aria-label="Lead sections">
                    <TabsTrigger value="overview">Overview</TabsTrigger>
                    <TabsTrigger value="activity">Activity</TabsTrigger>
                    <TabsTrigger value="notes">Notes</TabsTrigger>
                  </TabsList>
                  <TabsContent value="overview"><p className="text-body text-muted-foreground">Overview tab content.</p></TabsContent>
                  <TabsContent value="activity"><EmptyState description="No activity has been recorded for this lead." /></TabsContent>
                  <TabsContent value="notes"><p className="text-body text-muted-foreground">Notes tab content.</p></TabsContent>
                </Tabs>
                <div className="flex flex-col gap-3">
                  <Stepper
                    current={step}
                    steps={[
                      { label: "Name your workspace" },
                      { label: "Add a project", description: "Your website or product" },
                      { label: "Install the widget" },
                      { label: "Invite your team" },
                    ]}
                  />
                  <div className="flex gap-2">
                    <Button variant="secondary" size="sm" disabled={step === 0} onClick={() => setStep((s) => s - 1)}>Back</Button>
                    <Button size="sm" disabled={step === 3} onClick={() => setStep((s) => s + 1)}>Next</Button>
                  </div>
                </div>
              </CardContent></Card>
            </Section>

            <Section id="feedback" title="Progress & toasts" help="Progress values come from real counts. Toasts confirm results; they never replace a confirm dialog.">
              <Card><CardContent className="flex flex-col gap-5">
                <ProgressBar label="Monthly lead limit (example)" value={320} max={1000} valueLabel="320 of 1,000" />
                <ProgressBar label="Warm-up progress (example)" value={9} max={10} tone="warning" valueLabel="9 of 10 days" />
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" onClick={() => toast.success("Saved", { description: "Your changes were saved." })}>Success toast</Button>
                  <Button variant="secondary" onClick={() => toast.error("Couldn't save", { description: "Please try again." })}>Error toast</Button>
                  <Button variant="secondary" onClick={() => toast("Heads up", { description: "Neutral information.", icon: <Info className="size-4" /> })}>Info toast</Button>
                </div>
              </CardContent></Card>
            </Section>

            <Section id="code" title="Copy & code" help="For keys, IDs and the website widget snippet.">
              <div className="grid gap-4 md:grid-cols-2">
                <Card><CardContent className="flex flex-col gap-4">
                  <CopyField label="Public widget key (example)" value="pk_example_0000000000000000" />
                  <CopyField label="Secret value (example)" value="sk_example_hidden_value_1234" mask />
                </CardContent></Card>
                <CodeBlock
                  title="Website widget snippet (example)"
                  code={`<script src="https://example.com/widget.js"\n  data-key="pk_example_0000000000000000" async></script>`}
                />
              </div>
            </Section>
          </main>
        </div>
        <Toaster />
      </div>
    </TooltipProvider>
  );
}

export default ComponentsShowcasePage;
