import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatStream } from '../components/ChatStream.js';
import { RequestDetailDialog } from '../components/RequestDetailDialog.js';
import { SecuritySection } from '../components/settings/SecuritySection.js';
import { MailboxWorkspace } from '../components/MailboxWorkspace.js';
import { filterSettingsTabs } from '../components/settings/search-index.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { getCopy } from '../lib/i18n.js';
import type { EmailAccountView, MessageRecord, RequestDetailPayload } from '../lib/types.js';

afterEach(() => cleanup());

const baseAccount: EmailAccountView = {
  id: 'eml_test_1',
  address: 'friend@example.com',
  display_name: '周报小组',
  smtp_host: 'smtp.example.com',
  smtp_port: 465,
  secure: true,
  username: 'friend@example.com',
  credential_configured: true,
  created_at: '2026-12-24T00:00:00.000Z',
  updated_at: '2026-12-24T00:00:00.000Z',
};

describe('Phase 2 sender email settings card', () => {
  it('shows the empty state, presets advanced fields, tests connection and saves through callbacks', async () => {
    const copy = getSettingsCopy('zh-CN');
    const onCreateEmailAccount = vi.fn(async (input) => ({
      ...baseAccount,
      address: input.address,
      display_name: input.display_name ?? '',
      smtp_host: input.smtp_host,
      smtp_port: input.smtp_port,
      secure: input.secure,
    }));
    const onTestEmailAccount = vi.fn(async () => ({
      ok: true,
      message: 'Connection succeeded.',
    }));
    const onNotify = vi.fn();
    render(
      <SecuritySection
        locale="zh-CN"
        emailAccounts={{ vault_unlocked: true, items: [] }}
        onCreateEmailAccount={onCreateEmailAccount}
        onTestEmailAccount={onTestEmailAccount}
        onNotify={onNotify}
      />,
    );

    expect(screen.getByText('发件邮箱')).toBeTruthy();
    expect(
      screen.getByText('还没有发件邮箱。加上之后，我才能替你把整理好的内容发出去。'),
    ).toBeTruthy();
    expect(screen.queryByText(/SMTP|TLS/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '添加发件邮箱' }));
    expect(screen.getByText('添加发件邮箱')).toBeTruthy();
    expect(screen.queryByText(copy.settings.security.emailPresetNote)).toBeNull();

    const addressInput = screen.getByLabelText('邮箱地址') as HTMLInputElement;
    fireEvent.change(addressInput, { target: { value: 'friend@example.com' } });
    expect(screen.getByText(copy.settings.security.emailPresetNote)).toBeTruthy();

    const advancedTrigger = screen.getByRole('button', { name: '高级设置' });
    expect(advancedTrigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(advancedTrigger);
    expect(advancedTrigger.getAttribute('aria-expanded')).toBe('true');

    const hostInput = screen.getByLabelText('发信服务器') as HTMLInputElement;
    const portInput = screen.getByLabelText('端口') as HTMLInputElement;
    expect(hostInput.value).toBe('smtp.example.com');
    expect(portInput.value).toBe('465');
    expect(screen.getByRole('switch', { name: '使用加密连接' }).getAttribute('aria-checked')).toBe(
      'true',
    );

    fireEvent.change(hostInput, { target: { value: 'mail.example.com' } });
    fireEvent.change(portInput, { target: { value: '587' } });
    fireEvent.click(screen.getByRole('switch', { name: '使用加密连接' }));
    expect(screen.getByRole('switch', { name: '使用加密连接' }).getAttribute('aria-checked')).toBe(
      'false',
    );

    const authInput = screen.getByLabelText('授权码或密码');
    fireEvent.change(authInput, { target: { value: 'auth-code-123' } });
    fireEvent.change(screen.getByLabelText('显示名'), { target: { value: '周报' } });
    fireEvent.click(screen.getByRole('button', { name: '试一试连接' }));
    await waitFor(() =>
      expect(onTestEmailAccount).toHaveBeenCalledWith({
        address: 'friend@example.com',
        display_name: '周报',
        smtp_host: 'mail.example.com',
        smtp_port: 587,
        secure: false,
        auth_code: 'auth-code-123',
      }),
    );
    expect(await screen.findByText('连接成功，可以发信了。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(onCreateEmailAccount).toHaveBeenCalledWith({
        address: 'friend@example.com',
        display_name: '周报',
        smtp_host: 'mail.example.com',
        smtp_port: 587,
        secure: false,
        username: 'friend@example.com',
        auth_code: 'auth-code-123',
      }),
    );
    await waitFor(() =>
      expect(onNotify).toHaveBeenCalledWith(copy.settings.security.emailSavedToast, 'info'),
    );
  });

  it('masks saved addresses, edits without resending a blank code, tests saved accounts and confirms delete', async () => {
    const copy = getSettingsCopy('zh-CN');
    const onUpdateEmailAccount = vi.fn<(id: string, payload: unknown) => Promise<EmailAccountView>>(
      async () => baseAccount,
    );
    const onDeleteEmailAccount = vi.fn(async () => undefined);
    const onTestEmailAccount = vi.fn(async () => ({
      ok: true,
      message: 'Connection succeeded.',
    }));
    const onNotify = vi.fn();
    render(
      <SecuritySection
        locale="zh-CN"
        emailAccounts={{ vault_unlocked: true, items: [baseAccount] }}
        onUpdateEmailAccount={onUpdateEmailAccount}
        onDeleteEmailAccount={onDeleteEmailAccount}
        onTestEmailAccount={onTestEmailAccount}
        onNotify={onNotify}
      />,
    );

    expect(screen.getByText('f***@example.com')).toBeTruthy();
    expect(screen.queryByText('friend@example.com')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '试一试连接' }));
    await waitFor(() =>
      expect(onTestEmailAccount).toHaveBeenCalledWith({
        account_id: baseAccount.id,
        address: baseAccount.address,
        display_name: baseAccount.display_name,
        smtp_host: baseAccount.smtp_host,
        smtp_port: baseAccount.smtp_port,
        secure: baseAccount.secure,
        username: baseAccount.username,
      }),
    );
    expect(await screen.findByText('连接成功，可以发信了。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '编辑发件邮箱' }));
    expect((screen.getByLabelText('邮箱地址') as HTMLInputElement).value).toBe(
      'friend@example.com',
    );
    expect(screen.getByText('新授权码或密码（留空保持不变）')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('显示名'), { target: { value: '新周报' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(onUpdateEmailAccount).toHaveBeenCalledWith(baseAccount.id, {
        address: 'friend@example.com',
        display_name: '新周报',
        smtp_host: 'smtp.example.com',
        smtp_port: 465,
        secure: true,
      }),
    );
    expect(onUpdateEmailAccount.mock.calls[0]?.[1]).not.toHaveProperty('auth_code');

    fireEvent.click(screen.getByRole('button', { name: '编辑发件邮箱' }));
    fireEvent.click(screen.getByRole('button', { name: '高级设置' }));
    fireEvent.change(screen.getByLabelText('发信服务器'), { target: { value: 'evil.example' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onNotify).toHaveBeenCalledWith(copy.settings.security.emailReauthRequired, 'error');
    expect(onUpdateEmailAccount).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    fireEvent.click(screen.getByRole('button', { name: '删除发件邮箱' }));
    expect(screen.getByText(copy.settings.security.emailDeleteConfirmTitle)).toBeTruthy();
    expect(screen.getByText(copy.settings.security.emailDeleteConfirmBody)).toBeTruthy();
    expect(copy.settings.security.emailDeleteConfirmBody).toContain('重新问你');
    expect(copy.settings.security.emailDeleteConfirmBody).toContain('保险箱');
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(onDeleteEmailAccount).toHaveBeenCalledWith(baseAccount.id));
    await waitFor(() =>
      expect(onNotify).toHaveBeenCalledWith(copy.settings.security.emailRemovedToast, 'info'),
    );
  });

  it('validates fields naturally and maps connection failures to human copy without protocol terms', async () => {
    const onTestEmailAccount = vi.fn(async () => ({
      ok: false,
      code: 'ERR_EMAIL_AUTH_FAILED',
      message: 'Mail server authentication failed',
    }));
    const onCreateEmailAccount = vi.fn(async () => baseAccount);
    const onNotify = vi.fn();
    render(
      <SecuritySection
        locale="zh-CN"
        emailAccounts={{ vault_unlocked: true, items: [] }}
        onCreateEmailAccount={onCreateEmailAccount}
        onTestEmailAccount={onTestEmailAccount}
        onNotify={onNotify}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '添加发件邮箱' }));

    const addressInput = screen.getByLabelText('邮箱地址') as HTMLInputElement;
    fireEvent.change(addressInput, { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onNotify).toHaveBeenCalledWith('请填写有效的邮箱地址。', 'error');
    expect(addressInput.getAttribute('aria-invalid')).toBe('true');
    expect(onCreateEmailAccount).not.toHaveBeenCalled();

    fireEvent.change(addressInput, { target: { value: 'friend@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onNotify).toHaveBeenCalledWith('请填写授权码或密码。', 'error');

    fireEvent.change(screen.getByLabelText('授权码或密码'), { target: { value: 'bad-code' } });
    fireEvent.click(screen.getByRole('button', { name: '试一试连接' }));
    expect(await screen.findByText('没有登录成功，请检查邮箱地址和授权码。')).toBeTruthy();
    expect(screen.queryByText(/Mail server authentication failed/)).toBeNull();
    expect(screen.queryByText(/SMTP|TLS/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '高级设置' }));
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '99999' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onNotify).toHaveBeenCalledWith('端口需要是 1 到 65535 之间的数字。', 'error');
  });

  it('renders sender email settings in English without CJK or protocol acronyms and is searchable', () => {
    const copy = getSettingsCopy('en-US');
    expect(JSON.stringify(copy.settings.security)).not.toMatch(/\b(?:SMTP|TLS)\b/i);
    const { container } = render(
      <SecuritySection
        locale="en-US"
        emailAccounts={{
          vault_unlocked: true,
          items: [{ ...baseAccount, display_name: 'Weekly notes' }],
        }}
        onCreateEmailAccount={vi.fn(async () => baseAccount)}
        onUpdateEmailAccount={vi.fn(async () => baseAccount)}
        onDeleteEmailAccount={vi.fn(async () => undefined)}
        onTestEmailAccount={vi.fn(async () => ({ ok: true, message: 'ok' }))}
        onNotify={vi.fn()}
      />,
    );
    expect(container.textContent).toContain(copy.settings.security.emailTitle);
    expect(container.textContent).toContain('f***@example.com');
    expect(container.textContent).not.toMatch(/[\u3400-\u9fff]/);
    expect(container.textContent).not.toMatch(/\b(?:SMTP|TLS)\b/i);

    fireEvent.click(screen.getByRole('button', { name: 'Edit sender email' }));
    expect(screen.getByLabelText(copy.settings.security.emailAddressAria)).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: copy.settings.security.emailAdvancedTitle }),
    );
    expect(container.textContent).not.toMatch(/[\u3400-\u9fff]/);
    expect(container.textContent).not.toMatch(/\b(?:SMTP|TLS)\b/i);

    expect(filterSettingsTabs('发件邮箱', 'zh-CN').matchedTabs.has('security')).toBe(true);
    expect(filterSettingsTabs('sender email', 'en-US').matchedTabs.has('security')).toBe(true);
    expect(filterSettingsTabs('自动放行', 'zh-CN').matchedTabs.size).toBe(0);
  });
});

