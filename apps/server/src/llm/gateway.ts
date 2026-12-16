import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  Output,
  embed,
  generateText,
  stepCountIs,
  streamText,
  type EmbeddingModel,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type PrepareStepFunction,
  type StopCondition,
  type ToolSet,
} from 'ai';
import type { ZodTypeAny } from 'zod';
import { AiloraError, CredentialHandleSchema } from '@ailora/protocol';
import { estimateCatalogCostUsd, PRICING_CATALOG_CHECKED_AT } from '@ailora/model-option-map';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import { validateOutboundUrl, type SealedVault, type SecretRedactor } from '../vault/index.js';
import {
  buildProviderOptionsForRoute,
  classifyErrorDetails,
  classifyModelError,
  compactOversizedRawToolInputHistory,
  createEmbeddingModelForRoute,
  createLanguageModelForRoute,
  createLanguageModelWithSecret,
  estimateCostUsd,
  getBundledCatalogView,
  inferModelCapabilities,
  resolveApiProtocol,
  type ApiProtocol,
  type CreateLanguageModelRuntimeOptions,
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
  loadProvidersV2Config,
  profileToCandidate,
  synthesizeStudioFromCatalog,
  validateAndPersistModelStudio,
  validateAndPersistProvidersV2,
  validateAndPersistTierCatalog,
  type ModelStudioConfig,
  type ProvidersConfigV2,
} from './config-store.js';
import { OtelGenAiAdapter } from './otel-adapter.js';
import {
  TransportTextProjector,
  createModelTextProjector,
  projectModelText,
  projectTransportText,
  requestMentionsReplacementChar,
} from './projection.js';
import { extractThinkBlocks } from './thinking-bridge.js';

export type ServerPlane = 'interaction' | 'orchestrator' | 'capabilities' | 'steward';
export type ModelLayer = 'chat' | 'router' | 'worker' | 'watch' | 'attention';
export type CacheStatus = 'hit' | 'miss' | 'unknown';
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
    | ((
        route: ModelRouteCandidate,
        runtimeOptions?: CreateLanguageModelRuntimeOptions,
      ) => Promise<LanguageModel> | LanguageModel)
    | undefined;
  readonly resolveEmbeddingModel?:
    ((route: ModelRouteCandidate) => Promise<EmbeddingModel> | EmbeddingModel) | undefined;
}

// Never leave provider max_tokens at a tiny SDK default (e.g. Anthropic 4096) while a
// reasoning budget consumes most of it; respect the route profile but cap runaway defaults.
const MAX_DEFAULT_OUTPUT_TOKENS = 65_536;
function defaultMaxOutputTokensForRoute(
  route: Pick<ModelRouteCandidate, 'maxOutputTokens'>,
): number {
  const configured = route.maxOutputTokens ?? 16_384;
  return Math.max(1_024, Math.min(configured, MAX_DEFAULT_OUTPUT_TOKENS));
}

export interface GenerateChatRequest {
  readonly tier: Exclude<ModelTier, 'embedding'>;
  readonly scenario?: ModelScenario | undefined;
  readonly plane: ServerPlane;
  readonly layer?: ModelLayer | undefined;
  readonly prefixSha256?: string | undefined;
  readonly traceId: string;
  readonly runId?: string | undefined;
  readonly system?: string | undefined;
  readonly prompt?: string | undefined;
  readonly messages?: ModelMessage[] | undefined;
  readonly tools?: ToolSet | undefined;
  /** Optional structured final-output schema (ADR-0041 MainTurnResponse contract). */
  readonly outputSchema?: ZodTypeAny | undefined;
  readonly toolChoice?: 'auto' | 'none' | 'required' | undefined;
  readonly maxSteps?: number | undefined;
  readonly onStepFinish?: ((step: { readonly toolNames: readonly string[] }) => void) | undefined;
  readonly onToolExecutionStart?:
    | ((info: {
        readonly toolName: string;
        readonly toolCallId?: string | undefined;
        readonly input?: unknown;
      }) => void)
    | undefined;
  readonly maxOutputTokens?: number | undefined;
  /** Cumulative output-token cap across every model step in this single generateText call. */
  readonly maxTotalOutputTokens?: number | undefined;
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
  /**
   * Full assistant/tool message trail produced across every tool-loop step in this call.
   * Multi-round workers carry these forward so the model never loses tool results between
   * rounds and never has to re-read the same files or repeat the same lookups.
   */
  readonly responseMessages?: readonly ModelMessage[] | undefined;
}

export interface StreamChatHandle {
  readonly provider: string;
  readonly model: string;
  readonly textStream: AsyncIterable<string>;
  finalize(): Promise<GenerateChatResponse>;
}

export interface EmbedRequest {
  readonly plane: ServerPlane;
  readonly layer?: ModelLayer | undefined;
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
  readonly priced?: boolean | undefined;
  readonly pricingStatus?: 'priced' | 'free' | 'unknown' | undefined;
}

export interface UsageBreakdownReport {
  readonly totals: {
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cache_write_tokens: number;
    readonly thinking_tokens: number;
    readonly cache_hit_rate: number;
    readonly cost_usd: number;
    readonly priced_tokens: number;
    readonly unpriced_tokens: number;
    readonly unpriced_calls: number;
    readonly pricing_catalog_updated_at: string;
  };
  readonly by_plane: readonly {
    readonly plane: ServerPlane;
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cost_usd: number;
  }[];
  readonly by_layer: readonly {
    readonly layer: ModelLayer;
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly thinking_tokens: number;
    readonly cost_usd: number;
  }[];
  readonly daily: readonly {
    readonly date: string;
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

function resolveLayerFromRequest(layer: ModelLayer | undefined, plane: ServerPlane): ModelLayer {
  if (layer) return layer;
  switch (plane) {
    case 'interaction':
      return 'chat';
    case 'orchestrator':
      return 'router';
    case 'capabilities':
      return 'worker';
    case 'steward':
      return 'attention';
  }
}

function normalizeUsage(usage: LanguageModelUsage | undefined): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly hasCacheMetrics: boolean;
} {
  const rawRead = usage?.inputTokenDetails?.cacheReadTokens;
  const rawWrite = usage?.inputTokenDetails?.cacheWriteTokens;
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadTokens: rawRead ?? 0,
    cacheWriteTokens: rawWrite ?? 0,
    reasoningTokens: usage?.outputTokenDetails?.reasoningTokens ?? 0,
    hasCacheMetrics: rawRead !== undefined || rawWrite !== undefined,
  };
}

