import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  embed,
  generateText,
  stepCountIs,
  streamText,
  type EmbeddingModel,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import { AiloraError, CredentialHandleSchema } from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import { validateOutboundUrl, type SealedVault, type SecretRedactor } from '../vault/index.js';
import {
  buildProviderOptionsForRoute,
  classifyModelError,
  createEmbeddingModelForRoute,
  createLanguageModelForRoute,
  createLanguageModelWithSecret,
  estimateCostUsd,
  inferModelCapabilities,
  resolveApiProtocol,
  type ApiProtocol,
  type InferredModelMeta,
  type ModelRouteCandidate,
  type ModelScenario,
  type ModelTier,
  type ProviderKind,
  type ReasoningEffort,
  type TierCatalog,
} from './catalog.js';
import {
  loadModelStudioConfig,
  loadPersistedTierCatalog,
  profileToCandidate,
  synthesizeStudioFromCatalog,
  validateAndPersistModelStudio,
  validateAndPersistTierCatalog,
  type ModelStudioConfig,
} from './config-store.js';
import { OtelGenAiAdapter } from './otel-adapter.js';

export type ServerPlane = 'interaction' | 'orchestrator' | 'capabilities' | 'steward';
export type { ModelScenario };

export interface ModelGatewayOptions {
  readonly db: DatabaseSync;
  readonly vault: SealedVault;
  readonly catalog: TierCatalog;
  readonly allowPrivateEgressHosts?: readonly string[] | undefined;
  readonly redactor?: SecretRedactor | undefined;
  readonly otel?: OtelGenAiAdapter | undefined;
  readonly maxAttemptsPerRoute?: number | undefined;
  readonly baseBackoffMs?: number | undefined;
  readonly resolveLanguageModel?:
    ((route: ModelRouteCandidate) => Promise<LanguageModel> | LanguageModel) | undefined;
  readonly resolveEmbeddingModel?:
    ((route: ModelRouteCandidate) => Promise<EmbeddingModel> | EmbeddingModel) | undefined;
}

export interface GenerateChatRequest {
  readonly tier: Exclude<ModelTier, 'embedding'>;
  readonly scenario?: ModelScenario | undefined;
  readonly plane: ServerPlane;
  readonly traceId: string;
  readonly runId?: string | undefined;
  readonly system?: string | undefined;
  readonly prompt?: string | undefined;
  readonly messages?: ModelMessage[] | undefined;
  readonly tools?: ToolSet | undefined;
  readonly maxSteps?: number | undefined;
  readonly onStepFinish?: ((step: { readonly toolNames: readonly string[] }) => void) | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly temperature?: number | undefined;
  readonly disableReasoning?: boolean | undefined;
  readonly cacheKey?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export interface GenerateChatResponse {
  readonly text: string;
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly costUsd: number;
  readonly latencyMs: number;
}

export interface StreamChatHandle {
  readonly provider: string;
  readonly model: string;
  readonly textStream: AsyncIterable<string>;
  finalize(): Promise<GenerateChatResponse>;
}

export interface EmbedRequest {
  readonly plane: ServerPlane;
  readonly traceId: string;
  readonly runId?: string | undefined;
  readonly value: string;
  readonly dimensions?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export interface EmbedResponse {
  readonly embedding: readonly number[];
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly costUsd: number;
  readonly latencyMs: number;
}

export interface UsageSummaryRow {
  readonly plane: ServerPlane;
  readonly provider: string;
  readonly model: string;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly costUsd: number;
}

export interface UsageBreakdownReport {
  readonly totals: {
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cache_hit_rate: number;
    readonly cost_usd: number;
  };
  readonly by_plane: readonly {
    readonly plane: ServerPlane;
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cost_usd: number;
  }[];
  readonly by_model: readonly UsageSummaryRow[];
}

export interface TestProfileInput {
  readonly profileId?: string | undefined;
  readonly provider?: ProviderKind | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelId?: string | undefined;
  readonly credentialHandle?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly allowPrivateHost?: boolean | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
}

function normalizeUsage(usage: LanguageModelUsage | undefined): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
} {
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens ?? 0,
    cacheWriteTokens: usage?.inputTokenDetails?.cacheWriteTokens ?? 0,
    reasoningTokens: usage?.outputTokenDetails?.reasoningTokens ?? 0,
  };
}