describe('Phase 2 email approval card provenance and taint warnings', () => {
  const emailOffers = [
    {
      offer_id: 'offer_email_always',
      kind: 'email_recipient' as const,
      title_zh: '以后发给 friend@example.com',
      title_en: 'Send to friend@example.com from now on',
      description_zh: '以后把整理好的内容发给 friend@example.com 时不再问我；发给其他人仍会先问。',
      description_en:
        'Send prepared content to friend@example.com without asking; other recipients still ask.',
      details_zh: ['收件人：friend@example.com', '随时可在 设置 → 权限与凭据 收回'],
      details_en: ['Recipient: friend@example.com', 'Withdraw anytime in Settings'],
      risk_note_zh: '随时可在 设置 → 权限与凭据 收回',
      risk_note_en: 'Withdraw anytime in Settings',
      grant: {
        kind: 'email_recipient' as const,
        scope: {
          connector: 'email' as const,
          account_id: 'eml_demo',
          recipients: ['friend@example.com'],
        },
        constraints: {},
      },
      expires_at: null,
      max_actions: null,
    },
  ];
  const baseCard = {
    kind: 'approval',
    card_kind: 'approval',
    connector: 'email',
    destination: 'friend@example.com',
    use_case: 'email_send',
    risk_tier: 'medium',
    status: 'pending',
    title: '想把《周报》发给 friend@example.com',
    prompt: '想把《周报》发给 friend@example.com',
    action_summary: '想把《周报》发给 friend@example.com',
    risk_reason: '邮件发出后无法撤回，需要你确认。',
    body_source: 'task_text',
  };
  const makeMessage = (id: string, payload: Record<string, unknown>): MessageRecord => ({
    id,
    thread_id: 'thread_main',
    role: 'card',
    content_json: JSON.stringify({ id, ...baseCard, ...payload }),
    client_mutation_id: null,
    run_id: 'run_email_ui',
    unread: 0,
    created_at: new Date(Date.now() - 1000).toISOString(),
  });

  it('shows the planned email card once with provenance and offers without duplicate scope rows', () => {
    const copy = getCopy('zh-CN');
    const message = makeMessage('msg_email_normal', {
      approval_id: 'apr_email_normal',
      autonomy_offers: emailOffers,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月二十四日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
      />,
    );
    expect(screen.getAllByText('想把《周报》发给 friend@example.com')).toHaveLength(1);
    expect(screen.queryByTestId('approval-action-summary')).toBeNull();
    expect(screen.getByTestId('approval-content-source').textContent).toBe(
      '内容来自：这个任务里整理好的文本',
    );
    expect(screen.queryByTestId('approval-taint-warning')).toBeNull();
    const toggle = screen.getByRole('button', { name: '以后这类不用再问我？' });
    fireEvent.click(toggle);
    expect(screen.getByRole('radio', { name: /以后发给 friend@example\.com/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: '只发这一次' })).toBeTruthy();
  });

  it('shows the external-content warning and no long-term offers for a tainted recipient', () => {
    const copy = getCopy('zh-CN');
    const message = makeMessage('msg_email_tainted', {
      approval_id: 'apr_email_tainted',
      destination: 'outside@example.com',
      title: '想把《周报》发给 outside@example.com',
      prompt: '想把《周报》发给 outside@example.com',
      action_summary: '想把《周报》发给 outside@example.com',
      tainted: true,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月二十四日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
      />,
    );
    expect(screen.getAllByText('想把《周报》发给 outside@example.com')).toHaveLength(1);
    expect(screen.getByTestId('approval-taint-warning').textContent).toContain('外部内容');
    expect(screen.queryByRole('button', { name: '以后这类不用再问我？' })).toBeNull();
  });

  it('localizes approval provenance and the external-content warning in English', () => {
    const enCopy = getCopy('en-US');
    const message = makeMessage('msg_email_en', {
      approval_id: 'apr_email_en',
      destination: 'outside@example.com',
      title: 'Send "Weekly" to outside@example.com',
      prompt: 'Send "Weekly" to outside@example.com',
      action_summary: 'Send "Weekly" to outside@example.com',
      risk_reason: 'An email cannot be recalled after it is sent, so please confirm.',
      tainted: true,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={enCopy}
        locale="en-US"
        timezone="Asia/Shanghai"
        chapterDate="December 24"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
      />,
    );
    expect(screen.getByTestId('approval-content-source').textContent).toBe(
      'Content from: text prepared in this task',
    );
    expect(screen.getByTestId('approval-taint-warning').textContent).toContain('external content');
    expect(screen.queryByText(/内容来自|外部内容/)).toBeNull();
    expect(screen.queryByRole('button', { name: enCopy.chat.approvalOfferToggle })).toBeNull();
  });

  it('surfaces email provenance and taint warning in the request detail sheet', () => {
    const copy = getCopy('zh-CN');
    const detail: RequestDetailPayload = {
      id: 'apr_email_detail',
      source_kind: 'approval',
      title: '想把《周报》发给 outside@example.com',
      subtitle: '邮件 · outside@example.com',
      status: 'pending',
      thread_id: 'thread_main',
      message_id: 'msg_email_detail',
      expires_at: '2026-12-24T12:15:00.000Z',
      created_at: '2026-12-24T12:00:00.000Z',
      decided_at: null,
      questions: [],
      answers: null,
      action_summary: '想把《周报》发给 outside@example.com',
      risk_reason: '邮件发出后无法撤回，需要你确认。',
      body_source: 'task_text',
      tainted: true,
      approval: {
        id: 'apr_email_detail',
        connector: 'email',
        destination: 'outside@example.com',
        use_case: 'email_send',
        impact_summary: '想把《周报》发给 outside@example.com',
        action_summary: '想把《周报》发给 outside@example.com',
        risk_reason: '邮件发出后无法撤回，需要你确认。',
        body_source: 'task_text',
        tainted: true,
        script_preview: null,
        scope: 'once',
        risk_tier: 'medium',
        status: 'pending',
        expires_at: '2026-12-24T12:15:00.000Z',
        decided_at: null,
        consumed_at: null,
        granted_by_device_id: null,
      },
      proposal: null,
      run: { id: 'run_email_ui', title: '周报', status: 'awaiting_approval' },
      thread: { id: 'thread_main', title: '主线' },
    };
    render(
      <RequestDetailDialog
        open
        detail={detail}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
        nowMs={Date.parse('2026-12-24T12:00:00.000Z')}
      />,
    );
    expect(screen.getByTestId('request-content-source').textContent).toBe(
      '内容来自：这个任务里整理好的文本',
    );
    expect(screen.getByTestId('request-taint-warning').textContent).toContain('外部内容');
  });
});

describe('ADR-0100 dedicated Resend/AgentMail channel & owner binding UI', () => {
  const resendAccount: EmailAccountView = {
    id: 'eml_resend_1',
    provider: 'resend',
    address: 'ailora@mail.example.com',
    display_name: 'Ailora',
    smtp_host: 'api.resend.com',
    smtp_port: 443,
    secure: true,
    username: 'ailora@mail.example.com',
    credential_configured: true,
    inbound_enabled: true,
    webhook_secret_configured: true,
    webhook_url: 'https://ailora.example/api/webhooks/email/eml_resend_1',
    bound_owner_emails: ['owner@example.com'],
    owner_auto_route: true,
    created_at: '2026-12-27T04:00:00.000Z',
    updated_at: '2026-12-27T04:00:00.000Z',
  };

  it('creates a Resend dedicated channel with owner binding & rejects binding own agent address', async () => {
    const copy = getSettingsCopy('zh-CN');
    const onCreateEmailAccount = vi.fn(async () => resendAccount);
    const onNotify = vi.fn();
    render(
      <SecuritySection
        locale="zh-CN"
        emailAccounts={{ vault_unlocked: true, items: [] }}
        onCreateEmailAccount={onCreateEmailAccount}
        onNotify={onNotify}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '添加发件邮箱' }));
    fireEvent.click(screen.getByTestId('email-provider-resend'));
    expect(screen.getByTestId('email-inbound-config')).toBeTruthy();

    const dummyWebhookSecret = ['whsec', btoa('0123456789abcdef0123456789abcdef')].join('_');
    fireEvent.change(screen.getByLabelText('邮箱地址'), {
      target: { value: 'ailora@mail.example.com' },
    });
    fireEvent.change(screen.getByLabelText('显示名'), { target: { value: 'Ailora' } });
    fireEvent.change(screen.getByLabelText('授权码或密码'), { target: { value: 're_key_123456' } });
    fireEvent.change(screen.getByLabelText(copy.settings.security.emailSigningSecretLabelCreate), {
      target: { value: dummyWebhookSecret },
    });

    // Self-binding is refused before submit.
    fireEvent.change(screen.getByLabelText(copy.settings.security.emailBoundOwnersLabel), {
      target: { value: 'ailora@mail.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onNotify).toHaveBeenCalledWith(
      copy.settings.security.emailBoundOwnersSelfError,
      'error',
    );
    expect(onCreateEmailAccount).not.toHaveBeenCalled();

    // Valid bound personal email submits cleanly.
    fireEvent.change(screen.getByLabelText(copy.settings.security.emailBoundOwnersLabel), {
      target: { value: 'owner@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(onCreateEmailAccount).toHaveBeenCalledWith({
        provider: 'resend',
        address: 'ailora@mail.example.com',
        display_name: 'Ailora',
        auth_code: 're_key_123456',
        inbound_enabled: true,
        webhook_secret: dummyWebhookSecret,
        bound_owner_emails: ['owner@example.com'],
        owner_auto_route: true,
      }),
    );
  });

  it('shows full dedicated address, bidirectional badges, zero duplicate inbound list, and zero acronym leaks in EN', () => {
    const { container } = render(
      <SecuritySection
        locale="en-US"
        emailAccounts={{ vault_unlocked: true, items: [resendAccount] }}
        onUpdateEmailAccount={vi.fn(async () => resendAccount)}
        onDeleteEmailAccount={vi.fn(async () => undefined)}
        onTestEmailAccount={vi.fn(async () => ({ ok: true, message: 'ok' }))}
        onNotify={vi.fn()}
      />,
    );

    expect(container.textContent).toContain('ailora@mail.example.com');
    expect(container.textContent).toContain('Resend');
    expect(container.textContent).toContain('Send & receive');
    expect(container.textContent).not.toMatch(/[\u3400-\u9fff]/);
    expect(container.textContent).not.toMatch(/\b(?:SMTP|TLS)\b/i);
    // ADR-0110: Recent incoming mail belongs exclusively in top-capsule Mailbox, never duplicated in Settings.
    expect(screen.queryByRole('button', { name: /Recent incoming mail/i })).toBeNull();
    expect(screen.queryByTestId('email-inbound-history')).toBeNull();
  });

  it('resets stale API host/port and hides saved signing-secret hint when switching providers in edit mode', () => {
    const copy = getSettingsCopy('zh-CN');
    render(
      <SecuritySection
        locale="zh-CN"
        emailAccounts={{ vault_unlocked: true, items: [resendAccount] }}
        onUpdateEmailAccount={vi.fn(async () => resendAccount)}
        onDeleteEmailAccount={vi.fn(async () => undefined)}
        onTestEmailAccount={vi.fn(async () => ({ ok: true, message: 'ok' }))}
        onNotify={vi.fn()}
      />,
    );

    // Open edit mode on saved Resend account with configured webhook signing secret.
    fireEvent.click(screen.getByRole('button', { name: copy.settings.security.emailEditAria }));
    expect(screen.getByText(copy.settings.security.emailSigningSecretSavedHint)).toBeTruthy();

    // Switching to AgentMail hides the saved signing-secret hint because provider changed.
    fireEvent.click(screen.getByTestId('email-provider-agentmail'));
    expect(screen.queryByText(copy.settings.security.emailSigningSecretSavedHint)).toBeNull();

    // Switching back to Resend restores the hint while address still matches, then hides it on address change.
    fireEvent.click(screen.getByTestId('email-provider-resend'));
    expect(screen.getByText(copy.settings.security.emailSigningSecretSavedHint)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('邮箱地址'), {
      target: { value: 'other@mail.example.com' },
    });
    expect(screen.queryByText(copy.settings.security.emailSigningSecretSavedHint)).toBeNull();

    // Switching to SMTP clears api.resend.com / 443 and re-enables SMTP preset auto-fill.
    fireEvent.click(screen.getByTestId('email-provider-smtp'));
    fireEvent.change(screen.getByLabelText('邮箱地址'), {
      target: { value: 'user@relay.example.com' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: copy.settings.security.emailAdvancedTitle }),
    );
    expect(
      (screen.getByLabelText(copy.settings.security.emailHostAria) as HTMLInputElement).value,
    ).toBe('smtp.relay.example.com');
    expect(
      (screen.getByLabelText(copy.settings.security.emailPortAria) as HTMLInputElement).value,
    ).toBe('465');
  });

  it('renders MailboxWorkspace onboarding hero, Inbox/Sent list-detail, and branch handoff actions (ADR-0101)', async () => {
    const copy = getCopy('zh-CN');
    const onSetupInChat = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenThread = vi.fn();
    const onOpenInboundBranch = vi.fn(async () => undefined);
    const onDeleteEmails = vi.fn(async () => undefined);
    const onRefresh = vi.fn(async () => undefined);

    // 1. Unconfigured zero-account state surfaces Chat-First setup CTA.
    const { rerender } = render(
      <MailboxWorkspace
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        mailbox={{
          vault_unlocked: true,
          accounts: [],
          inbound: [],
          outbound: [],
          summary: {
            active_address: null,
            inbound_count: 0,
            outbound_count: 0,
            unhandled_count: 0,
          },
        }}
        loading={false}
        error={false}
        onRefresh={onRefresh}
        onOpenSettings={onOpenSettings}
        onSetupInChat={onSetupInChat}
        onOpenThread={onOpenThread}
        onOpenInboundBranch={onOpenInboundBranch}
      />,
    );
    expect(screen.getByTestId('mailbox-empty-onboarding')).toBeTruthy();
    // Unconfigured onboarding card renders only one Email settings trigger (zero duplicate header button).
    expect(screen.getAllByRole('button', { name: copy.mailbox.openSettingsBtn })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: copy.mailbox.setupInChatBtn }));
    expect(onSetupInChat).toHaveBeenCalledTimes(1);

    // Load failure with mailbox=null MUST show honest load error only (never false unconfigured onboarding).
    rerender(
      <MailboxWorkspace
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        mailbox={null}
        loading={false}
        error={true}
        onRefresh={onRefresh}
        onOpenSettings={onOpenSettings}
        onSetupInChat={onSetupInChat}
        onOpenThread={onOpenThread}
        onOpenInboundBranch={onOpenInboundBranch}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain(copy.mailbox.loadError);
    expect(screen.queryByTestId('mailbox-empty-onboarding')).toBeNull();

    // 2. Populated Mailbox renders active address, Inbox rows, Sent tab, and branch open/start actions.
    rerender(
      <MailboxWorkspace
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        mailbox={{
          vault_unlocked: true,
          accounts: [
            {
              id: 'eml_mb_1',
              provider: 'resend',
              address: 'era@mail.example.com',
              display_name: 'Ailora 专属信箱',
              smtp_host: 'api.resend.com',
              smtp_port: 443,
              secure: true,
              username: 'era@mail.example.com',
              credential_configured: true,
              inbound_enabled: true,
              webhook_secret_configured: true,
              webhook_url: 'https://desk.example.com/api/webhooks/email/eml_mb_1',
              bound_owner_emails: ['owner@example.com'],
              owner_auto_route: true,
              created_at: '2026-12-27T00:00:00.000Z',
              updated_at: '2026-12-27T00:00:00.000Z',
            },
          ],
          inbound: [
            {
              id: 'inb_1',
              account_id: 'eml_mb_1',
              provider: 'resend',
              from_address: 'owner@example.com',
              to_addresses: ['era@mail.example.com'],
              subject: '月度账单核对',
              snippet: '帮我看看这个月的费用明细。',
              body_text:
                '帮我看看这个月的费用明细，重点标出变动项。\n\nFrom: billing@vendor.example\nTotal: $12.00',
              forwarded_excerpt: 'From: billing@vendor.example\nTotal: $12.00',
              attachments: [{ filename: 'bill.pdf', content_type: 'application/pdf', size: 2048 }],
              auth_spf: 'pass',
              auth_dkim: 'pass',
              auth_dmarc: 'pass',
              sender_trust: 'owner_verified',
              disposition: 'routed_branch',
              routed_thread_id: 'thr_mail_1',
              routed_message_id: 'msg_1',
              received_at: '2026-12-27T01:00:00.000Z',
              created_at: '2026-12-27T01:00:00.000Z',
            },
            {
              id: 'inb_2',
              account_id: 'eml_mb_1',
              provider: 'resend',
              from_address: 'guest@outside.example',
              to_addresses: ['era@mail.example.com'],
              subject: '合作咨询',
              snippet: '外部来信待查看。',
              body_text: '您好，想咨询合作事宜。',
              auth_spf: 'pass',
              auth_dkim: 'pass',
              auth_dmarc: 'pass',
              sender_trust: 'external_untrusted',
              disposition: 'digest_only',
              routed_thread_id: null,
              routed_message_id: null,
              received_at: '2026-12-27T00:30:00.000Z',
              created_at: '2026-12-27T00:30:00.000Z',
            },
          ],
          outbound: [
            {
              id: 'out_1',
              account_id: 'eml_mb_1',
              provider: 'resend',
              provider_message_id: 're_out_1',
              from_address: 'era@mail.example.com',
              to_addresses: ['owner@example.com'],
              cc_addresses: [],
              bcc_addresses: [],
              subject: 'Re: 月度账单核对',
              body_preview: '已经核对完毕，没有异常扣费。',
              thread_id: 'thr_mail_1',
              run_id: null,
              in_reply_to: null,
              sent_at: '2026-12-27T01:05:00.000Z',
              created_at: '2026-12-27T01:05:00.000Z',
            },
          ],
          summary: {
            active_address: 'era@mail.example.com',
            inbound_count: 2,
            outbound_count: 1,
            unhandled_count: 1,
          },
        }}
        loading={false}
        error={false}
        onRefresh={onRefresh}
        onOpenSettings={onOpenSettings}
        onSetupInChat={onSetupInChat}
        onOpenThread={onOpenThread}
        onOpenInboundBranch={onOpenInboundBranch}
        onDeleteEmails={onDeleteEmails}
      />,
    );

    expect(screen.getByTestId('mailbox-active-address').textContent).toBe('era@mail.example.com');
    // Forwarded excerpt embedded inside body_text is rendered once (not duplicated).
    expect(screen.getAllByText(/Total: \$12\.00/).length).toBe(1);
    const branchBtn = screen.getByTestId('mailbox-branch-action');
    expect(branchBtn.style.color).toBe('var(--ailora-accent-seal-ink)');
    fireEvent.click(branchBtn);
    expect(onOpenThread).toHaveBeenCalledWith('thr_mail_1');

    // ADR-0110: Single-email inline delete confirmation in reading pane.
    fireEvent.click(screen.getByTestId('mailbox-delete-one'));
    fireEvent.click(screen.getByTestId('mailbox-delete-confirm'));
    await waitFor(() => {
      expect(onDeleteEmails).toHaveBeenCalledWith('inbound', ['inb_1']);
    });

    // ADR-0110: Progressive-disclosure batch manage mode (select all + confirmed batch delete).
    onDeleteEmails.mockClear();
    fireEvent.click(screen.getByTestId('mailbox-manage-toggle'));
    expect(screen.getByTestId('mailbox-manage-bar')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: copy.mailbox.selectAllBtn }));
    fireEvent.click(screen.getByTestId('mailbox-bulk-delete-btn'));
    fireEvent.click(screen.getByTestId('mailbox-bulk-delete-confirm'));
    await waitFor(() => {
      expect(onDeleteEmails).toHaveBeenCalledWith('inbound', ['inb_1', 'inb_2']);
    });
    // Deleting all items in the tab exits manage mode cleanly automatically.
    await waitFor(() => {
      expect(screen.queryByTestId('mailbox-manage-bar')).toBeNull();
    });

    // Clicking unrouted external email switches detail (mobile detail open), hands off to a fresh branch,
    // and deleting that currently viewed email cleanly returns mobile detail view back to list.
    const rows = screen.getAllByTestId('mailbox-inbound-row');
    fireEvent.click(rows[1]!);
    expect(screen.getByTestId('mailbox-detail').className).toContain('block');
    fireEvent.click(screen.getByTestId('mailbox-branch-action'));
    expect(onOpenInboundBranch).toHaveBeenCalledWith('inb_2');
    onDeleteEmails.mockClear();
    fireEvent.click(screen.getByTestId('mailbox-delete-one'));
    fireEvent.click(screen.getByTestId('mailbox-delete-confirm'));
    await waitFor(() => {
      expect(onDeleteEmails).toHaveBeenCalledWith('inbound', ['inb_2']);
      expect(screen.getByTestId('mailbox-detail').className).toContain('hidden lg:block');
    });

    // Switching to Sent tab via keyboard ArrowRight shows sent reply, source-thread jump, and delete.
    const inboxTab = screen.getByRole('tab', { name: /收件箱/ });
    const sentTab = screen.getByRole('tab', { name: /已发送/ });
    inboxTab.focus();
    fireEvent.keyDown(inboxTab, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(sentTab);
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(sentTab.id);
    expect(screen.getByTestId('mailbox-outbound-row')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: copy.mailbox.openSourceThreadBtn }));
    expect(onOpenThread).toHaveBeenLastCalledWith('thr_mail_1');
    onDeleteEmails.mockClear();
    fireEvent.click(screen.getByTestId('mailbox-delete-one'));
    fireEvent.click(screen.getByTestId('mailbox-delete-confirm'));
    await waitFor(() => {
      expect(onDeleteEmails).toHaveBeenCalledWith('outbound', ['out_1']);
    });
  });
});
