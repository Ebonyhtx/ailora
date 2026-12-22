// Global delegated Magic UI Ripple effect for EVERY standard button in Ailora
// so zero `.ailora-btn`, `.settings-btn`, or `.collection-*-btn` ever misses click feedback.
const RIPPLE_SELECTOR =
  '.ailora-btn, .settings-btn, .collection-primary-btn, .collection-ghost-btn';

let installed = false;

export function installGlobalButtonRipple(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.button !== 0) return;
      if (document.documentElement.dataset.motion === 'off') return;
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

      const target = event.target instanceof Element ? event.target.closest(RIPPLE_SELECTOR) : null;
      if (!(target instanceof HTMLElement) || target.hasAttribute('disabled')) return;
      if (target.dataset.slot === 'button') return; // Already handled by RippleButton component

      const rect = target.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const computed = window.getComputedStyle(target);
      if (computed.position === 'static') {
        target.style.position = 'relative';
      }
      target.style.overflow = 'hidden';

      const size = Math.max(rect.width, rect.height) * 1.4;
      const wave = document.createElement('span');
      wave.setAttribute('aria-hidden', 'true');
      wave.className = 'ailora-global-ripple';
      wave.style.width = `${size}px`;
      wave.style.height = `${size}px`;
      wave.style.left = `${event.clientX - rect.left - size / 2}px`;
      wave.style.top = `${event.clientY - rect.top - size / 2}px`;
      target.appendChild(wave);
      window.setTimeout(() => wave.remove(), 560);
    },
    { passive: true },
  );
}
