import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  Download,
  ExternalLink,
  Globe,
  KeyRound,
  Laptop,
  LoaderCircle as Loader2,
  Play,
  Square,
  X,
} from 'lucide-react';
import { buildRunnerPairCommand } from '@ailora/protocol';
import {
  AnimatedCheck as Check,
  AnimatedCopy as Copy,
  AnimatedRefreshCw as RefreshCw,
} from '../motion/icons/index.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../motion-primitives/disclosure.js';
import { CodeSlots } from '../reactbits/CodeSlots.js';
import { formatLocalizedError } from '../../lib/errors.js';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../lib/copy/settings.js';
import type {
  DetectedExternalAgentRecord,
  HostAgentCredentialEnvVar,
  HostAgentInstallJobRecord,
  HostAgentLoginMode,
  HostAgentLoginSessionRecord,
  LocaleCode,
  LocalHostRunnerStatusRecord,
  RunnerDeviceRecord,
  RunnerPairingCodePayload,
  RunnerProfileCardRecord,
} from '../../lib/types.js';

export interface ExternalAgentsCardProps {
  readonly copy: SettingsCopyBundle;
  readonly locale: LocaleCode;
  readonly runnerEnabled: boolean;
  readonly runnerDevices: readonly RunnerDeviceRecord[];
  readonly runnerPublicOrigin: string | null;
  readonly runnerAllowInsecureLoopback: boolean;
  readonly localHostRunner?: LocalHostRunnerStatusRecord | null | undefined;
  readonly externalProfiles: readonly RunnerProfileCardRecord[];
  readonly hostAgents?: readonly DetectedExternalAgentRecord[] | undefined;
  readonly hostAgentsLoading: boolean;
  readonly hostAgentsError: boolean;
  readonly latestRunnerPairing: RunnerPairingCodePayload | null;
  readonly copiedField: string | null;
  readonly onCopyText: (key: string, text: string) => void;
  readonly formatTime: (iso: string) => string;
  readonly formatDay: (iso: string) => string;
  readonly nowMs: number;
  readonly onRefreshHostAgents?: ((force?: boolean) => Promise<void>) | undefined;
  readonly onCreateRunnerPairing?: (() => Promise<void>) | undefined;
  readonly onRevokeRunnerDevice?: ((id: string) => Promise<void>) | undefined;
  readonly onEnableLocalHostRunner?: (() => Promise<void>) | undefined;
  readonly onDisableLocalHostRunner?: (() => Promise<void>) | undefined;
  readonly onInstallHostAgent?:
    ((agentId: string, bridgeOnly: boolean) => Promise<HostAgentInstallJobRecord>) | undefined;
  readonly onPollHostAgentInstall?:
    ((agentId: string) => Promise<HostAgentInstallJobRecord | null>) | undefined;
  readonly onStartHostAgentLogin?:
    | ((agentId: string, mode: HostAgentLoginMode) => Promise<HostAgentLoginSessionRecord>)
    | undefined;
  readonly onSubmitHostAgentLogin?:
    | ((
        agentId: string,
        input: {
          readonly session_id?: string | undefined;
          readonly mode?: HostAgentLoginMode | undefined;
          readonly code?: string | undefined;
          readonly callback_url?: string | undefined;
          readonly api_key?: string | undefined;
          readonly env_var?: HostAgentCredentialEnvVar | undefined;
        },
      ) => Promise<HostAgentLoginSessionRecord>)
    | undefined;
  readonly onPollHostAgentLogin?:
    ((agentId: string) => Promise<HostAgentLoginSessionRecord | null>) | undefined;
  readonly onCancelHostAgentLogin?:
    ((agentId: string, sessionId?: string | undefined) => Promise<void>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

function isSafeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function ExternalAgentsCard({
  copy,
  locale,
  runnerEnabled,
  runnerDevices,
  runnerPublicOrigin,
  runnerAllowInsecureLoopback,
  localHostRunner = null,
  externalProfiles,
  hostAgents,
  hostAgentsLoading,
  hostAgentsError,
  latestRunnerPairing,
  copiedField,
  onCopyText,
  formatTime,
  formatDay,
  nowMs,
  onRefreshHostAgents,
  onCreateRunnerPairing,
  onRevokeRunnerDevice,
  onEnableLocalHostRunner,
  onDisableLocalHostRunner,
  onInstallHostAgent,
  onPollHostAgentInstall,
  onStartHostAgentLogin,
  onSubmitHostAgentLogin,
  onPollHostAgentLogin,
  onCancelHostAgentLogin,
  onNotify,
}: ExternalAgentsCardProps) {
  const d = copy.settings.devices;
  const [manualPairingOpen, setManualPairingOpen] = useState(false);
  const [hostAgentsOpen, setHostAgentsOpen] = useState(false);
  const [creatingRunnerPairing, setCreatingRunnerPairing] = useState(false);
  const [confirmRunnerRevokeId, setConfirmRunnerRevokeId] = useState<string | null>(null);
  const [revokingRunnerId, setRevokingRunnerId] = useState<string | null>(null);
  const [togglingLocalHost, setTogglingLocalHost] = useState<'enable' | 'disable' | null>(null);

  // 1-click install state
  const [confirmInstallId, setConfirmInstallId] = useState<string | null>(null);
  const [installJobs, setInstallJobs] = useState<Record<string, HostAgentInstallJobRecord>>({});
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null);

  // In-app headless login drawer state
  const [openLoginAgentId, setOpenLoginAgentId] = useState<string | null>(null);
  const [loginModeByAgent, setLoginModeByAgent] = useState<Record<string, HostAgentLoginMode>>({});
  const [loginSessionByAgent, setLoginSessionByAgent] = useState<
    Record<string, HostAgentLoginSessionRecord>
  >({});
  const [submittedPollingByAgent, setSubmittedPollingByAgent] = useState<Record<string, string>>(
    {},
  );
  const [loginBusyByAgent, setLoginBusyByAgent] = useState<Record<string, boolean>>({});
  const loginOpSeqRef = useRef<Record<string, number>>({});
  const [loginCodeInput, setLoginCodeInput] = useState('');
  const [loginCallbackInput, setLoginCallbackInput] = useState('');
  const [loginKeyInput, setLoginKeyInput] = useState('');
  const [loginEnvVar, setLoginEnvVar] = useState<HostAgentCredentialEnvVar | ''>('');

  const beginAgentLoginOp = (agentId: string): number => {
    const seq = (loginOpSeqRef.current[agentId] ?? 0) + 1;
    loginOpSeqRef.current[agentId] = seq;
    setLoginBusyByAgent((prev) => ({ ...prev, [agentId]: true }));
    return seq;
  };
  const endAgentLoginOp = (agentId: string, seq: number): void => {
    if (!mountedRef.current || loginOpSeqRef.current[agentId] !== seq) return;
    setLoginBusyByAgent((prev) => {
      if (!prev[agentId]) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
  };

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const installJobsRef = useRef(installJobs);
  installJobsRef.current = installJobs;

  const loginSessionsRef = useRef(loginSessionByAgent);
  loginSessionsRef.current = loginSessionByAgent;

  const cancelledLoginSessionIdsRef = useRef<Set<string>>(new Set());

  const pollingRefs = useRef({
    onPollHostAgentInstall,
    onPollHostAgentLogin,
    onRefreshHostAgents,
    onNotify,
    hostAgents,
    d,
  });
  pollingRefs.current = {
    onPollHostAgentInstall,
    onPollHostAgentLogin,
    onRefreshHostAgents,
    onNotify,
    hostAgents,
    d,
  };

  const displayLocalizedError = (raw: string | null | undefined, fallback: string): string => {
    const cleaned = raw?.trim().slice(0, 180);
    if (!cleaned) return fallback;
    if (locale.startsWith('zh')) {
      return /[\u4e00-\u9fff]/.test(cleaned) ? cleaned : fallback;
    }
    return cleaned;
  };

  const rawErrorDetailForZh = (raw: string | null | undefined): string | null => {
    if (!locale.startsWith('zh')) return null;
    const cleaned = raw?.trim().slice(0, 240);
    if (!cleaned || /[\u4e00-\u9fff]/.test(cleaned)) return null;
    return cleaned;
  };

  // Poll active installation jobs cleanly until terminal
  const runningInstallIds = Object.values(installJobs)
    .filter((job) => job.status === 'running')
    .map((job) => `${job.agent_id}:${job.job_id}`)
    .sort()
    .join(',');

  useEffect(() => {
    if (!runningInstallIds) return;
    let cancelled = false;
    const inFlight = new Set<string>();
    const entries = runningInstallIds
      .split(',')
      .filter(Boolean)
      .map((pair) => {
        const idx = pair.indexOf(':');
        return { agentId: pair.slice(0, idx), jobId: pair.slice(idx + 1) };
      });

    const timer = window.setInterval(() => {
      const {
        onPollHostAgentInstall: pollFn,
        onRefreshHostAgents: refreshFn,
        onNotify: notifyFn,
        hostAgents: agents,
        d: copyDevices,
      } = pollingRefs.current;
      if (!pollFn) return;
      for (const { agentId, jobId } of entries) {
        if (inFlight.has(agentId)) continue;
        inFlight.add(agentId);
        void pollFn(agentId)
          .then((job) => {
            if (!mountedRef.current || cancelled || !job) return;
            const current = installJobsRef.current[agentId];
            if (!current || current.job_id !== jobId || job.job_id !== jobId) return;
            const wasRunning = current.status === 'running';
            setInstallJobs((prev) => {
              const latest = prev[agentId];
              if (!latest || latest.job_id !== jobId) return prev;
              return { ...prev, [agentId]: job };
            });
            if (wasRunning && job.status === 'completed') {
              const name = agents?.find((a) => a.id === agentId)?.display_name ?? agentId;
              notifyFn(
                formatSettingsCopy(copyDevices.hostInstallDoneToastTemplate, { name }),
                'info',
              );
              void refreshFn?.(true).catch(() => undefined);
            } else if (wasRunning && job.status === 'failed') {
              const name = agents?.find((a) => a.id === agentId)?.display_name ?? agentId;
              notifyFn(
                formatSettingsCopy(copyDevices.hostInstallFailedToastTemplate, { name }),
                'error',
              );
              setExpandedLogId(agentId);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            inFlight.delete(agentId);
          });
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [runningInstallIds]);

  // Poll active device_code / awaiting_browser login sessions (and slow-completing submitted
  // code/callback sessions) cleanly until terminal
  const pollingLoginIds = Object.values(loginSessionByAgent)
    .filter(
      (s) =>
        s.status === 'starting' ||
        s.status === 'awaiting_browser' ||
        ((s.status === 'awaiting_code' || s.status === 'awaiting_callback') &&
          submittedPollingByAgent[s.agent_id] === s.session_id),
    )
    .map((s) => `${s.agent_id}:${s.session_id}`)
    .sort()
    .join(',');

  useEffect(() => {
    if (!pollingLoginIds) return;
    let cancelled = false;
    const inFlight = new Set<string>();
    const entries = pollingLoginIds
      .split(',')
      .filter(Boolean)
      .map((pair) => {
        const idx = pair.indexOf(':');
        return { agentId: pair.slice(0, idx), sessionId: pair.slice(idx + 1) };
      });

    const timer = window.setInterval(() => {
      const {
        onPollHostAgentLogin: pollFn,
        onRefreshHostAgents: refreshFn,
        onNotify: notifyFn,
        hostAgents: agents,
        d: copyDevices,
      } = pollingRefs.current;
      if (!pollFn) return;
      for (const { agentId, sessionId } of entries) {
        if (inFlight.has(agentId) || cancelledLoginSessionIdsRef.current.has(sessionId)) continue;
        inFlight.add(agentId);
        void pollFn(agentId)
          .then((session) => {
            if (!mountedRef.current || cancelled || !session) return;
            if (cancelledLoginSessionIdsRef.current.has(session.session_id)) return;
            const current = loginSessionsRef.current[agentId];
            if (!current || current.session_id !== sessionId || session.session_id !== sessionId) {
              return;
            }
            const wasActive =
              current.status === 'starting' ||
              current.status === 'awaiting_browser' ||
              current.status === 'awaiting_code' ||
              current.status === 'awaiting_callback';
            setLoginSessionByAgent((prev) => {
              const latest = prev[agentId];
              if (!latest || latest.session_id !== sessionId) return prev;
              if (cancelledLoginSessionIdsRef.current.has(session.session_id)) return prev;
              return { ...prev, [agentId]: session };
            });
            if (
              session.status === 'completed' ||
              session.status === 'failed' ||
              session.status === 'cancelled'
            ) {
              setSubmittedPollingByAgent((prev) => {
                if (prev[agentId] !== sessionId) return prev;
                const next = { ...prev };
                delete next[agentId];
                return next;
              });
            }
            if (wasActive && session.status === 'completed') {
              const name = agents?.find((a) => a.id === agentId)?.display_name ?? agentId;
              notifyFn(
                formatSettingsCopy(copyDevices.hostLoginDoneToastTemplate, { name }),
                'info',
              );
              setOpenLoginAgentId((cur) => (cur === agentId ? null : cur));
              void refreshFn?.(true).catch(() => undefined);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            inFlight.delete(agentId);
          });
      }
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [pollingLoginIds]);

  const anyInstalling = Object.values(installJobs).some((job) => job.status === 'running');

  const activeRunnerDevices = runnerDevices.filter((dev) => !dev.revoked_at);
  const localHostDeviceId =
    onEnableLocalHostRunner && localHostRunner?.enabled
      ? (localHostRunner.device_id ?? null)
      : null;
  const visibleRunnerDevices = localHostDeviceId
    ? activeRunnerDevices.filter((dev) => dev.id !== localHostDeviceId)
    : activeRunnerDevices;
  const hiddenLocalRunnerDevice = localHostDeviceId
    ? (activeRunnerDevices.find((dev) => dev.id === localHostDeviceId) ?? null)
    : null;
  const runnerCodeExpired = Boolean(
    latestRunnerPairing && Date.parse(latestRunnerPairing.expires_at) <= nowMs,
  );
  const sortedHostAgents = hostAgents
    ? [...hostAgents].sort((a, b) => {
        const rank = (status: DetectedExternalAgentRecord['status']) =>
          status === 'ready' ? 0 : status === 'needs_bridge' ? 1 : 2;
        return rank(a.status) - rank(b.status);
      })
    : undefined;
  const readyHostCount = (hostAgents ?? []).filter((item) => item.status === 'ready').length;

  const loginModeLabel = (mode: HostAgentLoginMode): string => {
    if (mode === 'device_code') return d.hostLoginModeDevice;
    if (mode === 'oauth_code_paste') return d.hostLoginModeCode;
    if (mode === 'oauth_callback_replay') return d.hostLoginModeCallback;
    return d.hostLoginModeKey;
  };

  const openLoginForAgent = (item: DetectedExternalAgentRecord) => {
    const modes = item.login_modes ?? [];
    if (modes.length === 0) return;
    if (openLoginAgentId === item.id) {
      setOpenLoginAgentId(null);
      return;
    }
    const defaultMode = loginModeByAgent[item.id] ?? modes[0]!;
    setLoginModeByAgent((prev) => ({ ...prev, [item.id]: defaultMode }));
    setLoginCodeInput('');
    setLoginCallbackInput('');
    setLoginKeyInput('');
    setLoginEnvVar(item.credential_env_options?.[0]?.env_var ?? '');
    setOpenLoginAgentId(item.id);
  };

  return (
    <section className="settings-card space-y-3" data-testid="runner-devices-section">
      <div className="settings-card-head settings-card-head-row">
        <div>
          <div className="settings-eyebrow">{d.runnerEyebrow}</div>
          <h4 className="settings-card-title">{d.runnerTitle}</h4>
          <p className="settings-card-desc">{d.runnerDesc}</p>
        </div>
      </div>

      {!runnerEnabled ? (
        <div className="settings-empty">{d.runnerDisabled}</div>
      ) : (
        <>
          {/* ADR-0102: Zero-terminal 1-click same-host managed runner card */}
          {onEnableLocalHostRunner ? (
            <div
              className="rounded-xl px-3.5 py-3 border space-y-2.5"
              style={{
                background: 'var(--ailora-surface-paper)',
                borderColor: 'var(--ailora-border-subtle)',
              }}
              data-testid="local-host-runner-card"
            >
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                <div className="min-w-0 space-y-1 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className="text-sm font-medium"
                      style={{ color: 'var(--ailora-text-primary)' }}
                    >
                      {d.localHostTitle}
                    </span>
                    <span
                      className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap shrink-0"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: localHostRunner?.online
                          ? 'var(--ailora-accent-sage)'
                          : localHostRunner?.enabled
                            ? 'var(--ailora-accent-amber)'
                            : 'var(--ailora-text-muted)',
                      }}
                    >
                      {localHostRunner?.online
                        ? d.localHostOnlineBadge
                        : localHostRunner?.enabled
                          ? d.localHostStartingBadge
                          : d.localHostStoppedBadge}
                    </span>
                  </div>
                  <p
                    className="text-xs m-0 leading-relaxed"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {d.localHostDesc}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0 flex-wrap">
                  <button
                    type="button"
                    disabled={
                      togglingLocalHost !== null ||
                      (!localHostRunner?.enabled &&
                        readyHostCount === 0 &&
                        hostAgents !== undefined)
                    }
                    onClick={() => {
                      setTogglingLocalHost('enable');
                      void onEnableLocalHostRunner()
                        .then(() => onNotify(d.localHostEnabledToast, 'info'))
                        .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                        .finally(() => setTogglingLocalHost(null));
                    }}
                    className="settings-btn settings-btn-primary settings-btn-small"
                  >
                    {togglingLocalHost === 'enable' ? (
                      <Loader2
                        size={14}
                        className="animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : localHostRunner?.enabled ? (
                      <RefreshCw size={14} aria-hidden="true" />
                    ) : (
                      <Play size={14} aria-hidden="true" />
                    )}
                    <span>
                      {togglingLocalHost === 'enable'
                        ? d.localHostEnablingBtn
                        : localHostRunner?.enabled
                          ? d.localHostSyncBtn
                          : d.localHostEnableBtn}
                    </span>
                  </button>

                  {localHostRunner?.enabled && onDisableLocalHostRunner ? (
                    <button
                      type="button"
                      disabled={togglingLocalHost !== null}
                      onClick={() => {
                        setTogglingLocalHost('disable');
                        void onDisableLocalHostRunner()
                          .then(() => onNotify(d.localHostDisabledToast, 'info'))
                          .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                          .finally(() => setTogglingLocalHost(null));
                      }}
                      className="settings-btn settings-btn-quiet settings-btn-small"
                    >
                      {togglingLocalHost === 'disable' ? (
                        <Loader2
                          size={14}
                          className="animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : (
                        <Square size={13} aria-hidden="true" />
                      )}
                      <span>
                        {togglingLocalHost === 'disable'
                          ? d.localHostDisablingBtn
                          : d.localHostDisableBtn}
                      </span>
                    </button>
                  ) : null}
                </div>
              </div>

              {!localHostRunner?.enabled && hostAgents !== undefined && readyHostCount === 0 ? (
                <p className="text-xs m-0" style={{ color: 'var(--ailora-text-secondary)' }}>
                  {d.localHostNeedCliHint}
                </p>
              ) : null}

              {localHostRunner?.enabled &&
              (localHostRunner.workspaces.length > 0 || hiddenLocalRunnerDevice) ? (
                <details className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  <summary className="cursor-pointer select-none min-h-[44px] py-3 leading-snug">
                    {d.localHostDetailsToggle}
                  </summary>
                  <div className="mt-2 space-y-1.5">
                    {localHostRunner.workspaces.length > 0 ? (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span>{d.localHostWorkspacePrefix}</span>
                        {localHostRunner.workspaces.slice(0, 2).map((ws) => (
                          <span
                            key={ws}
                            title={ws}
                            className="inline-block max-w-full truncate rounded-full px-2 py-0.5 border"
                            style={{
                              background: 'var(--ailora-surface-elevated)',
                              borderColor: 'var(--ailora-border-subtle)',
                              color: 'var(--ailora-text-secondary)',
                            }}
                          >
                            {ws}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {hiddenLocalRunnerDevice ? (
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span>
                          {hiddenLocalRunnerDevice.display_name} ·{' '}
                          {formatSettingsCopy(d.runnerProfilesTemplate, {
                            count: hiddenLocalRunnerDevice.profiles.length,
                          })}{' '}
                          · {d.runnerLastSeenPrefix}
                          {formatTime(
                            hiddenLocalRunnerDevice.last_seen_at ??
                              hiddenLocalRunnerDevice.paired_at,
                          )}
                        </span>
                      </div>
                    ) : null}
                  </div>
                </details>
              ) : null}

              {localHostRunner?.last_error ? (
                <div className="space-y-1">
                  <div
                    role="alert"
                    className="text-xs"
                    style={{ color: 'var(--ailora-accent-danger)' }}
                  >
                    {displayLocalizedError(localHostRunner.last_error, d.localHostErrorFallback)}
                  </div>
                  {rawErrorDetailForZh(localHostRunner.last_error) ? (
                    <details className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                      <summary className="cursor-pointer select-none">
                        {d.errorDetailsToggle}
                      </summary>
                      <div className="mt-1 break-words [overflow-wrap:anywhere]">
                        {rawErrorDetailForZh(localHostRunner.last_error)}
                      </div>
                    </details>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {onCreateRunnerPairing || latestRunnerPairing ? (
            <Disclosure
              className="settings-email-advanced"
              open={manualPairingOpen}
              onOpenChange={setManualPairingOpen}
            >
              <DisclosureTrigger
                className="settings-email-advanced-toggle"
                data-testid="runner-manual-pairing-disclosure-trigger"
              >
                {({ open }) => (
                  <>
                    <span className="settings-email-advanced-label">
                      {d.runnerManualPairingToggle}
                    </span>
                    <ChevronDown
                      size={16}
                      aria-hidden="true"
                      style={{ transform: open ? 'rotate(180deg)' : undefined }}
                    />
                  </>
                )}
              </DisclosureTrigger>
              <DisclosureContent>
                <div className="settings-email-advanced-panel">
                  <div className="flex items-start justify-between gap-2 flex-wrap">
                    <p className="settings-row-desc flex-1 min-w-0">{d.runnerManualPairingHint}</p>
                    {onCreateRunnerPairing ? (
                      <button
                        type="button"
                        disabled={creatingRunnerPairing}
                        onClick={() => {
                          setCreatingRunnerPairing(true);
                          void onCreateRunnerPairing()
                            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                            .finally(() => setCreatingRunnerPairing(false));
                        }}
                        className="settings-btn settings-btn-small shrink-0"
                      >
                        {creatingRunnerPairing ? (
                          <Loader2
                            size={16}
                            className="animate-spin motion-reduce:animate-none"
                            aria-hidden="true"
                          />
                        ) : null}
                        <span>
                          {creatingRunnerPairing ? d.runnerGeneratingBtn : d.runnerGenerateBtn}
                        </span>
                      </button>
                    ) : null}
                  </div>

                  {latestRunnerPairing ? (
                    <div
                      className="rounded-xl px-3 py-3 space-y-2.5 text-xs"
                      style={{ background: 'var(--ailora-surface-elevated)' }}
                      data-testid="runner-pairing-code"
                    >
                      <div className="device-list-title-row">
                        <span className="settings-eyebrow">{d.runnerPairingCodeLabel}</span>
                        {runnerCodeExpired ? (
                          <span className="device-list-badge">{d.inviteExpired}</span>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
                        {/^\d{6}$/.test(latestRunnerPairing.pairing_code.trim()) ? (
                          <CodeSlots
                            length={6}
                            value={latestRunnerPairing.pairing_code.trim()}
                            readOnly
                            ariaLabel={d.runnerPairingCodeLabel}
                          />
                        ) : (
                          <code className="text-sm break-all select-all">
                            {latestRunnerPairing.pairing_code}
                          </code>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            onCopyText('runner_code', latestRunnerPairing.pairing_code)
                          }
                          aria-label={d.runnerCopyCodeAria}
                          className="settings-btn settings-btn-quiet settings-btn-small"
                        >
                          {copiedField === 'runner_code' ? (
                            <Check size={16} aria-hidden="true" />
                          ) : (
                            <Copy size={16} aria-hidden="true" />
                          )}
                          <span>
                            {copiedField === 'runner_code' ? d.copiedBtn : d.runnerCopyCodeBtn}
                          </span>
                        </button>
                      </div>
                      {(() => {
                        const fallbackOrigin =
                          typeof window !== 'undefined' && window.location?.origin
                            ? window.location.origin
                            : 'https://ailora.example';
                        const pairCmd = buildRunnerPairCommand({
                          publicOrigin: runnerPublicOrigin || fallbackOrigin,
                          pairingCode: latestRunnerPairing.pairing_code,
                          allowInsecureLoopback: runnerAllowInsecureLoopback,
                          workspacePlaceholder: d.runnerWorkspacePlaceholder,
                        });
                        return (
                          <div
                            className="rounded-lg px-2.5 py-2 space-y-1.5 border"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              borderColor: 'var(--ailora-border-subtle)',
                            }}
                            data-testid="runner-pair-command"
                          >
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <span className="settings-eyebrow">{d.runnerPairCommandLabel}</span>
                              <button
                                type="button"
                                onClick={() => onCopyText('runner_cmd', pairCmd)}
                                aria-label={d.runnerCopyCommandAria}
                                className="settings-btn settings-btn-quiet settings-btn-small"
                              >
                                {copiedField === 'runner_cmd' ? (
                                  <Check size={16} aria-hidden="true" />
                                ) : (
                                  <Copy size={16} aria-hidden="true" />
                                )}
                                <span>
                                  {copiedField === 'runner_cmd'
                                    ? d.copiedBtn
                                    : d.runnerCopyCommandBtn}
                                </span>
                              </button>
                            </div>
                            <code
                              className="block text-xs break-words [overflow-wrap:anywhere] select-all leading-relaxed"
                              style={{ color: 'var(--ailora-text-primary)' }}
                            >
                              {pairCmd}
                            </code>
                          </div>
                        );
                      })()}
                      <div className="device-list-meta">
                        {runnerCodeExpired
                          ? d.inviteExpired
                          : formatSettingsCopy(d.runnerCodeExpiresTemplate, {
                              time: formatTime(latestRunnerPairing.expires_at),
                            })}
                      </div>
                      <p className="settings-card-desc" style={{ marginTop: 0 }}>
                        {d.runnerPairingSteps}
                      </p>
                    </div>
                  ) : null}
                </div>
              </DisclosureContent>
            </Disclosure>
          ) : null}

          {visibleRunnerDevices.length === 0 ? (
            hiddenLocalRunnerDevice ? null : (
              <div className="settings-empty">{d.runnerEmpty}</div>
            )
          ) : (
            <ul className="device-list">
              {visibleRunnerDevices.map((device) => {
                const confirming = confirmRunnerRevokeId === device.id;
                const revoking = revokingRunnerId === device.id;
                const profileNames = device.profiles
                  .map((profile) => profile.display_name)
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <li key={device.id} className="device-list-row">
                    <span
                      className="device-list-icon"
                      data-status={device.online ? 'online' : 'offline'}
                      aria-hidden="true"
                    >
                      <Laptop size={18} />
                    </span>
                    <div className="device-list-main">
                      <div className="device-list-title-row">
                        <span className="device-list-name">{device.display_name}</span>
                        <span
                          className="device-list-badge"
                          data-status={device.online ? 'online' : 'offline'}
                        >
                          {device.online ? d.runnerOnline : d.runnerOffline}
                        </span>
                      </div>
                      <div className="device-list-meta">
                        {profileNames ? <span>{profileNames}</span> : null}
                        <span>
                          {formatSettingsCopy(d.runnerProfilesTemplate, {
                            count: device.profiles.length,
                          })}
                        </span>
                        <span>
                          {formatSettingsCopy(d.runnerWorkspacesTemplate, {
                            count: device.allowed_workspaces.length,
                          })}
                        </span>
                        <span>
                          {d.runnerLastSeenPrefix}
                          {formatTime(device.last_seen_at ?? device.paired_at)}
                        </span>
                        <span>
                          {d.pairedPrefix}
                          {formatDay(device.paired_at)}
                        </span>
                      </div>
                      {device.allowed_workspaces.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5 mt-1.5">
                          {device.allowed_workspaces.slice(0, 3).map((ws) => (
                            <span
                              key={ws}
                              className="inline-block max-w-full truncate rounded-full px-2 py-0.5 text-xs border"
                              title={ws}
                              style={{
                                background: 'var(--ailora-surface-paper)',
                                borderColor: 'var(--ailora-border-subtle)',
                                color: 'var(--ailora-text-secondary)',
                              }}
                            >
                              {ws}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    {onRevokeRunnerDevice ? (
                      confirming ? (
                        <div className="device-list-confirm">
                          <span>{d.runnerRemovePrompt}</span>
                          <button
                            type="button"
                            disabled={revoking}
                            onClick={() => {
                              setRevokingRunnerId(device.id);
                              void onRevokeRunnerDevice(device.id)
                                .then(() => {
                                  setConfirmRunnerRevokeId(null);
                                  onNotify(d.runnerRemovedToast, 'info');
                                })
                                .catch((err) =>
                                  onNotify(formatLocalizedError(err, locale), 'error'),
                                )
                                .finally(() => setRevokingRunnerId(null));
                            }}
                            className="settings-btn settings-btn-danger settings-btn-small"
                          >
                            {revoking ? (
                              <Loader2
                                size={16}
                                className="animate-spin motion-reduce:animate-none"
                                aria-hidden="true"
                              />
                            ) : (
                              <span>{d.runnerRemoveConfirmBtn}</span>
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={revoking}
                            onClick={() => setConfirmRunnerRevokeId(null)}
                            className="settings-btn settings-btn-small"
                          >
                            {d.cancelBtn}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmRunnerRevokeId(device.id)}
                          className="settings-btn settings-btn-quiet settings-btn-small device-list-remove"
                        >
                          {d.runnerRemoveBtn}
                        </button>
                      )
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {externalProfiles.some((profile) => profile.runtime_kind === 'a2a') ? (
            <div className="space-y-2 pt-1" data-testid="runner-a2a-profiles">
              <div className="settings-eyebrow">{d.runnerA2aHeading}</div>
              <ul className="device-list">
                {externalProfiles
                  .filter((profile) => profile.runtime_kind === 'a2a')
                  .map((profile) => (
                    <li key={profile.id} className="device-list-row">
                      <span
                        className="device-list-icon"
                        data-status={profile.online ? 'online' : 'offline'}
                        aria-hidden="true"
                      >
                        <Globe size={18} />
                      </span>
                      <div className="device-list-main">
                        <div className="device-list-title-row">
                          <span className="device-list-name">{profile.display_name}</span>
                          <span
                            className="device-list-badge"
                            data-status={profile.online ? 'online' : 'offline'}
                          >
                            {profile.online ? d.runnerOnline : d.runnerOffline}
                          </span>
                        </div>
                        {profile.capabilities.length > 0 ? (
                          <div className="device-list-meta">
                            <span>{profile.capabilities.slice(0, 4).join(' · ')}</span>
                          </div>
                        ) : null}
                      </div>
                    </li>
                  ))}
              </ul>
            </div>
          ) : null}

          {onRefreshHostAgents || (hostAgents && hostAgents.length > 0) ? (
            <div data-testid="host-agents-panel" className="space-y-2">
              <Disclosure
                className="settings-email-advanced"
                open={hostAgentsOpen}
                onOpenChange={setHostAgentsOpen}
              >
                <DisclosureTrigger
                  className="settings-email-advanced-toggle"
                  data-testid="host-agents-disclosure-trigger"
                >
                  {({ open }) => (
                    <>
                      <span className="settings-email-advanced-label flex items-center gap-2 min-w-0">
                        <span>{d.runnerHostCliTitle}</span>
                        {hostAgentsLoading && (!hostAgents || hostAgents.length === 0) ? (
                          <span
                            className="text-xs font-normal"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {d.runnerHostCliLoading}
                          </span>
                        ) : hostAgents && hostAgents.length > 0 ? (
                          <span
                            className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap"
                            data-testid="host-agents-summary-badge"
                            style={{
                              background: 'var(--ailora-surface-elevated)',
                              color:
                                readyHostCount > 0
                                  ? 'var(--ailora-accent-sage)'
                                  : 'var(--ailora-text-muted)',
                            }}
                          >
                            {formatSettingsCopy(d.runnerHostCliSummaryTemplate, {
                              ready: readyHostCount,
                              total: hostAgents.length,
                            })}
                          </span>
                        ) : null}
                      </span>
                      <ChevronDown
                        size={16}
                        aria-hidden="true"
                        style={{ transform: open ? 'rotate(180deg)' : undefined }}
                      />
                    </>
                  )}
                </DisclosureTrigger>
                <DisclosureContent>
                  <div className="settings-email-advanced-panel space-y-2.5">
                    <div className="flex items-start justify-between gap-2 flex-wrap">
                      <p
                        className="text-xs m-0 leading-relaxed flex-1 min-w-0"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {d.runnerHostCliDesc}
                      </p>
                      {onRefreshHostAgents ? (
                        <button
                          type="button"
                          disabled={hostAgentsLoading}
                          onClick={() => {
                            void onRefreshHostAgents(true).catch((err) =>
                              onNotify(formatLocalizedError(err, locale), 'error'),
                            );
                          }}
                          className="settings-btn settings-btn-quiet settings-btn-small shrink-0"
                        >
                          {hostAgentsLoading ? (
                            <Loader2
                              size={16}
                              className="animate-spin motion-reduce:animate-none"
                              aria-hidden="true"
                            />
                          ) : (
                            <RefreshCw size={16} aria-hidden="true" />
                          )}
                          <span>{d.runnerHostCliRefreshBtn}</span>
                        </button>
                      ) : null}
                    </div>

                    {hostAgentsLoading && (!hostAgents || hostAgents.length === 0) ? (
                      <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                        {d.runnerHostCliLoading}
                      </div>
                    ) : sortedHostAgents && sortedHostAgents.length > 0 ? (
                      <ul className="space-y-2 m-0 p-0 list-none">
                        {sortedHostAgents.map((item) => {
                          const statusLabel =
                            item.status === 'ready'
                              ? d.runnerHostCliStatusReady
                              : item.status === 'needs_bridge'
                                ? d.runnerHostCliStatusNeedsBridge
                                : d.runnerHostCliStatusMissing;
                          const statusColor =
                            item.status === 'ready'
                              ? 'var(--ailora-accent-sage)'
                              : item.status === 'needs_bridge'
                                ? 'var(--ailora-accent-amber)'
                                : 'var(--ailora-text-muted)';
                          const actionCmd =
                            item.status === 'needs_bridge'
                              ? item.bridge_install_command
                              : item.status === 'not_installed'
                                ? item.install_command
                                : null;
                          const actionPrefix =
                            item.status === 'needs_bridge'
                              ? d.runnerHostCliBridgePrefix
                              : d.runnerHostCliInstallPrefix;
                          const copyKey = `host_cli_${item.id}`;
                          const installJob = installJobs[item.id];
                          const isInstalling = installJob?.status === 'running';
                          const canAutoInstall =
                            Boolean(onInstallHostAgent) &&
                            item.auto_installable === true &&
                            item.status !== 'ready';
                          const loginModes = item.login_modes ?? [];
                          const canInAppLogin =
                            Boolean(onStartHostAgentLogin && onSubmitHostAgentLogin) &&
                            item.status !== 'not_installed' &&
                            loginModes.length > 0;
                          const loginOpen = openLoginAgentId === item.id;
                          const activeLoginMode =
                            loginModeByAgent[item.id] ?? loginModes[0] ?? 'api_key';
                          const loginSession = loginSessionByAgent[item.id] ?? null;
                          const safeAuthUrl =
                            loginSession?.mode === activeLoginMode
                              ? isSafeHttpsUrl(loginSession.auth_url)
                              : null;
                          const loginBusy = Boolean(loginBusyByAgent[item.id]);

                          return (
                            <li
                              key={item.id}
                              className="rounded-lg px-3 py-2.5 border space-y-2 text-xs"
                              style={{
                                background: 'var(--ailora-surface-elevated)',
                                borderColor: 'var(--ailora-border-subtle)',
                              }}
                              data-testid={`host-agent-row-${item.id}`}
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                                  <span
                                    className="font-medium"
                                    style={{ color: 'var(--ailora-text-primary)' }}
                                  >
                                    {item.display_name}
                                  </span>
                                  <span
                                    className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium"
                                    style={{
                                      background: 'var(--ailora-surface-paper)',
                                      color: statusColor,
                                    }}
                                  >
                                    {statusLabel}
                                  </span>
                                  {item.auth_status === 'signed_in' ? (
                                    <span
                                      className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium"
                                      style={{
                                        background: 'var(--ailora-surface-paper)',
                                        color: 'var(--ailora-accent-sage)',
                                      }}
                                    >
                                      {d.hostAuthSignedIn}
                                    </span>
                                  ) : item.auth_status === 'signed_out' ? (
                                    <span
                                      className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium"
                                      style={{
                                        background: 'var(--ailora-surface-paper)',
                                        color: 'var(--ailora-accent-amber)',
                                      }}
                                    >
                                      {d.hostAuthSignedOut}
                                    </span>
                                  ) : null}
                                  {item.version ? (
                                    <span
                                      className="truncate max-w-[14rem]"
                                      style={{ color: 'var(--ailora-text-muted)' }}
                                      title={item.version}
                                    >
                                      {item.version}
                                    </span>
                                  ) : null}
                                </div>

                                <div className="flex items-center gap-1.5 flex-wrap">
                                  {canAutoInstall ? (
                                    <button
                                      type="button"
                                      disabled={isInstalling || anyInstalling}
                                      onClick={() =>
                                        setConfirmInstallId((cur) =>
                                          cur === item.id ? null : item.id,
                                        )
                                      }
                                      className="settings-btn settings-btn-small"
                                    >
                                      {isInstalling ? (
                                        <Loader2
                                          size={14}
                                          className="animate-spin motion-reduce:animate-none"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <Download size={14} aria-hidden="true" />
                                      )}
                                      <span>
                                        {isInstalling
                                          ? d.hostInstallingBtn
                                          : item.status === 'needs_bridge'
                                            ? d.hostInstallBridgeBtn
                                            : d.hostInstallBtn}
                                      </span>
                                    </button>
                                  ) : null}

                                  {canInAppLogin ? (
                                    <button
                                      type="button"
                                      aria-expanded={loginOpen}
                                      onClick={() => openLoginForAgent(item)}
                                      className="settings-btn settings-btn-quiet settings-btn-small"
                                    >
                                      {loginOpen ? (
                                        <X size={14} aria-hidden="true" />
                                      ) : (
                                        <KeyRound size={14} aria-hidden="true" />
                                      )}
                                      <span>
                                        {loginOpen
                                          ? d.hostLoginCloseBtn
                                          : item.auth_status === 'signed_in'
                                            ? d.hostReloginBtn
                                            : d.hostLoginBtn}
                                      </span>
                                    </button>
                                  ) : item.status === 'not_installed' &&
                                    item.auto_installable === true ? null : (
                                    <span style={{ color: 'var(--ailora-text-muted)' }}>
                                      {d.runnerHostCliLoginPrefix}
                                      <code>{item.login_command}</code>
                                    </span>
                                  )}
                                </div>
                              </div>

                              {/* Inline 1-click install confirmation */}
                              {confirmInstallId === item.id &&
                              canAutoInstall &&
                              !anyInstalling &&
                              onInstallHostAgent ? (
                                <div
                                  className="rounded-lg px-2.5 py-2 border flex items-center justify-between gap-2 flex-wrap"
                                  style={{
                                    background: 'var(--ailora-surface-paper)',
                                    borderColor: 'var(--ailora-border-strong)',
                                  }}
                                >
                                  <span style={{ color: 'var(--ailora-text-secondary)' }}>
                                    {d.hostInstallConfirmPrompt}
                                  </span>
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const bridgeOnly = item.status === 'needs_bridge';
                                        setConfirmInstallId(null);
                                        void onInstallHostAgent(item.id, bridgeOnly)
                                          .then((job) => {
                                            if (!mountedRef.current) return;
                                            setInstallJobs((prev) => ({ ...prev, [item.id]: job }));
                                          })
                                          .catch((err) =>
                                            onNotify(formatLocalizedError(err, locale), 'error'),
                                          );
                                      }}
                                      className="settings-btn settings-btn-primary settings-btn-small"
                                    >
                                      {d.hostInstallConfirmBtn}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmInstallId(null)}
                                      className="settings-btn settings-btn-quiet settings-btn-small"
                                    >
                                      {d.cancelBtn}
                                    </button>
                                  </div>
                                </div>
                              ) : null}

                              {/* Install failure / output log disclosure */}
                              {installJob && installJob.status === 'failed' ? (
                                <div className="space-y-1">
                                  <div className="flex items-center justify-between gap-2">
                                    <span style={{ color: 'var(--ailora-accent-danger)' }}>
                                      {displayLocalizedError(
                                        installJob.error_message,
                                        formatSettingsCopy(d.hostInstallFailedToastTemplate, {
                                          name: item.display_name,
                                        }),
                                      )}
                                    </span>
                                    {installJob.log_tail ? (
                                      <button
                                        type="button"
                                        aria-expanded={expandedLogId === item.id}
                                        onClick={() =>
                                          setExpandedLogId((cur) =>
                                            cur === item.id ? null : item.id,
                                          )
                                        }
                                        className="settings-btn settings-btn-quiet settings-btn-small"
                                      >
                                        {d.hostInstallShowLog}
                                      </button>
                                    ) : null}
                                  </div>
                                  {!installJob.log_tail &&
                                  rawErrorDetailForZh(installJob.error_message) ? (
                                    <details
                                      className="text-xs"
                                      style={{ color: 'var(--ailora-text-muted)' }}
                                    >
                                      <summary className="cursor-pointer select-none">
                                        {d.errorDetailsToggle}
                                      </summary>
                                      <div className="mt-1 break-words [overflow-wrap:anywhere]">
                                        {rawErrorDetailForZh(installJob.error_message)}
                                      </div>
                                    </details>
                                  ) : null}
                                  {expandedLogId === item.id && installJob.log_tail ? (
                                    <pre
                                      className="rounded-md p-2 text-xs whitespace-pre-wrap break-words max-h-36 overflow-auto m-0 border"
                                      style={{
                                        background: 'var(--ailora-surface-paper)',
                                        borderColor: 'var(--ailora-border-subtle)',
                                        color: 'var(--ailora-text-secondary)',
                                      }}
                                    >
                                      {installJob.log_tail}
                                    </pre>
                                  ) : null}
                                </div>
                              ) : null}

                              {/* Non-auto-installable gentle guidance (e.g. AGY CLI when absent) */}
                              {item.status === 'not_installed' &&
                              item.auto_installable === false ? (
                                <p className="m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                                  {d.hostInstallManualNote}
                                </p>
                              ) : null}

                              {/* Inline In-App Headless Login Drawer */}
                              {loginOpen && canInAppLogin ? (
                                <div
                                  className="rounded-lg p-3 border space-y-2.5"
                                  style={{
                                    background: 'var(--ailora-surface-paper)',
                                    borderColor: 'var(--ailora-border-strong)',
                                  }}
                                  data-testid="host-agent-login-drawer"
                                >
                                  {loginModes.length > 1 ? (
                                    <div
                                      className="settings-segmented"
                                      role="group"
                                      aria-label={d.hostLoginBtn}
                                    >
                                      {loginModes.map((mode) => {
                                        const selected = activeLoginMode === mode;
                                        return (
                                          <button
                                            key={mode}
                                            type="button"
                                            aria-pressed={selected}
                                            data-active={selected ? 'true' : 'false'}
                                            onClick={() =>
                                              setLoginModeByAgent((prev) => ({
                                                ...prev,
                                                [item.id]: mode,
                                              }))
                                            }
                                            className="settings-seg text-xs"
                                          >
                                            {loginModeLabel(mode)}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  ) : null}

                                  {activeLoginMode === 'api_key' ? (
                                    <div className="space-y-2">
                                      {item.credential_env_options &&
                                      item.credential_env_options.length > 1 ? (
                                        <select
                                          aria-label={d.hostLoginModeKey}
                                          value={
                                            loginEnvVar || item.credential_env_options[0]!.env_var
                                          }
                                          onChange={(e) =>
                                            setLoginEnvVar(
                                              e.target.value as HostAgentCredentialEnvVar,
                                            )
                                          }
                                          className="ailora-select w-full px-3 py-2 text-xs"
                                          style={{
                                            background: 'var(--ailora-surface-elevated)',
                                            borderColor: 'var(--ailora-border-strong)',
                                          }}
                                        >
                                          {item.credential_env_options.map((opt) => (
                                            <option key={opt.env_var} value={opt.env_var}>
                                              {opt.label}
                                            </option>
                                          ))}
                                        </select>
                                      ) : null}
                                      <div className="flex items-center gap-2 flex-wrap">
                                        <input
                                          type="password"
                                          autoComplete="off"
                                          aria-label={d.hostLoginKeyPlaceholder}
                                          value={loginKeyInput}
                                          onChange={(e) => setLoginKeyInput(e.target.value)}
                                          placeholder={d.hostLoginKeyPlaceholder}
                                          className="ailora-field flex-1 min-w-[10rem] w-full sm:w-auto px-3 py-2 text-xs"
                                          style={{
                                            background: 'var(--ailora-surface-elevated)',
                                            borderColor: 'var(--ailora-border-strong)',
                                          }}
                                        />
                                        <button
                                          type="button"
                                          disabled={loginBusy || !loginKeyInput.trim()}
                                          onClick={() => {
                                            const secret = loginKeyInput.trim();
                                            if (!secret || !onSubmitHostAgentLogin) return;
                                            const envVar = (loginEnvVar ||
                                              item.credential_env_options?.[0]?.env_var) as
                                              HostAgentCredentialEnvVar | undefined;
                                            const seq = beginAgentLoginOp(item.id);
                                            void onSubmitHostAgentLogin(item.id, {
                                              mode: 'api_key',
                                              api_key: secret,
                                              ...(envVar ? { env_var: envVar } : {}),
                                            })
                                              .then((session) => {
                                                if (
                                                  !mountedRef.current ||
                                                  loginOpSeqRef.current[item.id] !== seq
                                                ) {
                                                  return;
                                                }
                                                setLoginKeyInput('');
                                                setLoginSessionByAgent((prev) => ({
                                                  ...prev,
                                                  [item.id]: session,
                                                }));
                                                onNotify(
                                                  formatSettingsCopy(d.hostLoginDoneToastTemplate, {
                                                    name: item.display_name,
                                                  }),
                                                  'info',
                                                );
                                                setOpenLoginAgentId((cur) =>
                                                  cur === item.id ? null : cur,
                                                );
                                                void onRefreshHostAgents?.(true).catch(
                                                  () => undefined,
                                                );
                                              })
                                              .catch((err) => {
                                                if (
                                                  !mountedRef.current ||
                                                  loginOpSeqRef.current[item.id] !== seq
                                                ) {
                                                  return;
                                                }
                                                onNotify(
                                                  formatLocalizedError(err, locale),
                                                  'error',
                                                );
                                              })
                                              .finally(() => {
                                                endAgentLoginOp(item.id, seq);
                                              });
                                          }}
                                          className="settings-btn settings-btn-primary text-xs"
                                        >
                                          {loginBusy ? (
                                            <Loader2
                                              size={14}
                                              className="animate-spin motion-reduce:animate-none"
                                              aria-hidden="true"
                                            />
                                          ) : null}
                                          <span>
                                            {loginBusy
                                              ? d.hostLoginSubmittingBtn
                                              : d.hostLoginSubmitBtn}
                                          </span>
                                        </button>
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="space-y-2">
                                      <div className="flex items-center gap-2 flex-wrap">
                                        <button
                                          type="button"
                                          disabled={loginBusy}
                                          onClick={() => {
                                            if (!onStartHostAgentLogin) return;
                                            const seq = beginAgentLoginOp(item.id);
                                            void onStartHostAgentLogin(item.id, activeLoginMode)
                                              .then((session) => {
                                                if (
                                                  !mountedRef.current ||
                                                  loginOpSeqRef.current[item.id] !== seq
                                                ) {
                                                  return;
                                                }
                                                setSubmittedPollingByAgent((prev) => {
                                                  if (!(item.id in prev)) return prev;
                                                  const next = { ...prev };
                                                  delete next[item.id];
                                                  return next;
                                                });
                                                setLoginSessionByAgent((prev) => ({
                                                  ...prev,
                                                  [item.id]: session,
                                                }));
                                              })
                                              .catch((err) => {
                                                if (
                                                  !mountedRef.current ||
                                                  loginOpSeqRef.current[item.id] !== seq
                                                ) {
                                                  return;
                                                }
                                                onNotify(
                                                  formatLocalizedError(err, locale),
                                                  'error',
                                                );
                                              })
                                              .finally(() => {
                                                endAgentLoginOp(item.id, seq);
                                              });
                                          }}
                                          className="settings-btn settings-btn-small"
                                        >
                                          {loginBusy ? (
                                            <Loader2
                                              size={14}
                                              className="animate-spin motion-reduce:animate-none"
                                              aria-hidden="true"
                                            />
                                          ) : null}
                                          <span>
                                            {loginBusy
                                              ? d.hostLoginStartingBtn
                                              : d.hostLoginStartBtn}
                                          </span>
                                        </button>

                                        {safeAuthUrl ? (
                                          <a
                                            href={safeAuthUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="settings-btn settings-btn-primary settings-btn-small no-underline"
                                          >
                                            <span>{d.hostLoginOpenUrlBtn}</span>
                                            <ExternalLink size={13} aria-hidden="true" />
                                          </a>
                                        ) : null}

                                        {loginSession &&
                                        (loginSession.status === 'starting' ||
                                          loginSession.status === 'awaiting_browser' ||
                                          loginSession.status === 'awaiting_code' ||
                                          loginSession.status === 'awaiting_callback') &&
                                        onCancelHostAgentLogin ? (
                                          <button
                                            type="button"
                                            disabled={loginBusy}
                                            onClick={() => {
                                              const cancelledId = loginSession.session_id;
                                              const seq = beginAgentLoginOp(item.id);
                                              cancelledLoginSessionIdsRef.current.add(cancelledId);
                                              setSubmittedPollingByAgent((prev) => {
                                                if (!(item.id in prev)) return prev;
                                                const next = { ...prev };
                                                delete next[item.id];
                                                return next;
                                              });
                                              setLoginSessionByAgent((prev) => {
                                                if (prev[item.id]?.session_id !== cancelledId) {
                                                  return prev;
                                                }
                                                const next = { ...prev };
                                                delete next[item.id];
                                                return next;
                                              });
                                              void onCancelHostAgentLogin(item.id, cancelledId)
                                                .then(() => {
                                                  if (
                                                    !mountedRef.current ||
                                                    loginOpSeqRef.current[item.id] !== seq
                                                  ) {
                                                    return;
                                                  }
                                                  onNotify(d.hostLoginCancelledToast, 'info');
                                                })
                                                .catch(() => undefined)
                                                .finally(() => {
                                                  endAgentLoginOp(item.id, seq);
                                                });
                                            }}
                                            className="settings-btn settings-btn-quiet settings-btn-small"
                                          >
                                            {d.cancelBtn}
                                          </button>
                                        ) : null}
                                      </div>

                                      {activeLoginMode === 'device_code' &&
                                      loginSession?.mode === 'device_code' &&
                                      loginSession.user_code ? (
                                        <div className="space-y-1.5">
                                          <div className="flex items-center gap-2 flex-wrap">
                                            <code
                                              className="rounded-md px-2.5 py-1 text-sm font-semibold tracking-wider border select-all"
                                              style={{
                                                background: 'var(--ailora-surface-elevated)',
                                                borderColor: 'var(--ailora-border-subtle)',
                                                color: 'var(--ailora-text-primary)',
                                              }}
                                            >
                                              {loginSession.user_code}
                                            </code>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                onCopyText(
                                                  `login_code_${item.id}`,
                                                  loginSession.user_code!,
                                                )
                                              }
                                              className="settings-btn settings-btn-quiet settings-btn-small"
                                            >
                                              {copiedField === `login_code_${item.id}` ? (
                                                <Check size={14} aria-hidden="true" />
                                              ) : (
                                                <Copy size={14} aria-hidden="true" />
                                              )}
                                              <span>
                                                {copiedField === `login_code_${item.id}`
                                                  ? d.copiedBtn
                                                  : d.hostLoginCopyCodeBtn}
                                              </span>
                                            </button>
                                          </div>
                                          <p
                                            className="m-0"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {d.hostLoginWaitingDevice}
                                          </p>
                                        </div>
                                      ) : null}

                                      {activeLoginMode === 'oauth_code_paste' &&
                                      loginSession?.mode === 'oauth_code_paste' &&
                                      loginSession.status === 'awaiting_code' ? (
                                        <div className="flex items-center gap-2 flex-wrap">
                                          <input
                                            type="text"
                                            autoComplete="off"
                                            aria-label={d.hostLoginCodePlaceholder}
                                            value={loginCodeInput}
                                            onChange={(e) => setLoginCodeInput(e.target.value)}
                                            placeholder={d.hostLoginCodePlaceholder}
                                            className="ailora-field flex-1 min-w-[10rem] w-full sm:w-auto px-3 py-2 text-xs"
                                            style={{
                                              background: 'var(--ailora-surface-elevated)',
                                              borderColor: 'var(--ailora-border-strong)',
                                            }}
                                          />
                                          <button
                                            type="button"
                                            disabled={loginBusy || !loginCodeInput.trim()}
                                            onClick={() => {
                                              if (!onSubmitHostAgentLogin || !loginCodeInput.trim())
                                                return;
                                              const seq = beginAgentLoginOp(item.id);
                                              void onSubmitHostAgentLogin(item.id, {
                                                session_id: loginSession.session_id,
                                                code: loginCodeInput.trim(),
                                              })
                                                .then((done) => {
                                                  if (
                                                    !mountedRef.current ||
                                                    loginOpSeqRef.current[item.id] !== seq
                                                  ) {
                                                    return;
                                                  }
                                                  setLoginCodeInput('');
                                                  setLoginSessionByAgent((prev) => ({
                                                    ...prev,
                                                    [item.id]: done,
                                                  }));
                                                  if (done.status === 'completed') {
                                                    onNotify(
                                                      formatSettingsCopy(
                                                        d.hostLoginDoneToastTemplate,
                                                        {
                                                          name: item.display_name,
                                                        },
                                                      ),
                                                      'info',
                                                    );
                                                    setOpenLoginAgentId((cur) =>
                                                      cur === item.id ? null : cur,
                                                    );
                                                    void onRefreshHostAgents?.(true).catch(
                                                      () => undefined,
                                                    );
                                                  } else if (done.status === 'awaiting_code') {
                                                    setSubmittedPollingByAgent((prev) => ({
                                                      ...prev,
                                                      [item.id]: done.session_id,
                                                    }));
                                                  }
                                                })
                                                .catch((err) => {
                                                  if (
                                                    !mountedRef.current ||
                                                    loginOpSeqRef.current[item.id] !== seq
                                                  ) {
                                                    return;
                                                  }
                                                  onNotify(
                                                    formatLocalizedError(err, locale),
                                                    'error',
                                                  );
                                                })
                                                .finally(() => {
                                                  endAgentLoginOp(item.id, seq);
                                                });
                                            }}
                                            className="settings-btn settings-btn-primary text-xs"
                                          >
                                            {loginBusy
                                              ? d.hostLoginSubmittingBtn
                                              : d.hostLoginSubmitBtn}
                                          </button>
                                        </div>
                                      ) : null}

                                      {activeLoginMode === 'oauth_callback_replay' &&
                                      loginSession?.mode === 'oauth_callback_replay' &&
                                      loginSession.status === 'awaiting_callback' ? (
                                        <div className="space-y-1.5">
                                          <p
                                            className="m-0 leading-relaxed"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {d.hostLoginCallbackHint}
                                          </p>
                                          <div className="flex items-center gap-2 flex-wrap">
                                            <input
                                              type="text"
                                              autoComplete="off"
                                              aria-label={d.hostLoginCallbackPlaceholder}
                                              value={loginCallbackInput}
                                              onChange={(e) =>
                                                setLoginCallbackInput(e.target.value)
                                              }
                                              placeholder={d.hostLoginCallbackPlaceholder}
                                              className="ailora-field flex-1 min-w-[10rem] w-full sm:w-auto px-3 py-2 text-xs"
                                              style={{
                                                background: 'var(--ailora-surface-elevated)',
                                                borderColor: 'var(--ailora-border-strong)',
                                              }}
                                            />
                                            <button
                                              type="button"
                                              disabled={loginBusy || !loginCallbackInput.trim()}
                                              onClick={() => {
                                                if (
                                                  !onSubmitHostAgentLogin ||
                                                  !loginCallbackInput.trim()
                                                )
                                                  return;
                                                const seq = beginAgentLoginOp(item.id);
                                                void onSubmitHostAgentLogin(item.id, {
                                                  session_id: loginSession.session_id,
                                                  callback_url: loginCallbackInput.trim(),
                                                })
                                                  .then((done) => {
                                                    if (
                                                      !mountedRef.current ||
                                                      loginOpSeqRef.current[item.id] !== seq
                                                    ) {
                                                      return;
                                                    }
                                                    setLoginCallbackInput('');
                                                    setLoginSessionByAgent((prev) => ({
                                                      ...prev,
                                                      [item.id]: done,
                                                    }));
                                                    if (done.status === 'completed') {
                                                      onNotify(
                                                        formatSettingsCopy(
                                                          d.hostLoginDoneToastTemplate,
                                                          {
                                                            name: item.display_name,
                                                          },
                                                        ),
                                                        'info',
                                                      );
                                                      setOpenLoginAgentId((cur) =>
                                                        cur === item.id ? null : cur,
                                                      );
                                                      void onRefreshHostAgents?.(true).catch(
                                                        () => undefined,
                                                      );
                                                    } else if (
                                                      done.status === 'awaiting_callback'
                                                    ) {
                                                      setSubmittedPollingByAgent((prev) => ({
                                                        ...prev,
                                                        [item.id]: done.session_id,
                                                      }));
                                                    }
                                                  })
                                                  .catch((err) => {
                                                    if (
                                                      !mountedRef.current ||
                                                      loginOpSeqRef.current[item.id] !== seq
                                                    ) {
                                                      return;
                                                    }
                                                    onNotify(
                                                      formatLocalizedError(err, locale),
                                                      'error',
                                                    );
                                                  })
                                                  .finally(() => {
                                                    endAgentLoginOp(item.id, seq);
                                                  });
                                              }}
                                              className="settings-btn settings-btn-primary text-xs"
                                            >
                                              {loginBusy
                                                ? d.hostLoginSubmittingBtn
                                                : d.hostLoginSubmitBtn}
                                            </button>
                                          </div>
                                        </div>
                                      ) : null}

                                      {loginSession?.status === 'failed' ? (
                                        <div className="space-y-1">
                                          <div
                                            role="alert"
                                            style={{ color: 'var(--ailora-accent-danger)' }}
                                          >
                                            {displayLocalizedError(
                                              loginSession.message,
                                              d.hostLoginFailedFallback,
                                            )}
                                          </div>
                                          {rawErrorDetailForZh(loginSession.message) ? (
                                            <details
                                              className="text-xs"
                                              style={{ color: 'var(--ailora-text-muted)' }}
                                            >
                                              <summary className="cursor-pointer select-none">
                                                {d.errorDetailsToggle}
                                              </summary>
                                              <div className="mt-1 break-words [overflow-wrap:anywhere]">
                                                {rawErrorDetailForZh(loginSession.message)}
                                              </div>
                                            </details>
                                          ) : null}
                                        </div>
                                      ) : null}
                                    </div>
                                  )}
                                </div>
                              ) : null}

                              {/* Manual terminal command fallback: tucked into L2 disclosure when 1-click install is available */}
                              {actionCmd ? (
                                canAutoInstall ? (
                                  <details
                                    className="text-xs"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    <summary className="cursor-pointer select-none min-h-[44px] py-3 leading-snug">
                                      {d.hostManualInstallToggle}
                                    </summary>
                                    <div className="mt-1.5 flex items-center justify-between gap-2 flex-wrap">
                                      <span
                                        className="min-w-0 break-words [overflow-wrap:anywhere]"
                                        style={{ color: 'var(--ailora-text-secondary)' }}
                                      >
                                        {actionPrefix}
                                        <code className="select-all">{actionCmd}</code>
                                      </span>
                                      <button
                                        type="button"
                                        aria-label={formatSettingsCopy(
                                          d.runnerHostCliCopyCmdAriaTemplate,
                                          {
                                            name: item.display_name,
                                          },
                                        )}
                                        onClick={() => onCopyText(copyKey, actionCmd)}
                                        className="settings-btn settings-btn-quiet settings-btn-small shrink-0"
                                      >
                                        {copiedField === copyKey ? (
                                          <Check size={16} aria-hidden="true" />
                                        ) : (
                                          <Copy size={16} aria-hidden="true" />
                                        )}
                                        <span>
                                          {copiedField === copyKey
                                            ? d.copiedBtn
                                            : d.runnerHostCliCopyCmdBtn}
                                        </span>
                                      </button>
                                    </div>
                                  </details>
                                ) : (
                                  <div className="flex items-center justify-between gap-2 flex-wrap">
                                    <span
                                      className="min-w-0 break-words [overflow-wrap:anywhere]"
                                      style={{ color: 'var(--ailora-text-secondary)' }}
                                    >
                                      {actionPrefix}
                                      <code className="select-all">{actionCmd}</code>
                                    </span>
                                    <button
                                      type="button"
                                      aria-label={formatSettingsCopy(
                                        d.runnerHostCliCopyCmdAriaTemplate,
                                        {
                                          name: item.display_name,
                                        },
                                      )}
                                      onClick={() => onCopyText(copyKey, actionCmd)}
                                      className="settings-btn settings-btn-quiet settings-btn-small shrink-0"
                                    >
                                      {copiedField === copyKey ? (
                                        <Check size={16} aria-hidden="true" />
                                      ) : (
                                        <Copy size={16} aria-hidden="true" />
                                      )}
                                      <span>
                                        {copiedField === copyKey
                                          ? d.copiedBtn
                                          : d.runnerHostCliCopyCmdBtn}
                                      </span>
                                    </button>
                                  </div>
                                )
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </div>
                </DisclosureContent>
              </Disclosure>
              {hostAgentsError ? (
                <div
                  role="alert"
                  className="text-xs"
                  style={{ color: 'var(--ailora-accent-danger)' }}
                >
                  {d.runnerHostCliError}
                </div>
              ) : null}
            </div>
          ) : null}

          <p className="settings-card-desc" style={{ marginTop: 0 }}>
            {d.runnerWorkflowHint}
          </p>
        </>
      )}
    </section>
  );
}
