import { embed, generateText, type EmbeddingModel } from 'ai';
import { AiloraError } from '@ailora/protocol';
import { fetchWithSsrfGuard } from '../vault/index.js';
import {
  assertCandidateEndpointSafe,
  buildProviderOptionsForRoute,
  classifyErrorDetails,
  createLanguageModelForRoute,
  createLanguageModelWithSecret,
  createSsrfGuardedProviderFetch,
  estimateCostUsd,
  inferModelCapabilities,
  type ModelRouteCandidate,
  type ModelScenario,
  type ModelTier,
} from './catalog.js';
import { profileToCandidate, type PersistedModelConfig } from './config-store.js';
import {
  deriveUsageScope,
  isRunawayStreamBreaker,
  resolveLayerFromRequest,
  sleepWithAbort,
  type EmbedRequest,
  type EmbedResponse,
  type ModelGatewayOptions,
  type TestProfileInput,
  type UsageRowEntry,
} from './gateway-helpers.js';
import { hasFailedCandidateSignature, type GatewayRoutingState } from './gateway-routing.js';
import { resolveBindingForCandidate, type ResolvedModelBinding } from './model-binding.js';
import { assertReasoningOutputBudget, resolveMaxOutputTokensForBinding } from './output-budget.js';

export interface GatewayMediaDeps {
  readonly options: ModelGatewayOptions;
  readonly getModelConfig: () => PersistedModelConfig;
  readonly assertModelConfigHealthy: () => void;
  readonly getBindingsForScenario: (
    scenario: ModelScenario,
    fallbackTier: Exclude<ModelTier, 'embedding'>,
  ) => readonly ResolvedModelBinding[];
  readonly getCandidates: (tier: ModelTier) => readonly ModelRouteCandidate[];
  readonly getEmbeddingModel: (route: ModelRouteCandidate) => Promise<EmbeddingModel>;
  readonly routing: GatewayRoutingState;
  readonly maxAttemptsPerRoute: number;
  readonly recordUsageRow: (entry: UsageRowEntry) => void;
}

