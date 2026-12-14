import { useState } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Globe,
  Lock,
  Plug,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { formatLocalizedError } from '../../lib/errors.js';
import type {
  ApprovalItem,
  ApprovalPolicyState,
  LocaleCode,
  McpInspectPayload,
  McpServerRecord,
  PersonalVaultItem,
  PersonalVaultPayload,
} from '../../lib/types.js';

export interface SecuritySectionProps {
  readonly locale: LocaleCode;
  readonly approvalPolicy?: ApprovalPolicyState | null | undefined;
  readonly approvals?: readonly ApprovalItem[] | undefined;
  readonly personalVault?: PersonalVaultPayload | null | undefined;
  readonly mcpServers?: readonly McpServerRecord[] | undefined;
  readonly onPatchApprovalPolicy?:
    | ((patch: {
        web_fetch?: 'auto' | 'ask' | undefined;
        workspace_write?: 'auto' | 'ask' | undefined;
        sandbox_exec?: 'ask' | 'allow' | undefined;
      }) => Promise<void>)
    | undefined;
  readonly onRevokeApproval?: ((id: string) => Promise<void>) | undefined;
  readonly onCreatePersonalVaultItem?:
    | ((input: {
        name: string;
        site_url?: string | undefined;
        username?: string | undefined;
        secret: string;
        notes?: string | undefined;
      }) => Promise<PersonalVaultItem>)
    | undefined;
  readonly onUpdatePersonalVaultItem?:
    | ((
        id: string,
        input: {
          name?: string | undefined;
          site_url?: string | undefined;
          username?: string | undefined;
          secret?: string | undefined;
          notes?: string | null | undefined;
        },
      ) => Promise<PersonalVaultItem>)
    | undefined;
  readonly onDeletePersonalVaultItem?: ((id: string) => Promise<void>) | undefined;
  readonly onCreateMcpServer?:
    | ((input: {
        name: string;
        transport: 'stdio_sandbox' | 'streamable_http';
        endpoint_or_cmd: string;
        allowlist?: readonly string[] | undefined;
      }) => Promise<McpServerRecord>)
    | undefined;
  readonly onToggleMcpServer?: ((id: string, enabled: boolean) => Promise<void>) | undefined;
  readonly onDeleteMcpServer?: ((id: string) => Promise<void>) | undefined;
  readonly onInspectMcpServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

type VaultViewMode = 'list' | 'create' | { readonly editId: string };

export function SecuritySection({
  locale,
  approvalPolicy,
  approvals = [],
  personalVault,
  mcpServers = [],
  onPatchApprovalPolicy,
  onRevokeApproval,
  onCreatePersonalVaultItem,
  onUpdatePersonalVaultItem,
  onDeletePersonalVaultItem,
  onCreateMcpServer,
  onToggleMcpServer,
  onDeleteMcpServer,
  onInspectMcpServer,
  onNotify,
}: SecuritySectionProps) {
  const isEn = locale === 'en-US';
  const [vaultView, setVaultView] = useState<VaultViewMode>('list');
  const [mcpAddOpen, setMcpAddOpen] = useState(false);
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<'streamable_http' | 'stdio_sandbox'>(
    'streamable_http',
  );
  const [mcpEndpoint, setMcpEndpoint] = useState('');
  const [mcpInspectResult, setMcpInspectResult] = useState<McpInspectPayload | null>(null);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [siteUrlInput, setSiteUrlInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [usernameInput, setUsernameInput] = useState('');
  const [secretInput, setSecretInput] = useState('');
  const [notesInput, setNotesInput] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [saving, setSaving] = useState(false);

  const activeGrants = approvals.filter((a) => a.status === 'approved');
  const vaultItems = personalVault?.items ?? [];

  const openCreateView = () => {
    setSiteUrlInput('');
    setNameInput('');
    setUsernameInput('');
    setSecretInput('');
    setNotesInput('');
    setShowSecret(false);
    setVaultView('create');
  };

  const openEditView = (item: PersonalVaultItem) => {
    setSiteUrlInput(item.site_url ?? '');
    setNameInput(item.name);
    setUsernameInput(item.username ?? '');
    setSecretInput('');
    setNotesInput(item.notes ?? '');
    setShowSecret(false);
    setVaultView({ editId: item.id });
  };

  const returnToList = () => {
    setVaultView('list');
    setShowSecret(false);
  };

  const handleSaveVault = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = nameInput.trim();
    const cleanSecret = secretInput.trim();
    if (!cleanName) {
      onNotify(isEn ? 'Please enter a name.' : '请填写凭据名称。', 'error');
      return;
    }
    if (vaultView === 'create' && !cleanSecret) {
      onNotify(isEn ? 'Please enter the password or token.' : '请填写密码或令牌。', 'error');
      return;
    }

    setSaving(true);
    try {
      if (vaultView === 'create') {
        if (!onCreatePersonalVaultItem) return;
        await onCreatePersonalVaultItem({
          name: cleanName,
          ...(siteUrlInput.trim() ? { site_url: siteUrlInput.trim() } : {}),
          ...(usernameInput.trim() ? { username: usernameInput.trim() } : {}),
          secret: cleanSecret,
          ...(notesInput.trim() ? { notes: notesInput.trim() } : {}),
        });
        onNotify(isEn ? 'Credential encrypted and saved.' : '凭据已安全存入。', 'info');
      } else if (typeof vaultView === 'object' && onUpdatePersonalVaultItem) {
        await onUpdatePersonalVaultItem(vaultView.editId, {
          name: cleanName,
          site_url: siteUrlInput.trim(),
          username: usernameInput.trim(),
          ...(cleanSecret ? { secret: cleanSecret } : {}),
          notes: notesInput.trim() ? notesInput.trim() : null,
        });
        onNotify(isEn ? 'Credential updated.' : '凭据已更新。', 'info');
      }
      returnToList();
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Action Boundaries */}
      <section
        className="rounded-2xl p-4 space-y-3"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        <div className="flex items-center gap-2 text-sm font-medium">
          <ShieldCheck size={16} />
          <span>{isEn ? 'Action Boundaries' : '动作边界与放行准则'}</span>
        </div>
        <div className="space-y-2 text-xs">
          {(
            [
              {
                key: 'web_fetch',
                zh: '阅读公开网页',
                en: 'Read public web pages',
                descZh: '开启后可直接检索并阅读公开网页，无需逐次询问',
                descEn: 'Allow reading public web pages without asking each time',
                value: approvalPolicy?.web_fetch ?? 'auto',
                onToggle: () =>
                  onPatchApprovalPolicy?.({
                    web_fetch: (approvalPolicy?.web_fetch ?? 'auto') === 'auto' ? 'ask' : 'auto',
                  }),
              },
              {
                key: 'workspace_write',
                zh: '写入与整理本地文档',
                en: 'Write & organize notes',
                descZh: '开启后可在工作区与收藏中保存与修订文稿',
                descEn: 'Allow saving and revising workspace notes and files',
                value: approvalPolicy?.workspace_write ?? 'auto',
                onToggle: () =>
                  onPatchApprovalPolicy?.({
                    workspace_write:
                      (approvalPolicy?.workspace_write ?? 'auto') === 'auto' ? 'ask' : 'auto',
                  }),
              },
              {
                key: 'sandbox_exec',
                zh: '运行代码与工具脚本',
                en: 'Run code scripts safely',
                descZh: '关闭时每次执行脚本均需先递交请示',
                descEn: 'Require confirmation before running scripts when off',
                value: approvalPolicy?.sandbox_exec === 'allow' ? 'allow' : 'ask',
                onToggle: () =>
                  onPatchApprovalPolicy?.({
                    sandbox_exec: approvalPolicy?.sandbox_exec === 'allow' ? 'ask' : 'allow',
                  }),
              },
            ] as const
          ).map((rule) => {
            const isAuto = rule.value === 'auto' || rule.value === 'allow';
            return (
              <div
                key={rule.key}
                className="flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5"
                style={{ background: 'var(--ailora-surface-paper)' }}
              >
                <div className="min-w-0">
                  <div className="font-medium">{isEn ? rule.en : rule.zh}</div>
                  <div className="text-[11px] mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
                    {isEn ? rule.descEn : rule.descZh}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isAuto}
                  aria-label={isEn ? rule.en : rule.zh}
                  onClick={() => {
                    void rule.onToggle()?.catch((err) => {
                      onNotify(formatLocalizedError(err, locale), 'error');
                    });
                  }}
                  className="ailora-switch"
                >
                  <span className="ailora-switch-thumb" />
                </button>
              </div>
            );
          })}
          <div className="text-[11px] px-1 pt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn
              ? 'Sending external messages, deleting files, and payments always ask for explicit confirmation.'
              : '对外发消息、永久删除文件与付款操作，永远会当面请你确认一次。'}
          </div>
        </div>
      </section>

