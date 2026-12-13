import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  ApiErrorEnvelopeSchema,
  BoardBridgeEnvelopeSchema,
  CharacterConfigSchema,
  ContentBlockSchema,
  DeliveryIntentSchema,
  InteractionCardPayloadSchema,
  InterruptSpecSchema,
  McpServerRegistrySchema,
  PersonalVaultItemSchema,
  PresenceStateSchema,
  SkillManifestSchema,
  SpawnRunCommandSchema,
  WorkerAdapterKindSchema,
  isApprovalGrantActiveForRequest,
  isValidRunTransition,
  safeJsonParse,
  shouldEscalateIncident,
  shouldSurfaceAttention,
  type ApprovalRecord,
} from '../index.js';

describe('@ailora/protocol errors & safeJsonParse', () => {
  it('creates retryable & non-retryable errors matching ApiErrorEnvelopeSchema', () => {
    const transient = new AiloraError('ERR_LLM_RATE_LIMIT', 'Upstream 429', {
      traceId: 'tr-123',
      details: { provider: 'openai' },
    });
    expect(transient.retryable).toBe(true);
    expect(transient.httpStatus).toBe(429);
    const parsedEnvelope = ApiErrorEnvelopeSchema.parse(transient.toEnvelope());
    expect(parsedEnvelope.error.trace_id).toBe('tr-123');

    const locked = new AiloraError('ERR_VAULT_LOCKED', 'Unlock vault first');
    expect(locked.retryable).toBe(false);
    expect(locked.httpStatus).toBe(423);
  });

  it('blocks __proto__, constructor, and prototype pollution keys at any depth', () => {
    expect(() => safeJsonParse('{"__proto__": {"admin": true}}')).toThrowError(AiloraError);
    expect(() => safeJsonParse('{"nested": [{"constructor": {"x": 1}}]}')).toThrowError(
      AiloraError,
    );
    expect(() => safeJsonParse('{"deep": {"prototype": {}}}')).toThrowError(AiloraError);

    const safe = safeJsonParse<{ ok: boolean }>('{"ok": true}');
    expect(safe.ok).toBe(true);
  });
});

describe('@ailora/protocol runs & interrupts', () => {
  it('enforces valid run transitions and incident circuit breaker', () => {
    expect(isValidRunTransition('queued', 'running')).toBe(true);
    expect(isValidRunTransition('running', 'awaiting_approval')).toBe(true);
    expect(isValidRunTransition('awaiting_approval', 'running')).toBe(true);
    expect(isValidRunTransition('completed', 'running')).toBe(false);
    expect(isValidRunTransition('queued', 'completed')).toBe(false);
    expect(shouldEscalateIncident(2)).toBe(false);
    expect(shouldEscalateIncident(3)).toBe(true);
  });

  it('requires sop_id for sop mode and cred:// handles', () => {
    const valid = SpawnRunCommandSchema.safeParse({
      schema_version: '1.0',
      idempotency_key: 'turn-001',
      trace_id: 'tr-1',
      thread_id: 'th-main',
      session_key: 'ailora:web:user1',
      title: 'Check build status',
      intent: 'Inspect repo workflow',
      acceptance_criteria: ['Report latest CI result'],
      mode: 'react',
      credential_scope: ['cred://github_token'],
      constraints: {
        max_rounds: 6,
        max_cost_usd: 1.5,
        timeout_ms: 60_000,
        durability: 'async',
      },
      input_refs: [],
    });
    expect(valid.success).toBe(true);

    const badSop = SpawnRunCommandSchema.safeParse({
      schema_version: '1.0',
      idempotency_key: 'turn-002',
      trace_id: 'tr-2',
      thread_id: 'th-main',
      session_key: 'ailora:web:user1',
      title: 'SOP without id',
      intent: 'Run missing SOP',
      acceptance_criteria: [],
      mode: 'sop',
      credential_scope: [],
      constraints: {
        max_rounds: 6,
        max_cost_usd: 1.5,
        timeout_ms: 60_000,
        durability: 'async',
      },
      input_refs: [],
    });
    expect(badSop.success).toBe(false);
  });

  it('restricts high-risk interrupts strictly to ["once"] scope', () => {
    const invalidHighRisk = InterruptSpecSchema.safeParse({
      awaiting: 'approval',
      expires_at: '2026-12-12T12:00:00Z',
      approval_request: {
        connector: 'stripe',
        destination: 'checkout.example.com',
        use_case: 'payment',
        impact_summary: 'Pay $12 invoice',
        risk_tier: 'high',
        allowed_scopes: ['once', 'always'],
      },
    });
    expect(invalidHighRisk.success).toBe(false);

    const validHighRisk = InterruptSpecSchema.safeParse({
      awaiting: 'approval',
      expires_at: '2026-12-12T12:00:00Z',
      approval_request: {
        connector: 'stripe',
        destination: 'checkout.example.com',
        use_case: 'payment',
        impact_summary: 'Pay $12 invoice',
        risk_tier: 'high',
        allowed_scopes: ['once'],
      },
    });
    expect(validHighRisk.success).toBe(true);
  });
});

