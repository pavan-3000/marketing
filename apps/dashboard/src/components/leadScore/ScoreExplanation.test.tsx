import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ScoreExplanation } from "./ScoreExplanation";

describe("ScoreExplanation", () => {
  it("shows an honest 'Score unavailable' message for a null score — never a fabricated number", () => {
    render(<ScoreExplanation score={null} />);
    expect(screen.getByText(/score unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/not yet computed/i)).toBeInTheDocument();
    expect(screen.queryByText(/\/100/)).not.toBeInTheDocument();
  });

  it("surfaces a caller-supplied specific unavailable reason instead of the generic message", () => {
    render(<ScoreExplanation score={undefined} unavailableReason="no active rubric for this project" />);
    expect(screen.getByText(/no active rubric for this project/i)).toBeInTheDocument();
  });

  it("compact variant shows the real fit badge, rounded score, and why-summary for a real score", () => {
    render(
      <ScoreExplanation
        score={82}
        whySummary="Confirmed budget and decision-maker on site"
        variant="compact"
      />,
    );
    expect(screen.getByText("High fit")).toBeInTheDocument();
    expect(screen.getByText("82/100")).toBeInTheDocument();
    expect(screen.getByText("Confirmed budget and decision-maker on site")).toBeInTheDocument();
  });

  it("compact variant classifies a medium score correctly using the real thresholds", () => {
    render(<ScoreExplanation score={55} variant="compact" />);
    expect(screen.getByText("Medium fit")).toBeInTheDocument();
    expect(screen.getByText("55/100")).toBeInTheDocument();
  });

  it("compact variant classifies a low score correctly", () => {
    render(<ScoreExplanation score={10} variant="compact" />);
    expect(screen.getByText("Low fit")).toBeInTheDocument();
  });

  it("full variant renders the per-criterion evidence table honestly (no evidence => 'No evidence found', not a guess)", () => {
    render(
      <ScoreExplanation
        score={72}
        whySummary="Good overall fit"
        nextResearchNote="Still need company size confirmation"
        criteriaEvidence={{
          budget_confirmed: { score: 40, maxScore: 40, hasEvidence: true, evidenceSummary: "Pricing page viewed twice" },
          company_size: { score: 0, maxScore: 20, hasEvidence: false },
        }}
        computedAt="2026-01-01T00:00:00.000Z"
        variant="full"
      />,
    );
    expect(screen.getByText("High fit")).toBeInTheDocument();
    expect(screen.getByText("72/100")).toBeInTheDocument();
    expect(screen.getByText("Good overall fit")).toBeInTheDocument();
    expect(screen.getByText("Still need company size confirmation")).toBeInTheDocument();
    expect(screen.getByText("budget_confirmed")).toBeInTheDocument();
    expect(screen.getByText("Pricing page viewed twice")).toBeInTheDocument();
    expect(screen.getByText("company_size")).toBeInTheDocument();
    expect(screen.getByText("No evidence found")).toBeInTheDocument();
  });
});
