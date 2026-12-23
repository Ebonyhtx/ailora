import { useId, useMemo, useState, type KeyboardEvent } from 'react';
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
import { MOTION_EASE_TUPLES, MOTION_SECONDS } from '../../lib/motion.js';
import { useAiloraMotion } from '../../lib/motion-runtime.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import type { ModelsCopy } from '../../lib/copy/models.js';
import { Empty, EmptyMedia } from '../ui/Empty.js';
import { DeskSkeleton } from '../ui/DeskSkeleton.js';
import { PaperShimmer } from '../PaperShimmer.js';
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

export interface UsageChartRow {
  readonly date: string;
  readonly label: string;
  readonly fullLabel: string;
  readonly input: number;
  readonly output: number;
  readonly cache: number;
  readonly cost: number;
  readonly calls: number;
}

interface UsageTooltipRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly color?: string | undefined;
  readonly emphasis?: boolean | undefined;
}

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

function formatFullDayLabel(dateStr: string, locale: LocaleCode): string {
  const date = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return dateStr;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return dateStr;
  }
}

// Theme-aware chart series tokens (DTCG `--ailora-chart-*`), tuned for all four themes.
const SERIES_COLORS = {
  input: 'var(--ailora-chart-input)',
  output: 'var(--ailora-chart-output)',
  cache: 'var(--ailora-chart-cache)',
  cost: 'var(--ailora-chart-input)',
  calls: 'var(--ailora-chart-output)',
} as const;

function buildTooltipRows(
  row: UsageChartRow,
  metricMode: UsageMetricMode,
  copy: ModelsCopy,
  locale: LocaleCode,
): readonly UsageTooltipRow[] {
  const input: UsageTooltipRow = {
    key: 'input',
    label: copy.priceMetricInput,
    value: formatCompactTokens(row.input, locale, ''),
    color: SERIES_COLORS.input,
  };
  const output: UsageTooltipRow = {
    key: 'output',
    label: copy.priceMetricOutput,
    value: formatCompactTokens(row.output, locale, ''),
    color: SERIES_COLORS.output,
  };
  const cache: UsageTooltipRow = {
    key: 'cache',
    label: copy.usageTooltipCache,
    value: formatCompactTokens(row.cache, locale, ''),
    color: SERIES_COLORS.cache,
  };
  const calls: UsageTooltipRow = {
    key: 'calls',
    label: copy.usageModeCalls,
    value: String(row.calls),
    color: SERIES_COLORS.calls,
  };
  const estimate: UsageTooltipRow = {
    key: 'estimate',
    label: copy.usageTooltipEstimate,
    value: formatCostUsd(row.cost, locale),
    emphasis: true,
  };
  if (metricMode === 'cost') return [estimate, calls, input, output];
  if (metricMode === 'calls') return [calls, input, output, estimate];
  return [input, output, cache, estimate];
}

export interface UsageChartTooltipContentProps {
  readonly active?: boolean | undefined;
  readonly payload?: ReadonlyArray<{ readonly payload?: UsageChartRow | undefined }> | undefined;
  readonly metricMode: UsageMetricMode;
  readonly copy: ModelsCopy;
  readonly locale: LocaleCode;
}

