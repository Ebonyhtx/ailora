import { useEffect, useRef, useState } from 'react';
import {
  WarningCircle as AlertCircle,
  CalendarDot as CalendarClock,
  CaretDown as ChevronDown,
  CaretRight as ChevronRight,
  Clock,
  CircleNotch as Loader2,
  Play,
  ShieldCheck,
  Sparkle as Sparkles,
  Trash as Trash2,
  X,
} from '@phosphor-icons/react';
import {
  formatCommitmentCadence,
  formatCommitmentNextRun,
  formatDeskDate,
  type CopyBundle,
} from '../lib/i18n.js';
import { Switch } from './ui/Switch.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import type { LocaleCode, RoutineDetailPayload } from '../lib/types.js';

export interface CommitmentDetailDialogProps {
  readonly open: boolean;
  readonly detail: RoutineDetailPayload | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly onRetry?: (() => void) | undefined;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly onClose: () => void;
  readonly onToggleEnabled: (routineId: string, enabled: boolean) => Promise<void>;
  readonly onChangePermission: (routineId: string, permissionMode: 'auto' | 'ask') => Promise<void>;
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
  onClose,
  onToggleEnabled,
  onChangePermission,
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
  const isEn = locale === 'en-US';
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
  const cadenceLabel = routine ? formatCommitmentCadence(routine.cron_expr, locale) : '';
  const nextRunLabel = routine
    ? formatCommitmentNextRun(routine.next_run_at, isEnabled, locale, timezone)
    : '';
  const isOneShot = routine ? routine.cron_expr.trim() === '@once' : false;