describe('@ailora/protocol approvals', () => {
  const baseGrant: ApprovalRecord = {
    id: 'apr-1',
    run_id: 'run-1',
    step_id: 'step-1',
    connector: 'email',
    destination: 'team@example.com',
    use_case: 'send_digest',
    scope: 'once',
    risk_tier: 'high',
    status: 'approved',
    impact_summary: 'Send digest email',
    expires_at: '2026-12-12T13:00:00Z',
    consumed_at: null,
    created_at: '2026-12-12T12:00:00Z',
    decided_at: '2026-12-12T12:05:00Z',
  };

  it('verifies 4-tuple exact equality, expiration, run binding, and single-use consumption', () => {
    const activeAt = Date.parse('2026-12-12T12:10:00Z');
    expect(
      isApprovalGrantActiveForRequest(baseGrant, {
        connector: 'email',
        destination: 'team@example.com',
        use_case: 'send_digest',
        nowMs: activeAt,
      }),
    ).toBe(true);

    // Mismatched destination fails closed
    expect(
      isApprovalGrantActiveForRequest(baseGrant, {
        connector: 'email',
        destination: 'other@example.com',
        use_case: 'send_digest',
        nowMs: activeAt,
      }),
    ).toBe(false);

    // Expired grant fails closed
    expect(
      isApprovalGrantActiveForRequest(baseGrant, {
        connector: 'email',
        destination: 'team@example.com',
        use_case: 'send_digest',
        nowMs: Date.parse('2026-12-12T13:00:00Z'),
      }),
    ).toBe(false);

    // Consumed 'once' grant cannot be replayed
    expect(
      isApprovalGrantActiveForRequest(
        { ...baseGrant, consumed_at: '2026-12-12T12:11:00Z' },
        {
          connector: 'email',
          destination: 'team@example.com',
          use_case: 'send_digest',
          nowMs: activeAt,
        },
      ),
    ).toBe(false);

    // Forged high-risk 'always' fails closed
    expect(
      isApprovalGrantActiveForRequest(
        { ...baseGrant, scope: 'always' },
        {
          connector: 'email',
          destination: 'team@example.com',
          use_case: 'send_digest',
          nowMs: activeAt,
        },
      ),
    ).toBe(false);
  });
});