export async function executeTestConnection(
  deps: GatewayMediaDeps,
  input: TestProfileInput = {},
): Promise<{
  readonly ok: boolean;
  readonly model?: string | undefined;
  readonly provider?: string | undefined;
  readonly latency_ms: number;
  readonly message?: string | undefined;
}> {
  const started = performance.now();
  const modelConfig = deps.getModelConfig();
  let candidate: ModelRouteCandidate | undefined;
  let binding: ResolvedModelBinding | undefined;
  try {
    if (input.profileId) {
      const found = modelConfig.studio.profiles.find((p) => p.id === input.profileId);
      if (found) candidate = profileToCandidate(found);
    }

    let explicitDraftWithoutSecret = false;
    if (!candidate && input.provider && input.modelId) {
      const inferredMeta = inferModelCapabilities({
        provider: input.provider,
        modelId: input.modelId,
        ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
        ...(input.apiProtocol !== undefined ? { apiProtocol: input.apiProtocol } : {}),
      });
      explicitDraftWithoutSecret = !input.apiKey?.trim() && !input.credentialHandle;
      candidate = {
        provider: input.provider,
        apiProtocol: input.apiProtocol ?? inferredMeta.protocol,
        modelId: input.modelId,
        credentialHandle: input.credentialHandle ?? 'cred://custom',
        baseUrl: input.baseUrl,
        allowPrivateHost: input.allowPrivateHost,
        reasoningEffort: input.reasoningEffort,
        ...(input.reasoningLevels !== undefined ? { reasoningLevels: input.reasoningLevels } : {}),
        ...(input.reasoningParamMap !== undefined
          ? { reasoningParamMap: input.reasoningParamMap }
          : {}),
        inputCostPer1M: 0,
        outputCostPer1M: 0,
      };
    }

    if (!candidate) {
      binding = deps.getBindingsForScenario('dialogue', 'balanced')[0];
      candidate = binding?.candidate;
    } else if (candidate) {
      const resolved = resolveBindingForCandidate(candidate, 'dialogue', undefined);
      if (resolved === null) {
        const level = candidate.reasoningEffort ?? 'default';
        throw new AiloraError(
          'ERR_LLM_INVALID',
          `Model "${candidate.modelId}" does not declare reasoning level "${level}"`,
        );
      }
      binding = resolved;
      candidate = resolved.candidate;
    }
    if (!candidate || !binding) {
      return {
        ok: false,
        latency_ms: 0,
        message: '尚未配置可用模型，请先填入接口地址与密钥。',
      };
    }

    const inlineSecret = input.apiKey?.trim();
    const keylessLocalRuntime =
      explicitDraftWithoutSecret &&
      candidate.allowPrivateHost === true &&
      Boolean(candidate.baseUrl);

    if (!inlineSecret && !keylessLocalRuntime) {
      if (explicitDraftWithoutSecret) {
        throw new AiloraError(
          'ERR_AUTH_FORBIDDEN',
          'Supply an inline api_key or a saved provider credential_handle to test a custom model endpoint',
        );
      }
      deps.options.vault.assertHandleUsableInNamespace(candidate.credentialHandle, 'model', {
        allowUnboundNew: true,
      });
      if (input.baseUrl?.trim()) {
        const normalizeEp = (raw: string | undefined): string | null => {
          if (!raw?.trim()) return null;
          try {
            const u = new URL(raw.trim());
            return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, '') || '/'}`;
          } catch {
            return null;
          }
        };
        const requestedEp = normalizeEp(input.baseUrl);
        const savedProviders = modelConfig.providersV2.providers.filter(
          (p) => p.credentialHandle === candidate!.credentialHandle,
        );
        const epAllowed =
          requestedEp !== null &&
          savedProviders.length > 0 &&
          savedProviders.some((p) => normalizeEp(p.baseUrl) === requestedEp);
        if (!epAllowed) {
          throw new AiloraError(
            'ERR_AUTH_FORBIDDEN',
            'Stored model credentials can only be tested against their saved provider endpoint; supply an inline api_key to test a new endpoint URL',
          );
        }
      }
    }

    const effectiveInlineSecret =
      inlineSecret || (keylessLocalRuntime ? 'local-ollama' : undefined);
    const model = deps.options.resolveLanguageModel
      ? await deps.options.resolveLanguageModel(candidate)
      : effectiveInlineSecret
        ? await createLanguageModelWithSecret(
            candidate,
            effectiveInlineSecret,
            deps.options.allowPrivateEgressHosts,
          )
        : await createLanguageModelForRoute(
            candidate,
            deps.options.vault,
            deps.options.allowPrivateEgressHosts,
          );

    const providerOptions = buildProviderOptionsForRoute(candidate);
    const testMaxOutputTokens = resolveMaxOutputTokensForBinding(binding, 16, {
      scenario: 'dialogue',
      providerOptions,
    });
    assertReasoningOutputBudget({
      binding,
      providerOptions,
      maxOutputTokens: testMaxOutputTokens,
      requestedMaxOutputTokens: 16,
    });
    await generateText({
      model,
      prompt: 'Reply ONLY with "OK".',
      maxRetries: 0,
      maxOutputTokens: testMaxOutputTokens,
      ...(providerOptions !== undefined ? { providerOptions } : {}),
    });

    const latencyMs = Math.max(1, Math.round(performance.now() - started));

    return {
      ok: true,
      model: candidate.modelId,
      provider: candidate.provider,
      latency_ms: latencyMs,
    };
  } catch (err) {
    if (err instanceof AiloraError && err.code === 'ERR_AUTH_FORBIDDEN') {
      throw err;
    }
    const latencyMs = Math.max(1, Math.round(performance.now() - started));
    return {
      ok: false,
      latency_ms: latencyMs,
      message: err instanceof Error ? err.message : '连接模型失败，请检查密钥与地址。',
    };
  }
}

export async function executeGenerateAvatarImage(
  deps: GatewayMediaDeps,
  params: {
    readonly prompt: string;
    readonly size?: '512x512' | '1024x1024' | undefined;
    readonly traceId: string;
    readonly runId?: string | undefined;
  },
): Promise<{ readonly bytes: Buffer; readonly mimeType: string } | null> {
  deps.assertModelConfigHealthy();
  const modelConfig = deps.getModelConfig();
  const media = modelConfig.studio.mediaGeneration;
  if (!media || !media.enabled) return null;
  if (!deps.options.vault.isUnlocked) return null;

  const linkedProfile = media.profileId
    ? modelConfig.studio.profiles.find((p) => p.id === media.profileId)
    : undefined;
  const resolvedHandle = linkedProfile?.credentialHandle ?? media.credentialHandle;
  const resolvedModelId = media.modelId.trim() || linkedProfile?.modelId || 'dall-e-3';
  const resolvedProvider = linkedProfile?.provider ?? media.provider;
  const resolvedAllowPrivate = linkedProfile?.allowPrivateHost ?? media.allowPrivateHost ?? false;

  const apiKey = deps.options.vault.getSecretForNamespace(resolvedHandle, 'model');
  const rawBase =
    media.baseUrl?.trim() || linkedProfile?.baseUrl?.trim() || 'https://api.openai.com/v1';
  const endpoint = `${rawBase.replace(/\/+$/, '')}/images/generations`;
  const guardedFetch = createSsrfGuardedProviderFetch(
    { baseUrl: endpoint, allowPrivateHost: resolvedAllowPrivate },
    deps.options.allowPrivateEgressHosts ?? [],
  );

  const startedAt = performance.now();
  const res = await guardedFetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: resolvedModelId,
      prompt: params.prompt,
      n: 1,
      size: params.size ?? '512x512',
      response_format: 'b64_json',
    }),
  });

  if (!res.ok) {
    throw new AiloraError('ERR_LLM_INVALID', `Image generation returned HTTP ${res.status}`, {
      traceId: params.traceId,
      httpStatus: res.status,
    });
  }

  const payload = (await res.json()) as {
    data?: Array<{ b64_json?: string; url?: string }>;
  };
  const first = payload.data?.[0];
  let bytes: Buffer | null = null;
  let mimeType = 'image/png';
  const MAX_AVATAR_IMAGE_BYTES = 20 * 1024 * 1024;
  if (first?.b64_json) {
    const pad = first.b64_json.endsWith('==') ? 2 : first.b64_json.endsWith('=') ? 1 : 0;
    const estimatedBytes = Math.floor((first.b64_json.length * 3) / 4) - pad;
    if (estimatedBytes > MAX_AVATAR_IMAGE_BYTES) {
      throw new AiloraError(
        'ERR_LLM_INVALID',
        `Generated image exceeded ${MAX_AVATAR_IMAGE_BYTES} byte limit`,
        { traceId: params.traceId },
      );
    }
    bytes = Buffer.from(first.b64_json, 'base64');
    if (bytes.byteLength > MAX_AVATAR_IMAGE_BYTES) {
      throw new AiloraError(
        'ERR_LLM_INVALID',
        `Generated image exceeded ${MAX_AVATAR_IMAGE_BYTES} byte limit`,
        { traceId: params.traceId },
      );
    }
  } else if (first?.url) {
    const normalizeOrigin = (rawUrl: string): string => {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        return parsed.origin.toLowerCase();
      } catch {
        return '';
      }
    };
    const configuredMediaOrigin = normalizeOrigin(rawBase);
    const imageOrigin = normalizeOrigin(first.url);
    // Never let a local/LAN image provider pivot image downloads to another port or host
    // (for example http://127.0.0.1:8188 -> http://127.0.0.1:9222/json): only inherit
    // allowPrivateHost when the image URL stays on the exact configured provider origin.
    const allowImagePrivateHost =
      resolvedAllowPrivate &&
      Boolean(configuredMediaOrigin) &&
      imageOrigin === configuredMediaOrigin;
    const effectiveImageAllow = await assertCandidateEndpointSafe(
      { baseUrl: first.url, allowPrivateHost: allowImagePrivateHost },
      deps.options.allowPrivateEgressHosts ?? [],
      { skipValidateOutbound: true },
    );
    const { response: imgRes } = await fetchWithSsrfGuard(first.url, {
      allowPrivateHosts: effectiveImageAllow,
      maxRedirects: 2,
      onRedirect: async (nextTarget) => {
        const nextOrigin = normalizeOrigin(nextTarget.url.toString());
        const allowRedirectPrivate =
          resolvedAllowPrivate &&
          Boolean(configuredMediaOrigin) &&
          nextOrigin === configuredMediaOrigin;
        await assertCandidateEndpointSafe(
          { baseUrl: nextTarget.url.toString(), allowPrivateHost: allowRedirectPrivate },
          deps.options.allowPrivateEgressHosts ?? [],
        );
      },
    });
    if (!imgRes.ok) {
      await imgRes.body?.cancel().catch(() => undefined);
    } else {
      mimeType = imgRes.headers.get('content-type')?.split(';')[0] ?? 'image/png';
      if (imgRes.body) {
        const reader = imgRes.body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              total += value.byteLength;
              if (total > MAX_AVATAR_IMAGE_BYTES) {
                await reader.cancel().catch(() => undefined);
                throw new AiloraError(
                  'ERR_LLM_INVALID',
                  `Generated image exceeded ${MAX_AVATAR_IMAGE_BYTES} byte limit`,
                  { traceId: params.traceId },
                );
              }
              chunks.push(Buffer.from(value));
            }
          }
        } finally {
          reader.releaseLock();
        }
        bytes = Buffer.concat(chunks, total);
      } else {
        bytes = Buffer.from(await imgRes.arrayBuffer());
        if (bytes.byteLength > MAX_AVATAR_IMAGE_BYTES) {
          throw new AiloraError(
            'ERR_LLM_INVALID',
            `Generated image exceeded ${MAX_AVATAR_IMAGE_BYTES} byte limit`,
            { traceId: params.traceId },
          );
        }
      }
    }
  }

  if (!bytes || bytes.length === 0) {
    return null;
  }

  deps.recordUsageRow({
    runId: params.runId,
    plane: 'interaction',
    layer: 'worker',
    usageScope: 'sidecar',
    provider: resolvedProvider,
    model: resolvedModelId,
    inputTokens: 0,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheStatus: 'unknown',
    latencyMs: Math.max(1, Math.round(performance.now() - startedAt)),
    costUsd: 0,
  });

  return { bytes, mimeType };
}

export async function executeEmbed(
  deps: GatewayMediaDeps,
  req: EmbedRequest,
): Promise<EmbedResponse> {
  deps.assertModelConfigHealthy();
  const candidates = deps.routing.filterCandidatesByCooldown(deps.getCandidates('embedding'));
  if (candidates.length === 0) {
    throw new AiloraError('ERR_LLM_INVALID', 'No embedding model configured', {
      details: { reason: 'unconfigured' },
    });
  }

  const layer = resolveLayerFromRequest(req.layer, req.plane);
  let lastError: AiloraError | null = null;
  const failedSignatures = new Set<string>();

  for (const candidate of candidates) {
    if (
      hasFailedCandidateSignature(failedSignatures, candidate) &&
      deps.routing.isRouteCooling(candidate)
    ) {
      continue;
    }
    for (let attempt = 1; attempt <= deps.maxAttemptsPerRoute; attempt++) {
      const startedAt = performance.now();
      try {
        const model = await deps.getEmbeddingModel(candidate);
        const res = await embed({
          model,
          value: req.value,
          maxRetries: 0,
          ...(req.dimensions !== undefined ? { providerOptions: {} } : {}),
          ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
        });

        const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
        const inputTokens = res.usage.tokens;
        const costUsd = estimateCostUsd(candidate, {
          inputTokens,
          outputTokens: 0,
          cacheReadTokens: 0,
          timestamp: new Date().toISOString(),
        });

        deps.recordUsageRow({
          runId: req.runId,
          plane: req.plane,
          layer,
          usageScope: deriveUsageScope(req, layer),
          provider: candidate.provider,
          model: candidate.modelId,
          inputTokens,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheStatus: 'unknown',
          latencyMs,
          costUsd,
        });

        deps.routing.clearRouteCooldown(candidate);
        return {
          embedding: res.embedding,
          provider: candidate.provider,
          model: candidate.modelId,
          inputTokens,
          costUsd,
          latencyMs,
        };
      } catch (err) {
        const details = classifyErrorDetails(err, req.traceId);
        if (req.abortSignal?.aborted) {
          throw details.error;
        }
        lastError = details.error;
        if (details.cooldownMs > 0) {
          const signature = deps.routing.markRouteCooldown(
            candidate,
            details.errorClass,
            details.cooldownMs,
          );
          failedSignatures.add(signature);
        }
        const retrySameRoute =
          details.error.retryable &&
          !isRunawayStreamBreaker(details) &&
          details.errorClass !== 'auth' &&
          details.errorClass !== 'billing' &&
          details.errorClass !== 'quota' &&
          attempt < deps.maxAttemptsPerRoute;
        if (retrySameRoute) {
          await sleepWithAbort(deps.routing.computeRetryDelayMs(attempt, details), req.abortSignal);
          continue;
        }
        break;
      }
    }
  }

  throw lastError ?? new AiloraError('ERR_LLM_INVALID', 'No embedding model routes succeeded');
}
