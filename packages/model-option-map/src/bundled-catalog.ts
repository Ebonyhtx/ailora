import {
  BUNDLED_CASCADING_RULES,
  BUNDLED_MODEL_CATALOG,
  BUNDLED_PROVIDER_TEMPLATES,
  UPSTREAM_CATALOG_REVISION,
} from './cascading-catalog-data.js';
import type { BundledCatalogData, ModelOptionRule } from './types.js';

export {
  BUNDLED_CASCADING_RULES,
  BUNDLED_MODEL_CATALOG,
  BUNDLED_PROVIDER_TEMPLATES,
  UPSTREAM_CATALOG_REVISION,
};

/**
 * 5-tier declarative parameter mapping rules evaluated via Restricted CEL
 * and merged via ordered RFC 7396 JSON Merge Patch.
 */
export const BUNDLED_OPTION_RULES: readonly ModelOptionRule[] = [
  // Tier 1 (lowest): builtinProviderModelRules
  {
    id: 'builtin-openai-responses-reasoning-on',
    tier: 'builtinProviderModelRules',
    when: "apiProtocol == 'openai_responses' && !(reasoningEffort in ['default', 'off', 'disabled', 'none', 'enabled', 'max'])",
    mergePatch: {
      openai: {
        reasoningEffort: '${reasoningEffort}',
      },
    },
  },
  {
    id: 'builtin-openai-responses-reasoning-enabled-max',
    tier: 'builtinProviderModelRules',
    when: "apiProtocol == 'openai_responses' && reasoningEffort in ['enabled', 'max']",
    mergePatch: {
      openai: {
        reasoningEffort: 'high',
      },
    },
  },
  {
    id: 'builtin-openai-official-chat-reasoning-on',
    tier: 'builtinProviderModelRules',
    when: "provider == 'openai' && apiProtocol == 'openai_chat' && !(reasoningEffort in ['default', 'off', 'disabled', 'none', 'enabled', 'max'])",
    mergePatch: {
      openai: {
        reasoningEffort: '${reasoningEffort}',
      },
    },
  },
  {
    id: 'builtin-compat-chat-reasoning-on',
    tier: 'builtinProviderModelRules',
    when: "provider != 'openai' && apiProtocol == 'openai_chat' && !(reasoningEffort in ['default', 'off', 'disabled', 'none', 'enabled', 'max'])",
    mergePatch: {
      ailoraCompatible: {
        reasoningEffort: '${reasoningEffort}',
      },
    },
  },
  {
    id: 'builtin-compat-chat-reasoning-enabled-max',
    tier: 'builtinProviderModelRules',
    when: "provider != 'openai' && apiProtocol == 'openai_chat' && reasoningEffort in ['enabled', 'max']",
    mergePatch: {
      ailoraCompatible: {
        reasoningEffort: 'high',
      },
    },
  },
  {
    id: 'builtin-compat-chat-reasoning-disabled',
    tier: 'builtinProviderModelRules',
    when: "provider != 'openai' && apiProtocol == 'openai_chat' && reasoningEffort in ['off', 'disabled', 'none']",
    mergePatch: {
      ailoraCompatible: {
        reasoningEffort: 'none',
      },
    },
  },
  {
    id: 'builtin-anthropic-thinking-on',
    tier: 'builtinProviderModelRules',
    when: "apiProtocol == 'anthropic_messages' && !(reasoningEffort in ['default', 'off', 'disabled', 'none'])",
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
    when: "apiProtocol == 'anthropic_messages' && reasoningEffort in ['off', 'disabled', 'none']",
    mergePatch: {
      anthropic: {
        thinking: {
          type: 'disabled',
        },
      },
    },
  },
  {
    id: 'builtin-google-thinking-on',
    tier: 'builtinProviderModelRules',
    when: "apiProtocol == 'google_genai' && !(reasoningEffort in ['default', 'off', 'disabled', 'none'])",
    mergePatch: {
      google: {
        thinkingConfig: {
          thinkingBudget: '${googleThinkingBudget}',
        },
      },
    },
  },
  {
    id: 'builtin-google-thinking-off',
    tier: 'builtinProviderModelRules',
    when: "apiProtocol == 'google_genai' && reasoningEffort in ['off', 'disabled', 'none']",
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
    when: "templateId == 'deepseek' && apiProtocol == 'openai_chat' && reasoningEffort in ['off', 'disabled', 'none']",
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
    when: "modelId.matches('^(?:openai/)?o(?:1|3|4)(?:-mini|-pro)?$') && reasoningEffort in ['off', 'disabled', 'none']",
    mergePatch: {
      openai: null,
    },
  },
  {
    id: 'model-api-gpt5-off-to-minimal',
    tier: 'modelApiRules',
    when: "modelId.matches('^(?:openai/)?gpt-5') && reasoningEffort in ['off', 'disabled', 'none']",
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
    when: "modelId.contains('deepseek-reasoner') || modelId.contains('deepseek-r1')",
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
