import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  AgentRoleSchema,
  AgentToolProfileSchema,
  ApiErrorEnvelopeSchema,
  BoardBridgeEnvelopeSchema,
  CharacterConfigSchema,
  ContentBlockSchema,
  DelegateWorkerInputSchema,
  DeliveryIntentSchema,
  InteractionCardPayloadSchema,
  InterruptSpecSchema,
  MAX_SUBAGENT_DEPTH,
  McpServerRegistrySchema,
  PersonalVaultItemSchema,
  PresenceStateSchema,
  SUBAGENT_DISPATCH_MATRIX,
  SkillManifestSchema,
  SpawnRunCommandSchema,
  SubagentDispatchSchema,
  SubagentRoleSchema,
  WorkerAdapterKindSchema,
  assertSubagentDispatchAllowed,
  assertToolAllowedForRole,
  isApprovalGrantActiveForRequest,
  isSubagentDispatchAllowed,
  isToolAllowedForRole,
  isValidRunTransition,
  safeJsonParse,
  shouldEscalateIncident,
  shouldSurfaceAttention,
  toolsForProfileNames,
  type ApprovalRecord,
  type SubagentDispatch,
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

describe('@ailora/protocol ADR-0040 agent roles, dispatch matrix & tool profiles', () => {
  it('defines exactly the four closed roles and the two-level dispatch matrix', () => {
    expect(AgentRoleSchema.options).toEqual(['main', 'coordinator', 'worker', 'verifier']);
    expect(AgentToolProfileSchema.options).toEqual(AgentRoleSchema.options);
    expect(SubagentRoleSchema.options).toEqual(['worker', 'coordinator', 'verifier']);
    expect(MAX_SUBAGENT_DEPTH).toBe(2);
    expect(SUBAGENT_DISPATCH_MATRIX).toEqual({
      main: ['worker', 'coordinator', 'verifier'],
      coordinator: ['worker', 'verifier'],
      worker: [],
      verifier: [],
    });
  });

  it('validates dispatch edges and depth at protocol level', () => {
    const valid: SubagentDispatch[] = [
      { parent_role: 'main', parent_depth: 0, child_role: 'worker' },
      { parent_role: 'main', parent_depth: 0, child_role: 'coordinator' },
      { parent_role: 'main', parent_depth: 0, child_role: 'verifier' },
      { parent_role: 'coordinator', parent_depth: 1, child_role: 'worker' },
      { parent_role: 'coordinator', parent_depth: 1, child_role: 'verifier' },
    ];
    for (const dispatch of valid) {
      expect(SubagentDispatchSchema.safeParse(dispatch).success).toBe(true);
      expect(
        isSubagentDispatchAllowed(dispatch.parent_role, dispatch.parent_depth, dispatch.child_role),
      ).toBe(true);
      const childDepth = assertSubagentDispatchAllowed(dispatch);
      expect(childDepth).toBe(dispatch.parent_depth + 1);
      expect(childDepth).toBeLessThanOrEqual(MAX_SUBAGENT_DEPTH);
    }
    const invalid = [
      { parent_role: 'main', parent_depth: 1, child_role: 'worker' },
      { parent_role: 'main', parent_depth: 0, child_role: 'main' },
      { parent_role: 'coordinator', parent_depth: 0, child_role: 'worker' },
      { parent_role: 'coordinator', parent_depth: 1, child_role: 'coordinator' },
      { parent_role: 'coordinator', parent_depth: 2, child_role: 'worker' },
      { parent_role: 'worker', parent_depth: 1, child_role: 'worker' },
      { parent_role: 'verifier', parent_depth: 1, child_role: 'verifier' },
    ];
    for (const dispatch of invalid) {
      expect(SubagentDispatchSchema.safeParse(dispatch).success).toBe(false);
      expect(() => assertSubagentDispatchAllowed(dispatch as never)).toThrowError(AiloraError);
    }
  });

  it('splits the unified tool registry into closed role profiles', () => {
    const mainTools = toolsForProfileNames('main').sort();
    const coordinatorTools = toolsForProfileNames('coordinator').sort();
    const workerTools = toolsForProfileNames('worker').sort();
    const verifierTools = toolsForProfileNames('verifier').sort();

    expect(mainTools).toEqual(
      [
        'present_question',
        'present_media',
        'delegate_worker',
        'steer_worker',
        'inspect_worker',
        'read_webpage',
        'recall_messages',
        'manage_collection_trash',
        'manage_watch',
        'manage_commitment',
        'update_preference',
        'update_companion_name',
        'tidy_memory',
        'propose_personality_edit',
      ].sort(),
    );
    expect(workerTools).toEqual(
      expect.arrayContaining([
        'read',
        'read_library',
        'read_skill',
        'save_skill',
        'write',
        'edit',
        'apply_patch',
        'glob',
        'grep',
        'git',
        'github',
        'shell',
        'shell_job_start',
        'package_install',
        'run_tests',
        'run_build',
        'web_fetch',
        'web_search',
        'browser',
        'mcp_call',
        'mcp_list_tools',
        'update_plan',
        'finish',
      ]),
    );
    for (const denied of [
      'spawn_subagent',
      'list_children',
      'wait_subagent',
      'collect_subagent',
      'steer_subagent',
      'cancel_subagent',
      'ask_user',
      'present_media',
      'present_question',
      'update_preference',
      'update_companion_name',
      'tidy_memory',
      'propose_personality_edit',
    ]) {
      expect(workerTools).not.toContain(denied);
    }
    expect(coordinatorTools).toEqual(
      expect.arrayContaining([
        'read',
        'read_library',
        'read_skill',
        'glob',
        'grep',
        'workspace_diff',
        'spawn_subagent',
        'list_children',
        'wait_subagent',
        'collect_subagent',
        'steer_subagent',
        'cancel_subagent',
        'update_plan',
        'finish',
      ]),
    );
    for (const denied of [
      'present_media',
      'present_question',
      'write',
      'edit',
      'apply_patch',
      'shell',
      'run_tests',
      'web_fetch',
      'browser',
      'mcp_call',
      'github',
      'update_preference',
    ]) {
      expect(coordinatorTools).not.toContain(denied);
    }
    expect(verifierTools).toEqual(['glob', 'grep', 'read', 'read_library']);
    expect(workerTools).not.toContain('git_status');
    expect(workerTools).not.toContain('git_diff');
  });

  it('authorizes every tool call against the caller role with a structured protocol error', () => {
    expect(isToolAllowedForRole('main', 'present_media')).toBe(true);
    expect(isToolAllowedForRole('coordinator', 'spawn_subagent')).toBe(true);
    expect(isToolAllowedForRole('verifier', 'read')).toBe(true);
    expect(isToolAllowedForRole('worker', 'present_media')).toBe(false);
    expect(isToolAllowedForRole('worker', 'spawn_subagent')).toBe(false);

    const denied: Array<[Parameters<typeof assertToolAllowedForRole>[0], string]> = [
      ['worker', 'present_media'],
      ['worker', 'spawn_subagent'],
      ['verifier', 'write'],
      ['verifier', 'shell'],
      ['verifier', 'web_fetch'],
      ['verifier', 'spawn_subagent'],
      ['coordinator', 'present_question'],
      ['coordinator', 'write'],
      ['coordinator', 'shell'],
      ['main', 'write'],
      ['main', 'spawn_subagent'],
    ];
    for (const [role, tool] of denied) {
      let caught: unknown;
      try {
        assertToolAllowedForRole(role, tool);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AiloraError);
      expect((caught as AiloraError).code).toBe('ERR_AUTH_FORBIDDEN');
      expect((caught as AiloraError).details?.['role']).toBe(role);
      expect((caught as AiloraError).details?.['tool']).toBe(tool);
    }
    expect(() => assertToolAllowedForRole('worker', 'definitely_not_a_tool')).toThrowError(
      /Unknown tool/,
    );
    expect(() => assertToolAllowedForRole('worker', 'ask_user')).toThrowError(/Unknown tool/);
    expect(() => assertToolAllowedForRole('main', 'present_media')).not.toThrow();
    expect(() => assertToolAllowedForRole('coordinator', 'steer_subagent')).not.toThrow();
    expect(() => assertToolAllowedForRole('verifier', 'grep')).not.toThrow();
  });

  it('accepts only subagent roles in delegate_worker and SpawnRunCommand', () => {
    const valid = DelegateWorkerInputSchema.safeParse({
      goal: '整理三篇文档',
      agent_role: 'coordinator',
    });
    expect(valid.success).toBe(true);
    expect(
      DelegateWorkerInputSchema.safeParse({ goal: '核实', agent_role: 'verifier' }).success,
    ).toBe(true);
    expect(
      DelegateWorkerInputSchema.safeParse({ goal: '自我派发', agent_role: 'main' }).success,
    ).toBe(false);
    const base = {
      schema_version: '1.0',
      idempotency_key: 'role-001',
      trace_id: 'tr-role',
      thread_id: 'thread_main',
      session_key: 'ailora:web:thread_main',
      title: 'Role spawn',
      intent: 'Check role schema',
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 4, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
      input_refs: [],
    };
    expect(
      SpawnRunCommandSchema.safeParse({
        ...base,
        agent_role: 'verifier',
        parent_run_id: 'run_parent',
      }).success,
    ).toBe(true);
    expect(SpawnRunCommandSchema.safeParse({ ...base, agent_role: 'main' }).success).toBe(false);

    // ADR-0040 Phase 1: built-in SOP runs are worker-role only.
    const sopBase = {
      ...base,
      mode: 'sop',
      sop_id: 'sop.reminder.deliver',
    };
    expect(SpawnRunCommandSchema.safeParse(sopBase).success).toBe(true);
    expect(SpawnRunCommandSchema.safeParse({ ...sopBase, agent_role: 'worker' }).success).toBe(
      true,
    );
    expect(SpawnRunCommandSchema.safeParse({ ...sopBase, agent_role: 'coordinator' }).success).toBe(
      false,
    );
    expect(SpawnRunCommandSchema.safeParse({ ...sopBase, agent_role: 'verifier' }).success).toBe(
      false,
    );
    expect(
      SpawnRunCommandSchema.safeParse({ ...sopBase, parent_run_id: 'run_parent' }).success,
    ).toBe(false);
  });
});
