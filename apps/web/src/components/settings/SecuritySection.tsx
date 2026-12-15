import { useState } from 'react';
import {
  ArrowLeft,
  CaretRight as ChevronRight,
  Eye,
  EyeSlash as EyeOff,
  Globe,
  Plug,
  Plus,
  Trash as Trash2,
} from '@phosphor-icons/react';
import { Select } from '../ui/Select.js';
import { Switch } from '../ui/Switch.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getCopy } from '../../lib/i18n.js';
import type {
  ApprovalItem,
  ApprovalPolicyState,
  LocaleCode,
  McpInspectPayload,
  McpServerRecord,
  PersonalVaultItem,
  PersonalVaultPayload,
  PreapprovalItem,
} from '../../lib/types.js';
import { SettingsConfirmDialog } from './SettingsConfirmDialog.js';

export interface SecuritySectionProps {
  readonly locale: LocaleCode;
  readonly approvalPolicy?: ApprovalPolicyState | null | undefined;
  readonly approvals?: readonly ApprovalItem[] | undefined;
  readonly preapprovals?: readonly PreapprovalItem[] | undefined;
  readonly personalVault?: PersonalVaultPayload | null | undefined;
  readonly mcpServers?: readonly McpServerRecord[] | undefined;
  readonly onPatchApprovalPolicy?:
    ((patch: { web_fetch?: 'auto' | 'ask' | undefined }) => Promise<void>) | undefined;
  readonly onRevokeApproval?: ((id: string) => Promise<void>) | undefined;
  readonly onRevokePreapproval?: ((id: string) => Promise<void>) | undefined;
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

const USE_CASE_LABELS: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  worker_web_fetch: { zh: '读取网页', en: 'Web reading' },
  worker_web_search: { zh: '网页搜索', en: 'Web search' },
  interaction_web_read: { zh: '读取网页', en: 'Web reading' },
  worker_shell_exec: { zh: '运行命令', en: 'Run command' },
  worker_mcp_call: { zh: '调用外部工具', en: 'External tool call' },
  browser_action: { zh: '浏览器操作', en: 'Browser action' },
  browser_payment: { zh: '网页支付', en: 'Browser payment' },
  mcp_tool_call: { zh: '调用外部工具', en: 'External tool call' },
};

const CONNECTOR_LABELS: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  http: { zh: '网页', en: 'Web' },
  browser: { zh: '浏览器', en: 'Browser' },
  sandbox: { zh: '命令', en: 'Command' },
  mcp: { zh: '外部工具', en: 'External tool' },
  email: { zh: '邮件', en: 'Email' },
  search: { zh: '搜索', en: 'Search' },
};

