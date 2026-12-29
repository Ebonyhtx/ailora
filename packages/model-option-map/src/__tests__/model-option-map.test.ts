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
    expect(dsFlash.capabilities.midConversationSystem).toBe(false);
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
    expect(dsAlias.capabilities.midConversationSystem).toBe(false);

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

  it('keeps midConversationSystem disabled across DeepSeek, GLM, Anthropic, Google, Qwen, Kimi and non-Responses protocols', () => {
    const disallowedFamilyRe = /deepseek|glm|claude|anthropic|gemini|google|qwen|kimi|moonshot/i;

    const offendersInModels = BUNDLED_CATALOG.models.filter(
      (entry) =>
        entry.capabilities.midConversationSystem === true && disallowedFamilyRe.test(entry.id),
    );
    expect(offendersInModels.map((m) => m.id)).toEqual([]);

    // No bundled catalog model or cascading rule enables midConversationSystem outside openai_responses.
    const anyBundledTrueModels = BUNDLED_CATALOG.models.filter(
      (entry) => entry.capabilities.midConversationSystem === true,
    );
    for (const entry of anyBundledTrueModels) {
      expect(entry.id).toMatch(/^gpt-[56]/i);
    }

    const offendingRules = (BUNDLED_CATALOG.cascadingRules ?? []).filter(
      (rule) =>
        rule.config.supportsMidConversationSystem === true &&
        (rule.apiProtocol !== 'openai_responses' ||
          disallowedFamilyRe.test(rule.modelMatch ?? '') ||
          disallowedFamilyRe.test(rule.modelId ?? '') ||
          disallowedFamilyRe.test(rule.baseUrlMatch ?? '')),
    );
    expect(offendingRules).toEqual([]);

    const resolvedCases = [
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'deepseek-v4.1-flash-1214',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'deepseek-v4-pro',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'deepseek-flash',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'deepseek-reasoner',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'anthropic_messages' as const,
        baseUrl: 'https://api.deepseek.com/anthropic',
        modelId: 'deepseek-v4.1-flash',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'deepseek-v4.9-custom-fallback',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'GLM-5.4',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'GLM-5.3',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'GLM-5.3-Flash',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'anthropic_messages' as const,
        baseUrl: 'https://open.bigmodel.cn/api/anthropic',
        modelId: 'GLM-5.4',
      },
      {
        provider: 'anthropic' as const,
        apiProtocol: 'anthropic_messages' as const,
        modelId: 'claude-opus-4-8',
      },
      {
        provider: 'anthropic' as const,
        apiProtocol: 'anthropic_messages' as const,
        modelId: 'claude-opus-5',
      },
      {
        provider: 'anthropic' as const,
        apiProtocol: 'anthropic_messages' as const,
        modelId: 'claude-fable-5-1',
      },
      {
        provider: 'anthropic' as const,
        apiProtocol: 'anthropic_messages' as const,
        modelId: 'claude-opus-5-9-custom-fallback',
      },
      {
        provider: 'google' as const,
        apiProtocol: 'google_genai' as const,
        modelId: 'gemini-3-pro-preview',
      },
      {
        provider: 'google' as const,
        apiProtocol: 'google_genai' as const,
        modelId: 'gemini-4-neon',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'qwen3.8-max',
      },
      {
        provider: 'openai_compatible' as const,
        apiProtocol: 'openai_chat' as const,
        modelId: 'kimi-k3',
      },
    ];
    for (const tc of resolvedCases) {
      expect(
        resolveModelMeta(tc).capabilities.midConversationSystem,
        `${tc.modelId}@${tc.apiProtocol}`,
      ).toBe(false);
    }

    // Even when a catalog entry enables midConversationSystem (e.g. gpt-5 on Responses),
    // non-openai_responses protocols force it to false.
    const customCatalog = {
      ...BUNDLED_CATALOG,
      cascadingRules: [],
      models: [
        {
          id: 'gpt-5-responses-test',
          kind: 'chat' as const,
          contextWindow: 400_000,
          maxOutputTokens: 128_000,
          capabilities: {
            vision: true,
            pdf: true,
            audio: false,
            video: false,
            tools: true,
            reasoning: true,
            imageGen: false,
            videoGen: false,
            promptCaching: true,
            structuredOutput: true,
            nativeWebSearch: false,
            midConversationSystem: true,
          },
          reasoningLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'] as const,
        },
      ],
    };
    expect(
      resolveModelMeta({
        provider: 'openai',
        apiProtocol: 'openai_responses',
        modelId: 'gpt-5-responses-test',
        catalog: customCatalog,
      }).capabilities.midConversationSystem,
    ).toBe(true);
    for (const proto of ['openai_chat', 'anthropic_messages', 'google_genai'] as const) {
      expect(
        resolveModelMeta({
          provider: 'openai_compatible',
          apiProtocol: proto,
          modelId: 'gpt-5-responses-test',
          catalog: customCatalog,
        }).capabilities.midConversationSystem,
        proto,
      ).toBe(false);
    }
  });

  it('compiles protocol-specific reasoning and promptCacheKey across official and compatible routes', () => {
    // o3 skips reasoningEffort when 'off' while preserving stateless Responses options.
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        modelId: 'o3',
        reasoningEffort: 'off',
      }),
    ).toEqual({
      openai: {
        store: false,
        include: ['reasoning.encrypted_content'],
      },
    });

    // Non-reasoning OpenAI Responses models also receive store:false consistently (ADR-0116 K4).
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        modelId: 'gpt-4o',
        reasoningEffort: 'default',
      }),
    ).toEqual({
      openai: {
        store: false,
      },
    });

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
        store: false,
        include: ['reasoning.encrypted_content'],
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
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'enabled', budgetTokens: 16_384 },
      },
    });

    // Claude 4.6 / 4.7 / 5 adaptive models emit adaptive thinking + effort + automatic caching.
    expect(
      compileProviderRequestOptions({
        provider: 'anthropic',
        modelId: 'claude-opus-4-6',
        reasoningEffort: 'high',
      }),
    ).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'adaptive' },
        effort: 'high',
      },
    });
    expect(
      compileProviderRequestOptions({
        provider: 'anthropic',
        modelId: 'claude-opus-5',
        reasoningEffort: 'xhigh',
      }),
    ).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'adaptive' },
        effort: 'xhigh',
      },
    });

    // Gemini 2.5/3/4 enable promptCaching; Gemini 3/4 emit thinkingLevel instead of thinkingBudget:0.
    expect(
      resolveModelMeta({ provider: 'google', modelId: 'gemini-2.5-pro' }).capabilities
        .promptCaching,
    ).toBe(true);
    expect(
      resolveModelMeta({ provider: 'google', modelId: 'gemini-3-pro-preview' }).capabilities
        .promptCaching,
    ).toBe(true);
    expect(
      resolveModelMeta({ provider: 'google', modelId: 'gemini-4-carbon' }).capabilities
        .promptCaching,
    ).toBe(true);
    expect(
      compileProviderRequestOptions({
        provider: 'google',
        modelId: 'gemini-3-pro-preview',
        reasoningEffort: 'high',
      }),
    ).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: 'high',
        },
      },
    });
    expect(
      compileProviderRequestOptions({
        provider: 'google',
        modelId: 'gemini-3-pro-preview',
        reasoningEffort: 'off',
      }),
    ).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: 'low',
        },
      },
    });
    expect(
      compileProviderRequestOptions({
        provider: 'google',
        modelId: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
      }),
    ).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: 'xhigh',
        },
      },
    });

    // GPT-6 preserves native `max` reasoning effort instead of downgrading to `high`.
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        modelId: 'gpt-6-astra',
        reasoningEffort: 'max',
      }),
    ).toEqual({
      openai: {
        reasoningEffort: 'max',
        store: false,
        include: ['reasoning.encrypted_content'],
      },
    });

    // OpenAI Responses reasoning replay is stateless: encrypted reasoning items are requested
    // explicitly while server-side storage stays disabled for both numeric and alias levels.
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        modelId: 'gpt-5',
        reasoningEffort: 'high',
      }),
    ).toEqual({
      openai: {
        reasoningEffort: 'high',
        store: false,
        include: ['reasoning.encrypted_content'],
      },
    });
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        modelId: 'gpt-5',
        reasoningEffort: 'max',
      }),
    ).toEqual({
      openai: {
        reasoningEffort: 'high',
        store: false,
        include: ['reasoning.encrypted_content'],
      },
    });
    // Model-default sends no explicit effort field, yet reasoning-capable Responses models
    // still require stateless encrypted-reasoning replay options.
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        modelId: 'gpt-5',
        reasoningEffort: 'default',
      }),
    ).toEqual({
      openai: {
        store: false,
        include: ['reasoning.encrypted_content'],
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

import {
  canonicalizeReasoningLevel,
  clearProviderOptionsCache,
  clearReasoningParamMapCache,
  providerOptionsCacheSize,
  PROVIDER_OPTIONS_CACHE_LIMIT,
  REASONING_PARAM_MAP_CACHE_LIMIT,
  reasoningParamMapCacheSize,
  resolveEconomyLevel,
  resolveEffectiveReasoningLevels,
} from '../index.js';

describe('ADR-0075 explicit reasoning levels and compile cache', () => {
  it('lets explicit reasoningLevels override catalog inference and treats [] as non-reasoning', () => {
    const explicit = resolveModelMeta({
      provider: 'openai',
      apiProtocol: 'openai_responses',
      modelId: 'gpt-4o',
      reasoningLevels: ['low', 'high'],
    });
    expect(explicit.reasoningLevels).toEqual(['low', 'high']);
    expect(explicit.capabilities.reasoning).toBe(true);
    expect(explicit.defaultReasoningLevel).toBe('high');

    const empty = resolveModelMeta({
      provider: 'openai',
      apiProtocol: 'openai_responses',
      modelId: 'gpt-5',
      reasoningLevels: [],
    });
    expect(empty.reasoningLevels).toEqual([]);
    expect(empty.capabilities.reasoning).toBe(false);
    expect(
      resolveEffectiveReasoningLevels({
        provider: 'openai',
        apiProtocol: 'openai_responses',
        modelId: 'gpt-4o',
        reasoningLevels: ['low', 'high'],
      }),
    ).toEqual(['low', 'high']);
  });

  it('canonicalizes off aliases to the model-declared off alias and rejects undeclared levels', () => {
    expect(canonicalizeReasoningLevel('off', ['disabled', 'low', 'high'])).toBe('disabled');
    expect(canonicalizeReasoningLevel('none', ['off', 'high'])).toBe('off');
    expect(canonicalizeReasoningLevel('high', ['off', 'low'])).toBeUndefined();
    expect(canonicalizeReasoningLevel('default', [])).toBe('default');
    // Non-reasoning models treat explicit off aliases as a neutral no-op for legacy/UI parity.
    expect(canonicalizeReasoningLevel('off', [])).toBe('default');
    expect(canonicalizeReasoningLevel('disabled', [])).toBe('default');
    expect(canonicalizeReasoningLevel('high', [])).toBeUndefined();
    expect(resolveEconomyLevel(['disabled', 'low', 'high'])).toBe('disabled');
    expect(resolveEconomyLevel(['low', 'high'])).toBe('low');
    expect(resolveEconomyLevel([])).toBeUndefined();
  });

  it('compiles explicit off aliases and caches parsed reasoning maps within the bound', () => {
    clearReasoningParamMapCache();
    expect(reasoningParamMapCacheSize()).toBe(0);
    const direct = '{"thinking": {"type": reasoningLevel}}';
    const route = {
      provider: 'openai_compatible' as const,
      apiProtocol: 'openai_chat' as const,
      modelId: 'relay-model',
      reasoningLevels: ['disabled', 'low', 'high'] as const,
      reasoningParamMap: direct,
    };
    expect(compileProviderRequestOptions({ ...route, reasoningEffort: 'off' })).toEqual({
      ailoraCompatible: { thinking: { type: 'disabled' } },
    });
    expect(reasoningParamMapCacheSize()).toBe(1);
    compileProviderRequestOptions({ ...route, reasoningEffort: 'high' });
    expect(reasoningParamMapCacheSize()).toBe(1);

    for (let i = 0; i < REASONING_PARAM_MAP_CACHE_LIMIT + 40; i += 1) {
      evaluateReasoningParamMap(`{"reasoning_effort":"level_${i}"}`, 'low');
    }
    expect(reasoningParamMapCacheSize()).toBeLessThanOrEqual(REASONING_PARAM_MAP_CACHE_LIMIT);
  });

  it('compiles rule/provider options once in a bounded cache and clones returned options', () => {
    clearProviderOptionsCache();
    expect(providerOptionsCacheSize()).toBe(0);
    const route = {
      provider: 'openai_compatible' as const,
      apiProtocol: 'openai_chat' as const,
      modelId: 'deepseek-v4.1-flash-1214',
      baseUrl: 'https://relay.example.com/v1',
      reasoningLevels: ['disabled', 'low', 'high', 'max'] as const,
      reasoningEffort: 'high' as const,
    };
    const first = compileProviderRequestOptions({ ...route, cacheKey: 'thread:1' });
    expect(first).toEqual({
      ailoraCompatible: {
        thinking: { type: 'enabled' },
        reasoning_effort: 'high',
        promptCacheKey: 'thread:1',
      },
    });
    expect(providerOptionsCacheSize()).toBe(1);
    const second = compileProviderRequestOptions({ ...route, cacheKey: 'thread:2' });
    expect(second).toEqual({
      ailoraCompatible: {
        thinking: { type: 'enabled' },
        reasoning_effort: 'high',
        promptCacheKey: 'thread:2',
      },
    });
    expect(providerOptionsCacheSize()).toBe(1);
    // Mutating a returned object must not corrupt the cached compiled base.
    (second as Record<string, Record<string, unknown>>)['ailoraCompatible']!['thinking'] = {
      type: 'tampered',
    };
    expect(compileProviderRequestOptions({ ...route, cacheKey: 'thread:3' })).toEqual({
      ailoraCompatible: {
        thinking: { type: 'enabled' },
        reasoning_effort: 'high',
        promptCacheKey: 'thread:3',
      },
    });
    for (let i = 0; i < PROVIDER_OPTIONS_CACHE_LIMIT + 30; i += 1) {
      compileProviderRequestOptions({
        ...route,
        modelId: `relay-model-${i}`,
        reasoningLevels: ['disabled', 'low', 'high', 'max'],
        reasoningEffort: 'high',
      });
    }
    expect(providerOptionsCacheSize()).toBeLessThanOrEqual(PROVIDER_OPTIONS_CACHE_LIMIT);
  });

  it('normalizes Anthropic/OpenAI/Google reasoning options strictly to SDK enums and honors off/disabled/none across every bundled chat model', () => {
    // 1. Toggle-only Anthropic-compatible models omit invalid `effort: 'enabled'`
    expect(
      compileProviderRequestOptions({
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'deepseek-reasoner',
        reasoningEffort: 'enabled',
      }),
    ).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'enabled', budgetTokens: 16_384 },
      },
    });
    expect(
      compileProviderRequestOptions({
        provider: 'anthropic',
        apiProtocol: 'anthropic_messages',
        modelId: 'deepseek-reasoner',
        reasoningEffort: 'disabled',
      }),
    ).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'disabled' },
      },
    });

    // 2. Level-only Anthropic models (Claude 5 / Kimi / Qwen) disable thinking cleanly on off/disabled/none
    for (const modelId of ['claude-opus-5', 'claude-sonnet-5', 'kimi-k3', 'qwen3.8-max']) {
      for (const offLevel of ['off', 'disabled', 'none'] as const) {
        const compiled = compileProviderRequestOptions({
          provider: 'anthropic',
          apiProtocol: 'anthropic_messages',
          modelId,
          reasoningEffort: offLevel,
        });
        expect(compiled?.['anthropic'], `${modelId}@${offLevel}`).toEqual({
          cacheControl: { type: 'ephemeral' },
          thinking: { type: 'disabled' },
        });
      }
    }

    // 3. `minimal` on anthropic_messages normalizes cleanly to valid `'low'`
    const qwenMinimal = compileProviderRequestOptions({
      provider: 'anthropic',
      apiProtocol: 'anthropic_messages',
      modelId: 'qwen3.8-omni-flash',
      reasoningEffort: 'minimal',
    });
    expect(qwenMinimal?.['anthropic']?.['effort']).toBe('low');

    // 4. `openai_chat` (provider: 'openai') normalizes `'enabled'` -> `'high'` and off aliases cleanly
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        apiProtocol: 'openai_chat',
        modelId: 'gpt-5.4',
        reasoningEffort: 'enabled',
      })?.['openai']?.['reasoningEffort'],
    ).toBe('high');
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        apiProtocol: 'openai_chat',
        modelId: 'qwen3.8-max',
        reasoningEffort: 'enabled',
      })?.['openai']?.['reasoningEffort'],
    ).toBe('high');
    expect(
      compileProviderRequestOptions({
        provider: 'openai',
        apiProtocol: 'openai_chat',
        modelId: 'gpt-5.4',
        reasoningEffort: 'off',
      })?.['openai']?.['reasoningEffort'],
    ).toBe('none');

    // 5. Exhaustive catalog-wide validation across every bundled chat model and every declared level + off aliases
    const validAnthropicEfforts = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
    const validBetweenToolsEfforts = new Set(['low', 'medium', 'high']);
    const validAnthropicThinkingTypes = new Set([
      'adaptive',
      'enabled',
      'disabled',
      'between_tools',
    ]);
    const validOpenAiEfforts = new Set([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    const validGoogleLevels = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

    const chatModels = BUNDLED_CATALOG.models.filter((m) => m.kind === 'chat');
    expect(chatModels.length).toBeGreaterThan(20);

    for (const model of chatModels) {
      const levels = Array.from(
        new Set([...(model.reasoningLevels ?? []), 'off', 'disabled', 'none', 'enabled'] as const),
      );

      for (const level of levels) {
        // Anthropic Messages
        const anth = compileProviderRequestOptions({
          provider: 'anthropic',
          apiProtocol: 'anthropic_messages',
          modelId: model.id,
          reasoningEffort: level,
        })?.['anthropic'];
        if (anth) {
          const thinking = anth['thinking'] as { type?: string } | undefined;
          if (thinking?.type !== undefined) {
            expect(
              validAnthropicThinkingTypes.has(thinking.type),
              `${model.id} anthropic thinking.type=${thinking.type} at ${level}`,
            ).toBe(true);
          }
          if (anth['effort'] !== undefined) {
            const allowed =
              thinking?.type === 'between_tools' ? validBetweenToolsEfforts : validAnthropicEfforts;
            expect(
              allowed.has(String(anth['effort'])),
              `${model.id} anthropic effort=${String(anth['effort'])} at ${level}`,
            ).toBe(true);
          }
          if (level === 'off' || level === 'disabled' || level === 'none') {
            expect(
              thinking?.type === undefined || thinking.type === 'disabled',
              `${model.id} anthropic off turned thinking on (${thinking?.type}) at ${level}`,
            ).toBe(true);
            expect(
              anth['effort'],
              `${model.id} anthropic effort leaked at ${level}`,
            ).toBeUndefined();
          }
        }

        // OpenAI Chat & OpenAI Responses
        for (const apiProtocol of ['openai_chat', 'openai_responses'] as const) {
          const oai = compileProviderRequestOptions({
            provider: 'openai',
            apiProtocol,
            modelId: model.id,
            reasoningEffort: level,
          })?.['openai'];
          if (oai?.['reasoningEffort'] !== undefined) {
            expect(
              validOpenAiEfforts.has(String(oai['reasoningEffort'])),
              `${model.id} ${apiProtocol} reasoningEffort=${String(oai['reasoningEffort'])} at ${level}`,
            ).toBe(true);
          }
        }

        // Google GenAI
        const goog = compileProviderRequestOptions({
          provider: 'google',
          apiProtocol: 'google_genai',
          modelId: model.id,
          reasoningEffort: level,
        })?.['google'];
        const tc = goog?.['thinkingConfig'] as { thinkingLevel?: string } | undefined;
        if (tc?.thinkingLevel !== undefined) {
          expect(
            validGoogleLevels.has(tc.thinkingLevel),
            `${model.id} google thinkingLevel=${tc.thinkingLevel} at ${level}`,
          ).toBe(true);
        }
      }
    }
  });
});
