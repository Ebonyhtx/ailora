// Official React Bits `AgentRelay` layout & dispatch interaction paired with
// Magic UI `AnimatedBeam` connectors & lucide-react icons (zero hand-drawn SVG icons).
import { createRef, useMemo, useRef, type ReactNode } from 'react';
import { Sparkles } from 'lucide-react';
import { AnimatedBeam } from '../magicui/animated-beam.js';
import { cn } from '@/lib/utils.js';

export interface RelayNodeItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly meta?: ReactNode;
  readonly badge?: ReactNode;
  readonly icon?: ReactNode;
  readonly accentFrom?: string | undefined;
  readonly accentTo?: string | undefined;
  readonly status?: 'running' | 'waiting' | 'stuck' | 'queued' | undefined;
  readonly dataRunId?: string | undefined;
  readonly dataStatus?: string | undefined;
  readonly dataProgress?: string | undefined;
  readonly onClick: () => void;
}

export interface AgentRelayProps {
  readonly hubLabel: string;
  readonly hubIcon?: ReactNode;
  readonly items: readonly RelayNodeItem[];
  readonly className?: string | undefined;
}

export function AgentRelay({ hubLabel, hubIcon, items, className }: AgentRelayProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const hubRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useMemo(() => items.map(() => createRef<HTMLButtonElement>()), [items.length]);

  if (items.length === 0) return null;

  return (
    <div
      ref={containerRef}
      data-slot="agent-relay"
      className={cn('relative flex items-center gap-3.5 py-1.5', className)}
    >
      {/* Connector beams behind hub & node cards */}
      {items.map((item, idx) => {
        const ref = nodeRefs[idx];
        if (!ref) return null;
        const from =
          item.status === 'stuck'
            ? '#e11d48'
            : item.status === 'waiting'
              ? '#f59e0b'
              : (item.accentFrom ?? '#38bdf8');
        const to =
          item.status === 'stuck'
            ? '#fb7185'
            : item.status === 'waiting'
              ? '#fb923c'
              : (item.accentTo ?? '#9c40ff');
        return (
          <AnimatedBeam
            key={`beam-${item.id}`}
            className="z-0"
            containerRef={containerRef}
            fromRef={hubRef}
            toRef={ref}
            curvature={(idx - (items.length - 1) / 2) * 20}
            duration={item.status === 'running' ? 2.2 : 3.8}
            delay={idx * 0.35}
            pathColor="color-mix(in srgb, var(--ailora-text-primary) 28%, transparent)"
            pathWidth={2}
            pathOpacity={item.status === 'running' ? 0.65 : 0.4}
            gradientStartColor={from}
            gradientStopColor={to}
          />
        );
      })}

      {/* Center Hub (Ailora) */}
      <div className="relative z-10 flex shrink-0 flex-col items-center gap-0.5">
        <div
          ref={hubRef}
          className="grid size-8 place-items-center rounded-xl border border-[color:var(--ailora-border-strong)] bg-[var(--ailora-surface-elevated)] text-[color:var(--ailora-text-primary)] shadow-[var(--ailora-shadow-soft)]"
          aria-hidden="true"
        >
          {hubIcon ?? <Sparkles size={14} strokeWidth={1.8} />}
        </div>
        <span className="max-w-[44px] truncate text-[9.5px] font-medium text-[color:var(--ailora-text-muted)]">
          {hubLabel}
        </span>
      </div>

      {/* Dispatched Task Nodes */}
      <div className="relative z-10 flex min-w-0 flex-1 flex-col" style={{ gap: 8 }}>
        {items.map((item, idx) => (
          <button
            key={item.id}
            ref={nodeRefs[idx]}
            type="button"
            onClick={item.onClick}
            data-run-id={item.dataRunId}
            data-status={item.dataStatus}
            data-progress={item.dataProgress}
            className="active-run-card group w-full text-left flex items-center gap-2 rounded-xl border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-elevated)] px-2.5 py-1.5 text-[11.5px] text-[color:var(--ailora-text-primary)] cursor-pointer transition-[border-color,transform,box-shadow] duration-150 hover:border-[color:var(--ailora-border-strong)] hover:shadow-[var(--ailora-shadow-soft)]"
          >
            <span
              className="inline-flex shrink-0 size-4 items-center justify-center overflow-visible"
              data-kind={item.status ?? 'queued'}
              aria-hidden="true"
            >
              {item.icon}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 min-w-0">
                <span className="block truncate font-medium leading-tight">{item.title}</span>
                {item.badge}
              </span>
              {item.subtitle ? (
                <span className="block truncate text-[10.5px] leading-snug text-[color:var(--ailora-text-muted)]">
                  {item.subtitle}
                </span>
              ) : null}
              {item.meta ? (
                <span className="flex items-center gap-1.5 flex-wrap text-[10px] text-[color:var(--ailora-text-muted)]">
                  {item.meta}
                </span>
              ) : null}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
