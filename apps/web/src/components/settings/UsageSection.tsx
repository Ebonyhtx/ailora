import { useMemo, useState } from 'react';
import { ChartBar } from '@phosphor-icons/react';
import { LazyMotion, domAnimation, m, useReducedMotion, type MotionStyle } from 'motion/react';
import { MOTION_SECONDS } from '../../lib/motion.js';
import { useAiloraMotion } from '../../lib/motion-runtime.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import { Empty, EmptyMedia } from '../ui/Empty.js';
import { DeskSkeleton } from '../ui/DeskSkeleton.js';
import { SlidingNumber } from '../motion/SlidingNumber.js';
import type { LocaleCode, UsageBreakdownPayload, UsageRange } from '../../lib/types.js';

export interface UsageSectionProps {
  readonly locale: LocaleCode;
  readonly usageBreakdown?: UsageBreakdownPayload | null | undefined;
  readonly loading?: boolean | undefined;
  readonly usageRange: UsageRange;
  readonly onChangeUsageRange?: ((range: UsageRange) => Promise<void>) | undefined;
}

const CHART_WIDTH = 640;
const CHART_HEIGHT = 208;
const PLOT_LEFT = 50;
const PLOT_RIGHT = 12;
const PLOT_TOP = 16;
const PLOT_BOTTOM = 28;

