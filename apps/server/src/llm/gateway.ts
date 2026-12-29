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
import type { ExplicitReasoningLevel } from '@ailora/model-option-map';

import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import { fetchWithSsrfGuard, type SealedVault } from '../vault/index.js';
import {
  assertCandidateEndpointSafe,
  buildProviderOptionsForRoute,
  classifyErrorDetails,
  compactPromptCacheToolInputHistory,
  createEmbeddingModelForRoute,
  createLanguageModelForRoute,
  createLanguageModelWithSecret,
  createSsrfGuardedProviderFetch,
  estimateCostUsd,
  getBundledCatalogView,
  inferModelCapabilities,
  resolveApiProtocol,
  type ApiProtocol,
  type CreateLanguageModelRuntimeOptions,
  type InferredModelMeta,
  type LlmFetchStageTelemetry,
  type ModelRouteCandidate,
  type ModelScenario,
  type ModelTier,
  type ProviderKind,
  type ReasoningEffort,
  type TierCatalog,
} from './catalog.js';
import {
  loadModelConfigFromSingleSource,
  migrateLegacyModelConfig,
  profileToCandidate,
  synthesizeProvidersV2FromStudio,
  synthesizeStudioFromCatalog,
  validateAndPersistProvidersV2,
  validateProvidersV2Payload,
  type PersistedModelConfig,
  type ProvidersConfigV2,
} from './config-store.js';
import {
  TransportTextProjector,
  createModelTextProjector,
  projectModelText,
  projectTransportText,
  requestMentionsReplacementChar,
} from './projection.js';
import { extractThinkBlocks } from './thinking-bridge.js';
import type { UsageBreakdownReport, UsageSummaryRow } from './usage-report.js';
import {
  applyProviderCacheHints,
  extractStepToolNames,
  normalizeUsage,
  resolveLayerFromRequest,
  sleepWithAbort,
} from './gateway-helpers.js';
import {
  assertReasoningOutputBudget,
  minimumStepOutputTokensForBinding,
  resolveMaxOutputTokensForBinding,
  resolveTotalOutputCapForBinding,
} from './output-budget.js';
import { repairRejectedReasoningHistory } from './reasoning-replay.js';
import {
  ModelRequestAdmission,
  wrapModelWithRequestAdmission,
  type ModelRequestAdmissionEvent,
} from './request-admission.js';
import {
  resolveBindingForCandidate,
  resolveScenarioBindings,
  resolveTierBindings,
  type ResolvedModelBinding,
} from './model-binding.js';
import { computeUsageBreakdown, computeUsageSummary } from './usage-report.js';
export { applyProviderCacheHints } from './gateway-helpers.js';

function isRunawayStreamBreaker(details: ReturnType<typeof classifyErrorDetails>): boolean {
  const phase = details.error.details?.['timeout_phase'];
  return phase === 'stream_max_duration' || phase === 'stream_max_bytes';
}

export type ServerPlane = 'interaction' | 'orchestrator' | 'capabilities' | 'steward';
export type ModelLayer = 'main' | 'worker' | 'verifier' | 'steward';
export type LegacyModelLayer = 'chat' | 'router' | 'watch' | 'attention';
export type CacheStatus = 'hit' | 'miss' | 'unknown';
export type UsageScope = 'main_turn' | 'sidecar' | 'worker' | 'verifier' | 'steward' | 'unknown';
export type { ModelScenario };
export type { UsageBreakdownReport, UsageSummaryRow } from './usage-report.js';

export interface ModelGatewayOptions {
  readonly db: DatabaseSync;
  readonly vault: SealedVault;
  readonly catalog: TierCatalog;
  readonly allowPrivateEgressHosts?: readonly string[] | undefined;
  readonly maxAttemptsPerRoute?: number | undefined;
  readonly baseBackoffMs?: number | undefined;
  /** Minimum wait before retrying a transient rate-limit response on the same route. */
  readonly rateLimitBackoffMs?: number | undefined;
  /** ADR-0076 initial per-bucket admission cap (default 3, matching max concurrent Runs). */
  readonly maxConcurrentRuns?: number | undefined;
  /** Optional shared admission controller for tests/custom wiring; defaults to a process-local one. */
  readonly admission?: ModelRequestAdmission | undefined;
  /**
   * Controls whether `generateText()` uses SSE streaming transport (`streamText`) under the hood
   * to prevent upstream/proxy `headersTimeout` failures during long thinking or code-generation
   * turns. Defaults to `true` for real provider routes and `false` when `resolveLanguageModel`
   * test doubles are injected.
   */
  readonly useStreamingInGenerateText?: boolean | undefined;
  readonly resolveLanguageModel?:
    | ((
        route: ModelRouteCandidate,
        runtimeOptions?: CreateLanguageModelRuntimeOptions,
      ) => Promise<LanguageModel> | LanguageModel)
    | undefined;
  readonly resolveEmbeddingModel?:
    ((route: ModelRouteCandidate) => Promise<EmbeddingModel> | EmbeddingModel) | undefined;
}

export interface GenerateChatRequest {
  readonly tier: Exclude<ModelTier, 'embedding'>;
  readonly scenario?: ModelScenario | undefined;
  readonly plane: ServerPlane;
  readonly layer?: ModelLayer | undefined;
  /** Cache/usage attribution context (ADR-0075); derived from plane/layer when omitted. */
  readonly usageScope?: UsageScope | undefined;
  readonly prefixSha256?: string | undefined;
  readonly traceId: string;
  readonly runId?: string | undefined;
  readonly system?: string | undefined;
  /** Optional ordered system blocks for multi-breakpoint prompt caching (ADR-0113). */
  readonly systemBlocks?:
    readonly { readonly text: string; readonly cacheControl?: boolean | undefined }[] | undefined;
  readonly prompt?: string | undefined;
  readonly messages?: ModelMessage[] | undefined;
  readonly tools?: ToolSet | undefined;
  /** Optional structured final-output schema (ADR-0041 MainTurnResponse contract). */
  readonly outputSchema?: ZodTypeAny | undefined;
  readonly toolChoice?: 'auto' | 'none' | 'required' | undefined;
  readonly maxSteps?: number | undefined;
  /** Stop the multi-step tool loop right after any of these tools executes (e.g. `finish`). */
  readonly stopWhenToolNames?: readonly string[] | undefined;
  /** Optional custom predicate checked after each tool step to halt further model turns immediately. */
  readonly stopWhen?: (() => boolean) | undefined;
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
  /**
   * ADR-0069 Phase 3: restrict candidate routes to models whose resolved capabilities declare
   * vision support. Used by the Clean-Room Evaluator inspect_image primitive so visual claims
   * are only attempted with a model that can actually accept image content.
   */
  readonly requireVision?: boolean | undefined;
  readonly temperature?: number | undefined;
  readonly cacheKey?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  /**
   * ADR-0076: user-visible observer calls (e.g. acceptance presentation) bypass provider
   * admission queuing and never consume capacity, regardless of accounting `usageScope`.
   */
  readonly observer?: boolean | undefined;
}

function deriveUsageScope(
  req: { readonly plane: ServerPlane; readonly usageScope?: UsageScope | undefined },
  layer: ModelLayer,
): UsageScope {
  if (req.usageScope) return req.usageScope;
  switch (req.plane) {
    case 'steward':
      return 'steward';
    case 'capabilities':
      if (layer === 'verifier') return 'verifier';
      return layer === 'worker' ? 'worker' : 'unknown';
    case 'interaction':
      return layer === 'main' ? 'main_turn' : 'sidecar';
    case 'orchestrator':
      return layer === 'worker' ? 'worker' : 'sidecar';
  }
}

/**
 * AI SDK skips client tool execution when a provider response is truncated (`length`) or ends
 * early while still containing tool calls. The returned responseMessages can therefore contain
 * tool calls without matching tool results; replaying them in the next round throws
 * `AI_MissingToolResultsError` and loses the whole run. Patch each assistant tool-call gap with
 * an explicit synthetic error result so the next model round can recover with a smaller retry.
 */
