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

const ATOMIC_METRIC_TOKEN_RE =
  /(\b\d+(?:\.\d+)?\s+(?:B|KB|MB|GB|TB)\b|\b\d+\/\d+\b|\b\d+:\d{2}\b)/g;

function renderAtomicSubtitle(subtitle: string): ReactNode {
  const parts = subtitle.split(ATOMIC_METRIC_TOKEN_RE);
  if (parts.length === 1) return subtitle;
  return parts.map((part, idx) => {
    if (!part) return null;
    return idx % 2 === 1 ? (
      <span key={idx} className="whitespace-nowrap">
        {part}
      </span>
    ) : (
      part
    );
  });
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
      className={cn('relative flex items-center gap-9 py-2', className)}
    >
      {/* Connector beams behind hub & node cards */}
      {items.map((item, idx) => {
        const ref = nodeRefs[idx];
        if (!ref) return null;
        const from =
          item.status === 'stuck'
            ? '#b84a39'
            : item.status === 'waiting'
              ? '#b9823c'
              : item.status === 'running'
                ? '#8d8072'
                : (item.accentFrom ?? '#a89d90');
        const to =
          item.status === 'stuck'
            ? '#d65a47'
            : item.status === 'waiting'
              ? '#d49a4c'
              : item.status === 'running'
                ? '#b84a39'
                : (item.accentTo ?? '#8d8072');
        return (
          <AnimatedBeam
            key={`beam-${item.id}`}
            className="z-0"
            containerRef={containerRef}
            fromRef={hubRef}
            toRef={ref}
            anchorMode="edge"
            duration={item.status === 'running' ? 2.6 : 4.2}
            delay={idx * 0.4}
            pathColor="color-mix(in srgb, var(--ailora-text-primary) 22%, transparent)"
            pathWidth={1.5}
            pathOpacity={item.status === 'running' ? 0.65 : 0.45}
            gradientStartColor={from}
            gradientStopColor={to}
          />
        );
      })}

      {/* Center Hub (Ailora) */}
      <div className="relative z-20 flex shrink-0 flex-col items-center gap-0.5">
        <div
          ref={hubRef}
          className="grid size-10 place-items-center overflow-hidden rounded-xl border border-[color:var(--ailora-border-strong)] bg-[var(--ailora-surface-elevated)] text-[color:var(--ailora-text-primary)] shadow-[var(--ailora-shadow-soft)]"
          aria-hidden="true"
        >
          {hubIcon ?? <Sparkles size={14} strokeWidth={1.8} />}
        </div>
        <span className="max-w-[44px] truncate text-xs font-medium text-[color:var(--ailora-text-muted)]">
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
            className="active-run-card group w-full text-left flex items-start rounded-xl border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-elevated)] text-xs text-[color:var(--ailora-text-primary)] cursor-pointer transition-[border-color,transform,box-shadow] duration-150 hover:border-[color:var(--ailora-border-strong)] hover:shadow-[var(--ailora-shadow-soft)]"
            style={{ padding: '7px 10px', gap: 8 }}
          >
            <span
              className="mt-0.5 inline-flex shrink-0 items-center justify-center"
              style={{ width: 16, height: 16 }}
              data-kind={item.status ?? 'queued'}
              aria-hidden="true"
            >
              {item.icon}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1 min-w-0">
                <span className="block truncate font-medium leading-snug">{item.title}</span>
                {item.badge}
              </span>
              {item.subtitle ? (
                <span
                  data-slot="agent-relay-subtitle"
                  className="mt-0.5 line-clamp-2 break-words tabular-nums text-xs leading-snug text-[color:var(--ailora-text-muted)]"
                >
                  {renderAtomicSubtitle(item.subtitle)}
                </span>
              ) : null}
              {item.meta ? (
                <span className="mt-0.5 flex items-center gap-1.5 flex-wrap text-xs text-[color:var(--ailora-text-muted)]">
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
