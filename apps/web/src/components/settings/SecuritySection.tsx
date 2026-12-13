import { useState } from 'react';
import { Globe, Lock, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import type {
  ApprovalItem,
  ApprovalPolicyState,
  LocaleCode,
  PersonalVaultItem,
  PersonalVaultPayload,
} from '../../lib/types.js';

export interface SecuritySectionProps {
  readonly locale: LocaleCode;
  readonly approvalPolicy?: ApprovalPolicyState | null | undefined;
  readonly approvals?: readonly ApprovalItem[] | undefined;
  readonly personalVault?: PersonalVaultPayload | null | undefined;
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
  readonly onDeletePersonalVaultItem?: ((id: string) => Promise<void>) | undefined;
  readonly onNotify: (msg: string) => void;
}

export function SecuritySection({
  locale,
  approvalPolicy,
  approvals = [],
  personalVault,
  onPatchApprovalPolicy,
  onRevokeApproval,
  onCreatePersonalVaultItem,
  onDeletePersonalVaultItem,
  onNotify,
}: SecuritySectionProps) {
  const isEn = locale === 'en-US';
  const [nameInput, setNameInput] = useState('');
  const [siteUrlInput, setSiteUrlInput] = useState('');
  const [usernameInput, setUsernameInput] = useState('');
  const [secretInput, setSecretInput] = useState('');
  const [notesInput, setNotesInput] = useState('');
  const [saving, setSaving] = useState(false);

  const activeGrants = approvals.filter((a) => a.status === 'approved');
  const vaultItems = personalVault?.items ?? [];

  return (
    <div className="space-y-5">
      <section
        className="rounded-2xl p-4 space-y-3"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        <div className="flex items-center gap-2 text-sm font-medium">
          <ShieldCheck size={16} />
          <span>{isEn ? 'Action Boundaries' : '动作边界与放行准则'}</span>
        </div>
        <div className="space-y-2.5 text-xs">
          {(
            [
              {
                key: 'web_fetch',
                zh: '阅读公开网页',
                en: 'Read public web pages',
                autoLabel: isEn ? 'Allow' : '直接读取',
                askLabel: isEn ? 'Ask first' : '先请示',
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
                autoLabel: isEn ? 'Allow' : '直接整理',
                askLabel: isEn ? 'Ask first' : '先请示',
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
                autoLabel: isEn ? 'Allow' : '允许运行',
                askLabel: isEn ? 'Ask first' : '每次请示',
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
                className="flex items-center justify-between gap-3 rounded-xl px-3 py-2"
                style={{ background: 'var(--ailora-surface-paper)' }}
              >
                <span>{isEn ? rule.en : rule.zh}</span>
                <button
                  type="button"
                  onClick={() => {
                    void rule.onToggle();
                  }}
                  className="rounded-full px-3 py-1 text-[11px] border-0 cursor-pointer"
                  style={{
                    background: isAuto
                      ? 'var(--ailora-accent-sage)'
                      : 'var(--ailora-surface-elevated)',
                    color: isAuto ? 'var(--ailora-accent-seal-ink)' : 'var(--ailora-text-primary)',
                  }}
                >
                  {isAuto ? rule.autoLabel : rule.askLabel}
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
                    void onRevokeApproval(g.id).then(() =>
                      onNotify(isEn ? 'Permission revoked.' : '已收回该放行。'),
                    );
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

      {/* Isolated Personal Secrets (distinct from Model API Keys) */}
      <section
        className="rounded-2xl p-4 space-y-3"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        <div className="flex items-center gap-2 text-sm font-medium">
          <Lock size={15} />
          <span>{isEn ? 'Personal Credentials' : '私密凭据与账号密码'}</span>
        </div>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--ailora-text-muted)' }}>
          {isEn
            ? 'Stored encrypted locally for sites or tools. Models never read the plaintext value.'
            : '存放在这里供日常网站或外部工具使用，密钥明文全程加密隔离，对话模型无法读取明文内容。'}
        </p>

        {vaultItems.length > 0 ? (
          <ul className="space-y-1.5 list-none p-0 m-0">
            {vaultItems.map((item) => (
              <li
                key={item.id}
                className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-xs"
                style={{ background: 'var(--ailora-surface-paper)' }}
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium truncate flex items-center gap-1.5">
                    <span>{item.name}</span>
                    {item.username ? (
                      <span style={{ color: 'var(--ailora-text-muted)' }}>({item.username})</span>
                    ) : null}
                  </div>
                  {item.site_url || item.notes ? (
                    <div
                      className="text-[11px] truncate flex items-center gap-1.5 mt-0.5"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {item.site_url ? (
                        <span className="inline-flex items-center gap-1">
                          <Globe size={11} />
                          {item.site_url}
                        </span>
                      ) : null}
                      {item.notes ? <span>· {item.notes}</span> : null}
                    </div>
                  ) : null}
                </div>
                {onDeletePersonalVaultItem ? (
                  <button
                    type="button"
                    aria-label={isEn ? 'Delete credential' : '删除凭据'}
                    onClick={() => {
                      void onDeletePersonalVaultItem(item.id).then(() =>
                        onNotify(isEn ? 'Removed.' : '已移除该凭据。'),
                      );
                    }}
                    className="rounded-lg p-1.5 border-0 bg-transparent cursor-pointer shrink-0"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    <Trash2 size={14} />
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <div className="text-xs py-2" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn ? 'No saved site or service credentials.' : '还没有存入任何个人网站或工具凭据。'}
          </div>
        )}

        {onCreatePersonalVaultItem ? (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!nameInput.trim() || !secretInput.trim()) return;
              setSaving(true);
              try {
                await onCreatePersonalVaultItem({
                  name: nameInput.trim(),
                  ...(siteUrlInput.trim() ? { site_url: siteUrlInput.trim() } : {}),
                  ...(usernameInput.trim() ? { username: usernameInput.trim() } : {}),
                  secret: secretInput.trim(),
                  ...(notesInput.trim() ? { notes: notesInput.trim() } : {}),
                });
                setNameInput('');
                setSiteUrlInput('');
                setUsernameInput('');
                setSecretInput('');
                setNotesInput('');
                onNotify(isEn ? 'Credential encrypted and saved.' : '凭据已安全存入。');
              } catch (err) {
                onNotify(err instanceof Error ? err.message : 'Save failed');
              } finally {
                setSaving(false);
              }
            }}
            className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 text-xs"
          >
            <input
              type="text"
              required
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              placeholder={isEn ? 'Label (e.g. GitHub, Notion)' : '名称（如 GitHub、邮箱授权）'}
              aria-label={isEn ? 'Credential name' : '凭据名称'}
              className="rounded-xl px-3 py-2 text-xs border-0 outline-none"
              style={{ background: 'var(--ailora-surface-paper)' }}
            />
            <input
              type="text"
              value={siteUrlInput}
              onChange={(e) => setSiteUrlInput(e.target.value)}
              placeholder={isEn ? 'Website / URL (optional)' : '网站地址（可选，如 https://…）'}
              aria-label={isEn ? 'Website URL' : '网站地址'}
              className="rounded-xl px-3 py-2 text-xs border-0 outline-none"
              style={{ background: 'var(--ailora-surface-paper)' }}
            />
            <input
              type="text"
              value={usernameInput}
              onChange={(e) => setUsernameInput(e.target.value)}
              placeholder={isEn ? 'Username / Account (optional)' : '账号或用户名（可选）'}
              aria-label={isEn ? 'Username' : '账号或用户名'}
              className="rounded-xl px-3 py-2 text-xs border-0 outline-none"
              style={{ background: 'var(--ailora-surface-paper)' }}
            />
            <input
              type="password"
              required
              value={secretInput}
              onChange={(e) => setSecretInput(e.target.value)}
              placeholder={isEn ? 'Password or token *' : '密码或访问令牌 *'}
              aria-label={isEn ? 'Password or token' : '密码或令牌'}
              className="rounded-xl px-3 py-2 text-xs border-0 outline-none"
              style={{ background: 'var(--ailora-surface-paper)' }}
            />
            <input
              type="text"
              value={notesInput}
              onChange={(e) => setNotesInput(e.target.value)}
              placeholder={isEn ? 'Notes (optional)' : '备注说明（可选）'}
              aria-label={isEn ? 'Notes' : '备注'}
              className="sm:col-span-2 rounded-xl px-3 py-2 text-xs border-0 outline-none"
              style={{ background: 'var(--ailora-surface-paper)' }}
            />
            <div className="sm:col-span-2 flex justify-end">
              <button
                type="submit"
                disabled={saving || !nameInput.trim() || !secretInput.trim()}
                className="ailora-hit inline-flex items-center gap-1.5 rounded-xl px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                style={{
                  background: 'var(--ailora-accent-ink)',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
              >
                <Plus size={13} />
                <span>{isEn ? 'Save Credential' : '添加一条凭据'}</span>
              </button>
            </div>
          </form>
        ) : null}
      </section>
    </div>
  );
}