export function completeMissingToolResults(
  responseMessages: readonly ModelMessage[],
): ModelMessage[] {
  const completed: ModelMessage[] = [];
  for (let index = 0; index < responseMessages.length; index += 1) {
    const message = responseMessages[index];
    if (!message) continue;
    completed.push(message);
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const pendingToolCalls = new Map<string, string>();
    for (const part of message.content as unknown[]) {
      if (!part || typeof part !== 'object') continue;
      const record = part as {
        readonly type?: unknown;
        readonly toolCallId?: unknown;
        readonly toolName?: unknown;
        readonly providerExecuted?: unknown;
      };
      if (
        record.type === 'tool-call' &&
        !record.providerExecuted &&
        typeof record.toolCallId === 'string' &&
        typeof record.toolName === 'string'
      ) {
        pendingToolCalls.set(record.toolCallId, record.toolName);
      }
    }
    if (pendingToolCalls.size === 0) continue;
    let nextIndex = index + 1;
    while (nextIndex < responseMessages.length) {
      const toolMessage = responseMessages[nextIndex];
      if (!toolMessage || toolMessage.role !== 'tool') break;
      completed.push(toolMessage);
      if (Array.isArray(toolMessage.content)) {
        for (const part of toolMessage.content as unknown[]) {
          if (!part || typeof part !== 'object') continue;
          const record = part as { readonly type?: unknown; readonly toolCallId?: unknown };
          if (record.type === 'tool-result' && typeof record.toolCallId === 'string') {
            pendingToolCalls.delete(record.toolCallId);
          }
        }
      }
      nextIndex += 1;
    }
    if (pendingToolCalls.size > 0) {
      const missingContent = [...pendingToolCalls.entries()].map(([toolCallId, toolName]) => ({
        type: 'tool-result' as const,
        toolCallId,
        toolName,
        output: {
          type: 'error-text' as const,
          value:
            'This tool call was not executed because the previous response ended before completion (for example it hit the output token limit). Retry with a smaller input or split the work into smaller calls.',
        },
      }));
      completed.push({ role: 'tool', content: missingContent } as ModelMessage);
    }
    index = nextIndex - 1;
  }
  return completed;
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
  readonly reasoningLevels?: readonly ExplicitReasoningLevel[] | undefined;
  readonly reasoningParamMap?: string | undefined;
}

/**
 * Unified Magpie-grade AI SDK Core gateway (`apps/server/src/llm/`):
 * - Single write authority for SQLite `model_usage` with layer & cache-status attribution
 * - `unfitFields` HTTP-400 self-healing + provider cooldowns + 10-class error taxonomy
 * - Pre-call run cost gate + wire `prompt_cache_key` & Anthropic <=4 breakpoints
 */
export interface ModelConfigErrorState {
  readonly code: 'ERR_MODEL_CONFIG_CORRUPT';
  readonly message: string;
}

export class ModelGateway {
  private readonly maxAttemptsPerRoute: number;
  private readonly baseBackoffMs: number;
  private readonly rateLimitBackoffMs: number;
  private modelConfig: PersistedModelConfig;
  private modelConfigError: ModelConfigErrorState | null = null;
  private readonly unfitFieldsByRoute = new Map<string, Set<string>>();
  private readonly providerCooldownUntil = new Map<string, number>();
  private readonly lastPrefixShaByKey = new Map<string, string>();
  private readonly admission: ModelRequestAdmission;

  constructor(private readonly options: ModelGatewayOptions) {
    this.maxAttemptsPerRoute = options.maxAttemptsPerRoute ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 250;
    this.rateLimitBackoffMs = options.rateLimitBackoffMs ?? 2_000;
    this.admission =
      options.admission ??
      new ModelRequestAdmission({
        initialCap: options.maxConcurrentRuns ?? 3,
        onEvent: (event) => this.recordAdmissionEvent(event),
      });
    migrateLegacyModelConfig(options.db);
    this.modelConfig = this.loadModelConfigOrDegrade();
  }

  private recordAdmissionEvent(event: ModelRequestAdmissionEvent): void {
    try {
      appendEventLog(this.options.db, {
        eventType: event.type,
        entityType: 'model_request',
        entityId: event.ticketId,
        payload: {
          ticket_id: event.ticketId,
          bucket: event.bucket,
          provider: event.provider,
          model_id: event.modelId,
          run_id: event.runId ?? null,
          trace_id: event.traceId ?? null,
          usage_scope: event.usageScope,
          wait_ms: event.waitMs,
          limit: event.limit,
          in_flight: event.inFlight,
          queued_at: event.queuedAt,
          admitted_at: event.admittedAt ?? null,
        },
      });
    } catch {
      // Observability must never affect model execution or admission accounting.
    }
  }

  private recordFetchTelemetryEvent(input: {
    readonly telemetry: LlmFetchStageTelemetry;
    readonly attempt: number;
    readonly candidate: ModelRouteCandidate;
    readonly req: GenerateChatRequest;
    readonly layer: ModelLayer;
  }): void {
    try {
      const usageScope = deriveUsageScope(input.req, input.layer);
      appendEventLog(this.options.db, {
        eventType: 'model_request_telemetry',
        entityType: 'model_request',
        entityId: `req_${randomUUID()}`,
        payload: {
          provider: input.candidate.provider,
          model_id: input.candidate.modelId,
          run_id: input.req.runId ?? null,
          trace_id: input.req.traceId ?? null,
          usage_scope: usageScope,
          attempt: input.attempt,
          request_started_at: input.telemetry.requestStartedAt,
          headers_ms: input.telemetry.headersMs,
          first_chunk_ms: input.telemetry.firstChunkMs,
          stream_ms: input.telemetry.streamMs,
          total_ms: input.telemetry.totalMs,
          timeout_phase: input.telemetry.timeoutPhase,
          http_status: input.telemetry.httpStatus,
          ok: input.telemetry.ok,
        },
      });
    } catch {
      // Observability must never affect model execution or admission accounting.
    }
  }

  private loadModelConfigOrDegrade(): PersistedModelConfig {
    try {
      this.modelConfigError = null;
      return loadModelConfigFromSingleSource(this.options.db, this.options.catalog);
    } catch (err) {
      if (!(err instanceof AiloraError) || err.code !== 'ERR_MODEL_CONFIG_CORRUPT') throw err;
      this.modelConfigError = { code: 'ERR_MODEL_CONFIG_CORRUPT', message: err.message };
      // Keep the server bootable so health/model settings surfaces can report the corrupt
      // state explicitly; model operations fail closed via assertModelConfigHealthy().
      const studio = synthesizeStudioFromCatalog(this.options.catalog);
      let providersV2: ProvidersConfigV2;
      try {
        providersV2 = synthesizeProvidersV2FromStudio(studio);
      } catch {
        throw err;
      }
      return { providersV2, studio, catalog: this.options.catalog };
    }
  }

  private assertModelConfigHealthy(): void {
    if (!this.modelConfigError) return;
    throw new AiloraError(this.modelConfigError.code, this.modelConfigError.message, {
      details: { recovery: 'restore_config_snapshot_or_save_model_config' },
    });
  }

  /** Non-null when canonical llm_providers_v2 is corrupt/unmigrated (fail-closed state). */
  getModelConfigError(): ModelConfigErrorState | null {
    return this.modelConfigError;
  }

  getCatalog(): TierCatalog {
    return this.modelConfig.catalog;
  }

  getStudioConfig(): PersistedModelConfig['studio'] {
    return this.modelConfig.studio;
  }

  getProvidersV2Config(): ProvidersConfigV2 {
    return this.modelConfig.providersV2;
  }

  private clearConfigDerivedCaches(): void {
    this.unfitFieldsByRoute.clear();
    this.providerCooldownUntil.clear();
    this.lastPrefixShaByKey.clear();
  }

  /** Reload derived runtime projections after backup restore or external DB changes. */
  reloadModelConfig(): void {
    migrateLegacyModelConfig(this.options.db);
    this.modelConfig = this.loadModelConfigOrDegrade();
    this.clearConfigDerivedCaches();
  }

  /** Shared schema + outbound validation used by backup restore before persisting settings. */
  async validateModelConfigPayload(rawV2: unknown): Promise<ProvidersConfigV2> {
    return validateProvidersV2Payload(rawV2, this.options.allowPrivateEgressHosts);
  }

