import { Suspense, lazy, useMemo, useState } from 'react';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import {
  Bell,
  CalendarDot as CalendarClock,
  CaretDown as ChevronDown,
  CaretRight as ChevronRight,
  Clock,
  Compass,
  Footprints,
  CircleNotch as Loader2,
  PencilSimple as Pencil,
  Quotes,
  Sparkle as Sparkles,
  X,
} from '@phosphor-icons/react';
import { Tooltip } from './ui/Tooltip.js';
import type { PresenceState, ProgressState } from '@ailora/protocol';
import { formatWaitElapsed, formatLongPendingHint } from '../lib/request-queue.js';
import { buildReminderEntries } from '../lib/attention-reminders.js';
import { isFinishedOneShot } from '../lib/routine-status.js';
import {
  formatCommitmentCadence,
  formatCommitmentNextRun,
  formatDeskDate,
  formatShortTime,
  type CopyBundle,
} from '../lib/i18n.js';
import type {
  BrowserSessionRecord,
  CapsuleItemRecord,
  CharacterAvatarConfig,
  CompanionTab,
  IdentityDocRecord,
  LocaleCode,
  PresetAvatarId,
  RequestEntry,
  RoutineRecord,
  RunRecord,
} from '../lib/types.js';
import { CompanionVisual } from './PortraitFrame.js';

const ActiveRunsBoard = lazy(() =>
  import('./ActiveRunsBoard.js').then((module) => ({ default: module.ActiveRunsBoard })),
);

export interface CompanionPanelProps {
  readonly open: boolean;
  readonly activeTab: CompanionTab;
  readonly displayName: string;
  readonly presence: PresenceState;
  readonly progress?: ProgressState | undefined;
  readonly liveVideoEnabled: boolean;
  readonly presetId?: PresetAvatarId | undefined;
  readonly avatarConfig?: CharacterAvatarConfig | undefined;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly routines: readonly RoutineRecord[];
  readonly runs: readonly RunRecord[];
  readonly requests: readonly RequestEntry[];
  readonly capsuleItems?: readonly CapsuleItemRecord[] | undefined;
  readonly digestItems?: readonly CapsuleItemRecord[] | undefined;
  readonly identityDocs: readonly IdentityDocRecord[];
  readonly receiptEntry?:
    { readonly messageId: string; readonly excerpt?: string | undefined } | null | undefined;
  readonly onOpenReceipt?: ((messageId: string) => void) | undefined;
  readonly showBrowserTab?: boolean | undefined;
  readonly browserSessions?: readonly BrowserSessionRecord[] | undefined;
  readonly onChangeTab: (tab: CompanionTab) => void;
  readonly onClose: () => void;
  readonly onDismissAttention?: (() => void | Promise<void>) | undefined;
  readonly onDismissReminder?: ((item: CapsuleItemRecord) => void | Promise<void>) | undefined;
  readonly onDismissAllReminders?: (() => void | Promise<void>) | undefined;
  readonly onWhisperEditPortrait: () => void;
  readonly onRestoreDefaultAvatar?: (() => void) | undefined;
  readonly onInspectRun: (runId: string) => void;
  readonly onInspectRoutine?: ((routineId: string) => void) | undefined;
  readonly onInspectRequest: (requestId: string) => void;
  readonly onInspectBrowserSession?: ((sessionId: string) => void) | undefined;
  readonly onOpenIdentityDoc: (docKey: IdentityDocRecord['doc_key']) => void;
}

function getDateBucketLabel(
  iso: string,
  locale: LocaleCode,
  timeZone: string,
  copy: CopyBundle,
): string {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: timeZone || undefined,
    });
    const now = Date.now();
    const targetDay = fmt.format(new Date(iso));
    const todayDay = fmt.format(new Date(now));
    const yesterdayDay = fmt.format(new Date(now - 24 * 60 * 60 * 1000));
    if (targetDay === todayDay) return copy.todayLabel;
    if (targetDay === yesterdayDay) return copy.yesterdayLabel;
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      timeZone: timeZone || undefined,
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

function stripDocExcerpt(md: string): string {
  const lines = md
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('_'));
  const first = lines[0]?.replace(/^[-*]\s+/, '').replace(/\*\*/g, '') ?? '';
  return first.slice(0, 54).replace(/[:：]+$/, '');
}