  const statusMeta = (status: string) => {
    if (status === 'completed') {
      return { dot: 'var(--ailora-accent-sage)', label: isEn ? 'Completed' : '已送达' };
    }
    if (status === 'running' || status === 'queued') {
      return { dot: 'var(--ailora-accent-indigo)', label: isEn ? 'Running' : '执行中', spin: true };
    }
    if (status === 'awaiting_approval') {
      return { dot: 'var(--ailora-accent-amber)', label: isEn ? 'Waiting' : '等你点头' };
    }
    return { dot: 'var(--ailora-accent-danger)', label: isEn ? 'Interrupted' : '未完成' };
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
        <div className="flex flex-col h-full min-h-0">
          {/* Header */}
          <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-3 shrink-0">
            <div className="min-w-0 space-y-2">
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium"
                  style={{
                    background: isEnabled
                      ? 'var(--ailora-accent-ink)'
                      : 'var(--ailora-surface-subtle)',
                    color: isEnabled ? 'var(--ailora-user-bubble-ink)' : 'var(--ailora-text-muted)',
                  }}
                >
                  {closedByGoal
                    ? copy.goalRoutineClosedBadge
                    : isEnabled
                      ? isEn
                        ? 'Active'
                        : '已启用'
                      : isEn
                        ? 'Paused'
                        : '已暂停'}
                </span>
                <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {config?.kind === 'agent'
                    ? isEn
                      ? 'Agent routine'
                      : '定期代办'
                    : isOneShot
                      ? isEn
                        ? 'Reminder'
                        : '单次提醒'
                      : isEn
                        ? 'Reminder'
                        : '周期提醒'}
                </span>
              </div>
              <h2 className="ailora-serif text-[20px] font-medium m-0 leading-snug">
                {routine.title}
              </h2>
              <div
                className="flex items-center gap-1.5 text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {isOneShot ? (
                  <Clock size={16} aria-hidden="true" />
                ) : (
                  <CalendarClock size={16} aria-hidden="true" />
                )}
                <span>
                  {isEn ? `Next ${nextRunLabel}` : `下次 ${nextRunLabel}`} · {cadenceLabel}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label={copy.closeLabel}
              className="icon-btn shrink-0"
            >
              <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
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
                      className="text-[11px] border-0 bg-transparent p-0 cursor-pointer underline underline-offset-2"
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
                      className="text-[11px] border-0 bg-transparent p-0 cursor-pointer underline underline-offset-2"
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
                className="text-[11px] leading-relaxed m-0"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {isEn
                  ? 'Runs on schedule in the background — this is not a live watcher; the next check time is shown above.'
                  : '按上面的节奏在后台到点执行，不是实时监控；下一次执行时间看上方即可。'}
              </p>
            ) : null}

            {/* Controls Card (Enabled + Permission) */}
            <div
              className="rounded-2xl divide-y"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-subtle)',
              }}
            >
              <div className="flex items-center justify-between gap-3 px-4 py-3">
                <span className="text-sm font-medium">{isEn ? 'Enabled' : '已启用'}</span>
                <Switch
                  checked={isEnabled}
                  onCheckedChange={(next) => {
                    setBusy('toggle');
                    void onToggleEnabled(routine.id, next).finally(() => setBusy(null));
                  }}
                  ariaLabel={isEn ? 'Enabled' : '已启用'}
                  disabled={busy === 'toggle' || closedByGoal}
                />
              </div>

              <div
                className="flex items-center justify-between gap-3 px-4 py-3"
                style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
              >
                <span className="inline-flex items-center gap-1.5 text-sm font-medium">
                  <ShieldCheck
                    size={16}
                    aria-hidden="true"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  />
                  {isEn ? 'Permissions' : '权限'}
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
                    background: 'var(--ailora-surface-paper)',
                    borderColor: 'var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  <span>
                    {permissionMode === 'auto'
                      ? isEn
                        ? 'Run quietly'
                        : '按时自动执行'
                      : isEn
                        ? 'Ask first'
                        : '涉及动作先请示'}
                  </span>
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              </div>
            </div>

            {closedByGoal ? (
              <p
                className="text-[11px] leading-relaxed m-0 px-1"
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
                <span>{isEn ? 'Run history' : '运行记录'}</span>
                {historyOpen ? (
                  <ChevronDown size={16} aria-hidden="true" />
                ) : (
                  <ChevronRight size={16} aria-hidden="true" />
                )}
              </button>

              {historyOpen ? (
                history.length === 0 ? (
                  <p className="text-xs px-1 m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {isEn ? 'No runs recorded yet.' : '还没有触发记录。'}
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
                                    ? isEn
                                      ? 'manual'
                                      : '手动触发'
                                    : isEn
                                      ? 'scheduled'
                                      : '按时触发'}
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
                          ? isEn
                            ? 'Show fewer'
                            : '收起记录'
                          : isEn
                            ? `View more (${history.length})`
                            : `查看更多（共 ${history.length} 次）`}
                      </button>
                    ) : null}
                  </div>
                )
              ) : null}
            </div>
          </div>

          {/* Footer Action Stack */}
          <div className="px-6 pt-3 pb-5 space-y-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                onClose();
                // Seed the composer with the current shape of the commitment so the user
                // edits what is actually scheduled instead of retyping it from scratch.
                const original =
                  routine.source_text?.trim() ||
                  (config?.intent && config.intent.trim() !== routine.title
                    ? config.intent.trim()
                    : '');
                const seed = isEn
                  ? `Adjust my commitment "${routine.title}" (${cadenceLabel}, next: ${nextRunLabel})${original ? ` — original request: ${original}` : ''}: `
                  : `帮我调整约定「${routine.title}」（${cadenceLabel}，下次：${nextRunLabel}）${original ? `，原话：${original}` : ''}：`;
                onEditInChat(seed);
              }}
              className="w-full min-h-[44px] rounded-full text-sm font-medium inline-flex items-center justify-center gap-2 border-0 cursor-pointer"
              style={{
                background: 'var(--ailora-accent-ink)',
                color: 'var(--ailora-user-bubble-ink)',
              }}
            >
              <Sparkles size={16} aria-hidden="true" className="ailora-sig sig-sparkle" />
              <span>{isEn ? 'Edit in chat' : '在聊天中编辑'}</span>
            </button>

            <button
              type="button"
              disabled={busy === 'run' || closedByGoal}
              onClick={() => {
                if (closedByGoal) return;
                setBusy('run');
                void onTriggerNow(routine.id).finally(() => setBusy(null));
              }}
              className="w-full min-h-[44px] rounded-full text-sm font-medium inline-flex items-center justify-center gap-2 border cursor-pointer"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-subtle)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              {busy === 'run' ? (
                <Loader2
                  size={16}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <Play size={16} aria-hidden="true" />
              )}
              <span>{isEn ? 'Run now' : '立即运行'}</span>
            </button>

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
                  {isEn ? 'Confirm delete' : '确认删除'}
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
                  {isEn ? 'Cancel' : '取消'}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="w-full min-h-[38px] rounded-full text-xs font-medium inline-flex items-center justify-center gap-1.5 border-0 bg-transparent cursor-pointer"
                style={{ color: 'var(--ailora-accent-danger)' }}
              >
                <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                <span>{isEn ? 'Delete' : '删除'}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col h-full min-h-0">
          <div className="flex items-center justify-end px-6 pt-5 pb-3 shrink-0">
            <button
              type="button"
              onClick={onClose}
              aria-label={copy.closeLabel}
              className="icon-btn shrink-0"
            >
              <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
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
