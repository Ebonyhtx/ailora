import type { ReactNode } from 'react';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import {
  ChartBar,
  Cpu,
  Laptop,
  MagnifyingGlass,
  Palette,
  Plug,
  ShieldCheck,
  Sparkle,
  X,
} from '@phosphor-icons/react';
import type { CopyBundle } from '../../lib/i18n.js';
import type { LocaleCode } from '../../lib/types.js';
import { ScrollArea } from '../ui/ScrollArea.js';
import { filterSettingsTabs, type SettingsTabId } from './search-index.js';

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
  readonly copy: CopyBundle;
  readonly onClose: () => void;
  readonly onBackdropMouseDown: (evt: React.MouseEvent<HTMLDialogElement>) => void;
  readonly onBackdropClick: (evt: React.MouseEvent<HTMLDialogElement>) => void;
  readonly dialogProps?: Record<string, unknown> | undefined;
  readonly children: ReactNode;
}

export function SettingsShell({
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
  const isEn = locale === 'en-US';
  const tabs: ReadonlyArray<{
    readonly id: SettingsTabId;
    readonly label: string;
    readonly caption: string;
    readonly icon: typeof Palette;
  }> = [
    {
      id: 'appearance',
      label: isEn ? 'Appearance' : '外观',
      caption: isEn ? 'Paper, type & language' : '纸墨、字号与语言',
      icon: Palette,
    },
    {
      id: 'models',
      label: isEn ? 'Models' : '模型',
      caption: isEn ? 'Providers & three tiers' : '提供方与三档分工',
      icon: Cpu,
    },
    {
      id: 'memory',
      label: isEn ? 'Rhythm' : '分寸',
      caption: isEn ? 'Memory, quiet & care' : '记忆、安静与关照',
      icon: Sparkle,
    },
    {
      id: 'security',
      label: isEn ? 'Access & Security' : '权限与凭据',
      caption: isEn ? 'Web, approvals & secrets' : '联网、授权与凭据',
      icon: ShieldCheck,
    },
    {
      id: 'usage',
      label: isEn ? 'Usage' : '用量',
      caption: isEn ? 'Tokens & estimated cost' : '用量与花费',
      icon: ChartBar,
    },
    {
      id: 'plugins',
      label: isEn ? 'Plugins' : '插件',
      caption: isEn ? 'Skills & external tools' : '技能与外部工具',
      icon: Plug,
    },
    {
      id: 'devices',
      label: isEn ? 'Devices & Backup' : '设备与备份',
      caption: isEn ? 'Pairing, backup & reset' : '配对、备份与重置',
      icon: Laptop,
    },
  ];

  const { matchedTabs } = filterSettingsTabs(searchQuery, locale);
  const noMatches = searchQuery.trim().length > 0 && matchedTabs.size === 0;
  const visibleTabs = searchQuery.trim() ? tabs.filter((t) => matchedTabs.has(t.id)) : tabs;
  const activeMeta = tabs.find((t) => t.id === activeTab);
  const paneTitle = noMatches ? copy.settingsNoMatchTitle : (activeMeta?.label ?? '');

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="ailora-settings-heading"
      className="desk-modal ailora-modal ailora-dialog ailora-dialog-settings m-auto border-0 p-0 overflow-hidden"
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
            <span className="settings-seal" aria-hidden="true">
              笺
            </span>
          </div>

          <label className="settings-search">
            <MagnifyingGlass
              size={16}
              aria-hidden="true"
              className="ailora-sig sig-search settings-search-icon"
            />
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
              placeholder={isEn ? 'Search settings…' : '搜索设置项…'}
              aria-label={isEn ? 'Search settings' : '搜索设置项'}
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
                        <span className="settings-tab-icon" aria-hidden="true">
                          <t.icon size={18} weight={active ? 'fill' : 'regular'} />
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
              <X size={20} weight="regular" aria-hidden="true" className="ailora-sig sig-close" />
            </button>
          </header>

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
            aria-label={paneTitle || (isEn ? 'Settings content' : '设置内容')}
          >
            {children}
          </ScrollArea>
        </div>
      </div>
    </dialog>
  );
}