export function CompanionPanel({
  open,
  activeTab,
  displayName,
  presence,
  progress = 'idle',
  liveVideoEnabled,
  presetId = 'companion',
  avatarConfig,
  copy,
  locale,
  timezone,
  routines,
  runs,
  requests,
  capsuleItems = [],
  digestItems = [],
  identityDocs,
  receiptEntry = null,
  onOpenReceipt,
  showBrowserTab = false,
  browserSessions = [],
  onChangeTab,
  onClose,
  onDismissAttention,
  onDismissReminder,
  onDismissAllReminders,
  onWhisperEditPortrait,
  onRestoreDefaultAvatar,
  onInspectRun,
  onInspectRoutine,
  onInspectRequest,
  onInspectBrowserSession,
  onOpenIdentityDoc,
}: CompanionPanelProps) {
  const [showAllCommitments, setShowAllCommitments] = useState(false);
  const [collapsedDays, setCollapsedDays] = useState<Record<string, boolean>>({});
  const [dismissingAttention, setDismissingAttention] = useState(false);
  const [dismissingReminderIds, setDismissingReminderIds] = useState<readonly string[]>([]);
  const [dismissingAllReminders, setDismissingAllReminders] = useState(false);

  // Requests/cards already own the 请示 ledger surface. Merge capsule/digest into one
  // deduplicated reminders list for items not backed by a card or a pending request.
  const visibleReminders = useMemo(
    () => buildReminderEntries(capsuleItems, digestItems, requests),
    [capsuleItems, digestItems, requests],
  );
  const dismissReminder = (item: CapsuleItemRecord) => {
    if (!onDismissReminder || dismissingReminderIds.includes(item.id)) return;
    setDismissingReminderIds((prev) => [...prev, item.id]);
    void Promise.resolve()
      .then(() => onDismissReminder(item))
      .catch(() => undefined)
      .finally(() => setDismissingReminderIds((prev) => prev.filter((entry) => entry !== item.id)));
  };
  const dismissAllReminders = () => {
    if (!onDismissAllReminders || dismissingAllReminders) return;
    setDismissingAllReminders(true);
    void Promise.resolve()
      .then(() => onDismissAllReminders())
      .catch(() => undefined)
      .finally(() => setDismissingAllReminders(false));
  };
  const findRequestForAttention = (item: CapsuleItemRecord): RequestEntry | undefined =>
    requests.find(
      (r) =>
        (item.kind === 'approval' &&
          r.source_kind === 'approval' &&
          r.approval_id === item.ref_id) ||
        r.title.trim().toLowerCase() === item.title.trim().toLowerCase(),
    );

  const sortedBrowserSessions = useMemo(
    () => [...browserSessions].sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
    [browserSessions],
  );
  const browserStateLabel = (session: BrowserSessionRecord): string => {
    if (session.state === 'closed') return copy.browserEnded;
    if (session.state === 'user_takeover') return copy.browserWaiting;
    if (session.state === 'paused') {
      return session.pause_reason === 'rate_limited' ? copy.browserPaused : copy.browserWaiting;
    }
    return copy.browserBrowsing;
  };
  const panelTabs: Array<{
    readonly key: CompanionTab;
    readonly label: string;
    readonly Icon: typeof Footprints;
  }> = [
    { key: 'tracks', label: copy.companionTabTracks, Icon: Footprints },
    { key: 'requests', label: copy.companionTabRequests, Icon: Bell },
    { key: 'personality', label: copy.companionTabPersonality, Icon: Sparkles },
  ];
  if (showBrowserTab) {
    panelTabs.push({ key: 'browser', label: copy.companionTabBrowser, Icon: Compass });
  }

  const orderedRoutines = useMemo(
    () =>
      routines
        // Only a one-shot commitment that actually fired or was skipped leaves 约定.
        // Manually paused one-shots and recurring commitments stay visible so they can be resumed.
        .filter((r) => !isFinishedOneShot(r))
        .sort((a, b) => Number(b.enabled === 1) - Number(a.enabled === 1)),
    [routines],
  );
  const visibleRoutines = showAllCommitments ? orderedRoutines : orderedRoutines.slice(0, 3);

  const groupedRuns = useMemo(() => {
    const buckets: Array<{ label: string; items: RunRecord[] }> = [];
    const indexByLabel = new Map<string, number>();
    for (const run of runs) {
      const label = getDateBucketLabel(run.created_at, locale, timezone, copy);
      let idx = indexByLabel.get(label);
      if (idx === undefined) {
        idx = buckets.length;
        indexByLabel.set(label, idx);
        buckets.push({ label, items: [] });
      }
      buckets[idx]?.items.push(run);
    }
    return buckets;
  }, [copy, locale, runs, timezone]);

  const toggleDay = (label: string, defaultCollapsed: boolean) => {
    setCollapsedDays((prev) => ({
      ...prev,
      [label]: !(prev[label] ?? defaultCollapsed),
    }));
  };

  return (
    <aside
      aria-label={copy.common.companionPanelAriaLabel}
      aria-hidden={!open}
      inert={!open}
      className="companion-panel"
      data-open={open ? 'true' : 'false'}
      data-progress={progress}
    >
      <div className="companion-sheet-grabber" aria-hidden="true" />
      {/* Enlarged Left Companion Portrait + bottom-right Edit Pen */}
      <div className="relative flex flex-col items-center pt-5 pb-4 px-4">
        <button
          type="button"
          onClick={onClose}
          aria-label={copy.closeLabel}
          className="icon-btn companion-panel-close"
        >
          <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
        </button>

        <div className="companion-portrait-lg">
          <div className="h-full w-full overflow-hidden rounded-[29px] md:rounded-[29px]">
            <CompanionVisual
              presence={presence}
              liveVideoEnabled={liveVideoEnabled}
              presetId={presetId}
              avatarConfig={avatarConfig}
              sizePx={192}
              alt={displayName}
            />
          </div>
          <Tooltip label={copy.whisperEditPortrait}>
            <button
              type="button"
              onClick={onWhisperEditPortrait}
              aria-label={copy.whisperEditPortrait}

              className="companion-edit-pen"
            >
              <Pencil size={16} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
          <span className="ailora-serif text-base font-medium">{displayName || 'Ailora'}</span>
          {progress !== 'idle' ? (
            <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              · {copy.progressLabels[progress]}
            </span>
          ) : presence !== 'idle' ? (
            <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              · {copy.presenceLabels[presence]}
            </span>
          ) : null}
          {progress === 'needs_attention' && onDismissAttention ? (
            <button
              type="button"
              disabled={dismissingAttention}
              aria-label={copy.common.attentionDismissAria}
              onClick={() => {
                if (dismissingAttention) return;
                setDismissingAttention(true);
                void Promise.resolve()
                  .then(() => onDismissAttention())
                  .catch(() => undefined)
                  .finally(() => setDismissingAttention(false));
              }}
              className="inline-flex items-center justify-center rounded-full px-2.5 text-xs border-0 cursor-pointer disabled:opacity-50"
              style={{
                minHeight: 44,
                background: 'var(--ailora-surface-subtle)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              {copy.common.attentionDismissLabel}
            </button>
          ) : null}
        </div>
        {avatarConfig?.kind === 'custom_file' && onRestoreDefaultAvatar ? (
          <button
            type="button"
            onClick={onRestoreDefaultAvatar}
            className="mt-1 rounded-full px-2.5 py-0.5 text-xs border-0 bg-transparent cursor-pointer transition-opacity opacity-70 hover:opacity-100"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {copy.restoreDefaultAvatar}
          </button>
        ) : null}
      </div>

      {/* Pure-Icon Tabs: Tracks (足迹) / Requests (请示) / Personality (性格) + mobile-only Browse (浏览) */}
      <BaseTabs.Root
        value={activeTab}
        onValueChange={(value) => {
          if (typeof value === 'string') onChangeTab(value as typeof activeTab);
        }}
      >
        <BaseTabs.List
          aria-label={copy.companionSectionsAriaLabel}
          className={
            showBrowserTab
              ? 'grid grid-cols-4 gap-1.5 px-5 pb-3'
              : 'grid grid-cols-3 gap-1.5 px-5 pb-3'
          }
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          {panelTabs.map(({ key: tabKey, label: tooltip, Icon }) => (
            <Tooltip key={tabKey} label={tooltip}>
              <BaseTabs.Tab
                value={tabKey}
                id={`companion-tab-${tabKey}`}
                aria-controls={`companion-panel-${tabKey}`}
                aria-label={tooltip}
                className="icon-btn w-full rounded-xl"
                style={{
                  background: activeTab === tabKey ? 'var(--ailora-surface-subtle)' : 'transparent',
                  color:
                    activeTab === tabKey
                      ? 'var(--ailora-text-primary)'
                      : 'var(--ailora-text-secondary)',
                }}
              >
                <Icon size={18} aria-hidden="true" />
              </BaseTabs.Tab>
            </Tooltip>
          ))}
        </BaseTabs.List>
      </BaseTabs.Root>

      {/* Panel Body */}
      {panelTabs
        .filter((t) => t.key !== activeTab)
        .map((t) => (
          <div
            key={`companion-panel-${t.key}`}
            id={`companion-panel-${t.key}`}
            role="tabpanel"
            aria-labelledby={`companion-tab-${t.key}`}
            hidden
          />
        ))}
      <div
        id={`companion-panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`companion-tab-${activeTab}`}
        className="flex-1 min-h-0 overflow-y-auto px-4 py-4 pb-8 ailora-panel-scroll space-y-5"
      >
        {activeTab === 'tracks' ? (
          <>
            {/* Top Block: 约定 (Routines) */}
            {orderedRoutines.length > 0 ? (
              <section data-section="commitments" className="space-y-2">
                <div
                  className="text-xs font-medium px-1"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {copy.companionCommitments}
                </div>
                <ul className="space-y-1.5 list-none p-0 m-0">
                  {visibleRoutines.map((rt) => {
                    const isEnabled = rt.enabled === 1;
                    const isOneShot = rt.cron_expr.trim() === '@once';
                    return (
                      <li key={rt.id}>
                        <button
                          type="button"
                          onClick={() => onInspectRoutine?.(rt.id)}
                          className="w-full text-left flex items-start gap-2.5 rounded-xl px-3 py-2.5 text-xs border-0 cursor-pointer "
                          style={{
                            background: 'var(--ailora-surface-elevated)',
                            opacity: isEnabled ? 1 : 0.62,
                          }}
                        >
                          {isOneShot ? (
                            <Clock
                              size={16}
                              aria-hidden="true"
                              className="shrink-0 mt-0.5"
                              style={{ color: 'var(--ailora-accent-indigo)' }}
                            />
                          ) : (
                            <CalendarClock
                              size={16}
                              aria-hidden="true"
                              className="shrink-0 mt-0.5"
                              style={{ color: 'var(--ailora-accent-amber)' }}
                            />
                          )}
                          <span className="min-w-0 flex-1 space-y-0.5">
                            <span className="block truncate font-medium text-[12.5px]">
                              {rt.title}
                            </span>
                            <span
                              className="block text-xs leading-snug"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              {formatCommitmentNextRun(rt.next_run_at, isEnabled, locale, timezone)}
                            </span>
                            <span
                              className="block text-xs leading-snug"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {formatCommitmentCadence(rt.cron_expr, locale)}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {orderedRoutines.length > 3 ? (
                  <button
                    type="button"
                    onClick={() => setShowAllCommitments((v) => !v)}
                    className="w-full text-center py-1 text-xs border-0 bg-transparent cursor-pointer"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    {showAllCommitments
                      ? copy.companionCollapseCommitments
                      : copy.companionShowAllCommitments}
                  </button>
                ) : null}
              </section>
            ) : null}

            {/* Active tasks board (4.5): same runs data, current-state view; hidden when empty */}
            <Suspense fallback={null}>
              <ActiveRunsBoard
                runs={runs}
                requests={requests}
                copy={copy}
                locale={locale}
                timezone={timezone}
                onInspectRun={onInspectRun}
              />
            </Suspense>

            {/* Chronological Date-Grouped Footprints (zero extra header noise) */}
            {groupedRuns.length === 0 && orderedRoutines.length === 0 ? (
              <div
                className="py-10 text-center text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.common.companionQuietDesk}
              </div>
            ) : (
              <div className="space-y-4">
                {groupedRuns.map((bucket, bucketIndex) => {
                  const defaultCollapsed = bucketIndex > 1;
                  const isCollapsed = collapsedDays[bucket.label] ?? defaultCollapsed;
                  return (
                    <section
                      key={bucket.label}
                      data-section="footprint-dates"
                      className="space-y-1.5"
                    >
                      <button
                        type="button"
                        onClick={() => toggleDay(bucket.label, defaultCollapsed)}
                        className="flex items-center gap-1 px-1 py-0.5 text-xs font-medium border-0 bg-transparent cursor-pointer"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {isCollapsed ? (
                          <ChevronRight size={16} aria-hidden="true" />
                        ) : (
                          <ChevronDown size={16} aria-hidden="true" />
                        )}
                        <span>{bucket.label}</span>
                      </button>

                      {!isCollapsed ? (
                        <ul className="space-y-1 list-none p-0 m-0">
                          {bucket.items.map((run) => {
                            const isWaiting =
                              run.status === 'awaiting_approval' || run.status === 'awaiting_user';
                            const isRunning = run.status === 'running' || run.status === 'queued';
                            const rawSubtitle =
                              isRunning || isWaiting
                                ? run.active_step_name || run.summary_md || ''
                                : run.summary_md || run.active_step_name || '';
                            const fallbackSubtitle = rawSubtitle
                              .replace(/[#*`>_~[\]]/g, ' ')
                              .replace(/\s+/g, ' ')
                              .trim();
                            const plan = run.plan;
                            const subtitle =
                              run.has_plan && plan && plan.total > 0
                                ? isRunning
                                  ? `${plan.done}/${plan.total} · ${plan.current_step_title || fallbackSubtitle}`
                                  : copy.common.companionStepsDoneTemplate
                                      .replace('{done}', String(plan.done))
                                      .replace('{total}', String(plan.total))
                                : fallbackSubtitle;
                            return (
                              <li key={run.id}>
                                <button
                                  type="button"
                                  onClick={() => onInspectRun(run.id)}
                                  data-run-id={run.id}
                                  data-status={run.status}
                                  className="w-full flex items-start justify-between gap-2 rounded-xl px-3 py-2.5 text-left text-xs cursor-pointer border-0 "
                                  style={{
                                    background: 'var(--ailora-surface-elevated)',
                                    color: 'var(--ailora-text-primary)',
                                    boxShadow: isWaiting
                                      ? 'inset 2px 0 0 var(--ailora-accent-amber)'
                                      : undefined,
                                  }}
                                >
                                  <div className="min-w-0 flex-1 space-y-0.5">
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      {isWaiting ? (
                                        <Clock
                                          size={16}
                                          className="shrink-0"
                                          style={{ color: 'var(--ailora-accent-amber)' }}
                                          aria-hidden="true"
                                        />
                                      ) : isRunning ? (
                                        <Loader2
                                          size={16}
                                          className="animate-spin motion-reduce:animate-none shrink-0"
                                          style={{ color: 'var(--ailora-accent-indigo)' }}
                                          aria-hidden="true"
                                        />
                                      ) : null}
                                      <span className="truncate font-medium">{run.title}</span>
                                      {isWaiting ? (
                                        <span className="active-run-badge">
                                          {copy.common.companionWaitingBadge}
                                        </span>
                                      ) : null}
                                    </div>
                                    {subtitle ? (
                                      <div
                                        className="truncate text-xs"
                                        style={{ color: 'var(--ailora-text-muted)' }}
                                      >
                                        {subtitle}
                                      </div>
                                    ) : null}
                                  </div>
                                  <span
                                    className="inline-flex items-center gap-1.5 shrink-0 pt-0.5"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    {(run.child_run_count ?? 0) > 0 ? (
                                      <span
                                        className="rounded-full px-1.5 py-0.5 text-xs"
                                        style={{ background: 'var(--ailora-surface-subtle)' }}
                                      >
                                        +{run.child_run_count}
                                      </span>
                                    ) : null}
                                    <span>{formatShortTime(run.updated_at, locale, timezone)}</span>
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            )}
          </>
        ) : null}

        {activeTab === 'requests' ? (
          <section className="space-y-3">
            {visibleReminders.length > 0 ? (
              <div className="space-y-1.5" data-testid="companion-reminders">
                <div className="flex items-center justify-between gap-2 px-1">
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {copy.common.companionReminders}
                  </div>
                  {onDismissAllReminders ? (
                    <button
                      type="button"
                      disabled={dismissingAllReminders}
                      onClick={dismissAllReminders}
                      className="inline-flex items-center justify-center rounded-full px-3 text-xs border-0 cursor-pointer disabled:opacity-50"
                      style={{
                        minHeight: 44,
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {copy.common.companionMarkAllRead}
                    </button>
                  ) : null}
                </div>
                <ul className="space-y-1.5 list-none p-0 m-0">
                  {visibleReminders.map((item) => {
                    const linkedRequest =
                      item.kind === 'run_alert' ? undefined : findRequestForAttention(item);
                    return (
                      <li key={item.id} data-reminder-id={item.id} data-reminder-kind={item.kind}>
                        <div
                          className="flex items-center gap-2 rounded-xl pl-3 pr-1.5 py-1.5 text-xs"
                          style={{
                            background: 'var(--ailora-surface-elevated)',
                            color: 'var(--ailora-text-primary)',
                          }}
                        >
                          {item.kind === 'run_alert' ? (
                            <button
                              type="button"
                              onClick={() => onInspectRun(item.ref_id)}
                              className="min-w-0 flex-1 text-left border-0 bg-transparent p-0 cursor-pointer"
                              style={{ color: 'inherit', minHeight: 44 }}
                            >
                              <span className="block break-words">{item.title}</span>
                            </button>
                          ) : linkedRequest ? (
                            <button
                              type="button"
                              onClick={() => onInspectRequest(linkedRequest.id)}
                              className="min-w-0 flex-1 text-left border-0 bg-transparent p-0 cursor-pointer"
                              style={{ color: 'inherit', minHeight: 44 }}
                            >
                              <span className="block break-words">{item.title}</span>
                            </button>
                          ) : (
                            <span
                              className="min-w-0 flex-1 flex items-center"
                              style={{ minHeight: 44 }}
                            >
                              <span className="block break-words">{item.title}</span>
                            </span>
                          )}
                          {onDismissReminder ? (
                            <button
                              type="button"
                              disabled={dismissingReminderIds.includes(item.id)}
                              aria-label={copy.common.companionReminderDismissAriaTemplate.replace(
                                '{title}',
                                item.title,
                              )}
                              onClick={() => dismissReminder(item)}
                              className="shrink-0 inline-flex items-center justify-center rounded-full px-3 text-xs border-0 cursor-pointer disabled:opacity-50"
                              style={{
                                minHeight: 44,
                                minWidth: 44,
                                background: 'var(--ailora-surface-subtle)',
                                color: 'var(--ailora-text-secondary)',
                              }}
                            >
                              {copy.common.attentionDismissLabel}
                            </button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
            {requests.length === 0 && visibleReminders.length === 0 ? (
              <div
                className="py-10 text-center text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.common.companionRequestsEmpty}
              </div>
            ) : requests.length > 0 ? (
              <ul className="space-y-1.5 list-none p-0 m-0">
                {requests.map((req) => {
                  const isPositive = req.status === 'approved' || req.status === 'answered';
                  const isNegative =
                    req.status === 'denied' || req.status === 'rejected' || req.status === 'stale';
                  const pillBg = isPositive
                    ? 'rgba(61, 116, 87, 0.14)'
                    : isNegative
                      ? 'rgba(179, 69, 59, 0.14)'
                      : req.status === 'pending'
                        ? 'rgba(176, 116, 40, 0.15)'
                        : 'var(--ailora-surface-subtle)';
                  const pillInk = isPositive
                    ? 'var(--ailora-accent-sage)'
                    : isNegative
                      ? 'var(--ailora-accent-danger)'
                      : req.status === 'pending'
                        ? 'var(--ailora-accent-amber)'
                        : 'var(--ailora-text-muted)';

                  return (
                    <li key={req.id}>
                      <button
                        type="button"
                        onClick={() => onInspectRequest(req.id)}
                        className="w-full flex flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left text-xs border-0 cursor-pointer "
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <span className="flex items-start justify-between gap-2">
                          <span className="min-w-0 flex-1 break-words font-medium">
                            {req.title}
                          </span>
                          <span className="flex items-center gap-1.5 shrink-0">
                            <span
                              className="rounded-full px-2 py-0.5 text-xs font-medium"
                              style={{ background: pillBg, color: pillInk }}
                            >
                              {req.dismissed_at
                                ? copy.requestStatus.dismissed
                                : ((copy.requestStatus as Record<string, string>)[req.status] ??
                                  req.status)}
                            </span>
                            <ChevronRight
                              size={16}
                              aria-hidden="true"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            />
                          </span>
                        </span>
                        <span className="flex items-start justify-between gap-2">
                          <span
                            className="min-w-0 flex-1 break-words text-xs"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {req.subtitle ?? ''}
                          </span>
                          <span
                            className="shrink-0 text-right"
                            style={{
                              color: 'var(--ailora-text-muted)',
                              fontSize: 'var(--ailora-text-xs)',
                            }}
                          >
                            <span className="block">
                              {formatDeskDate(req.created_at, locale, timezone)}
                            </span>
                            {req.status === 'pending' ? (
                              <span className="block">
                                {copy.common.companionRequestWaitingTemplate.replace(
                                  '{elapsed}',
                                  formatWaitElapsed(req.created_at, Date.now(), locale),
                                )}
                              </span>
                            ) : null}
                            {req.status === 'pending' &&
                            formatLongPendingHint(req.created_at, Date.now(), locale) ? (
                              <span className="block cp-wait-hint">
                                {formatLongPendingHint(req.created_at, Date.now(), locale)}
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </section>
        ) : null}

        {activeTab === 'personality' ? (
          <section className="space-y-2.5">
            {receiptEntry && onOpenReceipt ? (
              <button
                type="button"
                data-receipt-entry="true"
                onClick={() => onOpenReceipt(receiptEntry.messageId)}
                className="w-full text-left rounded-2xl px-4 py-3.5 cursor-pointer transition-[transform,opacity] hover:-translate-y-0.5 active:scale-[0.99]"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                  boxShadow: '0 2px 10px rgba(0, 0, 0, 0.03)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="ailora-serif text-base font-medium inline-flex items-center gap-2">
                    <Quotes
                      size={16}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-accent-seal)' }}
                    />
                    {copy.receiptEntryTitle}
                  </span>
                  <ChevronRight
                    size={16}
                    aria-hidden="true"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  />
                </div>
                <div
                  className="mt-1.5 text-xs truncate"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {receiptEntry.excerpt?.trim() || copy.receiptEntryDesc}
                </div>
              </button>
            ) : null}
            {(['IDENTITY.md', 'SOUL.md', 'USER.md', 'MEMORY.md'] as const).map((docKey) => {
              const doc = identityDocs.find((d) => d.doc_key === docKey);
              const excerpt = doc ? stripDocExcerpt(doc.content_md) : '';
              return (
                <button
                  key={docKey}
                  type="button"
                  onClick={() => onOpenIdentityDoc(docKey)}
                  className="w-full text-left rounded-2xl px-4 py-3.5 cursor-pointer transition-[transform,opacity] hover:-translate-y-0.5 active:scale-[0.99]"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                    boxShadow: '0 2px 10px rgba(0, 0, 0, 0.03)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="ailora-serif text-base font-medium">
                      {copy.docTitles[docKey]}
                    </span>
                    <span
                      className="h-1.5 w-1.5 rounded-full shrink-0"
                      style={{
                        background:
                          docKey === 'IDENTITY.md'
                            ? 'var(--ailora-accent-seal)'
                            : docKey === 'SOUL.md'
                              ? 'var(--ailora-accent-indigo)'
                              : docKey === 'USER.md'
                                ? 'var(--ailora-accent-amber)'
                                : 'var(--ailora-accent-sage)',
                      }}
                    />
                  </div>
                  {excerpt ? (
                    <div
                      className="mt-1.5 text-xs truncate"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {excerpt}
                    </div>
                  ) : null}
                </button>
              );
            })}
          </section>
        ) : null}

        {activeTab === 'browser' && showBrowserTab ? (
          <section className="space-y-2">
            <div className="text-xs font-medium px-1" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.browserDialogTitle}
            </div>
            {sortedBrowserSessions.length === 0 ? (
              <div className="text-xs px-1" style={{ color: 'var(--ailora-text-muted)' }}>
                {copy.browserEmpty}
              </div>
            ) : (
              <ul className="space-y-1.5 list-none p-0 m-0">
                {sortedBrowserSessions.map((session) => (
                  <li key={session.id}>
                    <button
                      type="button"
                      onClick={() => onInspectBrowserSession?.(session.id)}
                      className="w-full text-left flex items-start gap-2.5 rounded-xl px-3 py-2.5 text-xs border-0 cursor-pointer "
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        opacity: session.state === 'closed' ? 0.62 : 1,
                      }}
                    >
                      <Compass
                        size={16}
                        aria-hidden="true"
                        style={{ color: 'var(--ailora-accent-seal)', marginTop: 2 }}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                          {session.title || session.site || session.url}
                        </span>
                        <span
                          className="block truncate mt-0.5"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {session.site || session.url} · {browserStateLabel(session)}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
      </div>
    </aside>
  );
}
