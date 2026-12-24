import { useState } from 'react';
import { normalizeOrigin } from '@ailora/protocol';
import { Globe } from 'lucide-react';
import {
  AnimatedEye,
  AnimatedArrowLeft as ArrowLeft,
  AnimatedChevronDown as ChevronDown,
  AnimatedChevronRight as ChevronRight,
  AnimatedEyeOff as EyeOff,
  AnimatedPlus as Plus,
  AnimatedTrash as Trash2,
} from '../motion/icons/index.js';
import { Switch } from '../ui/Switch.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../motion-primitives/disclosure.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import { formatSettingsCopy, type SettingsCopy } from '../../lib/copy/settings.js';
import type {
  ApprovalPolicyState,
  AutonomyGrantView,
  LocaleCode,
  PermissionActivityView,
  PersonalVaultItem,
  PersonalVaultPayload,
} from '../../lib/types.js';
import { SettingsConfirmDialog } from './SettingsConfirmDialog.js';
import { pickLocaleText } from '../../lib/i18n.js';

export interface SecuritySectionProps {
  readonly locale: LocaleCode;
  readonly approvalPolicy?: ApprovalPolicyState | null | undefined;
  readonly authorizations?: readonly AutonomyGrantView[] | undefined;
  readonly recentPermissionActivity?: readonly PermissionActivityView[] | undefined;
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

const GRANT_KIND_ORDER: Readonly<Record<string, number>> = {
  project: 0,
  email_recipient: 1,
  site: 2,
  read_source: 3,
  package_set: 4,
};

function describeGrantDetail(
  row: AutonomyGrantView,
  locale: LocaleCode,
  settings: SettingsCopy,
): string {
  const detail = pickLocaleText(locale, row.detail_zh, row.detail_en);
  const parts: string[] = [detail];
  if (row.expires_at) {
    const expiresMs = Date.parse(row.expires_at);
    if (Number.isFinite(expiresMs)) {
      const formatted = new Intl.DateTimeFormat(locale, {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(expiresMs));
      parts.push(formatSettingsCopy(settings.security.expiresTemplate, { date: formatted }));
    }
  }
  if (row.max_actions !== null) {
    const remaining = row.remaining_actions ?? Math.max(0, row.max_actions - row.used_count);
    parts.push(
      formatSettingsCopy(settings.security.usedOfMaxLeftTemplate, {
        used: row.used_count,
        max: row.max_actions,
        remaining,
      }),
    );
  }
  return parts.filter(Boolean).join(' · ');
}

export function SecuritySection({
  locale,
  approvalPolicy,
  authorizations = [],
  recentPermissionActivity = [],
  personalVault,
  onPatchApprovalPolicy,
  onRevokeAuthorization,
  onResetPermissions,
  onCreatePersonalVaultItem,
  onUpdatePersonalVaultItem,
  onDeletePersonalVaultItem,
  onNotify,
}: SecuritySectionProps) {
  const copy = getSettingsCopy(locale);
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
  const [pendingRevoke, setPendingRevoke] = useState<AutonomyGrantView | null>(null);

  const webEnabled = approvalPolicy?.web_fetch !== 'ask';
  const authorizationRows = [...authorizations].sort(
    (left, right) =>
      (GRANT_KIND_ORDER[left.kind] ?? 9) - (GRANT_KIND_ORDER[right.kind] ?? 9) ||
      right.created_at.localeCompare(left.created_at),
  );
  const recentActivity = recentPermissionActivity.slice(0, 5);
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
      onNotify(copy.settings.security.nameRequired, 'error');
      return;
    }
    if (vaultView === 'create' && !cleanSecret) {
      setVaultInvalid(true);
      onNotify(copy.settings.security.secretRequired, 'error');
      return;
    }
    const cleanSiteUrl = siteUrlInput.trim();
    const normalizedSiteOrigin = cleanSiteUrl
      ? normalizeOrigin(cleanSiteUrl, { assumeHttps: true })
      : null;
    if (cleanSiteUrl && !normalizedSiteOrigin) {
      setVaultInvalid(true);
      onNotify(copy.settings.security.invalidWebsite, 'error');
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
        onNotify(copy.settings.security.savedSafely, 'info');
      } else if (typeof vaultView === 'object' && onUpdatePersonalVaultItem) {
        await onUpdatePersonalVaultItem(vaultView.editId, {
          name: cleanName,
          site_url: normalizedSiteOrigin ?? '',
          username: usernameInput.trim(),
          ...(cleanSecret ? { secret: cleanSecret } : {}),
          notes: notesInput.trim() ? notesInput.trim() : null,
        });
        onNotify(copy.settings.security.updated, 'info');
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
            <h4 className="settings-card-title">{copy.settings.security.defaultPolicyTitle}</h4>
          </div>
        </div>

        <div className="settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{copy.settings.security.webReadingTitle}</div>
              <div className="settings-row-desc">
                {webEnabled
                  ? copy.settings.security.webReadingDescOn
                  : copy.settings.security.webReadingDescOff}
              </div>
            </div>
            <Switch
              checked={webEnabled}
              onCheckedChange={(next) => setWebConfirmNext(next)}
              ariaLabel={copy.settings.security.webReadingTitle}
              disabled={pendingWeb || !onPatchApprovalPolicy}
            />
          </div>
        </div>

        <p className="settings-footnote">{copy.settings.security.webReadingFootnote}</p>
      </section>

      <section className="settings-card">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <h4 className="settings-card-title">
              {copy.settings.security.allowedCapabilitiesTitle}
              <span className="settings-capability-count">
                {formatSettingsCopy(copy.settings.security.allowedCapabilitiesCountTemplate, {
                  count: authorizationRows.length,
                })}
              </span>
            </h4>
            <p className="settings-card-desc">{copy.settings.security.allowedCapabilitiesDesc}</p>
          </div>
        </div>
        {authorizationRows.length === 0 || !onRevokeAuthorization ? (
          <p className="settings-capability-empty">
            {copy.settings.security.allowedCapabilitiesEmpty}
          </p>
        ) : (
          <ul className="settings-list">
            {authorizationRows.map((row) => (
              <li
                key={row.id}
                className="settings-list-row"
                data-grant-kind={row.kind}
                data-testid="autonomy-grant-row"
              >
                <span className="settings-list-label">
                  <span className="settings-capability-label">
                    <span>{pickLocaleText(locale, row.title_zh, row.title_en)}</span>
                  </span>
                  <span className="settings-row-desc" style={{ display: 'block' }}>
                    {describeGrantDetail(row, locale, copy.settings)}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setPendingRevoke(row)}
                  className="settings-link-danger"
                >
                  {copy.settings.security.revokeBtn}
                </button>
              </li>
            ))}
          </ul>
        )}
        {recentActivity.length > 0 ? (
          <Disclosure className="settings-capability-recent">
            <DisclosureTrigger className="request-fold-trigger">
              {({ open }) => (
                <>
                  <span>{copy.settings.security.permissionActivityTitle}</span>
                  <ChevronDown
                    size={16}
                    aria-hidden="true"
                    style={{ transform: open ? 'rotate(180deg)' : undefined }}
                  />
                </>
              )}
            </DisclosureTrigger>
            <DisclosureContent>
              <ul className="settings-capability-activity-list">
                {recentActivity.map((item) => (
                  <li key={item.id} className="settings-capability-activity-item">
                    <span>{pickLocaleText(locale, item.summary_zh, item.summary_en)}</span>
                    <time dateTime={item.created_at} className="settings-row-desc">
                      {new Intl.DateTimeFormat(locale, {
                        month: 'numeric',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      }).format(new Date(item.created_at))}
                    </time>
                  </li>
                ))}
              </ul>
            </DisclosureContent>
          </Disclosure>
        ) : null}
        {onResetPermissions ? (
          <div className="settings-capability-footer">
            <button
              type="button"
              onClick={() => setResetConfirmOpen(true)}
              className="settings-link-danger"
            >
              {copy.settings.security.restoreDefaultPermissionsBtn}
            </button>
          </div>
        ) : null}
      </section>

      <section className="settings-card">
        {vaultView === 'list' ? (
          <>
            <div className="settings-card-head settings-card-head-row">
              <div>
                <h4 className="settings-card-title">{copy.settings.security.safeStorageTitle}</h4>
                <p className="settings-card-desc">{copy.settings.security.safeStorageDesc}</p>
              </div>
              {onCreatePersonalVaultItem ? (
                <button
                  type="button"
                  onClick={openCreateView}
                  className="settings-btn settings-btn-primary"
                >
                  <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                  <span>{copy.settings.security.addBtn}</span>
                </button>
              ) : null}
            </div>

            {vaultItems.length === 0 ? (
              <div className="settings-empty">{copy.settings.security.safeStorageEmpty}</div>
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
                          aria-label={copy.settings.security.deleteCredentialAria}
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
                <span>{copy.settings.security.backToSafeStorage}</span>
              </button>
              <span className="settings-form-name">
                {vaultView === 'create'
                  ? copy.settings.security.newCredentialTitle
                  : copy.settings.security.editCredentialTitle}
              </span>
            </div>

            <div className="settings-form-grid">
              <label className="settings-field">
                <span>{copy.settings.security.websiteOriginLabel}</span>
                <input
                  type="text"
                  value={siteUrlInput}
                  onChange={(e) => setSiteUrlInput(e.target.value)}
                  placeholder="https://example.com"
                  aria-label={copy.settings.security.websiteUrlAria}
                  aria-invalid={siteUrlInvalid || undefined}
                  className="ailora-field"
                />
                {siteUrlInput.trim() && normalizedSitePreview ? (
                  <span className="settings-row-desc">
                    {formatSettingsCopy(copy.settings.security.websiteMatchesTemplate, {
                      origin: normalizedSitePreview,
                    })}
                  </span>
                ) : null}
                {siteUrlInvalid ? (
                  <span
                    className="settings-row-desc"
                    role="alert"
                    style={{ color: 'var(--ailora-accent-seal)' }}
                  >
                    {copy.settings.security.websiteInvalid}
                  </span>
                ) : null}
              </label>

              <label className="settings-field">
                <span>{copy.settings.security.nameLabel}</span>
                <input
                  type="text"
                  required
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder={copy.settings.security.namePlaceholder}
                  aria-label={copy.settings.security.nameAria}
                  aria-invalid={vaultInvalid && !nameInput.trim() ? true : undefined}
                  className="ailora-field"
                />
              </label>

              <label className="settings-field">
                <span>{copy.settings.security.accountOptionalLabel}</span>
                <input
                  type="text"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  placeholder={copy.settings.security.accountPlaceholder}
                  aria-label={copy.settings.security.accountAria}
                  className="ailora-field"
                />
              </label>

              <label className="settings-field settings-field-wide">
                <span>
                  {vaultView === 'create'
                    ? copy.settings.security.secretLabelCreate
                    : copy.settings.security.secretLabelEdit}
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
                        ? copy.settings.security.secretPlaceholderCreate
                        : copy.settings.security.secretPlaceholderEdit
                    }
                    aria-label={copy.settings.security.secretAria}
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
                        ? copy.settings.security.hideSecretAria
                        : copy.settings.security.showSecretAria
                    }
                    onClick={() => setShowSecret((v) => !v)}
                    className="settings-secret-toggle"
                  >
                    {showSecret ? (
                      <EyeOff size={16} weight="regular" aria-hidden="true" />
                    ) : (
                      <AnimatedEye size={16} weight="regular" />
                    )}
                  </button>
                </div>
              </label>

              <label className="settings-field settings-field-wide">
                <span>{copy.settings.security.notesOptionalLabel}</span>
                <input
                  type="text"
                  value={notesInput}
                  onChange={(e) => setNotesInput(e.target.value)}
                  placeholder={copy.settings.security.notesPlaceholder}
                  aria-label={copy.settings.security.notesAria}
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
                  <span>{copy.settings.security.deleteBtn}</span>
                </button>
              ) : (
                <span />
              )}
              <div className="settings-form-buttons">
                <button type="button" onClick={returnToList} className="settings-btn">
                  {copy.settings.security.cancelBtn}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="settings-btn settings-btn-primary"
                >
                  {saving ? copy.settings.security.savingBtn : copy.settings.security.saveBtn}
                </button>
              </div>
            </div>
          </form>
        )}
      </section>

      <SettingsConfirmDialog
        open={resetConfirmOpen}
        title={copy.settings.security.resetConfirmTitle}
        body={copy.settings.security.resetConfirmBody}
        confirmLabel={copy.settings.security.resetConfirmConfirm}
        cancelLabel={copy.cancelAction}
        onCancel={() => setResetConfirmOpen(false)}
        onConfirm={() => {
          if (!onResetPermissions) return;
          void onResetPermissions()
            .then(() => {
              setResetConfirmOpen(false);
              onNotify(copy.settings.security.defaultsRestoredToast, 'info');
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
            ? copy.settings.security.webConfirmOnTitle
            : copy.settings.security.webConfirmOffTitle
        }
        body={
          webConfirmNext
            ? copy.settings.security.webConfirmOnBody
            : copy.settings.security.webConfirmOffBody
        }
        confirmLabel={
          webConfirmNext
            ? copy.settings.security.webConfirmOnConfirm
            : copy.settings.security.webConfirmOffConfirm
        }
        cancelLabel={copy.cancelAction}
        onCancel={() => setWebConfirmNext(null)}
        onConfirm={confirmWebToggle}
      />
      <SettingsConfirmDialog
        open={pendingRevoke !== null}
        title={copy.settings.security.revokeGrantConfirmTitle}
        body={copy.settings.security.revokeGrantConfirmBody}
        confirmLabel={copy.settings.security.revokeGrantConfirmConfirm}
        cancelLabel={copy.settings.security.revokeGrantConfirmCancel}
        onCancel={() => setPendingRevoke(null)}
        onConfirm={() => {
          const target = pendingRevoke;
          setPendingRevoke(null);
          if (!target || !onRevokeAuthorization) return;
          void onRevokeAuthorization(target.id)
            .then(() => onNotify(copy.settings.security.capabilityRevokedToast, 'info'))
            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
        }}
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
              onNotify(copy.settings.security.removedToast, 'info');
            })
            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
        }}
      />
    </div>
  );
}
