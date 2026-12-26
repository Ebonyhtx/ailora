import type { ContentBlock } from '../../lib/types.js';

export function renderChartBlock(block: Extract<ContentBlock, { type: 'chart' }>) {
  const maxVal = Math.max(1, ...block.series.map((s) => Math.abs(s.value)));
  return (
    <div className="content-block-card">
      <div className="ailora-serif text-sm font-medium mb-2.5 text-[var(--ailora-text-primary)]">
        {block.title}
      </div>
      {block.chart_kind === 'line' ? (
        <svg
          viewBox="0 0 320 112"
          className="w-full h-28 overflow-visible"
          role="img"
          aria-label={block.title}
        >
          {(() => {
            const pts = block.series.map((pt, idx) => {
              const x =
                block.series.length === 1
                  ? 160
                  : 18 + (idx * (320 - 36)) / Math.max(1, block.series.length - 1);
              const y = 92 - (Math.max(0, pt.value) / maxVal) * 70;
              return { x, y, pt };
            });
            const polyline = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
            return (
              <>
                <polyline
                  fill="none"
                  stroke="var(--ailora-accent-seal)"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={polyline}
                />
                {pts.map((p, idx) => (
                  <g key={`${p.pt.label}-${idx}`}>
                    <circle cx={p.x} cy={p.y} r="3.4" fill="var(--ailora-accent-seal)" />
                    <text
                      x={p.x}
                      y="108"
                      textAnchor="middle"
                      fontSize="9.5"
                      fill="var(--ailora-text-muted)"
                    >
                      {p.pt.label.slice(0, 8)}
                    </text>
                  </g>
                ))}
              </>
            );
          })()}
        </svg>
      ) : (
        <div className="space-y-1.5">
          {block.series.map((pt, idx) => {
            const pct = Math.max(
              4,
              Math.min(100, Math.round((Math.max(0, pt.value) / maxVal) * 100)),
            );
            return (
              <div key={`${pt.label}-${idx}`} className="flex items-center gap-2 text-xs">
                <span className="w-20 shrink-0 truncate text-[var(--ailora-text-secondary)]">
                  {pt.label}
                </span>
                <div className="flex-1 h-2.5 rounded-full overflow-hidden bg-[var(--ailora-surface-subtle)]">
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${pct}%`,
                      background: 'var(--ailora-accent-seal)',
                    }}
                  />
                </div>
                <span className="w-12 shrink-0 text-right tabular-nums text-[var(--ailora-text-muted)]">
                  {pt.value}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
