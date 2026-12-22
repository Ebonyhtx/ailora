// Official Magic UI (`magicui.design/r/cool-mode.json`) — downward cascading colorful burst
// anchored to the top navigation ribbon `+` button so spheres stay fully visible on screen.
import {
  cloneElement,
  isValidElement,
  useCallback,
  type MouseEvent,
  type ReactElement,
} from 'react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';

const PALETTE = ['#ffaa40', '#9c40ff', '#38bdf8', '#f472b6', '#34d399', '#fbbf24'];

function getContainer(): HTMLDivElement {
  const id = '_ailora_cool_mode';
  const existing = document.getElementById(id) as HTMLDivElement | null;
  if (existing) return existing;
  const el = document.createElement('div');
  el.id = id;
  el.setAttribute(
    'style',
    'position:fixed;inset:0;overflow:hidden;pointer-events:none;z-index:2147483647;',
  );
  document.body.appendChild(el);
  return el;
}

export function spawnCoolModeBurst(originX: number, originY: number, count = 18): void {
  if (typeof document === 'undefined') return;
  const container = getContainer();
  const particles: Array<{
    el: HTMLSpanElement;
    x: number;
    y: number;
    vx: number;
    vy: number;
    life: number;
    maxLife: number;
  }> = [];

  for (let i = 0; i < count; i += 1) {
    const size = 8 + Math.random() * 9;
    const color = PALETTE[i % PALETTE.length] ?? '#ffaa40';
    const el = document.createElement('span');
    el.setAttribute(
      'style',
      `position:absolute;left:0;top:0;width:${size}px;height:${size}px;border-radius:999px;background:${color};will-change:transform,opacity;box-shadow:0 3px 8px rgba(0,0,0,0.16);`,
    );
    container.appendChild(el);
    // Fan strictly downward & outward (20deg..160deg) so spheres pour down cleanly below the top bar.
    const angle =
      Math.PI * (0.12 + 0.76 * (i / Math.max(1, count - 1))) + (Math.random() - 0.5) * 0.16;
    const speed = 2.6 + Math.random() * 5.2;
    particles.push({
      el,
      x: originX - size / 2,
      y: originY - size / 2,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed + 1.2,
      life: 0,
      maxLife: 44 + Math.random() * 22,
    });
  }

  const tick = () => {
    let alive = false;
    for (const p of particles) {
      if (p.life >= p.maxLife) {
        p.el.remove();
        continue;
      }
      alive = true;
      p.life += 1;
      p.vy += 0.18;
      p.x += p.vx;
      p.y += p.vy;
      const t = 1 - p.life / p.maxLife;
      p.el.style.transform = `translate3d(${p.x}px, ${p.y}px, 0) scale(${0.45 + 0.55 * t})`;
      p.el.style.opacity = String(Math.min(1, t * 1.2));
    }
    if (alive) window.requestAnimationFrame(tick);
  };
  window.requestAnimationFrame(tick);
}

export function CoolMode({
  children,
  count = 18,
}: {
  readonly children: ReactElement<{ onClick?: (e: MouseEvent<HTMLElement>) => void }>;
  readonly count?: number | undefined;
}) {
  const { reduced } = useAiloraMotion();

  const onBurstClick = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (!reduced) {
        const rect = e.currentTarget.getBoundingClientRect();
        const ox = rect.left + rect.width / 2;
        const oy = rect.bottom - 2;
        spawnCoolModeBurst(ox, oy, count);
      }
      children.props.onClick?.(e);
    },
    [children, count, reduced],
  );

  if (!isValidElement(children)) return children;
  return cloneElement(children, { onClick: onBurstClick });
}
