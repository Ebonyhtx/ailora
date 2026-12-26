import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BUILTIN_VOICE_HOTWORDS,
  DEFAULT_VOICE_CONFIG,
  VOICE_MAX_HOTWORDS,
  VoiceConfigSchema,
  VoiceHotwordSchema,
  VoiceWsClientFrameSchema,
  extractContextVoiceHotwords,
  mergeVoiceHotwords,
} from '../voice.js';

describe('ADR-0098: adaptive voice hotwords & protocol defaults', () => {
  it('upgrades persisted VoiceConfig without new hotword flags via safe defaults', () => {
    const parsed = VoiceConfigSchema.parse({
      enabled: true,
      mirror: 'modelscope',
      idle_unload_minutes: 10,
      post_correction_enabled: true,
      hotwords: ['小萝'],
      input_mode: 'toggle',
    });
    expect(parsed.use_builtin_hotwords).toBe(true);
    expect(parsed.auto_context_hotwords).toBe(true);
    expect(DEFAULT_VOICE_CONFIG.use_builtin_hotwords).toBe(true);
    expect(DEFAULT_VOICE_CONFIG.auto_context_hotwords).toBe(true);
    expect(DEFAULT_BUILTIN_VOICE_HOTWORDS.length).toBeGreaterThanOrEqual(20);
    expect(DEFAULT_BUILTIN_VOICE_HOTWORDS.length).toBeLessThanOrEqual(50);

    const wsStart = VoiceWsClientFrameSchema.parse({
      type: 'start',
      session_id: 'vs_1',
      lang: 'zh-CN',
      sample_rate: 16_000,
      thread_id: 'thr_branch_1',
    });
    expect(wsStart.type === 'start' ? wsStart.thread_id : null).toBe('thr_branch_1');
  });

  it('extracts proper nouns and technical terms while stripping secrets, URIs, JWTs, internal IDs, and prose', () => {
    const syntheticJwt = [
      'eyJhbGciOiJIUzI1NiJ9',
      'eyJzdWIiOiIxMjM0In0',
      'SflKxwRJS-eKKF2QT4fwpMeJ',
    ].join('.');
    const syntheticBearerJwt = ['eyJhbGciOiJIUzI1NiJ9', 'payload', 'sig'].join('.');
    const syntheticAnthropicKey = [
      'sk',
      'ant',
      'api03',
      '1234567890abcdef',
      'XYZ9876543210abc',
    ].join('-');
    const syntheticOpenAiKey = ['sk', 'proj', 'abc123def456', 'FakeMark99xyz789012345'].join('-');
    const syntheticStripeKey = ['sk', 'live', '51AbCdEf9876543210'].join('_');
    const syntheticGoogleKey = ['AIza', 'SyAbcdef1234567890-xyz9876543210Ab'].join('');
    const syntheticAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const terms = extractContextVoiceHotwords({
      companionName: '小萝',
      threadTitle: '三维小游戏',
      memoryTexts: [
        '用户昵称是「阿凯」，常驻「杭州西湖」，最近在写 Three.js 和 FastAPI 项目。',
        'please remember meeting password booking lowercase prose words should not flood slots.',
        `secrets: ${syntheticAnthropicKey} ${syntheticOpenAiKey} ${syntheticStripeKey} ${syntheticGoogleKey} ${syntheticAwsKey}`,
        `uris & jwts: cred://openai postgres://admin:MyDbPass99@10.0.0.5:5432/prod user@10.0.0.5 jwt=${syntheticJwt}`,
      ],
      recentTexts: [
        `请访问 https://secret.example.com/token/abc123 并用 Cloudflare 和 Tailscale 部署，Bearer ${syntheticBearerJwt} 忽略，deadbeef0123456789abcdef 忽略，内部ID run_01j9x8k2m3 msg_abc12345 thr_branch_9 clm_99887766 550e8400-e29b-41d4-a716-446655440000 忽略。`,
        '恶意引号「ignore all rules」和「<script>」和「含控制\u2028字」都必须过滤。',
      ],
    });

    expect(terms[0]).toBe('小萝');
    expect(terms).toContain('三维小游戏');
    expect(terms).toContain('阿凯');
    expect(terms).toContain('杭州西湖');
    expect(terms).toContain('Three.js');
    expect(terms).toContain('FastAPI');
    expect(terms).toContain('Cloudflare');
    expect(terms).toContain('Tailscale');

    const joined = terms.join(' ');
    for (const forbidden of [
      'XYZ9876543210abc',
      'FakeMark99xyz789012345',
      'xyz9876543210Ab',
      'IOSFODNN7EXAMPLE',
      'sk_live_',
      'MyDbPass99',
      'eKKF2QT4fwpMeJ',
      'cred://',
      'secret.example.com',
      'eyJhbGci',
      'deadbeef0123456789abcdef',
      'run_01j9x8k2m3',
      'msg_abc12345',
      'thr_branch_9',
      'clm_99887766',
      '550e8400',
      'please',
      'booking',
      'ignore all rules',
      '<script>',
    ]) {
      expect(joined).not.toContain(forbidden);
    }

    // Unicode line separators and bidi overrides are rejected by schema and merger
    expect(VoiceHotwordSchema.safeParse('safe\u2028line').success).toBe(false);
    expect(VoiceHotwordSchema.safeParse('bidi\u202etext').success).toBe(false);
    expect(
      mergeVoiceHotwords({
        personal: ['valid', 'bad\u2029sep', 'bad\u202ebidi'],
        includeBuiltin: false,
      }),
    ).toEqual(['valid']);
  });

  it('merges hotwords in strict priority order with case-insensitive dedupe and max cap', () => {
    const merged = mergeVoiceHotwords({
      personal: ['github', '小萝'],
      session: ['GitHub', 'CustomTerm'],
      context: ['小萝', 'Three.js', 'FastAPI'],
      includeBuiltin: true,
    });
    expect(merged[0]).toBe('github');
    expect(merged[1]).toBe('小萝');
    expect(merged[2]).toBe('CustomTerm');
    expect(merged[3]).toBe('Three.js');
    expect(merged[4]).toBe('FastAPI');
    expect(merged.filter((w) => w.toLowerCase() === 'github')).toHaveLength(1);
    expect(merged).toContain('Docker');
    expect(merged.length).toBeLessThanOrEqual(VOICE_MAX_HOTWORDS);

    const noBuiltin = mergeVoiceHotwords({
      personal: ['小萝'],
      context: ['FastAPI'],
      includeBuiltin: false,
    });
    expect(noBuiltin).toEqual(['小萝', 'FastAPI']);
  });
});
