import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  Inbox,
  Mail,
  Paperclip,
  RefreshCw,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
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
}: MailboxWorkspaceProps) {
  const m = copy.mailbox;
  const [tab, setTab] = useState<MailboxTab>('inbox');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [authDetailsOpen, setAuthDetailsOpen] = useState(false);

  const accounts = useMemo(() => mailbox?.accounts ?? [], [mailbox?.accounts]);
  const inbound = useMemo(() => mailbox?.inbound ?? [], [mailbox?.inbound]);
  const outbound = useMemo(() => mailbox?.outbound ?? [], [mailbox?.outbound]);
  const activeAccount = useMemo(
    () => accounts.find((acc) => acc.inbound_enabled) ?? accounts[0] ?? null,
    [accounts],
  );
  const activeAddress = mailbox?.summary.active_address ?? activeAccount?.address ?? null;

  const activeList = tab === 'inbox' ? inbound : outbound;

  useEffect(() => {
    setAuthDetailsOpen(false);
    setActionError(null);
  }, [selectedId, tab]);

  useEffect(() => {
    if (activeList.length === 0) {
      setSelectedId(null);
      setMobileDetailOpen(false);
      return;
    }
    if (!selectedId || !activeList.some((entry) => entry.id === selectedId)) {
      setSelectedId(activeList[0]!.id);
    }
  }, [activeList, selectedId]);

  const selectedInbound: InboundEmailView | null =
    tab === 'inbox'
      ? (inbound.find((entry) => entry.id === selectedId) ?? inbound[0] ?? null)
      : null;
  const selectedOutbound: OutboundEmailView | null =
    tab === 'sent'
      ? (outbound.find((entry) => entry.id === selectedId) ?? outbound[0] ?? null)
      : null;

  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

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

  const containerClass = docked ? 'space-y-5' : 'mx-auto max-w-[920px] space-y-5';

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
      >
        <div className={containerClass}>
          {/* Header (collapses cleanly on mobile when reading an email detail) */}
          <header
            className={`${mobileDetailOpen ? 'hidden lg:flex' : 'flex'} flex-wrap items-start justify-between gap-3 pb-1`}
          >
            <div className="space-y-1 min-w-0">
              <h1 className="ailora-serif text-xl font-medium m-0 tracking-[-0.01em]">{m.title}</h1>
              <p className="m-0 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                {m.subtitle}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-3.5 text-xs font-medium border cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  borderColor: 'var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                <RefreshCw
                  size={15}
                  className={refreshing ? 'animate-spin' : undefined}
                  aria-hidden="true"
                />
                <span>{m.refreshBtn}</span>
              </button>
              <button
                type="button"
                onClick={onOpenSettings}
                className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-3.5 text-xs font-medium border cursor-pointer"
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
          </header>

          {error ? (
            <div
              role="alert"
              className="rounded-2xl px-4 py-3 text-xs flex items-center justify-between gap-3"
              style={{
                background: 'var(--ailora-surface-paper)',
                border: '1px solid var(--ailora-accent-danger)',
                color: 'var(--ailora-accent-danger)',
              }}
            >
              <span>{m.loadError}</span>
            </div>
          ) : null}

          {actionError ? (
            <div
              role="alert"
              className="rounded-2xl px-4 py-3 text-xs"
              style={{
                background: 'var(--ailora-surface-paper)',
                border: '1px solid var(--ailora-accent-danger)',
                color: 'var(--ailora-accent-danger)',
              }}
            >
              {actionError}
            </div>
          ) : null}

          {/* Address strip when configured */}
          {activeAddress ? (
            <div
              className={`rounded-2xl px-4 py-3 ${mobileDetailOpen ? 'hidden lg:flex' : 'flex'} flex-wrap items-center justify-between gap-3`}
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
                boxShadow: 'var(--ailora-shadow-soft)',
              }}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <Mail size={17} aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <div
                    className="text-sm font-medium truncate"
                    style={{ color: 'var(--ailora-text-primary)' }}
                    data-testid="mailbox-active-address"
                  >
                    {activeAddress}
                  </div>
                  <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                    {activeAccount?.inbound_enabled ? m.badgeBidirectional : m.inboundDisabledHint}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyAddress()}
                className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-3.5 text-xs font-medium border cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  borderColor: 'var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                {copiedAddr ? (
                  <Check
                    size={15}
                    style={{ color: 'var(--ailora-accent-sage)' }}
                    aria-hidden="true"
                  />
                ) : (
                  <Copy size={15} aria-hidden="true" />
                )}
                <span>{copiedAddr ? m.copiedAddressToast : m.copyAddressBtn}</span>
              </button>
            </div>
          ) : null}

          {/* Loading or Unconfigured Onboarding Hero */}
          {loading && !mailbox ? (
            <DeskSkeleton variant="watch" rows={3} label={copy.surfaceLoadingLabel} />
          ) : accounts.length === 0 && inbound.length === 0 && outbound.length === 0 ? (
            <div
              className="rounded-2xl px-6 py-8 text-center space-y-4"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
                boxShadow: 'var(--ailora-shadow-soft)',
              }}
              data-testid="mailbox-empty-onboarding"
            >
              <div
                className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-full"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <Mail size={22} aria-hidden="true" />
              </div>
              <div className="space-y-1.5 max-w-[480px] mx-auto">
                <h2 className="ailora-serif text-base font-medium m-0">
                  {m.emptyUnconfiguredTitle}
                </h2>
                <p
                  className="m-0 text-sm leading-relaxed"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  {m.emptyUnconfiguredDesc}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={onSetupInChat}
                  className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-4 text-sm font-medium border-0 cursor-pointer"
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
                  className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-4 text-sm font-medium border cursor-pointer"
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
          ) : (
            <>
              {/* Inbox / Sent Segmented Switch */}
              <div
                role="tablist"
                aria-label={m.title}
                className={`${mobileDetailOpen ? 'hidden lg:inline-flex' : 'inline-flex'} items-center gap-1 rounded-full p-1`}
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  border: '1px solid var(--ailora-border-subtle)',
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'inbox'}
                  onClick={() => {
                    setTab('inbox');
                    setMobileDetailOpen(false);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-4 text-xs font-medium border-0 cursor-pointer"
                  style={{
                    background: tab === 'inbox' ? 'var(--ailora-surface-elevated)' : 'transparent',
                    color:
                      tab === 'inbox'
                        ? 'var(--ailora-text-primary)'
                        : 'var(--ailora-text-secondary)',
                    boxShadow: tab === 'inbox' ? 'var(--ailora-shadow-soft)' : 'none',
                  }}
                >
                  <Inbox size={15} aria-hidden="true" />
                  <span>
                    {m.tabInbox} ({mailbox?.summary.inbound_count ?? inbound.length})
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'sent'}
                  onClick={() => {
                    setTab('sent');
                    setMobileDetailOpen(false);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-4 text-xs font-medium border-0 cursor-pointer"
                  style={{
                    background: tab === 'sent' ? 'var(--ailora-surface-elevated)' : 'transparent',
                    color:
                      tab === 'sent'
                        ? 'var(--ailora-text-primary)'
                        : 'var(--ailora-text-secondary)',
                    boxShadow: tab === 'sent' ? 'var(--ailora-shadow-soft)' : 'none',
                  }}
                >
                  <Send size={15} aria-hidden="true" />
                  <span>
                    {m.tabSent} ({mailbox?.summary.outbound_count ?? outbound.length})
                  </span>
                </button>
              </div>

              {/* List + Detail */}
              {activeList.length === 0 ? (
                <div
                  className="rounded-2xl px-6 py-10 text-center text-sm"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-muted)',
                  }}
                >
                  {tab === 'inbox' ? m.emptyInbox : m.emptySent}
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)] gap-4 items-start">
                  {/* List column */}
                  <ul
                    className={`list-none p-0 m-0 space-y-2 ${mobileDetailOpen ? 'hidden lg:block' : 'block'}`}
                    data-testid="mailbox-list"
                  >
                    {tab === 'inbox'
                      ? inbound.map((entry) => {
                          const isSelected = selectedInbound?.id === entry.id;
                          return (
                            <li key={entry.id}>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedId(entry.id);
                                  setMobileDetailOpen(true);
                                }}
                                aria-current={isSelected ? 'true' : undefined}
                                className="w-full text-left rounded-2xl p-3.5 border cursor-pointer space-y-1.5"
                                style={{
                                  background: isSelected
                                    ? 'var(--ailora-surface-elevated)'
                                    : 'var(--ailora-surface-paper)',
                                  borderColor: isSelected
                                    ? 'var(--ailora-border-strong)'
                                    : 'var(--ailora-border-subtle)',
                                  boxShadow: isSelected ? 'var(--ailora-shadow-soft)' : 'none',
                                }}
                                data-testid="mailbox-inbound-row"
                              >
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
                                    {formatMailTimestamp(entry.received_at, locale, timezone)}
                                  </span>
                                </div>
                                <div
                                  className="ailora-serif text-sm font-medium line-clamp-1"
                                  style={{ color: 'var(--ailora-text-primary)' }}
                                >
                                  {entry.subject || m.noSubject}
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
                              </button>
                            </li>
                          );
                        })
                      : outbound.map((entry) => {
                          const isSelected = selectedOutbound?.id === entry.id;
                          return (
                            <li key={entry.id}>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedId(entry.id);
                                  setMobileDetailOpen(true);
                                }}
                                aria-current={isSelected ? 'true' : undefined}
                                className="w-full text-left rounded-2xl p-3.5 border cursor-pointer space-y-1.5"
                                style={{
                                  background: isSelected
                                    ? 'var(--ailora-surface-elevated)'
                                    : 'var(--ailora-surface-paper)',
                                  borderColor: isSelected
                                    ? 'var(--ailora-border-strong)'
                                    : 'var(--ailora-border-subtle)',
                                  boxShadow: isSelected ? 'var(--ailora-shadow-soft)' : 'none',
                                }}
                                data-testid="mailbox-outbound-row"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span
                                    className="text-xs font-medium truncate"
                                    style={{ color: 'var(--ailora-text-secondary)' }}
                                  >
                                    {entry.to_addresses.join(', ')}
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
                                  {entry.subject || m.noSubject}
                                </div>
                                {entry.body_preview ? (
                                  <div
                                    className="text-xs line-clamp-2 leading-relaxed"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    {entry.body_preview}
                                  </div>
                                ) : null}
                              </button>
                            </li>
                          );
                        })}
                  </ul>

                  {/* Detail column */}
                  <div
                    className={`rounded-2xl p-5 space-y-4 ${mobileDetailOpen ? 'block' : 'hidden lg:block'}`}
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      boxShadow: 'var(--ailora-shadow-soft)',
                    }}
                    data-testid="mailbox-detail"
                  >
                    <div className="lg:hidden">
                      <button
                        type="button"
                        onClick={() => setMobileDetailOpen(false)}
                        className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-3 text-xs font-medium border cursor-pointer"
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
                      <>
                        <div className="space-y-2">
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
                            className="ailora-serif text-lg font-medium m-0 leading-snug"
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
                        </div>

                        {/* Primary action: jump to linked email branch or open a new branch */}
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <button
                            type="button"
                            disabled={openingId === selectedInbound.id}
                            onClick={() => void handleTriggerInboundBranch(selectedInbound)}
                            className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-4 text-sm font-medium border-0 cursor-pointer"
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
                            <ArrowUpRight size={16} aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            aria-expanded={authDetailsOpen}
                            onClick={() => setAuthDetailsOpen((v) => !v)}
                            className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-3.5 text-xs font-medium border cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              borderColor: 'var(--ailora-border-subtle)',
                              color: 'var(--ailora-text-secondary)',
                            }}
                          >
                            <span>{m.authCheckTitle}</span>
                          </button>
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
                            <span>DMARC: {formatAuthVerdict(selectedInbound.auth_dmarc, m)}</span>
                          </div>
                        ) : null}

                        {/* Body + non-duplicated Forwarded Excerpt */}
                        {(() => {
                          const rawBody = (selectedInbound.body_text ?? '').trim();
                          const rawForwarded = (selectedInbound.forwarded_excerpt ?? '').trim();
                          let mainBody = rawBody || selectedInbound.snippet || '';
                          const distinctForwarded = rawForwarded;
                          if (rawBody && rawForwarded) {
                            const overlapIdx = rawBody.indexOf(rawForwarded);
                            if (overlapIdx !== -1) {
                              const before = rawBody.slice(0, overlapIdx).trim();
                              const after = rawBody.slice(overlapIdx + rawForwarded.length).trim();
                              const remaining = [before, after].filter(Boolean).join('\n\n');
                              if (remaining) {
                                mainBody = remaining;
                              } else {
                                // Entire body is the forwarded excerpt; avoid duplicating it twice.
                                mainBody = '';
                              }
                            }
                          }
                          return (
                            <>
                              {mainBody ? (
                                <div
                                  className="rounded-2xl p-4 text-sm leading-relaxed whitespace-pre-wrap break-words ailora-serif"
                                  style={{
                                    background: 'var(--ailora-surface-paper)',
                                    border: '1px solid var(--ailora-border-subtle)',
                                    color: 'var(--ailora-text-primary)',
                                  }}
                                >
                                  {mainBody}
                                </div>
                              ) : !distinctForwarded ? (
                                <div
                                  className="rounded-2xl p-4 text-sm leading-relaxed whitespace-pre-wrap break-words ailora-serif"
                                  style={{
                                    background: 'var(--ailora-surface-paper)',
                                    border: '1px solid var(--ailora-border-subtle)',
                                    color: 'var(--ailora-text-primary)',
                                  }}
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
                                  <div
                                    className="rounded-2xl p-3.5 text-xs leading-relaxed whitespace-pre-wrap break-words"
                                    style={{
                                      background: 'var(--ailora-surface-subtle)',
                                      color: 'var(--ailora-text-secondary)',
                                    }}
                                  >
                                    {distinctForwarded}
                                  </div>
                                </div>
                              ) : null}
                            </>
                          );
                        })()}

                        {selectedInbound.attachments && selectedInbound.attachments.length > 0 ? (
                          <div className="space-y-1.5">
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
                      </>
                    ) : tab === 'sent' && selectedOutbound ? (
                      <>
                        <div className="space-y-2">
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
                            className="ailora-serif text-lg font-medium m-0 leading-snug"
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
                        </div>

                        {selectedOutbound.thread_id ? (
                          <div>
                            <button
                              type="button"
                              onClick={() => onOpenThread(selectedOutbound.thread_id!)}
                              className="inline-flex items-center gap-1.5 rounded-full min-h-[44px] px-4 text-xs font-medium border cursor-pointer"
                              style={{
                                background: 'var(--ailora-surface-paper)',
                                borderColor: 'var(--ailora-border-subtle)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            >
                              <span>{m.openSourceThreadBtn}</span>
                              <ArrowUpRight size={15} aria-hidden="true" />
                            </button>
                          </div>
                        ) : null}

                        <div
                          className="rounded-2xl p-4 text-sm leading-relaxed whitespace-pre-wrap break-words ailora-serif"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            border: '1px solid var(--ailora-border-subtle)',
                            color: 'var(--ailora-text-primary)',
                          }}
                        >
                          {selectedOutbound.body_preview || m.emptyBody}
                        </div>
                      </>
                    ) : null}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  );
}
