import { useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CaretRight as ChevronRight,
  CheckCircle,
  Plug,
  Plus,
  ShieldCheck,
  Trash as Trash2,
  WarningCircle,
} from '@phosphor-icons/react';
import { Select } from '../ui/Select.js';
import { Switch } from '../ui/Switch.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';
import { formatLocalizedError } from '../../lib/errors.js';
import type {
  LocaleCode,
  PluginAuditResult,
  PluginComponentRecord,
  PluginComponentType,
  PluginRecord,
  PluginStagePreview,
} from '../../lib/types.js';

export interface PluginsSectionProps {
  readonly locale: LocaleCode;
  readonly plugins?: readonly PluginRecord[] | undefined;
  readonly onImportPlugin?:
    | ((input: {
        readonly source: 'url' | 'upload' | 'directory';
        readonly url?: string | undefined;
        readonly sha256?: string | undefined;
        readonly filename?: string | undefined;
        readonly archive_base64?: string | undefined;
        readonly directory_path?: string | undefined;
      }) => Promise<PluginStagePreview>)
    | undefined;
  readonly onConfirmPluginImport?:
    | ((
        ticketId: string,
        decision: 'confirm' | 'cancel',
      ) => Promise<{
        readonly ok: boolean;
        readonly cancelled: boolean;
        readonly plugin?: PluginRecord;
      }>)
    | undefined;
  readonly onTogglePlugin?: ((name: string, enabled: boolean) => Promise<void>) | undefined;
  readonly onDeletePlugin?: ((name: string) => Promise<void>) | undefined;
  readonly onPluginComponentAction?:
    | ((
        name: string,
        type: PluginComponentType,
        key: string,
        action: 'approve' | 'revoke' | 'enable' | 'disable',
      ) => Promise<void>)
    | undefined;
  readonly onPatchPluginComponent?:
    | ((
        name: string,
        key: string,
        patch: {
          readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
          readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
        },
      ) => Promise<void>)
    | undefined;
  readonly onAuditPlugins?: (() => Promise<PluginAuditResult>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

function readString(rec: Readonly<Record<string, unknown>>, key: string): string {
  const value = rec[key];
  return typeof value === 'string' ? value : '';
}

function readStringArray(rec: Readonly<Record<string, unknown>>, key: string): string[] {
  const value = rec[key];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('File read failed'));
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.readAsDataURL(file);
  });
}

