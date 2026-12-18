import { useEffect, useState } from "react";
import { Sparkles, TriangleAlert, CircleCheck, Pencil } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "../../ui/Card";
import { Button } from "../../ui/Button";
import { Badge } from "../../ui/Badge";
import { Collapsible } from "../../ui/Collapsible";
import { Field } from "../../ui/Field";
import { Input } from "../../ui/Input";
import { EmptyState } from "../../ui/EmptyState";
import type { DiscoveryStrategy, IcpProfile } from "../../api/types";

const textareaClass =
  "min-h-[4.5rem] w-full rounded-control border border-border-strong bg-surface px-3 py-2 font-sans text-body-sm text-foreground shadow-xs outline-none transition-colors focus-visible:border-primary-text focus-visible:ring-3 focus-visible:ring-ring";

function linesToArray(text: string): string[] {
  return text
    .split(/\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
}

interface EditState {
  targetCompanyTypes: string;
  industry: string;
  subIndustry: string;
  geography: string;
  companyCharacteristics: string;
  companySize: string;
  decisionMakerTitles: string;
  searchKeywords: string;
  exclusions: string;
  icpFitCriteria: string;
}

function strategyToEditState(s: DiscoveryStrategy): EditState {
  return {
    targetCompanyTypes: s.targetCompanyTypes.join(", "),
    industry: s.industry ?? "",
    subIndustry: s.subIndustry ?? "",
    geography: s.geography ?? "",
    companyCharacteristics: s.companyCharacteristics.join(", "),
    companySize: s.companySize ?? "",
    decisionMakerTitles: s.decisionMakerTitles.join(", "),
    searchKeywords: s.searchKeywords.join(", "),
    exclusions: s.exclusions.join(", "),
    icpFitCriteria: s.icpFitCriteria ?? "",
  };
}

export interface DiscoveryStrategyPatch {
  targetCompanyTypes?: string[];
  industry?: string | null;
  subIndustry?: string | null;
  geography?: string | null;
  companyCharacteristics?: string[];
  companySize?: string | null;
  decisionMakerTitles?: string[];
  searchKeywords?: string[];
  exclusions?: string[];
  icpFitCriteria?: string | null;
}

export function DiscoveryStrategyPanel({
  strategy,
  approvedIcpProfiles,
  loading,
  generating,
  accepting,
  error,
  message,
  onGenerate,
  onAccept,
  onSaveEdits,
  onOpenAdvancedSettings,
}: {
  strategy: DiscoveryStrategy | null;
  approvedIcpProfiles: IcpProfile[] | null;
  loading: boolean;
  generating: boolean;
  accepting: boolean;
  error: string | null;
  message: string | null;
  onGenerate: (force?: boolean) => void;
  onAccept: () => void;
  onSaveEdits: (patch: DiscoveryStrategyPatch) => void;
  onOpenAdvancedSettings: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [edit, setEdit] = useState<EditState | null>(null);

  useEffect(() => {
    if (!editing) setEdit(strategy ? strategyToEditState(strategy) : null);
  }, [strategy, editing]);

  const noApprovedIcp = (approvedIcpProfiles ?? []).length === 0;
  const icpName = strategy
    ? (approvedIcpProfiles ?? []).find((p) => p.id === strategy.icpProfileId)?.name ?? null
    : null;

  if (noApprovedIcp) {
    return (
      <Card id="discovery-strategy">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary-text" aria-hidden="true" />
            AI Discovery Strategy
          </CardTitle>
        </CardHeader>
        <CardContent>
          <EmptyState
            title="Approve an Ideal Customer Profile to get started"
            description="A discovery strategy is prepared automatically once an ICP is approved."
          />
        </CardContent>
      </Card>
    );
  }

  if (!strategy) {
    return (
      <Card id="discovery-strategy">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary-text" aria-hidden="true" />
            AI Discovery Strategy
          </CardTitle>
          <p className="m-0 text-body-sm text-muted-foreground">Generate a discovery strategy from your approved ICP.</p>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {error ? (
            <div className="rounded-control border border-danger/30 bg-danger-bg px-3 py-2 text-body-sm text-danger-fg">{error}</div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => onGenerate()} loading={generating || loading}>
              <Sparkles aria-hidden="true" />
              Generate discovery strategy
            </Button>
            <Button variant="secondary" onClick={onOpenAdvancedSettings}>
              Advanced settings
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card id="discovery-strategy">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary-text" aria-hidden="true" />
            AI Discovery Strategy
            <Badge tone={strategy.source === "ai_generated" ? "brand" : "outline"}>
              {strategy.source === "ai_generated" ? "AI-generated" : "From saved ICP data"}
            </Badge>
            {strategy.status === "accepted" ? <Badge tone="success">In use</Badge> : <Badge tone="neutral">Draft</Badge>}
            {strategy.customerEdited ? <Badge tone="info">Edited</Badge> : null}
          </CardTitle>
          <span className="text-caption text-muted-foreground">
            Targeting: {icpName ?? "approved ICP"}
          </span>
        </div>
        {message ? <p className="m-0 text-body-sm text-muted-foreground">{message}</p> : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error ? (
          <div className="rounded-control border border-danger/30 bg-danger-bg px-3 py-2 text-body-sm text-danger-fg">{error}</div>
        ) : null}

        {editing && edit ? (
          <div className="flex flex-col gap-3">
            <Field label="Target company types (comma-separated)">
              <Input value={edit.targetCompanyTypes} onChange={(e) => setEdit({ ...edit, targetCompanyTypes: e.target.value })} />
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field label="Industry">
                <Input value={edit.industry} onChange={(e) => setEdit({ ...edit, industry: e.target.value })} />
              </Field>
              <Field label="Sub-industry">
                <Input value={edit.subIndustry} onChange={(e) => setEdit({ ...edit, subIndustry: e.target.value })} />
              </Field>
              <Field label="Geography">
                <Input value={edit.geography} onChange={(e) => setEdit({ ...edit, geography: e.target.value })} />
              </Field>
            </div>
            <Field label="Company characteristics (comma-separated)">
              <Input value={edit.companyCharacteristics} onChange={(e) => setEdit({ ...edit, companyCharacteristics: e.target.value })} />
            </Field>
            <Field label="Company size">
              <Input value={edit.companySize} onChange={(e) => setEdit({ ...edit, companySize: e.target.value })} />
            </Field>
            <Field label="Decision-maker titles (comma-separated)">
              <Input value={edit.decisionMakerTitles} onChange={(e) => setEdit({ ...edit, decisionMakerTitles: e.target.value })} />
            </Field>
            <Field label="Search keywords (comma-separated)">
              <Input value={edit.searchKeywords} onChange={(e) => setEdit({ ...edit, searchKeywords: e.target.value })} />
            </Field>
            <Field label="Exclusions (comma-separated)">
              <Input value={edit.exclusions} onChange={(e) => setEdit({ ...edit, exclusions: e.target.value })} />
            </Field>
            <Field label="ICP fit criteria">
              <textarea
                className={textareaClass}
                value={edit.icpFitCriteria}
                onChange={(e) => setEdit({ ...edit, icpFitCriteria: e.target.value })}
              />
            </Field>
            <div className="flex gap-2">
              <Button
                onClick={() => {
                  onSaveEdits({
                    targetCompanyTypes: linesToArray(edit.targetCompanyTypes),
                    industry: edit.industry.trim() || null,
                    subIndustry: edit.subIndustry.trim() || null,
                    geography: edit.geography.trim() || null,
                    companyCharacteristics: linesToArray(edit.companyCharacteristics),
                    companySize: edit.companySize.trim() || null,
                    decisionMakerTitles: linesToArray(edit.decisionMakerTitles),
                    searchKeywords: linesToArray(edit.searchKeywords),
                    exclusions: linesToArray(edit.exclusions),
                    icpFitCriteria: edit.icpFitCriteria.trim() || null,
                  });
                  setEditing(false);
                }}
              >
                Save edits
              </Button>
              <Button variant="secondary" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <>
            <Collapsible
              title="Targeting details"
              description={`${[strategy.industry, strategy.subIndustry].filter(Boolean).join(" / ") || "Industry not specified"} · ${
                strategy.geography ?? "Geography not specified"
              }`}
              defaultOpen={strategy.status !== "accepted"}
            >
              <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
                <div>
                  <dt className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">Target companies</dt>
                  <dd className="m-0 mt-0.5 text-body-sm text-foreground">{strategy.targetCompanyTypes.join(", ") || "Not specified"}</dd>
                </div>
                <div>
                  <dt className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">Industry</dt>
                  <dd className="m-0 mt-0.5 text-body-sm text-foreground">
                    {[strategy.industry, strategy.subIndustry].filter(Boolean).join(" / ") || "Not specified"}
                  </dd>
                </div>
                <div>
                  <dt className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">Geography</dt>
                  <dd className="m-0 mt-0.5 text-body-sm text-foreground">{strategy.geography ?? "Not specified"}</dd>
                </div>
                <div>
                  <dt className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">Company size</dt>
                  <dd className="m-0 mt-0.5 text-body-sm text-foreground">{strategy.companySize ?? "Not specified"}</dd>
                </div>
                <div>
                  <dt className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">Decision-maker roles</dt>
                  <dd className="m-0 mt-0.5 text-body-sm text-foreground">{strategy.decisionMakerTitles.join(", ") || "Not specified"}</dd>
                </div>
                <div>
                  <dt className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">Search keywords</dt>
                  <dd className="m-0 mt-0.5 text-body-sm text-foreground">{strategy.searchKeywords.join(", ") || "Not specified"}</dd>
                </div>
                {strategy.exclusions.length > 0 ? (
                  <div>
                    <dt className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">Exclusions</dt>
                    <dd className="m-0 mt-0.5 text-body-sm text-foreground">{strategy.exclusions.join(", ")}</dd>
                  </div>
                ) : null}
                {strategy.icpFitCriteria ? (
                  <div className="sm:col-span-2">
                    <dt className="text-caption font-semibold tracking-wide text-muted-foreground uppercase">Fit criteria</dt>
                    <dd className="m-0 mt-0.5 text-body-sm text-foreground">{strategy.icpFitCriteria}</dd>
                  </div>
                ) : null}
              </dl>

              {strategy.recommendedSources.length > 0 ? (
                <div className="mt-3">
                  <p className="m-0 mb-1.5 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                    Recommended discovery sources
                  </p>
                  <ul className="m-0 flex flex-col gap-1 pl-5 text-body-sm text-foreground">
                    {strategy.recommendedSources.map((rs, i) => (
                      <li key={i}>
                        <span className="font-medium">{rs.category}</span> — {rs.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {strategy.rationale ? (
                <p className="m-0 mt-3 flex items-start gap-1.5 text-body-sm text-muted-foreground">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  {strategy.rationale}
                </p>
              ) : null}
            </Collapsible>

            <div className="flex flex-wrap gap-2">
              {strategy.status !== "accepted" ? (
                <Button onClick={onAccept} loading={accepting}>
                  <CircleCheck aria-hidden="true" />
                  Use AI recommendations
                </Button>
              ) : (
                <Button onClick={onAccept} loading={accepting} variant="secondary">
                  <CircleCheck aria-hidden="true" />
                  Re-apply recommended sources
                </Button>
              )}
              <Button variant="secondary" onClick={() => setEditing(true)}>
                <Pencil aria-hidden="true" />
                Edit targeting
              </Button>
              <Button
                variant="secondary"
                onClick={() => onGenerate(strategy.customerEdited)}
                loading={generating}
              >
                Refresh with AI
              </Button>
              <Button variant="secondary" onClick={onOpenAdvancedSettings}>
                Advanced settings
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