export function UsageChartTooltipContent({
  active,
  payload,
  metricMode,
  copy,
  locale,
}: UsageChartTooltipContentProps) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  const rows = buildTooltipRows(row, metricMode, copy, locale);
  return (
    <div className="usage-recharts-tooltip" aria-hidden="true">
      <div className="usage-recharts-tooltip-date">{row.fullLabel}</div>
      {rows.map((item) => (
        <div
          key={item.key}
          className={`usage-recharts-tooltip-row${
            item.emphasis ? ' usage-recharts-tooltip-cost' : ''
          }`}
        >
          <span>
            {item.color ? (
              <span
                className="usage-recharts-tooltip-dot"
                style={{ background: item.color }}
                aria-hidden="true"
              />
            ) : null}
            {item.label}
          </span>
          <span>{item.value}</span>
        </div>
      ))}
    </div>
  );
}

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
  const [showDataTable, setShowDataTable] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const chartId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const dataTableId = `usage-data-${chartId}`;
  const chartHintId = `usage-hint-${chartId}`;
  const gradInputId = `ailoraGradInput-${chartId}`;
  const gradOutputId = `ailoraGradOutput-${chartId}`;
  const gradCacheId = `ailoraGradCache-${chartId}`;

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
  const chartAriaLabel =
    metricMode === 'tokens'
      ? showCacheSeries
        ? copy.models.usageChartTokensAria
        : copy.models.usageChartTokensBaseAria
      : metricMode === 'cost'
        ? copy.models.usageChartCostAria
        : copy.models.usageChartCallsAria;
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

  const chartData = useMemo<readonly UsageChartRow[]>(
    () =>
      daily.map((d) => ({
        date: d.date,
        label: formatDayLabel(d.date, locale),
        fullLabel: formatFullDayLabel(d.date, locale),
        input: d.input_tokens,
        output: d.output_tokens,
        cache: d.cache_read_tokens,
        cost: Number(d.cost_usd.toFixed(6)),
        calls: d.calls,
      })),
    [daily, locale],
  );

  const activeRow =
    activeIndex !== null && activeIndex >= 0 && activeIndex < chartData.length
      ? chartData[activeIndex]
      : undefined;

  const maxLayerTokens = Math.max(
    1,
    ...layers.map((layer) => layer.input_tokens + layer.output_tokens),
  );

  const renderTooltip = (props: {
    active?: boolean | undefined;
    payload?: ReadonlyArray<{ readonly payload?: UsageChartRow | undefined }> | undefined;
  }) => (
    <UsageChartTooltipContent
      active={props.active}
      payload={props.payload}
      metricMode={metricMode}
      copy={copy.models}
      locale={locale}
    />
  );

  const handleChartFocus = () => {
    if (chartData.length === 0) return;
    if (activeIndex === null || activeIndex < 0 || activeIndex >= chartData.length) {
      setActiveIndex(chartData.length - 1);
    }
  };

  const handleChartKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (chartData.length === 0) return;
    const last = chartData.length - 1;
    const current =
      activeIndex !== null && activeIndex >= 0 && activeIndex <= last ? activeIndex : last;
    let next = current;
    if (event.key === 'ArrowRight') {
      next = Math.min(last, current + 1);
    } else if (event.key === 'ArrowLeft') {
      next = Math.max(0, current - 1);
    } else if (event.key === 'Home') {
      next = 0;
    } else if (event.key === 'End') {
      next = last;
    } else if (event.key === 'Escape') {
      if (activeIndex !== null) {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex(null);
      }
      return;
    } else {
      return;
    }
    event.preventDefault();
    setActiveIndex(next);
  };

  const tooltipCursor =
    metricMode === 'tokens'
      ? { stroke: 'var(--ailora-border-strong)', strokeDasharray: '3 3' }
      : { fill: 'var(--ailora-surface-subtle)', opacity: 0.6 };

  const activeDot = (color: string) => ({
    r: 4,
    strokeWidth: 2,
    stroke: 'var(--ailora-surface-paper)',
    fill: color,
  });
  const singleDot = (color: string) => (chartData.length === 1 ? { r: 3, fill: color } : false);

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
                  <PaperShimmer variant="empty" />
                  <EmptyMedia>
                    <ChartBar size={20} aria-hidden="true" />
                  </EmptyMedia>
                  <span>{copy.usageEmptyTitle}</span>
                </Empty>
              ) : (
                <div className="usage-chart-stage">
                  <div
                    className="usage-recharts-wrap"
                    role="img"
                    aria-label={chartAriaLabel}
                    aria-describedby={chartHintId}
                    tabIndex={0}
                    data-metric-mode={metricMode}
                    data-cache-series={showCacheSeries ? 'true' : 'false'}
                    data-chart-motion={reduceMotion ? 'static' : 'animated'}
                    onFocus={handleChartFocus}
                    onBlur={() => setActiveIndex(null)}
                    onKeyDown={handleChartKeyDown}
                  >
                    <m.div
                      key={`${metricMode}:${showCacheSeries ? 'with-cache' : 'base'}`}
                      className="usage-chart-motion"
                      initial={reduceMotion ? false : { opacity: 0, y: appMotion.distance }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{
                        duration: reduceMotion ? 0 : appMotion.duration,
                        ease: MOTION_EASE_TUPLES.calm,
                      }}
                    >
                      <ResponsiveContainer width="100%" height="100%">
                        {metricMode === 'tokens' ? (
                          <AreaChart
                            data={chartData}
                            accessibilityLayer={false}
                            margin={{ top: 12, right: 14, left: 2, bottom: 2 }}
                          >
                            <defs>
                              <linearGradient id={gradInputId} x1="0" y1="0" x2="0" y2="1">
                                <stop
                                  offset="4%"
                                  stopColor={SERIES_COLORS.input}
                                  stopOpacity={0.22}
                                />
                                <stop
                                  offset="96%"
                                  stopColor={SERIES_COLORS.input}
                                  stopOpacity={0.015}
                                />
                              </linearGradient>
                              <linearGradient id={gradOutputId} x1="0" y1="0" x2="0" y2="1">
                                <stop
                                  offset="4%"
                                  stopColor={SERIES_COLORS.output}
                                  stopOpacity={0.2}
                                />
                                <stop
                                  offset="96%"
                                  stopColor={SERIES_COLORS.output}
                                  stopOpacity={0.015}
                                />
                              </linearGradient>
                              <linearGradient id={gradCacheId} x1="0" y1="0" x2="0" y2="1">
                                <stop
                                  offset="4%"
                                  stopColor={SERIES_COLORS.cache}
                                  stopOpacity={0.17}
                                />
                                <stop
                                  offset="96%"
                                  stopColor={SERIES_COLORS.cache}
                                  stopOpacity={0.01}
                                />
                              </linearGradient>
                            </defs>
                            <CartesianGrid
                              vertical={false}
                              stroke="var(--ailora-border-subtle)"
                              strokeDasharray="2 5"
                            />
                            <XAxis
                              dataKey="label"
                              tickLine={false}
                              axisLine={false}
                              tickMargin={10}
                              minTickGap={16}
                              interval="preserveStartEnd"
                              padding={{ left: 8, right: 8 }}
                              tick={{ fill: 'var(--ailora-text-muted)', fontSize: 12 }}
                            />
                            <YAxis
                              width={52}
                              tickLine={false}
                              axisLine={false}
                              tickMargin={6}
                              tickCount={4}
                              tickFormatter={(v: number) => compactTok(v)}
                              tick={{ fill: 'var(--ailora-text-muted)', fontSize: 12 }}
                            />
                            <RechartsTooltip
                              content={renderTooltip}
                              cursor={tooltipCursor}
                              allowEscapeViewBox={{ x: false, y: false }}
                              wrapperStyle={{ zIndex: 30, pointerEvents: 'none' }}
                              isAnimationActive={false}
                            />
                            {showCacheSeries ? (
                              <Area
                                type="monotone"
                                dataKey="cache"
                                stroke={SERIES_COLORS.cache}
                                strokeWidth={1.75}
                                strokeDasharray="5 4"
                                fill={`url(#${gradCacheId})`}
                                fillOpacity={1}
                                dot={singleDot(SERIES_COLORS.cache)}
                                activeDot={activeDot(SERIES_COLORS.cache)}
                                isAnimationActive={false}
                              />
                            ) : null}
                            <Area
                              type="monotone"
                              dataKey="input"
                              stroke={SERIES_COLORS.input}
                              strokeWidth={2}
                              fill={`url(#${gradInputId})`}
                              fillOpacity={1}
                              dot={singleDot(SERIES_COLORS.input)}
                              activeDot={activeDot(SERIES_COLORS.input)}
                              isAnimationActive={false}
                            />
                            <Area
                              type="monotone"
                              dataKey="output"
                              stroke={SERIES_COLORS.output}
                              strokeWidth={2}
                              fill={`url(#${gradOutputId})`}
                              fillOpacity={1}
                              dot={singleDot(SERIES_COLORS.output)}
                              activeDot={activeDot(SERIES_COLORS.output)}
                              isAnimationActive={false}
                            />
                          </AreaChart>
                        ) : (
                          <BarChart
                            data={chartData}
                            accessibilityLayer={false}
                            margin={{ top: 12, right: 14, left: 2, bottom: 2 }}
                          >
                            <CartesianGrid
                              vertical={false}
                              stroke="var(--ailora-border-subtle)"
                              strokeDasharray="2 5"
                            />
                            <XAxis
                              dataKey="label"
                              tickLine={false}
                              axisLine={false}
                              tickMargin={10}
                              minTickGap={16}
                              interval="preserveStartEnd"
                              padding={{ left: 8, right: 8 }}
                              tick={{ fill: 'var(--ailora-text-muted)', fontSize: 12 }}
                            />
                            <YAxis
                              width={52}
                              tickLine={false}
                              axisLine={false}
                              tickMargin={6}
                              tickCount={4}
                              tickFormatter={(v: number) =>
                                metricMode === 'cost' ? formatCostUsd(v, locale) : String(v)
                              }
                              tick={{ fill: 'var(--ailora-text-muted)', fontSize: 12 }}
                            />
                            <RechartsTooltip
                              content={renderTooltip}
                              cursor={tooltipCursor}
                              allowEscapeViewBox={{ x: false, y: false }}
                              wrapperStyle={{ zIndex: 30, pointerEvents: 'none' }}
                              isAnimationActive={false}
                            />
                            <Bar
                              dataKey={metricMode === 'cost' ? 'cost' : 'calls'}
                              fill={
                                metricMode === 'cost' ? SERIES_COLORS.cost : SERIES_COLORS.calls
                              }
                              radius={[7, 7, 0, 0]}
                              maxBarSize={34}
                              minPointSize={2}
                              isAnimationActive={false}
                            />
                          </BarChart>
                        )}
                      </ResponsiveContainer>
                    </m.div>
                  </div>

                  <div
                    className={`usage-chart-readout${activeRow ? '' : ' sr-only'}`}
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                  >
                    {activeRow ? (
                      <>
                        <span className="usage-chart-readout-date">{activeRow.fullLabel}</span>
                        {buildTooltipRows(activeRow, metricMode, copy.models, locale).map(
                          (item) => (
                            <span key={item.key} className="usage-chart-readout-item">
                              {item.color ? (
                                <span
                                  className="usage-recharts-tooltip-dot"
                                  style={{ background: item.color }}
                                  aria-hidden="true"
                                />
                              ) : null}
                              <span>{item.label}</span>
                              <strong>{item.value}</strong>
                            </span>
                          ),
                        )}
                      </>
                    ) : null}
                  </div>

                  <div className="usage-chart-footer">
                    <button
                      type="button"
                      className="usage-data-toggle"
                      aria-expanded={showDataTable}
                      aria-controls={showDataTable ? dataTableId : undefined}
                      onClick={() => setShowDataTable((v) => !v)}
                    >
                      {showDataTable
                        ? copy.models.usageHideDataTable
                        : copy.models.usageShowDataTable}
                    </button>
                    <span id={chartHintId} className="usage-chart-hint">
                      {copy.models.usageChartKeyboardHint}
                    </span>
                  </div>

                  {showDataTable ? (
                    <div
                      id={dataTableId}
                      className="usage-data-table-wrap"
                      role="region"
                      aria-label={copy.models.usageDataTableAria}
                      tabIndex={0}
                    >
                      <table className="usage-data-table">
                        <caption className="sr-only">{copy.models.usageDataTableAria}</caption>
                        <thead>
                          <tr>
                            <th scope="col">{copy.models.usageTableDate}</th>
                            <th scope="col">{copy.models.usageTableInput}</th>
                            <th scope="col">{copy.models.usageTableOutput}</th>
                            <th scope="col">{copy.models.usageTableCache}</th>
                            <th scope="col">{copy.models.usageTableCalls}</th>
                            <th scope="col">{copy.models.usageTableCost}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {chartData.map((row) => (
                            <tr key={row.date}>
                              <th scope="row">{row.fullLabel}</th>
                              <td>{formatCompactTokens(row.input, locale, '')}</td>
                              <td>{formatCompactTokens(row.output, locale, '')}</td>
                              <td>{formatCompactTokens(row.cache, locale, '')}</td>
                              <td>{row.calls}</td>
                              <td>{formatCostUsd(row.cost, locale)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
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
                                : {
                                    duration: MOTION_SECONDS.gentle,
                                    ease: MOTION_EASE_TUPLES.calm,
                                  }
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
                <PaperShimmer variant="empty" />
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
