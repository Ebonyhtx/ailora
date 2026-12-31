import { useId, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  AnimatedBlocks as Plug,
  AnimatedPlay as Play,
  AnimatedRefreshCw as RefreshCw,
  AnimatedTrash as Trash2,
} from '../../motion/icons/index.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../../motion-primitives/disclosure.js';
import { Select } from '../../ui/Select.js';
import { Switch } from '../../ui/Switch.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { formatLocalizedError } from '../../../lib/errors.js';
import { getSettingsCopy } from '../../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../../lib/copy/settings.js';
import type {
  LocaleCode,
  McpInspectPayload,
  McpServerRecord,
  McpToolOverride,
  McpTransportKind,
} from '../../../lib/types.js';

export interface CreateDirectMcpInput {
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly endpoint_or_cmd: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly allowlist?: readonly string[] | undefined;
  readonly credential_handle?: string | undefined;
  readonly auth_mode?: 'none' | 'surrogate_header' | 'oauth2_pkce' | undefined;
  readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
  readonly confirmed?: boolean | undefined;
}

export interface PatchDirectMcpInput {
  readonly enabled?: boolean | undefined;
  readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
  readonly tool_overrides?: Readonly<Record<string, McpToolOverride>> | undefined;
  readonly confirmed?: boolean | undefined;
}

export interface McpServersCardProps {
  readonly locale: LocaleCode;
  readonly servers?: readonly McpServerRecord[] | undefined;
  readonly onCreateServer?: ((input: CreateDirectMcpInput) => Promise<McpServerRecord>) | undefined;
  readonly onPatchServer?:
    ((id: string, patch: PatchDirectMcpInput) => Promise<McpServerRecord>) | undefined;
  readonly onApprovePluginMcp?:
    ((pluginName: string, componentKey: string) => Promise<void>) | undefined;
  readonly onDeleteServer?: ((id: string) => Promise<void>) | undefined;
  readonly onTestServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
  readonly onReconnectServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

type AddMode = 'local' | 'remote' | 'json';

function parseArgsText(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.includes('\n')) {
    return trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  // Simple shell-like token split respecting single/double quotes (no shell execution).
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function parseKeyValueLines(
  raw: string,
): { readonly ok: true; readonly values: Record<string, string> } | { readonly ok: false } {
  const out: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) return { ok: false };
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) return { ok: false };
    out[key] = value;
  }
  return { ok: true, values: out };
}

function parseMcpJsonSnippet(
  raw: string,
  defaultRisk: 'low' | 'medium' | 'high',
):
  | { readonly ok: true; readonly entries: readonly CreateDirectMcpInput[] }
  | { readonly ok: false; readonly reason: 'invalid_json' | 'empty' } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'empty' };
  }
  const root = parsed as Record<string, unknown>;
  const mapSource =
    root['mcpServers'] &&
    typeof root['mcpServers'] === 'object' &&
    !Array.isArray(root['mcpServers'])
      ? (root['mcpServers'] as Record<string, unknown>)
      : root;

  const entries: CreateDirectMcpInput[] = [];
  for (const [key, value] of Object.entries(mapSource)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    const rawUrl = typeof obj['url'] === 'string' ? obj['url'].trim() : '';
    const rawCmd = typeof obj['command'] === 'string' ? obj['command'].trim() : '';
    const rawType = String(obj['type'] ?? obj['transport'] ?? '').toLowerCase();
    const envRaw =
      obj['env'] && typeof obj['env'] === 'object' && !Array.isArray(obj['env'])
        ? Object.fromEntries(
            Object.entries(obj['env'] as Record<string, unknown>).filter(
              ([, v]) => typeof v === 'string',
            ) as Array<[string, string]>,
          )
        : undefined;
    const headersRaw =
      obj['headers'] && typeof obj['headers'] === 'object' && !Array.isArray(obj['headers'])
        ? Object.fromEntries(
            Object.entries(obj['headers'] as Record<string, unknown>).filter(
              ([, v]) => typeof v === 'string',
            ) as Array<[string, string]>,
          )
        : undefined;
    if (rawUrl) {
      const transport: McpTransportKind = rawType === 'sse' ? 'sse' : 'streamable_http';
      entries.push({
        name: key.slice(0, 80),
        transport,
        endpoint_or_cmd: rawUrl,
        ...(headersRaw && Object.keys(headersRaw).length > 0 ? { headers: headersRaw } : {}),
        default_risk_tier: defaultRisk,
      });
    } else if (rawCmd) {
      const args = Array.isArray(obj['args'])
        ? obj['args'].filter((v): v is string => typeof v === 'string')
        : undefined;
      const cwd =
        typeof obj['cwd'] === 'string' && obj['cwd'].trim() ? obj['cwd'].trim() : undefined;
      entries.push({
        name: key.slice(0, 80),
        transport: 'stdio',
        endpoint_or_cmd: rawCmd,
        ...(args && args.length > 0 ? { args } : {}),
        ...(cwd ? { cwd } : {}),
        ...(envRaw && Object.keys(envRaw).length > 0 ? { env: envRaw } : {}),
        default_risk_tier: defaultRisk,
      });
    }
  }
  if (entries.length === 0) return { ok: false, reason: 'empty' };
  return { ok: true, entries };
}

