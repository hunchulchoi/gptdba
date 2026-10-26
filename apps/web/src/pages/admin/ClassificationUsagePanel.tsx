import type { ClassificationUsageSummaryDto, ClassificationUsageTotalsDto } from "@gptdba/core";
import { Loading } from "../../components/QueryError";
import { useClassificationUsage } from "../../classificationQueries";
import { classificationMessages as t } from "../../i18n/messages";

const num = (value: number): string => value.toLocaleString("ko-KR");
const rate = (value: number | null): string => (value === null ? t.dash : `${Math.round(value * 100)}%`);

function costOf(value: number | null, usage: ClassificationUsageSummaryDto): string {
  return usage.pricing.configured && value !== null && usage.pricing.currency ? t.usageCostValue(value, usage.pricing.currency) : t.dash;
}

function Totals({ title, totals, usage }: { title: string; totals: ClassificationUsageTotalsDto; usage: ClassificationUsageSummaryDto }) {
  return (
    <div>
      <h3>{title}</h3>
      <dl className="props">
        <dt>{t.usageRequests}</dt>
        <dd>{num(totals.requests)}</dd>
        <dt>{t.usageFailed}</dt>
        <dd>{num(totals.failed)}</dd>
        <dt>{t.usageActualInput}</dt>
        <dd>{num(totals.inputTokens)}</dd>
        <dt>{t.usageCachedInput}</dt>
        <dd>{num(totals.cachedInputTokens)}</dd>
        <dt>{t.usageActualOutput}</dt>
        <dd>{num(totals.outputTokens)}</dd>
        <dt>{t.usageEstimatedInput}</dt>
        <dd>{num(totals.estimatedInputTokens)}</dd>
        <dt>{t.usageHitRate}</dt>
        <dd>{rate(totals.cacheHitRate)}</dd>
        <dt>{t.usageHits}</dt>
        <dd>{num(totals.cacheHits)}</dd>
        <dt>{t.usageAvoided}</dt>
        <dd>{num(totals.avoidedEstimatedInputTokens)}</dd>
        <dt>{t.usageCost}</dt>
        <dd>{costOf(totals.cost, usage)}</dd>
      </dl>
    </div>
  );
}

/** Actual vs estimated tokens, cost and cache hit rate of an opted-in connection (GPTWEB-34). */
export function ClassificationUsagePanel({ cid, busy }: { cid: string; busy: boolean }) {
  const query = useClassificationUsage(cid, true, busy);
  if (query.isPending) return <Loading />;
  if (query.isError) return <p role="alert" className="state-error">{t.usageFailedLoad}</p>;
  const usage = query.data;
  const limits: [string, number | null][] = [
    [t.limitObjectInput, usage.limits.objectMaxInputTokens],
    [t.limitObjectOutput, usage.limits.objectMaxOutputTokens],
    [t.limitRunInput, usage.limits.runMaxInputTokens],
    [t.limitRunOutput, usage.limits.runMaxOutputTokens],
    [t.limitRunEnrich, usage.limits.runMaxEnrichments],
    [t.limitDaily, usage.limits.dailyMaxTokens],
    [t.limitServerDaily, usage.limits.serverDailyMaxTokens],
    [t.limitRate, usage.limits.maxRequestsPerMinute],
  ];
  return (
    <section className="card" aria-label={t.usageTitle}>
      <h2>{t.usageTitle}</h2>
      <p className="muted">{t.usageRange(usage.from, usage.to)}</p>
      <p className="muted">{t.usageEstimateNote}</p>
      {!usage.pricing.configured ? <p className="muted">{t.usageNoPricing}</p> : null}
      <Totals title={t.usageToday} totals={usage.today} usage={usage} />
      <Totals title={t.usagePeriod} totals={usage.totals} usage={usage} />
      {usage.held.length > 0 ? (
        <ul className="plain">
          {usage.held.map((h) => (
            <li key={h.reason}>
              {t.holdReasons[h.reason] ?? h.reason}: {num(h.count)}
            </li>
          ))}
        </ul>
      ) : null}
      <h3>{t.limitsTitle}</h3>
      <dl className="props">
        {limits.map(([label, value]) => (
          <div key={label} className="props-row">
            <dt>{label}</dt>
            <dd>{value === null ? t.unlimited : num(value)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
