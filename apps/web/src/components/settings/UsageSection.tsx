import { useState } from 'react';
import type { LocaleCode, UsageBreakdownPayload, UsageRange } from '../../lib/types.js';

export interface UsageSectionProps {
  readonly locale: LocaleCode;
  readonly usageBreakdown?: UsageBreakdownPayload | null | undefined;
  readonly usageRange: UsageRange;
  readonly onChangeUsageRange?: ((range: UsageRange) => Promise<void>) | undefined;
}

const LAYER_LABELS: Record<string, { zh: string; en: string }> = {
  chat: { zh: '陪伴对话', en: 'Dialogue' },
  router: { zh: '轻快分流', en: 'Routing' },
  worker: { zh: '专注执行', en: 'Execution' },
  watch: { zh: '进度巡检', en: 'Watch' },
  attention: { zh: '记忆整理', en: 'Memory' },
};

function formatCompactNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function UsageSection({
  locale,
  usageBreakdown,
  usageRange,
  onChangeUsageRange,
}: UsageSectionProps) {
  const isEn = locale === 'en-US';
  const [showInputSeries, setShowInputSeries] = useState(true);
  const [showOutputSeries, setShowOutputSeries] = useState(true);
  const [showCacheSeries, setShowCacheSeries] = useState(true);
  const totals = usageBreakdown?.totals;
  const daily = usageBreakdown?.daily ?? [];
  const layers = usageBreakdown?.by_layer ?? [];
  const models = Array.from(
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
          }
        >
      >((acc, item) => {
        const key = `${item.provider}:${item.model}`;
        const prev = acc.get(key);
        if (prev) {
          prev.calls += item.calls;
          prev.inputTokens += item.inputTokens;
          prev.outputTokens += item.outputTokens;
          prev.cacheReadTokens += item.cacheReadTokens ?? 0;
          prev.costUsd += item.costUsd;
        } else {
          acc.set(key, {
            provider: item.provider,
            model: item.model,
            calls: item.calls,
            inputTokens: item.inputTokens,
            outputTokens: item.outputTokens,
            cacheReadTokens: item.cacheReadTokens ?? 0,
            costUsd: item.costUsd,
          });
        }
        return acc;
      }, new Map())
      .values(),
  ).sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens));

  const maxDailyTokens = Math.max(1, ...daily.map((d) => d.input_tokens + d.output_tokens));
  const maxLayerTokens = Math.max(1, ...layers.map((l) => l.input_tokens + l.output_tokens));

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
          {isEn
            ? 'Estimated consumption & cache savings'
            : '只列出关键数字，一眼看清开销与缓存省下多少'}
        </span>
        {onChangeUsageRange ? (
          <div className="flex gap-1.5">
            {(
              [
                { id: 'today', zh: '今日', en: 'Today' },
                { id: '7d', zh: '近 7 天', en: '7d' },
                { id: '30d', zh: '近 30 天', en: '30d' },
                { id: 'all', zh: '全部', en: 'All' },
              ] as const
            ).map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => void onChangeUsageRange(r.id)}
                className="rounded-xl px-2.5 py-1 text-[11px] border-0 cursor-pointer"
                style={{
                  background:
                    usageRange === r.id
                      ? 'var(--ailora-accent-ink)'
                      : 'var(--ailora-surface-elevated)',
                  color:
                    usageRange === r.id
                      ? 'var(--ailora-accent-seal-ink)'
                      : 'var(--ailora-text-primary)',
                }}
              >
                {isEn ? r.en : r.zh}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* 4 Summary Metric Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="rounded-2xl p-3" style={{ background: 'var(--ailora-surface-elevated)' }}>
          <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn ? 'Turns / Calls' : '总对话与调用'}
          </div>
          <div className="ailora-serif text-lg font-semibold mt-0.5 tabular-nums">
            {totals?.calls ?? 0}
          </div>
        </div>
        <div className="rounded-2xl p-3" style={{ background: 'var(--ailora-surface-elevated)' }}>
          <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn ? 'Total Tokens' : '累计读写量'}
          </div>
          <div className="ailora-serif text-lg font-semibold mt-0.5 tabular-nums">
            {formatCompactNum((totals?.input_tokens ?? 0) + (totals?.output_tokens ?? 0))}
          </div>
        </div>
        <div className="rounded-2xl p-3" style={{ background: 'var(--ailora-surface-elevated)' }}>
          <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn ? 'Cache Reuse' : '缓存命中率'}
          </div>
          <div
            className="ailora-serif text-lg font-semibold mt-0.5 tabular-nums"
            style={{ color: 'var(--ailora-accent-sage)' }}
          >
            {Math.round((totals?.cache_hit_rate ?? 0) * 100)}%
          </div>
        </div>
        <div className="rounded-2xl p-3" style={{ background: 'var(--ailora-surface-elevated)' }}>
          <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn ? 'Estimated Cost' : '估算费用'}
          </div>
          <div className="ailora-serif text-lg font-semibold mt-0.5 tabular-nums">
            ${(totals?.cost_usd ?? 0).toFixed(4)}
          </div>
        </div>
      </div>

      {/* Pure Cotton-Paper SVG Daily Trend Chart with Interactive Legend */}
      <section
        className="rounded-2xl p-4 space-y-2.5"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
          <div className="flex items-center gap-2 flex-wrap">
            <span style={{ color: 'var(--ailora-text-secondary)' }}>
              {isEn ? 'Daily Trend' : '每日用量走势'}
            </span>
            <div className="inline-flex items-center gap-1.5">
              {(
                [
                  {
                    key: 'input',
                    zh: '输入',
                    en: 'Input',
                    active: showInputSeries,
                    toggle: () => setShowInputSeries((v) => !v),
                    color: 'var(--ailora-accent-seal)',
                  },
                  {
                    key: 'output',
                    zh: '输出',
                    en: 'Output',
                    active: showOutputSeries,
                    toggle: () => setShowOutputSeries((v) => !v),
                    color: 'var(--ailora-accent-indigo)',
                  },
                  {
                    key: 'cache',
                    zh: '缓存命中',
                    en: 'Cache Hit',
                    active: showCacheSeries,
                    toggle: () => setShowCacheSeries((v) => !v),
                    color: '#b87638',
                  },
                ] as const
              ).map((leg) => (
                <button
                  key={leg.key}
                  type="button"
                  aria-pressed={leg.active}
                  onClick={leg.toggle}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] border cursor-pointer"
                  style={{
                    borderColor: 'var(--ailora-border-subtle)',
                    background: 'var(--ailora-surface-paper)',
                    color: leg.active ? 'var(--ailora-text-primary)' : 'var(--ailora-text-muted)',
                    opacity: leg.active ? 1 : 0.48,
                  }}
                >
                  <span className="w-2 h-2 rounded-full" style={{ background: leg.color }} />
                  <span>{isEn ? leg.en : leg.zh}</span>
                </button>
              ))}
            </div>
          </div>
          {daily.length > 0 ? (
            <span className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
              {daily[0]?.date} ~ {daily.at(-1)?.date}
            </span>
          ) : null}
        </div>
        {daily.length === 0 ? (
          <div className="text-xs py-4 text-center" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn
              ? 'No activity recorded in this window yet.'
              : '这段时间还静悄悄的，没有用量记录。'}
          </div>
        ) : (
          <svg
            role="img"
            aria-label={isEn ? 'Daily usage bar chart' : '每日用量柱状图'}
            viewBox={`0 0 ${Math.max(272, daily.length * 28 + 34)} 96`}
            className="w-full h-24 overflow-visible"
          >
            {(
              [
                { gy: 18, label: formatCompactNum(maxDailyTokens) },
                { gy: 46, label: formatCompactNum(Math.round(maxDailyTokens / 2)) },
                { gy: 74, label: '0' },
              ] as const
            ).map(({ gy, label }) => (
              <g key={gy}>
                <text
                  x={28}
                  y={gy + 3}
                  textAnchor="end"
                  fontSize="7.5"
                  fill="var(--ailora-text-muted)"
                >
                  {label}
                </text>
                <line
                  x1={34}
                  y1={gy}
                  x2={Math.max(272, daily.length * 28 + 34)}
                  y2={gy}
                  stroke="var(--ailora-border-subtle)"
                  strokeDasharray="2 3"
                  strokeWidth={0.75}
                />
              </g>
            ))}
            {daily.map((d, idx) => {
              const inTok = showInputSeries ? d.input_tokens : 0;
              const outTok = showOutputSeries ? d.output_tokens : 0;
              const totalTok = inTok + outTok;
              const inH = inTok > 0 ? Math.max(2, Math.round((inTok / maxDailyTokens) * 68)) : 0;
              const outH = outTok > 0 ? Math.max(2, Math.round((outTok / maxDailyTokens) * 68)) : 0;
              const cacheH =
                showCacheSeries && d.cache_read_tokens > 0
                  ? Math.max(2, Math.round((d.cache_read_tokens / maxDailyTokens) * 68))
                  : 0;
              const x = idx * 28 + 40;
              return (
                <g key={d.date}>
                  {inH > 0 ? (
                    <rect
                      x={x}
                      y={74 - inH}
                      width={16}
                      height={inH}
                      rx={3}
                      fill="var(--ailora-accent-seal)"
                      opacity={0.76}
                    >
                      <title>
                        {`${d.date}: ${formatCompactNum(totalTok)} tok ($${d.cost_usd.toFixed(4)})`}
                      </title>
                    </rect>
                  ) : null}
                  {outH > 0 ? (
                    <rect
                      x={x}
                      y={74 - inH - outH}
                      width={16}
                      height={outH}
                      rx={3}
                      fill="var(--ailora-accent-indigo)"
                      opacity={0.82}
                    />
                  ) : null}
                  {cacheH > 0 ? (
                    <rect
                      x={x}
                      y={74 - Math.min(68, cacheH)}
                      width={16}
                      height={Math.min(68, cacheH)}
                      rx={3}
                      fill="#b87638"
                      opacity={0.88}
                    />
                  ) : null}
                  {idx % Math.max(1, Math.ceil(daily.length / 6)) === 0 ? (
                    <text
                      x={x + 8}
                      y={90}
                      textAnchor="middle"
                      fontSize="8"
                      fill="var(--ailora-text-muted)"
                    >
                      {d.date.slice(5)}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </svg>
        )}
      </section>

      {/* 5-Layer Proportional Breakdown */}
      {layers.length > 0 ? (
        <section
          className="rounded-2xl p-4 space-y-2.5"
          style={{ background: 'var(--ailora-surface-elevated)' }}
        >
          <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
            {isEn ? 'Breakdown by Role' : '各处耗费分布'}
          </div>
          <div className="space-y-2">
            {layers.map((item) => {
              const tok = item.input_tokens + item.output_tokens;
              const pct = Math.max(4, Math.round((tok / maxLayerTokens) * 100));
              const labelObj = LAYER_LABELS[item.layer] ?? { zh: item.layer, en: item.layer };
              return (
                <div key={item.layer} className="space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span>{isEn ? labelObj.en : labelObj.zh}</span>
                    <span className="tabular-nums" style={{ color: 'var(--ailora-text-muted)' }}>
                      {item.calls} {isEn ? 'calls' : '次'} · {formatCompactNum(tok)} · $
                      {item.cost_usd.toFixed(4)}
                    </span>
                  </div>
                  <div
                    className="h-1.5 rounded-full overflow-hidden"
                    style={{ background: 'var(--ailora-surface-paper)' }}
                  >
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${pct}%`,
                        background: 'var(--ailora-accent-seal)',
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Per-Model Summary */}
      {models.length > 0 ? (
        <section
          className="rounded-2xl p-4 space-y-2"
          style={{ background: 'var(--ailora-surface-elevated)' }}
        >
          <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
            {isEn ? 'By Model' : '按模型明细'}
          </div>
          <ul className="space-y-1.5 list-none p-0 m-0 text-xs">
            {models.slice(0, 8).map((m, i) => (
              <li
                key={`${m.provider}:${m.model}:${i}`}
                className="flex items-center justify-between gap-2 rounded-xl px-3 py-2"
                style={{ background: 'var(--ailora-surface-paper)' }}
              >
                <span className="truncate font-medium">{m.model}</span>
                <span
                  className="tabular-nums shrink-0"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {m.calls} · {formatCompactNum(m.inputTokens + m.outputTokens)} · $
                  {m.costUsd.toFixed(4)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
