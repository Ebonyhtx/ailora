import {
  BUNDLED_CASCADING_RULES,
  BUNDLED_MODEL_CATALOG as RAW_BUNDLED_MODEL_CATALOG,
  BUNDLED_PROVIDER_TEMPLATES,
  UPSTREAM_CATALOG_REVISION,
} from './cascading-catalog-data.js';
import type { BundledCatalogData, ModelCatalogEntry, ModelOptionRule } from './types.js';

const GEMINI_CACHING_MODEL_RE = /gemini-(?:2\.5|3|4)(?:[.-]|$)/i;

export const BUNDLED_MODEL_CATALOG: readonly ModelCatalogEntry[] = RAW_BUNDLED_MODEL_CATALOG.map(
  (entry) =>
    entry.kind === 'chat' &&
    !entry.capabilities.promptCaching &&
    GEMINI_CACHING_MODEL_RE.test(entry.id)
      ? {
          ...entry,
          capabilities: {
            ...entry.capabilities,
            promptCaching: true,
          },
        }
      : entry,
);

export { BUNDLED_CASCADING_RULES, BUNDLED_PROVIDER_TEMPLATES, UPSTREAM_CATALOG_REVISION };

const OFF_DISABLED_NONE = new Set(['off', 'disabled', 'none']);
const DEFAULT_OFF_DISABLED_NONE_ENABLED_MAX = new Set([
  'default',
  'off',
  'disabled',
  'none',
  'enabled',
  'max',
]);
const DEFAULT_OFF_DISABLED_NONE = new Set(['default', 'off', 'disabled', 'none']);
const ENABLED_MAX = new Set(['enabled', 'max']);
const GPT5_OFF_RE = /^(?:openai\/)?gpt-5/i;
const GPT6_RE = /^(?:openai\/)?gpt-6/i;
const O_SERIES_RE = /^(?:openai\/)?o(?:1|3|4)(?:-mini|-pro)?$/i;
const CLAUDE_ADAPTIVE_RE =
  /claude-(?:(?:fable|mythos|opus|sonnet|haiku)-5|(?:opus|sonnet|haiku)-4[.-][678])/i;
const GEMINI_LEVEL_THINKING_RE = /gemini-[34](?:[.-]|$)/i;

/**
 * 5-tier parameter mapping rules (plain deterministic predicated functions, no embedded
 * expression language) merged via ordered RFC 7396 JSON Merge Patch.
 */
