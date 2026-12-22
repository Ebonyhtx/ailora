import { useEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircle as Loader2 } from 'lucide-react';
import { AnimatedLock, AnimatedCheck as Check } from '../motion/icons/index.js';
import { ailoraApi } from '../../lib/api.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import type { DecisionPortConfig, LocaleCode } from '../../lib/types.js';
import { Switch } from '../ui/Switch.js';
import { SettingsConfirmDialog } from './SettingsConfirmDialog.js';

export interface DecisionPortSectionProps {
  readonly locale: LocaleCode;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'error') => void) | undefined;
}

const DEFAULT_TIMEOUT_MS = 5000;
const CREDENTIAL_REF_RE = /^cred:\/\/[a-z0-9._-]+$/;

function defaultConfig(): DecisionPortConfig {
  return { mode: 'off', timeout_ms: DEFAULT_TIMEOUT_MS };
}

function sanitizeConfig(raw: unknown): DecisionPortConfig {
  if (!raw || typeof raw !== 'object') return defaultConfig();
  const value = raw as Record<string, unknown>;
  const mode = value['mode'] === 'compatible_http' ? 'compatible_http' : 'off';
  const timeoutRaw = Number(value['timeout_ms']);
  const timeout_ms =
    Number.isInteger(timeoutRaw) && timeoutRaw >= 500 && timeoutRaw <= 30_000
      ? timeoutRaw
      : DEFAULT_TIMEOUT_MS;
  const base_url = typeof value['base_url'] === 'string' ? value['base_url'] : undefined;
  const model = typeof value['model'] === 'string' ? value['model'] : undefined;
  const api_key_ref =
    typeof value['api_key_ref'] === 'string' && CREDENTIAL_REF_RE.test(value['api_key_ref'])
      ? value['api_key_ref']
      : undefined;
  if (mode === 'compatible_http') {
    if (!base_url || !model) return defaultConfig();
    return {
      mode,
      base_url,
      model,
      timeout_ms,
      ...(api_key_ref ? { api_key_ref } : {}),
    };
  }
  return { mode: 'off', timeout_ms };
}

