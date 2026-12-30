import { Globe, Mail } from 'lucide-react';
import { AnimatedBookmark, AnimatedChatCircle, AnimatedCompass } from './motion/icons/index.js';
import type { CopyBundle } from '../lib/i18n.js';
import { useIsCompactViewport } from '../lib/use-compact-viewport.js';

export type MobileCoreWorkspace = 'chat' | 'watch' | 'collection' | 'mailbox' | 'browser';

export interface MobileBottomNavProps {
  readonly activeWorkspace: string;
  readonly copy: CopyBundle;
  readonly hidden?: boolean | undefined;
  readonly unreadMailCount?: number | undefined;
  readonly watchBadgeCount?: number | undefined;
  readonly activeCloudBrowserCount?: number | undefined;
  readonly onSelectWorkspace: (workspace: MobileCoreWorkspace) => void;
}

/**
 * Compact-viewport (`<= 639px`) Cotton Paper thumb navigation bar (ADR-0114).
 * Surfaces the 5 core workspaces in the bottom thumb zone as pure-icon >= 44x44px pill
 * buttons with `aria-label`/`title` and safe-area-inset-bottom padding; hides cleanly when
 * a soft keyboard or modal dialog is active.
 */
export function MobileBottomNav({
  activeWorkspace,
  copy,
  hidden = false,
  unreadMailCount = 0,
  watchBadgeCount = 0,
  activeCloudBrowserCount = 0,
  onSelectWorkspace,
}: MobileBottomNavProps) {
  const isCompactViewport = useIsCompactViewport();
  if (!isCompactViewport || hidden) return null;

  const items: ReadonlyArray<{
    readonly id: MobileCoreWorkspace;
    readonly label: string;
    readonly badge?: number | undefined;
    readonly renderIcon: (active: boolean) => React.ReactNode;
  }> = [
    {
      id: 'chat',
      label: copy.ribbonDialogue,
      renderIcon: (active) => (
        <AnimatedChatCircle size={20} weight={active ? 'fill' : 'regular'} active={active} />
      ),
    },
    {
      id: 'watch',
      label: copy.ribbonWatch,
      badge: watchBadgeCount > 0 ? watchBadgeCount : undefined,
      renderIcon: (active) => (
        <AnimatedCompass size={20} weight={active ? 'fill' : 'regular'} active={active} />
      ),
    },
    {
      id: 'collection',
      label: copy.ribbonCollection,
      renderIcon: (active) => (
        <AnimatedBookmark size={20} weight={active ? 'fill' : 'regular'} active={active} />
      ),
    },
    {
      id: 'mailbox',
      label: copy.ribbonMailbox,
      badge: unreadMailCount > 0 ? unreadMailCount : undefined,
      renderIcon: () => <Mail size={19} strokeWidth={1.8} aria-hidden="true" />,
    },
    {
      id: 'browser',
      label: copy.ribbonBrowser,
      badge: activeCloudBrowserCount > 0 ? activeCloudBrowserCount : undefined,
      renderIcon: () => <Globe size={19} strokeWidth={1.8} aria-hidden="true" />,
    },
  ];

  return (
    <nav aria-label={copy.ribbonAriaLabel} className="mobile-bottom-nav">
      {items.map((item) => {
        const active = activeWorkspace === item.id;
        return (
          <button
            key={item.id}
            type="button"
            className="mobile-bottom-nav-item"
            data-nav={item.id}
            data-active={active ? 'true' : 'false'}
            aria-label={item.label}
            title={item.label}
            aria-current={active ? 'page' : undefined}
            onClick={() => onSelectWorkspace(item.id)}
          >
            <span className="mobile-bottom-nav-icon-wrap">
              {item.renderIcon(active)}
              {item.badge && item.badge > 0 ? (
                <span className="mobile-bottom-nav-dot" aria-hidden="true" />
              ) : null}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
