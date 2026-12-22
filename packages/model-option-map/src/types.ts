export type ProviderKind = 'openai' | 'anthropic' | 'google' | 'openai_compatible';

export type ApiProtocol =
  'openai_responses' | 'openai_chat' | 'anthropic_messages' | 'google_genai';

export type ModelKind = 'chat' | 'embedding' | 'image' | 'video';

export type ReasoningEffort =
  | 'default'
  | 'off'
  | 'disabled'
  | 'enabled'
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type ExplicitReasoningLevel = Exclude<ReasoningEffort, 'default'>;

export interface ModelCapabilities {
  readonly vision?: boolean | undefined;
  readonly pdf?: boolean | undefined;
  readonly audio?: boolean | undefined;
  readonly video?: boolean | undefined;
  readonly tools?: boolean | undefined;
  readonly reasoning?: boolean | undefined;
  readonly imageGen?: boolean | undefined;
  readonly videoGen?: boolean | undefined;
  readonly promptCaching?: boolean | undefined;
  readonly structuredOutput?: boolean | undefined;
  readonly nativeWebSearch?: boolean | undefined;
  readonly midConversationSystem?: boolean | undefined;
}

export type ProviderGroup = 'official' | 'cloud' | 'relay' | 'local';

export interface ProviderTemplate {
  readonly id: string;
  readonly name: string;
  readonly group: ProviderGroup;
  readonly providerKind: ProviderKind;
  readonly defaultBaseUrl: string;
  readonly defaultProtocol: ApiProtocol;
  readonly supportedProtocols: readonly ApiProtocol[];
  readonly siteHosts: readonly string[];
  readonly docsUrl?: string | undefined;
  readonly description: string;
  readonly suggestedModels: readonly string[];
}

export interface ModelCatalogEntry {
  readonly id: string;
  readonly pattern?: string | undefined;
  readonly providerIds?: readonly string[] | undefined;
  readonly label?: string | undefined;
  readonly kind: ModelKind;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly capabilities: Required<ModelCapabilities>;
  readonly reasoningLevels: readonly ExplicitReasoningLevel[];
  readonly defaultReasoningLevel?: ExplicitReasoningLevel | undefined;
  readonly reasoningParamMap?: string | undefined;
  readonly inputCostPer1M?: number | undefined;
  readonly outputCostPer1M?: number | undefined;
  readonly cacheReadCostPer1M?: number | undefined;
  readonly overridden?: boolean | undefined;
}

export interface CascadingRuleConfig {
  readonly enabled?: boolean | undefined;
  readonly contextWindow?: number | undefined;
  readonly inputFormat?:
    | {
        readonly supportsText?: boolean | undefined;
        readonly supportsImage?: boolean | undefined;
        readonly supportsVideo?: boolean | undefined;
        readonly supportsAudio?: boolean | undefined;
        readonly supportsPdf?: boolean | undefined;
      }
    | undefined;
  readonly supportsToolCall?: boolean | undefined;
  readonly supportsJsonSchemaOutput?: boolean | undefined;
  readonly supportsNativeWebSearch?: boolean | undefined;
  readonly supportsMidConversationSystem?: boolean | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly reasoningLevels?: readonly ExplicitReasoningLevel[] | undefined;
  readonly reasoningParamMap?: string | undefined;
}

export interface CascadingModelRule {
  readonly tier: 'modelRules' | 'modelApiRules' | 'providerSiteRules' | 'templateModelRules';
  readonly modelMatch?: string | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly baseUrlMatch?: string | undefined;
  readonly templateId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly config: CascadingRuleConfig;
}

export type RuleTier =
  | 'modelRules'
  | 'modelApiRules'
  | 'providerSiteRules'
  | 'templateModelRules'
  | 'builtinProviderModelRules';

export interface ModelOptionContext {
  readonly provider: string;
  readonly templateId?: string | undefined;
  readonly apiProtocol: ApiProtocol;
  readonly modelId: string;
  readonly modelKind?: ModelKind | undefined;
  readonly siteHost?: string | undefined;
  readonly reasoningEffort: ReasoningEffort;
  readonly reasoningBudgetTokens?: number | undefined;
  readonly googleThinkingBudget?: number | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly capabilities?: ModelCapabilities | undefined;
}

export type ModelOptionPredicate = (context: ModelOptionContext) => boolean;

export interface ModelOptionRule {
  readonly id: string;
  readonly tier: RuleTier;
  readonly priority?: number | undefined;
  readonly when: ModelOptionPredicate;
  readonly mergePatch: Record<string, unknown>;
}

export interface ResolveModelMetaInput {
  readonly provider: ProviderKind;
  readonly templateId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelId: string;
  readonly modelKind?: ModelKind | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly capabilities?: ModelCapabilities | undefined;
  readonly reasoningLevels?: readonly ExplicitReasoningLevel[] | undefined;
  readonly smartConfig?: boolean | undefined;
  readonly catalog?: BundledCatalogData | undefined;
}

export interface ResolvedModelMeta {
  readonly matchedEntryId: string | null;
  readonly templateId: string | null;
  readonly protocol: ApiProtocol;
  readonly modelKind: ModelKind;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly capabilities: Required<ModelCapabilities>;
  readonly reasoningLevels: readonly ExplicitReasoningLevel[];
  readonly defaultReasoningLevel: ExplicitReasoningLevel;
  readonly reasoningParamMap?: string | undefined;
  readonly inputCostPer1M: number;
  readonly outputCostPer1M: number;
  readonly cacheReadCostPer1M: number | undefined;
}

export interface CompileProviderOptionsInput {
  readonly provider: ProviderKind;
  readonly templateId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelId: string;
  readonly modelKind?: ModelKind | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly reasoningLevels?: readonly ExplicitReasoningLevel[] | undefined;
  readonly capabilities?: ModelCapabilities | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly reasoningParamMap?: string | undefined;
  readonly cacheKey?: string | undefined;
  readonly catalog?: BundledCatalogData | undefined;
}

export interface BundledCatalogData {
  readonly version: number;
  readonly revision: number;
  readonly templates: readonly ProviderTemplate[];
  readonly models: readonly ModelCatalogEntry[];
  readonly rules: readonly ModelOptionRule[];
  readonly cascadingRules?: readonly CascadingModelRule[] | undefined;
}

export interface UserCatalogOverlay {
  readonly version: number;
  readonly updatedAt?: string | undefined;
  readonly disabledTemplateIds?: readonly string[] | undefined;
  readonly customTemplates?: readonly ProviderTemplate[] | undefined;
  readonly modelOverrides?: readonly Partial<ModelCatalogEntry>[] | undefined;
  readonly extraRules?: readonly ModelOptionRule[] | undefined;
}

export interface CatalogSyncEnvelope {
  readonly schemaVersion: 1;
  readonly catalogId: string;
  readonly revision: number;
  readonly etag: string;
  readonly keyId: string;
  readonly signature: string;
  readonly payloadJson: string;
}
