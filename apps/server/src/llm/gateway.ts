import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  embed,
  generateText,
  streamText,
  type EmbeddingModel,
  type LanguageModel,
  type LanguageModelUsage,
} from 'ai';
import { AiloraError } from '@ailora/protocol';
import { withImmediateTx } from '../db/index.js';
import { appendAuditLog } from '../db/index.js';
import { CredentialHandleSchema } from '@ailora/protocol';
import type { SealedVault, SecretRedactor } from '../vault/index.js';
import {
  classifyModelError,
  createEmbeddingModelForRoute,
  createLanguageModelForRoute,
  estimateCostUsd,
  type ModelRouteCandidate,
  type ModelTier,
  type TierCatalog,
} from './catalog.js';
import { loadPersistedTierCatalog, validateAndPersistTierCatalog } from './config-store.js';
import { OtelGenAiAdapter } from './otel-adapter.js';

export type ServerPlane = 'interaction' | 'orchestrator' | 'capabilities' | 'steward';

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
  readonly plane: ServerPlane;
  readonly traceId: string;
  readonly runId?: string | undefined;
  readonly system?: string | undefined;
  readonly prompt: string;
  readonly maxOutputTokens?: number | undefined;
  readonly temperature?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export interface GenerateChatResponse {
  readonly text: string;
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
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

function normalizeUsage(usage: LanguageModelUsage | undefined): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
} {
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens ?? 0,
  };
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

/**
 * Unified AI SDK Core gateway (`apps/server/src/llm/`) serving as the sole write authority
 * for SQLite `model_usage`, fallback routing, and privacy-safe `gen_ai.*` telemetry.
 */
export class ModelGateway {
  private readonly otel: OtelGenAiAdapter;
  private readonly maxAttemptsPerRoute: number;
  private readonly baseBackoffMs: number;
  private activeCatalog: TierCatalog;

  constructor(private readonly options: ModelGatewayOptions) {
    this.otel = options.otel ?? new OtelGenAiAdapter({ redactor: options.redactor });
    this.maxAttemptsPerRoute = options.maxAttemptsPerRoute ?? 2;
    this.baseBackoffMs = options.baseBackoffMs ?? 150;
    this.activeCatalog = loadPersistedTierCatalog(options.db) ?? options.catalog;
  }

  getCatalog(): TierCatalog {
    return this.activeCatalog;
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
    return saved;
  }

  async generateText(req: GenerateChatRequest): Promise<GenerateChatResponse> {
    const candidates = this.getCandidates(req.tier);
    let lastError: AiloraError | null = null;

    for (const candidate of candidates) {
      for (let attempt = 1; attempt <= this.maxAttemptsPerRoute; attempt++) {
        const startedAt = Date.now();
        try {
          const model = await this.getLanguageModel(candidate);
          const result = await generateText({
            model,
            prompt: req.prompt,
            maxRetries: 0,
            ...(req.system !== undefined ? { system: req.system } : {}),
            ...(req.maxOutputTokens !== undefined ? { maxOutputTokens: req.maxOutputTokens } : {}),
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
            ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
          });

          const latencyMs = Math.max(0, Date.now() - startedAt);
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
            durationMs: Date.now() - startedAt,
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
    const candidates = this.getCandidates(req.tier);
    const primary = candidates[0];
    if (!primary) {
      throw new AiloraError('ERR_LLM_INVALID', `No model configured for tier "${req.tier}"`);
    }

    const startedAt = Date.now();
    const model = await this.getLanguageModel(primary);
    const streamResult = streamText({
      model,
      prompt: req.prompt,
      maxRetries: 0,
      ...(req.system !== undefined ? { system: req.system } : {}),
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
          const latencyMs = Math.max(0, Date.now() - startedAt);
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
            durationMs: Date.now() - startedAt,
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

    const startedAt = Date.now();
    try {
      const model = await this.getEmbeddingModel(primary);
      const res = await embed({
        model,
        value: req.value,
        maxRetries: 0,
        ...(req.dimensions !== undefined ? { providerOptions: {} } : {}),
        ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
      });

      const latencyMs = Math.max(0, Date.now() - startedAt);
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
