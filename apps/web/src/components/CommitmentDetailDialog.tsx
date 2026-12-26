import { useEffect, useRef, useState } from 'react';
import { LoaderCircle as Loader2 } from 'lucide-react';
import {
  AnimatedCalendarDays,
  AnimatedChevronDown,
  AnimatedChevronRight,
  AnimatedClock,
  AnimatedPlay,
  AnimatedShieldCheck,
  AnimatedSparkle,
  AnimatedTrash,
  AnimatedX,
  AnimatedBadgeAlert as AlertCircle,
} from './motion/icons/index.js';
import {
  formatCommitmentCadence,
  formatCommitmentNextRun,
  formatDeskDate,
  type CopyBundle,
} from '../lib/i18n.js';
import { Badge } from './ui/badge.js';
import { Button } from './ui/button.js';
import { Separator } from './ui/separator.js';
import { Switch } from './ui/Switch.js';
import { TextureCardStyled } from './cult-ui/texture-card.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import type { LocaleCode, RoutineDetailPayload, RunnerProfileCardRecord } from '../lib/types.js';

export interface RoutineExecutionBackendPatch {
  readonly worker_adapter: 'builtin' | 'acp' | 'a2a';
  readonly target_agent: string | null;
  readonly runner_device_id: string | null;
}

export interface CommitmentDetailDialogProps {
  readonly open: boolean;
  readonly detail: RoutineDetailPayload | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly onRetry?: (() => void) | undefined;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly externalProfiles?: readonly RunnerProfileCardRecord[] | undefined;
  readonly onClose: () => void;
  readonly onToggleEnabled: (routineId: string, enabled: boolean) => Promise<void>;
  readonly onChangePermission: (routineId: string, permissionMode: 'auto' | 'ask') => Promise<void>;
  readonly onChangeExecutionBackend?:
    ((routineId: string, patch: RoutineExecutionBackendPatch) => Promise<void>) | undefined;
  readonly onEditInChat: (seed: string) => void;
  readonly onTriggerNow: (routineId: string) => Promise<void>;
  readonly onDelete: (routineId: string) => Promise<void>;
  readonly onInspectRun: (runId: string) => void;
}