export function McpServersCard({
  locale,
  servers = [],
  onCreateServer,
  onPatchServer,
  onApprovePluginMcp,
  onDeleteServer,
  onTestServer,
  onReconnectServer,
  onNotify,
}: McpServersCardProps) {
  const copy = getSettingsCopy(locale).settings.plugins;
  const mcpCopy = copy.mcp;
  const formIdPrefix = useId();

  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<AddMode>('local');
  const [nameInput, setNameInput] = useState('');
  const [commandInput, setCommandInput] = useState('');
  const [argsInput, setArgsInput] = useState('');
  const [envInput, setEnvInput] = useState('');
  const [remoteUrlInput, setRemoteUrlInput] = useState('');
  const [remoteProtocol, setRemoteProtocol] = useState<'streamable_http' | 'sse'>(
    'streamable_http',
  );
  const [credentialInput, setCredentialInput] = useState('');
  const [defaultRisk, setDefaultRisk] = useState<'low' | 'medium' | 'high'>('medium');
  const [jsonInput, setJsonInput] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpInspectPayload>>({});
  const [statusMessage, setStatusMessage] = useState('');
  const [pendingConfirmLocal, setPendingConfirmLocal] = useState<{
    readonly entries: readonly CreateDirectMcpInput[];
    readonly commandSummary: string;
  } | null>(null);
  const [pendingConfirmApprove, setPendingConfirmApprove] = useState<McpServerRecord | null>(null);
  const [pendingDelete, setPendingDelete] = useState<McpServerRecord | null>(null);

  const clearFieldError = (field: string) => {
    setFieldErrors((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const resetForm = () => {
    setNameInput('');
    setCommandInput('');
    setArgsInput('');
    setEnvInput('');
    setRemoteUrlInput('');
    setCredentialInput('');
    setJsonInput('');
    setFieldErrors({});
  };

  const executeCreateEntries = async (
    entries: readonly CreateDirectMcpInput[],
    confirmStdio: boolean,
  ) => {
    if (!onCreateServer) return;
    setBusy(true);
    try {
      for (const entry of entries) {
        await onCreateServer({
          ...entry,
          ...(entry.transport === 'stdio' && confirmStdio ? { confirmed: true } : {}),
        });
      }
      resetForm();
      setAddOpen(false);
      const toast =
        entries.length > 1
          ? formatSettingsCopy(mcpCopy.jsonImportedToastTemplate, { count: entries.length })
          : mcpCopy.addedToast;
      setStatusMessage(toast);
      onNotify(toast, 'info');
    } catch (err) {
      const msg = formatLocalizedError(err, locale);
      setStatusMessage(msg);
      onNotify(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!onCreateServer) return;
    const errors: Record<string, string> = {};

    if (addMode === 'json') {
      const parsed = parseMcpJsonSnippet(jsonInput, defaultRisk);
      if (!parsed.ok) {
        errors['json'] =
          parsed.reason === 'invalid_json' ? mcpCopy.errInvalidJson : mcpCopy.errEmptyJsonServers;
        setFieldErrors(errors);
        return;
      }
      const stdioEntries = parsed.entries.filter((entry) => entry.transport === 'stdio');
      if (stdioEntries.length > 0) {
        setPendingConfirmLocal({
          entries: parsed.entries,
          commandSummary: stdioEntries
            .map((item) => [item.endpoint_or_cmd, ...(item.args ?? [])].join(' '))
            .join(' ; '),
        });
        return;
      }
      void executeCreateEntries(parsed.entries, false);
      return;
    }

    if (!nameInput.trim()) errors['name'] = mcpCopy.errNameRequired;

    if (addMode === 'local') {
      if (!commandInput.trim()) errors['command'] = mcpCopy.errCommandRequired;
      const parsedEnv = parseKeyValueLines(envInput);
      if (!parsedEnv.ok) errors['env'] = mcpCopy.errInvalidEnvLine;
      if (Object.keys(errors).length > 0) {
        setFieldErrors(errors);
        return;
      }
      const args = parseArgsText(argsInput);
      const env = parsedEnv.ok ? parsedEnv.values : {};
      const entry: CreateDirectMcpInput = {
        name: nameInput.trim(),
        transport: 'stdio',
        endpoint_or_cmd: commandInput.trim(),
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        default_risk_tier: defaultRisk,
      };
      setPendingConfirmLocal({
        entries: [entry],
        commandSummary: [entry.endpoint_or_cmd, ...args].join(' '),
      });
      return;
    }

    const cleanUrl = remoteUrlInput.trim();
    if (!/^https?:\/\/\S+/i.test(cleanUrl)) {
      errors['url'] = mcpCopy.errUrlRequired;
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    const cleanCred = credentialInput.trim();
    const entry: CreateDirectMcpInput = {
      name: nameInput.trim(),
      transport: remoteProtocol,
      endpoint_or_cmd: cleanUrl,
      ...(cleanCred
        ? { auth_mode: 'surrogate_header', credential_handle: cleanCred }
        : { auth_mode: 'none' }),
      default_risk_tier: defaultRisk,
    };
    void executeCreateEntries([entry], false);
  };

  const handleTest = async (server: McpServerRecord, reconnect = false) => {
    const fn = reconnect ? (onReconnectServer ?? onTestServer) : onTestServer;
    if (!fn) return;
    setTestingId(server.id);
    try {
      const result = await fn(server.id);
      setTestResults((prev) => ({ ...prev, [server.id]: result }));
      const toast = formatSettingsCopy(mcpCopy.testOkToastTemplate, {
        count: result.tools.length,
        ms: result.latency_ms ?? 0,
      });
      setStatusMessage(toast);
      onNotify(toast, 'info');
    } catch (err) {
      const msg = formatLocalizedError(err, locale);
      setStatusMessage(msg);
      onNotify(msg, 'error');
    } finally {
      setTestingId(null);
    }
  };

  const handleToolOverrideChange = async (
    server: McpServerRecord,
    toolName: string,
    patch: Partial<McpToolOverride>,
  ) => {
    if (!onPatchServer) return;
    const current = server.tool_overrides?.[toolName] ?? {
      risk_tier: server.default_risk_tier ?? 'medium',
      disabled: false,
    };
    const nextOverrides: Record<string, McpToolOverride> = {
      ...(server.tool_overrides ?? {}),
      [toolName]: {
        risk_tier: patch.risk_tier ?? current.risk_tier,
        disabled: patch.disabled ?? current.disabled,
      },
    };
    setBusy(true);
    try {
      await onPatchServer(server.id, { tool_overrides: nextOverrides });
      onNotify(mcpCopy.updatedToast, 'info');
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-card" data-testid="mcp-servers-card">
      <div className="settings-card-head settings-card-head-row">
        <div>
          <h4 className="settings-card-title">{mcpCopy.title}</h4>
          <p className="settings-card-desc">{mcpCopy.desc}</p>
        </div>
      </div>

      {statusMessage ? (
        <div className="sr-only" role="status" aria-live="polite">
          {statusMessage}
        </div>
      ) : null}

      {onCreateServer ? (
        <Disclosure
          className="settings-email-advanced"
          open={addOpen}
          onOpenChange={(next) => {
            setAddOpen(next);
            if (next) setAddMode('local');
            setFieldErrors({});
          }}
        >
          <DisclosureTrigger
            className="settings-email-advanced-toggle"
            data-testid="mcp-advanced-disclosure-trigger"
          >
            {({ open }) => (
              <>
                <span className="settings-email-advanced-label">{mcpCopy.advancedAddToggle}</span>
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
              <p className="settings-row-desc">{mcpCopy.advancedAddHint}</p>
              <form
                noValidate
                aria-busy={busy}
                onSubmit={handleSubmit}
                className="settings-form"
                data-testid="mcp-add-form"
              >
                <fieldset className="settings-mcp-mode-fieldset">
                  <legend className="settings-mcp-mode-legend">{mcpCopy.modeLegend}</legend>
                  <div className="settings-mcp-mode-group">
                    {(['local', 'remote', 'json'] as const).map((mode) => (
                      <label key={mode} className="settings-mcp-mode-option">
                        <input
                          type="radio"
                          className="sr-only"
                          name={`${formIdPrefix}-mode`}
                          value={mode}
                          checked={addMode === mode}
                          onChange={() => {
                            setAddMode(mode);
                            setFieldErrors({});
                          }}
                        />
                        <span>
                          {mode === 'local'
                            ? mcpCopy.modeLocal
                            : mode === 'remote'
                              ? mcpCopy.modeRemote
                              : mcpCopy.modeJson}
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                <div className="settings-form-grid settings-form-grid-2">
                  {addMode !== 'json' ? (
                    <div
                      className={
                        addMode === 'remote'
                          ? 'settings-field settings-field-wide'
                          : 'settings-field'
                      }
                    >
                      <label htmlFor={`${formIdPrefix}-name`}>{mcpCopy.nameLabel}</label>
                      <input
                        id={`${formIdPrefix}-name`}
                        name="name"
                        type="text"
                        required
                        value={nameInput}
                        onChange={(e) => {
                          setNameInput(e.target.value);
                          clearFieldError('name');
                        }}
                        placeholder={mcpCopy.namePlaceholder}
                        aria-invalid={fieldErrors['name'] ? 'true' : 'false'}
                        aria-describedby={
                          fieldErrors['name'] ? `${formIdPrefix}-name-err` : undefined
                        }
                        className="ailora-field"
                      />
                      {fieldErrors['name'] ? (
                        <span id={`${formIdPrefix}-name-err`} className="settings-mcp-field-error">
                          {fieldErrors['name']}
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {addMode !== 'remote' ? (
                    <div
                      className={
                        addMode === 'json' ? 'settings-field settings-field-wide' : 'settings-field'
                      }
                    >
                      <span>{mcpCopy.defaultRiskLabel}</span>
                      <Select
                        value={defaultRisk}
                        disabled={busy}
                        ariaLabel={mcpCopy.defaultRiskLabel}
                        onChange={(next) =>
                          setDefaultRisk(next === 'low' || next === 'high' ? next : 'medium')
                        }
                        options={[
                          { value: 'low', label: mcpCopy.toolPolicyLow },
                          { value: 'medium', label: mcpCopy.toolPolicyMedium },
                          { value: 'high', label: mcpCopy.toolPolicyHigh },
                        ]}
                      />
                    </div>
                  ) : null}

                  {addMode === 'local' ? (
                    <>
                      <div className="settings-field settings-field-wide">
                        <label htmlFor={`${formIdPrefix}-cmd`}>{mcpCopy.commandLabel}</label>
                        <span id={`${formIdPrefix}-cmd-hint`} className="settings-mcp-field-hint">
                          {mcpCopy.commandHint}
                        </span>
                        <input
                          id={`${formIdPrefix}-cmd`}
                          name="command"
                          type="text"
                          required
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={commandInput}
                          onChange={(e) => {
                            setCommandInput(e.target.value);
                            clearFieldError('command');
                          }}
                          placeholder={mcpCopy.commandPlaceholder}
                          aria-invalid={fieldErrors['command'] ? 'true' : 'false'}
                          aria-describedby={
                            fieldErrors['command']
                              ? `${formIdPrefix}-cmd-hint ${formIdPrefix}-cmd-err`
                              : `${formIdPrefix}-cmd-hint`
                          }
                          className="ailora-field"
                        />
                        {fieldErrors['command'] ? (
                          <span id={`${formIdPrefix}-cmd-err`} className="settings-mcp-field-error">
                            {fieldErrors['command']}
                          </span>
                        ) : null}
                      </div>

                      <div className="settings-field settings-field-wide">
                        <label htmlFor={`${formIdPrefix}-args`}>{mcpCopy.argsLabel}</label>
                        <span id={`${formIdPrefix}-args-hint`} className="settings-mcp-field-hint">
                          {mcpCopy.argsHint}
                        </span>
                        <input
                          id={`${formIdPrefix}-args`}
                          name="args"
                          type="text"
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={argsInput}
                          onChange={(e) => setArgsInput(e.target.value)}
                          placeholder={mcpCopy.argsPlaceholder}
                          aria-describedby={`${formIdPrefix}-args-hint`}
                          className="ailora-field"
                        />
                      </div>

                      <div className="settings-field settings-field-wide">
                        <label htmlFor={`${formIdPrefix}-env`}>{mcpCopy.envLabel}</label>
                        <span id={`${formIdPrefix}-env-hint`} className="settings-mcp-field-hint">
                          {mcpCopy.envHint}
                        </span>
                        <textarea
                          id={`${formIdPrefix}-env`}
                          name="env"
                          rows={2}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={envInput}
                          onChange={(e) => {
                            setEnvInput(e.target.value);
                            clearFieldError('env');
                          }}
                          placeholder={mcpCopy.envPlaceholder}
                          aria-invalid={fieldErrors['env'] ? 'true' : 'false'}
                          aria-describedby={
                            fieldErrors['env']
                              ? `${formIdPrefix}-env-hint ${formIdPrefix}-env-err`
                              : `${formIdPrefix}-env-hint`
                          }
                          className="ailora-field settings-mcp-textarea"
                        />
                        {fieldErrors['env'] ? (
                          <span id={`${formIdPrefix}-env-err`} className="settings-mcp-field-error">
                            {fieldErrors['env']}
                          </span>
                        ) : null}
                      </div>
                    </>
                  ) : null}

                  {addMode === 'remote' ? (
                    <>
                      <div className="settings-field settings-field-wide">
                        <label htmlFor={`${formIdPrefix}-url`}>{mcpCopy.remoteUrlLabel}</label>
                        <span id={`${formIdPrefix}-url-hint`} className="settings-mcp-field-hint">
                          {mcpCopy.remoteUrlHint}
                        </span>
                        <input
                          id={`${formIdPrefix}-url`}
                          name="url"
                          type="url"
                          required
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={remoteUrlInput}
                          onChange={(e) => {
                            setRemoteUrlInput(e.target.value);
                            clearFieldError('url');
                          }}
                          placeholder={mcpCopy.remoteUrlPlaceholder}
                          aria-invalid={fieldErrors['url'] ? 'true' : 'false'}
                          aria-describedby={
                            fieldErrors['url']
                              ? `${formIdPrefix}-url-hint ${formIdPrefix}-url-err`
                              : `${formIdPrefix}-url-hint`
                          }
                          className="ailora-field"
                        />
                        {fieldErrors['url'] ? (
                          <span id={`${formIdPrefix}-url-err`} className="settings-mcp-field-error">
                            {fieldErrors['url']}
                          </span>
                        ) : null}
                      </div>

                      <div className="settings-field">
                        <span>{mcpCopy.remoteProtocolLabel}</span>
                        <Select
                          value={remoteProtocol}
                          disabled={busy}
                          ariaLabel={mcpCopy.remoteProtocolLabel}
                          onChange={(next) =>
                            setRemoteProtocol(next === 'sse' ? 'sse' : 'streamable_http')
                          }
                          options={[
                            { value: 'streamable_http', label: mcpCopy.remoteProtocolHttp },
                            { value: 'sse', label: mcpCopy.remoteProtocolSse },
                          ]}
                        />
                      </div>

                      <div className="settings-field">
                        <span>{mcpCopy.defaultRiskLabel}</span>
                        <Select
                          value={defaultRisk}
                          disabled={busy}
                          ariaLabel={mcpCopy.defaultRiskLabel}
                          onChange={(next) =>
                            setDefaultRisk(next === 'low' || next === 'high' ? next : 'medium')
                          }
                          options={[
                            { value: 'low', label: mcpCopy.toolPolicyLow },
                            { value: 'medium', label: mcpCopy.toolPolicyMedium },
                            { value: 'high', label: mcpCopy.toolPolicyHigh },
                          ]}
                        />
                      </div>

                      <div className="settings-field settings-field-wide">
                        <label htmlFor={`${formIdPrefix}-cred`}>{mcpCopy.credentialLabel}</label>
                        <span id={`${formIdPrefix}-cred-hint`} className="settings-mcp-field-hint">
                          {mcpCopy.credentialHint}
                        </span>
                        <input
                          id={`${formIdPrefix}-cred`}
                          name="credential_handle"
                          type="text"
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={credentialInput}
                          onChange={(e) => setCredentialInput(e.target.value)}
                          placeholder={mcpCopy.credentialPlaceholder}
                          aria-describedby={`${formIdPrefix}-cred-hint`}
                          className="ailora-field"
                        />
                      </div>
                    </>
                  ) : null}

                  {addMode === 'json' ? (
                    <div className="settings-field settings-field-wide">
                      <label htmlFor={`${formIdPrefix}-json`}>{mcpCopy.jsonLabel}</label>
                      <span id={`${formIdPrefix}-json-hint`} className="settings-mcp-field-hint">
                        {mcpCopy.jsonHint}
                      </span>
                      <textarea
                        id={`${formIdPrefix}-json`}
                        name="json"
                        rows={8}
                        required
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={jsonInput}
                        onChange={(e) => {
                          setJsonInput(e.target.value);
                          clearFieldError('json');
                        }}
                        placeholder={mcpCopy.jsonPlaceholder}
                        aria-invalid={fieldErrors['json'] ? 'true' : 'false'}
                        aria-describedby={
                          fieldErrors['json']
                            ? `${formIdPrefix}-json-hint ${formIdPrefix}-json-err`
                            : `${formIdPrefix}-json-hint`
                        }
                        className="ailora-field settings-mcp-textarea"
                      />
                      {fieldErrors['json'] ? (
                        <span id={`${formIdPrefix}-json-err`} className="settings-mcp-field-error">
                          {fieldErrors['json']}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <div className="settings-form-actions settings-form-actions-end">
                  <button
                    type="submit"
                    disabled={busy}
                    className="settings-btn settings-btn-primary"
                  >
                    {busy ? mcpCopy.savingBtn : mcpCopy.submitAddBtn}
                  </button>
                </div>
              </form>
            </div>
          </DisclosureContent>
        </Disclosure>
      ) : null}

      {servers.length === 0 ? (
        <div className="settings-empty">{mcpCopy.empty}</div>
      ) : (
        <ul className="settings-list">
          {servers.map((srv) => {
            const state = srv.runtime_status?.state ?? 'disconnected';
            const needsConfirm =
              srv.approval_state !== undefined && srv.approval_state !== 'approved';
            const isPluginPackaged =
              srv.source_type !== undefined &&
              srv.source_type !== 'direct_mcp' &&
              srv.source_type !== 'legacy-mcp' &&
              Boolean(srv.plugin_name && srv.component_key);
            const canConfirmPending = isPluginPackaged
              ? Boolean(onApprovePluginMcp)
              : Boolean(onPatchServer);
            const testResult = testResults[srv.id];
            const isTesting = testingId === srv.id;
            return (
              <li key={srv.id} className="settings-mcp-item" data-testid={`mcp-server-${srv.id}`}>
                <div className="settings-list-row">
                  <div className="settings-row-copy">
                    <div className="settings-row-title">
                      <Plug size={15} aria-hidden="true" />
                      <span>{srv.name}</span>
                      <span className="settings-plugin-tag">
                        {mcpCopy.transportLabels[srv.transport] ?? srv.transport}
                      </span>
                      {isPluginPackaged && srv.plugin_name ? (
                        <span className="settings-plugin-tag">
                          {mcpCopy.pluginSourceBadgeTemplate.replace('{plugin}', srv.plugin_name)}
                        </span>
                      ) : null}
                      <span
                        className={`settings-plugin-status ${needsConfirm ? 'is-pending' : `is-${state}`}`}
                      >
                        {needsConfirm
                          ? mcpCopy.needsApprovalLabel
                          : (mcpCopy.statusLabels[state] ?? state)}
                      </span>
                    </div>
                    <div className="settings-row-desc settings-row-desc-mono">
                      {[srv.endpoint_or_cmd, ...(srv.args ?? [])].filter(Boolean).join(' ')}
                    </div>
                    {srv.runtime_status?.last_error ? (
                      <div className="settings-row-desc settings-plugin-error">
                        {srv.runtime_status.last_error}
                      </div>
                    ) : null}
                  </div>
                  <div className="settings-row-actions">
                    {needsConfirm && canConfirmPending ? (
                      <button
                        type="button"
                        className="settings-btn settings-btn-primary settings-btn-small"
                        disabled={busy}
                        onClick={() => setPendingConfirmApprove(srv)}
                      >
                        <span>{mcpCopy.confirmApproveBtn}</span>
                      </button>
                    ) : null}
                    {onTestServer ? (
                      <button
                        type="button"
                        className="settings-btn settings-btn-quiet settings-btn-small"
                        disabled={busy || isTesting || !srv.enabled || needsConfirm}
                        onClick={() => void handleTest(srv, false)}
                      >
                        <Play size={14} aria-hidden="true" />
                        <span>{isTesting ? mcpCopy.testingBtn : mcpCopy.testBtn}</span>
                      </button>
                    ) : null}
                    {srv.transport === 'stdio' && (onReconnectServer || onTestServer) ? (
                      <button
                        type="button"
                        className="settings-btn settings-btn-quiet settings-btn-small"
                        disabled={busy || isTesting || !srv.enabled || needsConfirm}
                        onClick={() => void handleTest(srv, true)}
                      >
                        <RefreshCw size={14} aria-hidden="true" />
                        <span>{mcpCopy.reconnectBtn}</span>
                      </button>
                    ) : null}
                    {onPatchServer ? (
                      <Switch
                        checked={srv.enabled}
                        disabled={busy || (!srv.enabled && needsConfirm && !canConfirmPending)}
                        ariaLabel={formatSettingsCopy(mcpCopy.toggleAriaTemplate, {
                          name: srv.name,
                        })}
                        onCheckedChange={(next) => {
                          if (next && needsConfirm) {
                            if (!canConfirmPending) return;
                            setPendingConfirmApprove(srv);
                            return;
                          }
                          setBusy(true);
                          void onPatchServer(srv.id, { enabled: next })
                            .then(() => onNotify(mcpCopy.updatedToast, 'info'))
                            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                            .finally(() => setBusy(false));
                        }}
                      />
                    ) : null}
                    {onDeleteServer ? (
                      <button
                        type="button"
                        aria-label={`${mcpCopy.removeAria} ${srv.name}`}
                        disabled={busy}
                        onClick={() => setPendingDelete(srv)}
                        className="settings-icon-btn"
                      >
                        <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                      </button>
                    ) : null}
                  </div>
                </div>

                {testResult ? (
                  <div
                    className="settings-mcp-tools-panel"
                    data-testid={`mcp-tools-panel-${srv.id}`}
                  >
                    <div className="settings-row-desc">
                      {formatSettingsCopy(mcpCopy.toolListSummaryTemplate, {
                        count: testResult.tools.length,
                        ms: testResult.latency_ms ?? 0,
                      })}
                    </div>
                    {testResult.tools.length > 0 ? (
                      <ul className="settings-mcp-tools-list">
                        {testResult.tools.map((toolItem) => {
                          const override = srv.tool_overrides?.[toolItem.name];
                          const currentRisk: 'low' | 'medium' | 'high' =
                            override?.risk_tier ??
                            (toolItem.risk_tier === 'low' || toolItem.risk_tier === 'high'
                              ? toolItem.risk_tier
                              : 'medium');
                          const isEnabled = !(override?.disabled ?? toolItem.disabled ?? false);
                          return (
                            <li key={toolItem.name} className="settings-mcp-tool-row">
                              <div className="settings-row-copy">
                                <div className="settings-row-title settings-row-desc-mono">
                                  {toolItem.name}
                                  {toolItem.read_only_hint ? (
                                    <span className="settings-plugin-tag">
                                      {mcpCopy.toolReadOnlyTag}
                                    </span>
                                  ) : null}
                                  {toolItem.destructive_hint ? (
                                    <span className="settings-plugin-status is-error">
                                      {mcpCopy.toolDestructiveTag}
                                    </span>
                                  ) : null}
                                </div>
                                {toolItem.description ? (
                                  <div className="settings-row-desc">{toolItem.description}</div>
                                ) : null}
                              </div>
                              {onPatchServer ? (
                                <div className="settings-mcp-tool-controls">
                                  <Select
                                    value={currentRisk}
                                    disabled={busy}
                                    ariaLabel={formatSettingsCopy(mcpCopy.toolPolicyAriaTemplate, {
                                      tool: toolItem.name,
                                    })}
                                    onChange={(next) =>
                                      void handleToolOverrideChange(srv, toolItem.name, {
                                        risk_tier:
                                          next === 'low' || next === 'high' ? next : 'medium',
                                      })
                                    }
                                    options={[
                                      { value: 'low', label: mcpCopy.toolPolicyLow },
                                      { value: 'medium', label: mcpCopy.toolPolicyMedium },
                                      { value: 'high', label: mcpCopy.toolPolicyHigh },
                                    ]}
                                  />
                                  <Switch
                                    checked={isEnabled}
                                    disabled={busy}
                                    ariaLabel={formatSettingsCopy(mcpCopy.toolEnableAriaTemplate, {
                                      tool: toolItem.name,
                                    })}
                                    onCheckedChange={(next) =>
                                      void handleToolOverrideChange(srv, toolItem.name, {
                                        disabled: !next,
                                      })
                                    }
                                  />
                                </div>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmDialog
        open={pendingConfirmLocal !== null}
        title={mcpCopy.confirmLocalTitle}
        body={formatSettingsCopy(mcpCopy.confirmLocalBodyTemplate, {
          command: pendingConfirmLocal?.commandSummary ?? '',
        })}
        confirmLabel={mcpCopy.confirmLocalBtn}
        cancelLabel={copy.cancelBtn}
        onCancel={() => setPendingConfirmLocal(null)}
        onConfirm={() => {
          const target = pendingConfirmLocal;
          setPendingConfirmLocal(null);
          if (!target) return;
          void executeCreateEntries(target.entries, true);
        }}
      />

      <ConfirmDialog
        open={pendingConfirmApprove !== null}
        title={mcpCopy.confirmApproveTitle}
        body={formatSettingsCopy(mcpCopy.confirmApproveBodyTemplate, {
          name: pendingConfirmApprove?.name ?? '',
          command: [
            pendingConfirmApprove?.endpoint_or_cmd ?? '',
            ...(pendingConfirmApprove?.args ?? []),
          ]
            .filter(Boolean)
            .join(' '),
        })}
        confirmLabel={mcpCopy.confirmApproveBtn}
        cancelLabel={copy.cancelBtn}
        onCancel={() => setPendingConfirmApprove(null)}
        onConfirm={() => {
          const target = pendingConfirmApprove;
          setPendingConfirmApprove(null);
          if (!target) return;
          const isPluginPackaged =
            target.source_type !== undefined &&
            target.source_type !== 'direct_mcp' &&
            target.source_type !== 'legacy-mcp' &&
            Boolean(target.plugin_name && target.component_key);
          setBusy(true);
          const actionPromise =
            isPluginPackaged && onApprovePluginMcp && target.plugin_name && target.component_key
              ? onApprovePluginMcp(target.plugin_name, target.component_key).then(() =>
                  !target.enabled && onPatchServer
                    ? onPatchServer(target.id, { enabled: true }).then(() => undefined)
                    : undefined,
                )
              : onPatchServer
                ? onPatchServer(target.id, { enabled: true, confirmed: true }).then(() => undefined)
                : Promise.resolve();
          void actionPromise
            .then(() => {
              setStatusMessage(mcpCopy.updatedToast);
              onNotify(mcpCopy.updatedToast, 'info');
            })
            .catch((err) => {
              const msg = formatLocalizedError(err, locale);
              setStatusMessage(msg);
              onNotify(msg, 'error');
            })
            .finally(() => setBusy(false));
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={mcpCopy.confirmDeleteTitle}
        body={formatSettingsCopy(mcpCopy.confirmDeleteBodyTemplate, {
          name: pendingDelete?.name ?? '',
        })}
        confirmLabel={mcpCopy.confirmDeleteBtn}
        cancelLabel={copy.cancelBtn}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const target = pendingDelete;
          setPendingDelete(null);
          if (!target || !onDeleteServer) return;
          setBusy(true);
          void onDeleteServer(target.id)
            .then(() => {
              setTestResults((prev) => {
                const next = { ...prev };
                delete next[target.id];
                return next;
              });
              onNotify(mcpCopy.removedToast, 'info');
            })
            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
            .finally(() => setBusy(false));
        }}
      />
    </section>
  );
}
