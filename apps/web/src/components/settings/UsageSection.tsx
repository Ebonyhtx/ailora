import { useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { LazyMotion, domLayout, m, useReducedMotion } from 'motion/react';
import { AnimatedChartLine as ChartBar } from '../motion/icons/index.js';
import { MOTION_SECONDS } from '../../lib/motion.js';
import { useAiloraMotion } from '../../lib/motion-runtime.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import { Empty, EmptyMedia } from '../ui/Empty.js';
import { DeskSkeleton } from '../ui/DeskSkeleton.js';
import { SlidingNumber } from '../motion/SlidingNumber.js';
import { NumberTicker } from '../magicui/number-ticker.js';
import { AnimatedBackground } from '../motion-primitives/animated-background.js';
import type { LocaleCode, UsageBreakdownPayload, UsageRange } from '../../lib/types.js';

export interface UsageSectionProps {
  readonly locale: LocaleCode;
  readonly usageBreakdown?: UsageBreakdownPayload | null | undefined;
  readonly loading?: boolean | undefined;
  readonly usageRange: UsageRange;
  readonly onChangeUsageRange?: ((range: UsageRange) => Promise<void>) | undefined;
}

type UsageMetricMode = 'tokens' | 'cost' | 'calls';

function formatCompactTokens(value: number, locale: LocaleCode, tenThousandSuffix = ''): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (tenThousandSuffix && value >= 1000 && value < 10_000) {
    return `${(value / 10_000).toFixed(1)}${tenThousandSuffix}`;
  }
  try {
    return new Intl.NumberFormat(locale, {
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(value);
  } catch {
    return String(Math.round(value));
  }
}

function formatCostUsd(value: number, locale: LocaleCode): string {
  const abs = Math.abs(value);
  const digits = abs === 0 ? 2 : abs < 0.01 ? 4 : abs < 1 ? 3 : 2;
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(value);
  } catch {
    return `$${value.toFixed(digits)}`;
  }
}

function formatCatalogDate(dateStr: string | undefined, locale: LocaleCode): string {
  if (!dateStr) return '';
  const date = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return dateStr;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return dateStr;
  }
}

function formatDayLabel(dateStr: string, locale: LocaleCode): string {
  const date = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return dateStr;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'numeric',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return dateStr.slice(5);
  }
}

// Calm monochrome-slate & warm-taupe chart palette (zero pine green, crisp in light & dark).
const SERIES_COLORS = {
  input: '#486575',
  output: '#8b7355',
  cache: '#78848f',
  cost: '#486575',
  calls: '#8b7355',
} as const;

