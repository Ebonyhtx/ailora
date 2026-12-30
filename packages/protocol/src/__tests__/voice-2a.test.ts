import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BUILTIN_VOICE_HOTWORDS,
  DEFAULT_VOICE_CONFIG,
  VOICE_DASHSCOPE_CRED_HANDLE,
  VOICE_POST_CORRECTION_TIMEOUT_MS,
  VOICE_VOLCENGINE_CRED_HANDLE,
  VoiceCloudProviderStatusSchema,
  VoiceConfigPatchSchema,
  VoiceConfigSchema,
  VoiceDashscopeConfigSchema,
  VoiceDashscopeModelSchema,
  VoiceDashscopePatchSchema,
  VoiceErrorCodeSchema,
  VoiceProviderSchema,
  VoiceStatusPayloadSchema,
  VoiceVolcengineConfigSchema,
  VoiceVolcenginePatchSchema,
  extractContextVoiceHotwords,
  shouldAcceptVoiceCorrection,
} from '../voice.js';

describe('ADR-0117: Voice 2A dual-track protocol contracts, guard & dynamic hotwords', () => {
  it('updates timeout, builtin glossary, and provider/model enums safely', () => {
    expect(VOICE_POST_CORRECTION_TIMEOUT_MS).toBe(3_500);
    expect(DEFAULT_VOICE_CONFIG.provider).toBe('local');
    expect(VoiceProviderSchema.options).toEqual(['local', 'volcengine_asr', 'dashscope_asr']);
    expect(VoiceDashscopeModelSchema.options).toEqual([
      'qwen3-asr-flash-realtime',
      'fun-asr-realtime',
    ]);
    for (const term of [
      'CLI',
      'AGY',
      'AGY CLI',
      'Claude Code',
      'Codex CLI',
      'FunASR',
      'DashScope',
      'Volcengine',
      'Seed-ASR',
      'OAuth',
      'Webhook',
      'Vercel',
      'Tailwind',
      'Vitest',
    ]) {
      expect(DEFAULT_BUILTIN_VOICE_HOTWORDS).toContain(term);
    }
    expect(VoiceErrorCodeSchema.options).toContain('VOICE_CLOUD_NOT_CONFIGURED');
    expect(VoiceErrorCodeSchema.options).toContain('VOICE_CLOUD_AUTH_FAILED');
    expect(VoiceErrorCodeSchema.options).toContain('VOICE_CLOUD_UNAVAILABLE');
  });

  it('validates Vault-only cloud config handles and patch/status schemas with backward-compatible defaults', () => {
    // Legacy config payload without provider/cloud fields upgrades cleanly to local default
    const legacyConfig = VoiceConfigSchema.parse({
      enabled: true,
      mirror: 'modelscope',
      idle_unload_minutes: 10,
      post_correction_enabled: true,
      hotwords: [],
      input_mode: 'toggle',
    });
    expect(legacyConfig.provider).toBe('local');
    expect(legacyConfig.cloud_volcengine).toBeUndefined();
    expect(legacyConfig.cloud_dashscope).toBeUndefined();

    // Cloud config requires exact canonical voice cred:// handles (never raw API keys or cross-provider handles)
    expect(
      VoiceVolcengineConfigSchema.safeParse({
        app_id: '123456',
        access_token_cred: VOICE_VOLCENGINE_CRED_HANDLE,
        resource_id: 'volc.seedasr.sauc.duration',
      }).success,
    ).toBe(true);
    expect(
      VoiceVolcengineConfigSchema.safeParse({
        access_token_cred: 'raw-secret-token',
      }).success,
    ).toBe(false);
    expect(
      VoiceVolcengineConfigSchema.safeParse({
        access_token_cred: 'cred://openai',
      }).success,
    ).toBe(false);
    expect(
      VoiceDashscopeConfigSchema.safeParse({
        api_key_cred: VOICE_DASHSCOPE_CRED_HANDLE,
        model: 'fun-asr-realtime',
        workspace_id: 'ws_demo',
      }).success,
    ).toBe(true);
    expect(
      VoiceDashscopeConfigSchema.safeParse({
        api_key_cred: 'sk-plain-not-a-handle',
      }).success,
    ).toBe(false);
    expect(
      VoiceDashscopeConfigSchema.safeParse({
        api_key_cred: 'cred://anthropic',
      }).success,
    ).toBe(false);

    // Patch schemas reject client-supplied *_cred handles (mutations go only via access_token/api_key or clear_secret)
    expect(
      VoiceVolcenginePatchSchema.safeParse({
        access_token_cred: 'cred://openai',
      }).success,
    ).toBe(false);
    expect(
      VoiceVolcenginePatchSchema.safeParse({
        access_token_cred: VOICE_VOLCENGINE_CRED_HANDLE,
      }).success,
    ).toBe(false);
    expect(
      VoiceDashscopePatchSchema.safeParse({
        api_key_cred: 'cred://anthropic',
      }).success,
    ).toBe(false);
    expect(
      VoiceDashscopePatchSchema.safeParse({
        api_key_cred: VOICE_DASHSCOPE_CRED_HANDLE,
      }).success,
    ).toBe(false);

    // Patch schemas accept transient plaintext secrets (sealed server-side into Vault) or clear_secret
    expect(
      VoiceConfigPatchSchema.parse({
        provider: 'volcengine_asr',
        cloud_volcengine: VoiceVolcenginePatchSchema.parse({
          app_id: 'app_01',
          access_token: 'ephemeral-token-value',
          clear_secret: false,
        }),
        cloud_dashscope: VoiceDashscopePatchSchema.parse({
          model: 'qwen3-asr-flash-realtime',
          clear_secret: true,
        }),
      }).provider,
    ).toBe('volcengine_asr');

    // Status schema populates default unconfigured cloud status when omitted (backward compatibility)
    const statusWithoutCloud = VoiceStatusPayloadSchema.parse({
      state: 'ready',
      sidecar_alive: false,
      models_loaded: false,
      active_sessions: 0,
      max_sessions: 2,
      python_available: true,
      sherpa_available: true,
      custom_sidecar_configured: false,
      detail: null,
      config: DEFAULT_VOICE_CONFIG,
      models: [],
      download: {
        active: false,
        bundle_id: null,
        mirror: null,
        percent: 0,
        bytes_downloaded: 0,
        bytes_total: null,
        error: null,
      },
    });
    expect(statusWithoutCloud.cloud).toEqual({
      volcengine_asr: {
        configured: false,
        app_id: null,
        resource_id: 'volc.seedasr.sauc.duration',
      },
      dashscope_asr: {
        configured: false,
        model: 'qwen3-asr-flash-realtime',
        workspace_id: null,
      },
    });

    // Cloud status strictly rejects secret fields
    expect(
      VoiceCloudProviderStatusSchema.safeParse({
        volcengine_asr: {
          configured: true,
          app_id: 'app_01',
          resource_id: 'volc.seedasr.sauc.duration',
          access_token: 'leak',
        },
        dashscope_asr: {
          configured: false,
          model: 'qwen3-asr-flash-realtime',
          workspace_id: null,
        },
      }).success,
    ).toBe(false);
  });

  it('rejects ASCII control, CRLF, and bidi override characters in cloud voice config & patch fields', () => {
    const badValues = ['val\r\nX-Injected: 1', 'val\n', 'val\r', 'val\u0000x', 'val\u202ex'];
    for (const bad of badValues) {
      expect(VoiceVolcengineConfigSchema.safeParse({ app_id: bad }).success).toBe(false);
      expect(VoiceVolcengineConfigSchema.safeParse({ resource_id: bad }).success).toBe(false);
      expect(VoiceVolcengineConfigSchema.safeParse({ cluster: bad }).success).toBe(false);
      expect(VoiceDashscopeConfigSchema.safeParse({ workspace_id: bad }).success).toBe(false);

      expect(VoiceVolcenginePatchSchema.safeParse({ app_id: bad }).success).toBe(false);
      expect(VoiceVolcenginePatchSchema.safeParse({ access_token: bad }).success).toBe(false);
      expect(VoiceVolcenginePatchSchema.safeParse({ resource_id: bad }).success).toBe(false);
      expect(VoiceVolcenginePatchSchema.safeParse({ cluster: bad }).success).toBe(false);
      expect(VoiceDashscopePatchSchema.safeParse({ api_key: bad }).success).toBe(false);
      expect(VoiceDashscopePatchSchema.safeParse({ workspace_id: bad }).success).toBe(false);
    }

    // Trimmed single-line values pass; empty strings remain valid for patch clear semantics only
    expect(VoiceVolcengineConfigSchema.parse({ app_id: '  app-01  ' }).app_id).toBe('app-01');
    expect(VoiceVolcengineConfigSchema.safeParse({ app_id: '' }).success).toBe(false);
    expect(
      VoiceVolcenginePatchSchema.parse({
        app_id: '',
        resource_id: '',
        cluster: '',
        access_token: '  tok-01  ',
      }),
    ).toEqual({
      app_id: '',
      resource_id: '',
      cluster: '',
      access_token: 'tok-01',
    });
    expect(
      VoiceDashscopePatchSchema.parse({
        api_key: '  sk-01  ',
        workspace_id: '',
      }),
    ).toEqual({
      api_key: 'sk-01',
      workspace_id: '',
    });
  });

  it('applies length-adaptive and hotword-aware correction guard while rejecting expansions and replies', () => {
    // Hotword-aware boost accepts short bilingual homophone repair ("反中立的C6I" -> "反重力的CLI")
    expect(
      shouldAcceptVoiceCorrection('反中立的C6I', '反重力的CLI', {
        hotwords: ['CLI', 'AGY CLI'],
      }),
    ).toBe(true);
    // Without hotwords, the same 3/5 (0.60) edit exceeds the 0.52 medium-short ceiling
    expect(shouldAcceptVoiceCorrection('反中立的C6I', '反重力的CLI')).toBe(false);

    // Very short utterance (<= 4 tokens) uses 0.68 adaptive floor
    expect(shouldAcceptVoiceCorrection('开下登', '开下灯')).toBe(true);
    // Numeric 3rd argument remains backward-compatible
    expect(
      shouldAcceptVoiceCorrection(
        '明天上午开会讨论项目进度和方案细节',
        '明天上午开会讨论项目进度和方案细节。',
        0.2,
      ),
    ).toBe(true);
    expect(
      shouldAcceptVoiceCorrection(
        '明天上午开会讨论项目进度和方案细节',
        '后天下午取消会议并且改为邮件通知。',
        0.2,
      ),
    ).toBe(false);

    // Conversational replies, line breaks, and character explosions stay strictly rejected even with hotwords
    expect(
      shouldAcceptVoiceCorrection('反中立的C6I', '好的，我现在帮你打开CLI工具并检查版本信息。', {
        hotwords: ['CLI'],
      }),
    ).toBe(false);
    expect(
      shouldAcceptVoiceCorrection('打开CLI', '第一行CLI\n第二行补充说明', {
        hotwords: ['CLI'],
      }),
    ).toBe(false);
    expect(shouldAcceptVoiceCorrection('今天天气不错', '', { hotwords: ['CLI'] })).toBe(false);
    expect(shouldAcceptVoiceCorrection('测'.repeat(2100), `${'测'.repeat(2099)}试`)).toBe(false);
  });

  it('extracts installedCliNames and appTitles right after companionName and threadTitle while filtering unsafe terms', () => {
    const terms = extractContextVoiceHotwords({
      companionName: '小萝',
      threadTitle: '语音调试',
      installedCliNames: [
        'AGY CLI',
        'Claude Code',
        'Codex CLI',
        'a',
        'TooLongCliNameExceedingTwentyFourChars',
        'AGY  DoubleSpace',
        'run_01j9x8k2m3',
        '<script>bad</script>',
        'user@example.com',
      ],
      appTitles: ['番茄钟', 'Weekly Budget', '主线', 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'],
      recentTexts: ['最近在用 Vite 和 Vitest 调试'],
    });

    expect(terms.slice(0, 7)).toEqual([
      '小萝',
      '语音调试',
      'AGY CLI',
      'Claude Code',
      'Codex CLI',
      '番茄钟',
      'Weekly Budget',
    ]);
    expect(terms).toContain('Vite');
    expect(terms).toContain('Vitest');
    expect(terms).not.toContain('a');
    expect(terms).not.toContain('TooLongCliNameExceedingTwentyFourChars');
    expect(terms).not.toContain('AGY  DoubleSpace');
    expect(terms).not.toContain('run_01j9x8k2m3');
    expect(terms).not.toContain('主线');
    expect(terms.join(' ')).not.toContain('script');
    expect(terms.join(' ')).not.toContain('example.com');
    expect(terms.join(' ')).not.toContain('eyJhbGci');
  });
});
