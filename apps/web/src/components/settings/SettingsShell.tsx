import type { ReactNode } from 'react';
import { BarChart3, Cpu, KeyRound, Laptop, Palette, Search, Sparkles, X } from 'lucide-react';
import type { CopyBundle } from '../../lib/i18n.js';
import type { LocaleCode } from '../../lib/types.js';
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
  children,
}: SettingsShellProps) {
  const isEn = locale === 'en-US';
  const tabs: ReadonlyArray<{
    readonly id: SettingsTabId;
    readonly label: string;
    readonly icon: ReactNode;
  }> = [
    { id: 'appearance', label: isEn ? 'Appearance' : '外观', icon: <Palette size={15} /> },
    { id: 'models', label: isEn ? 'Models' : '模型', icon: <Cpu size={15} /> },
    { id: 'memory', label: isEn ? 'Memory & Rhythm' : '分寸', icon: <Sparkles size={15} /> },
    { id: 'security', label: isEn ? 'Security & Secrets' : '凭据', icon: <KeyRound size={15} /> },
    { id: 'usage', label: isEn ? 'Usage' : '用量', icon: <BarChart3 size={15} /> },
    { id: 'devices', label: isEn ? 'Devices & Backup' : '备份', icon: <Laptop size={15} /> },
  ];

  const { matchedTabs } = filterSettingsTabs(searchQuery, locale);
  const visibleTabs = searchQuery.trim() ? tabs.filter((t) => matchedTabs.has(t.id)) : tabs;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="ailora-settings-heading"
      className="desk-modal ailora-modal ailora-dialog ailora-dialog-settings m-auto rounded-3xl border-0 p-0 shadow-2xl overflow-hidden"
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
    >
      <div className="flex flex-col sm:flex-row h-full min-h-0">
        {/* Left Navigation Sidebar + Search */}
        <aside
          className="w-full sm:w-52 shrink-0 p-3 flex flex-col gap-2 border-b sm:border-b-0 sm:border-r"
          style={{
            background: 'var(--ailora-surface-subtle)',
            borderColor: 'var(--ailora-border-subtle)',
          }}
        >
          <div className="flex items-center justify-between px-1.5 pt-1 pb-1">
            <h2 id="ailora-settings-heading" className="ailora-serif text-base font-semibold">
              {copy.settingsTitle}
            </h2>
          </div>

          <label className="relative block px-0.5">
            <Search
              size={13}
              aria-hidden="true"
              className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--ailora-text-muted)' }}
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
              placeholder={isEn ? 'Search settings...' : '搜索设置项…'}
              aria-label={isEn ? 'Search settings' : '搜索设置项'}
              className="w-full rounded-xl pl-8 pr-2.5 py-1.5 text-xs border-0 outline-none"
              style={{
                background: 'var(--ailora-surface-paper)',
                color: 'var(--ailora-text-primary)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            />
          </label>

          <nav
            role="tablist"
            aria-label={copy.settingsTitle}
            className="settings-mobile-tablist flex sm:flex-col gap-1 overflow-x-auto pb-1 sm:pb-0"
          >
            {visibleTabs.length === 0 ? (
              <p className="text-xs px-2 py-2" style={{ color: 'var(--ailora-text-muted)' }}>
                {isEn ? 'No matching section' : '没有匹配的设置项'}
              </p>
            ) : (
              visibleTabs.map((t) => {
                const active = activeTab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => onSelectTab(t.id)}
                    className="ailora-hit shrink-0 flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium border-0 cursor-pointer transition-colors"
                    style={{
                      background: active ? 'var(--ailora-surface-paper)' : 'transparent',
                      color: active ? 'var(--ailora-text-primary)' : 'var(--ailora-text-secondary)',
                      boxShadow: active ? '0 2px 8px rgba(0,0,0,0.06)' : 'none',
                    }}
                  >
                    {t.icon}
                    <span>{t.label}</span>
                  </button>
                );
              })
            )}
          </nav>
        </aside>

        {/* Main Content Pane */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <div className="flex items-center justify-between px-5 sm:px-6 pt-3 sm:pt-4 pb-2 shrink-0">
            <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              {tabs.find((t) => t.id === activeTab)?.label ?? ''}
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label={copy.closeLabel}
              className="ailora-hit rounded-full p-2 border-0 bg-transparent cursor-pointer"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              <X size={18} />
            </button>
          </div>

          {notice ? (
            <div
              role="status"
              className="mx-5 sm:mx-6 mb-2 rounded-xl px-3.5 py-2 text-xs shrink-0"
              style={{
                background:
                  noticeTone === 'error'
                    ? 'rgba(179, 69, 59, 0.1)'
                    : 'var(--ailora-surface-elevated)',
                border:
                  noticeTone === 'error'
                    ? '1px solid rgba(179, 69, 59, 0.25)'
                    : '1px solid var(--ailora-border-subtle)',
                color:
                  noticeTone === 'error'
                    ? 'var(--ailora-accent-danger)'
                    : 'var(--ailora-accent-sage)',
              }}
            >
              {notice}
            </div>
          ) : null}

          <div className="flex-1 min-h-0 overflow-y-auto ailora-panel-scroll px-5 sm:px-6 pb-8 pt-2">
            {children}
          </div>
        </div>
      </div>
    </dialog>
  );
}