export function UsageSection({
  locale,
  usageBreakdown,
  loading = false,
  usageRange,
  onChangeUsageRange,
}: UsageSectionProps) {
  const copy = getSettingsCopy(locale);
  const appMotion = useAiloraMotion();
  const reduceMotion = useReducedMotion() || appMotion.reduced;
  const [metricMode, setMetricMode] = useState<UsageMetricMode>('tokens');
  const [showCacheSeries, setShowCacheSeries] = useState(false);

  const totals = usageBreakdown?.totals;
  const daily = usageBreakdown?.daily ?? [];
  const layers = usageBreakdown?.by_layer ?? [];
  const catalogUpdatedAt = formatCatalogDate(totals?.pricing_catalog_updated_at, locale);
  const unpricedCalls = totals?.unpriced_calls ?? 0;
  const unpricedTokens = totals?.unpriced_tokens ?? 0;
  const pricedTokens = totals?.priced_tokens ?? 0;
  const totalTokens = pricedTokens + unpricedTokens;
  const hasAnyUsage = (totals?.calls ?? 0) > 0;
  const fullyUnpriced = hasAnyUsage && pricedTokens === 0 && unpricedCalls > 0;

  const metricLabels: Record<UsageMetricMode, string> = {
    tokens: copy.models.usageModeTokens,
    cost: copy.models.usageModeCost,
    calls: copy.models.usageModeCalls,
  };
  const compactTok = (v: number) =>
    formatCompactTokens(v, locale, copy.models.usageTenThousandSuffix);

  const models = useMemo(
    () =>
      Array.from(
        (usageBreakdown?.by_model ?? [])
          .reduce<
            Map<
              string,
              {
                provider: string;
                model: string;
                calls: number;
                inputTokens: number;
                outputTokens: number;
                cacheReadTokens: number;
                costUsd: number;
                priced: boolean;
                pricingStatus?: 'priced' | 'free' | 'unknown' | undefined;
              }
            >
          >((acc, item) => {
            const key = `${item.provider}:${item.model}`;
            const prev = acc.get(key);
            const nextPriced = item.priced !== false;
            if (prev) {
              prev.calls += item.calls;
              prev.inputTokens += item.inputTokens;
              prev.outputTokens += item.outputTokens;
              prev.cacheReadTokens += item.cacheReadTokens ?? 0;
              prev.costUsd += item.costUsd;
              prev.priced = prev.priced && nextPriced;
              if (!nextPriced) prev.pricingStatus = 'unknown';
            } else {
              acc.set(key, {
                provider: item.provider,
                model: item.model,
                calls: item.calls,
                inputTokens: item.inputTokens,
                outputTokens: item.outputTokens,
                cacheReadTokens: item.cacheReadTokens ?? 0,
                costUsd: item.costUsd,
                priced: nextPriced,
                pricingStatus: item.pricingStatus,
              });
            }
            return acc;
          }, new Map())
          .values(),
      ).sort(
        (a, b) =>
          b.costUsd - a.costUsd ||
          b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
      ),
    [usageBreakdown?.by_model],
  );

  const chartData = useMemo(
    () =>
      daily.map((d) => ({
        date: d.date,
        label: formatDayLabel(d.date, locale),
        input: d.input_tokens,
        output: d.output_tokens,
        cache: d.cache_read_tokens,
        cost: Number(d.cost_usd.toFixed(6)),
        calls: d.calls,
      })),
    [daily, locale],
  );

  const maxLayerTokens = Math.max(
    1,
    ...layers.map((layer) => layer.input_tokens + layer.output_tokens),
  );

  const renderTooltip = ({
    active,
    payload,
  }: {
    active?: boolean;
    payload?: ReadonlyArray<{ payload?: (typeof chartData)[number] }>;
  }) => {
    const row = payload?.[0]?.payload;
    if (!active || !row) return null;
    return (
      <div className="usage-recharts-tooltip" role="status">
        <div className="usage-recharts-tooltip-date">{row.label}</div>
        <div className="usage-recharts-tooltip-row">
          <span>
            <span
              className="usage-recharts-tooltip-dot"
              style={{ background: SERIES_COLORS.input }}
            />
            {copy.models.priceMetricInput}
          </span>
          <span>{formatCompactTokens(row.input, locale, '')}</span>
        </div>
        <div className="usage-recharts-tooltip-row">
          <span>
            <span
              className="usage-recharts-tooltip-dot"
              style={{ background: SERIES_COLORS.output }}
            />
            {copy.models.priceMetricOutput}
          </span>
          <span>{formatCompactTokens(row.output, locale, '')}</span>
        </div>
        <div className="usage-recharts-tooltip-row">
          <span>
            <span
              className="usage-recharts-tooltip-dot"
              style={{ background: SERIES_COLORS.cache }}
            />
            {copy.models.usageTooltipCache}
          </span>
          <span>{formatCompactTokens(row.cache, locale, '')}</span>
        </div>
        <div className="usage-recharts-tooltip-row usage-recharts-tooltip-cost">
          <span>{copy.models.usageTooltipEstimate}</span>
          <span>{formatCostUsd(row.cost, locale)}</span>
        </div>
      </div>
    );
  };

  return (
    <LazyMotion features={domLayout}>
      <div className="settings-pane usage-pane">
        <div className="usage-head">
          <div className="usage-head-copy">
            <div className="usage-head-title">{copy.models.usageTitle}</div>
            {catalogUpdatedAt ? (
              <div className="usage-head-note">
                {`${copy.models.usageUpdatedPrefix}${catalogUpdatedAt}`}
              </div>
            ) : null}
          </div>
          {onChangeUsageRange ? (
            <div
              className="settings-segmented usage-range"
              role="group"
              aria-label={copy.models.usageRangeAria}
            >
              <AnimatedBackground
                value={usageRange}
                layoutIdPrefix="usage-range-seg"
                className="rounded-[7px] bg-[var(--ailora-surface-paper)] shadow-[0_1px_2px_rgba(0,0,0,0.06),inset_0_0_0_1px_color-mix(in_srgb,var(--ailora-text-primary)_12%,transparent)]"
              >
                {(
                  [
                    { id: 'today', label: copy.models.usageRangeToday },
                    { id: '7d', label: copy.models.usageRange7d },
                    { id: '30d', label: copy.models.usageRange30d },
                    { id: 'all', label: copy.models.usageRangeAll },
                  ] as const
                ).map((range) => {
                  const active = usageRange === range.id;
                  return (
                    <button
                      key={range.id}
                      data-id={range.id}
                      type="button"
                      aria-pressed={active}
                      data-active={active}
                      onClick={() => void onChangeUsageRange(range.id)}
                      className="settings-seg"
                    >
                      {range.label}
                    </button>
                  );
                })}
              </AnimatedBackground>
            </div>
          ) : null}
        </div>

        {loading && !usageBreakdown ? (
          <DeskSkeleton variant="usage" rows={4} label={copy.models.usageTitle} />
        ) : (
          <>
            <div className="usage-metrics">
              <article className="usage-metric">
                <div className="usage-metric-label">{copy.models.usageMetricTurns}</div>
                <div className="usage-metric-value">
                  <NumberTicker value={totals?.calls ?? 0} />
                </div>
              </article>
              <article className="usage-metric">
                <div className="usage-metric-label">{copy.models.usageMetricTokens}</div>
                <div className="usage-metric-value">
                  <SlidingNumber
                    value={(totals?.input_tokens ?? 0) + (totals?.output_tokens ?? 0)}
                    format={(value) => compactTok(value)}
                  />
                </div>
              </article>
              <article className="usage-metric">
                <div className="usage-metric-label">{copy.models.usageMetricCache}</div>
                <div className="usage-metric-value">
                  <SlidingNumber
                    value={Math.round((totals?.cache_hit_rate ?? 0) * 100)}
                    format={(value) => `${value}%`}
                  />
                </div>
              </article>
              <article className="usage-metric">
                <div className="usage-metric-label">{copy.models.usageMetricCost}</div>
                <div className="usage-metric-value usage-metric-value-cost">
                  <SlidingNumber
                    value={totals?.cost_usd ?? 0}
                    format={(value) => (fullyUnpriced ? '—' : formatCostUsd(value, locale))}
                  />
                </div>
                {unpricedCalls > 0 ? (
                  <div className="usage-metric-hint">
                    {`${unpricedCalls}${
                      unpricedCalls === 1
                        ? copy.models.usageUnpricedCallsSingular
                        : copy.models.usageUnpricedCallsPlural
                    }`}
                  </div>
                ) : null}
              </article>
            </div>

            <section className="usage-panel">
              <div className="usage-panel-head">
                <div className="usage-series-wrap">
                  <span className="usage-panel-title">{copy.models.usageDailyTrend}</span>
                  <div
                    className="settings-segmented"
                    role="group"
                    aria-label={copy.models.usageSeriesAria}
                  >
                    <AnimatedBackground
                      value={metricMode}
                      layoutIdPrefix="usage-metric-seg"
                      className="rounded-[7px] bg-[var(--ailora-surface-paper)] shadow-[0_1px_2px_rgba(0,0,0,0.06),inset_0_0_0_1px_color-mix(in_srgb,var(--ailora-text-primary)_12%,transparent)]"
                    >
                      {(['tokens', 'cost', 'calls'] as const).map((mode) => (
                        <button
                          key={mode}
                          data-id={mode}
                          type="button"
                          aria-pressed={metricMode === mode}
                          data-active={metricMode === mode}
                          onClick={() => setMetricMode(mode)}
                          className="settings-seg"
                        >
                          {metricLabels[mode]}
                        </button>
                      ))}
                    </AnimatedBackground>
                  </div>
                </div>
                {metricMode === 'tokens' && daily.length > 0 ? (
                  <div className="usage-legend">
                    <span className="usage-legend-btn" data-active="true">
                      <span
                        className="usage-legend-dot"
                        style={{ background: SERIES_COLORS.input }}
                        aria-hidden="true"
                      />
                      <span>{copy.models.usageSeriesInput}</span>
                    </span>
                    <span className="usage-legend-btn" data-active="true">
                      <span
                        className="usage-legend-dot"
                        style={{ background: SERIES_COLORS.output }}
                        aria-hidden="true"
                      />
                      <span>{copy.models.usageSeriesOutput}</span>
                    </span>
                    <button
                      type="button"
                      aria-pressed={showCacheSeries}
                      data-active={showCacheSeries}
                      onClick={() => setShowCacheSeries((v) => !v)}
                      className="usage-legend-btn"
                    >
                      <span
                        className="usage-legend-dot"
                        style={{ background: SERIES_COLORS.cache }}
                        aria-hidden="true"
                      />
                      <span>{copy.models.usageSeriesCache}</span>
                    </button>
                  </div>
                ) : null}
              </div>

              {daily.length === 0 ? (
                <Empty className="usage-empty">
                  <EmptyMedia>
                    <ChartBar size={20} aria-hidden="true" />
                  </EmptyMedia>
                  <span>{copy.usageEmptyTitle}</span>
                </Empty>
              ) : (
                <div
                  className="usage-recharts-wrap"
                  role="img"
                  aria-label={copy.models.usageChartAria}
                >
                  <ResponsiveContainer width="100%" height="100%">
                    {metricMode === 'tokens' ? (
                      <AreaChart
                        data={chartData}
                        margin={{ top: 10, right: 12, left: 4, bottom: 2 }}
                      >
                        <defs>
                          <linearGradient id="ailoraGradInput" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor={SERIES_COLORS.input} stopOpacity={0.22} />
                            <stop offset="95%" stopColor={SERIES_COLORS.input} stopOpacity={0.01} />
                          </linearGradient>
                          <linearGradient id="ailoraGradOutput" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor={SERIES_COLORS.output} stopOpacity={0.22} />
                            <stop
                              offset="95%"
                              stopColor={SERIES_COLORS.output}
                              stopOpacity={0.01}
                            />
                          </linearGradient>
                          <linearGradient id="ailoraGradCache" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor={SERIES_COLORS.cache} stopOpacity={0.18} />
                            <stop offset="95%" stopColor={SERIES_COLORS.cache} stopOpacity={0.01} />
                          </linearGradient>
                        </defs>
                        <CartesianGrid
                          vertical={false}
                          stroke="var(--ailora-border-subtle)"
                          strokeDasharray="3 4"
                        />
                        <XAxis
                          dataKey="label"
                          tickLine={false}
                          axisLine={false}
                          padding={{ left: 10, right: 10 }}
                          tick={{ fill: 'var(--ailora-text-muted)', fontSize: 12 }}
                        />
                        <YAxis
                          width={52}
                          tickLine={false}
                          axisLine={false}
                          tickFormatter={(v: number) => compactTok(v)}
                          tick={{ fill: 'var(--ailora-text-muted)', fontSize: 12 }}
                        />
                        <RechartsTooltip
                          content={renderTooltip}
                          cursor={{ stroke: 'var(--ailora-border-strong)' }}
                        />
                        {showCacheSeries ? (
                          <Area
                            type="monotone"
                            dataKey="cache"
                            stroke={SERIES_COLORS.cache}
                            strokeWidth={1.75}
                            fill="url(#ailoraGradCache)"
                            isAnimationActive={false}
                          />
                        ) : null}
                        <Area
                          type="monotone"
                          dataKey="input"
                          stroke={SERIES_COLORS.input}
                          strokeWidth={2}
                          fill="url(#ailoraGradInput)"
                          isAnimationActive={false}
                        />
                        <Area
                          type="monotone"
                          dataKey="output"
                          stroke={SERIES_COLORS.output}
                          strokeWidth={2}
                          fill="url(#ailoraGradOutput)"
                          isAnimationActive={false}
                        />
                      </AreaChart>
                    ) : (
                      <BarChart
                        data={chartData}
                        margin={{ top: 10, right: 12, left: 4, bottom: 2 }}
                      >
                        <CartesianGrid
                          vertical={false}
                          stroke="var(--ailora-border-subtle)"
                          strokeDasharray="3 4"
                        />
                        <XAxis
                          dataKey="label"
                          tickLine={false}
                          axisLine={false}
                          padding={{ left: 10, right: 10 }}
                          tick={{ fill: 'var(--ailora-text-muted)', fontSize: 12 }}
                        />
                        <YAxis
                          width={52}
                          tickLine={false}
                          axisLine={false}
                          tickFormatter={(v: number) =>
                            metricMode === 'cost' ? formatCostUsd(v, locale) : String(v)
                          }
                          tick={{ fill: 'var(--ailora-text-muted)', fontSize: 12 }}
                        />
                        <RechartsTooltip
                          content={renderTooltip}
                          cursor={{ fill: 'var(--ailora-surface-subtle)', opacity: 0.6 }}
                        />
                        <Bar
                          dataKey={metricMode === 'cost' ? 'cost' : 'calls'}
                          fill={metricMode === 'cost' ? SERIES_COLORS.cost : SERIES_COLORS.calls}
                          radius={[6, 6, 0, 0]}
                          maxBarSize={32}
                          isAnimationActive={false}
                        />
                      </BarChart>
                    )}
                  </ResponsiveContainer>
                </div>
              )}
            </section>

            {layers.length > 0 ? (
              <section className="usage-panel">
                <div className="usage-panel-title">{copy.models.usageBreakdownTitle}</div>
                <div className="usage-layer-list">
                  {layers.map((item) => {
                    const tok = item.input_tokens + item.output_tokens;
                    const ratio = Math.max(0.04, tok / maxLayerTokens);
                    const label = {
                      main: copy.models.usageLayerMain,
                      worker: copy.models.usageLayerWorker,
                      verifier: copy.models.usageLayerVerifier,
                      steward: copy.models.usageLayerSteward,
                    }[item.layer];
                    return (
                      <div key={item.layer} className="usage-layer-row">
                        <div className="usage-layer-head">
                          <span>{label}</span>
                          <span className="usage-layer-meta tabular-nums">
                            {`${item.calls}${copy.models.usageCallsSuffix} · ${compactTok(tok)} · ${formatCostUsd(item.cost_usd, locale)}`}
                          </span>
                        </div>
                        <div className="usage-layer-track">
                          <m.div
                            className="usage-layer-fill"
                            initial={reduceMotion ? false : { scaleX: 0 }}
                            animate={{ scaleX: ratio }}
                            transition={
                              reduceMotion
                                ? { duration: 0 }
                                : { duration: MOTION_SECONDS.gentle, ease: [0.16, 1, 0.3, 1] }
                            }
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {models.length > 0 ? (
              <section className="usage-panel">
                <div className="usage-panel-title">{copy.models.usageByModel}</div>
                <ul className="usage-model-list">
                  {models.slice(0, 8).map((model) => {
                    const unpriced = !model.priced;
                    return (
                      <li key={`${model.provider}:${model.model}`} className="usage-model-row">
                        <span className="usage-model-name" title={model.model}>
                          {model.model}
                        </span>
                        <span className="usage-model-meta tabular-nums">
                          {model.calls} · {compactTok(model.inputTokens + model.outputTokens)}
                          {unpriced ? (
                            <span className="usage-model-unpriced">
                              {copy.models.usagePriceNotListed}
                            </span>
                          ) : (
                            <> · {formatCostUsd(model.costUsd, locale)}</>
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
                {unpricedTokens > 0 ? (
                  <p className="usage-footnote">{copy.models.usageFootnote}</p>
                ) : null}
              </section>
            ) : null}

            {totalTokens === 0 && hasAnyUsage ? (
              <Empty className="usage-empty">
                <EmptyMedia>
                  <ChartBar size={20} aria-hidden="true" />
                </EmptyMedia>
                <span>{copy.usageNoTokenTitle}</span>
              </Empty>
            ) : null}
          </>
        )}
      </div>
    </LazyMotion>
  );
}
