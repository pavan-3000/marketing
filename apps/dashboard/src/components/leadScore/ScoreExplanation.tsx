import { Badge, fitTone } from "../Badge";
import { FIT_LABELS, classifyFit, type CriterionScore } from "../../lib/leadScore";

export interface ScoreExplanationProps {
  /** lead_scores.total_score, or null/undefined when this lead has no row yet — never a fabricated default. */
  score: number | string | null | undefined;
  whySummary?: string | null;
  nextResearchNote?: string | null;
  criteriaEvidence?: Record<string, CriterionScore> | null;
  computedAt?: string | null;
  /** compact: one line for a table row/card. full: the whole breakdown (Lead Detail). */
  variant?: "compact" | "full";
  /** Shown instead of the generic message when the caller knows a more specific reason (e.g. "no active rubric for this project"). */
  unavailableReason?: string | null;
}

/**
 * Shared "score + fit + why" rendering — used by Prospect Discovery cards,
 * Priority Queue rows, and the Lead Detail page, so all three read the same
 * real lead_scores fields the same way instead of three hand-rolled copies.
 *
 * Honesty rule: a missing score is never rendered as 0 or any other
 * stand-in number. The only real "unavailable" signal this codebase has is
 * the absence of a lead_scores row (score null/undefined) — there is no
 * separate "partial score" flag in the schema (scoreLead.ts always produces
 * a complete 0-100 total once a rubric is active; evidence gaps show up as
 * individual criteria with hasEvidence:false inside a *complete* score, not
 * as a partial score). `unavailableReason` lets a caller that has a more
 * specific real signal (e.g. recompute's 404 "no active rubric for this
 * project") surface it instead of the generic message.
 */
export function ScoreExplanation({
  score,
  whySummary,
  nextResearchNote,
  criteriaEvidence,
  computedAt,
  variant = "compact",
  unavailableReason,
}: ScoreExplanationProps) {
  const fit = classifyFit(score);

  if (score === null || score === undefined) {
    return (
      <span className="muted">
        Score unavailable — {unavailableReason ?? "not yet computed"}
      </span>
    );
  }

  const n = Number(score);

  if (variant === "compact") {
    return (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, maxWidth: "100%" }}>
        <Badge tone={fitTone(fit)}>{fit ? FIT_LABELS[fit] : "—"}</Badge>
        <strong>{Math.round(n)}/100</strong>
        {whySummary ? (
          <span
            className="muted"
            title={whySummary}
            style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {whySummary}
          </span>
        ) : null}
      </span>
    );
  }

  return (
    <div className="panel-nested">
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <Badge tone={fitTone(fit)}>{fit ? FIT_LABELS[fit] : "—"}</Badge>
        <strong style={{ fontSize: "1.4rem" }}>{n}/100</strong>
        {computedAt ? <span className="muted">computed {new Date(computedAt).toLocaleString()}</span> : null}
      </div>

      {whySummary ? <p>{whySummary}</p> : null}
      {nextResearchNote ? <p className="muted">{nextResearchNote}</p> : null}

      {criteriaEvidence ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Criterion</th>
                <th>Score</th>
                <th>Evidence</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(criteriaEvidence).map(([key, c]) => (
                <tr key={key}>
                  <td>{key}</td>
                  <td>
                    <Badge tone={c.hasEvidence ? "success" : "neutral"}>
                      {c.score}/{c.maxScore}
                    </Badge>
                  </td>
                  <td>{c.evidenceSummary ?? (c.hasEvidence ? "—" : "No evidence found")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
