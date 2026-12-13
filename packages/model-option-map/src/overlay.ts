import { BUNDLED_CATALOG } from './bundled-catalog.js';
import type {
  BundledCatalogData,
  CatalogSyncEnvelope,
  ModelCatalogEntry,
  ProviderTemplate,
  UserCatalogOverlay,
} from './types.js';

function mergeTemplateList(
  base: readonly ProviderTemplate[],
  overlay: UserCatalogOverlay,
): readonly ProviderTemplate[] {
  const disabled = new Set(overlay.disabledTemplateIds ?? []);
  const byId = new Map<string, ProviderTemplate>();
  for (const tpl of base) {
    if (!disabled.has(tpl.id)) {
      byId.set(tpl.id, tpl);
    }
  }
  for (const custom of overlay.customTemplates ?? []) {
    byId.set(custom.id, custom);
  }
  return [...byId.values()];
}

function mergeModelOverrides(
  base: readonly ModelCatalogEntry[],
  overrides: readonly Partial<ModelCatalogEntry>[] | undefined,
): readonly ModelCatalogEntry[] {
  if (!overrides || overrides.length === 0) return base;
  const byId = new Map(base.map((entry) => [entry.id, entry]));

  for (const ov of overrides) {
    if (!ov.id) continue;
    const prev = byId.get(ov.id);
    if (prev) {
      byId.set(ov.id, {
        ...prev,
        ...ov,
        capabilities: {
          ...prev.capabilities,
          ...(ov.capabilities ?? {}),
        },
        reasoningLevels: ov.reasoningLevels ?? prev.reasoningLevels,
        overridden: true,
      });
    } else if (ov.kind && ov.contextWindow && ov.maxOutputTokens && ov.capabilities) {
      byId.set(ov.id, {
        id: ov.id,
        kind: ov.kind,
        contextWindow: ov.contextWindow,
        maxOutputTokens: ov.maxOutputTokens,
        capabilities: {
          vision: ov.capabilities.vision ?? false,
          pdf: ov.capabilities.pdf ?? false,
          audio: ov.capabilities.audio ?? false,
          video: ov.capabilities.video ?? false,
          tools: ov.capabilities.tools ?? true,
          reasoning: ov.capabilities.reasoning ?? false,
          imageGen: ov.capabilities.imageGen ?? false,
          videoGen: ov.capabilities.videoGen ?? false,
          promptCaching: ov.capabilities.promptCaching ?? true,
          structuredOutput: ov.capabilities.structuredOutput ?? false,
          nativeWebSearch: ov.capabilities.nativeWebSearch ?? false,
          midConversationSystem: ov.capabilities.midConversationSystem ?? false,
        },
        reasoningLevels: ov.reasoningLevels ?? [],
        overridden: true,
        ...(ov.pattern !== undefined ? { pattern: ov.pattern } : {}),
        ...(ov.providerIds !== undefined ? { providerIds: ov.providerIds } : {}),
        ...(ov.label !== undefined ? { label: ov.label } : {}),
        ...(ov.defaultReasoningLevel !== undefined
          ? { defaultReasoningLevel: ov.defaultReasoningLevel }
          : {}),
        ...(ov.reasoningParamMap !== undefined ? { reasoningParamMap: ov.reasoningParamMap } : {}),
        ...(ov.inputCostPer1M !== undefined ? { inputCostPer1M: ov.inputCostPer1M } : {}),
        ...(ov.outputCostPer1M !== undefined ? { outputCostPer1M: ov.outputCostPer1M } : {}),
        ...(ov.cacheReadCostPer1M !== undefined
          ? { cacheReadCostPer1M: ov.cacheReadCostPer1M }
          : {}),
      });
    }
  }

  return [...byId.values()];
}

/**
 * Combines a base/LKG bundled catalog with a sparse user overlay cleanly without
 * duplicating unchanged upstream entries.
 */
export function applyCatalogOverlay(
  base: BundledCatalogData = BUNDLED_CATALOG,
  overlay?: UserCatalogOverlay | null,
): BundledCatalogData {
  if (!overlay) return base;
  return {
    version: base.version,
    revision: base.revision,
    templates: mergeTemplateList(base.templates, overlay),
    models: mergeModelOverrides(base.models, overlay.modelOverrides),
    rules: [...base.rules, ...(overlay.extraRules ?? [])],
    ...(base.cascadingRules ? { cascadingRules: base.cascadingRules } : {}),
  };
}

export interface VerifySyncOptions {
  readonly currentRevision: number;
  readonly expectedCatalogId: string;
  readonly verifySignature?:
    | ((payloadJson: string, signatureHex: string, keyId: string) => Promise<boolean> | boolean)
    | undefined;
}

export interface VerifiedCatalogSyncResult {
  readonly accepted: boolean;
  readonly reason?: string | undefined;
  readonly catalog?: BundledCatalogData | undefined;
}

function isValidCatalogData(raw: unknown): raw is BundledCatalogData {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj['version'] === 'number' &&
    typeof obj['revision'] === 'number' &&
    Array.isArray(obj['templates']) &&
    Array.isArray(obj['models']) &&
    Array.isArray(obj['rules'])
  );
}

/**
 * Verifies a remote catalog sync envelope with anti-rollback revision checks
 * and fails closed to Last-Known-Good (LKG) when signature or schema validation fails.
 */
export async function verifyAndParseCatalogSync(
  envelope: CatalogSyncEnvelope,
  options: VerifySyncOptions,
): Promise<VerifiedCatalogSyncResult> {
  if (envelope.schemaVersion !== 1 || envelope.catalogId !== options.expectedCatalogId) {
    return { accepted: false, reason: 'catalog_identity_mismatch' };
  }
  if (envelope.revision <= options.currentRevision) {
    return { accepted: false, reason: 'stale_or_rollback_revision' };
  }
  if (!envelope.signature.trim()) {
    return { accepted: false, reason: 'missing_signature' };
  }
  if (options.verifySignature) {
    const validSig = await options.verifySignature(
      envelope.payloadJson,
      envelope.signature,
      envelope.keyId,
    );
    if (!validSig) {
      return { accepted: false, reason: 'invalid_signature' };
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope.payloadJson);
  } catch {
    return { accepted: false, reason: 'invalid_json_payload' };
  }

  if (!isValidCatalogData(parsed) || parsed.revision !== envelope.revision) {
    return { accepted: false, reason: 'invalid_catalog_schema_or_revision' };
  }

  return { accepted: true, catalog: parsed };
}
