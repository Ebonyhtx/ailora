import type { CSSProperties, ReactNode } from 'react';
import { ScrollArea as BaseScrollArea } from '@base-ui/react/scroll-area';

export interface ScrollAreaProps {
  readonly children: ReactNode;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly viewportClassName?: string | undefined;
  readonly viewportStyle?: CSSProperties | undefined;
  readonly contentClassName?: string | undefined;
  readonly 'aria-label'?: string | undefined;
}

/**
 * Ailora quiet scroll surface: native scrollbar is hidden and a low-contrast overlay
 * thumb appears only while scrolling or hovering. Wheel, touch and keyboard behavior
 * stays native through Base UI ScrollArea.
 */
export function ScrollArea({
  children,
  className,
  style,
  viewportClassName,
  viewportStyle,
  contentClassName,
  'aria-label': ariaLabel,
}: ScrollAreaProps) {
  return (
    <BaseScrollArea.Root className={`ailora-scroll-area ${className ?? ''}`.trim()} style={style}>
      <BaseScrollArea.Viewport
        className={`ailora-scroll-area-viewport ${viewportClassName ?? ''}`.trim()}
        style={viewportStyle}
        aria-label={ariaLabel}
      >
        <BaseScrollArea.Content className={contentClassName}>{children}</BaseScrollArea.Content>
      </BaseScrollArea.Viewport>
      <BaseScrollArea.Scrollbar className="ailora-scroll-area-scrollbar" orientation="vertical">
        <BaseScrollArea.Thumb className="ailora-scroll-area-thumb" />
      </BaseScrollArea.Scrollbar>
    </BaseScrollArea.Root>
  );
}
