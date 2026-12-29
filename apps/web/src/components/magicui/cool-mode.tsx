// Official Magic UI (`magicui.design/r/cool-mode.json`) — colorful particle burst
// anchored to the `+` button so spheres stay fully visible on screen.
// User-preserved signature effect: keep enabled unless the user explicitly asks to remove it.
import {
  cloneElement,
  forwardRef,
  isValidElement,
  useCallback,
  type HTMLAttributes,
  type MouseEvent,
  type MutableRefObject,
  type ReactElement,
  type Ref,
} from 'react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';

const PALETTE = ['#ffaa40', '#9c40ff', '#38bdf8', '#f472b6', '#34d399', '#fbbf24'];
const CONTAINER_ID = '_ailora_cool_mode';
const MAX_ACTIVE_PARTICLES = 60;

interface BurstParticle {
  el: HTMLSpanElement;
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
}

const activeParticles: BurstParticle[] = [];
let activeRafId: number | null = null;
let lastFrameMs: number | null = null;

function getContainer(): HTMLDivElement {
  const existing = document.getElementById(CONTAINER_ID) as HTMLDivElement | null;
  if (existing) return existing;
  const el = document.createElement('div');
  el.id = CONTAINER_ID;
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute(
    'style',
    'position:fixed;inset:0;overflow:hidden;pointer-events:none;z-index:2147483647;',
  );
  document.body.appendChild(el);
  return el;
}

function tickParticles(now: number): void {
  const dt = lastFrameMs === null ? 1 : Math.min(2, Math.max(0.25, (now - lastFrameMs) / 16.667));
  lastFrameMs = now;
  for (let i = activeParticles.length - 1; i >= 0; i -= 1) {
    const p = activeParticles[i]!;
    p.life += dt;
    if (p.life >= p.maxLife) {
      p.el.remove();
      activeParticles.splice(i, 1);
      continue;
    }
    p.vy += 0.18 * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    const t = Math.max(0, 1 - p.life / p.maxLife);
    p.el.style.transform = `translate3d(${p.x}px, ${p.y}px, 0) scale(${0.45 + 0.55 * t})`;
    p.el.style.opacity = String(Math.min(1, t * 1.2));
  }
  if (activeParticles.length > 0) {
    activeRafId = window.requestAnimationFrame(tickParticles);
  } else {
    activeRafId = null;
    lastFrameMs = null;
    document.getElementById(CONTAINER_ID)?.remove();
  }
}

export function spawnCoolModeBurst(
  originX: number,
  originY: number,
  count = 18,
  direction: 'down' | 'up' = 'down',
): void {
  if (typeof document === 'undefined') return;
  const container = getContainer();
  const spawnCount = Math.max(1, Math.min(count, MAX_ACTIVE_PARTICLES));
  while (activeParticles.length + spawnCount > MAX_ACTIVE_PARTICLES) {
    activeParticles.shift()?.el.remove();
  }

  for (let i = 0; i < spawnCount; i += 1) {
    const size = 8 + Math.random() * 9;
    const color = PALETTE[i % PALETTE.length] ?? '#ffaa40';
    const x = originX - size / 2;
    const y = originY - size / 2;
    const el = document.createElement('span');
    el.setAttribute(
      'style',
      `position:absolute;left:0;top:0;width:${size}px;height:${size}px;border-radius:999px;background:${color};transform:translate3d(${x}px,${y}px,0);will-change:transform,opacity;box-shadow:0 3px 8px rgba(0,0,0,0.16);`,
    );
    container.appendChild(el);
    const baseAngle =
      Math.PI * (0.12 + 0.76 * (i / Math.max(1, spawnCount - 1))) + (Math.random() - 0.5) * 0.16;
    const angle = direction === 'up' ? -baseAngle : baseAngle;
    const speed = 2.6 + Math.random() * 5.2;
    activeParticles.push({
      el,
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed + (direction === 'up' ? -1.4 : 1.2),
      life: 0,
      maxLife: 44 + Math.random() * 22,
    });
  }

  if (activeRafId === null) {
    lastFrameMs = null;
    activeRafId = window.requestAnimationFrame(tickParticles);
  }
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as MutableRefObject<T | null>).current = value;
  }
}

export interface CoolModeProps extends HTMLAttributes<HTMLElement> {
  readonly children: ReactElement<
    HTMLAttributes<HTMLElement> & { ref?: Ref<HTMLElement> | undefined }
  >;
  readonly count?: number | undefined;
}

export const CoolMode = forwardRef<HTMLElement, CoolModeProps>(function CoolMode(
  { children, count = 18, onClick: forwardedOnClick, className, style, ...rest },
  forwardedRef,
) {
  const { reduced } = useAiloraMotion();
  const childRef = isValidElement(children)
    ? (children.props as { ref?: Ref<HTMLElement> | undefined }).ref
    : undefined;

  const mergedRef = useCallback(
    (node: HTMLElement | null) => {
      assignRef(forwardedRef, node);
      assignRef(childRef, node);
    },
    [childRef, forwardedRef],
  );

  const onBurstClick = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (!reduced) {
        const rect = e.currentTarget.getBoundingClientRect();
        const nearBottom = typeof window !== 'undefined' && rect.bottom > window.innerHeight * 0.72;
        const ox = rect.left + rect.width / 2;
        const oy = nearBottom ? rect.top + 2 : rect.bottom - 2;
        spawnCoolModeBurst(ox, oy, count, nearBottom ? 'up' : 'down');
      }
      forwardedOnClick?.(e);
      children.props.onClick?.(e);
    },
    [children, count, forwardedOnClick, reduced],
  );

  if (!isValidElement(children)) return children;
  const mergedClassName = [className, children.props.className].filter(Boolean).join(' ');
  const mergedStyle =
    style || children.props.style ? { ...style, ...children.props.style } : undefined;
  return cloneElement(children, {
    ...rest,
    ...(mergedClassName ? { className: mergedClassName } : {}),
    ...(mergedStyle ? { style: mergedStyle } : {}),
    ...(forwardedRef || childRef ? { ref: mergedRef } : {}),
    onClick: onBurstClick,
  });
});
