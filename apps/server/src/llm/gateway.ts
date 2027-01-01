import type { EmbeddingModel, LanguageModel } from 'ai';
import {
  AiloraError,
  CredentialHandleSchema,
  resolveTwoTierModelSelection as resolveProtocolTwoTierModelSelection,
  type BuiltinSubagentTemplate,
  type ModelModalCapabilities,
  type ModelRoutingTarget,
  type ResolvedTwoTierModelSelection,
  type SubagentTemplate,
  type TwoTierModelRouting,
} from '@ailora/protocol';

import { appendAuditLog } from '../db/index.js';
import {
  classifyErrorDetails,
  createEmbeddingModelForRoute,
  createLanguageModelForRoute,
  getBundledCatalogView,
  inferModelCapabilities,
  type CreateLanguageModelRuntimeOptions,
  type InferredModelMeta,
  type ModelRouteCandidate,
  type ModelScenario,
  type ModelTier,
  type TierCatalog,
} from './catalog.js';
import {
  extractTwoTierModelRouting,
  loadModelConfigFromSingleSource,
  migrateLegacyModelConfig,
  profileToCandidate,
  resolveProfileIdFromModelRef,
  synthesizeProvidersV2FromStudio,
  synthesizeStudioFromCatalog,
  validateAndPersistProvidersV2,
  validateProvidersV2Payload,
  type PersistedModelConfig,
  type ProvidersConfigV2,
} from './config-store.js';
import { assertRunBudgetAvailable } from './gateway-budgets.js';
import {
  GatewayCacheTracker,
  insertModelUsageRow,
  recordAdmissionEvent,
} from './gateway-cache-telemetry.js';
import {
  canonicalizeToolsForCache,
  deriveUsageScope,
  isRunawayStreamBreaker,
  resolveLayerFromRequest,
  sleepWithAbort,
  type EmbedRequest,
  type EmbedResponse,
  type GenerateChatRequest,
  type GenerateChatResponse,
  type ModelConfigErrorState,
  type ModelGatewayOptions,
  type ModelLayer,
  type StreamChatHandle,
  type TestProfileInput,
  type TwoTierRouteLookupOptions,
  type UsageRowEntry,
} from './gateway-helpers.js';
import {
  executeEmbed,
  executeGenerateAvatarImage,
  executeTestConnection,
  type GatewayMediaDeps,
} from './gateway-media.js';
import { GatewayRoutingState, hasFailedCandidateSignature } from './gateway-routing.js';
import {
  executeGenerateChatAttempt,
  executeStreamChat,
  type GatewayStreamExecDeps,
  type GenerateAttemptExecutionState,
} from './gateway-stream-exec.js';
import {
  resolveBindingWithExplicitReasoning,
  resolveExplicitReasoningBindings,
  resolveScenarioBindings,
  resolveTierBindings,
  type ResolvedModelBinding,
} from './model-binding.js';
import { ModelRequestAdmission, wrapModelWithRequestAdmission } from './request-admission.js';
import {
  computeUsageBreakdown,
  computeUsageSummary,
  type UsageBreakdownReport,
  type UsageSummaryRow,
} from './usage-report.js';

export { applyProviderCacheHints } from './gateway-helpers.js';
export { completeMissingToolResults } from './gateway-stream-exec.js';
export type {
  CacheStatus,
  EmbedRequest,
  EmbedResponse,
  GenerateChatRequest,
  GenerateChatResponse,
  LegacyModelLayer,
  ModelConfigErrorState,
  ModelGatewayOptions,
  ModelLayer,
  ServerPlane,
  StreamChatHandle,
  TestProfileInput,
  TwoTierRouteLookupOptions,
  UsageScope,
} from './gateway-helpers.js';
export type { ModelScenario };
export type { UsageBreakdownReport, UsageSummaryRow } from './usage-report.js';

