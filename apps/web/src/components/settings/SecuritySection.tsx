import { useState } from 'react';
import { isReversibleWriteGrantUseCase, normalizeOrigin } from '@ailora/protocol';
import {
  ArrowLeft,
  CaretRight as ChevronRight,
  Eye,
  EyeSlash as EyeOff,
  Globe,
  Plus,
  Trash as Trash2,
} from '@phosphor-icons/react';
import { Switch } from '../ui/Switch.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getCopy } from '../../lib/i18n.js';
import { capabilityLabel } from '../../lib/capability-labels.js';
import type {
  ApprovalPolicyState,
  AuthorizationEntry,
  LocaleCode,
  PersonalVaultItem,
  PersonalVaultPayload,
} from '../../lib/types.js';
import { SettingsConfirmDialog } from './SettingsConfirmDialog.js';

export interface SecuritySectionProps {
  readonly locale: LocaleCode;
  readonly approvalPolicy?: ApprovalPolicyState | null | undefined;
  readonly authorizations?: readonly AuthorizationEntry[] | undefined;
  readonly personalVault?: PersonalVaultPayload | null | undefined;
  readonly onPatchApprovalPolicy?:
    ((patch: { web_fetch?: 'auto' | 'ask' | undefined }) => Promise<void>) | undefined;
  readonly onRevokeAuthorization?: ((id: string) => Promise<void>) | undefined;
  readonly onResetPermissions?: (() => Promise<void>) | undefined;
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
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

type VaultViewMode = 'list' | 'create' | { readonly editId: string };

function maskAccount(value: string): string {
  const clean = value.trim();
  if (!clean) return '';
  const at = clean.indexOf('@');
  if (at > 0) {
    const local = clean.slice(0, at);
    const domain = clean.slice(at + 1);
    return `${local.slice(0, 1)}***@${domain}`;
  }
  if (clean.length <= 2) return '•••';
  return `${clean.slice(0, 1)}***${clean.slice(-1)}`;
}

function describeCapability(
  row: Pick<
    AuthorizationEntry,
    'connector' | 'destination' | 'use_case' | 'destination_label_zh' | 'destination_label_en'
  >,
  locale: LocaleCode,
): string {
  const label = capabilityLabel(row.connector, row.use_case, locale);
  const dest = row.destination.trim();
  if (!dest || dest === row.connector || /^tasks\//.test(dest)) return label;
  const isEn = locale === 'en-US';
  const readable =
    row.use_case === 'worker_package_install' || isReversibleWriteGrantUseCase(row.use_case)
      ? ((isEn ? row.destination_label_en : row.destination_label_zh) ?? dest)
      : dest;
  return `${label} · ${readable}`;
}

function describeAuthorizationMeta(
  row: AuthorizationEntry,
  isEn: boolean,
): { readonly typeLabel: string; readonly details: string } {
  const scopeLabel =
    row.kind === 'capability_grant'
      ? isReversibleWriteGrantUseCase(row.use_case)
        ? isEn
          ? 'Reversible-write grant'
          : '可逆写授权'
        : isEn
          ? 'Capability grant'
          : '能力授权'
      : row.kind === 'browser_session_grant'
        ? isEn
          ? 'Browser session grant'
          : '浏览器会话授权'
        : row.routine_id
          ? isEn
            ? 'Routine authorization'
            : '定时任务授权'
          : isEn
            ? 'Scoped pre-approval'
            : '范围预授权';
  const details: string[] = [scopeLabel];
  const expiryText = (() => {
    if (!row.expires_at) return null;
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs)) return null;
    const formatted = new Intl.DateTimeFormat(isEn ? 'en-US' : 'zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(expiresMs));
    return isEn ? `expires ${formatted}` : `到期 ${formatted}`;
  })();
  if (row.kind === 'preapproval') {
    if (row.max_actions !== null) {
      const used = row.used_count ?? 0;
      const remaining = row.remaining_actions ?? Math.max(0, row.max_actions - used);
      details.push(
        row.routine_id
          ? isEn
            ? `${used}/${row.max_actions} used · ${remaining} left`
            : `已用 ${used}/${row.max_actions} 次 · 剩余 ${remaining} 次`
          : isEn
            ? `${remaining} left`
            : `剩余 ${remaining} 次`,
      );
    } else {
      details.push(isEn ? 'Unlimited' : '不限次数');
    }
    if (expiryText) details.push(expiryText);
  } else if (row.kind === 'browser_session_grant') {
    details.push(row.action_class === 'click' ? (isEn ? 'click' : '点击') : isEn ? 'type' : '输入');
    if (expiryText) details.push(expiryText);
  }
  return { typeLabel: scopeLabel, details: details.join(' · ') };
}

export function SecuritySection({
  locale,
  approvalPolicy,
  authorizations = [],
  personalVault,
  onPatchApprovalPolicy,
  onRevokeAuthorization,
  onResetPermissions,
  onCreatePersonalVaultItem,
  onUpdatePersonalVaultItem,
  onDeletePersonalVaultItem,
  onNotify,
}: SecuritySectionProps) {
  const isEn = locale === 'en-US';
  const copy = getCopy(locale);
  const [pendingDelete, setPendingDelete] = useState<{
    readonly kind: 'vault';
    readonly id: string;
    readonly fromDetail: boolean;
  } | null>(null);
  const [vaultView, setVaultView] = useState<VaultViewMode>('list');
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
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);

