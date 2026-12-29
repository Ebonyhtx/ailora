import { useEffect, type ReactNode, type ComponentType } from 'react';
import { m } from 'motion/react';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import type { LocaleCode } from '../../lib/types.js';
import { useAiloraMotion } from '../../lib/motion-runtime.js';
import { useIsCompactViewport } from '../../lib/use-compact-viewport.js';
import { ScrollArea } from '../ui/ScrollArea.js';
import { BlurFade } from '../magicui/blur-fade.js';
import { filterSettingsTabs, type SettingsTabId } from './search-index.js';
import {
  AnimatedBlocks,
  AnimatedChartLine,
  AnimatedCpu,
  AnimatedMagnifyingGlass,
  AnimatedMonitorCheck,
  AnimatedPalette,
  AnimatedShieldCheck,
  AnimatedSparkle,
  AnimatedX,
  type MotionIconProps,
} from '../motion/icons/index.js';

export interface SettingsShellProps {
  readonly open: boolean;
  readonly dialogRef: React.RefObject<HTMLDialogElement | null>;
  readonly activeTab: SettingsTabId;
  readonly onSelectTab: (tab: SettingsTabId) => void;
  readonly searchQuery: string;
  readonly onChangeSearchQuery: (q: string) => void;
  readonly notice: string | null;
  readonly noticeTone?: 'info' | 'error' | undefined;
  readonly locale: LocaleCode;
  readonly copy: SettingsCopyBundle;
  readonly onClose: () => void;
  readonly onBackdropMouseDown: (evt: React.MouseEvent<HTMLDialogElement>) => void;
  readonly onBackdropClick: (evt: React.MouseEvent<HTMLDialogElement>) => void;
  readonly dialogProps?: Record<string, unknown> | undefined;
  readonly children: ReactNode;
}

