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
const O_SERIES_RE = /^(?:openai\/)?o(?:1|3|4)(?:-mini|-pro)?$/i;

/**
 * 5-tier parameter mapping rules (plain deterministic predicated functions, no embedded
 * expression language) merged via ordered RFC 7396 JSON Merge Patch.
 */
export const BUNDLED_OPTION_RULES: readonly ModelOptionRule[] = [
  // Tier 1 (lowest): builtinProviderModelRules
  {
    // OpenAI Responses reasoning replay is stateless for every reasoning-capable model,
    // including model-default (which sends no explicit effort field) and off paths. Without
    // store:false + include, the SDK drops encrypted reasoning items and same-model replay
    // cannot preserve them or stay prefix-stable.
    id: 'builtin-openai-responses-stateless-reasoning',
    tier: 'builtinProviderModelRules',
    when: (c) => c.apiProtocol === 'openai_responses' && c.capabilities?.reasoning === true,
    mergePatch: {
      openai: {
        store: false,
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
        store: false,
        include: ['reasoning.encrypted_content'],
      },
    },
  },
  {
    id: 'builtin-openai-responses-reasoning-enabled-max',
    tier: 'builtinProviderModelRules',
    when: (c) => c.apiProtocol === 'openai_responses' && ENABLED_MAX.has(c.reasoningEffort),
    mergePatch: {
      openai: {
        reasoningEffort: 'high',
        store: false,
        include: ['reasoning.encrypted_content'],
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
    id: 'builtin-anthropic-thinking-on',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'anthropic_messages' && !DEFAULT_OFF_DISABLED_NONE.has(c.reasoningEffort),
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
    id: 'builtin-google-thinking-on',
    tier: 'builtinProviderModelRules',
    when: (c) =>
      c.apiProtocol === 'google_genai' && !DEFAULT_OFF_DISABLED_NONE.has(c.reasoningEffort),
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
    when: (c) => c.apiProtocol === 'google_genai' && OFF_DISABLED_NONE.has(c.reasoningEffort),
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
      openai: null,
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
