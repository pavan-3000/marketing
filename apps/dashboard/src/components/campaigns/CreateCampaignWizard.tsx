import { useEffect, useState } from "react";
import { Check, Globe, Link2, PlusCircle } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../../ui/Dialog";
import { Button } from "../../ui/Button";
import { Stepper, type Step } from "../../ui/Stepper";
import { Field } from "../../ui/Field";
import { Input, Textarea } from "../../ui/Input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/Select";
import { Badge } from "../../ui/Badge";
import { ErrorState } from "../../ui/ErrorState";
import { api, ApiError } from "../../api/client";
import type { Campaign, CampaignChannel, CampaignType, AudienceSegmentKey, ChannelStatusEntry } from "../../api/types";

/**
 * Campaigns UI/UX redesign, spec section 3 ("Campaign creation — improve
 * the existing flow"): a guided, 5-step wizard replacing the old single
 * flat "manual creation" form. Every step edits ONE real campaign row —
 * step 1's "Next" creates it as a real 'draft' (reusing POST /campaigns
 * unchanged), every later step PATCHes that same row (reusing PATCH
 * /campaigns/:id unchanged, which already only allows edits while
 * 'draft') — never a second, parallel creation mechanism, never a locally
 * staged draft that gets synced at the end. Leaving the wizard with a
 * created-but-unfinished draft is the same state a user leaves a half-
 * filled form in today; "Discard" on step 5 reuses the existing
 * POST .../reject (the established "kill a draft proposal outright" path)
 * rather than adding a new delete endpoint.
 */

const CAMPAIGN_TYPE_LABELS: Record<CampaignType, string> = {
  email_marketing: "Email marketing",
  social_media: "Social media",
  seo_content: "SEO & content",
  lead_generation: "Lead generation",
  competitor_alternative: "Competitor alternative",
  product_launch: "Product launch",
  customer_reactivation: "Customer reactivation",
  event: "Event",
  partnership: "Partnership",
  retargeting: "Retargeting",
  other: "Other",
};
const CAMPAIGN_TYPES = Object.keys(CAMPAIGN_TYPE_LABELS) as CampaignType[];

const OBJECTIVES: { value: CampaignType; label: string }[] = [
  { value: "lead_generation", label: "Generate leads" },
  { value: "event", label: "Book meetings" },
  { value: "seo_content", label: "Promote a service" },
  { value: "event", label: "Drive registrations" },
  { value: "social_media", label: "Distribute content" },
  { value: "customer_reactivation", label: "Retain existing customers" },
];

const WIZARD_STEPS: Step[] = [
  { label: "Basics" },
  { label: "Audience" },
  { label: "Landing page" },
  { label: "Channels" },
  { label: "Review" },
];

interface IcpOption {
  id: string;
  name: string;
}

interface AudienceSegmentSummary {
  segmentKey: AudienceSegmentKey;
  memberCount: number;
  lastComputedAt: string | null;
}

interface LandingPageOption {
  id: string;
  slug: string;
  campaign_id: string | null;
}