export function SettingsShell({
  open,
  dialogRef,
  activeTab,
  onSelectTab,
  searchQuery,
  onChangeSearchQuery,
  notice,
  noticeTone = 'info',
  locale,
  copy,
  onClose,
  onBackdropMouseDown,
  onBackdropClick,
  dialogProps,
  children,
}: SettingsShellProps) {
  const motion = useAiloraMotion();
  const isCompactViewport = useIsCompactViewport();
  const tabs: ReadonlyArray<{
    readonly id: SettingsTabId;
    readonly label: string;
    readonly caption: string;
    readonly icon: ComponentType<MotionIconProps>;
  }> = [
    {
      id: 'appearance',
      ...copy.settings.shell.tabs.appearance,
      icon: AnimatedPalette,
    },
    {
      id: 'models',
      ...copy.settings.shell.tabs.models,
      icon: AnimatedCpu,
    },
    {
      id: 'memory',
      ...copy.settings.shell.tabs.memory,
      icon: AnimatedSparkle,
    },
    {
      id: 'security',
      ...copy.settings.shell.tabs.security,
      icon: AnimatedShieldCheck,
    },
    {
      id: 'usage',
      ...copy.settings.shell.tabs.usage,
      icon: AnimatedChartLine,
    },
    {
      id: 'plugins',
      ...copy.settings.shell.tabs.plugins,
      icon: AnimatedBlocks,
    },
    {
      id: 'devices',
      ...copy.settings.shell.tabs.devices,
      icon: AnimatedMonitorCheck,
    },
  ];

  const { matchedTabs } = filterSettingsTabs(searchQuery, locale);
  const noMatches = searchQuery.trim().length > 0 && matchedTabs.size === 0;
  const visibleTabs = searchQuery.trim() ? tabs.filter((t) => matchedTabs.has(t.id)) : tabs;
  const activeMeta = tabs.find((t) => t.id === activeTab);
  const paneTitle = noMatches ? copy.settingsNoMatchTitle : (activeMeta?.label ?? '');

  useEffect(() => {
    if (!open) return;
    const scrollActiveTabIntoView = () => {
      const tabEl = document.getElementById(`settings-tab-${activeTab}`);
      if (tabEl && typeof tabEl.scrollIntoView === 'function') {
        tabEl.scrollIntoView({ block: 'nearest', inline: 'center' });
      }
    };
    scrollActiveTabIntoView();
    window.addEventListener('resize', scrollActiveTabIntoView);
    return () => window.removeEventListener('resize', scrollActiveTabIntoView);
  }, [activeTab, open]);

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      aria-labelledby="ailora-settings-heading"
      className="desk-modal ailora-modal ailora-dialog ailora-dialog-settings ailora-dialog-spring m-auto border-0 p-0 overflow-hidden"
      style={{
        background: 'var(--ailora-surface-paper)',
        color: 'var(--ailora-text-primary)',
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={onBackdropMouseDown}
      onClick={onBackdropClick}
      {...dialogProps}
    >
      <div className="settings-layout">
        <aside className="settings-sidebar">
          <div className="settings-sidebar-head">
            <h2 id="ailora-settings-heading" className="ailora-serif settings-heading">
              {copy.settingsTitle}
            </h2>
            <div className="settings-sidebar-head-actions">
              <span className="settings-seal" aria-hidden="true">
                {copy.settings.shell.seal}
              </span>
              {isCompactViewport ? (
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={copy.closeLabel}
                  className="settings-close-btn settings-mobile-close-btn"
                >
                  <AnimatedX size={20} weight="regular" />
                </button>
              ) : null}
            </div>
          </div>

          <label className="settings-search">
            <AnimatedMagnifyingGlass size={18} weight="regular" className="settings-search-icon" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => {
                const next = e.target.value;
                onChangeSearchQuery(next);
                const res = filterSettingsTabs(next, locale);
                if (next.trim() && !res.matchedTabs.has(activeTab)) {
                  const first = tabs.find((t) => res.matchedTabs.has(t.id));
                  if (first) onSelectTab(first.id);
                }
              }}
              placeholder={copy.settings.shell.searchPlaceholder}
              aria-label={copy.settings.shell.searchAriaLabel}
              className="settings-search-input"
            />
          </label>

          <BaseTabs.Root
            className="settings-nav-wrap"
            value={activeTab}
            onValueChange={(value) => {
              if (typeof value === 'string') onSelectTab(value as SettingsTabId);
            }}
          >
            <BaseTabs.List
              aria-label={copy.settingsTitle}
              className="settings-nav settings-mobile-tablist"
            >
              {visibleTabs.length === 0
                ? null
                : visibleTabs.map((t) => {
                    const active = activeTab === t.id;
                    return (
                      <BaseTabs.Tab
                        key={t.id}
                        value={t.id}
                        id={`settings-tab-${t.id}`}
                        aria-controls={`settings-panel-${t.id}`}
                        aria-label={t.label}
                        className="settings-tab"
                      >
                        {active ? (
                          <m.span
                            layoutId="settings-tab-indicator"
                            className="settings-tab-indicator"
                            aria-hidden="true"
                            transition={motion.spring}
                          />
                        ) : null}
                        <span
                          className="settings-tab-icon"
                          data-tab={t.id}
                          data-active={active ? 'true' : 'false'}
                          aria-hidden="true"
                        >
                          <t.icon size={20} weight={active ? 'fill' : 'regular'} />
                        </span>
                        <span className="settings-tab-copy">
                          <span className="settings-tab-label">{t.label}</span>
                          <span className="settings-tab-caption">{t.caption}</span>
                        </span>
                      </BaseTabs.Tab>
                    );
                  })}
            </BaseTabs.List>
          </BaseTabs.Root>
          <div className="settings-sidebar-foot" aria-hidden="true" />
        </aside>

        <div className="settings-main">
          {!isCompactViewport ? (
            <header className="settings-main-head">
              <div className="settings-main-heading">
                <h3 className="ailora-serif settings-pane-title">{paneTitle}</h3>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={copy.closeLabel}
                className="settings-close-btn"
              >
                <AnimatedX size={20} weight="regular" />
              </button>
            </header>
          ) : null}

          {notice ? (
            <div
              role={noticeTone === 'error' ? 'alert' : 'status'}
              className={
                noticeTone === 'error' ? 'settings-notice settings-notice-error' : 'settings-notice'
              }
            >
              {notice}
            </div>
          ) : null}

          <ScrollArea
            className="settings-body-scroll"
            viewportClassName="settings-body"
            contentClassName="settings-body-content"
            aria-label={paneTitle || copy.settings.shell.contentAriaLabel}
          >
            <BlurFade key={activeTab} duration={0.2} offset={5} blur="2px">
              {children}
            </BlurFade>
          </ScrollArea>
        </div>
      </div>
    </dialog>
  );
}