  getBundledCatalogInfo() {
    return getBundledCatalogView();
  }

  private listVisibleVaultHandles(): readonly string[] {
    return this.options.vault
      .listHandles()
      .filter((handle) => this.options.vault.getNamespace(handle) !== 'browser');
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
      configured_handles: this.listVisibleVaultHandles(),
    };
  }

  clearBrowserSiteCredentials(): number {
    if (!this.options.vault.isUnlocked) return 0;
    const handles = this.options.vault
      .listHandles()
      .filter((handle) => this.options.vault.getNamespace(handle) === 'browser');
    let removed = 0;
    for (const handle of handles) {
      try {
        if (this.options.vault.deleteSecretForNamespace(handle, 'browser')) {
          removed += 1;
        }
      } catch {
        // Best-effort cleanup during Day-0 reset.
      }
    }
    return removed;
  }

  isTierReady(tier: Exclude<ModelTier, 'embedding'>): boolean {
    if (this.modelConfigError) return false;
    const candidates = this.modelConfig.catalog[tier];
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

  /**
   * True when at least one configured, ready chat route declares vision capability. Callers
   * must still fail closed on the actual vision call: capability metadata can be incomplete.
   */
  supportsVision(): boolean {
    if (this.modelConfigError) return false;
    if (!this.options.resolveLanguageModel && !this.options.vault.isUnlocked) return false;
    for (const tier of ['deep', 'balanced', 'fast_cheap'] as const) {
      try {
        for (const candidate of this.getCandidates(tier)) {
          if (inferModelCapabilities(candidate).capabilities.vision) return true;
        }
      } catch {
        // Try the next tier; absence of one tier must not crash inspection.
      }
    }
    return false;
  }

  hasMediaGenerationReady(): boolean {
    const media = this.modelConfig.studio.mediaGeneration;
    if (!media || !media.enabled) return false;
    if (this.options.resolveLanguageModel) return true;
    if (!this.options.vault.isUnlocked) return false;
    const linked = media.profileId
      ? this.modelConfig.studio.profiles.find((p) => p.id === media.profileId)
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
      route = this.getBindingsForScenario(scenario, fallbackTier)[0]?.candidate;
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

  assertModelCredentialHandle(
    handle: string,
    options?: { readonly allowUnboundNew?: boolean | undefined },
  ): void {
    this.options.vault.assertHandleUsableInNamespace(handle, 'model', options);
  }

  setCredential(
    handle: string,
    plaintextSecret: string,
    options?: { readonly namespace?: import('../vault/index.js').CredentialNamespace | undefined },
  ): readonly string[] {
    const validatedHandle = CredentialHandleSchema.parse(handle);
    const trimmed = plaintextSecret.trim();
    if (!trimmed) {
      throw new AiloraError('ERR_VALIDATION', 'API credential cannot be empty');
    }
    this.options.vault.setSecret(validatedHandle, trimmed, options);
    appendAuditLog(this.options.db, {
      actor: 'user',
      plane: 'vault',
      action: 'vault.credential.upserted',
      targetRef: validatedHandle,
      metadata: { configured: true },
    });
    return this.listVisibleVaultHandles();
  }

  /**
   * Stores a short-lived out-of-band approval value (e.g. MCP elicitation content) in the
   * encrypted vault without exposing or logging the plaintext. Callers delete it after the
   * single approved retry consumes it.
   */
  storeEphemeralSecret(handle: string, plaintextSecret: string): void {
    const validatedHandle = CredentialHandleSchema.parse(handle);
    if (!plaintextSecret || plaintextSecret.length === 0) {
      throw new AiloraError('ERR_VALIDATION', 'Transient secret cannot be empty');
    }
    this.options.vault.setSecret(validatedHandle, plaintextSecret, { namespace: 'mcp' });
    appendAuditLog(this.options.db, {
      actor: 'user',
      plane: 'vault',
      action: 'vault.ephemeral_secret.stored',
      targetRef: validatedHandle,
      metadata: { kind: 'mcp_elicitation', value_logged: false },
    });
  }

  deleteEphemeralSecret(handle: string): boolean {
    const validatedHandle = CredentialHandleSchema.parse(handle);
    return this.options.vault.deleteSecret(validatedHandle);
  }

  deleteCredential(
    handle: string,
    options?: { readonly namespace?: import('../vault/index.js').CredentialNamespace | undefined },
  ): boolean {
    const validatedHandle = CredentialHandleSchema.parse(handle);
    const deleted = options?.namespace
      ? this.options.vault.deleteSecretForNamespace(validatedHandle, options.namespace)
      : this.options.vault.deleteSecret(validatedHandle);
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

  async updateProvidersV2Config(newV2: ProvidersConfigV2): Promise<PersistedModelConfig> {
    // Structural namespace gate BEFORE persisting to SQLite so forbidden handles never commit.
    for (const prv of newV2.providers) {
      this.options.vault.assertHandleUsableInNamespace(prv.credentialHandle, 'model', {
        allowUnboundNew: true,
      });
    }
    if (newV2.mediaGeneration?.credentialHandle) {
      this.options.vault.assertHandleUsableInNamespace(
        newV2.mediaGeneration.credentialHandle,
        'model',
        { allowUnboundNew: true },
      );
    }
    const saved = await validateAndPersistProvidersV2(
      this.options.db,
      newV2,
      this.options.allowPrivateEgressHosts,
    );
    this.modelConfig = saved;
    this.modelConfigError = null;
    this.clearConfigDerivedCaches();
    return saved;
  }

  async testConnection(input: TestProfileInput = {}): Promise<{
    readonly ok: boolean;
    readonly model?: string | undefined;
    readonly provider?: string | undefined;
    readonly latency_ms: number;
    readonly message?: string | undefined;
  }> {
    const started = performance.now();
    let candidate: ModelRouteCandidate | undefined;
    let binding: ResolvedModelBinding | undefined;
    try {
      if (input.profileId) {
        const found = this.modelConfig.studio.profiles.find((p) => p.id === input.profileId);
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
          ...(input.reasoningLevels !== undefined
            ? { reasoningLevels: input.reasoningLevels }
            : {}),
          ...(input.reasoningParamMap !== undefined
            ? { reasoningParamMap: input.reasoningParamMap }
            : {}),
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        };
      }

      if (!candidate) {
        binding = this.getBindingsForScenario('dialogue', 'balanced')[0];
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
        this.options.vault.assertHandleUsableInNamespace(candidate.credentialHandle, 'model', {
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
          const savedProviders = this.modelConfig.providersV2.providers.filter(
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
      const model = this.options.resolveLanguageModel
        ? await this.options.resolveLanguageModel(candidate)
        : effectiveInlineSecret
          ? await createLanguageModelWithSecret(
              candidate,
              effectiveInlineSecret,
              this.options.allowPrivateEgressHosts,
            )
          : await createLanguageModelForRoute(
              candidate,
              this.options.vault,
              this.options.allowPrivateEgressHosts,
            );

      const providerOptions = buildProviderOptionsForRoute(candidate);
      const testMaxOutputTokens = resolveMaxOutputTokensForBinding(binding, 16);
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

  async generateAvatarImage(params: {
    readonly prompt: string;
    readonly size?: '512x512' | '1024x1024' | undefined;
    readonly traceId: string;
    readonly runId?: string | undefined;
  }): Promise<{ readonly bytes: Buffer; readonly mimeType: string } | null> {
    this.assertModelConfigHealthy();
    const media = this.modelConfig.studio.mediaGeneration;
    if (!media || !media.enabled) return null;
    if (!this.options.vault.isUnlocked) return null;

    const linkedProfile = media.profileId
      ? this.modelConfig.studio.profiles.find((p) => p.id === media.profileId)
      : undefined;
    const resolvedHandle = linkedProfile?.credentialHandle ?? media.credentialHandle;
    const resolvedModelId = media.modelId.trim() || linkedProfile?.modelId || 'dall-e-3';
    const resolvedProvider = linkedProfile?.provider ?? media.provider;
    const resolvedAllowPrivate = linkedProfile?.allowPrivateHost ?? media.allowPrivateHost ?? false;

    const apiKey = this.options.vault.getSecretForNamespace(resolvedHandle, 'model');
    const rawBase =
      media.baseUrl?.trim() || linkedProfile?.baseUrl?.trim() || 'https://api.openai.com/v1';
    const endpoint = `${rawBase.replace(/\/+$/, '')}/images/generations`;
    const guardedFetch = createSsrfGuardedProviderFetch(
      { baseUrl: endpoint, allowPrivateHost: resolvedAllowPrivate },
      this.options.allowPrivateEgressHosts ?? [],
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
        this.options.allowPrivateEgressHosts ?? [],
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
            this.options.allowPrivateEgressHosts ?? [],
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

    this.recordUsageRow({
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

  private throwSubtreeBudgetExceeded(
    traceId: string,
    runId: string,
    rootRunId: string,
    spentUsd: number,
    maxCostUsd: number,
  ): never {
    throw new AiloraError(
      'ERR_CONFLICT',
      `Task subtree cost budget exceeded for run "${runId}" ($${spentUsd.toFixed(4)} / $${maxCostUsd.toFixed(4)})`,
      {
        traceId,
        details: {
          reason: 'run_budget_exceeded',
          scope: 'task_subtree',
          root_run_id: rootRunId,
          spent_usd: spentUsd,
          max_cost_usd: maxCostUsd,
        },
      },
    );
  }

  /**
   * Ordinary runs use their parent lineage root. A root-sibling Clean-Room Evaluator run
   * resolves back to the subject task root so its spend is counted against the same task
   * max_cost_usd hard gate as worker/repair calls.
   */
  private resolveTaskRootForBudget(runId: string): string {
    const rootId = this.findRunRootId(runId);
    const row = this.options.db
      .prepare('SELECT agent_role, parent_run_id FROM runs WHERE id = ?')
      .get(rootId) as { agent_role: string | null; parent_run_id: string | null } | undefined;
    if (!row || row.parent_run_id) return rootId;
    if (row.agent_role === 'verifier') {
      const metaRow = this.options.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(rootId) as { value_json: string } | undefined;
      if (metaRow) {
        try {
          const meta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
          const explicitRoot = meta['evaluator_task_root_run_id'];
          if (typeof explicitRoot === 'string' && explicitRoot.length > 0) {
            return this.findRunRootId(explicitRoot);
          }
          const subjectRunId = meta['subject_run_id'];
          if (typeof subjectRunId === 'string' && subjectRunId.length > 0) {
            return this.findRunRootId(subjectRunId);
          }
        } catch {
          // malformed task meta falls back to the run's own root
        }
      }
    }
    return rootId;
  }

  private getTaskCostSetUsd(rootRunId: string, excludedRunIds: readonly string[] = []): number {
    const excluded = new Set(excludedRunIds);
    const rows = this.options.db
      .prepare(
        `WITH RECURSIVE task_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN task_tree t ON r.parent_run_id = t.id
         ),
         cost_runs(id) AS (
           SELECT id FROM task_tree
           UNION
           SELECT rc.run_id
           FROM run_context rc
           JOIN runs r ON r.id = rc.run_id
           WHERE rc.key = 'task_meta'
             AND r.agent_role = 'verifier'
             AND json_valid(rc.value_json)
             AND (
               json_extract(rc.value_json, '$.evaluator_task_root_run_id') = ?
               OR json_extract(rc.value_json, '$.subject_run_id') IN (SELECT id FROM task_tree)
             )
         )
         SELECT run_id, COALESCE(SUM(cost_usd), 0) AS cost FROM model_usage
         WHERE run_id IN (SELECT id FROM cost_runs)
         GROUP BY run_id`,
      )
      .all(rootRunId, rootRunId) as Array<{ run_id: string; cost: number }>;
    let total = 0;
    for (const row of rows) {
      if (excluded.has(row.run_id)) continue;
      if (typeof row.cost === 'number' && Number.isFinite(row.cost)) total += row.cost;
    }
    return total;
  }

  /** Recursive subtree SUM(model_usage.cost_usd) against the task root run's max_cost_usd. */
  private readTaskBudgetGuard(runId: string | undefined): {
    readonly rootRunId: string;
    readonly maxCostUsd: number;
    readonly treeCostUsd: number;
  } | null {
    if (!runId) return null;
    const rootRunId = this.resolveTaskRootForBudget(runId);
    const row = this.options.db
      .prepare('SELECT max_cost_usd FROM runs WHERE id = ?')
      .get(rootRunId) as { max_cost_usd: number } | undefined;
    if (!row || !(row.max_cost_usd > 0)) return null;
    return {
      rootRunId,
      maxCostUsd: row.max_cost_usd,
      treeCostUsd: this.getTaskCostSetUsd(rootRunId),
    };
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
    const taskGuard = this.readTaskBudgetGuard(runId);
    if (taskGuard && taskGuard.treeCostUsd >= taskGuard.maxCostUsd - 1e-9) {
      this.throwSubtreeBudgetExceeded(
        traceId,
        runId,
        taskGuard.rootRunId,
        taskGuard.treeCostUsd,
        taskGuard.maxCostUsd,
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

  private credentialCooldownSignature(candidate: ModelRouteCandidate): string {
    // Account/credential-scoped: invalid key or exhausted balance applies to every model
    // profile sharing that credential.
    return `cred:${candidate.provider}:${candidate.baseUrl ?? ''}:${candidate.credentialHandle}`;
  }

  private modelCooldownSignature(candidate: ModelRouteCandidate): string {
    // Model-scoped: rate limits, overload, timeouts, or network blips on one model on a
    // shared relay key must not block failover to sibling models on the same key.
    return `route:${candidate.provider}:${candidate.baseUrl ?? ''}:${candidate.modelId}:${candidate.credentialHandle}`;
  }

  private cooldownSignatureForError(
    candidate: ModelRouteCandidate,
    errorClass: ReturnType<typeof classifyErrorDetails>['errorClass'],
  ): string {
    if (errorClass === 'auth' || errorClass === 'billing') {
      return this.credentialCooldownSignature(candidate);
    }
    return this.modelCooldownSignature(candidate);
  }

  private isRouteCooling(candidate: ModelRouteCandidate, now = Date.now()): boolean {
    return (
      (this.providerCooldownUntil.get(this.credentialCooldownSignature(candidate)) ?? 0) > now ||
      (this.providerCooldownUntil.get(this.modelCooldownSignature(candidate)) ?? 0) > now
    );
  }

  private clearRouteCooldown(candidate: ModelRouteCandidate): void {
    this.providerCooldownUntil.delete(this.modelCooldownSignature(candidate));
    this.providerCooldownUntil.delete(this.credentialCooldownSignature(candidate));
  }

  private hasFailedCandidateSignature(
    failedSignatures: ReadonlySet<string>,
    candidate: ModelRouteCandidate,
  ): boolean {
    return (
      failedSignatures.has(this.credentialCooldownSignature(candidate)) ||
      failedSignatures.has(this.modelCooldownSignature(candidate))
    );
  }

  private computeRetryDelayMs(
    attempt: number,
    details: ReturnType<typeof classifyErrorDetails>,
  ): number {
    const expMs =
      this.baseBackoffMs > 0
        ? Math.min(30_000, this.baseBackoffMs * 2 ** Math.max(0, attempt - 1))
        : 0;
    const jitteredMs = expMs > 0 ? Math.round(expMs * (0.75 + Math.random() * 0.5)) : 0;
    if (details.errorClass === 'rate_limit') {
      return Math.max(jitteredMs, details.retryAfterMs ?? this.rateLimitBackoffMs);
    }
    return Math.max(jitteredMs, details.retryAfterMs ?? 0);
  }

  private getStripFieldsForRoute(candidate: ModelRouteCandidate): Set<string> {
    const key = this.routeSignature(candidate);
    const persisted = this.unfitFieldsByRoute.get(key);
    return persisted ? new Set(persisted) : new Set<string>();
  }

  /**
   * Only non-semantic cache hints may persist route-wide after a 400. Reasoning fields are
   * user-authoritative (ADR-0075): a one-off rejection must never poison later calls or
   * silently downgrade the configured level.
   */
  private persistUnfitField(candidate: ModelRouteCandidate, field: string): void {
    if (field === 'reasoning_effort' || field === 'reasoning_content') return;
    const key = this.routeSignature(candidate);
    let set = this.unfitFieldsByRoute.get(key);
    if (!set) {
      set = new Set<string>();
      this.unfitFieldsByRoute.set(key, set);
    }
    set.add(field);
  }

  private filterBindingsByCooldown(
    bindings: readonly ResolvedModelBinding[],
  ): readonly ResolvedModelBinding[] {
    const now = Date.now();
    const healthy = bindings.filter((binding) => !this.isRouteCooling(binding.candidate, now));
    return healthy.length > 0 ? healthy : bindings;
  }

  private filterCandidatesByCooldown(
    candidates: readonly ModelRouteCandidate[],
  ): readonly ModelRouteCandidate[] {
    const now = Date.now();
    const healthy = candidates.filter((candidate) => !this.isRouteCooling(candidate, now));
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
      if (this.lastPrefixShaByKey.has(params.req.cacheKey)) {
        this.lastPrefixShaByKey.delete(params.req.cacheKey);
      }
      this.lastPrefixShaByKey.set(params.req.cacheKey, params.req.prefixSha256);
      if (this.lastPrefixShaByKey.size > 512) {
        const oldestKey = this.lastPrefixShaByKey.keys().next().value;
        if (oldestKey !== undefined) this.lastPrefixShaByKey.delete(oldestKey);
      }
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
    this.assertModelConfigHealthy();
    this.assertRunBudgetAvailable(req.runId, req.traceId);

    const rawBindings = req.scenario
      ? this.getBindingsForScenario(req.scenario, req.tier)
      : resolveTierBindings(this.getCandidates(req.tier));
    const visionBindings = req.requireVision
      ? rawBindings.filter(
          (binding) => inferModelCapabilities(binding.candidate).capabilities.vision,
        )
      : rawBindings;
    if (req.requireVision && visionBindings.length === 0) {
      throw new AiloraError(
        'ERR_LLM_INVALID',
        'No configured model route supports vision input for image inspection',
      );
    }
    const candidates = this.filterBindingsByCooldown(visionBindings);
    const layer = resolveLayerFromRequest(req.layer, req.plane);
    let lastError: AiloraError | null = null;
    const failedSignatures = new Set<string>();

    for (const binding of candidates) {
      const candidate = binding.candidate;
      // Skip profiles whose credential (auth/billing) or exact model route already failed and
      // is cooling down during this call.
      if (
        this.hasFailedCandidateSignature(failedSignatures, candidate) &&
        this.isRouteCooling(candidate)
      ) {
        continue;
      }
      let didRepairReasoning = false;
      for (let attempt = 1; attempt <= this.maxAttemptsPerRoute; attempt++) {
        const startedAt = performance.now();
        let executeSawStepActivity = false;
        try {
          const stripFields = this.getStripFieldsForRoute(candidate);
          let hinted = applyProviderCacheHints(
            candidate,
            req.system,
            req.messages,
            req.systemBlocks,
          );

          const executeWithOptions = async (overrideStrip?: ReadonlySet<string>) => {
            executeSawStepActivity = false;
            const activeStrip = overrideStrip ?? stripFields;
            const runtimeOpts: CreateLanguageModelRuntimeOptions = {
              ...(req.cacheKey && !activeStrip.has('prompt_cache_key')
                ? { promptCacheKey: req.cacheKey }
                : {}),
              ...(activeStrip.size > 0 ? { stripBodyFields: activeStrip } : {}),
              onFetchTelemetry: (telemetry) =>
                this.recordFetchTelemetryEvent({
                  telemetry,
                  attempt,
                  candidate,
                  req,
                  layer,
                }),
            };
            const resolvedModel = await this.getLanguageModel(candidate, runtimeOpts);
            const model = this.wrapLanguageModelForAdmission(resolvedModel, candidate, req, layer);
            const providerOptions = buildProviderOptionsForRoute(candidate, {
              cacheKey: req.cacheKey,
              stripFields: activeStrip,
            });
            const configuredMaxOutputTokens = resolveMaxOutputTokensForBinding(
              binding,
              req.maxOutputTokens,
            );
            const outputCap = resolveTotalOutputCapForBinding(
              binding,
              req.maxTotalOutputTokens,
              req.tools !== undefined ? (req.maxSteps ?? 6) : 1,
            );
            const minimumStepOutputTokens = minimumStepOutputTokensForBinding(
              binding,
              req.maxOutputTokens,
              req.maxTotalOutputTokens,
            );
            const repairGuard = this.readRepairCostGuard(req.runId);
            const repairSpentBefore = repairGuard
              ? Math.max(0, repairGuard.treeCostUsd - repairGuard.baselineRunCostUsd)
              : 0;
            const taskGuard = this.readTaskBudgetGuard(req.runId);
            const taskSpentBefore = taskGuard?.treeCostUsd ?? 0;
            const estimatePromptTokensUpperBound = (payload: unknown): number => {
              try {
                return Buffer.byteLength(JSON.stringify(payload) ?? '', 'utf8') + 1024;
              } catch {
                return 16_384;
              }
            };
            const estimateInputCostUsd = (inputTokens: number): number =>
              estimateCostUsd(candidate, {
                inputTokens: Math.max(0, Math.ceil(inputTokens)),
                outputTokens: 0,
                cacheReadTokens: 0,
                timestamp: new Date().toISOString(),
              });
            const outputPricePerToken =
              estimateCostUsd(candidate, {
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
                total += estimateCostUsd(candidate, {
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
            if (taskGuard) {
              const remainingBudget = taskGuard.maxCostUsd - taskSpentBefore;
              if (remainingBudget <= 1e-9) {
                this.throwSubtreeBudgetExceeded(
                  req.traceId,
                  req.runId ?? '',
                  taskGuard.rootRunId,
                  taskSpentBefore,
                  taskGuard.maxCostUsd,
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
                this.throwSubtreeBudgetExceeded(
                  req.traceId,
                  req.runId ?? '',
                  taskGuard.rootRunId,
                  taskSpentBefore,
                  taskGuard.maxCostUsd,
                );
              }
              initialMaxOutputTokens = Math.min(initialMaxOutputTokens, affordable);
            }
            const stopConditions: Array<StopCondition<ToolSet>> = [stepCountIs(req.maxSteps ?? 6)];
            if (outputCap !== undefined) {
              stopConditions.push(({ steps }) => totalOutputTokens(steps) >= outputCap);
            }
            if (req.stopWhenToolNames && req.stopWhenToolNames.length > 0) {
              const stopToolNames = new Set(req.stopWhenToolNames);
              stopConditions.push(({ steps }) => {
                const lastStep = steps[steps.length - 1];
                return Boolean(
                  lastStep?.toolCalls?.some((call) => stopToolNames.has(call.toolName)),
                );
              });
            }
            if (req.stopWhen) {
              const predicate = req.stopWhen;
              stopConditions.push(() => Boolean(predicate()));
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
            if (taskGuard) {
              stopConditions.push(({ steps }) => {
                const spent = taskSpentBefore + stepsCostUsd(steps);
                const remaining = taskGuard.maxCostUsd - spent;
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
                const nextInputUpper =
                  lastUsage.inputTokens + lastUsage.outputTokens + toolResultBytes + 1024;
                const nextInputCost = estimateInputCostUsd(nextInputUpper);
                return remaining <= nextInputCost + outputPricePerToken + 1e-9;
              });
            }
            const prepareStep: PrepareStepFunction<ToolSet> | undefined =
              req.tools !== undefined || outputCap !== undefined || repairGuard || taskGuard
                ? ({ steps, messages, instructions }) => {
                    let stepMaxOutputTokens = configuredMaxOutputTokens;
                    let capActive = false;
                    const applyStepCap = (cap: number): void => {
                      capActive = true;
                      stepMaxOutputTokens = Math.min(stepMaxOutputTokens, cap);
                    };
                    if (outputCap !== undefined) {
                      applyStepCap(outputCap - totalOutputTokens(steps));
                    }
                    if (repairGuard) {
                      const spent = repairSpentBefore + stepsCostUsd(steps);
                      const remainingBudget = repairGuard.remainingUsd - spent;
                      if (remainingBudget <= 1e-9) {
                        applyStepCap(0);
                      } else {
                        const promptUpper = estimatePromptTokensUpperBound({
                          instructions: instructions ?? null,
                          messages,
                        });
                        applyStepCap(affordableOutputTokens(remainingBudget, promptUpper));
                      }
                    }
                    if (taskGuard) {
                      const spent = taskSpentBefore + stepsCostUsd(steps);
                      const remainingBudget = taskGuard.maxCostUsd - spent;
                      if (remainingBudget <= 1e-9) {
                        applyStepCap(0);
                      } else {
                        const promptUpper = estimatePromptTokensUpperBound({
                          instructions: instructions ?? null,
                          messages,
                        });
                        applyStepCap(affordableOutputTokens(remainingBudget, promptUpper));
                      }
                    }
                    if (capActive) {
                      if (
                        binding.outputPolicy.reasoningEnabled &&
                        stepMaxOutputTokens < minimumStepOutputTokens
                      ) {
                        throw new AiloraError(
                          'ERR_LLM_OUTPUT_BUDGET',
                          `Remaining output budget ${stepMaxOutputTokens} cannot fit reasoning level "${binding.reasoningLevel}" (minimum ${minimumStepOutputTokens} tokens per step)`,
                          {
                            details: {
                              model: candidate.modelId,
                              reasoningLevel: binding.reasoningLevel,
                              remainingOutputTokens: stepMaxOutputTokens,
                              minimumOutputTokens: minimumStepOutputTokens,
                            },
                          },
                        );
                      }
                      stepMaxOutputTokens = Math.max(1, Math.floor(stepMaxOutputTokens));
                    }
                    const compactedMessages = compactPromptCacheToolInputHistory(
                      messages as ModelMessage[],
                    );
                    const messagesChanged = compactedMessages !== messages;
                    if (!capActive && !messagesChanged) return {};
                    return {
                      ...(capActive ? { maxOutputTokens: stepMaxOutputTokens } : {}),
                      ...(messagesChanged ? { messages: compactedMessages } : {}),
                    };
                  }
                : undefined;
            assertReasoningOutputBudget({
              binding,
              providerOptions,
              maxOutputTokens: initialMaxOutputTokens,
              requestedMaxOutputTokens: req.maxOutputTokens,
              visibleOutputCap: req.maxTotalOutputTokens,
            });
            const commonCallOptions = {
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
                    onToolExecutionStart: (event: unknown) => {
                      executeSawStepActivity = true;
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
              onStepFinish: (step: {
                readonly text: string;
                readonly reasoningText?: string | undefined;
                readonly toolCalls: readonly { readonly toolName: string }[];
                readonly toolResults: readonly unknown[];
                readonly files: readonly unknown[];
                readonly sources: readonly unknown[];
              }) => {
                const toolNames = extractStepToolNames(step);
                if (
                  step.text.length > 0 ||
                  (step.reasoningText?.length ?? 0) > 0 ||
                  toolNames.length > 0 ||
                  step.toolResults.length > 0 ||
                  step.files.length > 0 ||
                  step.sources.length > 0
                ) {
                  executeSawStepActivity = true;
                }
                req.onStepFinish?.({ toolNames });
              },
              ...(providerOptions !== undefined ? { providerOptions } : {}),
              maxOutputTokens: Math.max(1, Math.floor(initialMaxOutputTokens)),
              ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
              ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
            };
            const useStreamingTransport =
              req.outputSchema === undefined &&
              (this.options.useStreamingInGenerateText ?? !this.options.resolveLanguageModel);
            if (useStreamingTransport) {
              // Real HTTP providers (especially thinking/coding models behind proxies) can spend
              // >120-300s generating before sending a non-streaming response body, triggering
              // `headersTimeout` / 524 Gateway Timeout. Consuming `streamText()` internally keeps
              // HTTP headers fast (~1-3s) and resets stream-idle timers on every token/reasoning delta.
              let streamError: unknown;
              const streamHandle = streamText({
                ...commonCallOptions,
                onError: (event) => {
                  if (streamError === undefined) streamError = event.error;
                },
              });
              await streamHandle.consumeStream({
                onError: (error) => {
                  if (streamError === undefined) streamError = error;
                },
              });
              if (streamError !== undefined) {
                throw streamError;
              }
              const [text, totalUsage, steps, responseMessages] = await Promise.all([
                streamHandle.text,
                streamHandle.totalUsage,
                streamHandle.steps,
                streamHandle.responseMessages,
              ]);
              return {
                text,
                totalUsage,
                steps,
                responseMessages,
              };
            }
            const generated = await generateText(commonCallOptions);
            return {
              text: generated.text,
              totalUsage: generated.totalUsage,
              steps: generated.steps,
              responseMessages: generated.responseMessages,
            };
          };

          let result;
          try {
            result = await executeWithOptions();
          } catch (innerErr) {
            const details = classifyErrorDetails(innerErr, req.traceId);
            if (details.error.code === 'ERR_LLM_OUTPUT_BUDGET') {
              throw details.error;
            }
            if (details.reasoningReplayRejected) {
              // Provider rejected historical reasoning/signature metadata. Repair the history
              // projection (persisting a deterministic rejected marker on caller-owned worker
              // messages) instead of stripping the user's reasoning_effort setting.
              if (didRepairReasoning || executeSawStepActivity) throw details.error;
              didRepairReasoning = true;
              const repaired = repairRejectedReasoningHistory(
                (req.messages ?? []) as unknown[],
                resolveApiProtocol(candidate.provider, candidate.apiProtocol),
              );
              if (repaired === 0) throw details.error;
              hinted = applyProviderCacheHints(
                candidate,
                req.system,
                req.messages,
                req.systemBlocks,
              );
              result = await executeWithOptions();
            } else if (details.error.httpStatus === 400 && !executeSawStepActivity) {
              const hint = details.rejectedFieldHint;
              if (!hint) throw details.error;
              stripFields.add(hint);
              if (hint === 'prompt_cache_key' || hint === 'stream_options') {
                this.persistUnfitField(candidate, hint);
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
            candidate: candidate,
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

          this.clearRouteCooldown(candidate);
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
            responseMessages: completeMissingToolResults(
              result.responseMessages as unknown as ModelMessage[],
            ),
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
          if (req.abortSignal?.aborted) {
            throw details.error;
          }
          lastError = details.error;
          if (details.cooldownMs > 0) {
            const signature = this.cooldownSignatureForError(candidate, details.errorClass);
            failedSignatures.add(signature);
            this.providerCooldownUntil.set(signature, Date.now() + details.cooldownMs);
          }

          // Never blindly retry from messages[0] or fail over to another candidate after a tool
          // or earlier step already executed: re-running from the start would duplicate side
          // effects and throw away completed work.
          if (executeSawStepActivity) {
            throw details.error;
          }

          // Route-level failures (auth, billing, quota, invalid request, network, etc.) fall
          // through to the next configured candidate profile instead of aborting the whole
          // tier. Only transient rate/overload/timeout/network errors retry the same route;
          // auth, billing, quota, and runaway-stream circuit breakers (stream_max_duration /
          // stream_max_bytes) skip same-route retry so a looping model is never hammered 3x.
          const retrySameRoute =
            details.error.retryable &&
            !isRunawayStreamBreaker(details) &&
            details.errorClass !== 'auth' &&
            details.errorClass !== 'billing' &&
            details.errorClass !== 'quota' &&
            attempt < this.maxAttemptsPerRoute;
          if (retrySameRoute) {
            const retryDelayMs = this.computeRetryDelayMs(attempt, details);
            await sleepWithAbort(retryDelayMs, req.abortSignal);
            continue;
          }
          break;
        }
      }
    }

    throw (
      lastError ??
      new AiloraError('ERR_LLM_INVALID', 'No candidate model routes succeeded', {
        ...(candidates.length === 0 ? { details: { reason: 'unconfigured' } } : {}),
      })
    );
  }

  async streamText(req: GenerateChatRequest): Promise<StreamChatHandle> {
    this.assertModelConfigHealthy();
    this.assertRunBudgetAvailable(req.runId, req.traceId);

    const rawBindings = req.scenario
      ? this.getBindingsForScenario(req.scenario, req.tier)
      : resolveTierBindings(this.getCandidates(req.tier));
    const visionBindings = req.requireVision
      ? rawBindings.filter(
          (binding) => inferModelCapabilities(binding.candidate).capabilities.vision,
        )
      : rawBindings;
    if (req.requireVision && visionBindings.length === 0) {
      throw new AiloraError(
        'ERR_LLM_INVALID',
        'No configured model route supports vision input for image inspection',
      );
    }
    const candidates = this.filterBindingsByCooldown(visionBindings);
    if (candidates.length === 0) {
      throw new AiloraError('ERR_LLM_INVALID', `No model configured for tier "${req.tier}"`, {
        details: { reason: 'unconfigured' },
      });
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
      if (req.abortSignal?.aborted) return;
      if (details.cooldownMs > 0) {
        const signature = this.cooldownSignatureForError(candidate, details.errorClass);
        failedSignatures.add(signature);
        this.providerCooldownUntil.set(signature, Date.now() + details.cooldownMs);
      }
    };

    const createSlot = (binding: ResolvedModelBinding) => {
      const candidate = binding.candidate;
      const stripFields = this.getStripFieldsForRoute(candidate);
      let hinted = applyProviderCacheHints(candidate, req.system, req.messages, req.systemBlocks);
      let streamError: unknown = null;
      let didRepairReasoning = false;
      let slotAttempt = 0;
      const repairReasoning = (): boolean => {
        if (didRepairReasoning) return false;
        didRepairReasoning = true;
        const repaired = repairRejectedReasoningHistory(
          (req.messages ?? []) as unknown[],
          resolveApiProtocol(candidate.provider, candidate.apiProtocol),
        );
        if (repaired === 0) return false;
        // Repair is persisted on caller-owned worker messages and the cache hints are
        // recomputed so the retried request uses the same deterministic repaired prefix.
        hinted = applyProviderCacheHints(candidate, req.system, req.messages, req.systemBlocks);
        return true;
      };
      const open = async (activeStrip: ReadonlySet<string>) => {
        streamError = null;
        const currentAttempt = (slotAttempt += 1);
        const runtimeOpts: CreateLanguageModelRuntimeOptions = {
          ...(req.cacheKey && !activeStrip.has('prompt_cache_key')
            ? { promptCacheKey: req.cacheKey }
            : {}),
          ...(activeStrip.size > 0 ? { stripBodyFields: activeStrip } : {}),
          onFetchTelemetry: (telemetry) =>
            this.recordFetchTelemetryEvent({
              telemetry,
              attempt: currentAttempt,
              candidate,
              req,
              layer,
            }),
        };
        const resolvedModel = await this.getLanguageModel(candidate, runtimeOpts);
        const model = this.wrapLanguageModelForAdmission(resolvedModel, candidate, req, layer);
        const providerOptions = buildProviderOptionsForRoute(candidate, {
          cacheKey: req.cacheKey,
          stripFields: activeStrip,
        });
        const wireMaxOutputTokens = resolveMaxOutputTokensForBinding(binding, req.maxOutputTokens);
        assertReasoningOutputBudget({
          binding,
          providerOptions,
          maxOutputTokens: wireMaxOutputTokens,
          requestedMaxOutputTokens: req.maxOutputTokens,
          visibleOutputCap: req.maxTotalOutputTokens,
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
          maxOutputTokens: wireMaxOutputTokens,
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
        });
      };
      return {
        candidate,
        stripFields,
        get hinted() {
          return hinted;
        },
        open,
        repairReasoning,
        getError: () => streamError,
      };
    };

    type Slot = ReturnType<typeof createSlot>;
    type OpenedStream = Awaited<ReturnType<Slot['open']>>;

    let activeSlot: Slot = createSlot(candidates[0]!);
    let activeResult!: OpenedStream;
    let initialOpenAttempt = 1;
    // If the chosen profile rejects the initial request (e.g. transient rate/network error,
    // exhausted balance, bad key, unsupported field), retry transient errors with backoff on
    // the same route before failing over to the next configured candidate.
    for (;;) {
      try {
        activeResult = await activeSlot.open(activeSlot.stripFields);
        break;
      } catch (err) {
        const details = classifyErrorDetails(err, req.traceId);
        if (req.abortSignal?.aborted) {
          throw details.error;
        }
        recordFailure(activeSlot.candidate, details);
        if (details.reasoningReplayRejected && !sawStepActivity && activeSlot.repairReasoning()) {
          continue;
        }
        const transientOpenRetryable =
          details.error.retryable &&
          details.errorClass !== 'auth' &&
          details.errorClass !== 'billing' &&
          details.errorClass !== 'quota' &&
          initialOpenAttempt < this.maxAttemptsPerRoute;
        if (transientOpenRetryable) {
          const retryDelayMs = this.computeRetryDelayMs(initialOpenAttempt, details);
          initialOpenAttempt += 1;
          await sleepWithAbort(retryDelayMs, req.abortSignal);
          continue;
        }
        let nextSlot: Slot | null = null;
        while (candidateIndex + 1 < candidates.length) {
          candidateIndex += 1;
          const nextBinding = candidates[candidateIndex]!;
          if (
            this.hasFailedCandidateSignature(failedSignatures, nextBinding.candidate) &&
            this.isRouteCooling(nextBinding.candidate)
          ) {
            continue;
          }
          nextSlot = createSlot(nextBinding);
          initialOpenAttempt = 1;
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
        let sameRouteAttempt = 1;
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
            if (req.abortSignal?.aborted) return false;
            candidateIndex += 1;
            const nextBinding = candidates[candidateIndex]!;
            if (
              this.hasFailedCandidateSignature(failedSignatures, nextBinding.candidate) &&
              this.isRouteCooling(nextBinding.candidate)
            ) {
              continue;
            }
            const nextSlot = createSlot(nextBinding);
            for (let openAttempt = 1; openAttempt <= this.maxAttemptsPerRoute; openAttempt += 1) {
              try {
                activeResult = await nextSlot.open(nextSlot.stripFields);
                activeSlot = nextSlot;
                innerIter = activeResult.textStream[Symbol.asyncIterator]();
                streamProjector = createStreamProjector();
                retriedOn400 = false;
                flushedRemainder = false;
                sawStepActivity = false;
                sameRouteAttempt = 1;
                return true;
              } catch (openErr) {
                const openDetails = classifyErrorDetails(openErr, req.traceId);
                if (req.abortSignal?.aborted) throw openDetails.error;
                recordFailure(nextSlot.candidate, openDetails);
                const retryNextOpen =
                  openDetails.error.retryable &&
                  openDetails.errorClass !== 'auth' &&
                  openDetails.errorClass !== 'billing' &&
                  openDetails.errorClass !== 'quota' &&
                  openAttempt < this.maxAttemptsPerRoute;
                if (retryNextOpen) {
                  await sleepWithAbort(
                    this.computeRetryDelayMs(openAttempt, openDetails),
                    req.abortSignal,
                  );
                  continue;
                }
                break;
              }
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
                  this.clearRouteCooldown(activeSlot.candidate);
                  if (!flushedRemainder) {
                    flushedRemainder = true;
                    const tail = streamProjector.flush();
                    if (tail) {
                      return { value: tail, done: false };
                    }
                  }
                  return { value: undefined, done: true };
                }
                this.clearRouteCooldown(activeSlot.candidate);
                const sanitizedDelta = streamProjector.push(step.value ?? '');
                if (!sanitizedDelta) {
                  continue;
                }
                emittedAny = true;
                return { value: sanitizedDelta, done: false };
              } catch (err) {
                const details = classifyErrorDetails(err, req.traceId);
                if (req.abortSignal?.aborted) {
                  throw details.error;
                }
                recordFailure(activeSlot.candidate, details);
                if (details.error.code === 'ERR_LLM_OUTPUT_BUDGET') {
                  throw details.error;
                }
                if (details.reasoningReplayRejected) {
                  if (
                    !emittedAny &&
                    !sawStepActivity &&
                    !retriedOn400 &&
                    activeSlot.repairReasoning()
                  ) {
                    retriedOn400 = true;
                    try {
                      activeResult = await activeSlot.open(activeSlot.stripFields);
                      innerIter = activeResult.textStream[Symbol.asyncIterator]();
                      streamProjector = createStreamProjector();
                      flushedRemainder = false;
                      continue;
                    } catch (retryErr) {
                      const retryDetails = classifyErrorDetails(retryErr, req.traceId);
                      if (req.abortSignal?.aborted) throw retryDetails.error;
                      recordFailure(activeSlot.candidate, retryDetails);
                      if (!emittedAny && !sawStepActivity && (await advanceCandidate())) {
                        continue;
                      }
                      throw retryDetails.error;
                    }
                  }
                  throw details.error;
                }
                if (
                  !emittedAny &&
                  !sawStepActivity &&
                  !retriedOn400 &&
                  details.error.httpStatus === 400 &&
                  details.rejectedFieldHint
                ) {
                  retriedOn400 = true;
                  const hint = details.rejectedFieldHint;
                  activeSlot.stripFields.add(hint);
                  if (hint === 'prompt_cache_key' || hint === 'stream_options') {
                    this.persistUnfitField(activeSlot.candidate, hint);
                  }
                  try {
                    activeResult = await activeSlot.open(activeSlot.stripFields);
                    innerIter = activeResult.textStream[Symbol.asyncIterator]();
                    streamProjector = createStreamProjector();
                    flushedRemainder = false;
                    continue;
                  } catch (retryErr) {
                    const retryDetails = classifyErrorDetails(retryErr, req.traceId);
                    if (req.abortSignal?.aborted) throw retryDetails.error;
                    recordFailure(activeSlot.candidate, retryDetails);
                    if (!emittedAny && !sawStepActivity && (await advanceCandidate())) {
                      continue;
                    }
                    throw retryDetails.error;
                  }
                }
                // A transient pre-output failure (rate limit, overload or timeout) retries the
                // same route with bounded backoff before failing over, matching generateText.
                // Never retry or fail over after visible text or a tool step has started, and
                // never same-route-retry runaway stream breakers (stream_max_duration/bytes).
                const transientRetryable =
                  details.error.retryable &&
                  !isRunawayStreamBreaker(details) &&
                  details.errorClass !== 'auth' &&
                  details.errorClass !== 'billing' &&
                  details.errorClass !== 'quota';
                if (
                  !emittedAny &&
                  !sawStepActivity &&
                  transientRetryable &&
                  sameRouteAttempt < this.maxAttemptsPerRoute
                ) {
                  const retryDelayMs = this.computeRetryDelayMs(sameRouteAttempt, details);
                  sameRouteAttempt += 1;
                  await sleepWithAbort(retryDelayMs, req.abortSignal);
                  try {
                    activeResult = await activeSlot.open(activeSlot.stripFields);
                    innerIter = activeResult.textStream[Symbol.asyncIterator]();
                    streamProjector = createStreamProjector();
                    flushedRemainder = false;
                    continue;
                  } catch (retryErr) {
                    const retryDetails = classifyErrorDetails(retryErr, req.traceId);
                    if (req.abortSignal?.aborted) throw retryDetails.error;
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
            candidate: activeSlot.candidate,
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

          this.clearRouteCooldown(activeSlot.candidate);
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
          if (!req.abortSignal?.aborted) {
            recordFailure(activeSlot.candidate, details);
          }
          throw details.error;
        }
      },
    };
  }

  async embed(req: EmbedRequest): Promise<EmbedResponse> {
    this.assertModelConfigHealthy();
    const candidates = this.filterCandidatesByCooldown(this.getCandidates('embedding'));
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
        this.hasFailedCandidateSignature(failedSignatures, candidate) &&
        this.isRouteCooling(candidate)
      ) {
        continue;
      }
      for (let attempt = 1; attempt <= this.maxAttemptsPerRoute; attempt++) {
        const startedAt = performance.now();
        try {
          const model = await this.getEmbeddingModel(candidate);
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

          this.recordUsageRow({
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

          this.clearRouteCooldown(candidate);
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
            const signature = this.cooldownSignatureForError(candidate, details.errorClass);
            failedSignatures.add(signature);
            this.providerCooldownUntil.set(signature, Date.now() + details.cooldownMs);
          }
          const retrySameRoute =
            details.error.retryable &&
            !isRunawayStreamBreaker(details) &&
            details.errorClass !== 'auth' &&
            details.errorClass !== 'billing' &&
            details.errorClass !== 'quota' &&
            attempt < this.maxAttemptsPerRoute;
          if (retrySameRoute) {
            await sleepWithAbort(this.computeRetryDelayMs(attempt, details), req.abortSignal);
            continue;
          }
          break;
        }
      }
    }

    throw lastError ?? new AiloraError('ERR_LLM_INVALID', 'No embedding model routes succeeded');
  }

  getUsageSummary(sinceIso?: string): readonly UsageSummaryRow[] {
    return computeUsageSummary(this.options.db, sinceIso);
  }

  getUsageBreakdown(
    sinceIso?: string,
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
  ): UsageBreakdownReport {
    return computeUsageBreakdown(this.options.db, sinceIso, timeZone);
  }

  private getBindingsForScenario(
    scenario: ModelScenario,
    fallbackTier: Exclude<ModelTier, 'embedding'>,
  ): readonly ResolvedModelBinding[] {
    const assignedId =
      this.modelConfig.studio.assignments[scenario] ?? this.modelConfig.studio.defaultProfileId;
    let rawCandidates: readonly ModelRouteCandidate[];
    if (assignedId && this.modelConfig.studio.profiles.length > 0) {
      const assigned = this.modelConfig.studio.profiles.find((p) => p.id === assignedId);
      if (assigned) {
        const primary = profileToCandidate(assigned);
        rawCandidates = [
          primary,
          ...this.getCandidates(fallbackTier).filter(
            (c) =>
              c.modelId !== primary.modelId ||
              c.provider !== primary.provider ||
              c.credentialHandle !== primary.credentialHandle,
          ),
        ];
      } else {
        rawCandidates = this.getCandidates(fallbackTier);
      }
    } else {
      rawCandidates = this.getCandidates(fallbackTier);
    }
    return resolveScenarioBindings({
      scenario,
      candidates: rawCandidates,
      scenarioReasoning: this.modelConfig.studio.scenarioReasoning,
    });
  }

  private getCandidates(tier: ModelTier): readonly ModelRouteCandidate[] {
    const list = this.modelConfig.catalog[tier];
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

  private wrapLanguageModelForAdmission(
    model: LanguageModel,
    candidate: ModelRouteCandidate,
    req: GenerateChatRequest,
    layer: ModelLayer,
  ): LanguageModel {
    const usageScope = deriveUsageScope(req, layer);
    if (req.observer === true || usageScope === 'main_turn') return model;
    if (typeof model === 'string') return model;
    return wrapModelWithRequestAdmission(model, {
      admission: this.admission,
      credentialHandle: candidate.credentialHandle,
      provider: candidate.provider,
      modelId: candidate.modelId,
      ...(req.runId !== undefined ? { runId: req.runId } : {}),
      traceId: req.traceId,
      usageScope,
      ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
    });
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
    const usageScope = deriveUsageScope(req, layer);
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
        usageScope,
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
        usageScope,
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
    readonly usageScope?: UsageScope | undefined;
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
             id, run_id, plane, layer, usage_scope, provider, model,
             input_tokens, output_tokens, cache_read_tokens,
             cache_write_tokens, thinking_tokens, cache_status,
             cache_break_reason, reasoning_effort,
             latency_ms, cost_usd, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          entry.runId ?? null,
          entry.plane,
          entry.layer,
          entry.usageScope ?? 'unknown',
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