      {activeGrants.length > 0 && onRevokeApproval ? (
        <section
          className="rounded-2xl p-4 space-y-2.5"
          style={{ background: 'var(--ailora-surface-elevated)' }}
        >
          <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
            {isEn ? 'Remembered permissions' : '已记住的长期放行'}
          </div>
          <ul className="space-y-1.5 list-none p-0 m-0">
            {activeGrants.map((g) => (
              <li
                key={g.id}
                className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                style={{ background: 'var(--ailora-surface-paper)' }}
              >
                <span className="truncate">
                  {g.use_case} {g.destination ? `· ${g.destination}` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void onRevokeApproval(g.id)
                      .then(() => onNotify(isEn ? 'Permission revoked.' : '已收回该放行。', 'info'))
                      .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
                  }}
                  className="rounded-lg px-2.5 py-1 text-[11px] border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    color: 'var(--ailora-accent-danger)',
                  }}
                >
                  {isEn ? 'Revoke' : '收回'}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* Isolated Personal Secrets (Safe Storage list + sub-view) */}
      <section
        className="rounded-2xl p-4 space-y-3"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        {vaultView === 'list' ? (
          <>
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-sm font-medium">
                  <Lock size={15} />
                  <span>{isEn ? 'Safe Storage' : '安全存储'}</span>
                </div>
                <p
                  className="text-xs mt-1 leading-relaxed"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {isEn
                    ? 'Store site accounts or passwords encrypted locally. Models never read the plaintext.'
                    : '存放日常网站账号与个人凭据，明文全程加密隔离，对话模型无法读取明文。'}
                </p>
              </div>
              {onCreatePersonalVaultItem ? (
                <button
                  type="button"
                  onClick={openCreateView}
                  className="ailora-hit inline-flex items-center gap-1 rounded-xl px-3.5 text-xs font-medium border-0 cursor-pointer shrink-0"
                  style={{
                    background: 'var(--ailora-accent-ink)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  <Plus size={13} />
                  <span>{isEn ? 'Add' : '添加'}</span>
                </button>
              ) : null}
            </div>

            {vaultItems.length === 0 ? (
              <div
                className="rounded-xl px-4 py-6 text-center text-xs"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  color: 'var(--ailora-text-muted)',
                }}
              >
                {isEn
                  ? 'No saved personal credentials yet. Click Add to store one securely.'
                  : '安全箱里还是空的。点击右上方“添加”，即可安全存入网站账号与密码。'}
              </div>
            ) : (
              <ul className="space-y-1.5 list-none p-0 m-0">
                {vaultItems.map((item) => (
                  <li key={item.id}>
                    <div
                      className="flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-xs"
                      style={{ background: 'var(--ailora-surface-paper)' }}
                    >
                      <button
                        type="button"
                        onClick={() => openEditView(item)}
                        className="flex-1 min-w-0 flex items-center gap-3 text-left border-0 bg-transparent p-0 cursor-pointer"
                        style={{ color: 'var(--ailora-text-primary)' }}
                      >
                        <span
                          className="w-8 h-8 rounded-xl inline-flex items-center justify-center shrink-0"
                          style={{
                            background: 'var(--ailora-surface-subtle)',
                            color: 'var(--ailora-text-secondary)',
                          }}
                        >
                          <Globe size={15} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="font-medium block truncate">{item.name}</span>
                          <span
                            className="text-[11px] block truncate mt-0.5"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {[item.site_url, item.username ? `${item.username}` : '••••••']
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </span>
                        <ChevronRight size={14} style={{ color: 'var(--ailora-text-muted)' }} />
                      </button>
                      {onDeletePersonalVaultItem ? (
                        <button
                          type="button"
                          aria-label={isEn ? 'Delete credential' : '删除凭据'}
                          onClick={() => {
                            void onDeletePersonalVaultItem(item.id)
                              .then(() => onNotify(isEn ? 'Removed.' : '已移除该凭据。', 'info'))
                              .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
                          }}
                          className="rounded-lg p-1.5 border-0 bg-transparent cursor-pointer shrink-0"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          <Trash2 size={14} />
                        </button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <form onSubmit={(e) => void handleSaveVault(e)} className="space-y-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={returnToList}
                className="inline-flex items-center gap-1.5 text-xs border-0 bg-transparent p-0 cursor-pointer font-medium"
                style={{ color: 'var(--ailora-text-secondary)' }}
              >
                <ArrowLeft size={14} />
                <span>{isEn ? 'Back to Safe Storage' : '返回安全存储'}</span>
              </button>
              <span className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                {vaultView === 'create'
                  ? isEn
                    ? 'New Credential'
                    : '添加凭据'
                  : isEn
                    ? 'Edit Credential'
                    : '编辑凭据'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <label className="block space-y-1 sm:col-span-2">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>
                  {isEn ? 'Website / URL' : '网址（可选）'}
                </span>
                <input
                  type="text"
                  value={siteUrlInput}
                  onChange={(e) => setSiteUrlInput(e.target.value)}
                  placeholder="https://example.com"
                  aria-label={isEn ? 'Website URL' : '网站地址'}
                  className="ailora-field w-full px-3 py-2 text-xs"
                />
              </label>

              <label className="block space-y-1">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>
                  {isEn ? 'Name *' : '名称 *'}
                </span>
                <input
                  type="text"
                  required
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder={isEn ? 'e.g. GitHub, Cloud Console' : '如 GitHub、个人邮箱'}
                  aria-label={isEn ? 'Credential name' : '凭据名称'}
                  className="ailora-field w-full px-3 py-2 text-xs"
                />
              </label>

              <label className="block space-y-1">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>
                  {isEn ? 'Account / Username' : '账号（可选）'}
                </span>
                <input
                  type="text"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  placeholder={isEn ? 'Username or email' : '用户名或邮箱'}
                  aria-label={isEn ? 'Username' : '账号或用户名'}
                  className="ailora-field w-full px-3 py-2 text-xs"
                />
              </label>

              <label className="block space-y-1 sm:col-span-2">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>
                  {vaultView === 'create'
                    ? isEn
                      ? 'Password or Token *'
                      : '密码或令牌 *'
                    : isEn
                      ? 'New Password or Token (leave blank to keep)'
                      : '新密码或令牌（留空则保持不变）'}
                </span>
                <div className="relative">
                  <input
                    type={showSecret ? 'text' : 'password'}
                    name="ailora-vault-secret"
                    autoComplete="new-password"
                    required={vaultView === 'create'}
                    value={secretInput}
                    onChange={(e) => setSecretInput(e.target.value)}
                    placeholder={
                      vaultView === 'create'
                        ? isEn
                          ? 'Enter secret securely'
                          : '填写密码或访问令牌'
                        : isEn
                          ? 'Leave blank to keep existing secret'
                          : '留空保持原密码不变'
                    }
                    aria-label={isEn ? 'Password or token' : '密码或令牌'}
                    className="ailora-field w-full pl-3 pr-9 py-2 text-xs"
                  />
                  <button
                    type="button"
                    aria-label={
                      showSecret
                        ? isEn
                          ? 'Hide secret'
                          : '隐藏密码'
                        : isEn
                          ? 'Show secret'
                          : '显示密码'
                    }
                    onClick={() => setShowSecret((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 border-0 bg-transparent p-1 cursor-pointer"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </label>

              <label className="block space-y-1 sm:col-span-2">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>
                  {isEn ? 'Notes' : '备注（可选）'}
                </span>
                <input
                  type="text"
                  value={notesInput}
                  onChange={(e) => setNotesInput(e.target.value)}
                  placeholder={isEn ? 'Usage reminder or backup hint' : '用途说明或补充提示'}
                  aria-label={isEn ? 'Notes' : '备注'}
                  className="ailora-field w-full px-3 py-2 text-xs"
                />
              </label>
            </div>

            <div className="flex items-center justify-between gap-2 pt-2">
              {typeof vaultView === 'object' && onDeletePersonalVaultItem ? (
                <button
                  type="button"
                  onClick={() => {
                    void onDeletePersonalVaultItem(vaultView.editId)
                      .then(() => {
                        returnToList();
                        onNotify(isEn ? 'Removed.' : '已移除该凭据。', 'info');
                      })
                      .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
                  }}
                  className="rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer inline-flex items-center gap-1"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    color: 'var(--ailora-accent-danger)',
                  }}
                >
                  <Trash2 size={13} />
                  <span>{isEn ? 'Delete' : '删除'}</span>
                </button>
              ) : (
                <span />
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={returnToList}
                  className="ailora-hit rounded-xl px-3.5 text-xs border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="ailora-hit rounded-xl px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                  style={{
                    background: 'var(--ailora-accent-ink)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  {saving ? (isEn ? 'Saving...' : '保存中…') : isEn ? 'Save' : '保存'}
                </button>
              </div>
            </div>
          </form>
        )}
      </section>

      {/* Compact External Tool Extensions */}
      {onCreateMcpServer ? (
        <section
          className="rounded-2xl p-4 space-y-3"
          style={{ background: 'var(--ailora-surface-elevated)' }}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 text-sm font-medium">
                <Plug size={15} />
                <span>{isEn ? 'External Tool Extensions' : '外部工具拓展'}</span>
              </div>
              <p
                className="text-xs mt-1 leading-relaxed"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {isEn
                  ? 'Connect external tool services so background tasks can reach external capabilities safely.'
                  : '连接外部工具服务，让后台任务按你设定的边界替你办更多事。'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setMcpAddOpen((v) => !v)}
              className="ailora-hit inline-flex items-center gap-1 rounded-xl px-3.5 text-xs font-medium border-0 cursor-pointer shrink-0"
              style={{
                background: 'var(--ailora-surface-paper)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              <Plus size={13} />
              <span>{mcpAddOpen ? (isEn ? 'Cancel' : '收起') : isEn ? 'Connect' : '接入'}</span>
            </button>
          </div>

          {mcpAddOpen ? (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!mcpName.trim() || !mcpEndpoint.trim()) return;
                setMcpSaving(true);
                try {
                  await onCreateMcpServer({
                    name: mcpName.trim(),
                    transport: mcpTransport,
                    endpoint_or_cmd: mcpEndpoint.trim(),
                  });
                  setMcpName('');
                  setMcpEndpoint('');
                  setMcpAddOpen(false);
                  onNotify(isEn ? 'Tool extension added.' : '外部工具已接入。', 'info');
                } catch (err) {
                  onNotify(formatLocalizedError(err, locale), 'error');
                } finally {
                  setMcpSaving(false);
                }
              }}
              className="space-y-2.5 text-xs rounded-xl p-3"
              style={{ background: 'var(--ailora-surface-paper)' }}
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input
                  type="text"
                  required
                  value={mcpName}
                  onChange={(e) => setMcpName(e.target.value)}
                  placeholder={isEn ? 'Extension name' : '工具名称'}
                  className="ailora-field px-3 py-2 text-xs"
                />
                <select
                  value={mcpTransport}
                  onChange={(e) =>
                    setMcpTransport(e.target.value as 'streamable_http' | 'stdio_sandbox')
                  }
                  className="ailora-select px-3 py-2 text-xs"
                >
                  <option value="streamable_http">HTTPS (Streamable HTTP)</option>
                  <option value="stdio_sandbox">Sandbox Stdio</option>
                </select>
              </div>
              <input
                type="text"
                required
                value={mcpEndpoint}
                onChange={(e) => setMcpEndpoint(e.target.value)}
                placeholder={
                  mcpTransport === 'streamable_http'
                    ? 'https://mcp.example.com/sse'
                    : 'npx @modelcontextprotocol/server-example'
                }
                className="ailora-field w-full px-3 py-2 text-xs"
              />
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={mcpSaving}
                  className="ailora-hit rounded-xl px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                  style={{
                    background: 'var(--ailora-accent-ink)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  {mcpSaving ? (isEn ? 'Saving...' : '保存中…') : isEn ? 'Save' : '保存'}
                </button>
              </div>
            </form>
          ) : null}

          {mcpServers.length > 0 ? (
            <ul className="space-y-1.5 list-none p-0 m-0">
              {mcpServers.map((srv) => (
                <li
                  key={srv.id}
                  className="rounded-xl px-3.5 py-2.5 text-xs space-y-1.5"
                  style={{ background: 'var(--ailora-surface-paper)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium truncate">{srv.name}</div>
                      <div
                        className="text-[11px] truncate mt-0.5"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {srv.endpoint_or_cmd}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {onInspectMcpServer ? (
                        <button
                          type="button"
                          onClick={() => {
                            void onInspectMcpServer(srv.id)
                              .then((res) => {
                                setMcpInspectResult(res);
                                onNotify(
                                  isEn
                                    ? `Found ${res.tools.length} tool(s).`
                                    : `已探明 ${res.tools.length} 项工具。`,
                                  'info',
                                );
                              })
                              .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
                          }}
                          className="rounded-lg px-2.5 py-1 text-[11px] border-0 cursor-pointer"
                          style={{
                            background: 'var(--ailora-surface-subtle)',
                            color: 'var(--ailora-text-secondary)',
                          }}
                        >
                          {isEn ? 'Inspect' : '探测'}
                        </button>
                      ) : null}
                      {onToggleMcpServer ? (
                        <button
                          type="button"
                          role="switch"
                          aria-checked={srv.enabled}
                          aria-label={srv.name}
                          onClick={() => void onToggleMcpServer(srv.id, !srv.enabled)}
                          className="ailora-switch"
                        >
                          <span className="ailora-switch-thumb" />
                        </button>
                      ) : null}
                      {onDeleteMcpServer ? (
                        <button
                          type="button"
                          aria-label={isEn ? 'Remove extension' : '移除工具'}
                          onClick={() => void onDeleteMcpServer(srv.id)}
                          className="rounded-lg p-1.5 border-0 bg-transparent cursor-pointer"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          <Trash2 size={14} />
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {mcpInspectResult && mcpInspectResult.server_id === srv.id ? (
                    <div
                      className="flex flex-wrap gap-1 pt-1"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      {mcpInspectResult.tools.map((tl) => (
                        <span
                          key={tl.name}
                          className="rounded px-1.5 py-0.5 text-[10px]"
                          style={{ background: 'var(--ailora-surface-subtle)' }}
                        >
                          {tl.name}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
