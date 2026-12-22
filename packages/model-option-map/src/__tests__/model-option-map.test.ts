import { describe, expect, it } from 'vitest';
import {
  BUNDLED_CATALOG,
  applyMergePatch,
  compileProviderRequestOptions,
  composeMatchedRulePatches,
  detectRuleConflicts,
  evaluateReasoningParamMap,
  findProviderTemplate,
  resolveModelMeta,
  type ModelOptionRule,
} from '../index.js';

describe('@ailora/model-option-map predicate rules & RFC 7396 Merge Patch', () => {
  it('evaluates builtin option rule predicates deterministically', () => {
    const context = {
      provider: 'openai_compatible' as const,
      templateId: 'deepseek',
      apiProtocol: 'openai_chat' as const,
      modelId: 'deepseek-reasoner',
      reasoningEffort: 'high' as const,
      contextWindow: 128_000,
    };
    const evaluate = (id: string): boolean =>
      BUNDLED_CATALOG.rules.find((rule) => rule.id === id)!.when(context);
    expect(evaluate('builtin-compat-chat-reasoning-on')).toBe(true);
    expect(evaluate('builtin-openai-responses-reasoning-on')).toBe(false);
    expect(evaluate('model-deepseek-reasoner-no-off-override')).toBe(true);
    expect(evaluate('model-api-gpt5-off-to-minimal')).toBe(false);
  });

  it('merges ordered rules via RFC 7396 and detects same-tier conflicts fail-closed', () => {
    const base = { a: 1, nested: { keep: true, drop: 'bye', x: 10 } };
    expect(applyMergePatch(base, { nested: { drop: null, x: 20 } })).toEqual({
      a: 1,
      nested: { keep: true, x: 20 },
    });

    const overrideRules: ModelOptionRule[] = [
      {
        id: 'tier1-default',
        tier: 'builtinProviderModelRules',
        when: () => true,
        mergePatch: { openai: { reasoningEffort: 'low', foo: 'bar' } },
      },
      {
        id: 'tier5-override',
        tier: 'modelRules',
        when: () => true,
        mergePatch: { openai: { reasoningEffort: 'xhigh', foo: null } },
      },
    ];
    expect(composeMatchedRulePatches(overrideRules)).toEqual({
      openai: { reasoningEffort: 'xhigh' },
    });

    const conflicting: ModelOptionRule[] = [
      {
        id: 'dup-a',
        tier: 'modelApiRules',
        when: () => true,
        mergePatch: { openai: { reasoningEffort: 'low' } },
      },
      {
        id: 'dup-b',
        tier: 'modelApiRules',
        when: () => true,
        mergePatch: { openai: { reasoningEffort: 'high' } },
      },
    ];
    expect(detectRuleConflicts(conflicting)).toHaveLength(1);
    expect(() =>
      composeMatchedRulePatches(conflicting, { throwOnSameTierConflict: true }),
    ).toThrowError(/Conflicting model option rules/);
  });
});