export function PluginsSection({
  locale,
  plugins = [],
  onImportPlugin,
  onConfirmPluginImport,
  onTogglePlugin,
  onDeletePlugin,
  onPluginComponentAction,
  onPatchPluginComponent,
  onAuditPlugins,
  onNotify,
}: PluginsSectionProps) {
  const isEn = locale === 'en-US';
  const [detailName, setDetailName] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<'url' | 'upload' | 'directory'>('url');
  const [urlInput, setUrlInput] = useState('');
  const [shaInput, setShaInput] = useState('');
  const [directoryInput, setDirectoryInput] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<PluginStagePreview | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [pendingToggle, setPendingToggle] = useState<{
    readonly name: string;
    readonly displayName: string;
    readonly enabled: boolean;
  } | null>(null);
  const [pendingComponentAction, setPendingComponentAction] = useState<{
    readonly name: string;
    readonly displayName: string;
    readonly type: PluginComponentType;
    readonly key: string;
    readonly componentDisplay: string;
    readonly action: 'approve' | 'revoke' | 'enable' | 'disable';
  } | null>(null);
  const [pendingPatch, setPendingPatch] = useState<{
    readonly name: string;
    readonly componentKey: string;
    readonly componentDisplay: string;
    readonly patch: {
      readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
      readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
    };
    readonly label: string;
  } | null>(null);
  const [audit, setAudit] = useState<PluginAuditResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const userPlugins = useMemo(() => plugins.filter((plugin) => !plugin.built_in), [plugins]);
  const builtinPlugins = useMemo(() => plugins.filter((plugin) => plugin.built_in), [plugins]);
  const detail = detailName ? (plugins.find((plugin) => plugin.name === detailName) ?? null) : null;

  const statusLabel = (status: string): string => {
    const zh: Record<string, string> = {
      ready: '可用',
      needs_approval: '待审批',
      disabled: '已禁用',
      invalid: '无效',
      unsupported: '不支持',
      quarantined: '已隔离',
      unavailable: '暂不可用',
      error: '出错',
      pending: '待审批',
      approved: '已批准',
      revoked: '已撤销',
      not_required: '无需审批',
    };
    const en: Record<string, string> = {
      ready: 'Ready',
      needs_approval: 'Needs approval',
      disabled: 'Disabled',
      invalid: 'Invalid',
      unsupported: 'Unsupported',
      quarantined: 'Quarantined',
      unavailable: 'Unavailable',
      error: 'Error',
      pending: 'Pending',
      approved: 'Approved',
      revoked: 'Revoked',
      not_required: 'No approval needed',
    };
    return (isEn ? en[status] : zh[status]) ?? status;
  };

  const sourceLabel = (source: string): string => {
    const zh: Record<string, string> = {
      builtin: '系统内置',
      url: '网址安装',
      upload: '压缩包上传',
      directory: '本地目录',
      conversation: '对话创建',
      'legacy-mcp': '旧版 MCP 迁移',
      'legacy-skill': '旧版技能迁移',
      legacy: '兼容接口',
    };
    const en: Record<string, string> = {
      builtin: 'Built-in',
      url: 'From URL',
      upload: 'Uploaded archive',
      directory: 'Local folder',
      conversation: 'Created in chat',
      'legacy-mcp': 'Migrated MCP',
      'legacy-skill': 'Migrated skill',
      legacy: 'Compatibility API',
    };
    return (isEn ? en[source] : zh[source]) ?? source;
  };

  const componentTypeLabel = (type: string): string => {
    if (type === 'skill') return isEn ? 'Skill' : '技能';
    if (type === 'mcp') return isEn ? 'External tool' : '外部工具';
    if (type === 'unsupported') return isEn ? 'Unsupported' : '不支持的内容';
    return type;
  };

  const runAction = async (fn: () => Promise<void>, okMessage?: string) => {
    setBusy(true);
    try {
      await fn();
      if (okMessage) onNotify(okMessage, 'info');
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onImportPlugin) return;
    setBusy(true);
    try {
      let result: PluginStagePreview;
      if (addMode === 'url') {
        if (!/^https:\/\//i.test(urlInput.trim())) {
          onNotify(isEn ? 'Use an HTTPS URL.' : '请填写 HTTPS 地址。', 'error');
          return;
        }
        if (!/^[a-f0-9]{64}$/.test(shaInput.trim())) {
          onNotify(
            isEn
              ? 'A pinned lowercase sha256 (64 hex chars) is required.'
              : '需要填好固定的 sha256（64 位小写十六进制）。',
            'error',
          );
          return;
        }
        result = await onImportPlugin({
          source: 'url',
          url: urlInput.trim(),
          sha256: shaInput.trim(),
        });
      } else if (addMode === 'upload') {
        if (!uploadFile) {
          onNotify(isEn ? 'Choose an archive first.' : '请先选择压缩包。', 'error');
          return;
        }
        const archive_base64 = await fileToBase64(uploadFile);
        result = await onImportPlugin({
          source: 'upload',
          filename: uploadFile.name,
          archive_base64,
        });
      } else {
        if (!directoryInput.trim()) {
          onNotify(isEn ? 'Enter a folder path.' : '请填写目录路径。', 'error');
          return;
        }
        result = await onImportPlugin({
          source: 'directory',
          directory_path: directoryInput.trim(),
        });
      }
      setPreview(result);
      setAddOpen(false);
      setUrlInput('');
      setShaInput('');
      setDirectoryInput('');
      setUploadFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmPreview = async (decision: 'confirm' | 'cancel') => {
    if (!preview || !onConfirmPluginImport) return;
    setBusy(true);
    try {
      const res = await onConfirmPluginImport(preview.ticket_id, decision);
      setPreview(null);
      if (decision === 'confirm') {
        onNotify(
          res.cancelled
            ? isEn
              ? 'Cancelled.'
              : '已取消。'
            : isEn
              ? 'Plugin installed. Approve its components before use.'
              : '插件已安装；需要的组件请逐项批准后使用。',
          'info',
        );
        if (res.plugin?.name) setDetailName(res.plugin.name);
      } else {
        onNotify(isEn ? 'Import cancelled.' : '已取消导入。', 'info');
      }
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setBusy(false);
    }
  };

  const renderComponentActions = (plugin: PluginRecord, comp: PluginComponentRecord) => {
    const builtin = plugin.built_in === true;
    if (builtin) return null;
    const canApprove =
      comp.status !== 'invalid' &&
      comp.status !== 'unsupported' &&
      comp.status !== 'quarantined' &&
      comp.approval_state !== 'approved' &&
      !(comp.approval_state === 'not_required' && comp.status === 'ready');
    const canRevoke = comp.approval_state === 'approved' || comp.approval_state === 'pending';
    return (
      <div className="settings-row-actions">
        {onPluginComponentAction ? (
          <>
            {canApprove ? (
              <button
                type="button"
                className="settings-btn settings-btn-primary settings-btn-small"
                disabled={busy}
                onClick={() =>
                  setPendingComponentAction({
                    name: plugin.name,
                    displayName: plugin.display_name,
                    type: comp.component_type,
                    key: comp.component_key,
                    componentDisplay: comp.display_name,
                    action: 'approve',
                  })
                }
              >
                {isEn ? 'Approve' : '批准'}
              </button>
            ) : null}
            {canRevoke ? (
              <button
                type="button"
                className="settings-btn settings-btn-quiet settings-btn-small"
                disabled={busy}
                onClick={() =>
                  setPendingComponentAction({
                    name: plugin.name,
                    displayName: plugin.display_name,
                    type: comp.component_type,
                    key: comp.component_key,
                    componentDisplay: comp.display_name,
                    action: 'revoke',
                  })
                }
              >
                {isEn ? 'Revoke' : '撤销'}
              </button>
            ) : null}
            {comp.status !== 'invalid' && comp.status !== 'unsupported' ? (
              <button
                type="button"
                className="settings-btn settings-btn-quiet settings-btn-small"
                disabled={busy || comp.status === 'quarantined'}
                onClick={() =>
                  setPendingComponentAction({
                    name: plugin.name,
                    displayName: plugin.display_name,
                    type: comp.component_type,
                    key: comp.component_key,
                    componentDisplay: comp.display_name,
                    action: comp.enabled ? 'disable' : 'enable',
                  })
                }
              >
                {comp.enabled ? (isEn ? 'Disable' : '禁用') : isEn ? 'Enable' : '启用'}
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    );
  };

  const renderComponentCard = (plugin: PluginRecord, comp: PluginComponentRecord) => {
    const config = comp.config;
    const transport = readString(config, 'transport');
    const isStdio = transport === 'stdio_sandbox' || transport === 'stdio';
    const url = readString(config, 'command_or_url') || readString(config, 'url');
    const command = readString(config, 'command');
    const policy = readString(config, 'elicitation_policy') || 'approval_gated';
    const risk = readString(config, 'default_risk_tier') || 'medium';
    return (
      <li
        key={`${comp.component_type}:${comp.component_key}`}
        className="settings-plugin-component"
      >
        <div className="settings-list-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">
              {comp.display_name}
              <span className="settings-plugin-tag">{componentTypeLabel(comp.component_type)}</span>
              <span className={`settings-plugin-status is-${comp.status}`}>
                {statusLabel(comp.status)}
              </span>
              {comp.approval_state !== 'not_required' ? (
                <span className="settings-plugin-tag">{statusLabel(comp.approval_state)}</span>
              ) : null}
            </div>
            <div className="settings-row-desc settings-row-desc-mono">
              {comp.component_key} · {comp.digest.slice(0, 12)}…
            </div>
            {comp.component_type === 'mcp' ? (
              <div className="settings-row-desc settings-row-desc-mono">
                {[transport, url || command].filter(Boolean).join(' · ')}
              </div>
            ) : null}
            {comp.allowed_tools.length > 0 ? (
              <div className="settings-row-desc">
                {isEn ? 'Tools' : '工具'}：{comp.allowed_tools.join(', ')}
              </div>
            ) : null}
            {comp.egress_domains.length > 0 ? (
              <div className="settings-row-desc">
                {isEn ? 'Allowed sites' : '允许站点'}：{comp.egress_domains.join(', ')}
              </div>
            ) : null}
            <div className="settings-row-desc" data-testid="plugin-component-usage">
              {isEn
                ? `Used ${comp.usage_count} times (${comp.success_count} ok · ${comp.failure_count} failed)`
                : `使用 ${comp.usage_count} 次（成功 ${comp.success_count} · 失败 ${comp.failure_count}）`}
              {comp.last_used_at
                ? ` · ${
                    isEn ? 'Last used ' : '最近使用 '
                  }${new Date(comp.last_used_at).toLocaleDateString(isEn ? 'en-US' : 'zh-CN')}`
                : ''}
            </div>
            {comp.quarantine_reason ? (
              <div className="settings-row-desc settings-plugin-error">
                {isEn ? 'Quarantine' : '隔离原因'}：{comp.quarantine_reason}
              </div>
            ) : null}
            {comp.component_type === 'mcp' &&
            plugin.built_in !== true &&
            onPatchPluginComponent &&
            comp.status !== 'invalid' &&
            comp.status !== 'unsupported' &&
            comp.status !== 'quarantined' ? (
              <div className="settings-plugin-policy">
                <span>{isEn ? 'Additional info requests' : '补充信息请求'}</span>
                {isStdio ? (
                  <>
                    <span className="settings-plugin-tag">{isEn ? 'Unsupported' : '不支持'}</span>
                    <span className="settings-row-desc">
                      {isEn
                        ? 'stdio transport cannot request additional info; always declined.'
                        : '本地 stdio 传输不支持补充信息请求，始终按拒绝处理。'}
                    </span>
                  </>
                ) : (
                  <Select
                    value={policy}
                    disabled={busy}
                    ariaLabel={isEn ? 'Elicitation policy' : '补充信息策略'}
                    onChange={(next) =>
                      setPendingPatch({
                        name: plugin.name,
                        componentKey: comp.component_key,
                        componentDisplay: comp.display_name,
                        patch: {
                          elicitation_policy: next === 'deny' ? 'deny' : 'approval_gated',
                        },
                        label: isEn ? 'Additional info policy' : '补充信息策略',
                      })
                    }
                    options={[
                      { value: 'approval_gated', label: isEn ? 'Ask me first' : '需要审批' },
                      { value: 'deny', label: isEn ? 'Decline' : '拒绝' },
                    ]}
                  />
                )}
                <span>{isEn ? 'Risk' : '风险'}</span>
                <Select
                  value={risk}
                  disabled={busy}
                  ariaLabel={isEn ? 'Default risk tier' : '默认风险等级'}
                  onChange={(next) =>
                    setPendingPatch({
                      name: plugin.name,
                      componentKey: comp.component_key,
                      componentDisplay: comp.display_name,
                      patch: {
                        default_risk_tier: next === 'low' || next === 'high' ? next : 'medium',
                      },
                      label: isEn ? 'Default risk tier' : '默认风险等级',
                    })
                  }
                  options={[
                    { value: 'low', label: isEn ? 'Light' : '轻' },
                    { value: 'medium', label: isEn ? 'Moderate' : '适中' },
                    { value: 'high', label: isEn ? 'High' : '高' },
                  ]}
                />
              </div>
            ) : null}
          </div>
          {renderComponentActions(plugin, comp)}
        </div>
      </li>
    );
  };

  const renderPreviewComponent = (comp: Readonly<Record<string, unknown>>, index: number) => {
    const tools = readStringArray(comp, 'allowed_tools');
    const egress = readStringArray(comp, 'egress_domains');
    return (
      <li
        key={`${readString(comp, 'component_key')}:${index}`}
        className="settings-plugin-component"
      >
        <div className="settings-list-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">
              {readString(comp, 'display_name') || readString(comp, 'component_key')}
              <span className="settings-plugin-tag">
                {componentTypeLabel(readString(comp, 'component_type'))}
              </span>
              <span className="settings-plugin-tag">{statusLabel(readString(comp, 'status'))}</span>
            </div>
            {tools.length > 0 ? (
              <div className="settings-row-desc">
                {isEn ? 'Tools' : '工具'}：{tools.join(', ')}
              </div>
            ) : null}
            {egress.length > 0 ? (
              <div className="settings-row-desc">
                {isEn ? 'Allowed sites' : '允许站点'}：{egress.join(', ')}
              </div>
            ) : null}
          </div>
        </div>
      </li>
    );
  };

  const pluginStatusBadge = (plugin: PluginRecord) => (
    <span className={`settings-plugin-status is-${plugin.status}`}>
      {statusLabel(plugin.status)}
    </span>
  );

  if (detail) {
    return (
      <div className="settings-pane">
        <div className="settings-form-head">
          <button type="button" onClick={() => setDetailName(null)} className="settings-back-btn">
            <ArrowLeft size={16} aria-hidden="true" />
            <span>{isEn ? 'Back to plugins' : '返回插件列表'}</span>
          </button>
          <span className="settings-form-name">{isEn ? 'Plugin details' : '插件详情'}</span>
        </div>
        <section className="settings-card">
          <div className="settings-card-head settings-card-head-row">
            <div>
              <h4 className="settings-card-title">
                {detail.display_name} {pluginStatusBadge(detail)}
              </h4>
              <p className="settings-card-desc">{detail.description || detail.name}</p>
              <p className="settings-row-desc settings-row-desc-mono">
                {detail.name} · v{detail.version} · {sourceLabel(detail.source_type)}
                {detail.source_ref ? ` · ${detail.source_ref}` : ''}
              </p>
              {detail.manifest_sha256 ? (
                <p
                  className="settings-row-desc settings-row-desc-mono"
                  title={detail.manifest_sha256}
                >
                  digest {detail.manifest_sha256.slice(0, 16)}…
                </p>
              ) : null}
            </div>
            {detail.built_in !== true && onTogglePlugin ? (
              <Switch
                checked={detail.enabled}
                disabled={busy}
                onCheckedChange={(next) =>
                  setPendingToggle({
                    name: detail.name,
                    displayName: detail.display_name,
                    enabled: next,
                  })
                }
                ariaLabel={detail.display_name}
              />
            ) : null}
          </div>
          {detail.built_in === true ? (
            <p className="settings-footnote">
              {isEn
                ? 'Built-in system plugins are read-only and always available.'
                : '系统内置插件只读保留，始终可用。'}
            </p>
          ) : null}
          {(detail.components ?? []).length === 0 ? (
            <div className="settings-empty">
              {isEn ? 'This plugin has no components yet.' : '这个插件里还没有组件。'}
            </div>
          ) : (
            <ul className="settings-list settings-plugin-components">
              {(detail.components ?? []).map((comp) => renderComponentCard(detail, comp))}
            </ul>
          )}
          {detail.built_in !== true && onDeletePlugin ? (
            <div className="settings-form-actions">
              <button
                type="button"
                className="settings-link-danger"
                disabled={busy}
                onClick={() => setPendingDelete(detail.name)}
              >
                <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                <span>{isEn ? 'Remove plugin' : '移除插件'}</span>
              </button>
            </div>
          ) : null}
        </section>
        <ConfirmDialog
          open={pendingToggle !== null}
          title={
            pendingToggle?.enabled
              ? isEn
                ? `Enable ${pendingToggle.displayName}?`
                : `启用「${pendingToggle?.displayName ?? ''}」？`
              : isEn
                ? `Disable ${pendingToggle?.displayName ?? 'plugin'}?`
                : `禁用「${pendingToggle?.displayName ?? ''}」？`
          }
          body={
            pendingToggle?.enabled
              ? isEn
                ? 'Its approved skills and external tools become available from the next new task.'
                : '它已批准的工作手则与外部工具会从下一个新任务开始可用。'
              : isEn
                ? 'Active calls to its external tools are blocked immediately; existing approvals are kept.'
                : '正在进行的调用会被立刻拦住；已有审批会保留。'
          }
          confirmLabel={
            pendingToggle?.enabled ? (isEn ? 'Enable' : '确认启用') : isEn ? 'Disable' : '确认禁用'
          }
          cancelLabel={isEn ? 'Cancel' : '取消'}
          onCancel={() => setPendingToggle(null)}
          onConfirm={() => {
            const target = pendingToggle;
            setPendingToggle(null);
            if (!target || !onTogglePlugin) return;
            void runAction(
              () => onTogglePlugin(target.name, target.enabled),
              target.enabled
                ? isEn
                  ? 'Plugin enabled.'
                  : '插件已启用。'
                : isEn
                  ? 'Plugin disabled.'
                  : '插件已禁用。',
            );
          }}
        />
        <ConfirmDialog
          open={pendingDelete !== null}
          title={isEn ? 'Remove this plugin?' : '移除这个插件？'}
          body={
            isEn
              ? 'Its components, approvals and local plugin data will be removed. This cannot be undone.'
              : '它的组件、审批记录与本地插件数据都会被移除，且无法恢复。'
          }
          confirmLabel={isEn ? 'Remove' : '确认移除'}
          cancelLabel={isEn ? 'Cancel' : '取消'}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const name = pendingDelete;
            setPendingDelete(null);
            if (!name || !onDeletePlugin) return;
            void runAction(
              async () => {
                await onDeletePlugin(name);
                setDetailName(null);
              },
              isEn ? 'Plugin removed.' : '插件已移除。',
            );
          }}
        />
        <ConfirmDialog
          open={pendingComponentAction !== null}
          title={
            pendingComponentAction?.action === 'approve'
              ? isEn
                ? `Approve ${pendingComponentAction.componentDisplay}?`
                : `批准组件「${pendingComponentAction?.componentDisplay ?? ''}」？`
              : pendingComponentAction?.action === 'revoke'
                ? isEn
                  ? `Revoke approval for ${pendingComponentAction.componentDisplay}?`
                  : `撤销组件「${pendingComponentAction?.componentDisplay ?? ''}」的授权？`
                : pendingComponentAction?.action === 'disable'
                  ? isEn
                    ? `Disable ${pendingComponentAction.componentDisplay}?`
                    : `禁用组件「${pendingComponentAction?.componentDisplay ?? ''}」？`
                  : isEn
                    ? `Enable ${pendingComponentAction?.componentDisplay ?? ''}?`
                    : `启用组件「${pendingComponentAction?.componentDisplay ?? ''}」？`
          }
          body={
            pendingComponentAction?.action === 'approve'
              ? isEn
                ? 'The component can run within its listed tools and sites starting from the next new task.'
                : '从下一个新任务开始，该组件可以在所列工具与站点范围内运行。'
              : pendingComponentAction?.action === 'revoke'
                ? isEn
                  ? 'Its approval is removed and calls stop on the next new task.'
                  : '授权会被移除，下一个新任务起不再运行。'
                : pendingComponentAction?.action === 'disable'
                  ? isEn
                    ? 'Calls to this component are blocked immediately; its approval is kept.'
                    : '该组件的调用会立刻被拦住；已有审批会保留。'
                  : isEn
                    ? 'The component becomes available starting from the next new task.'
                    : '该组件会从下一个新任务开始可用。'
          }
          confirmLabel={
            pendingComponentAction?.action === 'approve'
              ? isEn
                ? 'Approve'
                : '确认批准'
              : pendingComponentAction?.action === 'revoke'
                ? isEn
                  ? 'Revoke'
                  : '确认撤销'
                : pendingComponentAction?.action === 'disable'
                  ? isEn
                    ? 'Disable'
                    : '确认禁用'
                  : isEn
                    ? 'Enable'
                    : '确认启用'
          }
          cancelLabel={isEn ? 'Cancel' : '取消'}
          onCancel={() => setPendingComponentAction(null)}
          onConfirm={() => {
            const target = pendingComponentAction;
            setPendingComponentAction(null);
            if (!target || !onPluginComponentAction) return;
            void runAction(
              () => onPluginComponentAction(target.name, target.type, target.key, target.action),
              target.action === 'approve'
                ? isEn
                  ? 'Component approved.'
                  : '组件已批准。'
                : target.action === 'revoke'
                  ? isEn
                    ? 'Approval revoked.'
                    : '已撤销组件授权。'
                  : target.action === 'disable'
                    ? isEn
                      ? 'Component disabled.'
                      : '组件已禁用。'
                    : isEn
                      ? 'Component enabled.'
                      : '组件已启用。',
            );
          }}
        />
        <ConfirmDialog
          open={pendingPatch !== null}
          title={isEn ? 'Change external tool settings?' : '更改外部工具设置？'}
          body={
            isEn
              ? 'Changing this setting changes the component digest and resets its approval; re-approval is required before the next run.'
              : '更改此设置会改变组件摘要并重置已有批准，下一个任务运行前需要重新批准。'
          }
          confirmLabel={isEn ? 'Save' : '确认保存'}
          cancelLabel={isEn ? 'Cancel' : '取消'}
          onCancel={() => setPendingPatch(null)}
          onConfirm={() => {
            const target = pendingPatch;
            setPendingPatch(null);
            if (!target || !onPatchPluginComponent) return;
            void runAction(
              () => onPatchPluginComponent(target.name, target.componentKey, target.patch),
              isEn ? 'Policy saved.' : '策略已保存。',
            );
          }}
        />
      </div>
    );
  }

  return (
    <div className="settings-pane">
      <section className="settings-card">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <h4 className="settings-card-title">{isEn ? 'Plugins' : '插件'}</h4>
            <p className="settings-card-desc">
              {isEn
                ? 'One home for skills and external tools. Installed content changes take effect on the next new task; disabling or removing an external tool blocks its calls immediately.'
                : '技能与外部工具统一收在这里。新增或更新内容从下一个新任务开始生效；禁用或移除外部工具会立刻拦住正在进行的调用。'}
            </p>
          </div>
          <div className="settings-row-actions">
            {onAuditPlugins ? (
              <button
                type="button"
                className="settings-btn settings-btn-quiet settings-btn-small"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    const result = await onAuditPlugins();
                    setAudit(result);
                    onNotify(
                      result.ok
                        ? isEn
                          ? 'All plugins look healthy.'
                          : '插件检查完成，没有发现异常。'
                        : isEn
                          ? 'Some plugins need attention.'
                          : '检查发现需要留意的插件。',
                      result.ok ? 'info' : 'error',
                    );
                  })
                }
              >
                <ShieldCheck size={16} aria-hidden="true" />
                <span>{isEn ? 'Audit' : '检查'}</span>
              </button>
            ) : null}
            {onImportPlugin ? (
              <button
                type="button"
                className="settings-btn settings-btn-primary"
                onClick={() => setAddOpen((v) => !v)}
              >
                <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                <span>
                  {addOpen ? (isEn ? 'Close' : '收起') : isEn ? 'Add plugin' : '添加插件'}
                </span>
              </button>
            ) : null}
          </div>
        </div>

        {audit ? (
          <div className="settings-plugin-audit" role="status">
            <span>
              {isEn
                ? `${audit.plugins} plugin(s), ${audit.components} component(s)`
                : `${audit.plugins} 个插件、${audit.components} 个组件`}
            </span>
            {audit.quarantined.length + audit.invalid.length + audit.unavailable.length > 0 ? (
              <span className="settings-plugin-error">
                {[
                  audit.quarantined.length > 0
                    ? `${isEn ? 'Quarantined' : '已隔离'}：${audit.quarantined.join(', ')}`
                    : '',
                  audit.invalid.length > 0
                    ? `${isEn ? 'Invalid' : '无效'}：${audit.invalid.join(', ')}`
                    : '',
                  audit.unavailable.length > 0
                    ? `${isEn ? 'Unavailable' : '不可用'}：${audit.unavailable.join(', ')}`
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            ) : null}
          </div>
        ) : null}

        {preview ? (
          <div className="settings-plugin-preview" data-testid="plugin-import-preview">
            <div className="settings-row-title">
              <CheckCircle size={16} aria-hidden="true" />
              <span>
                {isEn ? 'Confirm import: ' : '确认导入：'}
                {preview.display_name || preview.plugin_name}
              </span>
            </div>
            <p className="settings-row-desc">
              {preview.description || preview.plugin_name} · v{preview.version} ·{' '}
              {sourceLabel(preview.source_type)}
              {preview.source_ref ? ` · ${preview.source_ref}` : ''}
            </p>
            <p className="settings-row-desc settings-row-desc-mono" title={preview.archive_sha256}>
              sha256 {preview.archive_sha256 ? `${preview.archive_sha256.slice(0, 16)}…` : '—'}
            </p>
            {preview.warnings.length > 0 ? (
              <p className="settings-row-desc settings-plugin-error">
                {preview.warnings.join(' · ')}
              </p>
            ) : null}
            {preview.components.length > 0 ? (
              <ul className="settings-list settings-plugin-components">
                {preview.components.map((comp, index) => renderPreviewComponent(comp, index))}
              </ul>
            ) : (
              <p className="settings-row-desc">
                {isEn ? 'No components were found in this package.' : '这个包里没有识别到组件。'}
              </p>
            )}
            <div className="settings-form-actions">
              <span />
              <div className="settings-form-buttons">
                <button
                  type="button"
                  className="settings-btn"
                  disabled={busy}
                  onClick={() => void handleConfirmPreview('cancel')}
                >
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button
                  type="button"
                  className="settings-btn settings-btn-primary"
                  disabled={busy}
                  onClick={() => void handleConfirmPreview('confirm')}
                >
                  {busy
                    ? isEn
                      ? 'Installing…'
                      : '正在安装…'
                    : isEn
                      ? 'Install plugin'
                      : '确认安装'}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {addOpen ? (
          <form
            aria-busy={busy}
            onSubmit={(e) => void handlePreviewImport(e)}
            className="settings-form settings-inline-form"
          >
            <div className="settings-form-grid settings-form-grid-2">
              <div className="settings-field">
                <span>{isEn ? 'Source' : '安装来源'}</span>
                <Select
                  value={addMode}
                  onChange={(next) =>
                    setAddMode(next === 'upload' || next === 'directory' ? next : 'url')
                  }
                  ariaLabel={isEn ? 'Plugin source' : '安装来源'}
                  options={[
                    { value: 'url', label: isEn ? 'HTTPS URL' : 'HTTPS 地址' },
                    { value: 'upload', label: isEn ? 'Upload zip' : '上传压缩包' },
                    { value: 'directory', label: isEn ? 'Local folder' : '本地目录' },
                  ]}
                />
              </div>
              {addMode === 'url' ? (
                <>
                  <label className="settings-field">
                    <span>{isEn ? 'Pinned sha256 *' : '固定 sha256 *'}</span>
                    <input
                      type="text"
                      required
                      value={shaInput}
                      onChange={(e) => setShaInput(e.target.value)}
                      placeholder={isEn ? '64 lowercase hex characters' : '64 位小写十六进制'}
                      aria-label={isEn ? 'Plugin sha256' : '插件 sha256'}
                      className="ailora-field"
                    />
                  </label>
                  <label className="settings-field settings-field-wide">
                    <span>{isEn ? 'Archive URL *' : '压缩包地址 *'}</span>
                    <input
                      type="url"
                      required
                      value={urlInput}
                      onChange={(e) => setUrlInput(e.target.value)}
                      placeholder="https://example.com/plugin.zip"
                      aria-label={isEn ? 'Plugin archive URL' : '插件压缩包地址'}
                      className="ailora-field"
                    />
                  </label>
                </>
              ) : null}
              {addMode === 'upload' ? (
                <label className="settings-field settings-field-wide">
                  <span>{isEn ? 'Plugin archive (.zip) *' : '插件压缩包（.zip）*'}</span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".zip,application/zip"
                    required
                    onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                    aria-label={isEn ? 'Plugin archive file' : '插件压缩包文件'}
                    className="ailora-field"
                  />
                </label>
              ) : null}
              {addMode === 'directory' ? (
                <label className="settings-field settings-field-wide">
                  <span>{isEn ? 'Folder path *' : '目录路径 *'}</span>
                  <input
                    type="text"
                    required
                    value={directoryInput}
                    onChange={(e) => setDirectoryInput(e.target.value)}
                    placeholder={isEn ? 'Path on this device' : '本机上的文件夹路径'}
                    aria-label={isEn ? 'Plugin folder path' : '插件目录路径'}
                    className="ailora-field"
                  />
                </label>
              ) : null}
            </div>
            <p className="settings-footnote">
              {isEn
                ? 'Nothing is installed until you confirm the preview. MCP components still need per-component approval afterwards; secrets never go into chat.'
                : '预览确认前不会安装。外部工具组件安装后仍需逐项批准；密钥不会在对话里出现。'}
            </p>
            <div className="settings-form-actions settings-form-actions-end">
              <button type="submit" disabled={busy} className="settings-btn settings-btn-primary">
                {busy
                  ? isEn
                    ? 'Checking…'
                    : '正在校验…'
                  : isEn
                    ? 'Validate & preview'
                    : '校验并预览'}
              </button>
            </div>
          </form>
        ) : null}

        {userPlugins.length === 0 ? (
          <div className="settings-empty">
            {isEn
              ? 'No extra plugins yet. Add one by URL, zip upload, or a local folder.'
              : '还没有额外插件。可以通过网址、压缩包或本地目录添加。'}
          </div>
        ) : (
          <ul className="settings-list">
            {userPlugins.map((plugin) => (
              <li key={plugin.name} className="settings-plugin-item">
                <div className="settings-list-row settings-list-row-card">
                  <button
                    type="button"
                    onClick={() => setDetailName(plugin.name)}
                    className="settings-vault-main"
                  >
                    <span className="settings-vault-icon">
                      <Plug size={16} aria-hidden="true" />
                    </span>
                    <span className="settings-vault-copy">
                      <span className="settings-row-title">
                        {plugin.display_name} {pluginStatusBadge(plugin)}
                      </span>
                      <span className="settings-row-desc">
                        {plugin.description || plugin.name} · {sourceLabel(plugin.source_type)} ·{' '}
                        {isEn
                          ? `${(plugin.components ?? []).length} component(s)`
                          : `${(plugin.components ?? []).length} 个组件`}
                      </span>
                    </span>
                    <ChevronRight
                      size={16}
                      style={{ color: 'var(--ailora-text-muted)' }}
                      aria-hidden="true"
                    />
                  </button>
                  <div className="settings-row-actions">
                    {onTogglePlugin ? (
                      <Switch
                        checked={plugin.enabled}
                        disabled={busy}
                        ariaLabel={plugin.display_name}
                        onCheckedChange={(next) =>
                          setPendingToggle({
                            name: plugin.name,
                            displayName: plugin.display_name,
                            enabled: next,
                          })
                        }
                      />
                    ) : null}
                    {onDeletePlugin ? (
                      <button
                        type="button"
                        aria-label={isEn ? 'Remove plugin' : '移除插件'}
                        onClick={() => setPendingDelete(plugin.name)}
                        className="settings-icon-btn"
                      >
                        <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                      </button>
                    ) : null}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {builtinPlugins.length > 0 ? (
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <h4 className="settings-card-title">{isEn ? 'Built-in' : '系统内置'}</h4>
              <p className="settings-card-desc">
                {isEn
                  ? 'Read-only playbooks shipped with Ailora.'
                  : '随 Ailora 一同提供的只读工作手则。'}
              </p>
            </div>
          </div>
          <ul className="settings-list">
            {builtinPlugins.map((plugin) => (
              <li key={plugin.name} className="settings-plugin-item">
                <div className="settings-list-row settings-list-row-card">
                  <button
                    type="button"
                    onClick={() => setDetailName(plugin.name)}
                    className="settings-vault-main"
                  >
                    <span className="settings-vault-icon">
                      <Plug size={16} aria-hidden="true" />
                    </span>
                    <span className="settings-vault-copy">
                      <span className="settings-row-title">{plugin.display_name}</span>
                      <span className="settings-row-desc">
                        {isEn
                          ? `${(plugin.components ?? []).length} read-only component(s)`
                          : `${(plugin.components ?? []).length} 个只读组件`}
                      </span>
                    </span>
                    <ChevronRight
                      size={16}
                      style={{ color: 'var(--ailora-text-muted)' }}
                      aria-hidden="true"
                    />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <ConfirmDialog
        open={pendingToggle !== null}
        title={
          pendingToggle?.enabled
            ? isEn
              ? `Enable ${pendingToggle.displayName}?`
              : `启用「${pendingToggle?.displayName ?? ''}」？`
            : isEn
              ? `Disable ${pendingToggle?.displayName ?? 'plugin'}?`
              : `禁用「${pendingToggle?.displayName ?? ''}」？`
        }
        body={
          pendingToggle?.enabled
            ? isEn
              ? 'Its approved skills and external tools become available from the next new task.'
              : '它已批准的工作手则与外部工具会从下一个新任务开始可用。'
            : isEn
              ? 'Active calls to its external tools are blocked immediately; existing approvals are kept.'
              : '正在进行的调用会被立刻拦住；已有审批会保留。'
        }
        confirmLabel={
          pendingToggle?.enabled ? (isEn ? 'Enable' : '确认启用') : isEn ? 'Disable' : '确认禁用'
        }
        cancelLabel={isEn ? 'Cancel' : '取消'}
        onCancel={() => setPendingToggle(null)}
        onConfirm={() => {
          const target = pendingToggle;
          setPendingToggle(null);
          if (!target || !onTogglePlugin) return;
          void runAction(
            () => onTogglePlugin(target.name, target.enabled),
            target.enabled
              ? isEn
                ? 'Plugin enabled.'
                : '插件已启用。'
              : isEn
                ? 'Plugin disabled.'
                : '插件已禁用。',
          );
        }}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        title={isEn ? 'Remove this plugin?' : '移除这个插件？'}
        body={
          isEn
            ? 'Its components, approvals and local plugin data will be removed. This cannot be undone.'
            : '它的组件、审批记录与本地插件数据都会被移除，且无法恢复。'
        }
        confirmLabel={isEn ? 'Remove' : '确认移除'}
        cancelLabel={isEn ? 'Cancel' : '取消'}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const name = pendingDelete;
          setPendingDelete(null);
          if (!name || !onDeletePlugin) return;
          void runAction(() => onDeletePlugin(name), isEn ? 'Plugin removed.' : '插件已移除。');
        }}
      />
      {audit && !audit.ok ? (
        <p className="settings-footnote settings-plugin-error" role="alert">
          <WarningCircle size={16} aria-hidden="true" />{' '}
          {isEn ? 'Review the audit findings above.' : '请查看上方的检查结果。'}
        </p>
      ) : null}
    </div>
  );
}