export function applyProviderCacheHints(
  route: Pick<ModelRouteCandidate, 'provider' | 'modelId' | 'apiProtocol' | 'capabilities'>,
  system: string | undefined,
  messages: ModelMessage[] | undefined,
): {
  readonly system: string | undefined;
  readonly messages: ModelMessage[] | undefined;
} {
  if (!messages || messages.length === 0) {
    return { system, messages };
  }
  const protocol = resolveApiProtocol(route.provider, route.apiProtocol);
  const cachingEnabled = route.capabilities?.promptCaching ?? true;
  if (protocol !== 'anthropic_messages' || !cachingEnabled) {
    return { system, messages };
  }

  const annotated: ModelMessage[] = messages.map((m) => ({ ...m }));
  let nextSystem = system;

  if (nextSystem && nextSystem.length >= 1024) {
    annotated.unshift({
      role: 'system',
      content: nextSystem,
      providerOptions: {
        anthropic: {
          cacheControl: { type: 'ephemeral' },
        },
      },
    });
    nextSystem = undefined;
  }

  if (messages.length >= 4) {
    const bpIdx = annotated.length - 2;
    const bpMsg = annotated[bpIdx];
    if (bpMsg) {
      annotated[bpIdx] = {
        ...bpMsg,
        providerOptions: {
          ...(bpMsg.providerOptions ?? {}),
          anthropic: {
            ...((bpMsg.providerOptions?.['anthropic'] as Record<string, unknown> | undefined) ??
              {}),
            cacheControl: { type: 'ephemeral' },
          },
        },
      } as ModelMessage;
    }
  }

  return { system: nextSystem, messages: annotated };
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiloraError('ERR_LLM_TIMEOUT', 'Aborted before retry backoff'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AiloraError('ERR_LLM_TIMEOUT', 'Aborted during retry backoff'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function extractStepToolNames(step: {
  readonly toolCalls?: readonly { toolName: string }[];
}): string[] {
  return (step.toolCalls ?? []).map((tc) => tc.toolName);
}

/**
 * Unified AI SDK Core gateway (`apps/server/src/llm/`) serving as the sole write authority
 * for SQLite `model_usage`, fallback routing, multi-profile studio configs, and `gen_ai.*` telemetry.
 */
export class ModelGateway {
  private readonly otel: OtelGenAiAdapter;
  private readonly maxAttemptsPerRoute: number;
  private readonly baseBackoffMs: number;
  private activeCatalog: TierCatalog;
  private studioConfig: ModelStudioConfig;

  constructor(private readonly options: ModelGatewayOptions) {
    this.otel = options.otel ?? new OtelGenAiAdapter({ redactor: options.redactor });
    this.maxAttemptsPerRoute = options.maxAttemptsPerRoute ?? 2;
    this.baseBackoffMs = options.baseBackoffMs ?? 150;
    this.activeCatalog = loadPersistedTierCatalog(options.db) ?? options.catalog;
    this.studioConfig = loadModelStudioConfig(options.db, this.activeCatalog);
  }

  getCatalog(): TierCatalog {
    return this.activeCatalog;
  }

  getStudioConfig(): ModelStudioConfig {
    return this.studioConfig;
  }

  getVaultStatus(): {
    readonly vault_unlocked: boolean;
    readonly configured_handles: readonly string[];
  } {
    if (!this.options.vault.isUnlocked) {
      return { vault_unlocked: false, configured_handles: [] };
    }
    return {
      vault_unlocked: true,
      configured_handles: this.options.vault.listHandles(),
    };
  }

  isTierReady(tier: Exclude<ModelTier, 'embedding'>): boolean {
    const candidates = this.activeCatalog[tier];
    if (!candidates || candidates.length === 0) return false;
    if (this.options.resolveLanguageModel) return true;
    if (!this.options.vault.isUnlocked) return false;
    const configured = new Set(this.options.vault.listHandles());
    return candidates.some((c) => configured.has(c.credentialHandle));
  }

  isScenarioReady(scenario: ModelScenario): boolean {
    const tier: Exclude<ModelTier, 'embedding'> =
      scenario === 'creation'
        ? 'deep'
        : scenario === 'quick' || scenario === 'steward' || scenario === 'watch'
          ? 'fast_cheap'
          : 'balanced';
    return this.isTierReady(tier);
  }

  hasMediaGenerationReady(): boolean {
    const media = this.studioConfig.mediaGeneration;
    if (!media || !media.enabled) return false;
    if (this.options.resolveLanguageModel) return true;
    if (!this.options.vault.isUnlocked) return false;
    const linked = media.profileId
      ? this.studioConfig.profiles.find((p) => p.id === media.profileId)
      : undefined;
    const handle = linked?.credentialHandle ?? media.credentialHandle;
    return this.options.vault.listHandles().includes(handle);
  }

  getPrimaryRouteMeta(
    scenario: ModelScenario,
    fallbackTier: Exclude<ModelTier, 'embedding'> = 'balanced',
  ): {
    readonly route: ModelRouteCandidate | null;
    readonly inferred: InferredModelMeta;
  } {
    let route: ModelRouteCandidate | undefined;
    try {
      route = this.getCandidatesForScenario(scenario, fallbackTier)[0];
    } catch {
      route = undefined;
    }
    if (!route) {
      return {
        route: null,
        inferred: inferModelCapabilities({
          provider: 'openai_compatible',
          modelId: 'default-chat',
        }),
      };
    }
    return { route, inferred: inferModelCapabilities(route) };
  }

  unlockOrInitializeVault(masterKey: string): {
    readonly vault_unlocked: boolean;
    readonly configured_handles: readonly string[];
  } {
    this.options.vault.unlockOrCreate(masterKey);
    appendAuditLog(this.options.db, {
      actor: 'user',
      plane: 'vault',
      action: 'vault.unlocked_via_settings',
      targetRef: 'vault/vault.enc',
      metadata: { handle_count: this.options.vault.listHandles().length },
    });
    return this.getVaultStatus();
  }

  setCredential(handle: string, plaintextSecret: string): readonly string[] {
    const validatedHandle = CredentialHandleSchema.parse(handle);
    const trimmed = plaintextSecret.trim();
    if (!trimmed) {
      throw new AiloraError('ERR_VALIDATION', 'API credential cannot be empty');
    }
    this.options.vault.setSecret(validatedHandle, trimmed);
    appendAuditLog(this.options.db, {
      actor: 'user',
      plane: 'vault',
      action: 'vault.credential.upserted',
      targetRef: validatedHandle,
      metadata: { configured: true },
    });
    return this.options.vault.listHandles();
  }

  deleteCredential(handle: string): boolean {
    const validatedHandle = CredentialHandleSchema.parse(handle);
    const deleted = this.options.vault.deleteSecret(validatedHandle);
    if (deleted) {
      appendAuditLog(this.options.db, {
        actor: 'user',
        plane: 'vault',
        action: 'vault.credential.deleted',
        targetRef: validatedHandle,
        metadata: { deleted: true },
      });
    }
    return deleted;
  }

  async updateCatalog(catalog: TierCatalog): Promise<TierCatalog> {
    const saved = await validateAndPersistTierCatalog(
      this.options.db,
      catalog,
      this.options.allowPrivateEgressHosts,
    );
    this.activeCatalog = saved;
    const synthesized = synthesizeStudioFromCatalog(saved);
    this.studioConfig = {
      ...synthesized,
      mediaGeneration: this.studioConfig.mediaGeneration ?? null,
    };
    return saved;
  }

  async updateStudioConfig(studio: ModelStudioConfig): Promise<{
    readonly studio: ModelStudioConfig;
    readonly catalog: TierCatalog;
  }> {
    const res = await validateAndPersistModelStudio(
      this.options.db,
      studio,
      this.activeCatalog,
      this.options.allowPrivateEgressHosts,
    );
    this.studioConfig = res.studio;
    this.activeCatalog = res.catalog;
    return res;
  }

  async testConnection(
    input: TestProfileInput,
    traceId: string,
  ): Promise<{
    readonly ok: boolean;
    readonly model?: string | undefined;
    readonly provider?: string | undefined;
    readonly latency_ms: number;
    readonly message?: string | undefined;
  }> {
    const started = performance.now();
    let candidate: ModelRouteCandidate | undefined;
    try {
      if (input.profileId) {
        const prof = this.studioConfig.profiles.find((p) => p.id === input.profileId);
        if (prof) candidate = profileToCandidate(prof);
      }

      if (!candidate && input.provider && input.modelId) {
        candidate = {
          provider: input.provider,
          modelId: input.modelId.trim(),
          credentialHandle: input.credentialHandle ?? `cred://${input.provider}`,
          inputCostPer1M: 0,
          outputCostPer1M: 0,
          ...(input.apiProtocol !== undefined ? { apiProtocol: input.apiProtocol } : {}),
          ...(input.baseUrl?.trim() ? { baseUrl: input.baseUrl.trim() } : {}),
          ...(input.allowPrivateHost !== undefined
            ? { allowPrivateHost: input.allowPrivateHost }
            : {}),
          ...(input.reasoningEffort !== undefined
            ? { reasoningEffort: input.reasoningEffort }
            : {}),
        };
      }

      if (!candidate) {
        candidate = this.getCandidates('balanced')[0];
      }
      if (!candidate) {
        return {
          ok: false,
          latency_ms: Math.max(1, Math.round(performance.now() - started)),
          message: '请先填写 API 密钥与模型配置。',
        };
      }

      const model =
        input.apiKey && input.apiKey.trim().length > 0 && !this.options.resolveLanguageModel
          ? await createLanguageModelWithSecret(
              candidate,
              input.apiKey.trim(),
              this.options.allowPrivateEgressHosts,
            )
          : await this.getLanguageModel(candidate);

      const providerOptions = buildProviderOptionsForRoute(candidate);
      await generateText({
        model,
        prompt: 'Reply ONLY with "OK".',
        maxRetries: 0,
        maxOutputTokens: 16,
        ...(providerOptions !== undefined ? { providerOptions } : {}),
      });

      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      this.otel.recordSpan({
        traceId,
        plane: 'interaction',
        operation: 'chat',
        system: candidate.provider,
        model: candidate.modelId,
        durationMs: latencyMs,
        status: 'ok',
      });

      return {
        ok: true,
        model: candidate.modelId,
        provider: candidate.provider,
        latency_ms: latencyMs,
      };
    } catch (err) {
      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      const classified = classifyModelError(err, traceId);
      if (candidate) {
        this.otel.recordSpan({
          traceId,
          plane: 'interaction',
          operation: 'chat',
          system: candidate.provider,
          model: candidate.modelId,
          durationMs: latencyMs,
          status: 'error',
          errorCode: classified.code,
        });
      }
      return {
        ok: false,
        latency_ms: latencyMs,
        message: err instanceof Error ? err.message : '连接模型失败，请检查密钥与地址。',
      };
    }
  }

  async generateAvatarImage(params: {
    readonly prompt: string;
    readonly size?: '512x512' | '1024x1024' | undefined;
    readonly traceId: string;
    readonly runId?: string | undefined;
  }): Promise<{ readonly bytes: Buffer; readonly mimeType: string } | null> {
    const media = this.studioConfig.mediaGeneration;
    if (!media || !media.enabled) return null;
    if (!this.options.vault.isUnlocked) return null;

    const linkedProfile = media.profileId
      ? this.studioConfig.profiles.find((p) => p.id === media.profileId)
      : undefined;
    const resolvedHandle = linkedProfile?.credentialHandle ?? media.credentialHandle;
    const resolvedModelId = media.modelId.trim() || linkedProfile?.modelId || 'dall-e-3';
    const resolvedProvider = linkedProfile?.provider ?? media.provider;
    const resolvedAllowPrivate = linkedProfile?.allowPrivateHost ?? media.allowPrivateHost ?? false;

    const apiKey = this.options.vault.getSecret(resolvedHandle);
    const rawBase =
      media.baseUrl?.trim() || linkedProfile?.baseUrl?.trim() || 'https://api.openai.com/v1';
    const endpoint = `${rawBase.replace(/\/+$/, '')}/images/generations`;
    const host = new URL(endpoint).hostname.toLowerCase();
    const allowedHosts = resolvedAllowPrivate
      ? [...(this.options.allowPrivateEgressHosts ?? []), host]
      : (this.options.allowPrivateEgressHosts ?? []);
    await validateOutboundUrl(endpoint, { allowPrivateHosts: allowedHosts });

    const startedAt = performance.now();
    const res = await fetch(endpoint, {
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
    if (first?.b64_json) {
      bytes = Buffer.from(first.b64_json, 'base64');
    } else if (first?.url) {
      const imgHost = new URL(first.url).hostname.toLowerCase();
      await validateOutboundUrl(first.url, {
        allowPrivateHosts: media.allowPrivateHost ? [...allowedHosts, imgHost] : allowedHosts,
      });
      const imgRes = await fetch(first.url);
      if (imgRes.ok) {
        mimeType = imgRes.headers.get('content-type')?.split(';')[0] ?? 'image/png';
        bytes = Buffer.from(await imgRes.arrayBuffer());
      }
    }

    if (!bytes || bytes.length === 0) {
      return null;
    }

    this.recordUsageRow({
      runId: params.runId,
      plane: 'interaction',
      provider: resolvedProvider,
      model: resolvedModelId,
      inputTokens: 0,
      outputTokens: 1,
      cacheReadTokens: 0,
      latencyMs: Math.max(1, Math.round(performance.now() - startedAt)),
      costUsd: 0,
    });

    return { bytes, mimeType };
  }

  async generateText(req: GenerateChatRequest): Promise<GenerateChatResponse> {
    const candidates = req.scenario
      ? this.getCandidatesForScenario(req.scenario, req.tier)
      : this.getCandidates(req.tier);
    let lastError: AiloraError | null = null;

    for (const candidate of candidates) {
      for (let attempt = 1; attempt <= this.maxAttemptsPerRoute; attempt++) {
        const startedAt = performance.now();
        try {
          const model = await this.getLanguageModel(candidate);
          const effectiveCandidate = req.disableReasoning
            ? { ...candidate, reasoningEffort: 'off' as const }
            : candidate;
          const providerOptions = buildProviderOptionsForRoute(effectiveCandidate, {
            cacheKey: req.cacheKey,
          });
          const hinted = applyProviderCacheHints(effectiveCandidate, req.system, req.messages);
          const executeOnce = (opts: typeof providerOptions) =>
            generateText({
              model,
              ...(hinted.messages && hinted.messages.length > 0
                ? { messages: hinted.messages }
                : { prompt: req.prompt ?? '' }),
              maxRetries: 0,
              ...(hinted.system !== undefined ? { system: hinted.system } : {}),
              ...(req.tools !== undefined
                ? { tools: req.tools, stopWhen: stepCountIs(req.maxSteps ?? 6) }
                : {}),
              ...(req.onStepFinish !== undefined
                ? {
                    onStepFinish: (step) => {
                      req.onStepFinish?.({ toolNames: extractStepToolNames(step) });
                    },
                  }
                : {}),
              ...(opts !== undefined ? { providerOptions: opts } : {}),
              ...(req.maxOutputTokens !== undefined
                ? { maxOutputTokens: req.maxOutputTokens }
                : {}),
              ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
              ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
            });

          let result;
          try {
            result = await executeOnce(providerOptions);
          } catch (innerErr) {
            const innerClassified = classifyModelError(innerErr, req.traceId);
            if (providerOptions !== undefined && innerClassified.httpStatus === 400) {
              result = await executeOnce(undefined);
            } else {
              throw innerErr;
            }
          }

          const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
          const tokens = normalizeUsage(result.totalUsage);
          const costUsd = estimateCostUsd(candidate, tokens);

          this.recordUsageRow({
            runId: req.runId,
            plane: req.plane,
            provider: candidate.provider,
            model: candidate.modelId,
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cacheReadTokens: tokens.cacheReadTokens,
            latencyMs,
            costUsd,
          });

          this.otel.recordSpan({
            traceId: req.traceId,
            runId: req.runId,
            plane: req.plane,
            operation: 'chat',
            system: candidate.provider,
            model: candidate.modelId,
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cacheReadTokens: tokens.cacheReadTokens,
            durationMs: latencyMs,
            status: 'ok',
            rawContentForDebug: result.text,
          });

          return {
            text: result.text,
            provider: candidate.provider,
            model: candidate.modelId,
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cacheReadTokens: tokens.cacheReadTokens,
            cacheWriteTokens: tokens.cacheWriteTokens,
            reasoningTokens: tokens.reasoningTokens,
            costUsd,
            latencyMs,
          };
        } catch (rawErr) {
          const classified = classifyModelError(rawErr, req.traceId);
          lastError = classified;

          this.otel.recordSpan({
            traceId: req.traceId,
            runId: req.runId,
            plane: req.plane,
            operation: 'chat',
            system: candidate.provider,
            model: candidate.modelId,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            status: 'error',
            errorCode: classified.code,
          });

          if (!classified.retryable) {
            throw classified;
          }
          if (attempt < this.maxAttemptsPerRoute) {
            await sleepWithAbort(this.baseBackoffMs * attempt, req.abortSignal);
          }
        }
      }
    }

    throw lastError ?? new AiloraError('ERR_LLM_INVALID', 'No candidate model routes succeeded');
  }

  async streamText(req: GenerateChatRequest): Promise<StreamChatHandle> {
    const candidates = req.scenario
      ? this.getCandidatesForScenario(req.scenario, req.tier)
      : this.getCandidates(req.tier);
    const primary = candidates[0];
    if (!primary) {
      throw new AiloraError('ERR_LLM_INVALID', `No model configured for tier "${req.tier}"`);
    }

    const startedAt = performance.now();
    const model = await this.getLanguageModel(primary);
    const effectivePrimary = req.disableReasoning
      ? { ...primary, reasoningEffort: 'off' as const }
      : primary;
    const providerOptions = buildProviderOptionsForRoute(effectivePrimary, {
      cacheKey: req.cacheKey,
    });
    const hinted = applyProviderCacheHints(effectivePrimary, req.system, req.messages);

    const streamResult = streamText({
      model,
      ...(hinted.messages && hinted.messages.length > 0
        ? { messages: hinted.messages }
        : { prompt: req.prompt ?? '' }),
      maxRetries: 0,
      ...(hinted.system !== undefined ? { system: hinted.system } : {}),
      ...(req.tools !== undefined
        ? { tools: req.tools, stopWhen: stepCountIs(req.maxSteps ?? 6) }
        : {}),
      ...(req.onStepFinish !== undefined
        ? {
            onStepFinish: (step) => {
              req.onStepFinish?.({ toolNames: extractStepToolNames(step) });
            },
          }
        : {}),
      ...(providerOptions !== undefined ? { providerOptions } : {}),
      ...(req.maxOutputTokens !== undefined ? { maxOutputTokens: req.maxOutputTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
    });

    return {
      provider: primary.provider,
      model: primary.modelId,
      textStream: streamResult.textStream,
      finalize: async () => {
        try {
          const [text, usage] = await Promise.all([streamResult.text, streamResult.totalUsage]);
          const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
          const tokens = normalizeUsage(usage);
          const costUsd = estimateCostUsd(primary, tokens);

          this.recordUsageRow({
            runId: req.runId,
            plane: req.plane,
            provider: primary.provider,
            model: primary.modelId,
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cacheReadTokens: tokens.cacheReadTokens,
            latencyMs,
            costUsd,
          });

          this.otel.recordSpan({
            traceId: req.traceId,
            runId: req.runId,
            plane: req.plane,
            operation: 'chat',
            system: primary.provider,
            model: primary.modelId,
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cacheReadTokens: tokens.cacheReadTokens,
            durationMs: latencyMs,
            status: 'ok',
            rawContentForDebug: text,
          });

          return {
            text,
            provider: primary.provider,
            model: primary.modelId,
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cacheReadTokens: tokens.cacheReadTokens,
            cacheWriteTokens: tokens.cacheWriteTokens,
            reasoningTokens: tokens.reasoningTokens,
            costUsd,
            latencyMs,
          };
        } catch (err) {
          const classified = classifyModelError(err, req.traceId);
          this.otel.recordSpan({
            traceId: req.traceId,
            runId: req.runId,
            plane: req.plane,
            operation: 'chat',
            system: primary.provider,
            model: primary.modelId,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            status: 'error',
            errorCode: classified.code,
          });
          throw classified;
        }
      },
    };
  }

  async embed(req: EmbedRequest): Promise<EmbedResponse> {
    const candidates = this.getCandidates('embedding');
    const primary = candidates[0];
    if (!primary) {
      throw new AiloraError('ERR_LLM_INVALID', 'No embedding model configured');
    }

    const startedAt = performance.now();
    try {
      const model = await this.getEmbeddingModel(primary);
      const res = await embed({
        model,
        value: req.value,
        maxRetries: 0,
        ...(req.dimensions !== undefined ? { providerOptions: {} } : {}),
        ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const inputTokens = res.usage.tokens;
      const costUsd = estimateCostUsd(primary, {
        inputTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
      });

      this.recordUsageRow({
        runId: req.runId,
        plane: req.plane,
        provider: primary.provider,
        model: primary.modelId,
        inputTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        latencyMs,
        costUsd,
      });

      this.otel.recordSpan({
        traceId: req.traceId,
        runId: req.runId,
        plane: req.plane,
        operation: 'embeddings',
        system: primary.provider,
        model: primary.modelId,
        inputTokens,
        durationMs: latencyMs,
        status: 'ok',
      });

      return {
        embedding: res.embedding,
        provider: primary.provider,
        model: primary.modelId,
        inputTokens,
        costUsd,
        latencyMs,
      };
    } catch (err) {
      throw classifyModelError(err, req.traceId);
    }
  }

  getUsageSummary(sinceIso?: string): readonly UsageSummaryRow[] {
    const sql = sinceIso
      ? `SELECT plane, provider, model, COUNT(*) AS calls,
                SUM(input_tokens) AS input_tokens,
                SUM(output_tokens) AS output_tokens,
                SUM(cache_read_tokens) AS cache_read_tokens,
                SUM(cost_usd) AS cost_usd
         FROM model_usage
         WHERE created_at >= ?
         GROUP BY plane, provider, model
         ORDER BY cost_usd DESC`
      : `SELECT plane, provider, model, COUNT(*) AS calls,
                SUM(input_tokens) AS input_tokens,
                SUM(output_tokens) AS output_tokens,
                SUM(cache_read_tokens) AS cache_read_tokens,
                SUM(cost_usd) AS cost_usd
         FROM model_usage
         GROUP BY plane, provider, model
         ORDER BY cost_usd DESC`;

    const stmt = this.options.db.prepare(sql);
    const rows = (sinceIso ? stmt.all(sinceIso) : stmt.all()) as Array<{
      plane: ServerPlane;
      provider: string;
      model: string;
      calls: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cost_usd: number;
    }>;

    return rows.map((row) => ({
      plane: row.plane,
      provider: row.provider,
      model: row.model,
      calls: row.calls,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheReadTokens: row.cache_read_tokens,
      costUsd: Math.round(row.cost_usd * 1_000_000) / 1_000_000,
    }));
  }

  getUsageBreakdown(sinceIso?: string): UsageBreakdownReport {
    const byModel = this.getUsageSummary(sinceIso);
    const planeMap = new Map<
      ServerPlane,
      {
        calls: number;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cost_usd: number;
      }
    >();

    let calls = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let costUsd = 0;

    for (const row of byModel) {
      calls += row.calls;
      inputTokens += row.inputTokens;
      outputTokens += row.outputTokens;
      cacheReadTokens += row.cacheReadTokens;
      costUsd += row.costUsd;

      const cur = planeMap.get(row.plane) ?? {
        calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cost_usd: 0,
      };
      cur.calls += row.calls;
      cur.input_tokens += row.inputTokens;
      cur.output_tokens += row.outputTokens;
      cur.cache_read_tokens += row.cacheReadTokens;
      cur.cost_usd += row.costUsd;
      planeMap.set(row.plane, cur);
    }

    const byPlane = [...planeMap.entries()]
      .map(([plane, v]) => ({
        plane,
        calls: v.calls,
        input_tokens: v.input_tokens,
        output_tokens: v.output_tokens,
        cache_read_tokens: v.cache_read_tokens,
        cost_usd: Math.round(v.cost_usd * 1_000_000) / 1_000_000,
      }))
      .sort((a, b) => b.cost_usd - a.cost_usd);

    return {
      totals: {
        calls,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_tokens: cacheReadTokens,
        cache_hit_rate:
          inputTokens > 0 ? Math.round((cacheReadTokens / inputTokens) * 1000) / 1000 : 0,
        cost_usd: Math.round(costUsd * 1_000_000) / 1_000_000,
      },
      by_plane: byPlane,
      by_model: byModel,
    };
  }

  private getCandidatesForScenario(
    scenario: ModelScenario,
    fallbackTier: Exclude<ModelTier, 'embedding'>,
  ): readonly ModelRouteCandidate[] {
    const scenarioReasoning =
      this.studioConfig.scenarioReasoning?.[scenario] ??
      (scenario === 'steward' || scenario === 'quick' ? 'off' : undefined);

    const applyScenarioReasoning = (c: ModelRouteCandidate): ModelRouteCandidate => {
      if (!scenarioReasoning) return c;
      if (scenario === 'steward' || scenario === 'quick') {
        return { ...c, reasoningEffort: scenarioReasoning };
      }
      return c.reasoningEffort && c.reasoningEffort !== 'default'
        ? c
        : { ...c, reasoningEffort: scenarioReasoning };
    };

    const assignedId =
      this.studioConfig.assignments[scenario] ?? this.studioConfig.defaultProfileId;
    if (assignedId && this.studioConfig.profiles.length > 0) {
      const assigned = this.studioConfig.profiles.find((p) => p.id === assignedId);
      if (assigned) {
        const tierFallbacks = this.getCandidates(fallbackTier);
        const primary = applyScenarioReasoning(profileToCandidate(assigned));
        return [
          primary,
          ...tierFallbacks
            .filter(
              (c) =>
                c.modelId !== primary.modelId ||
                c.provider !== primary.provider ||
                c.credentialHandle !== primary.credentialHandle,
            )
            .map(applyScenarioReasoning),
        ];
      }
    }
    return this.getCandidates(fallbackTier).map(applyScenarioReasoning);
  }

  private getCandidates(tier: ModelTier): readonly ModelRouteCandidate[] {
    const list = this.activeCatalog[tier];
    if (!list || list.length === 0) {
      throw new AiloraError('ERR_LLM_INVALID', `No model candidates configured for tier "${tier}"`);
    }
    if (
      this.options.resolveLanguageModel ||
      tier === 'embedding' ||
      !this.options.vault.isUnlocked
    ) {
      return list;
    }
    const configured = new Set(this.options.vault.listHandles());
    const ready = list.filter((c) => configured.has(c.credentialHandle));
    return ready.length > 0 ? ready : list;
  }

  private async getLanguageModel(route: ModelRouteCandidate): Promise<LanguageModel> {
    if (this.options.resolveLanguageModel) {
      return this.options.resolveLanguageModel(route);
    }
    return createLanguageModelForRoute(
      route,
      this.options.vault,
      this.options.allowPrivateEgressHosts,
    );
  }

  private async getEmbeddingModel(route: ModelRouteCandidate): Promise<EmbeddingModel> {
    if (this.options.resolveEmbeddingModel) {
      return this.options.resolveEmbeddingModel(route);
    }
    return createEmbeddingModelForRoute(
      route,
      this.options.vault,
      this.options.allowPrivateEgressHosts,
    );
  }

  private recordUsageRow(entry: {
    readonly runId?: string | undefined;
    readonly plane: ServerPlane;
    readonly provider: string;
    readonly model: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly latencyMs: number;
    readonly costUsd: number;
  }): void {
    const id = `use_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    withImmediateTx(this.options.db, () => {
      this.options.db
        .prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, provider, model,
             input_tokens, output_tokens, cache_read_tokens,
             latency_ms, cost_usd, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          entry.runId ?? null,
          entry.plane,
          entry.provider,
          entry.model,
          entry.inputTokens,
          entry.outputTokens,
          entry.cacheReadTokens,
          entry.latencyMs,
          entry.costUsd,
          createdAt,
        );
    });
  }
}
