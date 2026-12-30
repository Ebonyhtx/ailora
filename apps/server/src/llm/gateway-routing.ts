import type { DatabaseSync } from 'node:sqlite';
import {
  SYSTEM_META_KEYS,
  deleteSystemMeta,
  readSystemMeta,
  writeSystemMeta,
} from '../config/system-meta.js';
import type { classifyErrorDetails, ModelRouteCandidate } from './catalog.js';
import type { ResolvedModelBinding } from './model-binding.js';

export const MAX_PERSISTED_UNFIT_ROUTES = 128;
export const MAX_PERSISTED_UNFIT_FIELDS_PER_ROUTE = 16;
export const PERSISTABLE_UNFIT_FIELDS = new Set([
  'prompt_cache_key',
  'stream_options',
  'cache_control',
]);

export function routeSignature(candidate: ModelRouteCandidate): string {
  return `${candidate.provider}:${candidate.baseUrl ?? ''}:${candidate.modelId}`;
}

export function credentialCooldownSignature(candidate: ModelRouteCandidate): string {
  // Account/credential-scoped: invalid key or exhausted balance applies to every model
  // profile sharing that credential.
  return `cred:${candidate.provider}:${candidate.baseUrl ?? ''}:${candidate.credentialHandle}`;
}

export function modelCooldownSignature(candidate: ModelRouteCandidate): string {
  // Model-scoped: rate limits, overload, timeouts, or network blips on one model on a
  // shared relay key must not block failover to sibling models on the same key.
  return `route:${candidate.provider}:${candidate.baseUrl ?? ''}:${candidate.modelId}:${candidate.credentialHandle}`;
}

export function cooldownSignatureForError(
  candidate: ModelRouteCandidate,
  errorClass: ReturnType<typeof classifyErrorDetails>['errorClass'],
): string {
  if (errorClass === 'auth' || errorClass === 'billing') {
    return credentialCooldownSignature(candidate);
  }
  return modelCooldownSignature(candidate);
}

export function hasFailedCandidateSignature(
  failedSignatures: ReadonlySet<string>,
  candidate: ModelRouteCandidate,
): boolean {
  return (
    failedSignatures.has(credentialCooldownSignature(candidate)) ||
    failedSignatures.has(modelCooldownSignature(candidate))
  );
}

export function computeRetryDelayMs(
  attempt: number,
  details: ReturnType<typeof classifyErrorDetails>,
  options: { readonly baseBackoffMs: number; readonly rateLimitBackoffMs: number },
): number {
  const expMs =
    options.baseBackoffMs > 0
      ? Math.min(30_000, options.baseBackoffMs * 2 ** Math.max(0, attempt - 1))
      : 0;
  const jitteredMs = expMs > 0 ? Math.round(expMs * (0.75 + Math.random() * 0.5)) : 0;
  if (details.errorClass === 'rate_limit') {
    return Math.max(jitteredMs, details.retryAfterMs ?? options.rateLimitBackoffMs);
  }
  return Math.max(jitteredMs, details.retryAfterMs ?? 0);
}

