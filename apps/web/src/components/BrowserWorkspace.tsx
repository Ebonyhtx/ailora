import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  Download,
  Globe,
  KeyRound,
  Link2,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { ailoraApi } from '../lib/api.js';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  BrowserBridgePairResponse,
  BrowserBridgeStatusPayload,
  BrowserSessionRecord,
  BrowserSiteStateRecord,
  LocaleCode,
  RequestEntry,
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
  readonly pendingBrowserRequests?: readonly RequestEntry[] | undefined;
  readonly busy: boolean;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onOpenUrl: (url: string) => Promise<boolean | void>;
  readonly onOpenExtensionTab?: ((tabId: string) => Promise<boolean | void>) | undefined;
  readonly onUseExtensionTabInChat?:
    | ((grant: {
        readonly tab_id: string;
        readonly origin: string;
        readonly title: string;
      }) => void)
    | undefined;
  readonly onJumpToRequest?: ((threadId: string, messageId: string) => void) | undefined;
  readonly onSessionAction: (
    sessionId: string,
    action: 'takeover' | 'handback' | 'stop',
    options?: { readonly remember_login?: boolean | undefined },
  ) => Promise<void>;
  readonly onSaveLogin: (sessionId: string) => Promise<void>;
  readonly onDeleteSiteState: (id: string) => Promise<void>;
  readonly onCreateBridgePair: () => Promise<BrowserBridgePairResponse | null>;
  readonly onRevokeBridgeToken: (id: string) => Promise<boolean | void>;
  readonly onDownloadExtension?: (() => Promise<void>) | undefined;
  readonly onRefresh: () => Promise<void>;
  readonly onRefreshBridge?: (() => Promise<void>) | undefined;
}

type BrowserSubTab = 'sessions' | 'logins' | 'local';

function formatExpiryDate(iso: string | null | undefined, locale: string): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(ts));
}

function buildBridgeWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/browser-bridge`;
}

function sessionStatusColor(session: BrowserSessionRecord): string {
  if (session.state === 'user_takeover') return 'var(--ailora-accent-seal)';
  if (session.state === 'paused') return 'var(--ailora-accent-amber)';
  if (session.state === 'closed') return 'var(--ailora-text-muted)';
  return 'var(--ailora-accent-sage)';
}

export function BrowserWorkspace({
  copy,
  locale,
  docked,
  sessions,
  selectedSessionId,
  siteStates,
  bridgeStatus,
  pendingBrowserRequests,
  busy,
  onSelectSession,
  onOpenUrl,
  onOpenExtensionTab,
  onUseExtensionTabInChat,
  onJumpToRequest,
  onSessionAction,
  onSaveLogin,
  onDeleteSiteState,
  onCreateBridgePair,
  onRevokeBridgeToken,
  onDownloadExtension,
  onRefresh,
  onRefreshBridge,
}: BrowserWorkspaceProps) {
  const bw = copy.browserWorkspace;
  const urlLauncherId = useId();
  const tabsBaseId = useId();
  const [subTab, setSubTab] = useState<BrowserSubTab>('sessions');
  const [newTabMode, setNewTabMode] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [openingUrl, setOpeningUrl] = useState(false);
  const [savingLogin, setSavingLogin] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [pairBusy, setPairBusy] = useState(false);
  const [downloadingExtension, setDownloadingExtension] = useState(false);
  const [extensionDownloadError, setExtensionDownloadError] = useState<string | null>(null);
  const [pairResult, setPairResult] = useState<BrowserBridgePairResponse | null>(null);
  const [copiedPair, setCopiedPair] = useState(false);
  const [pairDetailsOpen, setPairDetailsOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pairResultIdRef = useRef<string | null>(null);
  const prevSelectedSessionIdRef = useRef<string | null>(selectedSessionId);
  const tabButtonRefs = useRef<Record<BrowserSubTab, HTMLButtonElement | null>>({
    sessions: null,
    logins: null,
    local: null,
  });

  useEffect(() => {
    pairResultIdRef.current = pairResult?.id ?? null;
  }, [pairResult]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  // Refresh bridge grants/tokens whenever the user switches to Local Chrome tab.
  useEffect(() => {
    if (subTab !== 'local') return;
    void (onRefreshBridge ?? onRefresh)();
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

  const openSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.state !== 'closed')
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)),
    [sessions],
  );

  const recentClosedSessions = useMemo(() => {
    const seen = new Set<string>();
    const out: BrowserSessionRecord[] = [];
    const sortedClosed = sessions
      .filter((s) => s.state === 'closed' && s.url && s.url !== 'about:blank')
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    for (const s of sortedClosed) {
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      out.push(s);
      if (out.length >= 4) break;
    }
    return out;
  }, [sessions]);

  const activeOpenSession = useMemo(() => {
    if (openSessions.length === 0) return null;
    if (selectedSessionId) {
      const found = openSessions.find((s) => s.id === selectedSessionId);
      if (found) return found;
    }
    return openSessions[0] ?? null;
  }, [openSessions, selectedSessionId]);

  useEffect(() => {
    const prevId = prevSelectedSessionIdRef.current;
    prevSelectedSessionIdRef.current = selectedSessionId;
    if (
      selectedSessionId &&
      selectedSessionId !== prevId &&
      openSessions.some((s) => s.id === selectedSessionId)
    ) {
      setNewTabMode(false);
      setSubTab('sessions');
    }
    if (activeOpenSession && activeOpenSession.id !== selectedSessionId) {
      // Record internal auto-sync so its echoed selectedSessionId prop does not hijack logins/local/Start Page.
      prevSelectedSessionIdRef.current = activeOpenSession.id;
      onSelectSession(activeOpenSession.id);
    }
    if (openSessions.length === 0) {
      setNewTabMode(false);
    }
  }, [activeOpenSession, onSelectSession, openSessions, selectedSessionId]);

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
          setNewTabMode(false);
          setSubTab('sessions');
        }
      } finally {
        setOpeningUrl(false);
      }
    },
    [onOpenUrl, openingUrl, urlInput],
  );

  const handleQuickOpenUrl = useCallback(
    async (url: string, key: string) => {
      await runPending(key, async () => {
        const res = await onOpenUrl(url);
        if (res !== false) {
          setNewTabMode(false);
          setSubTab('sessions');
        }
      });
    },
    [onOpenUrl, runPending],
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

  const handleDownloadExtension = useCallback(async () => {
    setDownloadingExtension(true);
    setExtensionDownloadError(null);
    try {
      if (onDownloadExtension) {
        await onDownloadExtension();
        return;
      }
      const { blob, filename } = await ailoraApi.downloadBrowserExtensionZip();
      const objectUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        setTimeout(() => {
          if (typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(objectUrl);
          }
        }, 1000);
      }
    } catch {
      setExtensionDownloadError(bw.downloadExtensionFailed);
    } finally {
      setDownloadingExtension(false);
    }
  }, [bw.downloadExtensionFailed, onDownloadExtension]);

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
  const grants = bridgeStatus?.grants ?? [];
  const tokens = bridgeStatus?.tokens ?? [];
  const connectedGrants = useMemo(() => grants.filter((g) => g.connected), [grants]);
  const pendingRequests = useMemo(
    () => (pendingBrowserRequests ?? []).filter((req) => req.status === 'pending'),
    [pendingBrowserRequests],
  );
  const handleActivateGrantedTab = useCallback(
    (grant: { readonly tab_id: string; readonly origin: string; readonly title: string }) => {
      const existing = openSessions.find(
        (s) => s.provider === 'extension-tab' && s.tab_id === grant.tab_id,
      );
      if (existing) {
        onSelectSession(existing.id);
        setNewTabMode(false);
        setSubTab('sessions');
        return;
      }
      if (onUseExtensionTabInChat) {
        onUseExtensionTabInChat(grant);
        return;
      }
      if (onOpenExtensionTab) {
        void runPending(`ext:${grant.tab_id}`, async () => {
          const res = await onOpenExtensionTab(grant.tab_id);
          if (res !== false) {
            setNewTabMode(false);
            setSubTab('sessions');
          }
        });
      }
    },
    [onOpenExtensionTab, onSelectSession, onUseExtensionTabInChat, openSessions, runPending],
  );
  const pairTail = pairResult ? pairResult.token.slice(-6) : '';
  const showStartPage = !activeOpenSession || newTabMode;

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
        <div className="browser-workspace-shell" data-docked={docked ? 'true' : 'false'}>
          <div className="browser-window-frame">
            {/* Unified browser window top bar: session tabs on left + utility views & refresh on right */}
            <header className="browser-window-top">
              <div className="browser-session-tabs" aria-label={bw.tabSessions}>
                {openSessions.length > 0 ? (
                  openSessions.map((session) => {
                    const isSelected =
                      subTab === 'sessions' && !newTabMode && activeOpenSession?.id === session.id;
                    const label = session.title || session.site || bw.title;
                    const providerLabel =
                      session.provider === 'extension-tab'
                        ? bw.providerLocalChrome
                        : bw.providerCloud;
                    return (
                      <div
                        key={session.id}
                        className="browser-tab-chip"
                        data-active={isSelected ? 'true' : 'false'}
                      >
                        <button
                          type="button"
                          aria-current={isSelected ? 'true' : undefined}
                          aria-label={`${label} · ${providerLabel}`}
                          onClick={() => {
                            setSubTab('sessions');
                            setNewTabMode(false);
                            onSelectSession(session.id);
                          }}
                          className="min-h-[44px] min-w-0 flex-1 inline-flex items-center gap-2 border-0 bg-transparent p-0 text-left text-xs font-medium cursor-pointer"
                          style={{ color: 'inherit' }}
                        >
                          <span
                            aria-hidden="true"
                            className="inline-block h-2 w-2 rounded-full shrink-0"
                            style={{ background: sessionStatusColor(session) }}
                          />
                          <span className="truncate">{label}</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`${bw.closeTabLabel}: ${label}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void onSessionAction(session.id, 'stop');
                          }}
                          className="ailora-hit inline-flex items-center justify-center rounded-md border-0 bg-transparent p-1 cursor-pointer shrink-0 disabled:opacity-40"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })
                ) : (
                  <button
                    type="button"
                    onClick={() => setSubTab('sessions')}
                    className="browser-tab-chip cursor-pointer"
                    data-active={subTab === 'sessions' ? 'true' : 'false'}
                  >
                    <Globe
                      size={14}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    />
                    <span className="font-medium truncate">{bw.startPageTab}</span>
                  </button>
                )}

                {openSessions.length > 0 ? (
                  <button
                    type="button"
                    aria-label={bw.newSessionLabel}
                    title={bw.newSessionLabel}
                    aria-pressed={subTab === 'sessions' && newTabMode}
                    onClick={() => {
                      setSubTab('sessions');
                      setNewTabMode((prev) => (subTab === 'sessions' ? !prev : true));
                    }}
                    className="ailora-hit inline-flex items-center justify-center rounded-xl border-0 p-2 cursor-pointer shrink-0"
                    style={{
                      background:
                        subTab === 'sessions' && newTabMode
                          ? 'var(--ailora-surface-elevated)'
                          : 'transparent',
                      color:
                        subTab === 'sessions' && newTabMode
                          ? 'var(--ailora-text-primary)'
                          : 'var(--ailora-text-secondary)',
                    }}
                  >
                    <Plus size={15} aria-hidden="true" />
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => void handleRefresh()}
                  aria-label={bw.reloadLabel}
                  title={bw.reloadLabel}
                  className="ailora-hit ml-auto sm:hidden inline-flex items-center justify-center rounded-full p-2 border-0 bg-transparent cursor-pointer shrink-0"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  <RefreshCw
                    size={15}
                    aria-hidden="true"
                    className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined}
                  />
                </button>
              </div>

              {/* Compact right utility switcher: Sessions / Saved logins / Local Chrome + desktop Refresh */}
              <div className="browser-window-utility flex items-center gap-1.5 min-w-0 max-w-full">
                <div
                  role="tablist"
                  aria-label={bw.title}
                  className="browser-utility-tablist inline-flex items-center gap-0.5 sm:gap-1 rounded-full p-1 max-w-full overflow-x-auto"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  {(
                    [
                      ['sessions', bw.tabSessions, openSessions.length],
                      ['logins', bw.tabLogins, siteStates.length],
                      ['local', bw.tabLocalChrome, connectedGrants.length],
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
                        className="ailora-hit rounded-full px-2.5 sm:px-3 py-1.5 text-xs font-medium border-0 cursor-pointer inline-flex items-center gap-1.5 shrink-0"
                        style={{
                          background: selected ? 'var(--ailora-surface-elevated)' : 'transparent',
                          color: selected
                            ? 'var(--ailora-text-primary)'
                            : 'var(--ailora-text-secondary)',
                          boxShadow: selected ? 'var(--ailora-shadow-soft)' : 'none',
                        }}
                      >
                        {key === 'local' ? (
                          <span
                            aria-hidden="true"
                            className="inline-block h-1.5 w-1.5 rounded-full shrink-0"
                            style={{
                              background:
                                connectedGrants.length > 0 || tokens.some((t) => t.connected)
                                  ? 'var(--ailora-accent-sage)'
                                  : 'var(--ailora-text-muted)',
                            }}
                          />
                        ) : null}
                        <span>{label}</span>
                        {count > 0 ? (
                          <span
                            className="rounded-full px-1.5 py-0.5 text-xs tabular-nums"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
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

                <button
                  type="button"
                  onClick={() => void handleRefresh()}
                  aria-label={bw.reloadLabel}
                  title={bw.reloadLabel}
                  className="ailora-hit hidden sm:inline-flex items-center justify-center rounded-full p-2 border-0 bg-transparent cursor-pointer shrink-0"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  <RefreshCw
                    size={15}
                    aria-hidden="true"
                    className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined}
                  />
                </button>
              </div>
            </header>

            {pendingRequests.length > 0 && onJumpToRequest ? (
              <div
                data-testid="browser-pending-approvals-bar"
                role="status"
                className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5 px-4 py-2.5 text-xs"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  borderBottom: '1px solid var(--ailora-border-subtle)',
                }}
              >
                <div className="min-w-0 flex-1 flex items-start sm:items-center gap-2">
                  <ShieldAlert
                    size={15}
                    aria-hidden="true"
                    className="shrink-0 mt-0.5 sm:mt-0"
                    style={{ color: 'var(--ailora-accent-seal)' }}
                  />
                  <div className="min-w-0 flex-1 flex flex-col sm:flex-row sm:items-center sm:gap-1.5">
                    <span
                      className="font-medium shrink-0"
                      style={{ color: 'var(--ailora-text-primary)' }}
                    >
                      {bw.pendingApprovalsBanner(pendingRequests.length)}
                    </span>
                    {pendingRequests[0]?.action_summary || pendingRequests[0]?.title ? (
                      <>
                        <span
                          aria-hidden="true"
                          className="hidden sm:inline shrink-0"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          ·
                        </span>
                        <span
                          className="block min-w-0 truncate"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {pendingRequests[0].action_summary || pendingRequests[0].title}
                        </span>
                      </>
                    ) : null}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="browser-jump-approvals-btn"
                  onClick={() => {
                    const first = pendingRequests[0];
                    if (first) onJumpToRequest(first.thread_id, first.message_id);
                  }}
                  className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium border-0 cursor-pointer shrink-0"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  <span>{bw.jumpToApprovalsBtn}</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              </div>
            ) : null}

            {/* Panel 1: Live Browser Stage OR Clean Start Page */}
            {subTab === 'sessions' ? (
              <div
                role="tabpanel"
                id={`${tabsBaseId}-panel-sessions`}
                aria-labelledby={`${tabsBaseId}-tab-sessions`}
                className="flex flex-col flex-1 min-h-0"
              >
                {!showStartPage && activeOpenSession ? (
                  <BrowserLiveStage
                    session={activeOpenSession}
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
                ) : (
                  <div
                    data-testid="browser-workspace-empty"
                    className="browser-start-page ailora-scroll"
                  >
                    <div className="my-auto w-full max-w-[600px] space-y-6 text-center">
                      <div className="space-y-2">
                        <div
                          className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-2xl"
                          style={{
                            background: 'var(--ailora-surface-elevated)',
                            border: '1px solid var(--ailora-border-subtle)',
                            boxShadow: 'var(--ailora-shadow-soft)',
                            color: 'var(--ailora-text-primary)',
                          }}
                        >
                          <Globe size={22} aria-hidden="true" />
                        </div>
                        <h1 className="ailora-serif text-xl font-medium m-0">{bw.emptyTitle}</h1>
                        <p
                          className="m-0 text-xs leading-relaxed max-w-[460px] mx-auto"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {bw.emptyBody}
                        </p>
                      </div>

                      <form
                        onSubmit={handleOpenSubmit}
                        className="flex items-center gap-2 rounded-full p-1.5 pl-4"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-strong)',
                          boxShadow: 'var(--ailora-shadow-soft)',
                        }}
                      >
                        <Globe
                          size={16}
                          aria-hidden="true"
                          className="shrink-0"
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
                          className="flex-1 min-w-0 min-h-[44px] border-0 bg-transparent px-1.5 py-2 text-sm outline-none"
                          style={{ color: 'var(--ailora-text-primary)' }}
                        />
                        <button
                          type="submit"
                          disabled={!urlInput.trim() || openingUrl}
                          className="ailora-hit rounded-full px-4 py-2 text-xs sm:text-sm font-medium border-0 cursor-pointer disabled:cursor-not-allowed inline-flex items-center gap-1.5 shrink-0"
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
                          <span>{openingUrl ? bw.openingUrl : bw.openUrlBtn}</span>
                          <ArrowUpRight size={15} aria-hidden="true" />
                        </button>
                      </form>

                      {/* Quick-launch saved login sites */}
                      {siteStates.length > 0 ? (
                        <div className="space-y-2.5 text-left pt-1">
                          <div
                            className="text-xs font-medium px-1"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {bw.quickLoginsTitle}
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {siteStates.slice(0, 6).map((item) => (
                              <button
                                key={item.id}
                                type="button"
                                disabled={pendingIds.has(`quick:${item.id}`)}
                                onClick={() =>
                                  void handleQuickOpenUrl(item.origin, `quick:${item.id}`)
                                }
                                className="ailora-hit inline-flex items-center gap-2 rounded-full px-3.5 py-2 text-xs font-medium border cursor-pointer disabled:opacity-45"
                                style={{
                                  background: 'var(--ailora-surface-elevated)',
                                  borderColor: 'var(--ailora-border-subtle)',
                                  color: 'var(--ailora-text-primary)',
                                }}
                              >
                                <KeyRound
                                  size={13}
                                  aria-hidden="true"
                                  style={{ color: 'var(--ailora-accent-sage)' }}
                                />
                                <span className="truncate max-w-[180px]">{item.site_label}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      {/* Quick-launch connected local Chrome tabs */}
                      {connectedGrants.length > 0 ? (
                        <div className="space-y-2.5 text-left">
                          <div
                            className="text-xs font-medium px-1"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {bw.quickLocalTabsTitle}
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {connectedGrants.slice(0, 4).map((grant) => (
                              <button
                                key={grant.id}
                                type="button"
                                disabled={pendingIds.has(`ext:${grant.tab_id}`)}
                                onClick={() => handleActivateGrantedTab(grant)}
                                className="ailora-hit inline-flex items-center gap-2 rounded-full px-3.5 py-2 text-xs font-medium border cursor-pointer disabled:opacity-45"
                                style={{
                                  background: 'var(--ailora-surface-elevated)',
                                  borderColor: 'var(--ailora-border-subtle)',
                                  color: 'var(--ailora-text-primary)',
                                }}
                              >
                                <Link2
                                  size={13}
                                  aria-hidden="true"
                                  style={{ color: 'var(--ailora-accent-sage)' }}
                                />
                                <span className="truncate max-w-[200px]">
                                  {grant.title || grant.origin}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      {/* Quiet recent closed history with 1-click reopen */}
                      {recentClosedSessions.length > 0 ? (
                        <div
                          className="space-y-2 text-left pt-3"
                          style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                        >
                          <div
                            className="text-xs font-medium px-1"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {bw.recentSessionsTitle}
                          </div>
                          <ul className="list-none m-0 p-0 space-y-1">
                            {recentClosedSessions.map((closed) => (
                              <li
                                key={closed.id}
                                className="flex items-center justify-between gap-3 rounded-xl px-2.5 py-1.5"
                              >
                                <div className="min-w-0 flex items-center gap-2">
                                  <Globe
                                    size={14}
                                    aria-hidden="true"
                                    className="shrink-0"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  />
                                  <span
                                    className="text-xs truncate"
                                    style={{ color: 'var(--ailora-text-secondary)' }}
                                  >
                                    {closed.title || closed.url}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  disabled={pendingIds.has(`reopen:${closed.id}`)}
                                  onClick={() =>
                                    void handleQuickOpenUrl(closed.url, `reopen:${closed.id}`)
                                  }
                                  className="ailora-hit inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs border-0 bg-transparent cursor-pointer shrink-0 disabled:opacity-45"
                                  style={{ color: 'var(--ailora-text-primary)' }}
                                >
                                  <RotateCw size={13} aria-hidden="true" />
                                  <span>{bw.reopenBtn}</span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
            ) : null}

            {/* Panel 2: Vault-Encrypted Site Logins */}
            {subTab === 'logins' ? (
              <div
                role="tabpanel"
                id={`${tabsBaseId}-panel-logins`}
                aria-labelledby={`${tabsBaseId}-tab-logins`}
                data-testid="browser-site-states-panel"
                className="flex-1 min-h-0 overflow-y-auto ailora-scroll p-6 sm:p-8"
              >
                <div className="mx-auto max-w-[760px] space-y-5">
                  <div className="space-y-1">
                    <h2 className="ailora-serif text-lg font-medium m-0">{bw.loginsHeading}</h2>
                    <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                      {bw.loginsDesc}
                    </p>
                  </div>
                  {siteStates.length === 0 ? (
                    <div
                      className="rounded-2xl px-6 py-10 text-center text-sm"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-muted)',
                      }}
                    >
                      {bw.loginsEmpty}
                    </div>
                  ) : (
                    <ul
                      className="list-none m-0 p-0 rounded-2xl overflow-hidden"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-subtle)',
                      }}
                    >
                      {siteStates.map((item, idx) => (
                        <li
                          key={item.id}
                          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                          style={
                            idx > 0
                              ? { borderTop: '1px solid var(--ailora-border-subtle)' }
                              : undefined
                          }
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex items-center gap-2">
                              <KeyRound
                                size={15}
                                aria-hidden="true"
                                style={{ color: 'var(--ailora-accent-sage)' }}
                              />
                              <span className="text-sm font-medium truncate">
                                {item.site_label}
                              </span>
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
                              onClick={() =>
                                void handleQuickOpenUrl(item.origin, `open:${item.id}`)
                              }
                              className="ailora-hit rounded-full px-3.5 py-2 text-xs font-medium border cursor-pointer disabled:opacity-45"
                              style={{
                                background: 'var(--ailora-surface-elevated)',
                                borderColor: 'var(--ailora-border-subtle)',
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
                              className="ailora-hit rounded-full px-3 py-2 text-xs border-0 bg-transparent cursor-pointer disabled:opacity-45 inline-flex items-center gap-1"
                              style={{ color: 'var(--ailora-accent-seal)' }}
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
              </div>
            ) : null}

            {/* Panel 3: Local Native Chrome Extension Bridge */}
            {subTab === 'local' ? (
              <div
                role="tabpanel"
                id={`${tabsBaseId}-panel-local`}
                aria-labelledby={`${tabsBaseId}-tab-local`}
                data-testid="browser-local-chrome-panel"
                className="flex-1 min-h-0 overflow-y-auto ailora-scroll p-6 sm:p-8"
              >
                <div className="mx-auto max-w-[760px] flex flex-col gap-6">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1.5 max-w-[560px] min-w-0">
                      <div className="flex items-center gap-2.5">
                        <img
                          src="/assets/brand/ailora-icon-256.png"
                          alt="Ailora"
                          width={34}
                          height={34}
                          className="rounded-xl object-cover shrink-0"
                          style={{ border: '1px solid var(--ailora-border-subtle)' }}
                        />
                        <h2 className="ailora-serif text-lg font-medium m-0">
                          {bw.localChromeHeading}
                        </h2>
                      </div>
                      <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                        {bw.localChromeDesc}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        data-testid="browser-download-extension"
                        disabled={downloadingExtension}
                        onClick={() => void handleDownloadExtension()}
                        className="ailora-hit rounded-full px-3.5 py-2 text-xs font-medium border cursor-pointer inline-flex items-center gap-1.5 shrink-0"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          borderColor: 'var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <Download size={15} aria-hidden="true" />
                        <span>
                          {downloadingExtension ? bw.downloadingExtension : bw.downloadExtensionBtn}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={pairBusy}
                        onClick={() => void handleGeneratePair()}
                        className="ailora-hit rounded-full px-4 py-2 text-xs font-medium border-0 cursor-pointer inline-flex items-center gap-1.5 shrink-0"
                        style={{
                          background: 'var(--ailora-accent-seal)',
                          color: 'var(--ailora-accent-seal-ink)',
                        }}
                      >
                        <Link2 size={15} aria-hidden="true" />
                        <span>{bw.generatePairBtn}</span>
                      </button>
                    </div>
                  </div>

                  {extensionDownloadError ? (
                    <div
                      role="alert"
                      className="rounded-xl px-3.5 py-2.5 text-xs"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-accent-seal)',
                        color: 'var(--ailora-accent-seal)',
                      }}
                    >
                      {extensionDownloadError}
                    </div>
                  ) : null}

                  {pairResult ? (
                    <div
                      data-testid="browser-pair-bundle-card"
                      className="rounded-2xl p-4 space-y-2.5"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-strong)',
                      }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium">{bw.pairCodeReady}</span>
                        <button
                          type="button"
                          onClick={() => void handleCopyPairBundle()}
                          className="ailora-hit rounded-full px-3.5 py-2 text-xs font-medium border cursor-pointer inline-flex items-center gap-1.5"
                          style={{
                            background: 'var(--ailora-surface-elevated)',
                            borderColor: 'var(--ailora-border-subtle)',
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

                  {tokens.some((tok) => tok.connected) || grants.length > 0 ? (
                    <div className="space-y-2.5">
                      <h3 className="text-sm font-medium m-0">{bw.grantedTabsHeading}</h3>
                      {grants.length === 0 ? (
                        <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                          {bw.grantedTabsEmpty}
                        </p>
                      ) : (
                        <ul
                          className="list-none m-0 p-0 rounded-2xl overflow-hidden"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            border: '1px solid var(--ailora-border-subtle)',
                          }}
                        >
                          {grants.map((grant, idx) => {
                            const hasActiveSession = openSessions.some(
                              (s) => s.provider === 'extension-tab' && s.tab_id === grant.tab_id,
                            );
                            const actionLabel = hasActiveSession
                              ? bw.viewActiveExtensionTabBtn
                              : bw.useExtensionTabInChatBtn;
                            return (
                              <li
                                key={grant.id}
                                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                                style={
                                  idx > 0
                                    ? { borderTop: '1px solid var(--ailora-border-subtle)' }
                                    : undefined
                                }
                              >
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <div className="text-sm font-medium truncate">
                                    {grant.title || grant.origin}
                                  </div>
                                  <div
                                    className="text-xs truncate"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    {grant.origin} ·{' '}
                                    {grant.connected ? bw.connectedBadge : bw.offlineBadge}
                                  </div>
                                </div>
                                {grant.connected ? (
                                  <button
                                    type="button"
                                    aria-label={`${actionLabel}: ${grant.title || grant.origin}`}
                                    disabled={pendingIds.has(`ext:${grant.tab_id}`)}
                                    onClick={() => handleActivateGrantedTab(grant)}
                                    className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-medium border cursor-pointer shrink-0 disabled:opacity-45"
                                    style={{
                                      background: 'var(--ailora-surface-elevated)',
                                      borderColor: 'var(--ailora-border-subtle)',
                                      color: 'var(--ailora-text-primary)',
                                    }}
                                  >
                                    {hasActiveSession ? (
                                      <ArrowUpRight size={13} aria-hidden="true" />
                                    ) : (
                                      <MessageSquare size={13} aria-hidden="true" />
                                    )}
                                    <span>{actionLabel}</span>
                                  </button>
                                ) : null}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  ) : null}

                  {tokens.length > 0 ? (
                    <ul
                      className="list-none m-0 p-0 rounded-2xl overflow-hidden"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-subtle)',
                      }}
                    >
                      {tokens.map((tok, idx) => (
                        <li
                          key={tok.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs"
                          style={
                            idx > 0
                              ? { borderTop: '1px solid var(--ailora-border-subtle)' }
                              : undefined
                          }
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-medium truncate">{tok.label}</span>
                            <span
                              className="rounded-full px-2 py-0.5 text-xs shrink-0"
                              style={{
                                background: tok.connected
                                  ? 'color-mix(in srgb, var(--ailora-accent-sage) 16%, transparent)'
                                  : 'var(--ailora-surface-subtle)',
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
                            className="ailora-hit rounded-full px-3 py-1.5 text-xs border-0 bg-transparent cursor-pointer shrink-0 disabled:opacity-45"
                            style={{ color: 'var(--ailora-accent-seal)' }}
                          >
                            {tok.connected ? bw.revokeTokenBtn : bw.revokeOfflineTokenBtn}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  <div
                    className="rounded-2xl p-4 space-y-2 text-xs"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    <div className="font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
                      {bw.pairStepsTitle}
                    </div>
                    <ol className="m-0 pl-0 list-none space-y-2 leading-relaxed">
                      <li className="pl-4 -indent-4">{bw.pairStep1}</li>
                      <li className="pl-4 -indent-4">{bw.pairStep2}</li>
                      <li className="pl-4 -indent-4">{bw.pairStep3}</li>
                    </ol>
                  </div>

                  {!tokens.some((tok) => tok.connected) && grants.length === 0 ? (
                    <div className="space-y-2.5">
                      <h3 className="text-sm font-medium m-0">{bw.grantedTabsHeading}</h3>
                      <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                        {bw.grantedTabsEmpty}
                      </p>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </section>
      <div className="workspace-top-scrim" aria-hidden="true" />
    </div>
  );
}
