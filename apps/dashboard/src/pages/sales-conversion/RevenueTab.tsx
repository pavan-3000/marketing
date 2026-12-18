import { useEffect, useState } from "react";
import { ErrorBanner } from "../../components/ErrorBanner";
import { api, ApiError } from "../../api/client";
import { formatCurrency } from "./salesConversionShared";
import type { SalesConversionData } from "./useSalesConversionData";

interface CampaignRevenueRow {
  campaignType: string;
  campaignId: string;
  campaignName: string;
  campaignStatus: string;
  qualifiedLeads: number;
  meetingsBooked: number;
  dealsWon: number;
  customersWon: number;
  revenue: number;
  spend: number | null;
  cac: { value: number | "not_available"; reason?: string };
  roi: { value: number | "not_available"; reason?: string };
}

interface RevenueIntelligence {
  campaigns: CampaignRevenueRow[];
  totals: { qualifiedLeads: number; meetingsBooked: number; dealsWon: number; customersWon: number; revenue: number; recordedSpend: number };
}

interface PipelineForecastStageBreakdown {
  stage: string;
  weight: number;
  dealCount: number;
  dealsWithValueCount: number;
  totalValue: number;
  weightedValue: number;
}

interface PipelineForecast {
  byStage: PipelineForecastStageBreakdown[];
  totals: { dealCount: number; dealsWithValueCount: number; totalValue: number; weightedValue: number };
  insufficientData: boolean;
  note?: string;
}

interface LostDealAnalysis {
  lostDealCount: number;
  insufficientData: boolean;
  note?: string;
  timeToLoss?: { averageDays: number; medianDays: number; note: string };
  objectionThemes?: { byTheme: { theme: string; count: number; percentage: number }[]; dealsWithNoTextOnRecord: number; note: string };
}

/**
 * Section 12 ("Revenue and performance reporting"). Every figure below is
 * read straight from an existing, real endpoint — nothing recomputed
 * client-side beyond simple rate arithmetic already shown with its real
 * denominator alongside it:
 *   - GET .../revenue-intelligence (apps/api/src/lib/revenueIntelligence.ts)
 *     — revenue, CAC, ROI by campaign/source.
 *   - GET .../deals/forecast (apps/api/src/lib/pipelineForecast.ts) —
 *     pipeline value, explicitly labeled a forecast/estimate, never
 *     confused with actual closed revenue.
 *   - GET .../deals/lost-analysis (apps/api/src/lib/lostDealAnalysis.ts) —
 *     real lost-deal reasons/time-to-loss, with an honest
 *     "insufficientData" flag below a real sample-size threshold.
 */