function describeUseCase(
  connector: string,
  destination: string,
  useCase: string,
  isEn: boolean,
): string {
  const byUseCase = USE_CASE_LABELS[useCase];
  const byConnector = CONNECTOR_LABELS[connector.toLowerCase()];
  const label =
    byUseCase?.[isEn ? 'en' : 'zh'] ??
    byConnector?.[isEn ? 'en' : 'zh'] ??
    (isEn ? 'Permission' : '放行');
  const dest = destination.trim();
  if (!dest || dest === connector || /^tasks\//.test(dest)) return label;
  return `${label} · ${dest}`;
}

function describeGrant(item: ApprovalItem, isEn: boolean): string {
  const byUseCase = USE_CASE_LABELS[item.use_case];
  const byConnector = CONNECTOR_LABELS[item.connector.toLowerCase()];
  const label =
    byUseCase?.[isEn ? 'en' : 'zh'] ??
    byConnector?.[isEn ? 'en' : 'zh'] ??
    (isEn ? 'Permission' : '放行');
  const dest = item.destination?.trim();
  if (!dest || dest === item.connector || /^tasks\//.test(dest)) return label;
  return `${label} · ${dest}`;
}

export function SecuritySection({
  locale,
  approvalPolicy,
  approvals = [],
  preapprovals = [],
  personalVault,
  mcpServers = [],
  onPatchApprovalPolicy,
  onRevokeApproval,
  onRevokePreapproval,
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
  const copy = getCopy(locale);
  const [pendingDelete, setPendingDelete] = useState<
    | { readonly kind: 'vault'; readonly id: string; readonly fromDetail: boolean }
    | { readonly kind: 'mcp'; readonly id: string }
    | null
  >(null);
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
  const [vaultInvalid, setVaultInvalid] = useState(false);
  const [pendingWeb, setPendingWeb] = useState(false);
  const [webConfirmNext, setWebConfirmNext] = useState<boolean | null>(null);

  const webEnabled = approvalPolicy?.web_fetch !== 'ask';
  const activeGrants = approvals.filter((a) => a.status === 'approved');
  const activePreapprovals = preapprovals.filter(
    (item) =>
      !item.revoked_at &&
      Date.parse(item.expires_at) > Date.now() &&
      (item.max_actions === null ||
        item.max_actions === undefined ||
        (item.used_count ?? 0) < item.max_actions),
  );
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
    setVaultInvalid(false);
  };

  const handleSaveVault = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = nameInput.trim();
    const cleanSecret = secretInput.trim();
    if (!cleanName) {
      setVaultInvalid(true);
      onNotify(isEn ? 'Please enter a name.' : '请填写名称。', 'error');
      return;
    }
    if (vaultView === 'create' && !cleanSecret) {
      setVaultInvalid(true);
      onNotify(isEn ? 'Please enter the password or token.' : '请填写密码或令牌。', 'error');
      return;
    }
    setVaultInvalid(false);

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
        onNotify(isEn ? 'Saved safely.' : '已安全存入。', 'info');
      } else if (typeof vaultView === 'object' && onUpdatePersonalVaultItem) {
        await onUpdatePersonalVaultItem(vaultView.editId, {
          name: cleanName,
          site_url: siteUrlInput.trim(),
          username: usernameInput.trim(),
          ...(cleanSecret ? { secret: cleanSecret } : {}),
          notes: notesInput.trim() ? notesInput.trim() : null,
        });
        onNotify(isEn ? 'Updated.' : '已更新。', 'info');
      }
      returnToList();
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setSaving(false);
    }
  };

  const confirmWebToggle = () => {
    const next = webConfirmNext;
    if (next === null) return;
    setWebConfirmNext(null);
    if (!onPatchApprovalPolicy) return;
    setPendingWeb(true);
    void onPatchApprovalPolicy({ web_fetch: next ? 'auto' : 'ask' })
      .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
      .finally(() => setPendingWeb(false));
  };

  return (
    <div className="settings-pane">
      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-eyebrow">{isEn ? 'Boundaries' : '能力边界'}</div>
            <h4 className="settings-card-title">{isEn ? 'Web & runtime' : '联网与运行'}</h4>
          </div>
        </div>

        <div className="settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">
                {isEn ? 'Automatic web reading' : '自动读网页'}
              </div>
              <div className="settings-row-desc">
                {webEnabled
                  ? isEn
                    ? 'Ailora may read and search public pages on her own.'
                    : '开启后，Ailora 可直接读取和检索公开网页。'
                  : isEn
                    ? 'Ailora will not open links or search the web on her own.'
                    : '关闭后，Ailora 不会自行打开链接或搜索资料。'}
              </div>
            </div>
            <Switch
              checked={webEnabled}
              onCheckedChange={(next) => setWebConfirmNext(next)}
              ariaLabel={isEn ? 'Automatic web reading' : '自动读网页'}
              disabled={pendingWeb || !onPatchApprovalPolicy}
            />
          </div>
        </div>

        <p className="settings-footnote">
          {isEn
            ? 'Outbound messages, permanent deletes, and payments always ask for your confirmation.'
            : '对外发消息、永久删除与付款，永远会先请你确认。'}
        </p>
      </section>

      {activeGrants.length > 0 && onRevokeApproval ? (
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-eyebrow">{isEn ? 'Grants' : '长期放行'}</div>
              <h4 className="settings-card-title">
                {isEn ? 'Remembered permissions' : '已记住的放行'}
              </h4>
            </div>
          </div>
          <ul className="settings-list">
            {activeGrants.map((grant) => (
              <li key={grant.id} className="settings-list-row">
                <span className="settings-list-label">{describeGrant(grant, isEn)}</span>
                <button
                  type="button"
                  onClick={() => {
                    void onRevokeApproval(grant.id)
                      .then(() => onNotify(isEn ? 'Permission revoked.' : '已收回该放行。', 'info'))
                      .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
                  }}
                  className="settings-link-danger"
                >
                  {isEn ? 'Revoke' : '收回'}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-eyebrow">{isEn ? 'Automations' : '自动执行'}</div>
            <h4 className="settings-card-title">
              {isEn ? 'Scheduled permissions' : '自动执行授权'}
            </h4>
            <p className="settings-card-desc">
              {isEn
                ? 'Remembered scopes for scheduled tasks. Revoke anytime; payments, permanent deletes and external sends still ask every time.'
                : '定时任务已记住的自动执行范围，随时可以收回；付款、永久删除和对外发送仍会每次先问。'}
            </p>
          </div>
        </div>
        {activePreapprovals.length === 0 ? (
          <div className="settings-empty">
            {isEn
              ? 'No scheduled task has a remembered permission yet. When you choose “Allow this scope from now on”, it appears here.'
              : '还没有定时任务获得自动执行授权。以后在审批里选择「以后同范围都准许」，授权会列在这里，可随时收回。'}
          </div>
        ) : (
          <ul className="settings-list">
            {activePreapprovals.map((item) => {
              const usage =
                item.max_actions != null
                  ? isEn
                    ? `${item.used_count ?? 0}/${item.max_actions} used`
                    : `已用 ${item.used_count ?? 0}/${item.max_actions} 次`
                  : '';
              const expires = isEn
                ? `expires ${item.expires_at.slice(0, 10)}`
                : `${item.expires_at.slice(0, 10)} 到期`;
              return (
                <li key={item.id} className="settings-list-row">
                  <span className="settings-list-label">
                    {describeUseCase(item.connector, item.destination, item.use_case, isEn)}
                    <span className="settings-row-desc" style={{ display: 'block' }}>
                      {[usage, expires].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (!onRevokePreapproval) return;
                      void onRevokePreapproval(item.id)
                        .then(() =>
                          onNotify(
                            isEn ? 'Automation permission revoked.' : '已收回自动执行授权。',
                            'info',
                          ),
                        )
                        .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
                    }}
                    className="settings-link-danger"
                  >
                    {isEn ? 'Revoke' : '收回'}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="settings-card">
        {vaultView === 'list' ? (
          <>
            <div className="settings-card-head settings-card-head-row">
              <div>
                <div className="settings-eyebrow">{isEn ? 'Credentials' : '凭据'}</div>
                <h4 className="settings-card-title">{isEn ? 'Safe storage' : '安全存储'}</h4>
                <p className="settings-card-desc">
                  {isEn
                    ? 'Keep site accounts and passwords encrypted; models never see the plaintext.'
                    : '保存网站账号与密码，加密留存；对话模型看不到明文。'}
                </p>
              </div>
              {onCreatePersonalVaultItem ? (
                <button
                  type="button"
                  onClick={openCreateView}
                  className="settings-btn settings-btn-primary"
                >
                  <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                  <span>{isEn ? 'Add' : '添加'}</span>
                </button>
              ) : null}
            </div>

            {vaultItems.length === 0 ? (
              <div className="settings-empty">
                {isEn
                  ? 'Nothing saved yet. Add a site account to keep it here.'
                  : '还没有保存的账号。点「添加」收进来。'}
              </div>
            ) : (
              <ul className="settings-list">
                {vaultItems.map((item) => (
                  <li key={item.id}>
                    <div className="settings-list-row settings-list-row-card">
                      <button
                        type="button"
                        onClick={() => openEditView(item)}
                        className="settings-vault-main"
                      >
                        <span className="settings-vault-icon">
                          <Globe size={16} aria-hidden="true" />
                        </span>
                        <span className="settings-vault-copy">
                          <span className="settings-row-title">{item.name}</span>
                          <span className="settings-row-desc">
                            {[item.site_url, item.username || '••••••'].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                        <ChevronRight
                          size={16}
                          style={{ color: 'var(--ailora-text-muted)' }}
                          aria-hidden="true"
                        />
                      </button>
                      {onDeletePersonalVaultItem ? (
                        <button
                          type="button"
                          aria-label={isEn ? 'Delete credential' : '删除凭据'}
                          onClick={() =>
                            setPendingDelete({ kind: 'vault', id: item.id, fromDetail: false })
                          }
                          className="settings-icon-btn"
                        >
                          <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                        </button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <form
            onSubmit={(e) => void handleSaveVault(e)}
            aria-busy={saving}
            className="settings-form"
          >
            <div className="settings-form-head">
              <button type="button" onClick={returnToList} className="settings-back-btn">
                <ArrowLeft size={16} aria-hidden="true" />
                <span>{isEn ? 'Back' : '返回安全存储'}</span>
              </button>
              <span className="settings-form-name">
                {vaultView === 'create'
                  ? isEn
                    ? 'New credential'
                    : '添加凭据'
                  : isEn
                    ? 'Edit credential'
                    : '编辑凭据'}
              </span>
            </div>

            <div className="settings-form-grid">
              <label className="settings-field">
                <span>{isEn ? 'Website (optional)' : '网址（可选）'}</span>
                <input
                  type="text"
                  value={siteUrlInput}
                  onChange={(e) => setSiteUrlInput(e.target.value)}
                  placeholder="https://example.com"
                  aria-label={isEn ? 'Website URL' : '网站地址'}
                  className="ailora-field"
                />
              </label>

              <label className="settings-field">
                <span>{isEn ? 'Name *' : '名称 *'}</span>
                <input
                  type="text"
                  required
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder={isEn ? 'e.g. GitHub, Cloud Console' : '如 GitHub、个人邮箱'}
                  aria-label={isEn ? 'Credential name' : '凭据名称'}
                  aria-invalid={vaultInvalid && !nameInput.trim() ? true : undefined}
                  className="ailora-field"
                />
              </label>

              <label className="settings-field">
                <span>{isEn ? 'Account (optional)' : '账号（可选）'}</span>
                <input
                  type="text"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  placeholder={isEn ? 'Username or email' : '用户名或邮箱'}
                  aria-label={isEn ? 'Username' : '账号或用户名'}
                  className="ailora-field"
                />
              </label>

              <label className="settings-field settings-field-wide">
                <span>
                  {vaultView === 'create'
                    ? isEn
                      ? 'Password or token *'
                      : '密码或令牌 *'
                    : isEn
                      ? 'New password or token (blank keeps current)'
                      : '新密码或令牌（留空保持不变）'}
                </span>
                <div className="settings-secret-wrap">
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
                          ? 'Enter password or token'
                          : '填写密码或访问令牌'
                        : isEn
                          ? 'Leave blank to keep current'
                          : '留空保持原密码'
                    }
                    aria-label={isEn ? 'Password or token' : '密码或令牌'}
                    aria-invalid={
                      vaultInvalid && vaultView === 'create' && !secretInput.trim()
                        ? true
                        : undefined
                    }
                    className="ailora-field"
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
                    className="settings-secret-toggle"
                  >
                    {showSecret ? (
                      <EyeOff size={16} aria-hidden="true" className="ailora-sig sig-eye" />
                    ) : (
                      <Eye size={16} aria-hidden="true" className="ailora-sig sig-eye" />
                    )}
                  </button>
                </div>
              </label>

              <label className="settings-field settings-field-wide">
                <span>{isEn ? 'Notes (optional)' : '备注（可选）'}</span>
                <input
                  type="text"
                  value={notesInput}
                  onChange={(e) => setNotesInput(e.target.value)}
                  placeholder={isEn ? 'Usage reminder or hint' : '用途说明或补充提示'}
                  aria-label={isEn ? 'Notes' : '备注'}
                  className="ailora-field"
                />
              </label>
            </div>

            <div className="settings-form-actions">
              {typeof vaultView === 'object' && onDeletePersonalVaultItem ? (
                <button
                  type="button"
                  onClick={() =>
                    setPendingDelete({
                      kind: 'vault',
                      id: vaultView.editId,
                      fromDetail: true,
                    })
                  }
                  className="settings-link-danger"
                >
                  <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                  <span>{isEn ? 'Delete' : '删除'}</span>
                </button>
              ) : (
                <span />
              )}
              <div className="settings-form-buttons">
                <button type="button" onClick={returnToList} className="settings-btn">
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="settings-btn settings-btn-primary"
                >
                  {saving ? (isEn ? 'Saving…' : '保存中…') : isEn ? 'Save' : '保存'}
                </button>
              </div>
            </div>
          </form>
        )}
      </section>

      {onCreateMcpServer ? (
        <section className="settings-card">
          <div className="settings-card-head settings-card-head-row">
            <div>
              <div className="settings-eyebrow">{isEn ? 'Extensions' : '拓展'}</div>
              <h4 className="settings-card-title">{isEn ? 'External tools' : '外部工具'}</h4>
              <p className="settings-card-desc">
                {isEn
                  ? 'Connect tool services so background tasks can reach more within your boundaries.'
                  : '连接常用工具服务，让后台任务在授权范围内替你办更多事。'}
              </p>
            </div>
            <button type="button" onClick={() => setMcpAddOpen((v) => !v)} className="settings-btn">
              <Plug size={16} aria-hidden="true" />
              <span>{mcpAddOpen ? (isEn ? 'Close' : '收起') : isEn ? 'Connect' : '接入'}</span>
            </button>
          </div>

          {mcpAddOpen ? (
            <form
              aria-busy={mcpSaving}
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
                  onNotify(isEn ? 'Tool connected.' : '外部工具已接入。', 'info');
                } catch (err) {
                  onNotify(formatLocalizedError(err, locale), 'error');
                } finally {
                  setMcpSaving(false);
                }
              }}
              className="settings-form settings-inline-form"
            >
              <div className="settings-form-grid settings-form-grid-2">
                <label className="settings-field">
                  <span>{isEn ? 'Name' : '名称'}</span>
                  <input
                    type="text"
                    required
                    value={mcpName}
                    onChange={(e) => setMcpName(e.target.value)}
                    placeholder={isEn ? 'Tool name' : '工具名称'}
                    className="ailora-field"
                  />
                </label>
                <div className="settings-field">
                  <span>{isEn ? 'Connection' : '接入方式'}</span>
                  <Select
                    value={mcpTransport}
                    onChange={(next) =>
                      setMcpTransport(next as 'streamable_http' | 'stdio_sandbox')
                    }
                    ariaLabel={isEn ? 'Connection' : '接入方式'}
                    options={[
                      {
                        value: 'streamable_http',
                        label: isEn ? 'HTTPS service' : 'HTTPS 服务',
                      },
                      {
                        value: 'stdio_sandbox',
                        label: isEn ? 'Isolated process' : '隔离进程',
                      },
                    ]}
                  />
                </div>
                <label className="settings-field settings-field-wide">
                  <span>{isEn ? 'Address' : '地址或命令'}</span>
                  <input
                    type="text"
                    required
                    value={mcpEndpoint}
                    onChange={(e) => setMcpEndpoint(e.target.value)}
                    placeholder={
                      mcpTransport === 'streamable_http'
                        ? 'https://mcp.example.com'
                        : 'npx @modelcontextprotocol/server-example'
                    }
                    className="ailora-field"
                  />
                </label>
              </div>
              <div className="settings-form-actions settings-form-actions-end">
                <button
                  type="submit"
                  disabled={mcpSaving}
                  className="settings-btn settings-btn-primary"
                >
                  {mcpSaving ? (isEn ? 'Saving…' : '保存中…') : isEn ? 'Save' : '保存'}
                </button>
              </div>
            </form>
          ) : null}

          {mcpServers.length > 0 ? (
            <ul className="settings-list">
              {mcpServers.map((srv) => (
                <li key={srv.id} className="settings-mcp-item">
                  <div className="settings-list-row">
                    <div className="settings-row-copy">
                      <div className="settings-row-title">{srv.name}</div>
                      <div className="settings-row-desc settings-row-desc-mono">
                        {srv.endpoint_or_cmd}
                      </div>
                    </div>
                    <div className="settings-row-actions">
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
                          className="settings-btn settings-btn-quiet settings-btn-small"
                        >
                          {isEn ? 'Inspect' : '探测'}
                        </button>
                      ) : null}
                      {onToggleMcpServer ? (
                        <Switch
                          checked={srv.enabled}
                          onCheckedChange={(next) => void onToggleMcpServer(srv.id, next)}
                          ariaLabel={srv.name}
                        />
                      ) : null}
                      {onDeleteMcpServer ? (
                        <button
                          type="button"
                          aria-label={isEn ? 'Remove extension' : '移除工具'}
                          onClick={() => setPendingDelete({ kind: 'mcp', id: srv.id })}
                          className="settings-icon-btn"
                        >
                          <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {mcpInspectResult && mcpInspectResult.server_id === srv.id ? (
                    <div className="settings-tool-chips">
                      {mcpInspectResult.tools.map((tl) => (
                        <span key={tl.name} className="settings-tool-chip">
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

      <SettingsConfirmDialog
        open={webConfirmNext !== null}
        title={
          webConfirmNext
            ? isEn
              ? 'Turn on automatic web reading?'
              : '开启自动读网页？'
            : isEn
              ? 'Turn off automatic web reading?'
              : '关闭自动读网页？'
        }
        body={
          webConfirmNext
            ? isEn
              ? 'Ailora can read and search public pages on her own. Messages, deletes, and payments still ask first.'
              : '开启后，Ailora 可直接读取和检索公开网页；发信、删除与付款仍会先请你确认。'
            : isEn
              ? 'Ailora will stop opening links or searching on her own. Content you paste in chat still works.'
              : '关闭后，Ailora 不会自行打开链接或搜索资料；你贴进对话里的内容仍可照常整理。'
        }
        confirmLabel={
          webConfirmNext ? (isEn ? 'Turn on' : '确认开启') : isEn ? 'Turn off' : '确认关闭'
        }
        cancelLabel={copy.cancelAction}
        onCancel={() => setWebConfirmNext(null)}
        onConfirm={confirmWebToggle}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        title={copy.confirmDeleteTitle}
        body={copy.confirmDeleteBody}
        confirmLabel={copy.confirmDeleteConfirm}
        cancelLabel={copy.cancelAction}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const target = pendingDelete;
          setPendingDelete(null);
          if (!target) return;
          if (target.kind === 'mcp') {
            void onDeleteMcpServer?.(target.id)
              .then(() => onNotify(isEn ? 'Removed.' : '已移除。', 'info'))
              .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
            return;
          }
          void onDeletePersonalVaultItem?.(target.id)
            .then(() => {
              if (target.fromDetail) returnToList();
              onNotify(isEn ? 'Removed.' : '已移除。', 'info');
            })
            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
        }}
      />
    </div>
  );
}