function formatCompactTokens(value: number, locale: LocaleCode): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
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
  const [showInputSeries, setShowInputSeries] = useState(true);
  const [showOutputSeries, setShowOutputSeries] = useState(true);
  const [showCacheSeries, setShowCacheSeries] = useState(true);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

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

  const visibleDaily = daily.map((day) => {
    const input = showInputSeries ? day.input_tokens : 0;
    const output = showOutputSeries ? day.output_tokens : 0;
    const cache = showCacheSeries ? day.cache_read_tokens : 0;
    return {
      ...day,
      visibleInput: input,
      visibleOutput: output,
      visibleCache: cache,
      visibleTotal: input + output + cache,
    };
  });
  const maxDailyTokens = Math.max(1, ...visibleDaily.map((day) => day.visibleTotal));
  const maxLayerTokens = Math.max(
    1,
    ...layers.map((layer) => layer.input_tokens + layer.output_tokens),
  );

  const plotWidth = CHART_WIDTH - PLOT_LEFT - PLOT_RIGHT;
  const plotHeight = CHART_HEIGHT - PLOT_TOP - PLOT_BOTTOM;
  const slotWidth = daily.length > 0 ? plotWidth / daily.length : plotWidth;
  const barWidth = Math.max(6, Math.min(28, slotWidth * 0.56));
  const labelStride = Math.max(1, Math.ceil(daily.length / 6));
  const chartKey = `${usageRange}:${daily[0]?.date ?? ''}:${daily.at(-1)?.date ?? ''}:${daily.length}`;
  const hoveredDay =
    hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < visibleDaily.length
      ? visibleDaily[hoveredIndex]
      : null;

  const seriesMeta = [
    {
      key: 'input',
      label: copy.models.usageSeriesInput,
      active: showInputSeries,
      toggle: () => setShowInputSeries((value) => !value),
      color: 'var(--ailora-chart-input)',
    },
    {
      key: 'output',
      label: copy.models.usageSeriesOutput,
      active: showOutputSeries,
      toggle: () => setShowOutputSeries((value) => !value),
      color: 'var(--ailora-chart-output)',
    },
    {
      key: 'cache',
      label: copy.models.usageSeriesCache,
      active: showCacheSeries,
      toggle: () => setShowCacheSeries((value) => !value),
      color: 'var(--ailora-chart-cache)',
    },
  ] as const;

  return (
    <LazyMotion features={domAnimation}>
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
                  <SlidingNumber
                    value={totals?.calls ?? 0}
                    format={(value) => new Intl.NumberFormat(locale).format(value)}
                  />
                </div>
              </article>
              <article className="usage-metric">
                <div className="usage-metric-label">{copy.models.usageMetricTokens}</div>
                <div className="usage-metric-value">
                  <SlidingNumber
                    value={(totals?.input_tokens ?? 0) + (totals?.output_tokens ?? 0)}
                    format={(value) => formatCompactTokens(value, locale)}
                  />
                </div>
              </article>
              <article className="usage-metric">
                <div className="usage-metric-label">{copy.models.usageMetricCache}</div>
                <div
                  className={`usage-metric-value${(totals?.calls ?? 0) > 0 ? ' usage-metric-value-sage' : ''}`}
                >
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
                    className="usage-legend"
                    role="group"
                    aria-label={copy.models.usageSeriesAria}
                  >
                    {seriesMeta.map((series) => (
                      <button
                        key={series.key}
                        type="button"
                        aria-pressed={series.active}
                        data-active={series.active}
                        onClick={series.toggle}
                        className="usage-legend-btn"
                      >
                        <span
                          className="usage-legend-dot"
                          style={{ background: series.color }}
                          aria-hidden="true"
                        />
                        <span>{series.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
                {daily.length > 0 ? (
                  <span className="usage-panel-range">
                    {formatDayLabel(daily[0]?.date ?? '', locale)} –{' '}
                    {formatDayLabel(daily.at(-1)?.date ?? '', locale)}
                  </span>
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
                <div className="usage-chart-wrap" key={chartKey}>
                  <svg
                    role="img"
                    aria-label={copy.models.usageChartAria}
                    viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
                    className="usage-chart"
                  >
                    {[0, 0.5, 1].map((ratio) => {
                      const y = PLOT_TOP + plotHeight * (1 - ratio);
                      return (
                        <g key={ratio}>
                          <line
                            x1={PLOT_LEFT}
                            y1={y}
                            x2={CHART_WIDTH - PLOT_RIGHT}
                            y2={y}
                            stroke="var(--ailora-border-subtle)"
                            strokeWidth={ratio === 0 ? 1 : 0.75}
                            strokeDasharray={ratio === 0 ? undefined : '2 4'}
                          />
                          <text
                            x={PLOT_LEFT - 8}
                            y={y + 3.5}
                            textAnchor="end"
                            className="usage-chart-axis-label"
                          >
                            {formatCompactTokens(Math.round(maxDailyTokens * ratio), locale)}
                          </text>
                        </g>
                      );
                    })}

                    {visibleDaily.map((day, index) => {
                      const x = PLOT_LEFT + index * slotWidth + (slotWidth - barWidth) / 2;
                      const inputHeight =
                        day.visibleInput > 0
                          ? Math.max(2, (day.visibleInput / maxDailyTokens) * plotHeight)
                          : 0;
                      const outputHeight =
                        day.visibleOutput > 0
                          ? Math.max(2, (day.visibleOutput / maxDailyTokens) * plotHeight)
                          : 0;
                      const cacheHeight =
                        day.visibleCache > 0
                          ? Math.max(2, (day.visibleCache / maxDailyTokens) * plotHeight)
                          : 0;
                      const baseY = PLOT_TOP + plotHeight;
                      const inputY = baseY - inputHeight;
                      const outputY = inputY - outputHeight;
                      const cacheY = outputY - cacheHeight;
                      const showLabel =
                        index % labelStride === 0 || index === visibleDaily.length - 1;
                      const isHovered = hoveredIndex === index;
                      return (
                        <g
                          key={day.date}
                          tabIndex={0}
                          className="usage-chart-bar-group"
                          onMouseEnter={() => setHoveredIndex(index)}
                          onMouseLeave={() => setHoveredIndex(null)}
                          onFocus={() => setHoveredIndex(index)}
                          onBlur={() => setHoveredIndex(null)}
                          aria-label={`${day.date}: ${formatCompactTokens(day.input_tokens + day.output_tokens, locale)}${copy.models.usageBarAriaUnit}${formatCostUsd(day.cost_usd, locale)}`}
                        >
                          <rect
                            x={x - 2}
                            y={PLOT_TOP}
                            width={barWidth + 4}
                            height={plotHeight}
                            rx={6}
                            fill="var(--ailora-surface-subtle)"
                            opacity={isHovered ? 0.55 : 0}
                            className="usage-chart-hover-band"
                          />
                          {inputHeight > 0 ? (
                            <m.rect
                              x={x}
                              y={inputY}
                              width={barWidth}
                              height={inputHeight}
                              rx={3}
                              fill="var(--ailora-chart-input)"
                              className="usage-bar-segment"
                              style={{ transformBox: 'fill-box', transformOrigin: 'bottom' }}
                              initial={reduceMotion ? false : { scaleY: 0, opacity: 0.35 }}
                              animate={{ scaleY: 1, opacity: 1 }}
                              transition={
                                reduceMotion
                                  ? { duration: 0 }
                                  : {
                                      duration: MOTION_SECONDS.gentle,
                                      ease: [0.16, 1, 0.3, 1],
                                      delay: index * 0.016,
                                    }
                              }
                            />
                          ) : null}
                          {outputHeight > 0 ? (
                            <m.rect
                              x={x}
                              y={outputY}
                              width={barWidth}
                              height={outputHeight}
                              rx={3}
                              fill="var(--ailora-chart-output)"
                              className="usage-bar-segment"
                              initial={reduceMotion ? false : { scaleY: 0, opacity: 0.35 }}
                              animate={{ scaleY: 1, opacity: 1 }}
                              transition={
                                reduceMotion
                                  ? { duration: 0 }
                                  : {
                                      duration: MOTION_SECONDS.gentle,
                                      ease: [0.16, 1, 0.3, 1],
                                      delay: index * 0.016 + 0.02,
                                    }
                              }
                            />
                          ) : null}
                          {cacheHeight > 0 ? (
                            <m.rect
                              x={x}
                              y={cacheY}
                              width={barWidth}
                              height={cacheHeight}
                              rx={3}
                              fill="var(--ailora-chart-cache)"
                              className="usage-bar-segment"
                              initial={reduceMotion ? false : { scaleY: 0, opacity: 0.35 }}
                              animate={{ scaleY: 1, opacity: 1 }}
                              transition={
                                reduceMotion
                                  ? { duration: 0 }
                                  : {
                                      duration: MOTION_SECONDS.gentle,
                                      ease: [0.16, 1, 0.3, 1],
                                      delay: index * 0.016 + 0.04,
                                    }
                              }
                            />
                          ) : null}
                          {showLabel ? (
                            <text
                              x={x + barWidth / 2}
                              y={CHART_HEIGHT - 8}
                              textAnchor="middle"
                              className="usage-chart-axis-label"
                            >
                              {formatDayLabel(day.date, locale)}
                            </text>
                          ) : null}
                        </g>
                      );
                    })}
                  </svg>

                  {hoveredDay ? (
                    <m.div
                      className="usage-chart-tooltip"
                      initial={reduceMotion ? false : { opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={
                        reduceMotion
                          ? { duration: 0 }
                          : { duration: MOTION_SECONDS.fast, ease: [0.16, 1, 0.3, 1] }
                      }
                      style={
                        {
                          left: `${(((PLOT_LEFT + (hoveredIndex ?? 0) * slotWidth + slotWidth / 2) / CHART_WIDTH) * 100).toFixed(2)}%`,
                        } as MotionStyle
                      }
                      role="status"
                    >
                      <div className="usage-tooltip-date">
                        {formatDayLabel(hoveredDay.date, locale)}
                      </div>
                      <div className="usage-tooltip-row">
                        <span>{copy.models.priceMetricInput}</span>
                        <span>{formatCompactTokens(hoveredDay.input_tokens, locale)}</span>
                      </div>
                      <div className="usage-tooltip-row">
                        <span>{copy.models.priceMetricOutput}</span>
                        <span>{formatCompactTokens(hoveredDay.output_tokens, locale)}</span>
                      </div>
                      <div className="usage-tooltip-row">
                        <span>{copy.models.usageTooltipCache}</span>
                        <span>{formatCompactTokens(hoveredDay.cache_read_tokens, locale)}</span>
                      </div>
                      <div className="usage-tooltip-row usage-tooltip-cost">
                        <span>{copy.models.usageTooltipEstimate}</span>
                        <span>{formatCostUsd(hoveredDay.cost_usd, locale)}</span>
                      </div>
                    </m.div>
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
                            {`${item.calls}${copy.models.usageCallsSuffix} · ${formatCompactTokens(tok, locale)} · ${formatCostUsd(item.cost_usd, locale)}`}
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
                          {model.calls} ·{' '}
                          {formatCompactTokens(model.inputTokens + model.outputTokens, locale)}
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