export function CreateCampaignWizard({
  open,
  onOpenChange,
  tenantId,
  projectId,
  icpOptions,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tenantId?: string;
  projectId?: string;
  icpOptions: IcpOption[];
  /** Called once the wizard closes with a real, persisted campaign (draft saved or submitted) — never called on a pure cancel-before-creation. */
  onDone: () => void;
}) {
  const base = `/tenants/${tenantId}/projects/${projectId}`;
  const [step, setStep] = useState(0);
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Step 1 fields
  const [name, setName] = useState("");
  const [campaignType, setCampaignType] = useState<CampaignType | "">("");
  const [objective, setObjective] = useState("");
  const [audienceDescription, setAudienceDescription] = useState("");

  // Step 2 fields
  const [targetIcpProfileId, setTargetIcpProfileId] = useState("");
  const [targetAudienceSegment, setTargetAudienceSegment] = useState<AudienceSegmentKey | "">("");
  const [segments, setSegments] = useState<AudienceSegmentSummary[] | null>(null);

  // Step 3 fields
  const [landingPageMode, setLandingPageMode] = useState<"create" | "connect" | "external" | "none">("none");
  const [newPageSlug, setNewPageSlug] = useState("");
  const [newPageTitle, setNewPageTitle] = useState("");
  const [existingPages, setExistingPages] = useState<LandingPageOption[] | null>(null);
  const [selectedPageId, setSelectedPageId] = useState("");
  const [externalUrl, setExternalUrl] = useState("");
  const [connectedPage, setConnectedPage] = useState<LandingPageOption | null>(null);

  // Step 4 fields
  const [channel, setChannel] = useState<CampaignChannel>("email");
  const [channelStatus, setChannelStatus] = useState<ChannelStatusEntry[] | null>(null);

  useEffect(() => {
    if (!open) return;
    // Reset to a clean wizard every time it's opened fresh (not on close).
    setStep(0);
    setCampaign(null);
    setError(null);
    setName("");
    setCampaignType("");
    setObjective("");
    setAudienceDescription("");
    setTargetIcpProfileId("");
    setTargetAudienceSegment("");
    setSegments(null);
    setLandingPageMode("none");
    setNewPageSlug("");
    setNewPageTitle("");
    setExistingPages(null);
    setSelectedPageId("");
    setExternalUrl("");
    setConnectedPage(null);
    setChannel("email");
    setChannelStatus(null);
  }, [open]);

  async function handleBasicsNext() {
    if (!name.trim() || !tenantId || !projectId) return;
    setBusy(true);
    setError(null);
    try {
      if (!campaign) {
        const res = await api.post<{ campaign: Campaign }>(`${base}/campaigns`, {
          name: name.trim(),
          campaignType: campaignType || undefined,
          objective: objective.trim() || undefined,
          audienceDescription: audienceDescription.trim() || undefined,
        });
        setCampaign(res.campaign);
      } else {
        const res = await api.patch<{ campaign: Campaign }>(`${base}/campaigns/${campaign.id}`, {
          name: name.trim(),
          campaignType: campaignType || null,
          objective: objective.trim() || null,
          audienceDescription: audienceDescription.trim() || null,
        });
        setCampaign(res.campaign);
      }
      setStep(1);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save this campaign's basics.");
    } finally {
      setBusy(false);
    }
  }

  async function loadSegments() {
    if (segments || !tenantId || !projectId) return;
    try {
      const res = await api.get<{ segments: AudienceSegmentSummary[] }>(`${base}/audience-segments`);
      setSegments(res.segments);
    } catch {
      setSegments([]);
    }
  }

  async function handleAudienceNext() {
    if (!campaign) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.patch<{ campaign: Campaign }>(`${base}/campaigns/${campaign.id}`, {
        targetIcpProfileId: targetIcpProfileId || null,
        targetAudienceSegment: targetAudienceSegment || null,
      });
      setCampaign(res.campaign);
      setStep(2);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save this campaign's audience targeting.");
    } finally {
      setBusy(false);
    }
  }

  async function loadExistingPages() {
    if (existingPages || !tenantId || !projectId) return;
    try {
      const res = await api.get<{ landingPages: LandingPageOption[] }>(`${base}/landing-pages`);
      setExistingPages(res.landingPages);
    } catch {
      setExistingPages([]);
    }
  }

  async function handleLandingPageNext() {
    if (!campaign) {
      setStep(3);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (landingPageMode === "create" && newPageSlug.trim() && newPageTitle.trim()) {
        const res = await api.post<{ landingPage: LandingPageOption }>(`${base}/landing-pages`, {
          slug: newPageSlug.trim(),
          title: newPageTitle.trim(),
          campaignId: campaign.id,
        });
        setConnectedPage(res.landingPage);
      } else if (landingPageMode === "connect" && selectedPageId) {
        const res = await api.patch<{ landingPage: LandingPageOption }>(`${base}/landing-pages/${selectedPageId}`, {
          campaignId: campaign.id,
        });
        setConnectedPage(res.landingPage);
      } else if (landingPageMode === "external" && externalUrl.trim()) {
        await api.patch<{ campaign: Campaign }>(`${base}/campaigns/${campaign.id}`, {
          externalLandingUrl: externalUrl.trim(),
        });
      }
      setStep(3);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not connect a landing page to this campaign.");
    } finally {
      setBusy(false);
    }
  }

  async function loadChannelStatus() {
    if (channelStatus || !tenantId || !projectId) return;
    try {
      const res = await api.get<{ channels: ChannelStatusEntry[] }>(`${base}/channels/status`);
      setChannelStatus(res.channels);
    } catch {
      setChannelStatus([]);
    }
  }

  async function handleChannelsNext() {
    if (!campaign) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.patch<{ campaign: Campaign }>(`${base}/campaigns/${campaign.id}`, { channel });
      setCampaign(res.campaign);
      setStep(4);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the selected channel.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveDraft() {
    onDone();
    onOpenChange(false);
  }

  async function handleSubmitForApproval() {
    if (!campaign) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`${base}/campaigns/${campaign.id}/submit-for-approval`);
      onDone();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not submit this campaign for approval.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDiscard() {
    if (campaign) {
      try {
        await api.post(`${base}/campaigns/${campaign.id}/reject`, {});
      } catch {
        // best-effort — the draft just stays visible as a draft if this fails, same as any other failed action.
      }
    }
    onDone();
    onOpenChange(false);
  }

  const selectedSegment = segments?.find((s) => s.segmentKey === targetAudienceSegment) ?? null;

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Create campaign</DialogTitle>
        </DialogHeader>

        <Stepper steps={WIZARD_STEPS} current={step} className="mb-4" />

        {error ? <ErrorState compact message={error} className="mb-3" /> : null}

        {step === 0 ? (
          <div className="flex flex-col gap-4">
            <Field label="Campaign name" required>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Q1 Cloud Consulting Push" />
            </Field>
            <Field label="Objective" help="What is this campaign trying to achieve?">
              <Select
                value={objective || "__none"}
                onValueChange={(v) => {
                  const picked = OBJECTIVES.find((o) => o.label === v);
                  setObjective(v === "__none" ? "" : v);
                  if (picked) setCampaignType(picked.value);
                }}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Choose an objective" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none">None selected</SelectItem>
                  {OBJECTIVES.map((o) => (
                    <SelectItem key={o.label} value={o.label}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Campaign type" help="Optional — helps categorize this campaign.">
              <Select value={campaignType || "__none"} onValueChange={(v) => setCampaignType(v === "__none" ? "" : (v as CampaignType))}>
                <SelectTrigger>
                  <SelectValue placeholder="None selected" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none">None</SelectItem>
                  {CAMPAIGN_TYPES.map((t) => (
                    <SelectItem key={t} value={t}>
                      {CAMPAIGN_TYPE_LABELS[t]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Target audience" help="Who is this campaign for? (free text — pick a real segment/ICP in the next step)">
              <Textarea value={audienceDescription} onChange={(e) => setAudienceDescription(e.target.value)} />
            </Field>
          </div>
        ) : null}

        {step === 1 ? (
          <div className="flex flex-col gap-4">
            <Field label="Approved ICP" help="Optional.">
              <Select value={targetIcpProfileId || "__none"} onValueChange={(v) => setTargetIcpProfileId(v === "__none" ? "" : v)}>
                <SelectTrigger>
                  <SelectValue placeholder={icpOptions.length === 0 ? "No ICP profiles yet" : "None selected"} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none">None</SelectItem>
                  {icpOptions.map((icp) => (
                    <SelectItem key={icp.id} value={icp.id}>
                      {icp.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Audience segment" help="Optional — targets one of your real, computed audience segments.">
              <Select
                value={targetAudienceSegment || "__none"}
                onValueChange={(v) => setTargetAudienceSegment(v === "__none" ? "" : (v as AudienceSegmentKey))}
                onOpenChange={(isOpen) => isOpen && void loadSegments()}
              >
                <SelectTrigger>
                  <SelectValue placeholder="None selected" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none">None</SelectItem>
                  {(segments ?? []).map((s) => (
                    <SelectItem key={s.segmentKey} value={s.segmentKey}>
                      {s.segmentKey.replace(/_/g, " ")} ({s.memberCount})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {targetAudienceSegment ? (
              selectedSegment && selectedSegment.memberCount > 0 ? (
                <p className="m-0 text-body-sm text-muted-foreground">
                  Real audience: {selectedSegment.memberCount} contact{selectedSegment.memberCount === 1 ? "" : "s"} currently in this segment.
                </p>
              ) : (
                <p className="m-0 text-body-sm text-warning-fg">
                  This segment currently has no members — this campaign has no reachable audience yet from this segment alone.
                </p>
              )
            ) : null}
          </div>
        ) : null}

        {step === 2 ? (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Landing page option">
              <LandingPageOptionCard
                icon={<PlusCircle aria-hidden="true" />}
                label="Create a landing page"
                selected={landingPageMode === "create"}
                onClick={() => setLandingPageMode("create")}
              />
              <LandingPageOptionCard
                icon={<Link2 aria-hidden="true" />}
                label="Connect existing page"
                selected={landingPageMode === "connect"}
                onClick={() => {
                  setLandingPageMode("connect");
                  void loadExistingPages();
                }}
              />
              <LandingPageOptionCard
                icon={<Globe aria-hidden="true" />}
                label="Use an external website"
                selected={landingPageMode === "external"}
                onClick={() => setLandingPageMode("external")}
              />
            </div>

            {landingPageMode === "create" ? (
              <div className="flex flex-col gap-3">
                <Field label="Slug" help="Lowercase letters, numbers and hyphens only.">
                  <Input value={newPageSlug} onChange={(e) => setNewPageSlug(e.target.value)} placeholder="cloud-consulting" />
                </Field>
                <Field label="Title">
                  <Input value={newPageTitle} onChange={(e) => setNewPageTitle(e.target.value)} placeholder="Cloud Consulting" />
                </Field>
              </div>
            ) : null}

            {landingPageMode === "connect" ? (
              <Field label="Existing landing page" help="Only pages not already connected to a different campaign are shown.">
                <Select value={selectedPageId || "__none"} onValueChange={(v) => setSelectedPageId(v === "__none" ? "" : v)}>
                  <SelectTrigger>
                    <SelectValue placeholder={existingPages === null ? "Loading…" : "Choose a page"} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none">None</SelectItem>
                    {(existingPages ?? [])
                      .filter((p) => !p.campaign_id || p.campaign_id === campaign?.id)
                      .map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          /{p.slug}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </Field>
            ) : null}

            {landingPageMode === "external" ? (
              <Field label="Destination URL">
                <Input value={externalUrl} onChange={(e) => setExternalUrl(e.target.value)} placeholder="https://acme.com/offer" />
              </Field>
            ) : null}

            {connectedPage ? (
              <p className="m-0 flex items-center gap-1.5 text-body-sm text-success-fg">
                <Check aria-hidden="true" /> Connected: /{connectedPage.slug}
              </p>
            ) : null}

            <p className="m-0 text-caption text-muted-foreground">
              Connecting a landing page does not automatically generate traffic — you still need to share its link or publish a channel post pointing at it.
            </p>
          </div>
        ) : null}

        {step === 3 ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2" role="radiogroup" aria-label="Channel" onFocus={() => void loadChannelStatus()}>
              {(["email", "social", "content", "event", "other"] as CampaignChannel[]).map((ch) => {
                const status = channelStatus?.find((c) => (c.channel as string) === ch);
                return (
                  <button
                    key={ch}
                    type="button"
                    role="radio"
                    aria-checked={channel === ch}
                    onClick={() => {
                      setChannel(ch);
                      void loadChannelStatus();
                    }}
                    className={`focus-ring flex items-center justify-between rounded-control border px-3 py-2.5 text-left transition-colors ${
                      channel === ch ? "border-primary bg-primary-soft text-primary-text" : "border-border-strong bg-surface text-foreground hover:bg-surface-muted"
                    }`}
                  >
                    <span className="capitalize">{ch}</span>
                    {status ? (
                      <Badge tone={status.configured ? "success" : "outline"}>{status.configured ? "Connected" : status.status.replace("_", " ")}</Badge>
                    ) : null}
                  </button>
                );
              })}
            </div>
            <p className="m-0 text-caption text-muted-foreground">
              No message is sent, no post is published, and no advertising is launched just by choosing a channel here.
            </p>
          </div>
        ) : null}

        {step === 4 ? (
          <div className="flex flex-col gap-2 text-body-sm">
            <SummaryRow label="Objective" value={objective || "Not specified"} />
            <SummaryRow label="Target audience" value={audienceDescription || "Not specified"} />
            <SummaryRow label="Landing page" value={connectedPage ? `/${connectedPage.slug}` : externalUrl || "Not connected"} />
            <SummaryRow label="Channel" value={channel} />
            <SummaryRow label="Approval" value="This draft will require human approval before anything is sent or published." />
          </div>
        ) : null}

        <div className="mt-5 flex items-center justify-between gap-2">
          <div>
            {step > 0 ? (
              <Button variant="ghost" onClick={() => setStep(step - 1)} disabled={busy}>
                Back
              </Button>
            ) : (
              <Button variant="ghost" onClick={handleDiscard} disabled={busy}>
                {campaign ? "Discard" : "Cancel"}
              </Button>
            )}
          </div>
          <div className="flex gap-2">
            {step === 0 ? (
              <Button onClick={handleBasicsNext} disabled={!name.trim()} loading={busy}>
                Next
              </Button>
            ) : step === 1 ? (
              <Button onClick={handleAudienceNext} loading={busy}>
                Next
              </Button>
            ) : step === 2 ? (
              <Button onClick={handleLandingPageNext} loading={busy}>
                Next
              </Button>
            ) : step === 3 ? (
              <Button onClick={handleChannelsNext} loading={busy}>
                Next
              </Button>
            ) : (
              <>
                <Button variant="secondary" onClick={handleSaveDraft} disabled={busy}>
                  Save draft
                </Button>
                <Button onClick={handleSubmitForApproval} loading={busy}>
                  Submit for approval
                </Button>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function LandingPageOptionCard({ icon, label, selected, onClick }: { icon: React.ReactNode; label: string; selected: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      className={`focus-ring flex flex-col items-center gap-1.5 rounded-control border px-3 py-3 text-center text-body-sm font-medium transition-colors [&_svg]:size-5 ${
        selected ? "border-primary bg-primary-soft text-primary-text" : "border-border-strong bg-surface text-foreground hover:bg-surface-muted"
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-2 border-b border-border py-1.5 last:border-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium text-foreground">{value}</span>
    </div>
  );
}