/**
 * Unified Magpie-grade AI SDK Core gateway (`apps/server/src/llm/`):
 * - Single write authority for SQLite `model_usage` with layer & cache-status attribution
 * - `unfitFields` HTTP-400 self-healing + provider cooldowns + 10-class error taxonomy
 * - Pre-call run cost gate + wire `prompt_cache_key` & Anthropic <=4 breakpoints
 */
export class ModelGateway {
  private readonly maxAttemptsPerRoute: number;
  private modelConfig: PersistedModelConfig;
  private modelConfigError: ModelConfigErrorState | null = null;
  private readonly routing: GatewayRoutingState;
  private readonly cacheTracker = new GatewayCacheTracker();
  private readonly admission: ModelRequestAdmission;

  constructor(private readonly options: ModelGatewayOptions) {
    this.maxAttemptsPerRoute = options.maxAttemptsPerRoute ?? 3;
    this.routing = new GatewayRoutingState(options.db, {
      baseBackoffMs: options.baseBackoffMs ?? 250,
      rateLimitBackoffMs: options.rateLimitBackoffMs ?? 2_000,
    });
    this.admission =
      options.admission ??
      new ModelRequestAdmission({
        initialCap: options.maxConcurrentRuns ?? 3,
        onEvent: (event) => recordAdmissionEvent(this.options.db, event),
      });
    migrateLegacyModelConfig(options.db);
    this.modelConfig = this.loadModelConfigOrDegrade();
    this.routing.loadPersistedUnfitFields();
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

  /** ADR-0124 WS3: Projects canonical `llm_providers_v2` into the 2-tier routing contract. */
  getTwoTierModelRouting(): TwoTierModelRouting {
    return extractTwoTierModelRouting(this.modelConfig.providersV2);
  }

  /** ADR-0124 WS3: Deterministically resolves effective 2-tier model & reasoning selection. */
  resolveTwoTierModelSelection(target: ModelRoutingTarget): ResolvedTwoTierModelSelection {
    return resolveProtocolTwoTierModelSelection(this.getTwoTierModelRouting(), target);
  }

  private clearConfigDerivedCaches(clearPersistedUnfit = false): void {
    this.routing.clear(clearPersistedUnfit);
    this.cacheTracker.clear();
  }

  /** Reload derived runtime projections after backup restore or external DB changes. */
  reloadModelConfig(): void {
    migrateLegacyModelConfig(this.options.db);
    this.modelConfig = this.loadModelConfigOrDegrade();
    this.clearConfigDerivedCaches(false);
    this.routing.loadPersistedUnfitFields();
  }

  /** Shared schema + outbound validation used by backup restore before persisting settings. */
  async validateModelConfigPayload(rawV2: unknown): Promise<ProvidersConfigV2> {
    return validateProvidersV2Payload(rawV2, this.options.allowPrivateEgressHosts);
  }

  getBundledCatalogInfo() {
    return getBundledCatalogView();
  }

  private listVisibleVaultHandles(): readonly string[] {
    return this.options.vault.listHandles().filter((handle) => {
      const ns = this.options.vault.getNamespace(handle);
      return ns !== 'browser' && ns !== 'push';
    });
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

  clearPushCredentials(): number {
    if (!this.options.vault.isUnlocked) return 0;
    const handles = this.options.vault
      .listHandles()
      .filter((handle) => this.options.vault.getNamespace(handle) === 'push');
    let removed = 0;
    for (const handle of handles) {
      try {
        if (this.options.vault.deleteSecretForNamespace(handle, 'push')) {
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

  isScenarioReady(
    scenario: ModelScenario,
    options?: TwoTierRouteLookupOptions | undefined,
  ): boolean {
    if (this.modelConfigError) return false;
    const fallbackTier: Exclude<ModelTier, 'embedding'> =
      scenario === 'creation'
        ? 'deep'
        : scenario === 'quick' || scenario === 'steward' || scenario === 'watch'
          ? 'fast_cheap'
          : 'balanced';
    try {
      const bindings =
        options?.subagentTemplate !== undefined || options?.subagentBaseTemplate !== undefined
          ? this.getBindingsForSubagentTemplate(
              options.subagentTemplate,
              options.subagentBaseTemplate,
              fallbackTier,
            )
          : this.getBindingsForScenario(scenario, fallbackTier);
      if (bindings.length === 0) return false;
      if (this.options.resolveLanguageModel) return true;
      if (!this.options.vault.isUnlocked) return false;
      const configured = new Set(this.options.vault.listHandles());
      return bindings.some((b) => configured.has(b.candidate.credentialHandle));
    } catch {
      return this.isTierReady(fallbackTier);
    }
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

  /**
   * Projects the active scenario route's runtime multimodal capabilities (`{ vision, pdf, audio, video }`)
   * strictly from `llm/catalog.ts` (`InferredModelMeta.capabilities`) — zero hardcoded model names.
   */
  getModelModalCapabilities(
    scenario: ModelScenario = 'dialogue',
    fallbackTier: Exclude<ModelTier, 'embedding'> = 'balanced',
    options?: TwoTierRouteLookupOptions | undefined,
  ): ModelModalCapabilities {
    const { inferred } = this.getPrimaryRouteMeta(scenario, fallbackTier, options);
    return {
      vision: Boolean(inferred.capabilities.vision),
      pdf: Boolean(inferred.capabilities.pdf),
      audio: Boolean(inferred.capabilities.audio),
      video: Boolean(inferred.capabilities.video),
    };
  }

  /**
   * Finds a user-configured, ready chat route declaring `vision: true` (zero hardcoded model
   * names, zero silent cloud fallback). Returns `null` when no configured model supports vision.
   */
  findConfiguredVisionRoute(): {
    readonly tier: Exclude<ModelTier, 'embedding'>;
    readonly scenario: ModelScenario;
    readonly route: ModelRouteCandidate;
  } | null {
    if (this.modelConfigError) return null;
    if (!this.options.resolveLanguageModel && !this.options.vault.isUnlocked) return null;
    const checks: ReadonlyArray<{
      readonly tier: Exclude<ModelTier, 'embedding'>;
      readonly scenario: ModelScenario;
    }> = [
      { tier: 'balanced', scenario: 'dialogue' },
      { tier: 'deep', scenario: 'creation' },
      { tier: 'fast_cheap', scenario: 'quick' },
    ];
    for (const entry of checks) {
      try {
        for (const binding of this.getBindingsForScenario(entry.scenario, entry.tier)) {
          if (inferModelCapabilities(binding.candidate).capabilities.vision) {
            return { tier: entry.tier, scenario: entry.scenario, route: binding.candidate };
          }
        }
      } catch {
        // Try next configured tier cleanly.
      }
    }
    return null;
  }

  getPrimaryRouteMeta(
    scenario: ModelScenario,
    fallbackTier: Exclude<ModelTier, 'embedding'> = 'balanced',
    options?: TwoTierRouteLookupOptions | undefined,
  ): {
    readonly route: ModelRouteCandidate | null;
    readonly inferred: InferredModelMeta;
  } {
    let route: ModelRouteCandidate | undefined;
    try {
      const bindings =
        options?.subagentTemplate !== undefined || options?.subagentBaseTemplate !== undefined
          ? this.getBindingsForSubagentTemplate(
              options.subagentTemplate,
              options.subagentBaseTemplate,
              fallbackTier,
            )
          : this.getBindingsForScenario(scenario, fallbackTier);
      route = bindings[0]?.candidate;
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
    this.clearConfigDerivedCaches(true);
    return saved;
  }

  private getMediaDeps(): GatewayMediaDeps {
    return {
      options: this.options,
      getModelConfig: () => this.modelConfig,
      assertModelConfigHealthy: () => this.assertModelConfigHealthy(),
      getBindingsForScenario: (scenario, fallbackTier) =>
        this.getBindingsForScenario(scenario, fallbackTier),
      getCandidates: (tier) => this.getCandidates(tier),
      getEmbeddingModel: (route) => this.getEmbeddingModel(route),
      routing: this.routing,
      maxAttemptsPerRoute: this.maxAttemptsPerRoute,
      recordUsageRow: (entry) => this.recordUsageRow(entry),
    };
  }

  private getStreamExecDeps(): GatewayStreamExecDeps {
    return {
      db: this.options.db,
      routing: this.routing,
      cacheTracker: this.cacheTracker,
      maxAttemptsPerRoute: this.maxAttemptsPerRoute,
      useStreamingInGenerateText: this.options.useStreamingInGenerateText,
      hasCustomLanguageModelResolver: Boolean(this.options.resolveLanguageModel),
      getLanguageModel: (route, runtimeOptions) => this.getLanguageModel(route, runtimeOptions),
      wrapLanguageModelForAdmission: (model, candidate, req, layer) =>
        this.wrapLanguageModelForAdmission(model, candidate, req, layer),
      recordUsageRow: (entry) => this.recordUsageRow(entry),
    };
  }

  async testConnection(input: TestProfileInput = {}): Promise<{
    readonly ok: boolean;
    readonly model?: string | undefined;
    readonly provider?: string | undefined;
    readonly latency_ms: number;
    readonly message?: string | undefined;
  }> {
    return executeTestConnection(this.getMediaDeps(), input);
  }

  async generateAvatarImage(params: {
    readonly prompt: string;
    readonly size?: '512x512' | '1024x1024' | undefined;
    readonly traceId: string;
    readonly runId?: string | undefined;
  }): Promise<{ readonly bytes: Buffer; readonly mimeType: string } | null> {
    return executeGenerateAvatarImage(this.getMediaDeps(), params);
  }

  private resolveChatCandidates(req: GenerateChatRequest): readonly ResolvedModelBinding[] {
    const rawBindings =
      req.subagentTemplate !== undefined || req.subagentBaseTemplate !== undefined
        ? this.getBindingsForSubagentTemplate(
            req.subagentTemplate,
            req.subagentBaseTemplate,
            req.tier,
          )
        : req.scenario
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
    return this.routing.filterBindingsByCooldown(visionBindings);
  }

  async generateText(req: GenerateChatRequest): Promise<GenerateChatResponse> {
    this.assertModelConfigHealthy();
    assertRunBudgetAvailable(this.options.db, req.runId, req.traceId);

    const candidates = this.resolveChatCandidates(req);
    const layer = resolveLayerFromRequest(req.layer, req.plane);
    const usageScope = deriveUsageScope(req, layer);
    const { sortedTools, toolOrder, toolsSha256 } = canonicalizeToolsForCache(req.tools);
    const streamExecDeps = this.getStreamExecDeps();
    let lastError: AiloraError | null = null;
    const failedSignatures = new Set<string>();

    for (const binding of candidates) {
      const candidate = binding.candidate;
      // Skip profiles whose credential (auth/billing) or exact model route already failed and
      // is cooling down during this call.
      if (
        hasFailedCandidateSignature(failedSignatures, candidate) &&
        this.routing.isRouteCooling(candidate)
      ) {
        continue;
      }
      const reasoningRepairState = { didRepair: false };
      for (let attempt = 1; attempt <= this.maxAttemptsPerRoute; attempt++) {
        const startedAt = performance.now();
        const attemptState: GenerateAttemptExecutionState = {
          sawStepActivity: false,
          completedResponseMessages: [],
          openStepExecutedTool: false,
        };
        try {
          return await executeGenerateChatAttempt(streamExecDeps, {
            req,
            binding,
            attempt,
            startedAt,
            layer,
            usageScope,
            sortedTools,
            toolOrder,
            toolsSha256,
            state: attemptState,
            reasoningRepairState,
          });
        } catch (rawErr) {
          if (
            rawErr instanceof AiloraError &&
            ((rawErr.code === 'ERR_CONFLICT' &&
              rawErr.details?.['reason'] === 'retry_budget_exceeded') ||
              (rawErr.code === 'ERR_LLM_INVALID' &&
                rawErr.details?.['reason'] === 'reasoning_effort_unsupported'))
          ) {
            throw rawErr;
          }
          const details = classifyErrorDetails(rawErr, req.traceId);
          const isNonRetryableBreakerOrQuota =
            isRunawayStreamBreaker(details) || details.errorClass === 'quota';
          const effectiveError =
            isNonRetryableBreakerOrQuota && details.error.retryable
              ? new AiloraError(details.error.code, details.error.message, {
                  httpStatus: details.error.httpStatus,
                  retryable: false,
                  ...(details.error.traceId !== undefined
                    ? { traceId: details.error.traceId }
                    : {}),
                  ...(details.error.details !== undefined
                    ? { details: details.error.details }
                    : {}),
                  cause: details.error.cause ?? rawErr,
                })
              : details.error;
          if (req.abortSignal?.aborted) {
            throw effectiveError;
          }
          lastError = effectiveError;
          if (details.cooldownMs > 0) {
            const signature = this.routing.markRouteCooldown(
              candidate,
              details.errorClass,
              details.cooldownMs,
            );
            failedSignatures.add(signature);
          }

          // Never blindly retry from messages[0] or fail over to another candidate after a tool
          // or earlier step already executed: re-running from the start would duplicate side
          // effects and throw away completed work. When earlier steps completed cleanly and the
          // current open step has not executed any tool, attach the completed-step snapshot so
          // the outer worker loop can persist and resume without re-running completed tools.
          if (attemptState.sawStepActivity) {
            if (
              effectiveError.retryable &&
              !isRunawayStreamBreaker(details) &&
              details.errorClass !== 'auth' &&
              details.errorClass !== 'billing' &&
              details.errorClass !== 'quota' &&
              !attemptState.openStepExecutedTool
            ) {
              throw new AiloraError(details.error.code, details.error.message, {
                httpStatus: details.error.httpStatus,
                retryable: true,
                ...(details.error.traceId !== undefined ? { traceId: details.error.traceId } : {}),
                cause: details.error.cause ?? rawErr,
                details: {
                  ...(details.error.details ?? {}),
                  ...(attemptState.completedResponseMessages.length > 0
                    ? { partial_response_messages: attemptState.completedResponseMessages }
                    : {}),
                },
              });
            }
            if (effectiveError.retryable) {
              throw new AiloraError(effectiveError.code, effectiveError.message, {
                httpStatus: effectiveError.httpStatus,
                retryable: false,
                ...(effectiveError.traceId !== undefined
                  ? { traceId: effectiveError.traceId }
                  : {}),
                cause: effectiveError.cause ?? rawErr,
                details: {
                  ...(effectiveError.details ?? {}),
                  unrecoverable_step_activity: true,
                },
              });
            }
            throw effectiveError;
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
            const retryDelayMs = this.routing.computeRetryDelayMs(attempt, details);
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
    assertRunBudgetAvailable(this.options.db, req.runId, req.traceId);

    const candidates = this.resolveChatCandidates(req);
    if (candidates.length === 0) {
      throw new AiloraError('ERR_LLM_INVALID', `No model configured for tier "${req.tier}"`, {
        details: { reason: 'unconfigured' },
      });
    }
    return executeStreamChat(this.getStreamExecDeps(), { req, candidates });
  }

  async embed(req: EmbedRequest): Promise<EmbedResponse> {
    return executeEmbed(this.getMediaDeps(), req);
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

  private buildCandidateListForProfileId(
    assignedId: string | null | undefined,
    fallbackTier: Exclude<ModelTier, 'embedding'>,
  ): readonly ModelRouteCandidate[] {
    let fallbackCandidates: readonly ModelRouteCandidate[] = [];
    try {
      fallbackCandidates = this.getCandidates(fallbackTier);
    } catch {
      for (const altTier of ['balanced', 'deep', 'fast_cheap'] as const) {
        if (altTier === fallbackTier) continue;
        try {
          fallbackCandidates = this.getCandidates(altTier);
          if (fallbackCandidates.length > 0) break;
        } catch {
          // Try next tier
        }
      }
    }
    if (assignedId && this.modelConfig.studio.profiles.length > 0) {
      const assigned = this.modelConfig.studio.profiles.find((p) => p.id === assignedId);
      if (assigned) {
        const primary = profileToCandidate(assigned);
        return [
          primary,
          ...fallbackCandidates.filter(
            (c) =>
              c.modelId !== primary.modelId ||
              c.provider !== primary.provider ||
              c.credentialHandle !== primary.credentialHandle,
          ),
        ];
      }
    }
    if (fallbackCandidates.length > 0) return fallbackCandidates;
    return this.getCandidates(fallbackTier);
  }

  /**
   * ADR-0124 WS3: Resolves candidate bindings for a depth-1 subagent template using the
   * 2-tier model config (`template_override -> subagent_default -> main`) with zero silent
   * downgrade of user-configured `reasoning_effort`.
   */
  getBindingsForSubagentTemplate(
    template?: SubagentTemplate | undefined,
    baseTemplate?: BuiltinSubagentTemplate | undefined,
    fallbackTier: Exclude<ModelTier, 'embedding'> = 'deep',
  ): readonly ResolvedModelBinding[] {
    const routing = this.getTwoTierModelRouting();
    const selection = resolveProtocolTwoTierModelSelection(routing, {
      role: 'subagent',
      ...(template !== undefined ? { template } : {}),
      ...(baseTemplate !== undefined ? { baseTemplate } : {}),
    });
    const assignedId =
      resolveProfileIdFromModelRef(this.modelConfig.providersV2, selection.modelRef) ??
      this.modelConfig.studio.assignments.creation ??
      this.modelConfig.studio.defaultProfileId;
    const rawCandidates = this.buildCandidateListForProfileId(assignedId, fallbackTier);
    const targetLabel = template ? `subagent:${template}` : 'subagent';

    // Determine whether `selection.reasoningEffort` was explicitly chosen for THIS model
    // vs inherited from a parent tier (Main or unified Subagent) onto a distinct chosen model
    // (e.g. a non-reasoning specialist model like `gpt-4o-mini` assigned to `email`).
    const v2 = this.modelConfig.providersV2;
    const tplKey =
      template &&
      (template === 'research' ||
        template === 'worker' ||
        template === 'browser' ||
        template === 'email')
        ? template
        : baseTemplate;
    const tplOverride = tplKey ? v2.subagentTemplateOverrides?.[tplKey] : undefined;
    const hasTplExplicitModel = Boolean(tplOverride?.modelRef);
    const hasTplExplicitReasoning =
      tplOverride?.reasoningEffort !== undefined && tplOverride.reasoningEffort !== 'default';
    const hasSubagentExplicitModel = Boolean(routing.subagentDefaultModelRef);
    const hasSubagentExplicitReasoning =
      v2.scenarioReasoning?.creation !== undefined && v2.scenarioReasoning.creation !== 'default';

    const parentModelForTemplate = routing.subagentDefaultModelRef ?? routing.mainModelRef;
    const usingDistinctModelWithoutOwnReasoning =
      (hasTplExplicitModel &&
        tplOverride?.modelRef !== parentModelForTemplate &&
        !hasTplExplicitReasoning) ||
      (!hasTplExplicitModel &&
        hasSubagentExplicitModel &&
        routing.subagentDefaultModelRef !== routing.mainModelRef &&
        !hasSubagentExplicitReasoning &&
        !hasTplExplicitReasoning);

    if (usingDistinctModelWithoutOwnReasoning && selection.reasoningEffort !== 'default') {
      const primary = rawCandidates[0];
      if (
        primary &&
        resolveBindingWithExplicitReasoning(primary, 'creation', selection.reasoningEffort) === null
      ) {
        // The user explicitly chose a different model (e.g. a non-reasoning model) for this
        // subagent tier/template without setting a reasoning override for it; honor that
        // model's own configured reasoningEffort rather than dropping the chosen model.
        return resolveExplicitReasoningBindings({
          scenario: 'creation',
          candidates: rawCandidates,
          explicitReasoningEffort: 'default',
          label: targetLabel,
        });
      }
    }

    return resolveExplicitReasoningBindings({
      scenario: 'creation',
      candidates: rawCandidates,
      explicitReasoningEffort: selection.reasoningEffort,
      label: targetLabel,
    });
  }

  private hasExplicitLegacyMaintenanceOverride(scenario: 'steward' | 'watch' | 'quick'): boolean {
    const v2 = this.modelConfig.providersV2;
    const sr = v2.scenarioReasoning;
    const isExplicit = (val: unknown): boolean => val !== undefined && val !== 'default';
    const hasExplicitReasoning =
      scenario === 'quick'
        ? isExplicit(sr?.quick)
        : isExplicit(sr?.[scenario]) ||
          isExplicit(sr?.[scenario === 'watch' ? 'steward' : 'watch']);
    if (hasExplicitReasoning) return true;

    const mainId =
      resolveProfileIdFromModelRef(v2, v2.assignments.dialogue) ??
      resolveProfileIdFromModelRef(v2, v2.assignments.primaryModelRef);
    const rawSlotRef =
      scenario === 'steward'
        ? (v2.assignments.attention ?? v2.assignments.lightweightModelRef)
        : scenario === 'watch'
          ? (v2.assignments.watch ?? v2.assignments.lightweightModelRef)
          : (v2.assignments.router ?? v2.assignments.quick ?? v2.assignments.lightweightModelRef);
    const slotId = resolveProfileIdFromModelRef(v2, rawSlotRef);
    return Boolean(slotId && slotId !== mainId);
  }

  private getBindingsForScenario(
    scenario: ModelScenario,
    fallbackTier: Exclude<ModelTier, 'embedding'>,
  ): readonly ResolvedModelBinding[] {
    if (scenario === 'dialogue') {
      const selection = this.resolveTwoTierModelSelection({ role: 'main' });
      const assignedId =
        resolveProfileIdFromModelRef(this.modelConfig.providersV2, selection.modelRef) ??
        this.modelConfig.studio.assignments.dialogue ??
        this.modelConfig.studio.defaultProfileId;
      const rawCandidates = this.buildCandidateListForProfileId(assignedId, fallbackTier);
      return resolveExplicitReasoningBindings({
        scenario: 'dialogue',
        candidates: rawCandidates,
        explicitReasoningEffort: selection.reasoningEffort,
      });
    }

    if (scenario === 'creation') {
      return this.getBindingsForSubagentTemplate(undefined, undefined, fallbackTier);
    }

    // Maintenance scenarios (`steward`, `watch`, `quick`): default strictly to Follow Main
    // (both model and `reasoning_effort`, zero silent downgrade) unless a legacy v2 config
    // explicitly specifies a distinct maintenance model or scenario reasoning override.
    if (!this.hasExplicitLegacyMaintenanceOverride(scenario)) {
      const selection = this.resolveTwoTierModelSelection({ role: 'maintenance' });
      const assignedId =
        resolveProfileIdFromModelRef(this.modelConfig.providersV2, selection.modelRef) ??
        this.modelConfig.studio.assignments.dialogue ??
        this.modelConfig.studio.defaultProfileId;
      const rawCandidates = this.buildCandidateListForProfileId(assignedId, fallbackTier);
      return resolveExplicitReasoningBindings({
        scenario,
        candidates: rawCandidates,
        explicitReasoningEffort: selection.reasoningEffort,
      });
    }

    const assignedId =
      this.modelConfig.studio.assignments[scenario] ?? this.modelConfig.studio.defaultProfileId;
    const rawCandidates = this.buildCandidateListForProfileId(assignedId, fallbackTier);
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

  private recordUsageRow(entry: UsageRowEntry): void {
    insertModelUsageRow(this.options.db, entry);
  }
}