export class GatewayRoutingState {
  private readonly unfitFieldsByRoute = new Map<string, Set<string>>();
  private readonly providerCooldownUntil = new Map<string, number>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly backoff: {
      readonly baseBackoffMs: number;
      readonly rateLimitBackoffMs: number;
    },
  ) {}

  clear(clearPersistedUnfit = false): void {
    this.unfitFieldsByRoute.clear();
    this.providerCooldownUntil.clear();
    if (clearPersistedUnfit) {
      try {
        deleteSystemMeta(this.db, SYSTEM_META_KEYS.llmUnfitFields);
      } catch {
        // Best-effort cleanup; never disrupt config save.
      }
    }
  }

  isRouteCooling(candidate: ModelRouteCandidate, now = Date.now()): boolean {
    return (
      (this.providerCooldownUntil.get(credentialCooldownSignature(candidate)) ?? 0) > now ||
      (this.providerCooldownUntil.get(modelCooldownSignature(candidate)) ?? 0) > now
    );
  }

  markRouteCooldown(
    candidate: ModelRouteCandidate,
    errorClass: ReturnType<typeof classifyErrorDetails>['errorClass'],
    cooldownMs: number,
  ): string {
    const signature = cooldownSignatureForError(candidate, errorClass);
    this.providerCooldownUntil.set(signature, Date.now() + cooldownMs);
    return signature;
  }

  clearRouteCooldown(candidate: ModelRouteCandidate): void {
    this.providerCooldownUntil.delete(modelCooldownSignature(candidate));
    this.providerCooldownUntil.delete(credentialCooldownSignature(candidate));
  }

  computeRetryDelayMs(attempt: number, details: ReturnType<typeof classifyErrorDetails>): number {
    return computeRetryDelayMs(attempt, details, this.backoff);
  }

  loadPersistedUnfitFields(): void {
    try {
      const raw = readSystemMeta(this.db, SYSTEM_META_KEYS.llmUnfitFields);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const routes = (parsed as { readonly routes?: unknown }).routes;
      if (!routes || typeof routes !== 'object' || Array.isArray(routes)) return;
      let loadedRoutes = 0;
      for (const [routeKey, fields] of Object.entries(routes as Record<string, unknown>)) {
        if (loadedRoutes >= MAX_PERSISTED_UNFIT_ROUTES) break;
        if (!routeKey || !Array.isArray(fields)) continue;
        const cleanSet = new Set<string>();
        for (const field of fields) {
          if (cleanSet.size >= MAX_PERSISTED_UNFIT_FIELDS_PER_ROUTE) break;
          if (typeof field === 'string' && PERSISTABLE_UNFIT_FIELDS.has(field)) {
            cleanSet.add(field);
          }
        }
        if (cleanSet.size > 0) {
          this.unfitFieldsByRoute.set(routeKey, cleanSet);
          loadedRoutes += 1;
        }
      }
    } catch {
      // Corrupt or uninitialized system_meta must never break ModelGateway startup.
    }
  }

  savePersistedUnfitFields(): void {
    try {
      while (this.unfitFieldsByRoute.size > MAX_PERSISTED_UNFIT_ROUTES) {
        const oldestKey = this.unfitFieldsByRoute.keys().next().value;
        if (oldestKey === undefined) break;
        this.unfitFieldsByRoute.delete(oldestKey);
      }
      const routes: Record<string, string[]> = {};
      for (const [routeKey, fields] of this.unfitFieldsByRoute.entries()) {
        const clean = [...fields]
          .filter((field) => PERSISTABLE_UNFIT_FIELDS.has(field))
          .slice(0, MAX_PERSISTED_UNFIT_FIELDS_PER_ROUTE);
        if (clean.length > 0) {
          routes[routeKey] = clean;
        }
      }
      if (Object.keys(routes).length === 0) {
        deleteSystemMeta(this.db, SYSTEM_META_KEYS.llmUnfitFields);
        return;
      }
      writeSystemMeta(
        this.db,
        SYSTEM_META_KEYS.llmUnfitFields,
        JSON.stringify({ version: 1, routes }),
      );
    } catch {
      // Best-effort persistence must never interrupt an active model retry.
    }
  }

  getStripFieldsForRoute(candidate: ModelRouteCandidate): Set<string> {
    const key = routeSignature(candidate);
    const persisted = this.unfitFieldsByRoute.get(key);
    return persisted ? new Set(persisted) : new Set<string>();
  }

  /**
   * Only non-semantic transport/cache hints may persist route-wide after a 400. Reasoning
   * fields are user-authoritative (ADR-0075): a one-off rejection must never poison later
   * calls or silently downgrade the configured level.
   */
  persistUnfitField(candidate: ModelRouteCandidate, field: string): void {
    if (!PERSISTABLE_UNFIT_FIELDS.has(field)) return;
    const key = routeSignature(candidate);
    let set = this.unfitFieldsByRoute.get(key);
    if (!set) {
      set = new Set<string>();
    } else {
      // Refresh LRU insertion order.
      this.unfitFieldsByRoute.delete(key);
    }
    const hadField = set.has(field);
    if (set.size < MAX_PERSISTED_UNFIT_FIELDS_PER_ROUTE) {
      set.add(field);
    }
    this.unfitFieldsByRoute.set(key, set);
    if (!hadField) {
      this.savePersistedUnfitFields();
    }
  }

  filterBindingsByCooldown(
    bindings: readonly ResolvedModelBinding[],
  ): readonly ResolvedModelBinding[] {
    const now = Date.now();
    const healthy = bindings.filter((binding) => !this.isRouteCooling(binding.candidate, now));
    return healthy.length > 0 ? healthy : bindings;
  }

  filterCandidatesByCooldown(
    candidates: readonly ModelRouteCandidate[],
  ): readonly ModelRouteCandidate[] {
    const now = Date.now();
    const healthy = candidates.filter((candidate) => !this.isRouteCooling(candidate, now));
    return healthy.length > 0 ? healthy : candidates;
  }
}
