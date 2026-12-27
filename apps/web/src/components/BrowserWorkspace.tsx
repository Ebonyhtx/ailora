import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  Globe,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  BrowserBridgePairResponse,
  BrowserBridgeStatusPayload,
  BrowserSessionRecord,
  BrowserSiteStateRecord,
  LocaleCode,
} from '../lib/types.js';
import { BrowserLiveStage } from './BrowserLiveStage.js';

export interface BrowserWorkspaceProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly docked: boolean;
  readonly sessions: readonly BrowserSessionRecord[];
  readonly selectedSessionId: string | null;
  readonly siteStates: readonly BrowserSiteStateRecord[];
  readonly bridgeStatus: BrowserBridgeStatusPayload | null;
  readonly busy: boolean;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onOpenUrl: (url: string) => Promise<boolean | void>;
  readonly onOpenExtensionTab: (tabId: string) => Promise<boolean | void>;
  readonly onSessionAction: (
    sessionId: string,
    action: 'takeover' | 'handback' | 'stop',
    options?: { readonly remember_login?: boolean | undefined },
  ) => Promise<void>;
  readonly onSaveLogin: (sessionId: string) => Promise<void>;
  readonly onDeleteSiteState: (id: string) => Promise<void>;
  readonly onCreateBridgePair: () => Promise<BrowserBridgePairResponse | null>;
  readonly onRevokeBridgeToken: (id: string) => Promise<boolean | void>;
  readonly onRefresh: () => Promise<void>;
  readonly onRefreshBridge?: (() => Promise<void>) | undefined;
}

type BrowserSubTab = 'sessions' | 'logins' | 'local';

function formatExpiryDate(iso: string | null | undefined, locale: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date);
}

function buildBridgeWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/browser-bridge`;
}

function sessionStatePill(session: BrowserSessionRecord, copy: CopyBundle): string {
  if (session.state === 'closed') return copy.browserEnded;
  if (session.state === 'user_takeover') return copy.browserWorkspace.youControl;
  if (session.state === 'paused') {
    return session.pause_reason === 'rate_limited' ? copy.browserPaused : copy.browserWaiting;
  }
  return copy.browserBrowsing;
}

export function BrowserWorkspace({
  copy,
  locale,
  docked,
  sessions,
  selectedSessionId,
  siteStates,
  bridgeStatus,
  busy,
  onSelectSession,
  onOpenUrl,
  onOpenExtensionTab,
  onSessionAction,
  onSaveLogin,
  onDeleteSiteState,
  onCreateBridgePair,
  onRevokeBridgeToken,
  onRefresh,
  onRefreshBridge,
}: BrowserWorkspaceProps) {
  const bw = copy.browserWorkspace;
  const urlLauncherId = useId();
  const tabsBaseId = useId();
  const tabButtonRefs = useRef<Partial<Record<BrowserSubTab, HTMLButtonElement | null>>>({});
  const [subTab, setSubTab] = useState<BrowserSubTab>('sessions');
  const [urlInput, setUrlInput] = useState('');
  const [openingUrl, setOpeningUrl] = useState(false);
  const [savingLogin, setSavingLogin] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [pairResult, setPairResult] = useState<BrowserBridgePairResponse | null>(null);
  const pairResultIdRef = useRef<string | null>(null);
  pairResultIdRef.current = pairResult?.id ?? null;
  const [copiedPair, setCopiedPair] = useState(false);
  const [pairDetailsOpen, setPairDetailsOpen] = useState(false);
  const [pairBusy, setPairBusy] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (subTab !== 'local') return;
    const refresh = onRefreshBridge ?? onRefresh;
    void refresh();
    const poll = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refresh();
      }
    }, 5_000);
    const onFocus = () => {
      void refresh();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(poll);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [onRefresh, onRefreshBridge, subTab]);

  const runPending = useCallback(async (key: string, fn: () => Promise<void>) => {
    setPendingIds((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    try {
      await fn();
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }, []);

  const sortedSessions = useMemo(
    () =>
      [...sessions].sort((a, b) => {
        const aOpen = a.state === 'closed' ? 1 : 0;
        const bOpen = b.state === 'closed' ? 1 : 0;
        if (aOpen !== bOpen) return aOpen - bOpen;
        return b.updated_at.localeCompare(a.updated_at);
      }),
    [sessions],
  );

  const activeSession = useMemo(() => {
    if (selectedSessionId) {
      const found = sortedSessions.find((s) => s.id === selectedSessionId);
      if (found) return found;
    }
    return sortedSessions.find((s) => s.state !== 'closed') ?? sortedSessions[0] ?? null;
  }, [selectedSessionId, sortedSessions]);

  useEffect(() => {
    if (activeSession && activeSession.id !== selectedSessionId) {
      onSelectSession(activeSession.id);
    }
  }, [activeSession, onSelectSession, selectedSessionId]);

  const handleOpenSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const target = urlInput.trim();
      if (!target || openingUrl) return;
      setOpeningUrl(true);
      try {
        const res = await onOpenUrl(target);
        if (res !== false) {
          setUrlInput('');
          setSubTab('sessions');
        }
      } finally {
        setOpeningUrl(false);
      }
    },
    [onOpenUrl, openingUrl, urlInput],
  );

  const handleSaveLogin = useCallback(
    async (sessionId: string) => {
      setSavingLogin(true);
      try {
        await onSaveLogin(sessionId);
      } finally {
        setSavingLogin(false);
      }
    },
    [onSaveLogin],
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  }, [onRefresh]);

  const handleGeneratePair = useCallback(async () => {
    setPairBusy(true);
    setCopiedPair(false);
    setPairDetailsOpen(false);
    try {
      const res = await onCreateBridgePair();
      if (res) setPairResult(res);
    } finally {
      setPairBusy(false);
    }
  }, [onCreateBridgePair]);

  const pairBundleJson = useMemo(
    () =>
      pairResult
        ? JSON.stringify({
            ws_url: buildBridgeWsUrl(),
            token: pairResult.token,
          })
        : null,
    [pairResult],
  );

  const handleCopyPairBundle = useCallback(async () => {
    if (!pairBundleJson) return;
    try {
      if (!navigator.clipboard?.writeText) {
        setPairDetailsOpen(true);
        return;
      }
      await navigator.clipboard.writeText(pairBundleJson);
      setCopiedPair(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedPair(false);
      }, 3500);
    } catch {
      setPairDetailsOpen(true);
    }
  }, [pairBundleJson]);

  const savedOrigins = useMemo(() => new Set(siteStates.map((item) => item.origin)), [siteStates]);
  const showOuterUrlLauncher = !(
    subTab === 'sessions' &&
    activeSession &&
    activeSession.state === 'user_takeover' &&
    activeSession.provider !== 'extension-tab'
  );
  const containerClass = docked ? 'space-y-3' : 'mx-auto max-w-[1040px] space-y-3';
  const grants = bridgeStatus?.grants ?? [];
  const tokens = bridgeStatus?.tokens ?? [];
  const pairTail = pairResult ? pairResult.token.slice(-6) : '';

  return (
    <div
      className="workspace-shell"
      data-docked={docked ? 'true' : 'false'}
      data-testid="browser-workspace"
    >
      <section
        aria-label={bw.title}
        className="workspace-surface ailora-scroll"
        data-docked={docked ? 'true' : 'false'}
        data-scrolled={scrolled ? 'true' : 'false'}
        onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 8)}
      >
        <div className={containerClass}>
          {/* Workspace header + quick URL launcher */}
          <header className="space-y-3">
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <h1 className="ailora-serif text-xl font-medium m-0">{bw.title}</h1>
                <button
                  type="button"
                  onClick={() => void handleRefresh()}
                  aria-label={bw.reloadLabel}
                  className="ailora-hit inline-flex items-center justify-center rounded-xl p-2 border-0 cursor-pointer shrink-0"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  <RefreshCw
                    size={16}
                    aria-hidden="true"
                    className={refreshing ? 'animate-spin' : undefined}
                  />
                </button>
              </div>
              <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                {bw.subtitle}
              </p>
            </div>

            {showOuterUrlLauncher ? (
              <form
                onSubmit={handleOpenSubmit}
                className="flex items-center gap-2 rounded-2xl p-2"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                  boxShadow: 'var(--ailora-shadow-soft)',
                }}
              >
                <Globe
                  size={17}
                  aria-hidden="true"
                  className="ml-1.5 shrink-0"
                  style={{ color: 'var(--ailora-text-muted)' }}
                />
                <label htmlFor={urlLauncherId} className="sr-only">
                  {bw.urlPlaceholder}
                </label>
                <input
                  id={urlLauncherId}
                  type="text"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder={bw.urlPlaceholder}
                  className="flex-1 min-w-0 min-h-[44px] border-0 bg-transparent px-1.5 py-2 text-sm"
                  style={{ color: 'var(--ailora-text-primary)' }}
                />
                <button
                  type="submit"
                  disabled={!urlInput.trim() || openingUrl}
                  className="ailora-hit rounded-xl px-3.5 py-2 text-xs sm:text-sm font-medium border-0 cursor-pointer disabled:cursor-not-allowed inline-flex items-center gap-1.5 shrink-0"
                  style={{
                    background:
                      !urlInput.trim() || openingUrl
                        ? 'var(--ailora-surface-subtle)'
                        : 'var(--ailora-accent-seal)',
                    color:
                      !urlInput.trim() || openingUrl
                        ? 'var(--ailora-text-muted)'
                        : 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  <Plus size={15} aria-hidden="true" />
                  <span>{openingUrl ? bw.openingUrl : bw.openUrlBtn}</span>
                </button>
              </form>
            ) : null}

            {/* Clean segmented switcher: Sessions / Saved logins / Local Chrome */}
            <div
              role="tablist"
              aria-label={bw.title}
              className="inline-flex flex-wrap items-center gap-1 rounded-2xl p-1"
              style={{
                background: 'var(--ailora-surface-subtle)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            >
              {(
                [
                  [
                    'sessions',
                    bw.tabSessions,
                    sortedSessions.filter((s) => s.state !== 'closed').length,
                  ],
                  ['logins', bw.tabLogins, siteStates.length],
                  ['local', bw.tabLocalChrome, grants.filter((g) => g.connected).length],
                ] as const
              ).map(([key, label, count], idx, allTabs) => {
                const selected = subTab === key;
                return (
                  <button
                    key={key}
                    ref={(node) => {
                      tabButtonRefs.current[key] = node;
                    }}
                    id={`${tabsBaseId}-tab-${key}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`${tabsBaseId}-panel-${key}`}
                    tabIndex={selected ? 0 : -1}
                    data-testid={`browser-subtab-${key}`}
                    onClick={() => setSubTab(key)}
                    onKeyDown={(e) => {
                      let nextIdx: number | null = null;
                      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % allTabs.length;
                      else if (e.key === 'ArrowLeft')
                        nextIdx = (idx - 1 + allTabs.length) % allTabs.length;
                      else if (e.key === 'Home') nextIdx = 0;
                      else if (e.key === 'End') nextIdx = allTabs.length - 1;
                      if (nextIdx === null) return;
                      e.preventDefault();
                      const nextKey = allTabs[nextIdx]![0];
                      setSubTab(nextKey);
                      tabButtonRefs.current[nextKey]?.focus();
                    }}
                    className="ailora-hit rounded-xl px-3 py-1.5 text-xs font-medium border-0 cursor-pointer inline-flex items-center gap-1.5"
                    style={{
                      background: selected ? 'var(--ailora-surface-elevated)' : 'transparent',
                      color: selected
                        ? 'var(--ailora-text-primary)'
                        : 'var(--ailora-text-secondary)',
                      boxShadow: selected ? 'var(--ailora-shadow-soft)' : 'none',
                    }}
                  >
                    <span>{label}</span>
                    {count > 0 ? (
                      <span
                        className="rounded-full px-1.5 py-0.5 text-xs"
                        style={{
                          background: selected
                            ? 'var(--ailora-surface-subtle)'
                            : 'color-mix(in srgb, var(--ailora-text-primary) 8%, transparent)',
                          color: 'var(--ailora-text-secondary)',
                        }}
                      >
                        {count}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </header>

          {/* Sub-tab 1: Live Sessions & Stage */}
          {subTab === 'sessions' ? (
            <div
              role="tabpanel"
              id={`${tabsBaseId}-panel-sessions`}
              aria-labelledby={`${tabsBaseId}-tab-sessions`}
            >
              {activeSession ? (
                <div className="grid grid-cols-1 lg:grid-cols-[232px_minmax(0,1fr)] gap-3 items-start">
                  <aside
                    aria-label={bw.tabSessions}
                    className={`${sortedSessions.length <= 1 ? 'hidden lg:block ' : ''}rounded-2xl p-2 space-y-1`}
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    {sortedSessions.map((session) => {
                      const selected = session.id === activeSession.id;
                      return (
                        <button
                          key={session.id}
                          type="button"
                          aria-current={selected ? 'true' : undefined}
                          onClick={() => onSelectSession(session.id)}
                          className="ailora-hit w-full text-left rounded-xl px-3 py-2 border-0 cursor-pointer flex items-start gap-2.5"
                          style={{
                            background: selected ? 'var(--ailora-surface-subtle)' : 'transparent',
                            color: 'var(--ailora-text-primary)',
                          }}
                        >
                          <span
                            className="mt-0.5 shrink-0"
                            style={{
                              color:
                                session.state === 'user_takeover' || session.state === 'paused'
                                  ? 'var(--ailora-accent-seal)'
                                  : session.state === 'closed'
                                    ? 'var(--ailora-text-muted)'
                                    : 'var(--ailora-accent-sage)',
                            }}
                          >
                            <Globe size={16} aria-hidden="true" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium">
                              {session.title || session.site || bw.title}
                            </span>
                            <span
                              className="block truncate text-xs mt-0.5"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {sessionStatePill(session, copy)} ·{' '}
                              {session.provider === 'extension-tab'
                                ? bw.providerLocalChrome
                                : bw.providerCloud}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </aside>

                  <div className="min-w-0">
                    <BrowserLiveStage
                      session={activeSession}
                      copy={copy}
                      busy={busy}
                      savingLogin={savingLogin}
                      savedOrigins={savedOrigins}
                      onAction={(sid, action, options) => {
                        void onSessionAction(sid, action, options);
                      }}
                      onSaveLogin={(sid) => {
                        void handleSaveLogin(sid);
                      }}
                    />
                  </div>
                </div>
              ) : (
                <div
                  data-testid="browser-workspace-empty"
                  className="rounded-3xl px-6 py-12 text-center space-y-3"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div
                    className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-2xl"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-accent-seal)',
                    }}
                  >
                    <Globe size={24} aria-hidden="true" />
                  </div>
                  <h2 className="ailora-serif text-lg font-medium m-0">{bw.emptyTitle}</h2>
                  <p
                    className="mx-auto max-w-[460px] text-sm m-0"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    {bw.emptyBody}
                  </p>
                </div>
              )}
            </div>
          ) : null}

          {/* Sub-tab 2: Vault-Encrypted Site Logins (ADR-0065 / ADR-0104) */}
          {subTab === 'logins' ? (
            <div
              role="tabpanel"
              id={`${tabsBaseId}-panel-logins`}
              aria-labelledby={`${tabsBaseId}-tab-logins`}
              data-testid="browser-site-states-panel"
              className="rounded-3xl p-5 space-y-4"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            >
              <div className="space-y-1">
                <h2 className="ailora-serif text-lg font-medium m-0">{bw.loginsHeading}</h2>
                <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                  {bw.loginsDesc}
                </p>
              </div>
              {siteStates.length === 0 ? (
                <p className="m-0 text-sm py-4" style={{ color: 'var(--ailora-text-muted)' }}>
                  {bw.loginsEmpty}
                </p>
              ) : (
                <ul className="list-none m-0 p-0 space-y-2">
                  {siteStates.map((item) => (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        border: '1px solid var(--ailora-border-subtle)',
                      }}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <KeyRound
                            size={15}
                            aria-hidden="true"
                            style={{ color: 'var(--ailora-accent-sage)' }}
                          />
                          <span className="text-sm font-medium truncate">{item.site_label}</span>
                        </div>
                        <div
                          className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          <span className="truncate max-w-full">{item.origin}</span>
                          <span aria-hidden="true">·</span>
                          <span>{bw.loginsCookieCount(item.cookie_count)}</span>
                          {(() => {
                            const formatted = formatExpiryDate(item.expires_at, locale);
                            return formatted ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{bw.loginsExpiresAt(formatted)}</span>
                              </>
                            ) : null;
                          })()}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          aria-label={`${bw.loginsOpenBtn}: ${item.site_label}`}
                          disabled={pendingIds.has(`open:${item.id}`)}
                          onClick={() => {
                            void runPending(`open:${item.id}`, async () => {
                              const res = await onOpenUrl(item.origin);
                              if (res !== false) setSubTab('sessions');
                            });
                          }}
                          className="ailora-hit rounded-xl px-3.5 py-2 text-xs font-medium border-0 cursor-pointer disabled:opacity-45"
                          style={{
                            background: 'var(--ailora-surface-elevated)',
                            color: 'var(--ailora-text-primary)',
                          }}
                        >
                          {bw.loginsOpenBtn}
                        </button>
                        <button
                          type="button"
                          aria-label={`${bw.loginsForgetBtn}: ${item.site_label}`}
                          disabled={pendingIds.has(`del:${item.id}`)}
                          onClick={() => {
                            void runPending(`del:${item.id}`, async () => {
                              await onDeleteSiteState(item.id).catch(() => undefined);
                            });
                          }}
                          className="ailora-hit rounded-xl px-3 py-2 text-xs border-0 cursor-pointer disabled:opacity-45 inline-flex items-center gap-1"
                          style={{
                            background: 'transparent',
                            color: 'var(--ailora-accent-seal)',
                          }}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          <span>{bw.loginsForgetBtn}</span>
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {/* Sub-tab 3: Local Native Chrome Extension Bridge (Step 4) */}
          {subTab === 'local' ? (
            <div
              role="tabpanel"
              id={`${tabsBaseId}-panel-local`}
              aria-labelledby={`${tabsBaseId}-tab-local`}
              data-testid="browser-local-chrome-panel"
              className="rounded-3xl p-5 space-y-5"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1 max-w-[600px]">
                  <h2 className="ailora-serif text-lg font-medium m-0">{bw.localChromeHeading}</h2>
                  <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                    {bw.localChromeDesc}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={pairBusy}
                  onClick={() => void handleGeneratePair()}
                  className="ailora-hit rounded-xl px-4 py-2 text-xs font-medium border-0 cursor-pointer inline-flex items-center gap-1.5 shrink-0"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  <Link2 size={15} aria-hidden="true" />
                  <span>{bw.generatePairBtn}</span>
                </button>
              </div>

              {pairResult ? (
                <div
                  data-testid="browser-pair-bundle-card"
                  className="rounded-2xl p-4 space-y-2.5"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    border: '1px solid var(--ailora-border-strong)',
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium">{bw.pairCodeReady}</span>
                    <button
                      type="button"
                      onClick={() => void handleCopyPairBundle()}
                      className="ailora-hit rounded-xl px-3.5 py-2 text-xs font-medium border-0 cursor-pointer inline-flex items-center gap-1.5"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {copiedPair ? (
                        <Check size={14} aria-hidden="true" />
                      ) : (
                        <Copy size={14} aria-hidden="true" />
                      )}
                      <span>{copiedPair ? bw.copiedPairBundle : bw.copyPairBundleBtn}</span>
                    </button>
                  </div>
                  <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                    {bw.pairCodeMasked(pairTail)}
                  </p>
                  <details
                    className="text-xs"
                    open={pairDetailsOpen}
                    onToggle={(e) => setPairDetailsOpen(e.currentTarget.open)}
                  >
                    <summary
                      className="inline-flex items-center gap-1.5 min-h-[44px] cursor-pointer select-none py-1"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      <ChevronRight
                        size={14}
                        aria-hidden="true"
                        className={
                          pairDetailsOpen
                            ? 'rotate-90 transition-transform shrink-0'
                            : 'transition-transform shrink-0'
                        }
                      />
                      <span>{bw.pairRawDetailsLabel}</span>
                    </summary>
                    <div
                      className="mt-1.5 rounded-xl px-3 py-2 text-xs font-mono break-all select-all"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {pairBundleJson}
                    </div>
                  </details>
                </div>
              ) : null}

              <div
                className="rounded-2xl p-4 space-y-1.5 text-xs"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                <div className="font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
                  {bw.pairStepsTitle}
                </div>
                <p className="m-0">{bw.pairStep1}</p>
                <p className="m-0">{bw.pairStep2}</p>
                <p className="m-0">{bw.pairStep3}</p>
              </div>

              {/* Active paired tokens */}
              {tokens.length > 0 ? (
                <div className="space-y-2">
                  <ul className="list-none m-0 p-0 space-y-2">
                    {tokens.map((tok) => (
                      <li
                        key={tok.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2.5 text-xs"
                        style={{
                          background: 'var(--ailora-surface-subtle)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-medium truncate">{tok.label}</span>
                          <span
                            className="rounded-full px-2 py-0.5 text-xs"
                            style={{
                              background: tok.connected
                                ? 'color-mix(in srgb, var(--ailora-accent-sage) 16%, transparent)'
                                : 'var(--ailora-surface-elevated)',
                              color: tok.connected
                                ? 'var(--ailora-accent-sage)'
                                : 'var(--ailora-text-muted)',
                            }}
                          >
                            {tok.connected ? bw.connectedBadge : bw.offlineBadge}
                          </span>
                        </div>
                        <button
                          type="button"
                          aria-label={`${tok.connected ? bw.revokeTokenBtn : bw.revokeOfflineTokenBtn}: ${tok.label}`}
                          disabled={pendingIds.has(`rev:${tok.id}`)}
                          onClick={() => {
                            void runPending(`rev:${tok.id}`, async () => {
                              const res = await onRevokeBridgeToken(tok.id).catch(() => false);
                              if (res !== false && pairResultIdRef.current === tok.id) {
                                setPairResult(null);
                                setCopiedPair(false);
                                setPairDetailsOpen(false);
                              }
                            });
                          }}
                          className="ailora-hit rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer disabled:opacity-45"
                          style={{
                            background: 'transparent',
                            color: 'var(--ailora-accent-seal)',
                          }}
                        >
                          {tok.connected ? bw.revokeTokenBtn : bw.revokeOfflineTokenBtn}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {/* Granted tabs */}
              <div className="space-y-2">
                <h3 className="text-sm font-medium m-0">{bw.grantedTabsHeading}</h3>
                {grants.length === 0 ? (
                  <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                    {bw.grantedTabsEmpty}
                  </p>
                ) : (
                  <ul className="list-none m-0 p-0 space-y-2">
                    {grants.map((grant) => (
                      <li
                        key={grant.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3"
                        style={{
                          background: 'var(--ailora-surface-subtle)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-sm font-medium truncate">
                            {grant.title || grant.origin}
                          </div>
                          <div
                            className="text-xs truncate"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {grant.origin} · {grant.connected ? bw.connectedBadge : bw.offlineBadge}
                          </div>
                        </div>
                        {grant.connected ? (
                          <button
                            type="button"
                            aria-label={`${bw.openExtensionTabBtn}: ${grant.title || grant.origin}`}
                            disabled={pendingIds.has(`ext:${grant.tab_id}`)}
                            onClick={() => {
                              void runPending(`ext:${grant.tab_id}`, async () => {
                                const res = await onOpenExtensionTab(grant.tab_id);
                                if (res !== false) setSubTab('sessions');
                              });
                            }}
                            className="ailora-hit rounded-xl px-3.5 py-2 text-xs font-medium border-0 cursor-pointer disabled:opacity-45"
                            style={{
                              background: 'var(--ailora-surface-elevated)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            {bw.openExtensionTabBtn}
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </section>
      <div className="workspace-top-scrim" aria-hidden="true" />
    </div>
  );
}