function formatLocalDay(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

/**
 * Applies Anthropic ephemeral prompt cache breakpoints (`<= 4` total) cleanly without
 * duplicating `system` messages when history already begins with a system entry.
 */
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
  let breakpointsUsed = 0;

  if (nextSystem && nextSystem.length >= 1024 && annotated[0]?.role !== 'system') {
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
    breakpointsUsed += 1;
  }

  if (messages.length >= 4 && breakpointsUsed < 4) {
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
      breakpointsUsed += 1;
    }
  }

  // Enforce hard <= 4 cache breakpoints cap across any pre-annotated message arrays
  let seenBp = 0;
  for (let i = 0; i < annotated.length; i += 1) {
    const msg = annotated[i] as unknown as Record<string, unknown>;
    const po = msg['providerOptions'] as Record<string, Record<string, unknown>> | undefined;
    if (po?.['anthropic']?.['cacheControl']) {
      seenBp += 1;
      if (seenBp > 4) {
        const nextAnthropic = { ...po['anthropic'] };
        delete nextAnthropic['cacheControl'];
        annotated[i] = {
          ...annotated[i]!,
          providerOptions: {
            ...po,
            anthropic: nextAnthropic,
          },
        } as ModelMessage;
      }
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
 * Unified Magpie-grade AI SDK Core gateway (`apps/server/src/llm/`):
 * - Single write authority for SQLite `model_usage` with layer & cache-status attribution
 * - `unfitFields` HTTP-400 self-healing + provider cooldowns + 10-class error taxonomy
 * - Pre-call run cost gate + wire `prompt_cache_key` & Anthropic <=4 breakpoints
 */
export class ModelGateway {
  private readonly otel: OtelGenAiAdapter;
  private readonly maxAttemptsPerRoute: number;
  private readonly baseBackoffMs: number;
  private activeCatalog: TierCatalog;
  private studioConfig: ModelStudioConfig;
  private providersV2Config: ProvidersConfigV2;
  private readonly unfitFieldsByRoute = new Map<string, Set<string>>();
  private readonly providerCooldownUntil = new Map<string, number>();
  private readonly lastPrefixShaByKey = new Map<string, string>();

  constructor(private readonly options: ModelGatewayOptions) {
    this.otel = options.otel ?? new OtelGenAiAdapter({ redactor: options.redactor });
    this.maxAttemptsPerRoute = options.maxAttemptsPerRoute ?? 2;
    this.baseBackoffMs = options.baseBackoffMs ?? 150;
    this.activeCatalog = loadPersistedTierCatalog(options.db) ?? options.catalog;
    this.studioConfig = loadModelStudioConfig(options.db, this.activeCatalog);
    this.providersV2Config = loadProvidersV2Config(options.db, this.activeCatalog);
  }

  getCatalog(): TierCatalog {
    return this.activeCatalog;
  }

  getStudioConfig(): ModelStudioConfig {
    return this.studioConfig;
  }

  getProvidersV2Config(): ProvidersConfigV2 {
    return this.providersV2Config;
  }

  getBundledCatalogInfo() {
    return getBundledCatalogView();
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

  async updateCatalog(newCatalog: TierCatalog): Promise<TierCatalog> {
    const saved = await validateAndPersistTierCatalog(
      this.options.db,
      newCatalog,
      this.options.allowPrivateEgressHosts,
    );
    this.activeCatalog = saved;
    if (this.studioConfig.profiles.length === 0) {
      this.studioConfig = synthesizeStudioFromCatalog(saved);
    }
    this.providersV2Config = loadProvidersV2Config(this.options.db, saved);
    return saved;
  }

  async updateStudioConfig(newStudio: ModelStudioConfig): Promise<{
    readonly studio: ModelStudioConfig;
    readonly catalog: TierCatalog;
  }> {
    const saved = await validateAndPersistModelStudio(
      this.options.db,
      newStudio,
      this.activeCatalog,
      this.options.allowPrivateEgressHosts,
    );
    this.studioConfig = saved.studio;
    this.activeCatalog = saved.catalog;
    this.providersV2Config = saved.providersV2;
    this.unfitFieldsByRoute.clear();
    return { studio: saved.studio, catalog: saved.catalog };
  }

  async updateProvidersV2Config(newV2: ProvidersConfigV2): Promise<{
    readonly providersV2: ProvidersConfigV2;
    readonly studio: ModelStudioConfig;
    readonly catalog: TierCatalog;
  }> {
    const saved = await validateAndPersistProvidersV2(
      this.options.db,
      newV2,
      this.activeCatalog,
      this.studioConfig.mediaGeneration,
      this.options.allowPrivateEgressHosts,
    );
    this.providersV2Config = saved.providersV2;
    this.studioConfig = saved.studio;
    this.activeCatalog = saved.catalog;
    this.unfitFieldsByRoute.clear();
    return saved;
  }

  async testConnection(
    input: TestProfileInput = {},
    traceId = `tr_test_${randomUUID()}`,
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
        const found = this.studioConfig.profiles.find((p) => p.id === input.profileId);
        if (found) candidate = profileToCandidate(found);
      }

      if (!candidate && input.provider && input.modelId) {
        candidate = {
          provider: input.provider,
          apiProtocol: input.apiProtocol,
          modelId: input.modelId,
          credentialHandle: input.credentialHandle ?? 'cred://custom',
          baseUrl: input.baseUrl,
          allowPrivateHost: input.allowPrivateHost,
          reasoningEffort: input.reasoningEffort,
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        };
      }

      if (!candidate) {
        candidate = this.getCandidatesForScenario('dialogue', 'balanced')[0];
      }
      if (!candidate) {
        return {
          ok: false,
          latency_ms: 0,
          message: '尚未配置可用模型，请先填入接口地址与密钥。',
        };
      }

      const inlineSecret = input.apiKey?.trim();
      const model = this.options.resolveLanguageModel
        ? await this.options.resolveLanguageModel(candidate)
        : inlineSecret
          ? await createLanguageModelWithSecret(
              candidate,
              inlineSecret,
              this.options.allowPrivateEgressHosts,
            )
          : await createLanguageModelForRoute(
              candidate,
              this.options.vault,
              this.options.allowPrivateEgressHosts,
            );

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
      layer: 'worker',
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

  private findRunRootId(runId: string): string {
    let cursor = runId;
    const seen = new Set<string>();
    const stmt = this.options.db.prepare('SELECT parent_run_id FROM runs WHERE id = ?');
    while (!seen.has(cursor)) {
      seen.add(cursor);
      const row = stmt.get(cursor) as { parent_run_id: string | null } | undefined;
      if (!row?.parent_run_id) return cursor;
      cursor = row.parent_run_id;
    }
    return cursor;
  }

  private getRepairWindowCostUsd(rootRunId: string, excludedRunIds: readonly string[]): number {
    const excluded = new Set(excludedRunIds);
    const rows = this.options.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT run_id, COALESCE(SUM(cost_usd), 0) AS cost FROM model_usage
         WHERE run_id IN (SELECT id FROM run_tree)
         GROUP BY run_id`,
      )
      .all(rootRunId) as Array<{ run_id: string; cost: number }>;
    let total = 0;
    for (const row of rows) {
      if (excluded.has(row.run_id)) continue;
      if (typeof row.cost === 'number' && Number.isFinite(row.cost)) total += row.cost;
    }
    return total;
  }

  private readRepairCostGuard(runId: string | undefined): {
    readonly runId: string;
    readonly baselineRunCostUsd: number;
    readonly remainingUsd: number;
    readonly treeCostUsd: number;
  } | null {
    if (!runId) return null;
    const rootId = this.findRunRootId(runId);
    const candidates = rootId === runId ? [rootId] : [rootId, runId];
    for (const guardRunId of candidates) {
      const guardRow = this.options.db
        .prepare(
          "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'repair_cost_guard'",
        )
        .get(guardRunId) as { value_json: string } | undefined;
      if (!guardRow) continue;
      try {
        const guard = JSON.parse(guardRow.value_json) as {
          baseline_run_cost_usd?: unknown;
          remaining_usd?: unknown;
          excluded_run_ids?: unknown;
        };
        const baselineRunCostUsd =
          typeof guard.baseline_run_cost_usd === 'number' ? guard.baseline_run_cost_usd : 0;
        const remainingUsd = typeof guard.remaining_usd === 'number' ? guard.remaining_usd : 0;
        const excludedRunIds = Array.isArray(guard.excluded_run_ids)
          ? guard.excluded_run_ids.filter((id): id is string => typeof id === 'string')
          : [];
        // Pre-existing concurrent siblings are excluded from this repair's cost accounting;
        // they must not inherit the repair budget cap or fail with retry_budget_exceeded.
        if (excludedRunIds.includes(runId)) continue;
        return {
          runId: guardRunId,
          baselineRunCostUsd,
          remainingUsd,
          treeCostUsd: this.getRepairWindowCostUsd(guardRunId, excludedRunIds),
        };
      } catch {
        // malformed guard never crashes the model call; normal run budget still applies
      }
    }
    return null;
  }

  private throwRetryBudgetExceeded(
    traceId: string,
    runId: string,
    spentSinceRepairUsd: number,
    remainingUsd: number,
  ): never {
    throw new AiloraError('ERR_CONFLICT', `Repair retry budget exhausted for run "${runId}"`, {
      traceId,
      details: {
        reason: 'retry_budget_exceeded',
        spent_since_repair_usd: Math.max(0, spentSinceRepairUsd),
        remaining_usd: remainingUsd,
      },
    });
  }

  private assertRunBudgetAvailable(runId: string | undefined, traceId: string): void {
    if (!runId) return;
    const run = this.options.db.prepare('SELECT max_cost_usd FROM runs WHERE id = ?').get(runId) as
      { max_cost_usd: number } | undefined;
    if (!run) return;

    const spentRow = this.options.db
      .prepare('SELECT total_cost_usd FROM v_run_cost WHERE run_id = ?')
      .get(runId) as { total_cost_usd: number } | undefined;
    if (run.max_cost_usd > 0 && spentRow && spentRow.total_cost_usd >= run.max_cost_usd) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Run "${runId}" cost budget exceeded ($${spentRow.total_cost_usd.toFixed(4)} / $${run.max_cost_usd.toFixed(4)})`,
        {
          traceId,
          details: {
            reason: 'run_budget_exceeded',
            spent_usd: spentRow.total_cost_usd,
            max_cost_usd: run.max_cost_usd,
          },
        },
      );
    }
    const guard = this.readRepairCostGuard(runId);
    if (guard) {
      const spentSinceRepair = Math.max(0, guard.treeCostUsd - guard.baselineRunCostUsd);
      if (guard.remainingUsd <= 1e-9 || spentSinceRepair >= guard.remainingUsd - 1e-9) {
        this.throwRetryBudgetExceeded(traceId, runId, spentSinceRepair, guard.remainingUsd);
      }
    }
  }

  private routeSignature(candidate: ModelRouteCandidate): string {
    return `${candidate.provider}:${candidate.baseUrl ?? ''}:${candidate.modelId}`;
  }

  private cooldownSignature(candidate: ModelRouteCandidate): string {
    // Account/credential-scoped: an exhausted balance or invalid key applies to every model
    // profile sharing that credential, so cooling the whole route pool avoids hammering it.
    return `${candidate.provider}:${candidate.baseUrl ?? ''}:${candidate.credentialHandle}`;
  }

  private isRouteCooling(candidate: ModelRouteCandidate): boolean {
    return (this.providerCooldownUntil.get(this.cooldownSignature(candidate)) ?? 0) > Date.now();
  }

  private getStripFieldsForRoute(candidate: ModelRouteCandidate): Set<string> {
    const key = this.routeSignature(candidate);
    let set = this.unfitFieldsByRoute.get(key);
    if (!set) {
      set = new Set<string>();
      this.unfitFieldsByRoute.set(key, set);
    }
    return set;
  }

  private filterByCooldown(
    candidates: readonly ModelRouteCandidate[],
  ): readonly ModelRouteCandidate[] {
    const now = Date.now();
    const healthy = candidates.filter((c) => {
      const until = this.providerCooldownUntil.get(this.cooldownSignature(c)) ?? 0;
      return until <= now;
    });
    return healthy.length > 0 ? healthy : candidates;
  }

  private computePrefixBreakAndStatus(params: {
    readonly req: GenerateChatRequest;
    readonly candidate: ModelRouteCandidate;
    readonly tokens: ReturnType<typeof normalizeUsage>;
  }): {
    readonly cacheStatus: CacheStatus;
    readonly cacheBreakReason: string | null;
  } {
    let cacheBreakReason: string | null = null;
    if (params.req.cacheKey && params.req.prefixSha256) {
      const prevHash = this.lastPrefixShaByKey.get(params.req.cacheKey);
      if (prevHash && prevHash !== params.req.prefixSha256) {
        cacheBreakReason = 'prefix_changed';
      }
      this.lastPrefixShaByKey.set(params.req.cacheKey, params.req.prefixSha256);
    }

    if (params.tokens.cacheReadTokens > 0) {
      return { cacheStatus: 'hit', cacheBreakReason };
    }

    const protocol = resolveApiProtocol(params.candidate.provider, params.candidate.apiProtocol);
    const cachingCapable =
      (params.candidate.capabilities?.promptCaching ?? true) &&
      (protocol === 'anthropic_messages' ||
        protocol === 'openai_responses' ||
        params.tokens.hasCacheMetrics);

    if (params.tokens.inputTokens > 0 && (params.tokens.cacheWriteTokens > 0 || cachingCapable)) {
      return { cacheStatus: 'miss', cacheBreakReason };
    }

    return { cacheStatus: 'unknown', cacheBreakReason };
  }

  async generateText(req: GenerateChatRequest): Promise<GenerateChatResponse> {
    this.assertRunBudgetAvailable(req.runId, req.traceId);

    const rawCandidates = req.scenario
      ? this.getCandidatesForScenario(req.scenario, req.tier)
      : this.getCandidates(req.tier);
    const candidates = this.filterByCooldown(rawCandidates);
    const layer = resolveLayerFromRequest(req.layer, req.plane);
    let lastError: AiloraError | null = null;
    const failedSignatures = new Set<string>();

    for (const candidate of candidates) {
      // Auth/billing/quota cooldowns apply to the provider credential; skip sibling profiles
      // that share a credential that just failed in this call.
      const signature = this.cooldownSignature(candidate);
      if (failedSignatures.has(signature) && this.isRouteCooling(candidate)) continue;
      for (let attempt = 1; attempt <= this.maxAttemptsPerRoute; attempt++) {
        const startedAt = performance.now();
        try {
          const effectiveCandidate = req.disableReasoning
            ? { ...candidate, reasoningEffort: 'off' as const }
            : candidate;
          const stripFields = this.getStripFieldsForRoute(candidate);
          const hinted = applyProviderCacheHints(effectiveCandidate, req.system, req.messages);

          const executeWithOptions = async (overrideStrip?: ReadonlySet<string>) => {
            const activeStrip = overrideStrip ?? stripFields;
            const runtimeOpts: CreateLanguageModelRuntimeOptions = {
              ...(req.cacheKey && !activeStrip.has('prompt_cache_key')
                ? { promptCacheKey: req.cacheKey }
                : {}),
              ...(activeStrip.size > 0 ? { stripBodyFields: activeStrip } : {}),
            };
            const model = await this.getLanguageModel(candidate, runtimeOpts);
            const providerOptions = buildProviderOptionsForRoute(effectiveCandidate, {
              cacheKey: req.cacheKey,
              stripFields: activeStrip,
            });
            const configuredMaxOutputTokens =
              req.maxOutputTokens ?? defaultMaxOutputTokensForRoute(effectiveCandidate);
            const outputCap =
              req.maxTotalOutputTokens !== undefined && Number.isFinite(req.maxTotalOutputTokens)
                ? Math.max(1, Math.floor(req.maxTotalOutputTokens))
                : undefined;
            const repairGuard = this.readRepairCostGuard(req.runId);
            const repairSpentBefore = repairGuard
              ? Math.max(0, repairGuard.treeCostUsd - repairGuard.baselineRunCostUsd)
              : 0;
            const estimatePromptTokensUpperBound = (payload: unknown): number => {
              try {
                return Buffer.byteLength(JSON.stringify(payload) ?? '', 'utf8') + 1024;
              } catch {
                return 16_384;
              }
            };
            const estimateInputCostUsd = (inputTokens: number): number =>
              estimateCostUsd(effectiveCandidate, {
                inputTokens: Math.max(0, Math.ceil(inputTokens)),
                outputTokens: 0,
                cacheReadTokens: 0,
                timestamp: new Date().toISOString(),
              });
            const outputPricePerToken =
              estimateCostUsd(effectiveCandidate, {
                inputTokens: 0,
                outputTokens: 1_000_000,
                cacheReadTokens: 0,
                timestamp: new Date().toISOString(),
              }) / 1_000_000;
            const affordableOutputTokens = (
              remainingUsd: number,
              promptTokensUpperBound: number,
            ): number => {
              if (remainingUsd <= 1e-9) return 0;
              if (!(outputPricePerToken > 0)) return Number.POSITIVE_INFINITY;
              const inputCost = estimateInputCostUsd(promptTokensUpperBound);
              const available = remainingUsd - inputCost - 1e-9;
              if (available <= 0) return 0;
              // Leave one token of price-rounding margin; fail closed instead of forcing a call
              // that cannot fit even one output token.
              const tokens = Math.floor(available / outputPricePerToken) - 1;
              return tokens >= 1 ? tokens : 0;
            };
            const totalOutputTokens = (
              steps: ReadonlyArray<{ readonly usage: LanguageModelUsage }>,
            ): number =>
              steps.reduce((sum, step) => sum + normalizeUsage(step.usage).outputTokens, 0);
            const stepsCostUsd = (
              steps: ReadonlyArray<{ readonly usage: LanguageModelUsage }>,
            ): number => {
              let total = 0;
              for (const step of steps) {
                const tokens = normalizeUsage(step.usage);
                total += estimateCostUsd(effectiveCandidate, {
                  ...tokens,
                  timestamp: new Date().toISOString(),
                });
              }
              return total;
            };
            let initialMaxOutputTokens = configuredMaxOutputTokens;
            if (outputCap !== undefined) {
              initialMaxOutputTokens = Math.min(initialMaxOutputTokens, outputCap);
            }
            if (repairGuard) {
              const remainingBudget = repairGuard.remainingUsd - repairSpentBefore;
              if (remainingBudget <= 1e-9) {
                this.throwRetryBudgetExceeded(
                  req.traceId,
                  req.runId ?? '',
                  repairSpentBefore,
                  repairGuard.remainingUsd,
                );
              }
              const promptUpper = estimatePromptTokensUpperBound({
                system: hinted.system ?? req.system ?? '',
                prompt: req.prompt ?? '',
                messages: hinted.messages ?? req.messages ?? [],
                tools: req.tools ?? null,
              });
              const affordable = affordableOutputTokens(remainingBudget, promptUpper);
              if (affordable <= 0) {
                this.throwRetryBudgetExceeded(
                  req.traceId,
                  req.runId ?? '',
                  repairSpentBefore,
                  repairGuard.remainingUsd,
                );
              }
              initialMaxOutputTokens = Math.min(initialMaxOutputTokens, affordable);
            }
            const stopConditions: Array<StopCondition<ToolSet>> = [stepCountIs(req.maxSteps ?? 6)];
            if (outputCap !== undefined) {
              stopConditions.push(({ steps }) => totalOutputTokens(steps) >= outputCap);
            }
            if (repairGuard) {
              stopConditions.push(({ steps }) => {
                const spent = repairSpentBefore + stepsCostUsd(steps);
                const remaining = repairGuard.remainingUsd - spent;
                if (remaining <= 1e-9) return true;
                const lastStep = steps[steps.length - 1];
                if (!lastStep) return false;
                const lastUsage = normalizeUsage(lastStep.usage);
                let toolResultBytes = 0;
                try {
                  toolResultBytes = Buffer.byteLength(
                    JSON.stringify(lastStep.toolResults ?? []),
                    'utf8',
                  );
                } catch {
                  toolResultBytes = 16_384;
                }
                // The next prompt contains every prior message plus tool results, so its input
                // token count is bounded below by the previous input + output + tool-result
                // bytes.
                const nextInputUpper =
                  lastUsage.inputTokens + lastUsage.outputTokens + toolResultBytes + 1024;
                const nextInputCost = estimateInputCostUsd(nextInputUpper);
                return remaining <= nextInputCost + outputPricePerToken + 1e-9;
              });
            }
            const prepareStep: PrepareStepFunction<ToolSet> | undefined =
              req.tools !== undefined || outputCap !== undefined || repairGuard
                ? ({ steps, messages, instructions }) => {
                    let stepMaxOutputTokens = configuredMaxOutputTokens;
                    let capActive = false;
                    if (outputCap !== undefined) {
                      capActive = true;
                      const remainingOutput = outputCap - totalOutputTokens(steps);
                      if (remainingOutput <= 0) return { maxOutputTokens: 1 };
                      stepMaxOutputTokens = Math.min(stepMaxOutputTokens, remainingOutput);
                    }
                    if (repairGuard) {
                      capActive = true;
                      const spent = repairSpentBefore + stepsCostUsd(steps);
                      const remainingBudget = repairGuard.remainingUsd - spent;
                      if (remainingBudget <= 1e-9) return { maxOutputTokens: 1 };
                      const promptUpper = estimatePromptTokensUpperBound({
                        instructions: instructions ?? null,
                        messages,
                      });
                      const affordable = affordableOutputTokens(remainingBudget, promptUpper);
                      if (affordable <= 0) return { maxOutputTokens: 1 };
                      stepMaxOutputTokens = Math.min(stepMaxOutputTokens, affordable);
                    }
                    const compactedMessages = compactOversizedRawToolInputHistory(
                      messages as ModelMessage[],
                    );
                    const messagesChanged = compactedMessages !== messages;
                    if (!capActive && !messagesChanged) return {};
                    return {
                      ...(capActive
                        ? { maxOutputTokens: Math.max(1, Math.floor(stepMaxOutputTokens)) }
                        : {}),
                      ...(messagesChanged ? { messages: compactedMessages } : {}),
                    };
                  }
                : undefined;
            return generateText({
              model,
              ...(hinted.messages && hinted.messages.length > 0
                ? { messages: hinted.messages }
                : { prompt: req.prompt ?? '' }),
              allowSystemInMessages: true,
              maxRetries: 0,
              ...(hinted.system !== undefined ? { system: hinted.system } : {}),
              ...(req.tools !== undefined
                ? {
                    tools: req.tools,
                    ...(req.toolChoice !== undefined ? { toolChoice: req.toolChoice } : {}),
                    stopWhen: stopConditions,
                    ...(prepareStep ? { prepareStep } : {}),
                  }
                : {}),
              ...(req.onStepFinish !== undefined
                ? {
                    onStepFinish: (step) => {
                      req.onStepFinish?.({ toolNames: extractStepToolNames(step) });
                    },
                  }
                : {}),
              ...(providerOptions !== undefined ? { providerOptions } : {}),
              maxOutputTokens: Math.max(1, Math.floor(initialMaxOutputTokens)),
              ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
              ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
            });
          };

          let result;
          try {
            result = await executeWithOptions();
          } catch (innerErr) {
            const details = classifyErrorDetails(innerErr, req.traceId);
            if (details.error.httpStatus === 400) {
              if (details.rejectedFieldHint) {
                stripFields.add(details.rejectedFieldHint);
              } else {
                stripFields.add('reasoning_effort');
                stripFields.add('prompt_cache_key');
              }
              result = await executeWithOptions(stripFields);
            } else {
              throw innerErr;
            }
          }

          const allowReplacement = requestMentionsReplacementChar(req.messages, req.prompt);
          // ADR-0041 §8: generateText projects all unstructured model output through the single
          // canonical boundary. Structured JSON envelopes stay transport-safe until parsed so
          // control markers inside the JSON string never corrupt the envelope.
          const cleanText =
            req.outputSchema !== undefined
              ? projectTransportText(result.text, allowReplacement)
              : projectModelText(result.text, { allowReplacementChar: allowReplacement });
          const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
          const tokens = normalizeUsage(result.totalUsage);
          const usageRecord = this.recordStepUsages({
            req,
            candidate: effectiveCandidate,
            layer,
            latencyMs,
            totalTokens: tokens,
            steps: result.steps.map((step) => ({
              usage: step.usage,
              text: step.text,
            })),
          });
          const costUsd = usageRecord.costUsd;
          const thinkStats = usageRecord.thinkingTokens;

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
            rawContentForDebug: cleanText,
          });

          return {
            text: cleanText,
            provider: candidate.provider,
            model: candidate.modelId,
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cacheReadTokens: tokens.cacheReadTokens,
            cacheWriteTokens: tokens.cacheWriteTokens,
            reasoningTokens: thinkStats,
            costUsd,
            latencyMs,
            responseMessages: result.responseMessages,
          };
        } catch (rawErr) {
          if (
            rawErr instanceof AiloraError &&
            rawErr.code === 'ERR_CONFLICT' &&
            rawErr.details?.['reason'] === 'retry_budget_exceeded'
          ) {
            throw rawErr;
          }
          const details = classifyErrorDetails(rawErr, req.traceId);
          lastError = details.error;
          if (details.cooldownMs > 0) {
            const signature = this.cooldownSignature(candidate);
            failedSignatures.add(signature);
            this.providerCooldownUntil.set(signature, Date.now() + details.cooldownMs);
          }

          this.otel.recordSpan({
            traceId: req.traceId,
            runId: req.runId,
            plane: req.plane,
            operation: 'chat',
            system: candidate.provider,
            model: candidate.modelId,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            status: 'error',
            errorCode: details.error.code,
          });

          // Route-level failures (auth, billing, quota, invalid request, network, etc.) fall
          // through to the next configured candidate profile instead of aborting the whole
          // tier. Only transient rate/overload/timeout errors retry the same route; auth,
          // billing and quota are intentionally not hammered again on the broken credential.
          const retrySameRoute =
            details.error.retryable &&
            details.errorClass !== 'auth' &&
            details.errorClass !== 'billing' &&
            details.errorClass !== 'quota' &&
            attempt < this.maxAttemptsPerRoute;
          if (retrySameRoute) {
            await sleepWithAbort(this.baseBackoffMs * attempt, req.abortSignal);
            continue;
          }
          break;
        }
      }
    }

    throw lastError ?? new AiloraError('ERR_LLM_INVALID', 'No candidate model routes succeeded');
  }

  async streamText(req: GenerateChatRequest): Promise<StreamChatHandle> {
    this.assertRunBudgetAvailable(req.runId, req.traceId);

    const rawCandidates = req.scenario
      ? this.getCandidatesForScenario(req.scenario, req.tier)
      : this.getCandidates(req.tier);
    const candidates = this.filterByCooldown(rawCandidates);
    if (candidates.length === 0) {
      throw new AiloraError('ERR_LLM_INVALID', `No model configured for tier "${req.tier}"`);
    }

    const layer = resolveLayerFromRequest(req.layer, req.plane);
    const startedAt = performance.now();
    const allowReplacement = requestMentionsReplacementChar(req.messages, req.prompt);
    const createStreamProjector = (): { push(chunk: string): string; flush(): string } =>
      req.outputSchema !== undefined
        ? new TransportTextProjector(allowReplacement)
        : createModelTextProjector({ allowReplacementChar: allowReplacement });
    let candidateIndex = 0;
    let sawStepActivity = false;
    const failedSignatures = new Set<string>();

    const recordFailure = (
      candidate: ModelRouteCandidate,
      details: ReturnType<typeof classifyErrorDetails>,
    ): void => {
      if (details.cooldownMs > 0) {
        const signature = this.cooldownSignature(candidate);
        failedSignatures.add(signature);
        this.providerCooldownUntil.set(signature, Date.now() + details.cooldownMs);
      }
      this.otel.recordSpan({
        traceId: req.traceId,
        runId: req.runId,
        plane: req.plane,
        operation: 'chat',
        system: candidate.provider,
        model: candidate.modelId,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        status: 'error',
        errorCode: details.error.code,
      });
    };

    const createSlot = (candidate: ModelRouteCandidate) => {
      const effectiveCandidate = req.disableReasoning
        ? { ...candidate, reasoningEffort: 'off' as const }
        : candidate;
      const stripFields = this.getStripFieldsForRoute(candidate);
      const hinted = applyProviderCacheHints(effectiveCandidate, req.system, req.messages);
      let streamError: unknown = null;
      const open = async (activeStrip: ReadonlySet<string>) => {
        streamError = null;
        const runtimeOpts: CreateLanguageModelRuntimeOptions = {
          ...(req.cacheKey && !activeStrip.has('prompt_cache_key')
            ? { promptCacheKey: req.cacheKey }
            : {}),
          ...(activeStrip.size > 0 ? { stripBodyFields: activeStrip } : {}),
        };
        const model = await this.getLanguageModel(candidate, runtimeOpts);
        const providerOptions = buildProviderOptionsForRoute(effectiveCandidate, {
          cacheKey: req.cacheKey,
          stripFields: activeStrip,
        });

        return streamText({
          model,
          ...(hinted.messages && hinted.messages.length > 0
            ? { messages: hinted.messages }
            : { prompt: req.prompt ?? '' }),
          allowSystemInMessages: true,
          maxRetries: 0,
          ...(hinted.system !== undefined ? { system: hinted.system } : {}),
          ...(req.outputSchema !== undefined
            ? {
                output: Output.object({
                  schema: req.outputSchema,
                  name: 'main_turn_response',
                  description:
                    'Structured direct-turn response with conversational reply_text and receipt-backed action_claims.',
                }),
              }
            : {}),
          ...(req.tools !== undefined
            ? {
                tools: req.tools,
                stopWhen: stepCountIs(req.maxSteps ?? 6),
                // Mark activity as soon as a tool starts executing so a later stream failure can
                // never fail over and re-run a possibly side-effecting tool call.
                onToolExecutionStart: (event) => {
                  sawStepActivity = true;
                  const toolCall = (
                    event as {
                      readonly toolCall?: {
                        readonly toolName?: unknown;
                        readonly toolCallId?: unknown;
                        readonly input?: unknown;
                      };
                    }
                  ).toolCall;
                  if (toolCall && typeof toolCall.toolName === 'string') {
                    req.onToolExecutionStart?.({
                      toolName: toolCall.toolName,
                      ...(typeof toolCall.toolCallId === 'string'
                        ? { toolCallId: toolCall.toolCallId }
                        : {}),
                      input: toolCall.input,
                    });
                  }
                },
              }
            : {}),
          ...(req.onStepFinish !== undefined || req.tools !== undefined
            ? {
                onStepFinish: (step) => {
                  const toolNames = extractStepToolNames(step);
                  // AI SDK emits an empty step (and still calls onStepFinish) when the provider
                  // sends an async error part after HTTP 200. Only real output/tool activity is
                  // allowed to block a pre-output failover.
                  if (
                    step.text.length > 0 ||
                    (step.reasoningText?.length ?? 0) > 0 ||
                    toolNames.length > 0 ||
                    step.toolResults.length > 0 ||
                    step.files.length > 0 ||
                    step.sources.length > 0
                  ) {
                    sawStepActivity = true;
                  }
                  req.onStepFinish?.({ toolNames });
                },
              }
            : {}),
          // The AI SDK delivers provider stream failures asynchronously through onError and
          // ends textStream quietly; record it so the iterator can fail over before any output.
          onError: (event) => {
            streamError = event.error;
          },
          ...(providerOptions !== undefined ? { providerOptions } : {}),
          maxOutputTokens:
            req.maxOutputTokens ?? defaultMaxOutputTokensForRoute(effectiveCandidate),
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
        });
      };
      return {
        candidate,
        effectiveCandidate,
        stripFields,
        hinted,
        open,
        getError: () => streamError,
      };
    };

    type Slot = ReturnType<typeof createSlot>;
    type OpenedStream = Awaited<ReturnType<Slot['open']>>;

    let activeSlot: Slot = createSlot(candidates[0]!);
    let activeResult!: OpenedStream;
    // If the chosen profile rejects the initial request (e.g. exhausted account balance, bad
    // API key, unsupported body field), try the next configured route before surfacing an error.
    for (;;) {
      try {
        activeResult = await activeSlot.open(activeSlot.stripFields);
        break;
      } catch (err) {
        const details = classifyErrorDetails(err, req.traceId);
        recordFailure(activeSlot.candidate, details);
        let nextSlot: Slot | null = null;
        while (candidateIndex + 1 < candidates.length) {
          candidateIndex += 1;
          const nextCandidate = candidates[candidateIndex]!;
          if (
            failedSignatures.has(this.cooldownSignature(nextCandidate)) &&
            this.isRouteCooling(nextCandidate)
          ) {
            continue;
          }
          nextSlot = createSlot(nextCandidate);
          break;
        }
        if (!nextSlot) throw details.error;
        activeSlot = nextSlot;
      }
    }

    // Self-healing async iterable wrapper: catches immediate HTTP 400 body-field rejections
    // and pre-output route failures (billing/auth/quota/network) before any text or tool step
    // is surfaced, strips unfit fields, and transparently fails over to the next candidate.
    // It also buffers split UTF-16 surrogates and removes relay-emitted U+FFFD noise.
    const selfHealingTextStream: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => {
        let emittedAny = false;
        let retriedOn400 = false;
        let flushedRemainder = false;
        let innerIter = activeResult.textStream[Symbol.asyncIterator]();
        let streamProjector = createStreamProjector();

        const advanceCandidate = async (): Promise<boolean> => {
          if (innerIter.return) {
            try {
              await innerIter.return();
            } catch {
              // ignore cleanup errors from the failed stream
            }
          }
          while (candidateIndex + 1 < candidates.length) {
            candidateIndex += 1;
            const nextCandidate = candidates[candidateIndex]!;
            if (
              failedSignatures.has(this.cooldownSignature(nextCandidate)) &&
              this.isRouteCooling(nextCandidate)
            ) {
              continue;
            }
            const nextSlot = createSlot(nextCandidate);
            try {
              activeResult = await nextSlot.open(nextSlot.stripFields);
              activeSlot = nextSlot;
              innerIter = activeResult.textStream[Symbol.asyncIterator]();
              streamProjector = createStreamProjector();
              retriedOn400 = false;
              flushedRemainder = false;
              sawStepActivity = false;
              return true;
            } catch (openErr) {
              const openDetails = classifyErrorDetails(openErr, req.traceId);
              recordFailure(nextSlot.candidate, openDetails);
            }
          }
          return false;
        };

        return {
          next: async () => {
            for (;;) {
              try {
                const step = await innerIter.next();
                if (step.done) {
                  const slotError = activeSlot.getError();
                  if (slotError !== null) {
                    throw slotError;
                  }
                  if (!flushedRemainder) {
                    flushedRemainder = true;
                    const tail = streamProjector.flush();
                    if (tail) {
                      return { value: tail, done: false };
                    }
                  }
                  return { value: undefined, done: true };
                }
                const sanitizedDelta = streamProjector.push(step.value ?? '');
                if (!sanitizedDelta) {
                  continue;
                }
                emittedAny = true;
                return { value: sanitizedDelta, done: false };
              } catch (err) {
                const details = classifyErrorDetails(err, req.traceId);
                recordFailure(activeSlot.candidate, details);
                if (
                  !emittedAny &&
                  !sawStepActivity &&
                  !retriedOn400 &&
                  details.error.httpStatus === 400
                ) {
                  retriedOn400 = true;
                  if (details.rejectedFieldHint) {
                    activeSlot.stripFields.add(details.rejectedFieldHint);
                  } else {
                    activeSlot.stripFields.add('reasoning_effort');
                    activeSlot.stripFields.add('prompt_cache_key');
                  }
                  try {
                    activeResult = await activeSlot.open(activeSlot.stripFields);
                    innerIter = activeResult.textStream[Symbol.asyncIterator]();
                    streamProjector = createStreamProjector();
                    flushedRemainder = false;
                    continue;
                  } catch (retryErr) {
                    const retryDetails = classifyErrorDetails(retryErr, req.traceId);
                    recordFailure(activeSlot.candidate, retryDetails);
                    if (!emittedAny && !sawStepActivity && (await advanceCandidate())) {
                      continue;
                    }
                    throw retryDetails.error;
                  }
                }
                if (!emittedAny && !sawStepActivity && (await advanceCandidate())) {
                  continue;
                }
                throw details.error;
              }
            }
          },
          return: async () => {
            if (innerIter.return) {
              return innerIter.return();
            }
            return { value: undefined, done: true };
          },
        };
      },
    };

    return {
      get provider() {
        return activeSlot.candidate.provider;
      },
      get model() {
        return activeSlot.candidate.modelId;
      },
      textStream: selfHealingTextStream,
      finalize: async () => {
        try {
          const [rawFinalText, usage, steps] = await Promise.all([
            activeResult.text,
            activeResult.totalUsage,
            activeResult.steps,
          ]);
          // Structured direct-turn responses are one raw JSON envelope; content-level
          // projection runs after parsing on `reply_text` through llm/projection so control
          // markers inside the JSON string never corrupt the envelope before validation.
          const text =
            req.outputSchema !== undefined
              ? projectTransportText(rawFinalText, allowReplacement)
              : projectModelText(rawFinalText, { allowReplacementChar: allowReplacement });
          const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
          const tokens = normalizeUsage(usage);
          const usageRecord = this.recordStepUsages({
            req,
            candidate: activeSlot.effectiveCandidate,
            layer,
            latencyMs,
            totalTokens: tokens,
            steps: steps.map((step) => ({
              usage: step.usage,
              text: step.text,
            })),
          });
          const costUsd = usageRecord.costUsd;
          const thinkStats = usageRecord.thinkingTokens;

          this.otel.recordSpan({
            traceId: req.traceId,
            runId: req.runId,
            plane: req.plane,
            operation: 'chat',
            system: activeSlot.candidate.provider,
            model: activeSlot.candidate.modelId,
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cacheReadTokens: tokens.cacheReadTokens,
            durationMs: latencyMs,
            status: 'ok',
            rawContentForDebug: text,
          });

          return {
            text,
            provider: activeSlot.candidate.provider,
            model: activeSlot.candidate.modelId,
            inputTokens: tokens.inputTokens,
            outputTokens: tokens.outputTokens,
            cacheReadTokens: tokens.cacheReadTokens,
            cacheWriteTokens: tokens.cacheWriteTokens,
            reasoningTokens: thinkStats,
            costUsd,
            latencyMs,
          };
        } catch (err) {
          const details = classifyErrorDetails(err, req.traceId);
          recordFailure(activeSlot.candidate, details);
          throw details.error;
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

    const layer = resolveLayerFromRequest(req.layer, req.plane);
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
        timestamp: new Date().toISOString(),
      });

      this.recordUsageRow({
        runId: req.runId,
        plane: req.plane,
        layer,
        provider: primary.provider,
        model: primary.modelId,
        inputTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheStatus: 'unknown',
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

  getUsageBreakdown(
    sinceIso?: string,
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
  ): UsageBreakdownReport {
    const rawSql = sinceIso
      ? `SELECT plane, COALESCE(layer, 'chat') AS layer, provider, model,
                input_tokens, output_tokens, cache_read_tokens,
                COALESCE(cache_write_tokens, 0) AS cache_write_tokens,
                COALESCE(thinking_tokens, 0) AS thinking_tokens,
                COALESCE(cache_status, 'unknown') AS cache_status,
                cost_usd, created_at
         FROM model_usage
         WHERE created_at >= ?
         ORDER BY created_at ASC`
      : `SELECT plane, COALESCE(layer, 'chat') AS layer, provider, model,
                input_tokens, output_tokens, cache_read_tokens,
                COALESCE(cache_write_tokens, 0) AS cache_write_tokens,
                COALESCE(thinking_tokens, 0) AS thinking_tokens,
                COALESCE(cache_status, 'unknown') AS cache_status,
                cost_usd, created_at
         FROM model_usage
         ORDER BY created_at ASC`;

    const stmt = this.options.db.prepare(rawSql);
    const rawRows = (sinceIso ? stmt.all(sinceIso) : stmt.all()) as Array<{
      plane: ServerPlane;
      layer: ModelLayer;
      provider: string;
      model: string;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      thinking_tokens: number;
      cache_status: CacheStatus;
      cost_usd: number;
      created_at: string;
    }>;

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
    const layerMap = new Map<
      ModelLayer,
      {
        calls: number;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        thinking_tokens: number;
        cost_usd: number;
      }
    >();
    const dailyMap = new Map<
      string,
      {
        calls: number;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cost_usd: number;
      }
    >();
    const modelMap = new Map<
      string,
      {
        plane: ServerPlane;
        provider: string;
        model: string;
        calls: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        costUsd: number;
        priced: boolean;
        pricingStatus: 'priced' | 'free' | 'unknown';
      }
    >();

    let calls = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let thinkingTokens = 0;
    let cacheKnownInputTokens = 0;
    let cacheKnownReadTokens = 0;
    let costUsd = 0;
    let pricedTokens = 0;
    let unpricedTokens = 0;
    let unpricedCalls = 0;

    for (const row of rawRows) {
      const rowTokens = Math.max(0, row.input_tokens) + Math.max(0, row.output_tokens);
      let effectiveCost = row.cost_usd > 0 ? row.cost_usd : 0;
      let pricingStatus: 'priced' | 'free' | 'unknown' = row.cost_usd > 0 ? 'priced' : 'unknown';
      if (row.cost_usd <= 0) {
        const estimate = estimateCatalogCostUsd({
          provider: row.provider,
          model: row.model,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheReadTokens: row.cache_read_tokens,
          timestamp: row.created_at,
        });
        effectiveCost = estimate.costUsd;
        pricingStatus = estimate.status;
      }
      const rowPriced = pricingStatus !== 'unknown';
      if (rowPriced) {
        pricedTokens += rowTokens;
      } else {
        unpricedTokens += rowTokens;
        unpricedCalls += 1;
      }

      calls += 1;
      inputTokens += row.input_tokens;
      outputTokens += row.output_tokens;
      cacheReadTokens += row.cache_read_tokens;
      cacheWriteTokens += row.cache_write_tokens;
      thinkingTokens += row.thinking_tokens;
      costUsd += effectiveCost;

      // Strictly exclude cache_status='unknown' from cache_hit_rate denominator
      if (row.cache_status === 'hit' || row.cache_status === 'miss') {
        cacheKnownInputTokens += row.input_tokens;
        cacheKnownReadTokens += row.cache_read_tokens;
      }

      const pCur = planeMap.get(row.plane) ?? {
        calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cost_usd: 0,
      };
      pCur.calls += 1;
      pCur.input_tokens += row.input_tokens;
      pCur.output_tokens += row.output_tokens;
      pCur.cache_read_tokens += row.cache_read_tokens;
      pCur.cost_usd += effectiveCost;
      planeMap.set(row.plane, pCur);

      const lCur = layerMap.get(row.layer) ?? {
        calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        thinking_tokens: 0,
        cost_usd: 0,
      };
      lCur.calls += 1;
      lCur.input_tokens += row.input_tokens;
      lCur.output_tokens += row.output_tokens;
      lCur.cache_read_tokens += row.cache_read_tokens;
      lCur.thinking_tokens += row.thinking_tokens;
      lCur.cost_usd += effectiveCost;
      layerMap.set(row.layer, lCur);

      const dayKey = formatLocalDay(row.created_at, timeZone);
      const dCur = dailyMap.get(dayKey) ?? {
        calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cost_usd: 0,
      };
      dCur.calls += 1;
      dCur.input_tokens += row.input_tokens;
      dCur.output_tokens += row.output_tokens;
      dCur.cache_read_tokens += row.cache_read_tokens;
      dCur.cost_usd += effectiveCost;
      dailyMap.set(dayKey, dCur);

      const modelKey = `${row.plane}:${row.provider}:${row.model}`;
      const mCur = modelMap.get(modelKey) ?? {
        plane: row.plane,
        provider: row.provider,
        model: row.model,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        costUsd: 0,
        priced: true,
        pricingStatus: 'priced',
      };
      mCur.calls += 1;
      mCur.inputTokens += row.input_tokens;
      mCur.outputTokens += row.output_tokens;
      mCur.cacheReadTokens += row.cache_read_tokens;
      mCur.costUsd += effectiveCost;
      if (!rowPriced) {
        mCur.priced = false;
        mCur.pricingStatus = 'unknown';
      } else if (mCur.pricingStatus !== 'unknown') {
        mCur.pricingStatus = pricingStatus === 'free' ? 'free' : 'priced';
      }
      modelMap.set(modelKey, mCur);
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

    const byLayer = [...layerMap.entries()]
      .map(([layer, v]) => ({
        layer,
        calls: v.calls,
        input_tokens: v.input_tokens,
        output_tokens: v.output_tokens,
        cache_read_tokens: v.cache_read_tokens,
        thinking_tokens: v.thinking_tokens,
        cost_usd: Math.round(v.cost_usd * 1_000_000) / 1_000_000,
      }))
      .sort((a, b) => b.cost_usd - a.cost_usd);

    const daily = [...dailyMap.entries()]
      .map(([date, v]) => ({
        date,
        calls: v.calls,
        input_tokens: v.input_tokens,
        output_tokens: v.output_tokens,
        cache_read_tokens: v.cache_read_tokens,
        cost_usd: Math.round(v.cost_usd * 1_000_000) / 1_000_000,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const byModel = [...modelMap.values()]
      .map((m) => ({
        plane: m.plane,
        provider: m.provider,
        model: m.model,
        calls: m.calls,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cacheReadTokens: m.cacheReadTokens,
        costUsd: Math.round(m.costUsd * 1_000_000) / 1_000_000,
        priced: m.priced,
        pricingStatus: m.pricingStatus,
      }))
      .sort(
        (a, b) =>
          b.costUsd - a.costUsd ||
          b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
      );

    return {
      totals: {
        calls,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_tokens: cacheReadTokens,
        cache_write_tokens: cacheWriteTokens,
        thinking_tokens: thinkingTokens,
        cache_hit_rate:
          cacheKnownInputTokens > 0
            ? Math.round((cacheKnownReadTokens / cacheKnownInputTokens) * 1000) / 1000
            : 0,
        cost_usd: Math.round(costUsd * 1_000_000) / 1_000_000,
        priced_tokens: pricedTokens,
        unpriced_tokens: unpricedTokens,
        unpriced_calls: unpricedCalls,
        pricing_catalog_updated_at: PRICING_CATALOG_CHECKED_AT,
      },
      by_plane: byPlane,
      by_layer: byLayer,
      daily,
      by_model: byModel,
    };
  }

  private getCandidatesForScenario(
    scenario: ModelScenario,
    fallbackTier: Exclude<ModelTier, 'embedding'>,
  ): readonly ModelRouteCandidate[] {
    const explicitTierReasoning = this.studioConfig.scenarioReasoning?.[scenario];
    const effectiveScenarioReasoning =
      explicitTierReasoning && explicitTierReasoning !== 'default'
        ? explicitTierReasoning
        : scenario === 'steward' || scenario === 'quick'
          ? 'off'
          : undefined;

    const applyScenarioReasoning = (c: ModelRouteCandidate): ModelRouteCandidate => {
      if (explicitTierReasoning && explicitTierReasoning !== 'default') {
        return { ...c, reasoningEffort: explicitTierReasoning };
      }
      if (!effectiveScenarioReasoning) return c;
      if (scenario === 'steward' || scenario === 'quick') {
        return { ...c, reasoningEffort: effectiveScenarioReasoning };
      }
      return c.reasoningEffort && c.reasoningEffort !== 'default'
        ? c
        : { ...c, reasoningEffort: effectiveScenarioReasoning };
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

  private async getLanguageModel(
    route: ModelRouteCandidate,
    runtimeOptions?: CreateLanguageModelRuntimeOptions,
  ): Promise<LanguageModel> {
    if (this.options.resolveLanguageModel) {
      return this.options.resolveLanguageModel(route, runtimeOptions);
    }
    return createLanguageModelForRoute(
      route,
      this.options.vault,
      this.options.allowPrivateEgressHosts,
      runtimeOptions,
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

  private recordStepUsages(params: {
    readonly req: GenerateChatRequest;
    readonly candidate: ModelRouteCandidate;
    readonly layer: ModelLayer;
    readonly latencyMs: number;
    readonly totalTokens: ReturnType<typeof normalizeUsage>;
    readonly steps: readonly {
      readonly usage: LanguageModelUsage;
      readonly text?: string | undefined;
    }[];
  }): {
    readonly costUsd: number;
    readonly thinkingTokens: number;
  } {
    const { req, candidate, layer, totalTokens, steps } = params;
    const thinkingFallback = (step: { readonly text?: string | undefined }): number => {
      if (!step.text) return 0;
      return extractThinkBlocks(step.text).estimatedThinkingTokens;
    };
    if (steps.length <= 1) {
      const costUsd = estimateCostUsd(candidate, {
        ...totalTokens,
        timestamp: new Date().toISOString(),
      });
      const thinkingTokens =
        totalTokens.reasoningTokens > 0
          ? totalTokens.reasoningTokens
          : steps[0]
            ? thinkingFallback(steps[0])
            : 0;
      const { cacheStatus, cacheBreakReason } = this.computePrefixBreakAndStatus({
        req,
        candidate,
        tokens: totalTokens,
      });
      this.recordUsageRow({
        runId: req.runId,
        plane: req.plane,
        layer,
        provider: candidate.provider,
        model: candidate.modelId,
        inputTokens: totalTokens.inputTokens,
        outputTokens: totalTokens.outputTokens,
        cacheReadTokens: totalTokens.cacheReadTokens,
        cacheWriteTokens: totalTokens.cacheWriteTokens,
        thinkingTokens,
        cacheStatus,
        cacheBreakReason,
        reasoningEffort: candidate.reasoningEffort ?? 'default',
        latencyMs: params.latencyMs,
        costUsd,
      });
      return { costUsd, thinkingTokens };
    }

    let totalCost = 0;
    let totalThinking = 0;
    const perStepLatency = Math.max(1, Math.round(params.latencyMs / steps.length));
    for (const step of steps) {
      const tokens = normalizeUsage(step.usage);
      const costUsd = estimateCostUsd(candidate, {
        ...tokens,
        timestamp: new Date().toISOString(),
      });
      const thinkingTokens =
        tokens.reasoningTokens > 0 ? tokens.reasoningTokens : thinkingFallback(step);
      totalCost += costUsd;
      totalThinking += thinkingTokens;
      const { cacheStatus, cacheBreakReason } = this.computePrefixBreakAndStatus({
        req,
        candidate,
        tokens,
      });
      this.recordUsageRow({
        runId: req.runId,
        plane: req.plane,
        layer,
        provider: candidate.provider,
        model: candidate.modelId,
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        cacheReadTokens: tokens.cacheReadTokens,
        cacheWriteTokens: tokens.cacheWriteTokens,
        thinkingTokens,
        cacheStatus,
        cacheBreakReason,
        reasoningEffort: candidate.reasoningEffort ?? 'default',
        latencyMs: perStepLatency,
        costUsd,
      });
    }
    return {
      costUsd: Math.round(totalCost * 1_000_000) / 1_000_000,
      thinkingTokens: totalThinking,
    };
  }

  private recordUsageRow(entry: {
    readonly runId?: string | undefined;
    readonly plane: ServerPlane;
    readonly layer: ModelLayer;
    readonly provider: string;
    readonly model: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens?: number | undefined;
    readonly thinkingTokens?: number | undefined;
    readonly cacheStatus: CacheStatus;
    readonly cacheBreakReason?: string | null | undefined;
    readonly reasoningEffort?: string | null | undefined;
    readonly latencyMs: number;
    readonly costUsd: number;
  }): void {
    const id = `use_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    withImmediateTx(this.options.db, () => {
      this.options.db
        .prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens,
             cache_write_tokens, thinking_tokens, cache_status,
             cache_break_reason, reasoning_effort,
             latency_ms, cost_usd, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          entry.runId ?? null,
          entry.plane,
          entry.layer,
          entry.provider,
          entry.model,
          entry.inputTokens,
          entry.outputTokens,
          entry.cacheReadTokens,
          entry.cacheWriteTokens ?? 0,
          entry.thinkingTokens ?? 0,
          entry.cacheStatus,
          entry.cacheBreakReason ?? null,
          entry.reasoningEffort ?? null,
          entry.latencyMs,
          entry.costUsd,
          createdAt,
        );
    });
  }
}
