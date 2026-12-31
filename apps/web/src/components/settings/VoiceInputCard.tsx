import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  VoiceStatusPayloadSchema,
  type VoiceDashscopeModel,
  type VoiceInputMode,
  type VoiceMirrorSource,
  type VoiceProvider,
  type VoiceStatusPayload,
} from '@ailora/protocol';
import { Download, LoaderCircle as Loader2, Mic } from 'lucide-react';
import { AnimatedChevronDown as ChevronDown } from '../motion/icons/index.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../motion-primitives/disclosure.js';
import { Switch } from '../ui/Switch.js';
import { Select } from '../ui/Select.js';
import { notifyVoiceConfigUpdated } from '../../hooks/useVoiceDictation.js';
import { ailoraApi } from '../../lib/api.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import type { LocaleCode } from '../../lib/types.js';

export interface VoiceInputCardProps {
  readonly locale: LocaleCode;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

const DEFAULT_VOLC_RESOURCE_ID = 'volc.seedasr.sauc.duration';

function parseHotwordsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,，、]+/)) {
    const clean = part.trim();
    if (!clean || clean.length > 48 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 100) break;
  }
  return out;
}

/**
 * Voice Input 2A configuration card embedded inside Settings -> Models (ADR-0095, ADR-0110, ADR-0117).
 * Keeps L1 minimal (enable toggle, honest status, ASR engine selector, conditional local download
 * or missing-key notice) while tucking encrypted cloud credentials, trigger mode, proofreading,
 * personal hotwords, and local model maintenance inside a single collapsed L2 disclosure.
 */