export function CommitmentDetailDialog({
  open,
  detail,
  loading = false,
  error = null,
  onRetry,
  copy,
  locale,
  timezone,
  externalProfiles = [],
  onClose,
  onToggleEnabled,
  onChangePermission,
  onChangeExecutionBackend,
  onEditInChat,
  onTriggerNow,
  onDelete,
  onInspectRun,
}: CommitmentDetailDialogProps) {
  const {
    ref,
    onCancel: onDialogCancel,
    onClickBackdrop,
    dialogProps,
  } = useAiloraDialog(open, onClose);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [sourceExpanded, setSourceExpanded] = useState(false);
  const [sourceCopied, setSourceCopied] = useState(false);
  const copyResetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setConfirmDelete(false);
    setShowAllHistory(false);
    setSourceExpanded(false);
    setSourceCopied(false);
  }, [detail?.routine.id]);

  useEffect(
    () => () => {
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    },
    [],
  );

  const routine = detail?.routine ?? null;
  const config = detail?.config ?? null;
  const history = detail?.history ?? [];
  const sourceText =
    routine?.source_text && routine.source_text.trim()
      ? routine.source_text
      : (config?.intent ?? '');
  const modelNotes =
    routine?.source_text && config?.intent && config.intent.trim() !== sourceText.trim()
      ? config.intent
      : '';

  const visibleHistory = showAllHistory ? history : history.slice(0, 5);
  const isEnabled = routine ? routine.enabled === 1 : false;
  const closedByGoal = routine?.closed_by_goal === true;
  const permissionMode = config?.permission_mode ?? routine?.permission_mode ?? 'auto';
  const currentAdapter = config?.worker_adapter ?? routine?.worker_adapter ?? 'builtin';
  const currentTargetAgent = config?.target_agent ?? routine?.target_agent ?? null;
  const currentRunnerDeviceId = config?.runner_device_id ?? routine?.runner_device_id ?? null;
  const encodeBackendChoice = (
    adapter: string,
    deviceId: string | null | undefined,
    targetAgent: string | null | undefined,
  ): string => {
    if (adapter === 'builtin') return 'builtin';
    return JSON.stringify([adapter, deviceId ?? '', targetAgent ?? '']);
  };
  const availableExternalOptions = externalProfiles
    .filter((profile) => profile.runtime_kind === 'acp' || profile.runtime_kind === 'a2a')
    .map((profile) => {
      const value = encodeBackendChoice(
        profile.runtime_kind,
        profile.runtime_kind === 'acp' ? (profile.runner_device_id ?? '') : '',
        profile.id,
      );
      const sourceTag =
        profile.runtime_kind === 'acp'
          ? profile.runner_device_name || copy.footprint.executionBackendAcpTag
          : copy.footprint.executionBackendA2aTag;
      const offlineTag = profile.online ? '' : copy.footprint.executionBackendOfflineSuffix;
      return {
        value,
        label: `${profile.display_name} · ${sourceTag}${offlineTag}`,
        online: profile.online,
        adapter: profile.runtime_kind as 'acp' | 'a2a',
        targetAgent: profile.id,
        runnerDeviceId: profile.runtime_kind === 'acp' ? (profile.runner_device_id ?? null) : null,
      };
    });
  const currentBackendValue = encodeBackendChoice(
    currentAdapter,
    currentRunnerDeviceId,
    currentTargetAgent,
  );
  const selectedExternalOption = availableExternalOptions.find(
    (opt) => opt.value === currentBackendValue,
  );
  const currentExternalMissing = currentAdapter !== 'builtin' && !selectedExternalOption;
  const executionStatusBadge =
    currentAdapter === 'builtin'
      ? null
      : currentExternalMissing
        ? {
            label: copy.footprint.executionBackendUnavailableBadge,
            color: 'var(--ailora-text-muted)',
            bg: 'var(--ailora-surface-subtle)',
          }
        : selectedExternalOption?.online
          ? {
              label: copy.footprint.executionBackendOnlineBadge,
              color: 'var(--ailora-accent-sage)',
              bg: 'var(--ailora-selection-bg)',
            }
          : {
              label: copy.footprint.executionBackendOfflineBadge,
              color: 'var(--ailora-text-muted)',
              bg: 'var(--ailora-surface-subtle)',
            };
  const cadenceLabel = routine ? formatCommitmentCadence(routine.cron_expr, locale) : '';
  const nextRunLabel = routine
    ? formatCommitmentNextRun(routine.next_run_at, isEnabled, locale, timezone)
    : '';
  const isOneShot = routine ? routine.cron_expr.trim() === '@once' : false;

  const statusMeta = (status: string) => {
    if (status === 'completed') {
      return { dot: 'var(--ailora-accent-sage)', label: copy.footprint.commitmentStatus.completed };
    }
    if (status === 'running' || status === 'queued') {
      return {
        dot: 'var(--ailora-accent-indigo)',
        label: copy.footprint.commitmentStatus.running,
        spin: true,
      };
    }
    if (status === 'awaiting_approval') {
      return { dot: 'var(--ailora-accent-amber)', label: copy.footprint.commitmentStatus.waiting };
    }
    return {
      dot: 'var(--ailora-accent-danger)',
      label: copy.footprint.commitmentStatus.interrupted,
    };
  };

  return (
    <dialog
      ref={ref}
      aria-label={routine?.title ?? copy.companionCommitments}
      className="ailora-dialog ailora-dialog-commitment"
      onCancel={onDialogCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      {routine ? (
        <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
          {/* Header */}
          <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-3 shrink-0">
            <div className="min-w-0 space-y-2">
              <div className="flex items-center gap-2 flex-wrap">
                <Badge variant={isEnabled ? 'default' : 'secondary'}>
                  {closedByGoal
                    ? copy.goalRoutineClosedBadge
                    : isEnabled
                      ? copy.footprint.routineActive
                      : copy.footprint.routinePaused}
                </Badge>
                <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {config?.kind === 'agent'
                    ? copy.footprint.routineKindAgent
                    : isOneShot
                      ? copy.footprint.routineKindOneShot
                      : copy.footprint.routineKindRecurring}
                </span>
              </div>
              <h2 className="ailora-serif text-lg font-medium m-0 leading-snug">{routine.title}</h2>
              <div
                className="flex items-center gap-1.5 text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {isOneShot ? (
                  <AnimatedClock size={16} weight="regular" />
                ) : (
                  <AnimatedCalendarDays size={16} weight="regular" />
                )}
                <span>
                  {copy.watch.nextRunPrefix(nextRunLabel)} · {cadenceLabel}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label={copy.closeLabel}
              className="icon-btn shrink-0"
            >
              <AnimatedX size={18} weight="regular" />
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-2 ailora-panel-scroll space-y-4">
            {sourceText && sourceText !== routine.title ? (
              <div
                className="text-xs leading-relaxed px-3.5 py-2.5 rounded-2xl space-y-1.5"
                data-testid="commitment-source-text"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                <div className="font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.commitmentSourceText}
                </div>
                <p
                  className="m-0 whitespace-pre-wrap break-words"
                  style={sourceExpanded ? undefined : { maxHeight: '4.5em', overflow: 'hidden' }}
                >
                  {sourceText}
                </p>
                {sourceText.length > 120 ? (
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setSourceExpanded((v) => !v)}
                      className="text-xs border-0 bg-transparent p-0 cursor-pointer underline underline-offset-2"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      {sourceExpanded ? copy.commitmentShowLess : copy.commitmentShowFull}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(sourceText).then(() => {
                          setSourceCopied(true);
                          if (copyResetTimerRef.current !== null) {
                            window.clearTimeout(copyResetTimerRef.current);
                          }
                          copyResetTimerRef.current = window.setTimeout(() => {
                            copyResetTimerRef.current = null;
                            setSourceCopied(false);
                          }, 1300);
                        });
                      }}
                      className="text-xs border-0 bg-transparent p-0 cursor-pointer underline underline-offset-2"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      {sourceCopied ? copy.commitmentCopied : copy.commitmentCopyText}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
            {modelNotes ? (
              <div
                className="text-xs leading-relaxed px-3.5 py-2.5 rounded-2xl space-y-1"
                data-testid="commitment-model-notes"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                <div className="font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.commitmentModelNotes}
                </div>
                <p className="m-0 whitespace-pre-wrap break-words">{modelNotes}</p>
              </div>
            ) : null}

            {!isOneShot ? (
              <p
                className="text-xs leading-relaxed m-0"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.footprint.routineScheduleNote}
              </p>
            ) : null}

            {/* Controls Card (Cult UI TextureCard + shadcn Separator + Switch) */}
            <TextureCardStyled>
              <div className="settings-dialog-row">
                <span>{copy.footprint.routineEnabledLabel}</span>
                <Switch
                  checked={isEnabled}
                  onCheckedChange={(next) => {
                    setBusy('toggle');
                    void onToggleEnabled(routine.id, next).finally(() => setBusy(null));
                  }}
                  ariaLabel={copy.footprint.routineEnabledLabel}
                  disabled={busy === 'toggle' || closedByGoal}
                />
              </div>
              <Separator />
              <div className="settings-dialog-row">
                <span className="inline-flex items-center gap-2">
                  <span
                    className="inline-flex shrink-0"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    <AnimatedShieldCheck size={16} weight="regular" />
                  </span>
                  {copy.footprint.permissionsLabel}
                </span>
                <button
                  type="button"
                  disabled={busy === 'perm'}
                  onClick={() => {
                    const nextMode = permissionMode === 'auto' ? 'ask' : 'auto';
                    setBusy('perm');
                    void onChangePermission(routine.id, nextMode).finally(() => setBusy(null));
                  }}
                  className="inline-flex items-center gap-1 text-xs rounded-full px-3 py-1.5 border cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    borderColor: 'var(--ailora-border-strong)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <span>
                    {permissionMode === 'auto'
                      ? copy.footprint.permissionAuto
                      : copy.footprint.permissionAsk}
                  </span>
                  <AnimatedChevronRight size={16} weight="regular" />
                </button>
              </div>
              {config?.kind === 'agent' && onChangeExecutionBackend ? (
                <>
                  <Separator />
                  <div
                    className="flex flex-col items-stretch gap-2 px-4 py-3 text-sm font-medium"
                    data-testid="commitment-execution-backend-row"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span>{copy.footprint.executionBackendLabel}</span>
                      {executionStatusBadge ? (
                        <span
                          className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium shrink-0"
                          data-testid="commitment-execution-status"
                          style={{
                            background: executionStatusBadge.bg,
                            color: executionStatusBadge.color,
                          }}
                        >
                          {executionStatusBadge.label}
                        </span>
                      ) : null}
                    </div>
                    <div className="relative w-full">
                      <select
                        aria-label={copy.footprint.executionBackendLabel}
                        value={currentBackendValue}
                        disabled={busy === 'backend' || closedByGoal}
                        onChange={(e) => {
                          const val = e.target.value;
                          let patch: RoutineExecutionBackendPatch;
                          if (val === 'builtin') {
                            patch = {
                              worker_adapter: 'builtin',
                              target_agent: null,
                              runner_device_id: null,
                            };
                          } else {
                            const found = availableExternalOptions.find((opt) => opt.value === val);
                            if (!found) return;
                            patch = {
                              worker_adapter: found.adapter,
                              target_agent: found.targetAgent,
                              runner_device_id: found.runnerDeviceId,
                            };
                          }
                          setBusy('backend');
                          void onChangeExecutionBackend(routine.id, patch)
                            .catch(() => undefined)
                            .finally(() => setBusy(null));
                        }}
                        className="w-full min-h-[40px] appearance-none truncate overflow-hidden whitespace-nowrap text-xs rounded-full pl-3 pr-8 py-2 border cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-subtle)',
                          borderColor: 'var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <option value="builtin">{copy.footprint.executionBackendBuiltin}</option>
                        {currentExternalMissing ? (
                          <option value={currentBackendValue}>
                            {`${currentTargetAgent ?? currentAdapter.toUpperCase()}${copy.footprint.executionBackendUnavailableSuffix}`}
                          </option>
                        ) : null}
                        {availableExternalOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <span
                        className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 inline-flex"
                        style={{ color: 'var(--ailora-text-muted)' }}
                        aria-hidden="true"
                      >
                        <AnimatedChevronDown size={16} weight="regular" />
                      </span>
                    </div>
                  </div>
                </>
              ) : null}
            </TextureCardStyled>

            {config?.kind === 'agent' &&
            onChangeExecutionBackend &&
            availableExternalOptions.length === 0 ? (
              <p
                className="text-xs leading-relaxed m-0 px-1"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.footprint.executionBackendHint}
              </p>
            ) : null}

            {closedByGoal ? (
              <p
                className="text-xs leading-relaxed m-0 px-1"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.goalRoutinesClosedNote}
              </p>
            ) : null}

            {/* Run History */}
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => setHistoryOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-xs font-medium border-0 bg-transparent px-1 py-1 cursor-pointer"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <span>{copy.footprint.runHistoryHeading}</span>
                {historyOpen ? (
                  <AnimatedChevronDown size={16} weight="regular" />
                ) : (
                  <AnimatedChevronRight size={16} weight="regular" />
                )}
              </button>

              {historyOpen ? (
                history.length === 0 ? (
                  <p className="text-xs px-1 m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {copy.footprint.noRunsRecorded}
                  </p>
                ) : (
                  <div className="space-y-1">
                    <ul className="list-none p-0 m-0 space-y-1">
                      {visibleHistory.map((item) => {
                        const sm = statusMeta(item.status);
                        return (
                          <li key={item.id}>
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onInspectRun(item.id);
                              }}
                              className="w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs border-0 cursor-pointer "
                              style={{ background: 'var(--ailora-surface-paper)' }}
                            >
                              <span className="inline-flex items-center gap-2 min-w-0">
                                {sm.spin ? (
                                  <Loader2
                                    size={16}
                                    className="animate-spin motion-reduce:animate-none shrink-0"
                                    style={{ color: sm.dot }}
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <span
                                    className="inline-block rounded-full shrink-0"
                                    style={{ width: 6, height: 6, background: sm.dot }}
                                    aria-hidden="true"
                                  />
                                )}
                                <span className="truncate font-medium">
                                  {sm.label} ·{' '}
                                  {item.trigger_source === 'manual'
                                    ? copy.watch.triggerManual
                                    : copy.watch.triggerScheduled}
                                </span>
                              </span>
                              <span
                                className="shrink-0 tabular-nums"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {formatDeskDate(item.created_at, locale, timezone)}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    {history.length > 5 ? (
                      <button
                        type="button"
                        onClick={() => setShowAllHistory((v) => !v)}
                        className="w-full text-center py-1.5 text-xs border-0 bg-transparent cursor-pointer"
                        style={{ color: 'var(--ailora-text-secondary)' }}
                      >
                        {showAllHistory
                          ? copy.footprint.historyShowFewer
                          : copy.footprint.historyViewMore(history.length)}
                      </button>
                    ) : null}
                  </div>
                )
              ) : null}
            </div>
          </div>

          {/* Footer Action Stack (shadcn/ui Button) */}
          <div className="border-t border-border/70 px-6 pt-3.5 pb-5 space-y-2 shrink-0">
            <Button
              type="button"
              variant="default"
              size="lg"
              onClick={() => {
                onClose();
                // Seed the composer with the current shape of the commitment so the user
                // edits what is actually scheduled instead of retyping it from scratch.
                const original =
                  routine.source_text?.trim() ||
                  (config?.intent && config.intent.trim() !== routine.title
                    ? config.intent.trim()
                    : '');
                const seed = copy.footprint.editSeed(
                  routine.title,
                  cadenceLabel,
                  nextRunLabel,
                  original,
                );
                onEditInChat(seed);
              }}
              className="w-full"
            >
              <AnimatedSparkle size={16} weight="regular" />
              <span>{copy.footprint.editInChatBtn}</span>
            </Button>

            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={busy === 'run' || closedByGoal}
              onClick={() => {
                if (closedByGoal) return;
                setBusy('run');
                void onTriggerNow(routine.id).finally(() => setBusy(null));
              }}
              className="w-full"
            >
              {busy === 'run' ? (
                <Loader2
                  size={16}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <AnimatedPlay size={16} weight="regular" />
              )}
              <span>{copy.footprint.runNowBtn}</span>
            </Button>

            {confirmDelete ? (
              <div className="flex items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy === 'delete'}
                  onClick={() => {
                    setBusy('delete');
                    void onDelete(routine.id).finally(() => setBusy(null));
                  }}
                  className="rounded-full px-4 py-2 text-xs font-medium border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-accent-danger)',
                    color: '#ffffff',
                  }}
                >
                  {copy.footprint.confirmDeleteBtn}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="rounded-full px-4 py-2 text-xs font-medium border cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    borderColor: 'var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  {copy.cancelAction}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="w-full min-h-[38px] rounded-full text-xs font-medium inline-flex items-center justify-center gap-1.5 border-0 bg-transparent cursor-pointer"
                style={{ color: 'var(--ailora-accent-danger)' }}
              >
                <AnimatedTrash size={16} weight="regular" />
                <span>{copy.footprint.deleteBtn}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
          <div className="flex items-center justify-end px-6 pt-5 pb-3 shrink-0">
            <button
              type="button"
              onClick={onClose}
              aria-label={copy.closeLabel}
              className="icon-btn shrink-0"
            >
              <AnimatedX size={18} weight="regular" />
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-5 ailora-panel-scroll">
            {loading ? (
              <div
                role="status"
                aria-busy="true"
                className="py-10 flex flex-col items-center gap-2 text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <Loader2
                  size={16}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span>{copy.detailLoadingLabel}</span>
              </div>
            ) : error ? (
              <div
                role="alert"
                className="py-10 flex flex-col items-center gap-3 text-xs text-center"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <AlertCircle
                  size={20}
                  style={{ color: 'var(--ailora-accent-danger)' }}
                  aria-hidden="true"
                />
                <span>{error}</span>
                {onRetry ? (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="ailora-btn ailora-btn-paper min-h-[44px] px-4 text-xs"
                  >
                    {copy.retryAction}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </dialog>
  );
}