export function RevenueTab({
  tenantId,
  projectId,
  data,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  data: SalesConversionData;
}) {
  const [revenueIntelligence, setRevenueIntelligence] = useState<RevenueIntelligence | null>(null);
  const [forecast, setForecast] = useState<PipelineForecast | null>(null);
  const [lostAnalysis, setLostAnalysis] = useState<LostDealAnalysis | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!tenantId || !projectId) return;
    const base = `/tenants/${tenantId}/projects/${projectId}`;
    Promise.all([
      api.get<{ revenueIntelligence: RevenueIntelligence }>(`${base}/revenue-intelligence`),
      api.get<{ forecast: PipelineForecast }>(`${base}/deals/forecast`),
      api.get<{ lostDealAnalysis: LostDealAnalysis }>(`${base}/deals/lost-analysis`),
    ])
      .then(([ri, f, la]) => {
        setRevenueIntelligence(ri.revenueIntelligence);
        setForecast(f.forecast);
        setLostAnalysis(la.lostDealAnalysis);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load revenue reporting."));
  }, [tenantId, projectId]);

  const deals = data.deals ?? [];
  const wonDeals = deals.filter((d) => d.stage === "won");
  const decidedDeals = deals.filter((d) => d.stage === "won" || d.stage === "lost");
  const winRate = decidedDeals.length > 0 ? wonDeals.length / decidedDeals.length : null;
  const avgDealValue =
    wonDeals.length > 0
      ? wonDeals.reduce((sum, d) => sum + (d.value_amount ? Number(d.value_amount) : 0), 0) / wonDeals.length
      : null;
  const avgSalesCycleDays =
    wonDeals.length > 0
      ? wonDeals.reduce((sum, d) => {
          const days = (new Date(d.stage_changed_at).getTime() - new Date(d.created_at).getTime()) / (1000 * 60 * 60 * 24);
          return sum + Math.max(0, days);
        }, 0) / wonDeals.length
      : null;
  const leadToDealRate = (data.leads?.length ?? 0) > 0 ? deals.length / (data.leads?.length ?? 1) : null;

  return (
    <div className="flex flex-col gap-4">
      <ErrorBanner message={error} />

      <section className="panel">
        <h2>Conversion &amp; cycle (from this project's real deals)</h2>
        <table>
          <tbody>
            <tr>
              <td>Lead → deal conversion</td>
              <td>
                {leadToDealRate === null
                  ? "—"
                  : `${Math.round(leadToDealRate * 1000) / 10}% (${deals.length} of ${data.leads?.length ?? 0} leads)`}
              </td>
            </tr>
            <tr>
              <td>Deal win rate</td>
              <td>
                {winRate === null
                  ? "Not enough decided deals yet"
                  : `${Math.round(winRate * 1000) / 10}% (${wonDeals.length} of ${decidedDeals.length} decided deals)`}
              </td>
            </tr>
            <tr>
              <td>Average deal value (won)</td>
              <td>{avgDealValue === null ? "—" : formatCurrency(avgDealValue)}</td>
            </tr>
            <tr>
              <td>Average sales cycle (won)</td>
              <td>{avgSalesCycleDays === null ? "—" : `${Math.round(avgSalesCycleDays)} day(s)`}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section className="panel">
        <h2>Pipeline value — forecast, not actual revenue</h2>
        {forecast === null ? (
          <p className="muted">Loading...</p>
        ) : forecast.insufficientData ? (
          <p className="muted">{forecast.note}</p>
        ) : (
          <>
            <p className="muted">
              Weighted by this codebase's documented stage-probability estimates — an ESTIMATE, not closed revenue.
            </p>
            <table>
              <thead>
                <tr>
                  <th>Stage</th>
                  <th>Deals</th>
                  <th>Total value</th>
                  <th>Weight</th>
                  <th>Weighted (forecast)</th>
                </tr>
              </thead>
              <tbody>
                {forecast.byStage.map((s) => (
                  <tr key={s.stage}>
                    <td>{s.stage}</td>
                    <td>{s.dealCount}</td>
                    <td>{formatCurrency(s.totalValue)}</td>
                    <td>{Math.round(s.weight * 100)}%</td>
                    <td>{formatCurrency(s.weightedValue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p>
              <strong>Total weighted forecast:</strong> {formatCurrency(forecast.totals.weightedValue)} (real total
              open pipeline: {formatCurrency(forecast.totals.totalValue)})
            </p>
          </>
        )}
      </section>

      <section className="panel">
        <h2>Revenue by campaign/source (actual, closed)</h2>
        {revenueIntelligence === null ? (
          <p className="muted">Loading...</p>
        ) : revenueIntelligence.campaigns.length === 0 ? (
          <p className="muted">No campaigns recorded yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Campaign</th>
                <th>Qualified leads</th>
                <th>Meetings</th>
                <th>Deals won</th>
                <th>Revenue</th>
                <th>CAC</th>
                <th>ROI</th>
              </tr>
            </thead>
            <tbody>
              {revenueIntelligence.campaigns.map((c) => (
                <tr key={c.campaignId}>
                  <td>{c.campaignName}</td>
                  <td>{c.qualifiedLeads}</td>
                  <td>{c.meetingsBooked}</td>
                  <td>{c.dealsWon}</td>
                  <td>{formatCurrency(c.revenue)}</td>
                  <td>{c.cac.value === "not_available" ? "Not available" : formatCurrency(c.cac.value)}</td>
                  <td>{c.roi.value === "not_available" ? "Not available" : `${Math.round(c.roi.value * 10000) / 100}%`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel">
        <h2>Lost-deal reasons</h2>
        {lostAnalysis === null ? (
          <p className="muted">Loading...</p>
        ) : lostAnalysis.insufficientData ? (
          <p className="muted">{lostAnalysis.note}</p>
        ) : (
          <>
            {lostAnalysis.timeToLoss ? (
              <p className="muted">
                Average time to loss: {lostAnalysis.timeToLoss.averageDays} day(s) (median{" "}
                {lostAnalysis.timeToLoss.medianDays}). {lostAnalysis.timeToLoss.note}
              </p>
            ) : null}
            {lostAnalysis.objectionThemes ? (
              <ul>
                {lostAnalysis.objectionThemes.byTheme.map((t) => (
                  <li key={t.theme}>
                    {t.theme}: {t.count} ({t.percentage}%)
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