  const webEnabled = approvalPolicy?.web_fetch !== 'ask';
  const authorizationRows = authorizations;
  const vaultItems = personalVault?.items ?? [];
  const normalizedSitePreview = siteUrlInput.trim()
    ? normalizeOrigin(siteUrlInput, { assumeHttps: true })
    : null;
  const siteUrlInvalid = Boolean(siteUrlInput.trim() && !normalizedSitePreview);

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
    const cleanSiteUrl = siteUrlInput.trim();
    const normalizedSiteOrigin = cleanSiteUrl
      ? normalizeOrigin(cleanSiteUrl, { assumeHttps: true })
      : null;
    if (cleanSiteUrl && !normalizedSiteOrigin) {
      setVaultInvalid(true);
      onNotify(
        isEn
          ? 'Website must be a valid http(s) URL or hostname.'
          : '网站站点需为有效的 http(s) 网址或域名。',
        'error',
      );
      return;
    }
    setVaultInvalid(false);

    setSaving(true);
    try {
      if (vaultView === 'create') {
        if (!onCreatePersonalVaultItem) return;
        await onCreatePersonalVaultItem({
          name: cleanName,
          ...(normalizedSiteOrigin ? { site_url: normalizedSiteOrigin } : {}),
          ...(usernameInput.trim() ? { username: usernameInput.trim() } : {}),
          secret: cleanSecret,
          ...(notesInput.trim() ? { notes: notesInput.trim() } : {}),
        });
        onNotify(isEn ? 'Saved safely.' : '已安全存入。', 'info');
      } else if (typeof vaultView === 'object' && onUpdatePersonalVaultItem) {
        await onUpdatePersonalVaultItem(vaultView.editId, {
          name: cleanName,
          site_url: normalizedSiteOrigin ?? '',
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
            <h4 className="settings-card-title">{isEn ? 'Default policy' : '默认策略'}</h4>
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

      <section className="settings-card">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <h4 className="settings-card-title">
              {isEn ? 'Allowed capabilities' : '已允许的能力'}
              <span className="settings-capability-count">
                {isEn ? `${authorizationRows.length}` : `${authorizationRows.length} 项`}
              </span>
            </h4>
            <p className="settings-card-desc">
              {isEn
                ? 'Every remembered scope Ailora may act under, with its type, remaining uses and expiry; revoke any row. Writes and builds in her task workspace stay default-allowed and never appear here.'
                : 'Ailora 已记住、可直接执行的全部授权范围（类型、剩余次数与到期时间），可逐项收回；任务工作区里的写文件、构建和自检默认放行，不会出现在这里。'}
            </p>
          </div>
        </div>
        {authorizationRows.length === 0 || !onRevokeAuthorization ? (
          <p className="settings-capability-empty">
            {isEn ? 'No extra permissions yet.' : '还没有额外授权。'}
          </p>
        ) : (
          <ul className="settings-list">
            {authorizationRows.map((row) => {
              const meta = describeAuthorizationMeta(row, isEn);
              return (
                <li key={`${row.kind}:${row.id}`} className="settings-list-row">
                  <span className="settings-list-label">
                    <span>{describeCapability(row, locale)}</span>
                    <span className="settings-row-desc" style={{ display: 'block' }}>
                      {meta.details}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void onRevokeAuthorization(row.id)
                        .then(() =>
                          onNotify(isEn ? 'Capability revoked.' : '已收回这项能力。', 'info'),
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
        {onResetPermissions ? (
          <div className="settings-capability-footer">
            <button
              type="button"
              onClick={() => setResetConfirmOpen(true)}
              className="settings-link-danger"
            >
              {isEn ? 'Restore default permissions' : '恢复默认权限'}
            </button>
          </div>
        ) : null}
      </section>

      <section className="settings-card">
        {vaultView === 'list' ? (
          <>
            <div className="settings-card-head settings-card-head-row">
              <div>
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
                            {[
                              item.origin || item.site_url,
                              item.masked_username || maskAccount(item.username || '') || '••••••',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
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
                <span>{isEn ? 'Website origin (optional)' : '网站站点（可选，用于同源匹配）'}</span>
                <input
                  type="text"
                  value={siteUrlInput}
                  onChange={(e) => setSiteUrlInput(e.target.value)}
                  placeholder="https://example.com"
                  aria-label={isEn ? 'Website URL' : '网站地址'}
                  aria-invalid={siteUrlInvalid || undefined}
                  className="ailora-field"
                />
                {siteUrlInput.trim() && normalizedSitePreview ? (
                  <span className="settings-row-desc">
                    {isEn
                      ? `Matches exactly ${normalizedSitePreview}`
                      : `仅匹配完全相同的 ${normalizedSitePreview}`}
                  </span>
                ) : null}
                {siteUrlInvalid ? (
                  <span
                    className="settings-row-desc"
                    role="alert"
                    style={{ color: 'var(--ailora-accent-seal)' }}
                  >
                    {isEn
                      ? 'Enter an http(s) URL or hostname; wildcards are not allowed.'
                      : '请填写有效的 http(s) 网址或域名，不支持通配符。'}
                  </span>
                ) : null}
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

      <SettingsConfirmDialog
        open={resetConfirmOpen}
        title={isEn ? 'Restore default permissions?' : '恢复默认权限？'}
        body={
          isEn
            ? 'All remembered permission scopes, default web policy, and connector policies return to defaults; Ailora will ask again next time. Outbound sends, permanent deletes, and payments still ask every time.'
            : '所有已记住的授权范围、默认网页策略与连接器策略都会恢复默认，下次需要时会重新询问；对外发消息、永久删除与付款仍会每次先确认。'
        }
        confirmLabel={isEn ? 'Restore defaults' : '确认恢复'}
        cancelLabel={copy.cancelAction}
        onCancel={() => setResetConfirmOpen(false)}
        onConfirm={() => {
          if (!onResetPermissions) return;
          void onResetPermissions()
            .then(() => {
              setResetConfirmOpen(false);
              onNotify(isEn ? 'Default permissions restored.' : '已恢复默认权限。', 'info');
            })
            .catch((err) => {
              setResetConfirmOpen(false);
              onNotify(formatLocalizedError(err, locale), 'error');
            });
        }}
      />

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
