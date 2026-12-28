import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCopy } from '../lib/i18n.js';
import { ailoraApi } from '../lib/api.js';
import { ChatStream } from '../components/ChatStream.js';
import { RequestDetailDialog } from '../components/RequestDetailDialog.js';
import type {
  HostAgentInstallJobRecord,
  HostAgentLoginSessionRecord,
  MessageRecord,
} from '../lib/types.js';

function makeCardMessage(id: string, payload: Record<string, unknown>): MessageRecord {
  return {
    id,
    thread_id: 'thread_main',
    role: 'card',
    content_json: JSON.stringify(payload),
    client_mutation_id: null,
    run_id: null,
    unread: 0,
    created_at: '2026-12-27T04:00:00.000Z',
  };
}

function mockRunnerDevicesPayload() {
  return {
    runner_enabled: true,
    protocol_version: '1.0',
    public_origin: 'https://ailora.example',
    allow_insecure_loopback: true,
    local_host: {
      enabled: false,
      running: false,
      online: false,
      device_id: null,
      display_name: null,
      workspaces: [],
      default_workspace: '/data/external-workspaces/default',
      profile_ids: [],
      last_error: null,
      started_at: null,
    },
    items: [],
    external_profiles: [],
  };
}

describe('ADR-0103: Chat-first conversational setup slip cards', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    cleanup();
  });

  it('keeps English setup card copy strictly ASCII and localized', () => {
    const en = getCopy('en-US').chat;
    const bundle = [
      en.answerValueLabels.configured,
      en.answerValueLabels.dismissed,
      en.setupEmailEyebrow,
      en.setupEmailDefaultTitle,
      en.setupEmailProviderAria,
      en.setupEmailProviderResend,
      en.setupEmailProviderAgentmail,
      en.setupEmailProviderSmtp,
      en.setupEmailAddressLabel,
      en.setupEmailAddressPlaceholder,
      en.setupEmailDisplayNameLabel,
      en.setupEmailDisplayNamePlaceholder,
      en.setupEmailOwnersLabel,
      en.setupEmailOwnersPlaceholder,
      en.setupEmailOwnersHint,
      en.setupEmailInboundToggle,
      en.setupEmailApiKeyLabel,
      en.setupEmailApiKeyPlaceholder,
      en.setupEmailSmtpPassLabel,
      en.setupEmailSmtpPassPlaceholder,
      en.setupEmailWebhookSecretLabel,
      en.setupEmailWebhookSecretPlaceholder,
      en.setupEmailSecretNote,
      en.setupEmailVaultLockedHint,
      en.setupEmailSaveBtn,
      en.setupEmailSavingBtn,
      en.setupEmailSavedTitle,
      en.setupEmailWebhookUrlLabel,
      en.setupEmailWebhookHint,
      en.setupEmailWebhookSecretSaveBtn,
      en.setupEmailWebhookSecretSavingBtn,
      en.setupEmailWebhookSecretSavedHint,
      en.setupEmailCopyBtn,
      en.setupEmailCopiedBtn,
      en.setupEmailTestBtn,
      en.setupEmailTestingBtn,
      en.setupEmailTestOk,
      en.setupEmailTestFail,
      en.setupDoneBtn,
      en.setupDismissBtn,
      en.setupExternalAgentEyebrow,
      en.setupExternalAgentDefaultTitle,
      en.setupExternalAgentLoading,
      en.setupExternalAgentLoadError,
      en.setupExternalAgentDisabled,
      en.setupExternalAgentRescanBtn,
      en.setupExternalAgentShowAllBtn,
      en.setupExternalAgentHideAllBtn,
      en.setupExternalAgentOnlineHint,
    ].join(' ');
    expect(bundle).toContain('In-chat setup');
    expect(bundle).toContain('Configured');
    expect(bundle).toContain('Dismissed');
    expect(en.setupEmailProviderResend).toBe('Resend');
    expect(en.setupEmailProviderSmtp).toBe('SMTP');
    expect(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(bundle)).toBe(false);
  });

  it('renders EmailSetupSlipCard with prefill, posts secrets directly to API, tests connection, uses 44px close button completing after save, and surfaces resolve errors', async () => {
    vi.spyOn(ailoraApi, 'listEmailAccounts').mockResolvedValue({
      vault_unlocked: true,
      items: [],
    });
    const createSpy = vi.spyOn(ailoraApi, 'createEmailAccount').mockResolvedValue({
      item: {
        id: 'eml_test_1',
        provider: 'resend',
        address: 'assistant@example.com',
        display_name: 'Ailora',
        smtp_host: '',
        smtp_port: 465,
        secure: true,
        username: '',
        credential_configured: true,
        inbound_enabled: true,
        webhook_secret_configured: false,
        webhook_url: 'https://ailora.example/api/webhooks/email/eml_test_1',
        bound_owner_emails: ['owner@example.com'],
        owner_auto_route: true,
        created_at: '2026-12-27T04:00:00.000Z',
        updated_at: '2026-12-27T04:00:00.000Z',
      },
    });
    const testSpy = vi.spyOn(ailoraApi, 'testEmailAccount').mockResolvedValue({
      ok: true,
      message: 'Connection ok',
    });
    const onResolveSetupCard = vi
      .fn<
        (
          messageId: string,
          cardId: string,
          decision: 'complete' | 'dismiss',
          summaryLabel?: string,
        ) => Promise<void>
      >()
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce(undefined);
    const onSetupStateChanged = vi.fn(async () => undefined);

    const emailCardMsg = makeCardMessage('msg_email_setup_1', {
      id: 'msg_email_setup_1',
      card_id: 'crd_email_1',
      kind: 'email_setup',
      card_kind: 'email_setup',
      title: '配置专属邮箱',
      prompt: '基础信息已预填，请输入加密密钥完成保存。',
      setup_email: {
        provider: 'resend',
        address: 'assistant@example.com',
        display_name: 'Ailora',
        bound_owner_emails: ['owner@example.com'],
        inbound_enabled: true,
      },
      status: 'pending',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });

    render(
      <ChatStream
        threadId="thread_main"
        messages={[emailCardMsg]}
        streamingText=""
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="2026年12月27日"
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
        onResolveSetupCard={onResolveSetupCard}
        onSetupStateChanged={onSetupStateChanged}
      />,
    );

    const form = await screen.findByTestId('email-setup-card-form');
    const addrInput = within(form).getByLabelText('专属邮箱地址') as HTMLInputElement;
    expect(addrInput.value).toBe('assistant@example.com');
    const keyInput = within(form).getByLabelText('服务 API 密钥') as HTMLInputElement;
    expect(keyInput.type).toBe('password');

    fireEvent.change(keyInput, { target: { value: 're_test_secret_12345' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并配置' }));

    await vi.waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'resend',
        address: 'assistant@example.com',
        display_name: 'Ailora',
        auth_code: 're_test_secret_12345',
        inbound_enabled: true,
        bound_owner_emails: ['owner@example.com'],
      }),
    );
    expect(onSetupStateChanged).toHaveBeenCalledWith('email');

    // Step 2: shows webhook URL + tests connection by account_id
    const successPane = await screen.findByTestId('email-setup-card-success');
    expect(
      within(successPane).getByText('https://ailora.example/api/webhooks/email/eml_test_1'),
    ).toBeTruthy();
    fireEvent.click(within(successPane).getByRole('button', { name: '测试连通' }));
    await vi.waitFor(() => expect(testSpy).toHaveBeenCalledWith({ account_id: 'eml_test_1' }));
    expect(await within(successPane).findByText(/连通正常/)).toBeTruthy();

    // First resolve attempt fails -> error is visibly rendered in L1 alert
    const footerEl = document.querySelector('.slip-card-footer') as HTMLElement;
    fireEvent.click(within(footerEl).getByRole('button', { name: '完成并收起' }));
    await vi.waitFor(() => expect(onResolveSetupCard).toHaveBeenCalledTimes(1));
    expect(await within(successPane).findByRole('alert')).toBeTruthy();

    // Post-save header close button uses 44px icon-btn slip-card-close and calls onComplete (NOT onDismiss)
    const closeBtn = document.querySelector('.icon-btn.slip-card-close') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();
    fireEvent.click(closeBtn);
    await vi.waitFor(() =>
      expect(onResolveSetupCard).toHaveBeenLastCalledWith(
        'msg_email_setup_1',
        'crd_email_1',
        'complete',
        'assistant@example.com',
      ),
    );
  });

  it('guards install double-submit, handles synchronous terminal install, blocks unsafe auth URLs, prevents cancel-vs-poll resurrection, and renders resolve errors', async () => {
    vi.spyOn(ailoraApi, 'listRunnerDevices').mockResolvedValue(mockRunnerDevicesPayload());
    const detectSpy = vi.spyOn(ailoraApi, 'detectHostExternalAgents').mockResolvedValue({
      detected_at: '2026-12-27T04:00:00.000Z',
      items: [
        {
          id: 'codex',
          display_name: 'Codex CLI',
          status: 'not_installed',
          acp_command: null,
          acp_args: [],
          base_command: 'codex',
          base_installed: false,
          version: null,
          install_command: 'npm install -g @openai/codex',
          bridge_install_command: 'npm install -g @zed-industries/codex-acp',
          login_command: 'codex login --device-auth',
          auto_installable: true,
          managed_install: false,
          login_modes: ['device_code', 'api_key'],
          auth_status: 'unknown',
          credential_env_options: [{ env_var: 'OPENAI_API_KEY', label: 'OpenAI API Key' }],
          capabilities: ['code'],
          tool_families: ['files'],
        },
        {
          id: 'agy',
          display_name: 'AGY CLI',
          status: 'ready',
          acp_command: 'agy',
          acp_args: ['acp'],
          base_command: 'agy',
          base_installed: true,
          version: '1.5.2',
          install_command: 'agy --version',
          bridge_install_command: null,
          login_command: 'agy login --no-browser',
          auto_installable: false,
          managed_install: false,
          login_modes: ['device_code', 'api_key'],
          auth_status: 'signed_out',
          credential_env_options: [{ env_var: 'GEMINI_API_KEY', label: 'Gemini API Key' }],
          capabilities: ['code'],
          tool_families: ['files'],
        },
      ],
    });

    let resolveInstall!: (v: { job: HostAgentInstallJobRecord }) => void;
    const installSpy = vi.spyOn(ailoraApi, 'installHostAgent').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInstall = resolve;
        }),
    );

    const startLoginSpy = vi
      .spyOn(ailoraApi, 'startHostAgentLogin')
      .mockResolvedValueOnce({
        session: {
          session_id: 'lgn_unsafe_1',
          agent_id: 'agy',
          mode: 'device_code',
          status: 'awaiting_browser',
          auth_url: 'javascript:alert(1)',
          user_code: 'ABCD-1234',
          message: null,
          started_at: '2026-12-27T04:00:00.000Z',
          finished_at: null,
          expires_at: '2026-12-27T04:15:00.000Z',
        },
      })
      .mockRejectedValueOnce(new Error('Agent login start failed'));
    let resolvePoll!: (v: { session: HostAgentLoginSessionRecord | null }) => void;
    vi.spyOn(ailoraApi, 'getHostAgentLoginStatus').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePoll = resolve;
        }),
    );
    const cancelLoginSpy = vi.spyOn(ailoraApi, 'cancelHostAgentLogin').mockResolvedValue({
      ok: true,
      session: null,
    });

    const onResolveSetupCard = vi.fn().mockRejectedValueOnce(new Error('Resolve failed 409'));
    const onSetupStateChanged = vi.fn(async () => undefined);

    const agentCardMsg = makeCardMessage('msg_agent_setup_1', {
      id: 'msg_agent_setup_1',
      card_id: 'crd_agent_1',
      kind: 'external_agent_setup',
      card_kind: 'external_agent_setup',
      title: '安装并接入 Codex',
      prompt: '可以直接在这里安装 Codex 并启用本机代理。',
      setup_external_agent: { agent_id: 'codex' },
      status: 'pending',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });

    render(
      <ChatStream
        threadId="thread_main"
        messages={[agentCardMsg]}
        streamingText=""
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="2026年12月27日"
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
        onResolveSetupCard={onResolveSetupCard}
        onSetupStateChanged={onSetupStateChanged}
      />,
    );

    // 1. Focused Codex row renders first; AGY hidden until expanded
    const codexRow = await screen.findByTestId('setup-agent-row-codex');
    expect(screen.queryByTestId('setup-agent-row-agy')).toBeNull();

    // 2. Install button locks while request is in-flight (no double-submit)
    fireEvent.click(within(codexRow).getByRole('button', { name: '一键安装' }));
    fireEvent.click(within(codexRow).getByRole('button', { name: '确认安装' }));
    expect(installSpy).toHaveBeenCalledTimes(1);
    const installBtnDuringFlight = within(codexRow).getByRole('button', {
      name: /正在安装|一键安装/,
    }) as HTMLButtonElement;
    expect(installBtnDuringFlight.disabled).toBe(true);

    // Synchronous terminal `completed` install immediately triggers refreshLiveState + onStateChanged
    const detectCallsBefore = detectSpy.mock.calls.length;
    resolveInstall({
      job: {
        job_id: 'inst_sync_done',
        agent_id: 'codex',
        status: 'completed',
        packages: ['@openai/codex'],
        started_at: '2026-12-27T04:00:00.000Z',
        finished_at: '2026-12-27T04:00:01.000Z',
        error_code: null,
        error_message: null,
        log_tail: 'done',
      },
    });
    await vi.waitFor(() => expect(onSetupStateChanged).toHaveBeenCalledWith('external_agent'));
    await vi.waitFor(() => expect(detectSpy.mock.calls.length).toBeGreaterThan(detectCallsBefore));

    // 3. Expand all agents to test AGY login drawer: unsafe javascript: auth URL is blocked
    fireEvent.click(screen.getByRole('button', { name: '查看全部代码代理' }));
    const agyRow = await screen.findByTestId('setup-agent-row-agy');
    fireEvent.click(within(agyRow).getByRole('button', { name: '应用内登录' }));
    const drawer = await within(agyRow).findByTestId('setup-agent-login-drawer');

    // Type draft secret in api_key mode, close drawer, reopen -> draft must be cleared
    fireEvent.click(within(drawer).getByRole('button', { name: '密钥 / 令牌' }));
    const keyInput = within(drawer).getByPlaceholderText(/密钥|令牌/i) as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: 'sk-draft-should-clear' } });
    fireEvent.click(within(agyRow).getByRole('button', { name: '收起' }));
    fireEvent.click(within(agyRow).getByRole('button', { name: '应用内登录' }));
    const reopenedDrawer = await within(agyRow).findByTestId('setup-agent-login-drawer');
    const clearedInput = within(reopenedDrawer).getByPlaceholderText(
      /密钥|令牌/i,
    ) as HTMLInputElement;
    expect(clearedInput.value).toBe('');

    // Switch to device_code mode and start login -> unsafe javascript: URL MUST NOT render an anchor
    fireEvent.click(within(reopenedDrawer).getByRole('button', { name: '设备码登录' }));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    fireEvent.click(within(reopenedDrawer).getByRole('button', { name: '获取登录链接' }));
    await vi.waitFor(() => expect(startLoginSpy).toHaveBeenCalledTimes(1));
    expect(await within(reopenedDrawer).findByText('ABCD-1234')).toBeTruthy();
    expect(reopenedDrawer.querySelector('a')).toBeNull();

    // Advance timer to start an in-flight poll, then cancel BEFORE poll settles -> stale poll must NOT resurrect session
    await vi.advanceTimersByTimeAsync(2100);
    fireEvent.click(within(reopenedDrawer).getByRole('button', { name: '取消' }));
    expect(cancelLoginSpy).toHaveBeenCalledWith('agy', 'lgn_unsafe_1');
    expect(within(reopenedDrawer).queryByText('ABCD-1234')).toBeNull();

    resolvePoll({
      session: {
        session_id: 'lgn_unsafe_1',
        agent_id: 'agy',
        mode: 'device_code',
        status: 'awaiting_browser',
        auth_url: 'https://example.com/auth',
        user_code: 'ABCD-1234',
        message: null,
        started_at: '2026-12-27T04:00:00.000Z',
        finished_at: null,
        expires_at: '2026-12-27T04:15:00.000Z',
      },
    });
    vi.useRealTimers();
    await Promise.resolve();
    await Promise.resolve();
    expect(within(reopenedDrawer).queryByText('ABCD-1234')).toBeNull();

    // Wait for cancel to finish and verify start button re-enables cleanly without flashing "正在获取…"
    const startBtn = (await within(reopenedDrawer).findByRole('button', {
      name: '获取登录链接',
    })) as HTMLButtonElement;
    await vi.waitFor(() => expect(startBtn.disabled).toBe(false));

    // Failed agent login start renders alert inside the agent row, NOT inside Same-Host bar
    fireEvent.click(startBtn);
    expect(await within(agyRow).findByRole('alert')).toBeTruthy();
    const localBar = screen.getByTestId('setup-card-local-host-bar');
    expect(within(localBar).queryByRole('alert')).toBeNull();

    // 4. Resolution failure renders visibly in L1 alert
    fireEvent.click(screen.getByRole('button', { name: '完成并收起' }));
    const cardRoot = screen.getByTestId('external-agent-setup-card');
    expect(await within(cardRoot).findByRole('alert')).toBeTruthy();
  });

  it('renders localized fallback heading and aria-label in RequestDetailDialog for untitled setup cards', () => {
    const enCopy = getCopy('en-US');
    render(
      <RequestDetailDialog
        open
        loading={false}
        detail={{
          id: 'msg_untitled_email_1',
          card_id: 'crd_untitled_email_1',
          source_kind: 'card',
          card_kind: 'email_setup',
          title: '',
          subtitle: '',
          status: 'answered',
          thread_id: 'thread_main',
          message_id: 'msg_untitled_email_1',
          expires_at: null,
          created_at: '2026-12-27T04:00:00.000Z',
          decided_at: '2026-12-27T04:05:00.000Z',
          questions: [],
          answers: null,
          selected_value: 'configured',
          selected_label: 'assistant@example.com',
          approval: null,
          proposal: null,
          run: null,
          thread: null,
        }}
        copy={enCopy}
        locale="en-US"
        timezone="UTC"
        onClose={vi.fn()}
      />,
    );
    const dialog = document.querySelector('dialog.ailora-dialog-request') as HTMLDialogElement;
    expect(dialog.getAttribute('aria-label')).toBe(enCopy.chat.setupEmailDefaultTitle);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(
      enCopy.chat.setupEmailDefaultTitle,
    );
  });

  it('ADR-0111: EmailSetupSlipCard supports inline post-save webhook secret update and displays test failure detail', async () => {
    vi.spyOn(ailoraApi, 'listEmailAccounts').mockResolvedValue({
      vault_unlocked: true,
      items: [],
    });
    const createdItem = {
      id: 'eml_post_whsec_1',
      provider: 'agentmail' as const,
      address: 'ailoracake@agentmail.to',
      display_name: 'Ailora',
      smtp_host: '',
      smtp_port: 465,
      secure: true,
      username: '',
      credential_configured: true,
      inbound_enabled: true,
      webhook_secret_configured: false,
      webhook_url: 'https://ailora.example/api/webhooks/email/eml_post_whsec_1',
      bound_owner_emails: ['owner@example.com'],
      owner_auto_route: true,
      created_at: '2026-12-29T00:00:00.000Z',
      updated_at: '2026-12-29T00:00:00.000Z',
    };
    vi.spyOn(ailoraApi, 'createEmailAccount').mockResolvedValue({ item: createdItem });
    const updateSpy = vi.spyOn(ailoraApi, 'updateEmailAccount').mockResolvedValue({
      item: { ...createdItem, webhook_secret_configured: true },
    });
    vi.spyOn(ailoraApi, 'testEmailAccount').mockResolvedValue({
      ok: false,
      message: 'AgentMail API returned 401 Invalid API key',
    });

    const msg = makeCardMessage('msg_post_whsec_1', {
      id: 'msg_post_whsec_1',
      card_id: 'crd_post_whsec_1',
      kind: 'email_setup',
      card_kind: 'email_setup',
      status: 'pending',
      title: '给 Ailora 配一个专属信箱',
      setup_email: {
        provider: 'agentmail',
        address: 'ailoracake@agentmail.to',
        display_name: 'Ailora',
        inbound_enabled: true,
      },
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    render(
      <ChatStream
        threadId="thread_main"
        messages={[msg]}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="2026年12月29日"
        copy={getCopy('zh-CN')}
        streamingText=""
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
        onResolveSetupCard={vi.fn().mockResolvedValue(undefined)}
        onSetupStateChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const apiKeyInput = await screen.findByPlaceholderText('粘贴 API Key（仅加密保存于本机）');
    fireEvent.change(apiKeyInput, { target: { value: 'am_test_key_123' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并配置' }));

    const successView = await screen.findByTestId('email-setup-card-success');
    const whInput = within(successView).getByPlaceholderText('配置完回调地址后可补填签名密钥');
    fireEvent.change(whInput, { target: { value: 'whsec_test_secret_999' } });
    fireEvent.click(within(successView).getByRole('button', { name: '保存签名密钥' }));
    await vi.waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith('eml_post_whsec_1', {
        webhook_secret: 'whsec_test_secret_999',
      }),
    );
    expect(await within(successView).findByText('收信签名密钥已加密保存。')).toBeTruthy();

    fireEvent.click(within(successView).getByRole('button', { name: '测试连通' }));
    const alert = await within(successView).findByRole('alert');
    expect(alert.textContent).toContain('AgentMail API returned 401 Invalid API key');
  });
});
