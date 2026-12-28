import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  GitBranch,
  Inbox,
  ListChecks,
  Mail,
  Paperclip,
  RefreshCw,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  InboundEmailView,
  LocaleCode,
  MailboxPayload,
  OutboundEmailView,
} from '../lib/types.js';
import { formatLibraryBytes } from './collection-helpers.js';
import { DeskSkeleton } from './ui/DeskSkeleton.js';

export interface MailboxWorkspaceProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly docked: boolean;
  readonly mailbox: MailboxPayload | null;
  readonly loading: boolean;
  readonly error: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onOpenSettings: () => void;
  readonly onSetupInChat: () => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenInboundBranch: (inboundId: string) => Promise<void>;
  readonly onDeleteEmails?:
    ((kind: 'inbound' | 'outbound', ids: readonly string[]) => Promise<void>) | undefined;
}

type MailboxTab = 'inbox' | 'sent';

function formatMailTimestamp(iso: string, locale: LocaleCode, timezone: string): string {
  try {
    const dt = new Date(iso);
    if (!Number.isFinite(dt.getTime())) return '';
    return new Intl.DateTimeFormat(locale, {
      timeZone: timezone || undefined,
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(dt);
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

function formatAuthVerdict(verdict: string, m: CopyBundle['mailbox']): string {
  const v = verdict.toLowerCase();
  if (v === 'pass') return m.authPass;
  if (v === 'fail' || v === 'softfail' || v === 'permerror') return m.authFailed;
  if (v === 'none' || v === 'neutral') return m.authNone;
  return m.authUnknown;
}

function senderInitial(address: string): string {
  const cleaned = address.trim().replace(/^[^a-zA-Z0-9\u4e00-\u9fff]+/, '');
  return (cleaned[0] ?? 'M').toUpperCase();
}

export function MailboxWorkspace({
  copy,
  locale,
  timezone,
  docked,
  mailbox,
  loading,
  error,
  onRefresh,
  onOpenSettings,
  onSetupInChat,
  onOpenThread,
  onOpenInboundBranch,
  onDeleteEmails,
}: MailboxWorkspaceProps) {
  const m = copy.mailbox;
  const tabsBaseId = useId();
  const [tab, setTab] = useState<MailboxTab>('inbox');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [authDetailsOpen, setAuthDetailsOpen] = useState(false);
  const [manageMode, setManageMode] = useState(false);
  const [selectedBatchIds, setSelectedBatchIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [confirmSingleDeleteId, setConfirmSingleDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const tabButtonRefs = useRef<Record<MailboxTab, HTMLButtonElement | null>>({
    inbox: null,
    sent: null,
  });

  const accounts = useMemo(() => mailbox?.accounts ?? [], [mailbox?.accounts]);
  const inbound = useMemo(() => mailbox?.inbound ?? [], [mailbox?.inbound]);
  const outbound = useMemo(() => mailbox?.outbound ?? [], [mailbox?.outbound]);
  const activeAccount = useMemo(
    () => accounts.find((acc) => acc.inbound_enabled) ?? accounts[0] ?? null,
    [accounts],
  );
  const activeAddress = mailbox?.summary.active_address ?? activeAccount?.address ?? null;
  const isUnconfigured =
    mailbox !== null && accounts.length === 0 && inbound.length === 0 && outbound.length === 0;

  const activeList = tab === 'inbox' ? inbound : outbound;

  useEffect(() => {
    setAuthDetailsOpen(false);
    setActionError(null);
    setConfirmSingleDeleteId(null);
  }, [selectedId, tab]);

  useEffect(() => {
    setManageMode(false);
    setSelectedBatchIds(new Set());
    setConfirmBulkDelete(false);
  }, [tab]);

  useEffect(() => {
    if (activeList.length === 0) {
      setSelectedId(null);
      setMobileDetailOpen(false);
      setManageMode(false);
      setSelectedBatchIds(new Set());
      setConfirmBulkDelete(false);
      return;
    }
    const validIds = new Set(activeList.map((entry) => entry.id));
    setSelectedBatchIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
    if (!selectedId || !validIds.has(selectedId)) {
      setSelectedId(activeList[0]!.id);
    }
  }, [activeList, selectedId]);

  useEffect(() => {
    if (selectedBatchIds.size === 0) {
      setConfirmBulkDelete(false);
    }
  }, [selectedBatchIds.size]);

  const selectedInbound: InboundEmailView | null =
    tab === 'inbox'
      ? (inbound.find((entry) => entry.id === selectedId) ?? inbound[0] ?? null)
      : null;
  const selectedOutbound: OutboundEmailView | null =
    tab === 'sent'
      ? (outbound.find((entry) => entry.id === selectedId) ?? outbound[0] ?? null)
      : null;

  const copyTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const deletingRef = useRef(false);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const flashNotice = useCallback((text: string) => {
    setActionNotice(text);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setActionNotice(null);
      noticeTimerRef.current = null;
    }, 3200);
  }, []);

  const toggleBatchItem = useCallback((id: string) => {
    setConfirmBulkDelete(false);
    setSelectedBatchIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const allSelectedInTab =
    activeList.length > 0 && activeList.every((entry) => selectedBatchIds.has(entry.id));

  const handleToggleSelectAll = useCallback(() => {
    setConfirmBulkDelete(false);
    if (allSelectedInTab) {
      setSelectedBatchIds(new Set());
    } else {
      setSelectedBatchIds(new Set(activeList.map((entry) => entry.id)));
    }
  }, [activeList, allSelectedInTab]);

  const handleDeleteIds = useCallback(
    async (ids: readonly string[]) => {
      if (!onDeleteEmails || ids.length === 0 || deletingRef.current) return;
      deletingRef.current = true;
      setDeleting(true);
      setActionError(null);
      const kind: 'inbound' | 'outbound' = tab === 'inbox' ? 'inbound' : 'outbound';
      const deletedSet = new Set(ids);
      const activeDetailId = tab === 'inbox' ? selectedInbound?.id : selectedOutbound?.id;
      try {
        await onDeleteEmails(kind, ids);
        setConfirmSingleDeleteId(null);
        setConfirmBulkDelete(false);
        setSelectedBatchIds((prev) => {
          if (prev.size === 0) return prev;
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
        if (mobileDetailOpen && activeDetailId && deletedSet.has(activeDetailId)) {
          setMobileDetailOpen(false);
        }
        if (manageMode && ids.length >= activeList.length) {
          setManageMode(false);
        }
        flashNotice(m.deletedNotice(ids.length));
      } catch {
        setActionError(m.deleteError);
      } finally {
        deletingRef.current = false;
        setDeleting(false);
      }
    },
    [
      activeList.length,
      flashNotice,
      m,
      manageMode,
      mobileDetailOpen,
      onDeleteEmails,
      selectedInbound?.id,
      selectedOutbound?.id,
      tab,
    ],
  );

  const handleCopyAddress = useCallback(async () => {
    if (!activeAddress) return;
    try {
      await navigator.clipboard.writeText(activeAddress);
      setCopiedAddr(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedAddr(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard unavailable; ignore quietly.
    }
  }, [activeAddress]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setActionError(null);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  }, [onRefresh]);

  const handleTriggerInboundBranch = useCallback(
    async (entry: InboundEmailView) => {
      setActionError(null);
      if (entry.routed_thread_id) {
        onOpenThread(entry.routed_thread_id);
        return;
      }
      setOpeningId(entry.id);
      try {
        await onOpenInboundBranch(entry.id);
      } catch {
        setActionError(m.openBranchError);
      } finally {
        setOpeningId(null);
      }
    },
    [m.openBranchError, onOpenInboundBranch, onOpenThread],
  );

  const renderTrustBadge = (trust: InboundEmailView['sender_trust']) => {
    if (trust === 'owner_verified') {
      return (
        <span
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
          style={{
            background: 'color-mix(in srgb, var(--ailora-accent-sage) 14%, transparent)',
            color: 'var(--ailora-accent-sage)',
          }}
        >
          <ShieldCheck size={13} aria-hidden="true" />
          <span>{m.trustOwnerVerified}</span>
        </span>
      );
    }
    if (trust === 'owner_unverified') {
      return (
        <span
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
          style={{
            background: 'color-mix(in srgb, var(--ailora-accent-amber) 16%, transparent)',
            color: 'var(--ailora-accent-amber)',
          }}
        >
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{m.trustOwnerUnverified}</span>
        </span>
      );
    }
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs"
        style={{
          background: 'var(--ailora-surface-subtle)',
          color: 'var(--ailora-text-secondary)',
        }}
      >
        <span>{m.trustExternal}</span>
      </span>
    );
  };

  return (
    <div
      className="workspace-shell"
      data-docked={docked ? 'true' : 'false'}
      data-testid="mailbox-workspace"
    >
      <section
        aria-label={m.title}
        className="workspace-surface ailora-scroll"
        data-docked={docked ? 'true' : 'false'}
        data-scrolled={scrolled ? 'true' : 'false'}
        onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 8)}
      >
        <div className="mailbox-desk-shell" data-docked={docked ? 'true' : 'false'}>
          {error ? (
            <div
              role="alert"
              className="mb-3 rounded-2xl px-4 py-3 text-xs flex items-center justify-between gap-3"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-accent-danger)',
                color: 'var(--ailora-accent-danger)',
              }}
            >
              <span>{m.loadError}</span>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="ailora-hit rounded-full px-3 py-1 text-xs font-medium border cursor-pointer shrink-0"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  borderColor: 'var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                {m.refreshBtn}
              </button>
            </div>
          ) : null}

          {actionError ? (
            <div
              role="alert"
              className="mb-3 rounded-2xl px-4 py-3 text-xs"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-accent-danger)',
                color: 'var(--ailora-accent-danger)',
              }}
            >
              {actionError}
            </div>
          ) : null}

          {actionNotice ? (
            <div
              role="status"
              aria-live="polite"
              className="mb-3 rounded-2xl px-4 py-2.5 text-xs"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              {actionNotice}
            </div>
          ) : null}

          {!mailbox && (loading || !error) ? (
            <div className="mx-auto w-full max-w-[920px] pt-6">
              <DeskSkeleton variant="watch" rows={3} label={copy.surfaceLoadingLabel} />
            </div>
          ) : error && !mailbox ? null : isUnconfigured ? (
            /* Refined Cotton Paper Stationery Onboarding Card (no duplicate header buttons) */
            <div className="mailbox-onboarding-wrap">
              <div
                className="w-full max-w-[660px] p-6 sm:p-8 space-y-6"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                  borderRadius: 'var(--ailora-radius-card)',
                  boxShadow: 'var(--ailora-shadow-card)',
                }}
                data-testid="mailbox-empty-onboarding"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <span
                      className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-accent-seal)',
                      }}
                    >
                      <Mail size={20} aria-hidden="true" />
                    </span>
                    <div className="space-y-0.5">
                      <h1 className="ailora-serif text-xl font-medium m-0 tracking-[-0.01em]">
                        {m.emptyUnconfiguredTitle}
                      </h1>
                      <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                        {m.subtitle}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRefresh()}
                    disabled={refreshing}
                    aria-label={m.refreshBtn}
                    title={m.refreshBtn}
                    className="ailora-hit inline-flex items-center justify-center rounded-full p-2 border-0 bg-transparent cursor-pointer shrink-0"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    <RefreshCw
                      size={16}
                      className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined}
                      aria-hidden="true"
                    />
                  </button>
                </div>

                <p
                  className="m-0 text-sm leading-relaxed"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  {m.emptyUnconfiguredDesc}
                </p>

                <div
                  className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1"
                  style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                >
                  {[
                    {
                      icon: Mail,
                      title: m.emptyPillarAddressTitle,
                      desc: m.emptyPillarAddressDesc,
                    },
                    {
                      icon: GitBranch,
                      title: m.emptyPillarBranchTitle,
                      desc: m.emptyPillarBranchDesc,
                    },
                    {
                      icon: ShieldCheck,
                      title: m.emptyPillarTrustTitle,
                      desc: m.emptyPillarTrustDesc,
                    },
                  ].map(({ icon: Icon, title, desc }) => (
                    <div
                      key={title}
                      className="rounded-2xl p-3.5 space-y-1.5"
                      style={{ background: 'var(--ailora-surface-paper)' }}
                    >
                      <div className="flex items-center gap-1.5">
                        <Icon
                          size={14}
                          aria-hidden="true"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        />
                        <span
                          className="text-xs font-medium"
                          style={{ color: 'var(--ailora-text-primary)' }}
                        >
                          {title}
                        </span>
                      </div>
                      <p
                        className="m-0 text-xs leading-relaxed"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {desc}
                      </p>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={onSetupInChat}
                    className="ailora-hit inline-flex items-center gap-2 rounded-full px-5 py-2.5 text-sm font-medium border-0 cursor-pointer"
                    style={{
                      background: 'var(--ailora-accent-seal)',
                      color: 'var(--ailora-accent-seal-ink)',
                    }}
                  >
                    <Sparkles size={16} aria-hidden="true" />
                    <span>{m.setupInChatBtn}</span>
                  </button>
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-4 py-2.5 text-sm font-medium border cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      borderColor: 'var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <Settings size={15} aria-hidden="true" />
                    <span>{m.openSettingsBtn}</span>
                  </button>
                </div>
              </div>
            </div>
          ) : (
            /* Unified Full-Height Two-Pane Stationery Mail Desk */
            <div className="mailbox-desk-frame">
              {/* Integrated Top Bar: Mobile 2-row CSS Grid (Row 1: Inbox/Sent + Refresh/Settings; Row 2: Address), Desktop 1-row flex */}
              <header
                className="mailbox-desk-topbar"
                data-mobile-hidden={mobileDetailOpen ? 'true' : 'false'}
              >
                <div
                  role="tablist"
                  aria-label={m.title}
                  className="inline-flex items-center gap-0.5 sm:gap-1 rounded-full p-1 shrink-0 w-fit max-w-full"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  {(
                    [
                      ['inbox', m.tabInbox, mailbox?.summary.inbound_count ?? inbound.length],
                      ['sent', m.tabSent, mailbox?.summary.outbound_count ?? outbound.length],
                    ] as const
                  ).map(([key, label, count], idx, allTabs) => {
                    const selected = tab === key;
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
                        onClick={() => {
                          setTab(key);
                          setMobileDetailOpen(false);
                        }}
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
                          setTab(nextKey);
                          setMobileDetailOpen(false);
                          tabButtonRefs.current[nextKey]?.focus();
                        }}
                        className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-2.5 sm:px-3.5 py-1.5 text-xs font-medium border-0 cursor-pointer shrink-0"
                        style={{
                          background: selected ? 'var(--ailora-surface-elevated)' : 'transparent',
                          color: selected
                            ? 'var(--ailora-text-primary)'
                            : 'var(--ailora-text-secondary)',
                          boxShadow: selected ? 'var(--ailora-shadow-soft)' : 'none',
                        }}
                      >
                        {key === 'inbox' ? (
                          <Inbox size={14} aria-hidden="true" />
                        ) : (
                          <Send size={14} aria-hidden="true" />
                        )}
                        <span>
                          {label} ({count})
                        </span>
                      </button>
                    );
                  })}
                </div>

                {activeAddress || (onDeleteEmails && activeList.length > 0) ? (
                  <div className="mailbox-topbar-meta flex items-center gap-2 min-w-0">
                    {activeAddress ? (
                      <div
                        className="mailbox-address-pill inline-flex items-center justify-between lg:justify-start gap-2 rounded-full pl-3 pr-1 py-0.5 flex-1 lg:flex-initial max-w-full min-w-0"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        <div className="inline-flex items-center gap-2 min-w-0">
                          <span
                            aria-hidden="true"
                            className="inline-block h-2 w-2 rounded-full shrink-0"
                            style={{
                              background: activeAccount?.inbound_enabled
                                ? 'var(--ailora-accent-sage)'
                                : 'var(--ailora-accent-amber)',
                            }}
                            title={
                              activeAccount?.inbound_enabled
                                ? m.badgeBidirectional
                                : m.inboundDisabledHint
                            }
                          />
                          <span
                            className="text-xs font-medium truncate"
                            style={{ color: 'var(--ailora-text-primary)' }}
                            data-testid="mailbox-active-address"
                          >
                            {activeAddress}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleCopyAddress()}
                          aria-label={copiedAddr ? m.copiedAddressToast : m.copyAddressBtn}
                          title={copiedAddr ? m.copiedAddressToast : m.copyAddressBtn}
                          className="ailora-hit inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs border-0 bg-transparent cursor-pointer shrink-0"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {copiedAddr ? (
                            <Check
                              size={14}
                              style={{ color: 'var(--ailora-accent-sage)' }}
                              aria-hidden="true"
                            />
                          ) : (
                            <Copy size={14} aria-hidden="true" />
                          )}
                          <span className="hidden sm:inline">
                            {copiedAddr ? m.copiedAddressToast : m.copyAddressBtn}
                          </span>
                        </button>
                      </div>
                    ) : null}

                    {onDeleteEmails && activeList.length > 0 ? (
                      <button
                        type="button"
                        aria-pressed={manageMode}
                        data-testid="mailbox-manage-toggle"
                        onClick={() => {
                          if (manageMode) {
                            setManageMode(false);
                            setSelectedBatchIds(new Set());
                            setConfirmBulkDelete(false);
                          } else {
                            setManageMode(true);
                            setMobileDetailOpen(false);
                          }
                        }}
                        className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium border cursor-pointer shrink-0 ml-auto"
                        style={{
                          background: manageMode
                            ? 'var(--ailora-surface-elevated)'
                            : 'var(--ailora-surface-paper)',
                          borderColor: manageMode
                            ? 'var(--ailora-border-strong)'
                            : 'var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <ListChecks size={14} aria-hidden="true" />
                        <span>{manageMode ? m.doneManageBtn : m.manageBtn}</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <div className="mailbox-topbar-actions flex items-center gap-0.5 sm:gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleRefresh()}
                    disabled={refreshing}
                    aria-label={m.refreshBtn}
                    title={m.refreshBtn}
                    className="ailora-hit inline-flex items-center justify-center rounded-full p-2 border-0 bg-transparent cursor-pointer"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    <RefreshCw
                      size={16}
                      className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined}
                      aria-hidden="true"
                    />
                  </button>
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    aria-label={m.openSettingsBtn}
                    title={m.openSettingsBtn}
                    className="ailora-hit inline-flex items-center justify-center rounded-full p-2 border-0 bg-transparent cursor-pointer"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    <Settings size={16} aria-hidden="true" />
                  </button>
                </div>
              </header>

              {/* Subtle inbound-disabled notice when send-only */}
              {activeAddress && activeAccount && !activeAccount.inbound_enabled ? (
                <div
                  className={`px-4 py-2 text-xs ${mobileDetailOpen ? 'hidden lg:block' : 'block'}`}
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    borderBottom: '1px solid var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-muted)',
                  }}
                >
                  {m.inboundDisabledHint}
                </div>
              ) : null}

              {/* Split Inbox/Sent List + Letter Reading Pane */}
              <div
                role="tabpanel"
                id={`${tabsBaseId}-panel-${tab}`}
                aria-labelledby={`${tabsBaseId}-tab-${tab}`}
                className="flex flex-col flex-1 min-h-0"
              >
                {activeList.length === 0 ? (
                  <div
                    className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center space-y-2"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    <Mail size={22} aria-hidden="true" />
                    <p className="m-0 text-sm">{tab === 'inbox' ? m.emptyInbox : m.emptySent}</p>
                  </div>
                ) : (
                  <div className="mailbox-desk-split">
                    {/* Left Rail: Optional calm batch-manage bar + flat hairline-separated list */}
                    <div
                      className={`mailbox-list-col ${mobileDetailOpen ? 'hidden lg:flex' : 'flex'}`}
                    >
                      {manageMode && onDeleteEmails ? (
                        <div className="mailbox-manage-bar" data-testid="mailbox-manage-bar">
                          <div className="flex items-center gap-2 min-w-0">
                            <button
                              type="button"
                              onClick={handleToggleSelectAll}
                              className="ailora-hit rounded-full px-2.5 py-1 text-xs font-medium border cursor-pointer shrink-0"
                              style={{
                                background: 'var(--ailora-surface-elevated)',
                                borderColor: 'var(--ailora-border-subtle)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            >
                              {allSelectedInTab ? m.clearSelectionBtn : m.selectAllBtn}
                            </button>
                            <span
                              className="text-xs tabular-nums truncate"
                              style={{ color: 'var(--ailora-text-muted)' }}
                              aria-live="polite"
                            >
                              {m.selectedCountLabel(selectedBatchIds.size)}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {confirmBulkDelete && selectedBatchIds.size > 0 ? (
                              <>
                                <button
                                  type="button"
                                  disabled={deleting || selectedBatchIds.size === 0}
                                  data-testid="mailbox-bulk-delete-confirm"
                                  onClick={() => void handleDeleteIds(Array.from(selectedBatchIds))}
                                  className="ailora-hit rounded-full px-3 py-1 text-xs font-medium border-0 cursor-pointer disabled:opacity-45"
                                  style={{
                                    background: 'var(--ailora-accent-seal)',
                                    color: 'var(--ailora-accent-seal-ink)',
                                  }}
                                >
                                  {deleting ? m.deletingBtn : m.confirmDeleteBtn}
                                </button>
                                <button
                                  type="button"
                                  disabled={deleting}
                                  onClick={() => setConfirmBulkDelete(false)}
                                  className="ailora-hit rounded-full px-2.5 py-1 text-xs border cursor-pointer"
                                  style={{
                                    background: 'var(--ailora-surface-elevated)',
                                    borderColor: 'var(--ailora-border-subtle)',
                                    color: 'var(--ailora-text-secondary)',
                                  }}
                                >
                                  {m.cancelDeleteBtn}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={selectedBatchIds.size === 0 || deleting}
                                data-testid="mailbox-bulk-delete-btn"
                                onClick={() => setConfirmBulkDelete(true)}
                                className="ailora-hit inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium border-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                                style={{
                                  background:
                                    selectedBatchIds.size > 0
                                      ? 'var(--ailora-accent-seal)'
                                      : 'var(--ailora-surface-subtle)',
                                  color:
                                    selectedBatchIds.size > 0
                                      ? 'var(--ailora-accent-seal-ink)'
                                      : 'var(--ailora-text-muted)',
                                }}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                                <span>{m.deleteSelectedBtn(selectedBatchIds.size)}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      ) : null}

                      <ul
                        className="list-none p-0 m-0 mailbox-list-pane ailora-scroll flex-1"
                        data-testid="mailbox-list"
                      >
                        {tab === 'inbox'
                          ? inbound.map((entry) => {
                              const isSelected = selectedInbound?.id === entry.id;
                              const isChecked = selectedBatchIds.has(entry.id);
                              const rowSubject = entry.subject || m.noSubject;
                              return (
                                <li key={entry.id}>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (manageMode) {
                                        toggleBatchItem(entry.id);
                                      } else {
                                        setSelectedId(entry.id);
                                        setMobileDetailOpen(true);
                                      }
                                    }}
                                    aria-current={!manageMode && isSelected ? 'true' : undefined}
                                    aria-pressed={manageMode ? isChecked : undefined}
                                    aria-label={
                                      manageMode ? m.selectEmailAria(rowSubject) : undefined
                                    }
                                    data-selected={
                                      (manageMode ? isChecked : isSelected) ? 'true' : 'false'
                                    }
                                    className="mailbox-row-btn"
                                    data-testid="mailbox-inbound-row"
                                  >
                                    <div className="flex items-start gap-3">
                                      {manageMode ? (
                                        <span
                                          aria-hidden="true"
                                          className="mailbox-check-box mt-1"
                                          data-checked={isChecked ? 'true' : 'false'}
                                        >
                                          {isChecked ? <Check size={12} strokeWidth={2.5} /> : null}
                                        </span>
                                      ) : (
                                        <span
                                          aria-hidden="true"
                                          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-medium mt-0.5"
                                          style={{
                                            background: isSelected
                                              ? 'var(--ailora-surface-subtle)'
                                              : 'color-mix(in srgb, var(--ailora-text-primary) 6%, transparent)',
                                            color: 'var(--ailora-text-secondary)',
                                          }}
                                        >
                                          {senderInitial(entry.from_address)}
                                        </span>
                                      )}
                                      <div className="min-w-0 flex-1 space-y-1">
                                        <div className="flex items-center justify-between gap-2">
                                          <span
                                            className="text-xs font-medium truncate"
                                            style={{ color: 'var(--ailora-text-secondary)' }}
                                          >
                                            {entry.from_address}
                                          </span>
                                          <span
                                            className="text-xs shrink-0 tabular-nums"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {formatMailTimestamp(
                                              entry.received_at,
                                              locale,
                                              timezone,
                                            )}
                                          </span>
                                        </div>
                                        <div
                                          className="ailora-serif text-sm font-medium line-clamp-1"
                                          style={{ color: 'var(--ailora-text-primary)' }}
                                        >
                                          {rowSubject}
                                        </div>
                                        {entry.snippet ? (
                                          <div
                                            className="text-xs line-clamp-2 leading-relaxed"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {entry.snippet}
                                          </div>
                                        ) : null}
                                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                          {renderTrustBadge(entry.sender_trust)}
                                          {entry.routed_thread_id ? (
                                            <span
                                              className="rounded-full px-2 py-0.5 text-xs"
                                              style={{
                                                background: 'var(--ailora-surface-subtle)',
                                                color: 'var(--ailora-text-secondary)',
                                              }}
                                            >
                                              {m.inBranchBadge}
                                            </span>
                                          ) : null}
                                        </div>
                                      </div>
                                    </div>
                                  </button>
                                </li>
                              );
                            })
                          : outbound.map((entry) => {
                              const isSelected = selectedOutbound?.id === entry.id;
                              const isChecked = selectedBatchIds.has(entry.id);
                              const primaryTo = entry.to_addresses.join(', ');
                              const rowSubject = entry.subject || m.noSubject;
                              return (
                                <li key={entry.id}>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (manageMode) {
                                        toggleBatchItem(entry.id);
                                      } else {
                                        setSelectedId(entry.id);
                                        setMobileDetailOpen(true);
                                      }
                                    }}
                                    aria-current={!manageMode && isSelected ? 'true' : undefined}
                                    aria-pressed={manageMode ? isChecked : undefined}
                                    aria-label={
                                      manageMode ? m.selectEmailAria(rowSubject) : undefined
                                    }
                                    data-selected={
                                      (manageMode ? isChecked : isSelected) ? 'true' : 'false'
                                    }
                                    className="mailbox-row-btn"
                                    data-testid="mailbox-outbound-row"
                                  >
                                    <div className="flex items-start gap-3">
                                      {manageMode ? (
                                        <span
                                          aria-hidden="true"
                                          className="mailbox-check-box mt-1"
                                          data-checked={isChecked ? 'true' : 'false'}
                                        >
                                          {isChecked ? <Check size={12} strokeWidth={2.5} /> : null}
                                        </span>
                                      ) : (
                                        <span
                                          aria-hidden="true"
                                          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-medium mt-0.5"
                                          style={{
                                            background: isSelected
                                              ? 'var(--ailora-surface-subtle)'
                                              : 'color-mix(in srgb, var(--ailora-text-primary) 6%, transparent)',
                                            color: 'var(--ailora-text-secondary)',
                                          }}
                                        >
                                          {senderInitial(primaryTo)}
                                        </span>
                                      )}
                                      <div className="min-w-0 flex-1 space-y-1">
                                        <div className="flex items-center justify-between gap-2">
                                          <span
                                            className="text-xs font-medium truncate"
                                            style={{ color: 'var(--ailora-text-secondary)' }}
                                          >
                                            {primaryTo}
                                          </span>
                                          <span
                                            className="text-xs shrink-0 tabular-nums"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {formatMailTimestamp(entry.sent_at, locale, timezone)}
                                          </span>
                                        </div>
                                        <div
                                          className="ailora-serif text-sm font-medium line-clamp-1"
                                          style={{ color: 'var(--ailora-text-primary)' }}
                                        >
                                          {rowSubject}
                                        </div>
                                        {entry.body_preview ? (
                                          <div
                                            className="text-xs line-clamp-2 leading-relaxed"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {entry.body_preview}
                                          </div>
                                        ) : null}
                                      </div>
                                    </div>
                                  </button>
                                </li>
                              );
                            })}
                      </ul>
                    </div>

                    {/* Right Reading Canvas: Open literary Cotton Paper letter sheet (no box-in-box) */}
                    <div
                      className={`mailbox-detail-pane ailora-scroll ${mobileDetailOpen ? 'block' : 'hidden lg:block'}`}
                      data-testid="mailbox-detail"
                    >
                      <div className="lg:hidden mb-4">
                        <button
                          type="button"
                          onClick={() => setMobileDetailOpen(false)}
                          className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium border cursor-pointer"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            borderColor: 'var(--ailora-border-subtle)',
                            color: 'var(--ailora-text-secondary)',
                          }}
                        >
                          <ArrowLeft size={15} aria-hidden="true" />
                          <span>{m.backToList}</span>
                        </button>
                      </div>

                      {tab === 'inbox' && selectedInbound ? (
                        <article className="max-w-[68ch] space-y-5">
                          <header
                            className="space-y-3 pb-5"
                            style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              {renderTrustBadge(selectedInbound.sender_trust)}
                              <span
                                className="text-xs tabular-nums"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {formatMailTimestamp(selectedInbound.received_at, locale, timezone)}
                              </span>
                            </div>

                            <h2
                              className="ailora-serif text-xl font-medium m-0 leading-snug"
                              style={{ color: 'var(--ailora-text-primary)' }}
                            >
                              {selectedInbound.subject || m.noSubject}
                            </h2>

                            <dl
                              className="m-0 space-y-1 text-xs"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              <div className="flex gap-2">
                                <dt
                                  className="shrink-0"
                                  style={{ color: 'var(--ailora-text-muted)' }}
                                >
                                  {m.fromLabel}
                                </dt>
                                <dd className="m-0 break-all">{selectedInbound.from_address}</dd>
                              </div>
                              {selectedInbound.to_addresses.length > 0 ? (
                                <div className="flex gap-2">
                                  <dt
                                    className="shrink-0"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    {m.toLabel}
                                  </dt>
                                  <dd className="m-0 break-all">
                                    {selectedInbound.to_addresses.join(', ')}
                                  </dd>
                                </div>
                              ) : null}
                            </dl>

                            <div className="flex flex-wrap items-center gap-2 pt-1">
                              <button
                                type="button"
                                disabled={openingId === selectedInbound.id}
                                onClick={() => void handleTriggerInboundBranch(selectedInbound)}
                                className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs sm:text-sm font-medium border-0 cursor-pointer"
                                style={{
                                  background: 'var(--ailora-accent-seal)',
                                  color: 'var(--ailora-accent-seal-ink)',
                                }}
                                data-testid="mailbox-branch-action"
                              >
                                <span>
                                  {openingId === selectedInbound.id
                                    ? m.openingBranchBtn
                                    : selectedInbound.routed_thread_id
                                      ? m.openBranchBtn
                                      : m.startBranchBtn}
                                </span>
                                <ArrowUpRight size={15} aria-hidden="true" />
                              </button>

                              <button
                                type="button"
                                aria-expanded={authDetailsOpen}
                                onClick={() => setAuthDetailsOpen((v) => !v)}
                                className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-medium border cursor-pointer"
                                style={{
                                  background: 'var(--ailora-surface-paper)',
                                  borderColor: 'var(--ailora-border-subtle)',
                                  color: 'var(--ailora-text-secondary)',
                                }}
                              >
                                <span>{m.authCheckTitle}</span>
                              </button>

                              {onDeleteEmails ? (
                                confirmSingleDeleteId === selectedInbound.id ? (
                                  <div className="inline-flex items-center gap-1.5 ml-auto">
                                    <button
                                      type="button"
                                      disabled={deleting}
                                      data-testid="mailbox-delete-confirm"
                                      onClick={() => void handleDeleteIds([selectedInbound.id])}
                                      className="ailora-hit rounded-full px-3.5 py-2 text-xs font-medium border-0 cursor-pointer disabled:opacity-45"
                                      style={{
                                        background: 'var(--ailora-accent-seal)',
                                        color: 'var(--ailora-accent-seal-ink)',
                                      }}
                                    >
                                      {deleting ? m.deletingBtn : m.confirmDeleteBtn}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deleting}
                                      onClick={() => setConfirmSingleDeleteId(null)}
                                      className="ailora-hit rounded-full px-3 py-2 text-xs border cursor-pointer"
                                      style={{
                                        background: 'var(--ailora-surface-paper)',
                                        borderColor: 'var(--ailora-border-subtle)',
                                        color: 'var(--ailora-text-secondary)',
                                      }}
                                    >
                                      {m.cancelDeleteBtn}
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    aria-label={m.deleteOneAria(
                                      selectedInbound.subject || m.noSubject,
                                    )}
                                    data-testid="mailbox-delete-one"
                                    onClick={() => setConfirmSingleDeleteId(selectedInbound.id)}
                                    className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3 py-2 text-xs border cursor-pointer ml-auto"
                                    style={{
                                      background: 'transparent',
                                      borderColor: 'var(--ailora-border-subtle)',
                                      color: 'var(--ailora-text-secondary)',
                                    }}
                                  >
                                    <Trash2 size={14} aria-hidden="true" />
                                    <span>{m.deleteOneBtn}</span>
                                  </button>
                                )
                              ) : null}
                            </div>

                            {authDetailsOpen ? (
                              <div
                                className="rounded-xl px-3.5 py-2.5 text-xs flex flex-wrap gap-x-4 gap-y-1"
                                style={{
                                  background: 'var(--ailora-surface-paper)',
                                  border: '1px solid var(--ailora-border-subtle)',
                                  color: 'var(--ailora-text-secondary)',
                                }}
                              >
                                <span>SPF: {formatAuthVerdict(selectedInbound.auth_spf, m)}</span>
                                <span>DKIM: {formatAuthVerdict(selectedInbound.auth_dkim, m)}</span>
                                <span>
                                  DMARC: {formatAuthVerdict(selectedInbound.auth_dmarc, m)}
                                </span>
                              </div>
                            ) : null}
                          </header>

                          {/* Open borderless serif letter body + editorial quote for forwarded excerpt */}
                          {(() => {
                            const normalizeEol = (text: string) =>
                              text.replace(/\r\n?/g, '\n').trim();
                            const rawBody = normalizeEol(selectedInbound.body_text ?? '');
                            const rawForwarded = normalizeEol(
                              selectedInbound.forwarded_excerpt ?? '',
                            );
                            let mainBody = rawBody || normalizeEol(selectedInbound.snippet ?? '');
                            const distinctForwarded = rawForwarded;
                            if (mainBody && rawForwarded) {
                              const overlapIdx = mainBody.indexOf(rawForwarded);
                              if (overlapIdx !== -1) {
                                const before = mainBody.slice(0, overlapIdx).trim();
                                const after = mainBody
                                  .slice(overlapIdx + rawForwarded.length)
                                  .trim();
                                mainBody = [before, after].filter(Boolean).join('\n\n');
                              }
                            }
                            return (
                              <div className="space-y-5">
                                {mainBody ? (
                                  <div
                                    className="text-sm leading-[1.85] whitespace-pre-wrap break-words ailora-serif"
                                    style={{ color: 'var(--ailora-text-primary)' }}
                                  >
                                    {mainBody}
                                  </div>
                                ) : !distinctForwarded ? (
                                  <div
                                    className="text-sm leading-[1.85] ailora-serif"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    {m.emptyBody}
                                  </div>
                                ) : null}

                                {distinctForwarded ? (
                                  <div className="space-y-1.5">
                                    <div
                                      className="text-xs font-medium"
                                      style={{ color: 'var(--ailora-text-muted)' }}
                                    >
                                      {m.forwardedHeading}
                                    </div>
                                    <blockquote className="mailbox-letter-quote">
                                      {distinctForwarded}
                                    </blockquote>
                                  </div>
                                ) : null}
                              </div>
                            );
                          })()}

                          {selectedInbound.attachments && selectedInbound.attachments.length > 0 ? (
                            <div
                              className="space-y-2 pt-4"
                              style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                            >
                              <div
                                className="text-xs font-medium"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {m.attachmentsHeading}
                              </div>
                              <ul className="list-none p-0 m-0 flex flex-wrap gap-2">
                                {selectedInbound.attachments.map((att, idx) => (
                                  <li
                                    key={`${att.filename}-${idx}`}
                                    className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs"
                                    style={{
                                      background: 'var(--ailora-surface-paper)',
                                      border: '1px solid var(--ailora-border-subtle)',
                                      color: 'var(--ailora-text-secondary)',
                                    }}
                                  >
                                    <Paperclip size={13} aria-hidden="true" />
                                    <span>{att.filename}</span>
                                    <span style={{ color: 'var(--ailora-text-muted)' }}>
                                      ({formatLibraryBytes(att.size)})
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                        </article>
                      ) : tab === 'sent' && selectedOutbound ? (
                        <article className="max-w-[68ch] space-y-5">
                          <header
                            className="space-y-3 pb-5"
                            style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs"
                                style={{
                                  background: 'var(--ailora-surface-subtle)',
                                  color: 'var(--ailora-text-secondary)',
                                }}
                              >
                                <Send size={12} aria-hidden="true" />
                                <span>{m.tabSent}</span>
                              </span>
                              <span
                                className="text-xs tabular-nums"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {formatMailTimestamp(selectedOutbound.sent_at, locale, timezone)}
                              </span>
                            </div>
                            <h2
                              className="ailora-serif text-xl font-medium m-0 leading-snug"
                              style={{ color: 'var(--ailora-text-primary)' }}
                            >
                              {selectedOutbound.subject || m.noSubject}
                            </h2>
                            <dl
                              className="m-0 space-y-1 text-xs"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              <div className="flex gap-2">
                                <dt
                                  className="shrink-0"
                                  style={{ color: 'var(--ailora-text-muted)' }}
                                >
                                  {m.fromLabel}
                                </dt>
                                <dd className="m-0 break-all">{selectedOutbound.from_address}</dd>
                              </div>
                              <div className="flex gap-2">
                                <dt
                                  className="shrink-0"
                                  style={{ color: 'var(--ailora-text-muted)' }}
                                >
                                  {m.toLabel}
                                </dt>
                                <dd className="m-0 break-all">
                                  {selectedOutbound.to_addresses.join(', ')}
                                </dd>
                              </div>
                              {selectedOutbound.cc_addresses.length > 0 ? (
                                <div className="flex gap-2">
                                  <dt
                                    className="shrink-0"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    {m.ccLabel}
                                  </dt>
                                  <dd className="m-0 break-all">
                                    {selectedOutbound.cc_addresses.join(', ')}
                                  </dd>
                                </div>
                              ) : null}
                            </dl>

                            {selectedOutbound.thread_id || onDeleteEmails ? (
                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                {selectedOutbound.thread_id ? (
                                  <button
                                    type="button"
                                    onClick={() => onOpenThread(selectedOutbound.thread_id!)}
                                    className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium border cursor-pointer"
                                    style={{
                                      background: 'var(--ailora-surface-paper)',
                                      borderColor: 'var(--ailora-border-subtle)',
                                      color: 'var(--ailora-text-primary)',
                                    }}
                                  >
                                    <span>{m.openSourceThreadBtn}</span>
                                    <ArrowUpRight size={15} aria-hidden="true" />
                                  </button>
                                ) : null}
                                {onDeleteEmails ? (
                                  confirmSingleDeleteId === selectedOutbound.id ? (
                                    <div className="inline-flex items-center gap-1.5 ml-auto">
                                      <button
                                        type="button"
                                        disabled={deleting}
                                        data-testid="mailbox-delete-confirm"
                                        onClick={() => void handleDeleteIds([selectedOutbound.id])}
                                        className="ailora-hit rounded-full px-3.5 py-2 text-xs font-medium border-0 cursor-pointer disabled:opacity-45"
                                        style={{
                                          background: 'var(--ailora-accent-seal)',
                                          color: 'var(--ailora-accent-seal-ink)',
                                        }}
                                      >
                                        {deleting ? m.deletingBtn : m.confirmDeleteBtn}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={deleting}
                                        onClick={() => setConfirmSingleDeleteId(null)}
                                        className="ailora-hit rounded-full px-3 py-2 text-xs border cursor-pointer"
                                        style={{
                                          background: 'var(--ailora-surface-paper)',
                                          borderColor: 'var(--ailora-border-subtle)',
                                          color: 'var(--ailora-text-secondary)',
                                        }}
                                      >
                                        {m.cancelDeleteBtn}
                                      </button>
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      aria-label={m.deleteOneAria(
                                        selectedOutbound.subject || m.noSubject,
                                      )}
                                      data-testid="mailbox-delete-one"
                                      onClick={() => setConfirmSingleDeleteId(selectedOutbound.id)}
                                      className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3 py-2 text-xs border cursor-pointer ml-auto"
                                      style={{
                                        background: 'transparent',
                                        borderColor: 'var(--ailora-border-subtle)',
                                        color: 'var(--ailora-text-secondary)',
                                      }}
                                    >
                                      <Trash2 size={14} aria-hidden="true" />
                                      <span>{m.deleteOneBtn}</span>
                                    </button>
                                  )
                                ) : null}
                              </div>
                            ) : null}
                          </header>

                          <div
                            className="text-sm leading-[1.85] whitespace-pre-wrap break-words ailora-serif"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            {selectedOutbound.body_preview || m.emptyBody}
                          </div>
                        </article>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
      <div className="workspace-top-scrim" aria-hidden="true" />
    </div>
  );
}