export const BUNDLED_OPTION_RULES: readonly ModelOptionRule[] = [
  // Tier 1 (lowest): builtinProviderModelRules
  {
    // OpenAI Responses stays stateless consistently for both reasoning and non-reasoning models.
    id: 'builtin-openai-responses-stateless',
    tier: 'builtinProviderModelRules',
    when: (c) => c.apiProtocol === 'openai_responses',
    mergePatch: {
      openai: {
        store: false,
      },
    },
  },
  {
    // OpenAI Responses reasoning replay requests encrypted reasoning items for every
    // reasoning-capable model, including model-default and off paths.
    id: 'builtin-openai-responses-stateless-reasoning',
    tier: 'builtinProviderModelRules',
    when: (c) => c.apiProtocol === 'openai_responses' && c.capabilities?.reasoning === true,
    mergePatch: {
      openai: {
        include: ['reasoning.encrypted_content'],
      },
    },
  },
  {
    id: 'builtin-openai-responses-reasoning-on',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'openai_responses' &&
      !DEFAULT_OFF_DISABLED_NONE_ENABLED_MAX.has(c.reasoningEffort),
    mergePatch: {
      openai: {
        reasoningEffort: '${reasoningEffort}',
      },
    },
  },
  {
    id: 'builtin-openai-responses-reasoning-max-native',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'openai_responses' &&
      c.reasoningEffort === 'max' &&
      GPT6_RE.test(c.modelId),
    mergePatch: {
      openai: {
        reasoningEffort: 'max',
      },
    },
  },
  {
    id: 'builtin-openai-responses-reasoning-enabled-max',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'openai_responses' &&
      (c.reasoningEffort === 'enabled' ||
        (c.reasoningEffort === 'max' && !GPT6_RE.test(c.modelId))),
    mergePatch: {
      openai: {
        reasoningEffort: 'high',
      },
    },
  },
  {
    id: 'builtin-openai-official-chat-reasoning-on',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.provider === 'openai' &&
      c.apiProtocol === 'openai_chat' &&
      !DEFAULT_OFF_DISABLED_NONE_ENABLED_MAX.has(c.reasoningEffort),
    mergePatch: {
      openai: {
        reasoningEffort: '${reasoningEffort}',
      },
    },
  },
  {
    id: 'builtin-compat-chat-reasoning-on',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.provider !== 'openai' &&
      c.apiProtocol === 'openai_chat' &&
      !DEFAULT_OFF_DISABLED_NONE_ENABLED_MAX.has(c.reasoningEffort),
    mergePatch: {
      ailoraCompatible: {
        reasoningEffort: '${reasoningEffort}',
      },
    },
  },
  {
    id: 'builtin-compat-chat-reasoning-enabled-max',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.provider !== 'openai' &&
      c.apiProtocol === 'openai_chat' &&
      ENABLED_MAX.has(c.reasoningEffort),
    mergePatch: {
      ailoraCompatible: {
        reasoningEffort: 'high',
      },
    },
  },
  {
    id: 'builtin-compat-chat-reasoning-disabled',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.provider !== 'openai' &&
      c.apiProtocol === 'openai_chat' &&
      OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      ailoraCompatible: {
        reasoningEffort: 'none',
      },
    },
  },
  {
    id: 'builtin-anthropic-auto-cache',
    tier: 'builtinProviderModelRules',
    when: (c) => c.apiProtocol === 'anthropic_messages' && c.capabilities?.promptCaching !== false,
    mergePatch: {
      anthropic: {
        cacheControl: {
          type: 'ephemeral',
        },
      },
    },
  },
  {
    id: 'builtin-anthropic-thinking-adaptive',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'anthropic_messages' &&
      CLAUDE_ADAPTIVE_RE.test(c.modelId) &&
      !DEFAULT_OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      anthropic: {
        thinking: {
          type: 'adaptive',
        },
        effort: '${anthropicEffort}',
      },
    },
  },
  {
    id: 'builtin-anthropic-thinking-on',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'anthropic_messages' &&
      !CLAUDE_ADAPTIVE_RE.test(c.modelId) &&
      !DEFAULT_OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      anthropic: {
        thinking: {
          type: 'enabled',
          budgetTokens: '${reasoningBudgetTokens}',
        },
      },
    },
  },
  {
    id: 'builtin-anthropic-thinking-off',
    tier: 'builtinProviderModelRules',
    when: (c) => c.apiProtocol === 'anthropic_messages' && OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      anthropic: {
        thinking: {
          type: 'disabled',
        },
      },
    },
  },
  {
    id: 'builtin-google-thinking-level-on',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'google_genai' &&
      GEMINI_LEVEL_THINKING_RE.test(c.modelId) &&
      !DEFAULT_OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: '${googleThinkingLevel}',
        },
      },
    },
  },
  {
    id: 'builtin-google-thinking-level-off',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'google_genai' &&
      GEMINI_LEVEL_THINKING_RE.test(c.modelId) &&
      OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: '${googleOffThinkingLevel}',
        },
      },
    },
  },
  {
    id: 'builtin-google-thinking-on',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'google_genai' &&
      !GEMINI_LEVEL_THINKING_RE.test(c.modelId) &&
      !DEFAULT_OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingBudget: '${googleThinkingBudget}',
        },
      },
    },
  },
  {
    id: 'builtin-google-thinking-off',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'google_genai' &&
      !GEMINI_LEVEL_THINKING_RE.test(c.modelId) &&
      OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      google: {
        thinkingConfig: {
          thinkingBudget: 0,
        },
      },
    },
  },

  // Tier 2: templateModelRules
  {
    id: 'template-deepseek-reasoning-toggle',
    tier: 'templateModelRules',
    when: (c) =>
      c.templateId === 'deepseek' &&
      c.apiProtocol === 'openai_chat' &&
      OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      ailoraCompatible: {
        reasoningEffort: null,
      },
    },
  },

  // Tier 4: modelApiRules
  {
    id: 'model-api-o-series-skip-off',
    tier: 'modelApiRules',
    when: (c) => O_SERIES_RE.test(c.modelId) && OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      openai: {
        reasoningEffort: null,
      },
    },
  },
  {
    id: 'model-api-gpt5-off-to-minimal',
    tier: 'modelApiRules',
    when: (c) => GPT5_OFF_RE.test(c.modelId) && OFF_DISABLED_NONE.has(c.reasoningEffort),
    mergePatch: {
      openai: {
        reasoningEffort: 'minimal',
      },
    },
  },

  // Tier 5 (highest): modelRules
  {
    id: 'model-deepseek-reasoner-no-off-override',
    tier: 'modelRules',
    when: (c) => c.modelId.includes('deepseek-reasoner') || c.modelId.includes('deepseek-r1'),
    mergePatch: {
      ailoraCompatible: null,
    },
  },
];

export const BUNDLED_CATALOG: BundledCatalogData = {
  version: 2,
  revision: UPSTREAM_CATALOG_REVISION,
  templates: BUNDLED_PROVIDER_TEMPLATES,
  models: BUNDLED_MODEL_CATALOG,
  rules: BUNDLED_OPTION_RULES,
  cascadingRules: BUNDLED_CASCADING_RULES,
};