function isHttpsUrl(raw: string): boolean {
  try {
    return new URL(raw.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}

interface DraftState {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyRef: string;
  readonly timeoutMs: string;
}

function draftFromConfig(config: DecisionPortConfig): DraftState {
  return {
    baseUrl: config.base_url ?? '',
    model: config.model ?? '',
    apiKeyRef: config.api_key_ref ?? '',
    timeoutMs: String(config.timeout_ms),
  };
}

function sameActiveConfig(config: DecisionPortConfig, draft: DraftState): boolean {
  if (config.mode !== 'compatible_http') return false;
  return (
    (config.base_url ?? '') === draft.baseUrl.trim() &&
    (config.model ?? '') === draft.model.trim() &&
    (config.api_key_ref ?? '') === draft.apiKeyRef.trim() &&
    String(config.timeout_ms) === String(Number(draft.timeoutMs))
  );
}

/**
 * ADR-0070 thin DecisionPort settings card.
 *
 * Off by default; the switch is the only enable/disable control. When switched on,
 * a valid HTTPS endpoint + model name auto-saves through the dedicated
 * `/api/settings/decision-port` route. Credential input only accepts cred:// handles.
 */
export function DecisionPortSection({ locale, onNotify }: DecisionPortSectionProps) {
  const copy = getSettingsCopy(locale);
  const [config, setConfig] = useState<DecisionPortConfig>(defaultConfig);
  const [draft, setDraft] = useState<DraftState>(() => draftFromConfig(defaultConfig()));
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [pendingToggle, setPendingToggle] = useState<boolean | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const saveSeqRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    void ailoraApi
      .getDecisionPortSettings()
      .then((res) => {
        if (cancelled) return;
        const next = sanitizeConfig(res?.config);
        setConfig(next);
        setDraft(draftFromConfig(next));
        setEnabled(next.mode === 'compatible_http');
        setLoadError(null);
      })
      .catch(() => {
        if (cancelled) return;
        const next = defaultConfig();
        setConfig(next);
        setDraft(draftFromConfig(next));
        setEnabled(false);
        setLoadError(copy.models.decisionPortLoadError);
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [copy.models.decisionPortLoadError]);

  useEffect(
    () => () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    },
    [],
  );

  const timeoutNumber = Number(draft.timeoutMs);
  const validationError = useMemo(() => {
    if (!isHttpsUrl(draft.baseUrl)) return copy.models.decisionPortInvalidUrl;
    if (!draft.model.trim()) return copy.models.decisionPortInvalidModel;
    const ref = draft.apiKeyRef.trim();
    if (ref && !CREDENTIAL_REF_RE.test(ref)) return copy.models.decisionPortInvalidCredential;
    if (!Number.isInteger(timeoutNumber) || timeoutNumber < 500 || timeoutNumber > 30_000) {
      return copy.models.decisionPortInvalidTimeout;
    }
    return null;
  }, [
    copy.models.decisionPortInvalidCredential,
    copy.models.decisionPortInvalidModel,
    copy.models.decisionPortInvalidTimeout,
    copy.models.decisionPortInvalidUrl,
    draft.apiKeyRef,
    draft.baseUrl,
    draft.model,
    timeoutNumber,
  ]);

  const persist = async (next: DecisionPortConfig): Promise<boolean> => {
    const seq = ++saveSeqRef.current;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await ailoraApi.saveDecisionPortSettings(next);
      if (seq !== saveSeqRef.current) return false;
      const stored = sanitizeConfig(res?.config ?? next);
      setConfig(stored);
      setDraft(draftFromConfig(stored));
      setSaved(true);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = window.setTimeout(() => {
        savedTimerRef.current = null;
        setSaved(false);
      }, 1800);
      return true;
    } catch (err) {
      if (seq !== saveSeqRef.current) return false;
      const message = formatLocalizedError(err, locale);
      setSaveError(message);
      onNotify?.(message, 'error');
      return false;
    } finally {
      if (seq === saveSeqRef.current) setSaving(false);
    }
  };

  const handleToggle = (nextEnabled: boolean) => {
    if (saving) return;
    setSaveError(null);
    setPendingToggle(nextEnabled);
  };

  const confirmPendingToggle = () => {
    const nextEnabled = pendingToggle;
    if (nextEnabled === null) return;
    setPendingToggle(null);
    if (!nextEnabled) {
      const previous = enabled;
      setEnabled(false);
      void persist({
        mode: 'off',
        timeout_ms: Number.isInteger(timeoutNumber) ? timeoutNumber : DEFAULT_TIMEOUT_MS,
      }).then((ok) => {
        if (!ok) setEnabled(previous);
      });
      return;
    }
    setEnabled(true);
  };

  const confirmCopy =
    pendingToggle === true
      ? {
          title: copy.models.decisionPortOnTitle,
          body: copy.models.decisionPortOnBody,
          confirmLabel: copy.models.decisionPortOnConfirm,
        }
      : pendingToggle === false
        ? {
            title: copy.models.decisionPortOffTitle,
            body: copy.models.decisionPortOffBody,
            confirmLabel: copy.models.decisionPortOffConfirm,
          }
        : null;

  // Auto-save valid configuration edits while the switch is on.
  useEffect(() => {
    if (!loaded || !enabled || validationError) return;
    if (sameActiveConfig(config, draft)) return;
    const next: DecisionPortConfig = {
      mode: 'compatible_http',
      base_url: draft.baseUrl.trim(),
      model: draft.model.trim(),
      ...(draft.apiKeyRef.trim() ? { api_key_ref: draft.apiKeyRef.trim() } : {}),
      timeout_ms: timeoutNumber,
    };
    const timer = window.setTimeout(() => {
      setSaved(false);
      void persist(next);
    }, 350);
    return () => window.clearTimeout(timer);
    // persist is recreated per render but only draft/config changes matter here.
  }, [config, draft, enabled, loaded, timeoutNumber, validationError]);

  const patchDraft = (patch: Partial<DraftState>) => {
    setSaved(false);
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const levelNote = enabled && validationError;

  return (
    <section
      className="rounded-2xl p-4 space-y-3"
      style={{
        background: 'var(--ailora-surface-elevated)',
        border: '1px solid var(--ailora-border-subtle)',
      }}
    >
      <div className="space-y-1">
        <div className="settings-eyebrow">{copy.models.decisionPortEyebrow}</div>
        <h4
          className="ailora-serif text-[16px] font-semibold m-0"
          style={{ color: 'var(--ailora-text-primary)' }}
        >
          {copy.models.decisionPortTitle}
        </h4>
        <p className="text-xs m-0 leading-relaxed" style={{ color: 'var(--ailora-text-muted)' }}>
          {copy.models.decisionPortDesc}
        </p>
      </div>

      <div
        className="rounded-xl p-3.5 space-y-3"
        style={{ background: 'var(--ailora-surface-paper)' }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
              {copy.models.decisionPortSwitchTitle}
            </div>
            <div
              className="mt-1 text-xs leading-relaxed"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {copy.models.decisionPortSwitchDesc}
            </div>
          </div>
          <Switch
            checked={enabled}
            disabled={!loaded || saving}
            onCheckedChange={handleToggle}
            ariaLabel={copy.models.decisionPortSwitchTitle}
          />
        </div>

        {enabled ? (
          <div className="settings-form-grid">
            <label className="settings-field settings-field-wide">
              <span>{copy.models.decisionPortBaseUrl}</span>
              <input
                type="url"
                inputMode="url"
                className="ailora-field"
                value={draft.baseUrl}
                placeholder={copy.models.decisionPortBaseUrlPlaceholder}
                aria-invalid={
                  draft.baseUrl.trim() && !isHttpsUrl(draft.baseUrl) ? 'true' : undefined
                }
                onChange={(event) => patchDraft({ baseUrl: event.target.value })}
              />
            </label>
            <label className="settings-field">
              <span>{copy.models.decisionPortModel}</span>
              <input
                type="text"
                className="ailora-field"
                value={draft.model}
                placeholder={copy.models.decisionPortModelPlaceholder}
                onChange={(event) => patchDraft({ model: event.target.value })}
              />
            </label>
            <label className="settings-field">
              <span>{copy.models.decisionPortTimeoutMs}</span>
              <input
                type="number"
                min={500}
                max={30_000}
                step={100}
                className="ailora-field"
                value={draft.timeoutMs}
                onChange={(event) => patchDraft({ timeoutMs: event.target.value })}
              />
            </label>
            <label className="settings-field settings-field-wide">
              <span>{copy.models.decisionPortCredentialRef}</span>
              <div className="inline-flex items-center gap-2">
                <AnimatedLock
                  size={16}
                  weight="regular"
                  className="settings-lock-icon"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  className="ailora-field ailora-mono"
                  value={draft.apiKeyRef}
                  placeholder={copy.models.decisionPortCredentialRefPlaceholder}
                  aria-invalid={
                    draft.apiKeyRef.trim() && !CREDENTIAL_REF_RE.test(draft.apiKeyRef.trim())
                      ? 'true'
                      : undefined
                  }
                  onChange={(event) => patchDraft({ apiKeyRef: event.target.value })}
                />
              </div>
            </label>
            {!validationError ? (
              <div
                className="settings-field-wide text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.models.decisionPortIncompleteHint}
              </div>
            ) : null}
          </div>
        ) : null}

        {enabled && levelNote ? (
          <div role="alert" className="text-xs" style={{ color: 'var(--ailora-accent-amber)' }}>
            {levelNote}
          </div>
        ) : null}
        {loadError ? (
          <div role="alert" className="text-xs" style={{ color: 'var(--ailora-accent-danger)' }}>
            {loadError}
          </div>
        ) : null}
        {saveError ? (
          <div role="alert" className="text-xs" style={{ color: 'var(--ailora-accent-danger)' }}>
            {saveError}
          </div>
        ) : null}

        <div
          className="flex min-h-[20px] items-center justify-end gap-1.5 text-xs"
          aria-live="polite"
        >
          {saving ? (
            <>
              <Loader2
                size={16}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              <span style={{ color: 'var(--ailora-text-muted)' }}>{copy.models.saving}</span>
            </>
          ) : saved ? (
            <>
              <Check size={16} aria-hidden="true" style={{ color: 'var(--ailora-accent-sage)' }} />
              <span style={{ color: 'var(--ailora-accent-sage)' }}>
                {copy.models.decisionPortSaved}
              </span>
            </>
          ) : null}
        </div>
      </div>

      <SettingsConfirmDialog
        open={pendingToggle !== null}
        title={confirmCopy?.title ?? ''}
        body={confirmCopy?.body ?? ''}
        confirmLabel={confirmCopy?.confirmLabel ?? ''}
        cancelLabel={copy.cancelAction}
        onCancel={() => setPendingToggle(null)}
        onConfirm={confirmPendingToggle}
      />
    </section>
  );
}
