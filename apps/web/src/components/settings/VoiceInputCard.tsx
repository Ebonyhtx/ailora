import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  DEFAULT_BUILTIN_VOICE_HOTWORDS,
  VoiceStatusPayloadSchema,
  type VoiceMirrorSource,
  type VoiceStatusPayload,
} from '@ailora/protocol';
import { Download, LoaderCircle as Loader2, Mic } from 'lucide-react';
import { Switch } from '../ui/Switch.js';
import { Select } from '../ui/Select.js';
import { ailoraApi } from '../../lib/api.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import type { LocaleCode } from '../../lib/types.js';

export interface VoiceInputCardProps {
  readonly locale: LocaleCode;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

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
 * Local Voice Input configuration card embedded inside the existing Settings → Models tab (ADR-0095).
 * Displays honest local runtime & model bundle status, dual-source SHA-256 download controls,
 * idle memory auto-unload, light proofreading toggle, and user hotwords glossary.
 */
export function VoiceInputCard({ locale, onNotify }: VoiceInputCardProps) {
  const copy = getSettingsCopy(locale).models;
  const hotwordsId = useId();
  const [status, setStatus] = useState<VoiceStatusPayload | null>(null);
  const [hotwordsText, setHotwordsText] = useState('');
  const [hotwordsDirty, setHotwordsDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const hotwordsDirtyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const raw = await ailoraApi.getVoiceStatus();
      const parsed = VoiceStatusPayloadSchema.safeParse(raw);
      if (!parsed.success || !mountedRef.current) return;
      const next = parsed.data;
      setStatus(next);
      if (!hotwordsDirtyRef.current) {
        setHotwordsText(next.config.hotwords.join(', '));
      }
    } catch {
      // Keep card gracefully quiet if voice endpoint is absent in older test harnesses
    }
  }, []);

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
      setStatus(res.status);
      if (patch.hotwords !== undefined) {
        setHotwordsText(res.config.hotwords.join(', '));
        hotwordsDirtyRef.current = false;
        setHotwordsDirty(false);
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

  const statusMeta = (() => {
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
      case 'disabled':
        return { label: copy.voiceStatusDisabled, tone: 'muted' as const };
      default:
        return { label: copy.voiceStatusError, tone: 'error' as const };
    }
  })();

  const roleLabel = (role: 'vad' | 'streaming_draft' | 'final_asr') => {
    if (role === 'vad') return copy.voiceBundleRoleVad;
    if (role === 'streaming_draft') return copy.voiceBundleRoleDraft;
    return copy.voiceBundleRoleFinal;
  };

  const allInstalled =
    status.models.length > 0 && status.models.every((m) => !m.required || m.installed);
  const activeBundleLabel =
    status.models.find((m) => m.id === status.download.bundle_id)?.label ??
    status.download.bundle_id ??
    '';
  const progressText = status.download.active
    ? copy.voiceDownloadProgressTemplate
        .replace('{bundle}', activeBundleLabel)
        .replace('{percent}', String(Math.round(status.download.percent)))
    : null;
  const idleMinutesChoices = [5, 10, 15, 30];
  if (!idleMinutesChoices.includes(status.config.idle_unload_minutes)) {
    idleMinutesChoices.push(status.config.idle_unload_minutes);
    idleMinutesChoices.sort((a, b) => a - b);
  }

  return (
    <section
      className="settings-card settings-voice-card space-y-4"
      data-testid="settings-voice-card"
    >
      <div className="settings-card-head settings-card-head-row">
        <div className="min-w-0">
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
        <Switch
          checked={status.config.enabled}
          disabled={busy}
          ariaLabel={copy.voiceEnableLabel}
          onCheckedChange={(checked) => void handlePatch({ enabled: checked })}
        />
      </div>

      {status.state === 'runtime_missing' ? (
        <div className="settings-voice-callout" role="note">
          {copy.voiceRuntimeHelp}
        </div>
      ) : null}

      {status.download.error ? (
        <div className="settings-voice-callout" data-tone="error" role="alert">
          {status.download.error}
        </div>
      ) : null}

      {status.models.length > 0 ? (
        <div className="settings-voice-models space-y-2.5">
          <div className="settings-voice-bundle-list">
            {status.models.map((bundle) => (
              <div key={bundle.id} className="settings-voice-bundle-row">
                <div className="min-w-0">
                  <div className="text-xs font-medium truncate">{bundle.label}</div>
                  <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                    {copy.voiceBundleSizeTemplate
                      .replace('{role}', roleLabel(bundle.role))
                      .replace('{size}', String(bundle.size_mb))}
                  </div>
                </div>
                <span
                  className="settings-voice-badge"
                  data-tone={bundle.installed ? 'ok' : 'muted'}
                >
                  {bundle.installed ? copy.voiceBundleInstalled : copy.voiceBundleMissing}
                </span>
              </div>
            ))}
          </div>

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
                <span>{allInstalled ? copy.voiceRedownloadBtn : copy.voiceDownloadBtn}</span>
              </button>
            )}
          </div>
        </div>
      ) : null}

      <div className="settings-voice-controls space-y-3">
        <div className="settings-voice-control-row">
          <div className="min-w-0">
            <div className="text-xs font-medium">{copy.voicePostCorrectLabel}</div>
            <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.voicePostCorrectDesc}
            </div>
          </div>
          <Switch
            checked={status.config.post_correction_enabled}
            disabled={busy || !status.config.enabled}
            ariaLabel={copy.voicePostCorrectLabel}
            onCheckedChange={(checked) => void handlePatch({ post_correction_enabled: checked })}
          />
        </div>

        <div className="settings-voice-control-row settings-voice-control-row-stack">
          <div className="min-w-0">
            <div className="text-xs font-medium">{copy.voiceIdleUnloadLabel}</div>
            <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.voiceIdleUnloadDesc}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="w-28">
              <Select
                ariaLabel={copy.voiceIdleUnloadLabel}
                value={String(status.config.idle_unload_minutes)}
                disabled={busy || !status.config.enabled}
                onChange={(val) =>
                  void handlePatch({ idle_unload_minutes: Number.parseInt(val, 10) || 10 })
                }
                options={idleMinutesChoices.map((m) => ({
                  value: String(m),
                  label: copy.voiceIdleMinutesTemplate.replace('{minutes}', String(m)),
                }))}
              />
            </div>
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
        </div>

        <div className="settings-voice-control-row">
          <div className="min-w-0">
            <div className="text-xs font-medium">{copy.voiceAutoContextHotwordsLabel}</div>
            <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.voiceAutoContextHotwordsDesc}
            </div>
          </div>
          <Switch
            checked={status.config.auto_context_hotwords}
            disabled={busy || !status.config.enabled || !status.config.post_correction_enabled}
            ariaLabel={copy.voiceAutoContextHotwordsLabel}
            onCheckedChange={(checked) => void handlePatch({ auto_context_hotwords: checked })}
          />
        </div>

        <div className="settings-voice-control-row">
          <div className="min-w-0">
            <div className="text-xs font-medium">{copy.voiceBuiltinHotwordsLabel}</div>
            <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.voiceBuiltinHotwordsDescTemplate.replace(
                '{count}',
                String(DEFAULT_BUILTIN_VOICE_HOTWORDS.length),
              )}
            </div>
          </div>
          <Switch
            checked={status.config.use_builtin_hotwords}
            disabled={busy || !status.config.enabled || !status.config.post_correction_enabled}
            ariaLabel={copy.voiceBuiltinHotwordsLabel}
            onCheckedChange={(checked) => void handlePatch({ use_builtin_hotwords: checked })}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor={hotwordsId} className="block text-xs font-medium">
            {copy.voiceHotwordsLabel}
          </label>
          <p className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
            {copy.voiceHotwordsDesc}
          </p>
          {!status.config.post_correction_enabled ? (
            <p className="text-xs" style={{ color: 'var(--ailora-accent-amber)' }}>
              {copy.voiceHotwordsRequiresPolishNote}
            </p>
          ) : null}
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
              onClick={() => void handlePatch({ hotwords: parseHotwordsInput(hotwordsText) })}
            >
              <span>{copy.voiceSaveHotwordsBtn}</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