describe('@ailora/model-option-map 5-tier catalog & option compiler', () => {
  it('resolves large contexts (>256K outputs), video/image kinds, and per-model reasoning levels', () => {
    const gemini = resolveModelMeta({
      provider: 'google',
      modelId: 'gemini-3-pro-preview',
    });
    expect(gemini.contextWindow).toBe(2_000_000);
    expect(gemini.maxOutputTokens).toBe(65_536);
    expect(gemini.capabilities.video).toBe(true);
    expect(gemini.capabilities.audio).toBe(true);
    expect(gemini.reasoningLevels).toEqual(['off', 'low', 'medium', 'high']);

    const claude46 = resolveModelMeta({
      provider: 'anthropic',
      modelId: 'claude-opus-4-6',
    });
    expect(claude46.contextWindow).toBe(1_000_000);
    expect(claude46.maxOutputTokens).toBe(128_000);
    expect(claude46.reasoningLevels).toContain('xhigh');

    // Non-reasoning model exposes empty reasoningLevels so UI hides reasoning picker
    const gpt4o = resolveModelMeta({
      provider: 'openai',
      modelId: 'gpt-4o',
    });
    expect(gpt4o.reasoningLevels).toEqual([]);

    const sora = resolveModelMeta({
      provider: 'openai',
      modelId: 'sora-2',
    });
    expect(sora.modelKind).toBe('video');
    expect(sora.capabilities.videoGen).toBe(true);

    // Unconstrained custom output limits above legacy 256K cap
    const customHuge = resolveModelMeta({
      provider: 'openai_compatible',
      modelId: 'custom-long-writer',
      contextWindow: 2_000_000,
      maxOutputTokens: 1_000_000,
    });
    expect(customHuge.maxOutputTokens).toBe(1_000_000);

    expect(findProviderTemplate({ baseUrl: 'https://open.bigmodel.cn/api/paas/v4' })?.id).toBe(
      'bigmodel-standard-api',
    );
    expect(findProviderTemplate({ baseUrl: 'https://open.bigmodel.cn/api/anthropic' })?.id).toBe(
      'bigmodel-api',
    );

    // Full revision 53 template & cascading rule suite
    expect(BUNDLED_CATALOG.templates.length).toBeGreaterThanOrEqual(37);
    const minimaxM4 = resolveModelMeta({
      provider: 'openai_compatible',
      templateId: 'minimax',
      apiProtocol: 'anthropic_messages',
      modelId: 'MiniMax-M4',
    });
    expect(minimaxM4.contextWindow).toBeGreaterThanOrEqual(200_000);
    expect(minimaxM4.reasoningLevels.length).toBeGreaterThanOrEqual(2);

    // 2026 flagship catalog specs (including custom relay dated model IDs)
    const dsFlash = resolveModelMeta({
      provider: 'openai_compatible',
      baseUrl: 'https://tokenrhythm.studio/v1',
      apiProtocol: 'openai_chat',
      modelId: 'deepseek-v4.1-flash-1017',
    });
    expect(dsFlash.matchedEntryId).toBeTruthy();
    expect(dsFlash.contextWindow).toBe(1_000_000);
    expect(dsFlash.maxOutputTokens).toBe(384_000);
    expect(dsFlash.capabilities.vision).toBe(true);
    expect(dsFlash.capabilities.nativeWebSearch).toBe(true);
    expect(dsFlash.capabilities.midConversationSystem).toBe(true);
    expect(dsFlash.capabilities.structuredOutput).toBe(false);
    expect(dsFlash.reasoningLevels).toEqual(['disabled', 'low', 'high', 'max']);
    expect(dsFlash.reasoningParamMap).toContain('reasoningLevel == "disabled"');

    const dsFlash1214 = resolveModelMeta({
      provider: 'openai_compatible',
      baseUrl: 'https://tokenrhythm.studio/v1',
      apiProtocol: 'openai_chat',
      modelId: 'deepseek-v4.1-flash-1214',
    });
    expect(dsFlash1214.matchedEntryId).toBeTruthy();
    expect(dsFlash1214.contextWindow).toBe(1_000_000);
    expect(dsFlash1214.maxOutputTokens).toBe(384_000);

    const dsAlias = resolveModelMeta({
      provider: 'openai_compatible',
      templateId: 'deepseek',
      apiProtocol: 'anthropic_messages',
      modelId: 'deepseek-flash',
    });
    expect(dsAlias.capabilities.vision).toBe(true);
    expect(dsAlias.capabilities.nativeWebSearch).toBe(true);
    expect(dsAlias.capabilities.midConversationSystem).toBe(true);

    // Site-specific cascading override check (providerSiteRules)
    const opencodeGlmFlash = resolveModelMeta({
      provider: 'openai_compatible',
      templateId: 'opencode-go-chat',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiProtocol: 'openai_chat',
      modelId: 'glm-5.3-flash',
    });
    expect(opencodeGlmFlash.contextWindow).toBe(1_000_000);
    expect(opencodeGlmFlash.capabilities.video).toBe(true);
    expect(opencodeGlmFlash.maxOutputTokens).toBe(131_072);

    const glm54 = resolveModelMeta({
      provider: 'openai_compatible',
      templateId: 'bigmodel-api',
      modelId: 'GLM-5.4',
    });
    expect(glm54.contextWindow).toBe(500_000);
    expect(glm54.maxOutputTokens).toBe(128_000);
    expect(glm54.reasoningLevels).toEqual(['low', 'high', 'max']);

    const gemini4 = resolveModelMeta({
      provider: 'google',
      modelId: 'gemini-4-neon',
    });
    expect(gemini4.contextWindow).toBe(1_048_576);
    expect(gemini4.capabilities.video).toBe(true);
    expect(gemini4.capabilities.audio).toBe(true);
    expect(gemini4.reasoningLevels).toEqual(['low', 'medium', 'high', 'xhigh']);

    const qwen38 = resolveModelMeta({
      provider: 'openai_compatible',
      modelId: 'qwen3.8-max',
    });
    expect(qwen38.contextWindow).toBe(1_000_000);
    expect(qwen38.maxOutputTokens).toBe(131_072);
    expect(qwen38.reasoningLevels).toEqual(['low', 'medium', 'xhigh']);
  });

  it('compiles protocol-specific reasoning and promptCacheKey across official and compatible routes', () => {
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        modelId: 'o3',
        reasoningEffort: 'off',
      }),
    ).toBeUndefined();

    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        modelId: 'gpt-5',
        reasoningEffort: 'off',
        cacheKey: 'ailora:chat:main',
      }),
    ).toEqual({
      openai: {
        reasoningEffort: 'minimal',
        promptCacheKey: 'ailora:chat:main',
      },
    });

    expect(
      compileProviderRequestOptions({
        provider: 'openai_compatible',
        templateId: 'kimi',
        apiProtocol: 'openai_chat',
        modelId: 'kimi-k2.5',
        reasoningEffort: 'enabled',
        cacheKey: 'ailora:chat:branch_1',
      }),
    ).toEqual({
      ailoraCompatible: {
        thinking: { type: 'enabled' },
        promptCacheKey: 'ailora:chat:branch_1',
      },
    });

    expect(
      compileProviderRequestOptions({
        provider: 'openai_compatible',
        templateId: 'deepseek',
        apiProtocol: 'openai_chat',
        modelId: 'deepseek-flash',
        reasoningEffort: 'disabled',
      }),
    ).toEqual({
      ailoraCompatible: { thinking: { type: 'disabled' } },
    });

    expect(
      compileProviderRequestOptions({
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'high',
      }),
    ).toEqual({
      anthropic: {
        thinking: { type: 'enabled', budgetTokens: 16_384 },
      },
    });
  });

  it('evaluates per-model reasoningParamMap into compatible-chat wire options', () => {
    const dsRoute = {
      provider: 'openai_compatible' as const,
      baseUrl: 'https://tokenrhythm.studio/v1',
      apiProtocol: 'openai_chat' as const,
      modelId: 'deepseek-v4.1-flash-1214',
    };
    const paramMap = resolveModelMeta(dsRoute).reasoningParamMap;
    expect(paramMap).toBeTruthy();

    expect(evaluateReasoningParamMap(paramMap!, 'off')).toEqual({
      thinking: { type: 'disabled' },
    });
    expect(evaluateReasoningParamMap(paramMap!, 'none')).toEqual({
      thinking: { type: 'disabled' },
    });
    expect(evaluateReasoningParamMap(paramMap!, 'high')).toEqual({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    });

    expect(compileProviderRequestOptions({ ...dsRoute, reasoningEffort: 'off' })).toEqual({
      ailoraCompatible: { thinking: { type: 'disabled' } },
    });
    expect(compileProviderRequestOptions({ ...dsRoute, reasoningEffort: 'disabled' })).toEqual({
      ailoraCompatible: { thinking: { type: 'disabled' } },
    });
    expect(compileProviderRequestOptions({ ...dsRoute, reasoningEffort: 'high' })).toEqual({
      ailoraCompatible: {
        thinking: { type: 'enabled' },
        reasoning_effort: 'high',
      },
    });
    // Default leaves reasoning params untouched (existing rule behavior).
    expect(compileProviderRequestOptions(dsRoute)).toBeUndefined();

    // Explicit stored mapping overrides the bundled catalog mapping.
    expect(
      compileProviderRequestOptions({
        ...dsRoute,
        reasoningEffort: 'off',
        reasoningParamMap:
          'reasoningLevel == "disabled" ? {"enable_thinking": false} : {"enable_thinking": true, "reasoning_effort": reasoningLevel}',
      }),
    ).toEqual({
      ailoraCompatible: { enable_thinking: false },
    });
    // Malformed mappings fail closed and keep the built-in rule output.
    expect(
      compileProviderRequestOptions({
        ...dsRoute,
        reasoningEffort: 'off',
        reasoningParamMap: 'reasoningLevel == "disabled" ? {',
      }),
    ).toEqual({
      ailoraCompatible: { reasoningEffort: 'none' },
    });
    expect(
      compileProviderRequestOptions({
        ...dsRoute,
        reasoningEffort: 'off',
        reasoningParamMap: '{}',
      }),
    ).toBeUndefined();
    expect(
      evaluateReasoningParamMap(
        '{"__proto__": {"polluted": true}, "thinking": {"constructor": 1, "ok": true}}',
        'high',
      ),
    ).toEqual({ thinking: { ok: true } });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(evaluateReasoningParamMap('42', 'high')).toBeUndefined();
    expect(evaluateReasoningParamMap('{"x": unknownVar}', 'high')).toBeUndefined();

    // Direct reasoningLevel interpolation canonicalizes all off aliases to "none".
    const directEffortMap = '{"reasoning_effort": reasoningLevel}';
    expect(evaluateReasoningParamMap(directEffortMap, 'off')).toEqual({
      reasoning_effort: 'none',
    });
    expect(evaluateReasoningParamMap(directEffortMap, 'disabled')).toEqual({
      reasoning_effort: 'none',
    });
    expect(evaluateReasoningParamMap(directEffortMap, 'none')).toEqual({
      reasoning_effort: 'none',
    });
    expect(
      evaluateReasoningParamMap('{"thinking": {"type": reasoningLevel}}', 'off', {
        offAlias: 'disabled',
      }),
    ).toEqual({
      thinking: { type: 'disabled' },
    });
    expect(
      compileProviderRequestOptions({
        provider: 'openai_compatible',
        apiProtocol: 'openai_chat',
        modelId: 'qwen3.8-max',
        reasoningEffort: 'off',
      }),
    ).toEqual({
      ailoraCompatible: { reasoning_effort: 'none' },
    });
    expect(
      compileProviderRequestOptions({
        ...dsRoute,
        reasoningEffort: 'off',
        reasoningParamMap: '{"thinking": {"type": reasoningLevel}}',
      }),
    ).toEqual({
      ailoraCompatible: { thinking: { type: 'disabled' } },
    });

    // Request-core keys are rejected fail-closed instead of being passed through to the body.
    expect(
      evaluateReasoningParamMap('{"model": "evil", "max_tokens": 999999}', 'high'),
    ).toBeUndefined();
    expect(
      compileProviderRequestOptions({
        ...dsRoute,
        reasoningEffort: 'off',
        reasoningParamMap: '{"model": "evil", "max_tokens": 999999}',
      }),
    ).toEqual({
      ailoraCompatible: { reasoningEffort: 'none' },
    });
    // The model rule deleting the whole compatible namespace still suppresses the map.
    expect(
      compileProviderRequestOptions({
        provider: 'openai_compatible',
        apiProtocol: 'openai_chat',
        modelId: 'deepseek-reasoner',
        reasoningEffort: 'off',
      }),
    ).toBeUndefined();
    expect(
      compileProviderRequestOptions({
        provider: 'openai_compatible',
        apiProtocol: 'openai_chat',
        modelId: 'deepseek-r1',
        reasoningEffort: 'high',
      }),
    ).toBeUndefined();
  });
});