export function VoiceInputCard({ locale, onNotify }: VoiceInputCardProps) {
  const copy = getSettingsCopy(locale).models;
  const hotwordsId = useId();
  const volcAppIdFieldId = useId();
  const volcResourceFieldId = useId();
  const volcTokenFieldId = useId();
  const dashWorkspaceFieldId = useId();
  const dashApiKeyFieldId = useId();

  const [status, setStatus] = useState<VoiceStatusPayload | null>(null);
  const [hotwordsText, setHotwordsText] = useState('');
  const [hotwordsDirty, setHotwordsDirty] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  // Non-secret routing fields synced from status.cloud unless actively edited.
  const [volcAppId, setVolcAppId] = useState('');
  const [volcResourceId, setVolcResourceId] = useState(DEFAULT_VOLC_RESOURCE_ID);
  const [volcAccessToken, setVolcAccessToken] = useState('');
  const [volcDirty, setVolcDirty] = useState(false);

  const [dashModel, setDashModel] = useState<VoiceDashscopeModel>('qwen3-asr-flash-realtime');
  const [dashWorkspaceId, setDashWorkspaceId] = useState('');
  const [dashApiKey, setDashApiKey] = useState('');
  const [dashDirty, setDashDirty] = useState(false);

  const hotwordsDirtyRef = useRef(false);
  const volcDirtyRef = useRef(false);
  const dashDirtyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncFieldsFromStatus = useCallback((next: VoiceStatusPayload) => {
    if (!hotwordsDirtyRef.current) {
      setHotwordsText(next.config.hotwords.join(', '));
    }
    if (!volcDirtyRef.current) {
      setVolcAppId(next.cloud.volcengine_asr.app_id ?? '');
      setVolcResourceId(next.cloud.volcengine_asr.resource_id || DEFAULT_VOLC_RESOURCE_ID);
    }
    if (!dashDirtyRef.current) {
      setDashModel(next.cloud.dashscope_asr.model);
      setDashWorkspaceId(next.cloud.dashscope_asr.workspace_id ?? '');
    }
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const raw = await ailoraApi.getVoiceStatus();
      const parsed = VoiceStatusPayloadSchema.safeParse(raw);
      if (!parsed.success || !mountedRef.current) return;
      const next = parsed.data;
      setStatus(next);
      syncFieldsFromStatus(next);
    } catch {
      // Keep card gracefully quiet if voice endpoint is absent in older test harnesses
    }
  }, [syncFieldsFromStatus]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (!status?.download.active) return;
    const timer = window.setInterval(() => {
      void loadStatus();
    }, 1200);
    return () => window.clearInterval(timer);
  }, [loadStatus, status?.download.active]);

  const handlePatch = async (patch: Parameters<typeof ailoraApi.patchVoiceConfig>[0]) => {
    setBusy(true);
    try {
      const res = await ailoraApi.patchVoiceConfig(patch);
      if (!mountedRef.current) return;
      const parsedStatus = VoiceStatusPayloadSchema.safeParse(res.status);
      const nextStatus = parsedStatus.success ? parsedStatus.data : res.status;
      setStatus(nextStatus);
      notifyVoiceConfigUpdated(res.config.input_mode);
      if (patch.hotwords !== undefined) {
        setHotwordsText(res.config.hotwords.join(', '));
        hotwordsDirtyRef.current = false;
        setHotwordsDirty(false);
      }
      if (patch.cloud_volcengine !== undefined) {
        volcDirtyRef.current = false;
        setVolcDirty(false);
        setVolcAccessToken('');
        setVolcAppId(nextStatus.cloud.volcengine_asr.app_id ?? '');
        setVolcResourceId(nextStatus.cloud.volcengine_asr.resource_id || DEFAULT_VOLC_RESOURCE_ID);
      }
      if (patch.cloud_dashscope !== undefined) {
        dashDirtyRef.current = false;
        setDashDirty(false);
        setDashApiKey('');
        setDashModel(nextStatus.cloud.dashscope_asr.model);
        setDashWorkspaceId(nextStatus.cloud.dashscope_asr.workspace_id ?? '');
      }
      onNotify(copy.voiceSavedToast, 'info');
    } catch (err) {
      if (mountedRef.current) {
        onNotify(formatLocalizedError(err, locale), 'error');
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const handleDownload = async () => {
    if (!status) return;
    if (
      (status.config.provider ?? 'local') === 'local' &&
      !status.custom_sidecar_configured &&
      (!status.python_available || !status.sherpa_available)
    ) {
      return;
    }
    const allReqInstalled =
      status.models.length > 0 && status.models.every((m) => !m.required || m.installed);
    setBusy(true);
    try {
      const res = await ailoraApi.startVoiceDownload({
        mirror: status.config.mirror,
        bundle_ids: allReqInstalled ? status.models.map((m) => m.id) : undefined,
      });
      if (!mountedRef.current) return;
      setStatus(res.status);
      if (res.started) {
        onNotify(copy.voiceDownloadStartedToast, 'info');
      }
    } catch (err) {
      if (mountedRef.current) {
        onNotify(formatLocalizedError(err, locale), 'error');
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const handleCancelDownload = async () => {
    setBusy(true);
    try {
      const res = await ailoraApi.cancelVoiceDownload();
      if (!mountedRef.current) return;
      setStatus(res.status);
      onNotify(copy.voiceDownloadCancelledToast, 'info');
    } catch (err) {
      if (mountedRef.current) {
        onNotify(formatLocalizedError(err, locale), 'error');
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const handleUnload = async () => {
    setBusy(true);
    try {
      const res = await ailoraApi.unloadVoiceRuntime();
      if (!mountedRef.current) return;
      setStatus(res.status);
      onNotify(copy.voiceUnloadedToast, 'info');
    } catch (err) {
      if (mountedRef.current) {
        onNotify(formatLocalizedError(err, locale), 'error');
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  if (!status) return null;

  const provider: VoiceProvider = status.config.provider ?? 'local';
  const isLocalProvider = provider === 'local';
  const activeCloudConfigured =
    provider === 'volcengine_asr'
      ? status.cloud.volcengine_asr.configured
      : provider === 'dashscope_asr'
        ? status.cloud.dashscope_asr.configured
        : true;
  const showCloudMissingKeyNotice =
    status.config.enabled && !isLocalProvider && !activeCloudConfigured;

  const statusMeta = (() => {
    if (!status.config.enabled || status.state === 'disabled') {
      return { label: copy.voiceStatusDisabled, tone: 'muted' as const };
    }
    if (showCloudMissingKeyNotice) {
      return { label: copy.voiceStatusCloudUnconfigured, tone: 'warn' as const };
    }
    switch (status.state) {
      case 'ready':
        return { label: copy.voiceStatusReady, tone: 'ok' as const };
      case 'running':
        return { label: copy.voiceStatusRunning, tone: 'ok' as const };
      case 'downloading':
        return { label: copy.voiceStatusDownloading, tone: 'info' as const };
      case 'models_missing':
        return { label: copy.voiceStatusModelsMissing, tone: 'warn' as const };
      case 'runtime_missing':
        return { label: copy.voiceStatusRuntimeMissing, tone: 'warn' as const };
      default:
        return { label: copy.voiceStatusError, tone: 'error' as const };
    }
  })();

  const allInstalled =
    status.models.length > 0 && status.models.every((m) => !m.required || m.installed);
  const localRuntimeMissing =
    isLocalProvider &&
    !status.custom_sidecar_configured &&
    (!status.python_available || !status.sherpa_available);
  const activeBundleLabel =
    status.models.find((m) => m.id === status.download.bundle_id)?.label ??
    status.download.bundle_id ??
    '';
  const progressText = status.download.active
    ? copy.voiceDownloadProgressTemplate
        .replace('{bundle}', activeBundleLabel)
        .replace('{percent}', String(Math.round(status.download.percent)))
    : null;
  const needsModelSetup =
    isLocalProvider &&
    status.models.length > 0 &&
    ((!allInstalled && !localRuntimeMissing) || status.download.active);

  const canSaveVolc =
    !busy && status.config.enabled && (volcDirty || volcAccessToken.trim().length > 0);
  const canSaveDash = !busy && status.config.enabled && (dashDirty || dashApiKey.trim().length > 0);

  return (
    <section
      className="settings-card settings-voice-card space-y-4"
      data-testid="settings-voice-card"
    >
      <div className="settings-card-head settings-card-head-row flex-nowrap items-start">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Mic size={16} aria-hidden="true" className="shrink-0" />
            <h3 className="settings-card-title">{copy.voiceTitle}</h3>
            <span
              className="settings-voice-badge"
              data-tone={statusMeta.tone}
              data-testid="settings-voice-status"
            >
              {statusMeta.label}
            </span>
          </div>
          <p className="settings-card-desc mt-1">{copy.voiceDesc}</p>
        </div>
        <div className="shrink-0 pt-0.5">
          <Switch
            checked={status.config.enabled}
            disabled={busy}
            ariaLabel={copy.voiceEnableLabel}
            onCheckedChange={(checked) => void handlePatch({ enabled: checked })}
          />
        </div>
      </div>

      <div className="settings-voice-provider-row">
        <span className="settings-voice-field-label">{copy.voiceProviderLabel}</span>
        <div className="settings-voice-provider-select">
          <Select
            ariaLabel={copy.voiceProviderLabel}
            value={provider}
            disabled={busy || !status.config.enabled}
            onChange={(val) => void handlePatch({ provider: val as VoiceProvider })}
            options={[
              { value: 'local', label: copy.voiceProviderLocal },
              { value: 'volcengine_asr', label: copy.voiceProviderVolcengine },
              { value: 'dashscope_asr', label: copy.voiceProviderDashscope },
            ]}
          />
        </div>
      </div>

      {showCloudMissingKeyNotice ? (
        <div
          className="settings-voice-callout settings-voice-callout-row"
          data-tone="warn"
          data-testid="settings-voice-cloud-unconfigured"
          role="note"
        >
          <span>
            {advancedOpen
              ? copy.voiceCloudMissingKeyNoticeExpanded
              : copy.voiceCloudMissingKeyNotice}
          </span>
          {!advancedOpen ? (
            <button
              type="button"
              className="settings-btn settings-btn-quiet settings-btn-small shrink-0"
              onClick={() => setAdvancedOpen(true)}
            >
              <span>{copy.voiceCloudOpenConfigBtn}</span>
            </button>
          ) : null}
        </div>
      ) : !isLocalProvider && status.config.enabled ? (
        <p className="settings-voice-privacy-note">{copy.voiceCloudPrivacyNote}</p>
      ) : null}

      {isLocalProvider && (localRuntimeMissing || status.state === 'runtime_missing') ? (
        <div
          className="settings-voice-callout"
          data-tone="warn"
          data-testid="settings-voice-runtime-missing"
          role="note"
        >
          {!status.python_available
            ? copy.voiceRuntimeMissingPython
            : !status.sherpa_available
              ? copy.voiceRuntimeMissingSherpa
              : copy.voiceRuntimeHelp}
        </div>
      ) : null}

      {isLocalProvider && status.download.error ? (
        <div className="settings-voice-callout" data-tone="error" role="alert">
          {status.download.error}
        </div>
      ) : null}

      {needsModelSetup ? (
        <div className="settings-voice-models space-y-2.5">
          {status.download.active && progressText ? (
            <div className="space-y-1.5" role="status" aria-live="polite">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  <span>{progressText}</span>
                </span>
              </div>
              <progress
                className="settings-voice-progress"
                max={100}
                value={Math.round(status.download.percent)}
                aria-label={progressText}
              />
            </div>
          ) : null}

          <div className="settings-voice-download-row">
            <div className="settings-voice-mirror">
              <Select
                ariaLabel={copy.voiceMirrorLabel}
                value={status.config.mirror}
                disabled={busy || status.download.active}
                onChange={(val) => void handlePatch({ mirror: val as VoiceMirrorSource })}
                options={[
                  { value: 'modelscope', label: copy.voiceMirrorModelscope },
                  { value: 'huggingface', label: copy.voiceMirrorHuggingface },
                ]}
              />
            </div>
            {status.download.active ? (
              <button
                type="button"
                className="settings-btn settings-btn-quiet settings-btn-small"
                disabled={busy}
                onClick={() => void handleCancelDownload()}
              >
                <span>{copy.voiceCancelDownloadBtn}</span>
              </button>
            ) : (
              <button
                type="button"
                className="settings-btn settings-btn-primary settings-btn-small"
                disabled={busy}
                onClick={() => void handleDownload()}
              >
                <Download size={14} aria-hidden="true" />
                <span>{copy.voiceDownloadBtn}</span>
              </button>
            )}
          </div>
        </div>
      ) : null}

      <Disclosure
        className="settings-voice-advanced"
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
      >
        <DisclosureTrigger
          className="settings-voice-advanced-toggle"
          data-testid="settings-voice-advanced-toggle"
        >
          {({ open }) => (
            <>
              <ChevronDown
                size={15}
                aria-hidden="true"
                style={{ transform: open ? 'rotate(180deg)' : undefined }}
              />
              <span>{copy.voiceAdvancedLabel}</span>
            </>
          )}
        </DisclosureTrigger>
        <DisclosureContent>
          <div className="settings-voice-advanced-panel space-y-4">
            {provider === 'volcengine_asr' ? (
              <div
                className="settings-voice-cloud-panel space-y-3"
                data-testid="settings-voice-cloud-volcengine"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="settings-voice-field-label">{copy.voiceCloudSectionTitle}</span>
                  {status.cloud.volcengine_asr.configured ? (
                    <span className="settings-voice-badge" data-tone="ok">
                      {copy.voiceSecretConfiguredBadge}
                    </span>
                  ) : null}
                </div>
                <div className="settings-voice-cloud-grid">
                  <div className="space-y-1">
                    <label htmlFor={volcAppIdFieldId} className="block text-xs font-medium">
                      {copy.voiceVolcAppIdLabel}
                    </label>
                    <input
                      id={volcAppIdFieldId}
                      type="text"
                      className="ailora-field settings-voice-input"
                      value={volcAppId}
                      disabled={busy || !status.config.enabled}
                      placeholder={copy.voiceVolcAppIdPlaceholder}
                      onChange={(e) => {
                        setVolcAppId(e.target.value);
                        volcDirtyRef.current = true;
                        setVolcDirty(true);
                      }}
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={volcResourceFieldId} className="block text-xs font-medium">
                      {copy.voiceVolcResourceIdLabel}
                    </label>
                    <input
                      id={volcResourceFieldId}
                      type="text"
                      className="ailora-field settings-voice-input"
                      value={volcResourceId}
                      disabled={busy || !status.config.enabled}
                      placeholder={copy.voiceVolcResourceIdPlaceholder}
                      onChange={(e) => {
                        setVolcResourceId(e.target.value);
                        volcDirtyRef.current = true;
                        setVolcDirty(true);
                      }}
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <label htmlFor={volcTokenFieldId} className="block text-xs font-medium">
                    {copy.voiceVolcTokenLabel}
                  </label>
                  <input
                    id={volcTokenFieldId}
                    type="password"
                    autoComplete="off"
                    className="ailora-field settings-voice-input"
                    value={volcAccessToken}
                    disabled={busy || !status.config.enabled}
                    placeholder={
                      status.cloud.volcengine_asr.configured
                        ? copy.voiceSecretConfiguredPlaceholder
                        : copy.voiceVolcTokenPlaceholder
                    }
                    onChange={(e) => setVolcAccessToken(e.target.value)}
                  />
                </div>
                <div className="settings-voice-cloud-actions">
                  <button
                    type="button"
                    className="settings-btn settings-btn-primary settings-btn-small"
                    data-testid="settings-voice-cloud-save"
                    disabled={!canSaveVolc}
                    onClick={() =>
                      void handlePatch({
                        cloud_volcengine: {
                          app_id: volcAppId.trim(),
                          resource_id: volcResourceId.trim() || DEFAULT_VOLC_RESOURCE_ID,
                          ...(volcAccessToken.trim()
                            ? { access_token: volcAccessToken.trim() }
                            : {}),
                        },
                      })
                    }
                  >
                    <span>{copy.voiceSaveCloudBtn}</span>
                  </button>
                  {status.cloud.volcengine_asr.configured ? (
                    <button
                      type="button"
                      className="settings-btn settings-btn-quiet settings-btn-small"
                      data-testid="settings-voice-cloud-clear"
                      disabled={busy || !status.config.enabled}
                      onClick={() =>
                        void handlePatch({
                          cloud_volcengine: { clear_secret: true },
                        })
                      }
                    >
                      <span>{copy.voiceClearCloudSecretBtn}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {provider === 'dashscope_asr' ? (
              <div
                className="settings-voice-cloud-panel space-y-3"
                data-testid="settings-voice-cloud-dashscope"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="settings-voice-field-label">{copy.voiceCloudSectionTitle}</span>
                  {status.cloud.dashscope_asr.configured ? (
                    <span className="settings-voice-badge" data-tone="ok">
                      {copy.voiceSecretConfiguredBadge}
                    </span>
                  ) : null}
                </div>
                <div className="settings-voice-cloud-grid">
                  <div className="space-y-1">
                    <span className="block text-xs font-medium">{copy.voiceDashModelLabel}</span>
                    <Select
                      ariaLabel={copy.voiceDashModelLabel}
                      value={dashModel}
                      disabled={busy || !status.config.enabled}
                      onChange={(val) => {
                        setDashModel(val as VoiceDashscopeModel);
                        dashDirtyRef.current = true;
                        setDashDirty(true);
                      }}
                      options={[
                        { value: 'qwen3-asr-flash-realtime', label: copy.voiceDashModelQwen3 },
                        { value: 'fun-asr-realtime', label: copy.voiceDashModelFunAsr },
                      ]}
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={dashWorkspaceFieldId} className="block text-xs font-medium">
                      {copy.voiceDashWorkspaceLabel}
                    </label>
                    <input
                      id={dashWorkspaceFieldId}
                      type="text"
                      className="ailora-field settings-voice-input"
                      value={dashWorkspaceId}
                      disabled={busy || !status.config.enabled}
                      placeholder={copy.voiceDashWorkspacePlaceholder}
                      onChange={(e) => {
                        setDashWorkspaceId(e.target.value);
                        dashDirtyRef.current = true;
                        setDashDirty(true);
                      }}
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <label htmlFor={dashApiKeyFieldId} className="block text-xs font-medium">
                    {copy.voiceDashApiKeyLabel}
                  </label>
                  <input
                    id={dashApiKeyFieldId}
                    type="password"
                    autoComplete="off"
                    className="ailora-field settings-voice-input"
                    value={dashApiKey}
                    disabled={busy || !status.config.enabled}
                    placeholder={
                      status.cloud.dashscope_asr.configured
                        ? copy.voiceSecretConfiguredPlaceholder
                        : copy.voiceDashApiKeyPlaceholder
                    }
                    onChange={(e) => setDashApiKey(e.target.value)}
                  />
                </div>
                <div className="settings-voice-cloud-actions">
                  <button
                    type="button"
                    className="settings-btn settings-btn-primary settings-btn-small"
                    data-testid="settings-voice-cloud-save"
                    disabled={!canSaveDash}
                    onClick={() =>
                      void handlePatch({
                        cloud_dashscope: {
                          model: dashModel,
                          workspace_id: dashWorkspaceId.trim(),
                          ...(dashApiKey.trim() ? { api_key: dashApiKey.trim() } : {}),
                        },
                      })
                    }
                  >
                    <span>{copy.voiceSaveCloudBtn}</span>
                  </button>
                  {status.cloud.dashscope_asr.configured ? (
                    <button
                      type="button"
                      className="settings-btn settings-btn-quiet settings-btn-small"
                      data-testid="settings-voice-cloud-clear"
                      disabled={busy || !status.config.enabled}
                      onClick={() =>
                        void handlePatch({
                          cloud_dashscope: { clear_secret: true },
                        })
                      }
                    >
                      <span>{copy.voiceClearCloudSecretBtn}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="settings-voice-control-row settings-voice-control-row-stack">
              <div className="min-w-0 flex-1">
                <span className="block text-xs font-medium">{copy.voiceInputModeLabel}</span>
              </div>
              <div className="settings-voice-mode-select">
                <Select
                  ariaLabel={copy.voiceInputModeLabel}
                  value={status.config.input_mode}
                  disabled={busy || !status.config.enabled}
                  onChange={(val) => void handlePatch({ input_mode: val as VoiceInputMode })}
                  options={[
                    { value: 'toggle', label: copy.voiceInputModeToggle },
                    { value: 'hold', label: copy.voiceInputModeHold },
                  ]}
                />
              </div>
            </div>

            <div className="settings-voice-control-row">
              <div className="min-w-0 flex-1">
                <span className="block text-xs font-medium">{copy.voicePostCorrectLabel}</span>
                <p className="text-xs m-0 mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.voicePostCorrectDesc}
                </p>
              </div>
              <Switch
                checked={status.config.post_correction_enabled}
                disabled={busy || !status.config.enabled}
                ariaLabel={copy.voicePostCorrectLabel}
                onCheckedChange={(checked) =>
                  void handlePatch({ post_correction_enabled: checked })
                }
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor={hotwordsId} className="block text-xs font-medium">
                {copy.voiceHotwordsLabel}
              </label>
              <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                {copy.voiceHotwordsDesc}
              </p>
              <div className="flex flex-col sm:flex-row sm:items-start gap-2">
                <textarea
                  id={hotwordsId}
                  rows={2}
                  className="ailora-field settings-voice-hotwords-input flex-1 min-w-0"
                  value={hotwordsText}
                  disabled={busy || !status.config.enabled}
                  placeholder={copy.voiceHotwordsPlaceholder}
                  onChange={(e) => {
                    setHotwordsText(e.target.value);
                    hotwordsDirtyRef.current = true;
                    setHotwordsDirty(true);
                  }}
                />
                <button
                  type="button"
                  className="settings-btn settings-btn-quiet settings-btn-small shrink-0"
                  disabled={busy || !hotwordsDirty || !status.config.enabled}
                  onClick={() => {
                    const parsed = parseHotwordsInput(hotwordsText);
                    const needsDefaultRestore =
                      parsed.length > 0 && !status.config.post_correction_enabled;
                    void handlePatch({
                      hotwords: parsed,
                      ...(needsDefaultRestore ? { post_correction_enabled: true } : {}),
                    });
                  }}
                >
                  <span>{copy.voiceSaveHotwordsBtn}</span>
                </button>
              </div>
            </div>

            {isLocalProvider && status.models.length > 0 && allInstalled ? (
              <div className="settings-voice-maintenance space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span style={{ color: 'var(--ailora-text-secondary)' }}>
                    {copy.voiceModelsReadySummary(status.models.length)}
                  </span>
                  {status.sidecar_alive ? (
                    <button
                      type="button"
                      className="settings-btn settings-btn-quiet settings-btn-small"
                      disabled={busy}
                      onClick={() => void handleUnload()}
                    >
                      <span>{copy.voiceUnloadNowBtn}</span>
                    </button>
                  ) : null}
                </div>
                {!status.download.active ? (
                  <div className="settings-voice-download-row">
                    <div className="settings-voice-mirror">
                      <Select
                        ariaLabel={copy.voiceMirrorLabel}
                        value={status.config.mirror}
                        disabled={busy}
                        onChange={(val) => void handlePatch({ mirror: val as VoiceMirrorSource })}
                        options={[
                          { value: 'modelscope', label: copy.voiceMirrorModelscope },
                          { value: 'huggingface', label: copy.voiceMirrorHuggingface },
                        ]}
                      />
                    </div>
                    <button
                      type="button"
                      className="settings-btn settings-btn-quiet settings-btn-small"
                      disabled={busy || localRuntimeMissing}
                      onClick={() => void handleDownload()}
                    >
                      <Download size={14} aria-hidden="true" />
                      <span>{copy.voiceRedownloadBtn}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : isLocalProvider && status.sidecar_alive ? (
              <div className="flex justify-end">
                <button
                  type="button"
                  className="settings-btn settings-btn-quiet settings-btn-small"
                  disabled={busy}
                  onClick={() => void handleUnload()}
                >
                  <span>{copy.voiceUnloadNowBtn}</span>
                </button>
              </div>
            ) : null}
          </div>
        </DisclosureContent>
      </Disclosure>
    </section>
  );
}
