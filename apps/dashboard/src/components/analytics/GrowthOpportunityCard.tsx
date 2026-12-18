import { Link } from "react-router-dom";
import { Badge, type BadgeTone, Card, CardContent } from "../../ui";

const SEVERITY_TONE: Record<string, BadgeTone> = {
  critical: "danger",
  high: "danger",
  medium: "warning",
  low: "info",
};

/**
 * One evidence-backed Growth Advisor recommendation, rendered on the
 * Analytics Overview page (max 3, newest "new"-status rows -- see
 * AnalyticsPage.tsx). Every field is exactly what
 * `growth_advisor_recommendations` already stores (title/description/
 * suggested_action/severity) -- nothing here is generated client-side.
 */
export function GrowthOpportunityCard({
  title,
  description,
  suggestedAction,
  severity,
  linkTo,
}: {
  title: string;
  description: string;
  suggestedAction?: string | null;
  severity: string;
  linkTo: string;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <h3 className="font-heading text-body font-semibold text-foreground">{title}</h3>
          <Badge tone={SEVERITY_TONE[severity] ?? "neutral"}>{severity}</Badge>
        </div>
        <p className="text-body-sm text-muted-foreground">{description}</p>
        {suggestedAction ? (
          <p className="text-body-sm text-foreground">
            <span className="font-medium">Suggested action: </span>
            {suggestedAction}
          </p>
        ) : null}
        <Link to={linkTo} className="mt-1 text-body-sm font-medium text-primary-text hover:underline">
          Review in Growth Advisor →
        </Link>
      </CardContent>
    </Card>
  );
}

export default GrowthOpportunityCard;
