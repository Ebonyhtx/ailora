import {
  Suspense,
  lazy,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { LoaderCircle as Loader2, Quote as Quotes } from 'lucide-react';
import {
  AnimatedBell,
  AnimatedCalendarDays,
  AnimatedClock,
  AnimatedCompass,
  AnimatedFootprints,
  AnimatedPencil,
  AnimatedSparkle,
  AnimatedX,
  type MotionIconProps,
  AnimatedChevronDown as ChevronDown,
  AnimatedChevronRight as ChevronRight,
} from './motion/icons/index.js';
import { Tooltip } from './ui/Tooltip.js';
import { ShredderButton } from './reactbits/Shredder.js';
import {
  stripInlineMarkdownForPlainTitle,
  type PresenceState,
  type ProgressState,
} from '@ailora/protocol';
import { formatWaitElapsed, formatLongPendingHint } from '../lib/request-queue.js';
import { buildReminderEntries } from '../lib/attention-reminders.js';
import { prefersReducedMotion } from '../lib/theme.js';
import { MOTION_EASINGS } from '../lib/motion.js';
import { isFinishedOneShot } from '../lib/routine-status.js';
import {
  formatCommitmentCadence,
  formatCommitmentNextRun,
  formatDeskDate,
  formatShortTime,
  type CopyBundle,
} from '../lib/i18n.js';
import { formatRunLiveActivity } from '../lib/copy/footprint.js';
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
  RunLiveActivity,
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
  readonly liveActivityByRunId?: Readonly<Record<string, RunLiveActivity>> | undefined;
  readonly requests: readonly RequestEntry[];
  readonly capsuleItems?: readonly CapsuleItemRecord[] | undefined;
  readonly digestItems?: readonly CapsuleItemRecord[] | undefined;
  readonly threadAlerts?:
    | readonly {
        readonly threadId: string;
        readonly threadTitle: string;
        readonly excerpt: string;
        readonly createdAt: string;
      }[]
    | undefined;
  readonly onOpenThreadAlert?: ((threadId: string) => void) | undefined;
  readonly onDismissThreadAlert?: ((threadId: string) => void) | undefined;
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

const ATOMIC_LIVE_METRIC_RE = /(\b\d+(?:\.\d+)?\s+(?:B|KB|MB|GB|TB)\b|\b\d+\/\d+\b|\b\d+:\d{2}\b)/g;

function renderAtomicLiveSubtitle(subtitle: string): ReactNode {
  const parts = subtitle.split(ATOMIC_LIVE_METRIC_RE);
  if (parts.length === 1) return subtitle;
  return parts.map((part, idx) => {
    if (!part) return null;
    return idx % 2 === 1 ? (
      <span key={idx} className="whitespace-nowrap">
        {part}
      </span>
    ) : (
      part
    );
  });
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
  liveActivityByRunId,
  requests,
  capsuleItems = [],
  digestItems = [],
  threadAlerts = [],
  onOpenThreadAlert,
  onDismissThreadAlert,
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
  const [leavingReminders, setLeavingReminders] = useState<readonly CapsuleItemRecord[]>([]);
  const [sheetDragY, setSheetDragY] = useState(0);
  const sheetDragStartYRef = useRef<number | null>(null);
  const reminderListRef = useRef<HTMLUListElement | null>(null);
  const previousReminderTopsRef = useRef<Map<string, number>>(new Map());
  const previousVisibleRemindersRef = useRef<readonly CapsuleItemRecord[]>([]);
  const previousDisplayedItemsRef = useRef<readonly CapsuleItemRecord[]>([]);

  // Requests/cards already own the 请示 ledger surface. Merge capsule/digest into one
  // deduplicated reminders list for items not backed by a card or a pending request.
  const visibleReminders = useMemo(
    () => buildReminderEntries(capsuleItems, digestItems, requests),
    [capsuleItems, digestItems, requests],
  );
  const leavingReminderIds = useMemo(
    () => new Set(leavingReminders.map((item) => item.id)),
    [leavingReminders],
  );
  const displayedReminders = useMemo(() => {
    const visibleById = new Map(visibleReminders.map((item) => [item.id, item]));
    const leavingById = new Map(leavingReminders.map((item) => [item.id, item]));
    const ordered: Array<{ item: CapsuleItemRecord; leaving: boolean }> = visibleReminders.map(
      (item) => ({ item, leaving: leavingReminderIds.has(item.id) }),
    );
    const indexById = new Map<string, number>();
    ordered.forEach((entry, index) => indexById.set(entry.item.id, index));

    const previous = previousDisplayedItemsRef.current;
    // Rows still fading out are absent from visibleReminders; re-insert each one into its
    // remembered slot relative to the canonical visible order. Visible rows always follow
    // visibleReminders, so a delayed rollback/no-op reconciliation restores a row to its
    // original position instead of appending it at the end.
    const leavingInOrder: CapsuleItemRecord[] = [];
    const queuedLeaving = new Set<string>();
    const queueLeaving = (item: CapsuleItemRecord | undefined) => {
      if (!item || visibleById.has(item.id) || queuedLeaving.has(item.id)) return;
      if (!leavingReminderIds.has(item.id)) return;
      queuedLeaving.add(item.id);
      leavingInOrder.push(item);
    };
    for (const prevItem of previous) queueLeaving(leavingById.get(prevItem.id));
    for (const item of leavingReminders) queueLeaving(item);
    for (const item of leavingInOrder) {
      const prevIndex = previous.findIndex((entry) => entry.id === item.id);
      let insertAt: number | undefined;
      if (prevIndex >= 0) {
        for (let i = prevIndex + 1; i < previous.length; i += 1) {
          const nextEntry = previous[i];
          if (!nextEntry) continue;
          const nextIndex = indexById.get(nextEntry.id);
          if (nextIndex !== undefined) {
            insertAt = nextIndex;
            break;
          }
        }
        if (insertAt === undefined) {
          for (let i = prevIndex - 1; i >= 0; i -= 1) {
            const priorEntry = previous[i];
            if (!priorEntry) continue;
            const priorIndex = indexById.get(priorEntry.id);
            if (priorIndex !== undefined) {
              insertAt = priorIndex + 1;
              break;
            }
          }
        }
      }
      const entry = { item, leaving: true };
      if (insertAt === undefined) {
        ordered.push(entry);
      } else {
        ordered.splice(insertAt, 0, entry);
      }
      indexById.clear();
      ordered.forEach((displayedEntry, index) => indexById.set(displayedEntry.item.id, index));
    }
    return ordered;
  }, [visibleReminders, leavingReminders, leavingReminderIds]);
  useLayoutEffect(() => {
    previousDisplayedItemsRef.current = displayedReminders.map((entry) => entry.item);
  }, [displayedReminders]);

  // Keep dismissed rows in the list long enough to play a GPU-only exit, and drop rows that
  // return from a failed/rolled-back dismissal immediately.
  useLayoutEffect(() => {
    const visibleIds = new Set(visibleReminders.map((item) => item.id));
    const previous = previousVisibleRemindersRef.current;
    const removed = previous.filter((item) => !visibleIds.has(item.id));
    previousVisibleRemindersRef.current = visibleReminders;
    setLeavingReminders((current) => {
      const kept = current.filter((item) => !visibleIds.has(item.id));
      const existing = new Set(kept.map((item) => item.id));
      const added = removed.filter((item) => !existing.has(item.id));
      if (kept.length === current.length && added.length === 0) return current;
      return [...kept, ...added];
    });
  }, [visibleReminders]);

  const reminderLeaveTimersRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const timers = reminderLeaveTimersRef.current;
    const leavingIds = new Set(leavingReminders.map((item) => item.id));
    for (const [id, timer] of timers) {
      if (!leavingIds.has(id)) {
        window.clearTimeout(timer);
        timers.delete(id);
      }
    }
    const reduce = prefersReducedMotion();
    for (const item of leavingReminders) {
      if (timers.has(item.id)) continue;
      const timer = window.setTimeout(
        () => {
          timers.delete(item.id);
          setLeavingReminders((prev) => prev.filter((entry) => entry.id !== item.id));
        },
        reduce ? 0 : 190,
      );
      timers.set(item.id, timer);
    }
  }, [leavingReminders]);
  useEffect(() => {
    const timers = reminderLeaveTimersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Drop cached positions while the reminder list is hidden (other tabs / closed panel) so
  // returning to `请示` never animates from stale off-screen coordinates.
  useEffect(() => {
    if (activeTab !== 'requests' || !open) {
      previousReminderTopsRef.current = new Map();
    }
  }, [activeTab, open]);

  // FLIP compensation: when an exiting row finally leaves layout, remaining rows glide into
  // place with transform-only Web Animations instead of jumping.
  useLayoutEffect(() => {
    const list = reminderListRef.current;
    if (!list) {
      previousReminderTopsRef.current = new Map();
      return;
    }
    const rows = Array.from(list.querySelectorAll<HTMLElement>('li[data-reminder-id]'));
    // Measure layout offsets (offsetTop ignores active transforms) so unrelated re-renders
    // after a removal never cancel or restart an in-flight FLIP animation.
    const nextTops = new Map<string, number>();
    for (const row of rows) {
      const id = row.dataset['reminderId'];
      if (id) nextTops.set(id, row.offsetTop);
    }
    const previous = previousReminderTopsRef.current;
    if (!prefersReducedMotion()) {
      for (const row of rows) {
        if (row.dataset['leaving'] === 'true') continue;
        const id = row.dataset['reminderId'];
        if (!id || typeof row.animate !== 'function') continue;
        const oldTop = previous.get(id);
        if (oldTop !== undefined) {
          const delta = oldTop - (nextTops.get(id) ?? oldTop);
          if (Math.abs(delta) > 0.5) {
            if (typeof row.getAnimations === 'function') {
              for (const animation of row.getAnimations()) {
                if (animation.id === 'reminder-flip') animation.cancel();
              }
            }
            row.animate(
              [
                { transform: `translate3d(0, ${delta}px, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              { duration: 240, easing: MOTION_EASINGS.calm, id: 'reminder-flip' },
            );
          }
        } else if (previous.size > 0) {
          row.animate(
            [
              { opacity: 0, transform: 'translate3d(0, -4px, 0)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0)' },
            ],
            { duration: 180, easing: MOTION_EASINGS.calm, id: 'reminder-flip' },
          );
        }
      }
    }
    previousReminderTopsRef.current = nextTops;
  }, [displayedReminders]);

  const dismissReminder = (item: CapsuleItemRecord) => {
    if (!onDismissReminder || dismissingReminderIds.includes(item.id)) return;
    setDismissingReminderIds((prev) => [...prev, item.id]);
    setLeavingReminders((prev) =>
      prev.some((entry) => entry.id === item.id) ? prev : [...prev, item],
    );
    void Promise.resolve()
      .then(() => onDismissReminder(item))
      .catch(() => undefined)
      .finally(() => setDismissingReminderIds((prev) => prev.filter((entry) => entry !== item.id)));
  };
  const dismissAllReminders = () => {
    if (!onDismissAllReminders || dismissingAllReminders) return;
    setDismissingAllReminders(true);
    setLeavingReminders((prev) => {
      const existing = new Set(prev.map((item) => item.id));
      const added = visibleReminders.filter((item) => !existing.has(item.id));
      return added.length > 0 ? [...prev, ...added] : prev;
    });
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
    readonly Icon: ComponentType<MotionIconProps>;
  }> = [
    { key: 'tracks', label: copy.companionTabTracks, Icon: AnimatedFootprints },
    { key: 'requests', label: copy.companionTabRequests, Icon: AnimatedBell },
    { key: 'personality', label: copy.companionTabPersonality, Icon: AnimatedSparkle },
  ];
  if (showBrowserTab) {
    panelTabs.push({ key: 'browser', label: copy.companionTabBrowser, Icon: AnimatedCompass });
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

  const liveTextByRunId = useMemo(() => {
    const map = new Map<string, string>();
    for (const run of runs) {
      if (run.status !== 'running') continue;
      const activity = liveActivityByRunId?.[run.id] ?? run.live_activity ?? null;
      if (!activity) continue;
      map.set(run.id, formatRunLiveActivity(activity, copy.footprint));
    }
    return map;
  }, [copy.footprint, liveActivityByRunId, runs]);

  const runsForActiveBoard = useMemo(() => {
    if (liveTextByRunId.size === 0) return runs;
    return runs.map((run) => {
      const liveText = liveTextByRunId.get(run.id);
      if (!liveText) return run;
      if (run.has_plan && run.plan && run.plan.total > 0) {
        return {
          ...run,
          plan: {
            ...run.plan,
            current_step_title: liveText,
          },
        };
      }
      return {
        ...run,
        summary_md: liveText,
      };
    });
  }, [liveTextByRunId, runs]);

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

  useEffect(() => {
    if (!open) {
      sheetDragStartYRef.current = null;
      setSheetDragY(0);
    }
  }, [open]);

  return (
    <>
      {open ? (
        <div className="companion-sheet-backdrop" aria-hidden="true" onClick={onClose} />
      ) : null}
      <aside
        aria-label={copy.common.companionPanelAriaLabel}
        aria-hidden={!open}
        inert={!open}
        className="companion-panel"
        data-open={open ? 'true' : 'false'}
        data-progress={progress}
        data-dragging={open && sheetDragY > 0 ? 'true' : 'false'}
        style={open && sheetDragY > 0 ? { transform: `translateY(${sheetDragY}px)` } : undefined}
      >
        <div
          className="companion-sheet-grabber-hit"
          aria-hidden="true"
          onPointerDown={(e) => {
            sheetDragStartYRef.current = e.clientY;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // ignore
            }
          }}
          onPointerMove={(e) => {
            if (sheetDragStartYRef.current === null) return;
            const delta = Math.max(0, e.clientY - sheetDragStartYRef.current);
            setSheetDragY(delta);
          }}
          onPointerUp={(e) => {
            if (sheetDragStartYRef.current === null) return;
            const delta = Math.max(0, e.clientY - sheetDragStartYRef.current);
            sheetDragStartYRef.current = null;
            setSheetDragY(0);
            try {
              if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            } catch {
              // ignore
            }
            if (delta >= 72) {
              onClose();
            }
          }}
          onPointerCancel={() => {
            sheetDragStartYRef.current = null;
            setSheetDragY(0);
          }}
          onLostPointerCapture={() => {
            sheetDragStartYRef.current = null;
            setSheetDragY(0);
          }}
        >
          <div className="companion-sheet-grabber" />
        </div>
        {/* Enlarged Left Companion Portrait + bottom-right Edit Pen */}
        <div className="relative flex flex-col items-center pt-5 pb-4 px-4">
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.closeLabel}
            className="icon-btn companion-panel-close"
          >
            <AnimatedX size={19} weight="regular" />
          </button>

          <div className="companion-portrait-lg">
            <div className="h-full w-full overflow-hidden rounded-[29px] md:rounded-[29px]">
              <CompanionVisual
                presence={presence}
                progress={progress}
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
                <AnimatedPencil size={18} weight="regular" />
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
                  className="icon-btn companion-panel-tab w-full rounded-xl"
                  data-active={activeTab === tabKey ? 'true' : 'false'}
                  style={{
                    background:
                      activeTab === tabKey ? 'var(--ailora-surface-subtle)' : 'transparent',
                    color:
                      activeTab === tabKey
                        ? 'var(--ailora-text-primary)'
                        : 'var(--ailora-text-secondary)',
                  }}
                >
                  <Icon
                    size={21}
                    weight={activeTab === tabKey ? 'fill' : 'regular'}
                    active={activeTab === tabKey}
                  />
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
                            <span
                              className="companion-routine-badge"
                              data-kind={isOneShot ? 'once' : 'recurring'}
                              aria-hidden="true"
                            >
                              {isOneShot ? (
                                <AnimatedClock size={18} weight="regular" />
                              ) : (
                                <AnimatedCalendarDays size={18} weight="regular" />
                              )}
                            </span>
                            <span className="min-w-0 flex-1 space-y-0.5">
                              <span className="block truncate font-medium text-xs">
                                {stripInlineMarkdownForPlainTitle(rt.title)}
                              </span>
                              <span
                                className="block text-xs leading-snug"
                                style={{ color: 'var(--ailora-text-secondary)' }}
                              >
                                {formatCommitmentNextRun(
                                  rt.next_run_at,
                                  isEnabled,
                                  locale,
                                  timezone,
                                )}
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
                  runs={runsForActiveBoard}
                  requests={requests}
                  copy={copy}
                  locale={locale}
                  timezone={timezone}
                  onInspectRun={onInspectRun}
                />
              </Suspense>

              {/* Desktop active browser session handle (when mobile browser tab is hidden) */}
              {!showBrowserTab &&
              sortedBrowserSessions.some((session) => session.state !== 'closed') ? (
                <section
                  className="space-y-1.5"
                  data-section="desktop-active-browsers"
                  aria-label={copy.browserActiveHeading}
                >
                  <div
                    className="text-xs font-medium px-1"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {copy.browserActiveHeading}
                  </div>
                  <ul className="space-y-1.5 list-none p-0 m-0">
                    {sortedBrowserSessions
                      .filter((session) => session.state !== 'closed')
                      .map((session) => (
                        <li key={session.id}>
                          <button
                            type="button"
                            onClick={() => onInspectBrowserSession?.(session.id)}
                            className="ailora-hit w-full text-left flex items-start gap-2.5 rounded-xl px-3 py-2 text-xs border-0 cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-elevated)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            <span
                              className="shrink-0 mt-0.5 inline-flex"
                              style={{ color: 'var(--ailora-accent-indigo)' }}
                            >
                              <AnimatedCompass size={16} weight="regular" />
                            </span>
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
                </section>
              ) : null}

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
                                run.status === 'awaiting_approval' ||
                                run.status === 'awaiting_user';
                              const isRunning = run.status === 'running' || run.status === 'queued';
                              const liveText =
                                run.status === 'running' ? liveTextByRunId.get(run.id) : undefined;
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
                                liveText && run.has_plan && plan && plan.total > 0
                                  ? `${plan.done}/${plan.total} · ${liveText}`
                                  : liveText
                                    ? liveText
                                    : run.has_plan && plan && plan.total > 0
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
                                          <span
                                            className="shrink-0 inline-flex"
                                            style={{ color: 'var(--ailora-accent-amber)' }}
                                          >
                                            <AnimatedClock size={16} weight="regular" />
                                          </span>
                                        ) : isRunning ? (
                                          <Loader2
                                            size={16}
                                            className="animate-spin motion-reduce:animate-none shrink-0"
                                            style={{ color: 'var(--ailora-text-secondary)' }}
                                            aria-hidden="true"
                                          />
                                        ) : null}
                                        <span className="truncate font-medium">
                                          {stripInlineMarkdownForPlainTitle(run.title)}
                                        </span>
                                        {isWaiting ? (
                                          <span className="active-run-badge">
                                            {copy.common.companionWaitingBadge}
                                          </span>
                                        ) : null}
                                      </div>
                                      {subtitle ? (
                                        liveText ? (
                                          <div
                                            data-testid="companion-run-live-activity"
                                            className="line-clamp-2 break-words text-xs leading-snug tabular-nums"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {renderAtomicLiveSubtitle(subtitle)}
                                          </div>
                                        ) : (
                                          <div
                                            className="truncate text-xs tabular-nums"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {subtitle}
                                          </div>
                                        )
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
                                      <span>
                                        {formatShortTime(run.updated_at, locale, timezone)}
                                      </span>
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
            <section className="space-y-4">
              {threadAlerts.length > 0 ? (
                <div className="space-y-1.5" data-testid="companion-thread-alerts">
                  <div
                    className="text-xs font-medium px-1"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {copy.common.companionThreadAlertsTitle}
                  </div>
                  <ul className="space-y-1.5 list-none p-0 m-0">
                    {threadAlerts.map((alert) => (
                      <li
                        key={alert.threadId}
                        className="flex items-center gap-1 rounded-xl pl-3 pr-1 py-1"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => onOpenThreadAlert?.(alert.threadId)}
                          className="flex-1 min-w-0 flex flex-col gap-0.5 text-left text-xs border-0 bg-transparent p-0 py-1 cursor-pointer"
                          style={{ color: 'inherit' }}
                        >
                          <span className="font-medium truncate">{alert.threadTitle}</span>
                          {alert.excerpt ? (
                            <span
                              className="truncate text-xs"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              {alert.excerpt}
                            </span>
                          ) : null}
                        </button>
                        {onDismissThreadAlert ? (
                          <button
                            type="button"
                            aria-label={copy.closeLabel}
                            onClick={() => onDismissThreadAlert(alert.threadId)}
                            className="reminder-dismiss-icon-btn shrink-0"
                          >
                            <AnimatedX size={15} weight="regular" />
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {displayedReminders.length > 0 ? (
                <div className="space-y-2.5" data-testid="companion-reminders">
                  <div className="flex items-center justify-between gap-2 px-1">
                    <div
                      className="text-xs font-medium"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {copy.common.companionReminders}
                    </div>
                    {onDismissAllReminders && visibleReminders.length > 0 ? (
                      <ShredderButton
                        label={copy.common.companionMarkAllRead}
                        disabled={dismissingAllReminders}
                        onShred={dismissAllReminders}
                        className="reminder-mark-all-btn"
                      />
                    ) : null}
                  </div>
                  <ul
                    ref={reminderListRef}
                    className="space-y-1.5 list-none p-0 m-0 flex flex-col gap-1.5"
                  >
                    {displayedReminders.map(({ item, leaving }) => {
                      const isRunBacked =
                        item.kind === 'run_alert' ||
                        item.ref_id.startsWith('run_') ||
                        runs.some((r) => r.id === item.ref_id);
                      const linkedRequest = isRunBacked ? undefined : findRequestForAttention(item);
                      const dismissing = dismissingReminderIds.includes(item.id);
                      return (
                        <li
                          key={item.id}
                          data-reminder-id={item.id}
                          data-reminder-kind={item.kind}
                          data-leaving={leaving ? 'true' : 'false'}
                          className="reminder-row"
                        >
                          <div
                            className="reminder-surface flex items-center gap-2 rounded-xl pl-3 pr-1.5 py-1 text-xs"
                            style={{
                              background: 'var(--ailora-surface-elevated)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            {isRunBacked ? (
                              <button
                                type="button"
                                onClick={() => onInspectRun(item.ref_id)}
                                className="min-w-0 flex-1 text-left border-0 bg-transparent p-0 cursor-pointer"
                                style={{ color: 'inherit', minHeight: 44 }}
                              >
                                <span className="block break-words">
                                  {stripInlineMarkdownForPlainTitle(item.title)}
                                </span>
                              </button>
                            ) : linkedRequest ? (
                              <button
                                type="button"
                                onClick={() => onInspectRequest(linkedRequest.id)}
                                className="min-w-0 flex-1 text-left border-0 bg-transparent p-0 cursor-pointer"
                                style={{ color: 'inherit', minHeight: 44 }}
                              >
                                <span className="block break-words">
                                  {stripInlineMarkdownForPlainTitle(item.title)}
                                </span>
                              </button>
                            ) : (
                              <span
                                className="min-w-0 flex-1 flex items-center"
                                style={{ minHeight: 44 }}
                              >
                                <span className="block break-words">
                                  {stripInlineMarkdownForPlainTitle(item.title)}
                                </span>
                              </span>
                            )}
                            {onDismissReminder ? (
                              <ShredderButton
                                label=""
                                disabled={dismissing}
                                aria-label={copy.common.companionReminderDismissAriaTemplate.replace(
                                  '{title}',
                                  item.title,
                                )}
                                onShred={() => dismissReminder(item)}
                                icon={<AnimatedX size={16} weight="regular" />}
                                className="reminder-dismiss-icon-btn px-0 min-w-[36px] min-h-[36px] justify-center"
                              />
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
              {requests.length === 0 &&
              displayedReminders.length === 0 &&
              threadAlerts.length === 0 ? (
                <div
                  className="py-10 flex flex-col items-center gap-2 text-center text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <img
                    src="/assets/companion/chibi-tea.webp"
                    alt=""
                    width={96}
                    height={96}
                    loading="lazy"
                    decoding="async"
                    aria-hidden="true"
                    className="ailora-ink-cutout"
                  />
                  <span>{copy.common.companionRequestsEmpty}</span>
                </div>
              ) : requests.length > 0 ? (
                <ul
                  className={
                    threadAlerts.length > 0 || displayedReminders.length > 0
                      ? 'space-y-1.5 list-none p-0 m-0 pt-4 border-t border-[color:var(--ailora-border-subtle)]'
                      : 'space-y-1.5 list-none p-0 m-0'
                  }
                >
                  {requests.map((req) => {
                    const isPositive = req.status === 'approved' || req.status === 'answered';
                    const isNegative =
                      req.status === 'denied' ||
                      req.status === 'rejected' ||
                      req.status === 'stale';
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
                          <span className="flex items-center justify-between gap-2">
                            <span className="min-w-0 flex-1 truncate font-medium">
                              {stripInlineMarkdownForPlainTitle(
                                req.title ||
                                  (req.card_kind === 'email_setup'
                                    ? copy.chat.setupEmailDefaultTitle
                                    : req.card_kind === 'external_agent_setup'
                                      ? copy.chat.setupExternalAgentDefaultTitle
                                      : ''),
                              )}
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
                              className="min-w-0 flex-1 line-clamp-2 break-words text-xs leading-relaxed"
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
              <div
                className="text-xs font-medium px-1"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.browserDialogTitle}
              </div>
              {sortedBrowserSessions.length === 0 ? (
                <div
                  className="py-6 flex flex-col items-center gap-2 text-center text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <img
                    src="/assets/companion/chibi-sleep.webp"
                    alt=""
                    width={92}
                    height={92}
                    loading="lazy"
                    decoding="async"
                    aria-hidden="true"
                    className="ailora-ink-cutout"
                  />
                  <span>{copy.browserEmpty}</span>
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
                        <span
                          className="shrink-0 mt-0.5 inline-flex"
                          style={{ color: 'var(--ailora-accent-indigo)' }}
                        >
                          <AnimatedCompass size={18} weight="regular" />
                        </span>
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
    </>
  );
}
