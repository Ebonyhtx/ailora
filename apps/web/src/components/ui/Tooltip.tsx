import { useCallback, useState, type ReactElement } from 'react';
import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';

export interface TooltipProps {
  readonly label: string | undefined;
  readonly children: ReactElement;
  readonly side?: 'top' | 'bottom' | 'left' | 'right' | undefined;
}

/**
 * Accessible Base UI tooltip for icon controls. Hover/focus timing, positioning,
 * collision handling and Escape dismissal are owned by Base UI.
 */
export function Tooltip({ label, children, side = 'bottom' }: TooltipProps) {
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  const setTriggerRef = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    const dialog = node.closest('dialog');
    setPortalContainer((prev) => (prev === dialog ? prev : dialog));
  }, []);

  if (!label) return children;

  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger ref={setTriggerRef} render={children} />
      <BaseTooltip.Portal {...(portalContainer ? { container: portalContainer } : {})}>
        <BaseTooltip.Positioner
          side={side}
          sideOffset={8}
          collisionPadding={8}
          className="ailora-tooltip-positioner"
        >
          <BaseTooltip.Popup className="ailora-tooltip">{label}</BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
