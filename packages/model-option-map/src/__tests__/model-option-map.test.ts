import { describe, expect, it } from 'vitest';
import {
  BUNDLED_CATALOG,
  CelSyntaxError,
  applyCatalogOverlay,
  applyMergePatch,
  compileProviderRequestOptions,
  composeMatchedRulePatches,
  detectRuleConflicts,
  evaluateCelExpression,
  findProviderTemplate,
  resolveModelMeta,
  validateCelExpression,
  verifyAndParseCatalogSync,
  type ModelOptionRule,
} from '../index.js';

describe('@ailora/model-option-map CEL & RFC 7396 Merge Patch', () => {
  it('evaluates restricted CEL expressions deterministically without eval', () => {
    const ctx = {
      provider: 'openai_compatible',
      templateId: 'deepseek',
      apiProtocol: 'openai_chat',
      modelId: 'deepseek-reasoner',
      reasoningEffort: 'high',
      contextWindow: 128_000,
    };

    expect(
      evaluateCelExpression(
        "provider == 'openai_compatible' && modelId.contains('reasoner') && !(reasoningEffort in ['off', 'default'])",
        ctx,
      ),
    ).toBe(true);
    expect(
      evaluateCelExpression("modelId.startsWith('deepseek-') && contextWindow >= 128000", ctx),
    ).toBe(true);
    expect(evaluateCelExpression("modelId.matches('^deepseek-(?:r1|reasoner)$')", ctx)).toBe(true);
    expect(evaluateCelExpression('has(templateId) && size(modelId) > 5', ctx)).toBe(true);
    expect(validateCelExpression("apiProtocol == 'openai_responses'").valid).toBe(true);
    expect(() => evaluateCelExpression('unknown((', ctx)).toThrowError(CelSyntaxError);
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
        when: 'true',
        mergePatch: { openai: { reasoningEffort: 'low', foo: 'bar' } },
      },
      {
        id: 'tier5-override',
        tier: 'modelRules',
        when: 'true',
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
        when: 'true',
        mergePatch: { openai: { reasoningEffort: 'low' } },
      },
      {
        id: 'dup-b',
        tier: 'modelApiRules',
        when: 'true',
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
        reasoningEffort: 'high',
        cacheKey: 'ailora:chat:branch_1',
      }),
    ).toEqual({
      ailoraCompatible: {
        reasoningEffort: 'high',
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
    ).toBeUndefined();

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

  it('applies sparse user overlays and rejects stale/invalid catalog sync envelopes fail-closed', async () => {
    const merged = applyCatalogOverlay(BUNDLED_CATALOG, {
      version: 1,
      disabledTemplateIds: ['ollama'],
      modelOverrides: [
        {
          id: 'openai/gpt-4o',
          maxOutputTokens: 32_768,
        },
      ],
    });
    expect(merged.templates.some((t) => t.id === 'ollama')).toBe(false);
    expect(
      resolveModelMeta({ provider: 'openai', modelId: 'gpt-4o', catalog: merged }).maxOutputTokens,
    ).toBe(32_768);

    const stale = await verifyAndParseCatalogSync(
      {
        schemaVersion: 1,
        catalogId: 'ailora-bundled',
        revision: BUNDLED_CATALOG.revision,
        etag: '"rev-same"',
        keyId: 'k1',
        signature: 'sig',
        payloadJson: JSON.stringify(BUNDLED_CATALOG),
      },
      {
        currentRevision: BUNDLED_CATALOG.revision,
        expectedCatalogId: 'ailora-bundled',
      },
    );
    expect(stale.accepted).toBe(false);
    expect(stale.reason).toBe('stale_or_rollback_revision');

    const badSig = await verifyAndParseCatalogSync(
      {
        schemaVersion: 1,
        catalogId: 'ailora-bundled',
        revision: BUNDLED_CATALOG.revision + 1,
        etag: '"rev-next"',
        keyId: 'k1',
        signature: 'deadbeef',
        payloadJson: JSON.stringify({ ...BUNDLED_CATALOG, revision: BUNDLED_CATALOG.revision + 1 }),
      },
      {
        currentRevision: BUNDLED_CATALOG.revision,
        expectedCatalogId: 'ailora-bundled',
        verifySignature: () => false,
      },
    );
    expect(badSig.accepted).toBe(false);
    expect(badSig.reason).toBe('invalid_signature');
  });
});