describe('@ailora/protocol manifests & focus mode', () => {
  it('rejects bare wildcard tools in skills and enforces OAuth PKCE in MCP registry', () => {
    const badSkill = SkillManifestSchema.safeParse({
      schema_version: '1.0',
      name: 'unsafe-skill',
      description: 'Contains bare wildcard tool scope',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      allowed_tools: ['*'],
      egress_domains: [],
      vetting_status: 'verified',
    });
    expect(badSkill.success).toBe(false);

    const validMcp = McpServerRegistrySchema.safeParse({
      schema_version: '1.0',
      servers: [
        {
          id: 'github-ro',
          name: 'GitHub Read-Only',
          transport: 'streamable_http',
          auth_mode: 'oauth2_pkce',
          oauth: {
            resource_indicator: 'https://mcp.example.com/github',
            scopes: ['repo:read'],
            pkce_s256: true,
          },
          command_or_url: 'https://mcp.example.com/github',
          manifest_sha256: 'b'.repeat(64),
          egress_allowlist: ['mcp.example.com'],
          default_risk_tier: 'low',
          enabled: true,
        },
      ],
    });
    expect(validMcp.success).toBe(true);
  });

  it('validates character, board bridge, and attention focus thresholds', () => {
    expect(
      CharacterConfigSchema.safeParse({
        schema_version: '1.0',
        display_name: 'Ailora',
        avatar: { kind: 'preset', preset_id: 'companion', video_companion_enabled: true },
        tone: { verbosity: 'balanced', warmth: 'companion', directness: 'direct' },
        stream_visibility: { show_thinking: false, show_tools: false, show_details: false },
        locale: 'zh-CN',
        updated_at: '2026-12-12T08:00:00Z',
      }).success,
    ).toBe(true);

    expect(
      CharacterConfigSchema.safeParse({
        schema_version: '1.0',
        display_name: 'Ailora',
        avatar: {
          kind: 'custom_file',
          file_path: 'library/avatars/pack-1/idle.svg',
          video_companion_enabled: true,
          states: {
            idle: { poster_image: 'library/avatars/pack-1/idle.svg' },
            thinking: { poster_image: 'library/avatars/pack-1/thinking.svg' },
          },
        },
        tone: { verbosity: 'balanced', warmth: 'companion', directness: 'direct' },
        stream_visibility: { show_thinking: false, show_tools: false, show_details: false },
        locale: 'zh-CN',
        updated_at: '2026-12-12T08:00:00Z',
      }).success,
    ).toBe(true);

    expect(PresenceStateSchema.safeParse('thinking').success).toBe(true);

    expect(
      BoardBridgeEnvelopeSchema.safeParse({
        channel: 'ailora-board-v1',
        board_id: 'reading-notes',
        action: 'quote_to_chat',
        request_id: 'req-1',
        payload: { excerpt: 'Paper and ink craft' },
      }).success,
    ).toBe(true);

    for (const action of ['kv_set', 'kv_delete', 'kv_clear'] as const) {
      expect(
        BoardBridgeEnvelopeSchema.safeParse({
          channel: 'ailora-board-v1',
          board_id: 'daily-habit',
          action,
          request_id: `req-${action}`,
          payload: action === 'kv_set' ? { key: 'streak', value: 7 } : { key: 'streak' },
        }).success,
      ).toBe(true);
    }

    expect(shouldSurfaceAttention('deep_focus', 0.7, false)).toBe(false);
    expect(shouldSurfaceAttention('deep_focus', 0.92, false)).toBe(true);
    expect(shouldSurfaceAttention('work', 0.3, true)).toBe(true);
  });

  it('validates runtime-v2 rich content blocks, multi-question cards, adapters, and safe vault items', () => {
    expect(
      ContentBlockSchema.safeParse({
        type: 'gallery',
        title: '七态形象',
        images: [{ url: '/api/character/avatar/companion/idle.png', label: '静候' }],
      }).success,
    ).toBe(true);

    // Reject choice question with fewer than 2 options
    expect(
      InteractionCardPayloadSchema.safeParse({
        card_id: 'card_bad',
        card_kind: 'question',
        questions: [
          {
            id: 'q1',
            prompt: '挑一个',
            kind: 'single_select',
            options: [{ id: 'only', label: '仅一项' }],
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      InteractionCardPayloadSchema.safeParse({
        card_id: 'card_ok',
        card_kind: 'form',
        questions: [
          {
            id: 'q1',
            prompt: '偏好风格',
            kind: 'single_select',
            options: [
              { id: 'a', label: '素笺' },
              { id: 'b', label: '青瓷' },
            ],
          },
          {
            id: 'q2',
            prompt: '补充说明',
            kind: 'text',
            required: false,
          },
        ],
      }).success,
    ).toBe(true);

    expect(DeliveryIntentSchema.safeParse('steer').success).toBe(true);
    expect(WorkerAdapterKindSchema.safeParse('builtin').success).toBe(true);
    expect(
      PersonalVaultItemSchema.safeParse({
        id: 'pv_1',
        name: 'GitHub',
        site_url: 'https://github.com',
        username: 'reader@example.com',
        masked_username: 're***@example.com',
        created_at: '2026-12-13T10:00:00Z',
        updated_at: '2026-12-13T10:00:00Z',
      }).success,
    ).toBe(true);
  });
});
