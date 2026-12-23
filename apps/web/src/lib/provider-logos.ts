export const PROVIDER_LOGO_IDS = [
  'openai',
  'anthropic',
  'google-gemini',
  'deepseek',
  'qwen',
  'zhipu',
  'moonshot',
  'xiaomi-mimo',
  'tencentcloud',
  'volcengine',
  'stepfun',
  'siliconflow',
  'openrouter',
  'opencode',
  'ollama',
  'lm-studio',
  'xai',
  'github',
] as const;

export type ProviderLogoId = (typeof PROVIDER_LOGO_IDS)[number];

export const PROVIDER_LOGO_PUBLIC_DIR = '/assets/provider-logos';

const PROVIDER_LOGO_FILES: Readonly<Record<ProviderLogoId, string>> = {
  openai: 'openai.svg',
  anthropic: 'anthropic.svg',
  'google-gemini': 'google-gemini.svg',
  deepseek: 'deepseek.svg',
  qwen: 'qwen.svg',
  zhipu: 'zhipu.svg',
  moonshot: 'moonshot.svg',
  'xiaomi-mimo': 'xiaomi-mimo.svg',
  tencentcloud: 'tencentcloud.svg',
  volcengine: 'volcengine.svg',
  stepfun: 'stepfun.svg',
  siliconflow: 'siliconflow.svg',
  openrouter: 'openrouter.svg',
  opencode: 'opencode.svg',
  ollama: 'ollama.svg',
  'lm-studio': 'lm-studio.svg',
  xai: 'xai.svg',
  github: 'github.svg',
};

// Covers every shipped catalog template ID that has a suitably licensed mark,
// plus every onboarding preset ID and the brand-bearing connector ID. MiniMax
// (`minimax`, `minimax-m-plan-cn`) is intentionally absent because the upstream
// theSVG entry is licensed `Custom`; unknown or custom IDs return null so
// callers fall back to the text label without guessing a brand.
const PROVIDER_LOGO_ALIASES: Readonly<Record<string, ProviderLogoId>> = {
  'openai-legacy': 'openai',
  openai: 'openai',
  anthropic: 'anthropic',
  claude: 'anthropic',
  google: 'google-gemini',
  gemini: 'google-gemini',
  'google-gemini': 'google-gemini',
  deepseek: 'deepseek',
  qwen: 'qwen',
  'qwen-alibaba-model-studio-cn': 'qwen',
  'qwen-alibaba-model-studio-intl': 'qwen',
  'qwen-coding-plan-cn': 'qwen',
  'qwen-token-plan-team-cn': 'qwen',
  zhipu: 'zhipu',
  zai: 'zhipu',
  'zai-api': 'zhipu',
  'zai-standard-api': 'zhipu',
  bigmodel: 'zhipu',
  'bigmodel-api': 'zhipu',
  'bigmodel-standard-api': 'zhipu',
  moonshot: 'moonshot',
  kimi: 'moonshot',
  'moonshot-kimi': 'moonshot',
  'kimi-code-cn': 'moonshot',
  'kimi-code-intl': 'moonshot',
  'xiaomi-mimo': 'xiaomi-mimo',
  'xiaomi-mimo-token-plan': 'xiaomi-mimo',
  tencentcloud: 'tencentcloud',
  'tencent-tokenhub-cn': 'tencentcloud',
  'tencent-tokenhub-intl': 'tencentcloud',
  volcengine: 'volcengine',
  'volcengine-ark': 'volcengine',
  'volcengine-coding-plan': 'volcengine',
  'volcengine-agent-plan': 'volcengine',
  stepfun: 'stepfun',
  'stepfun-step-plan': 'stepfun',
  siliconflow: 'siliconflow',
  'siliconflow-cn': 'siliconflow',
  openrouter: 'openrouter',
  opencode: 'opencode',
  'opencode-go-responses': 'opencode',
  'opencode-go-messages': 'opencode',
  'opencode-go-chat': 'opencode',
  'opencode-go-google': 'opencode',
  'opencode-zen-responses': 'opencode',
  'opencode-zen-messages': 'opencode',
  'opencode-zen-chat': 'opencode',
  'opencode-zen-google': 'opencode',
  ollama: 'ollama',
  lmstudio: 'lm-studio',
  'lm-studio': 'lm-studio',
  xai: 'xai',
  'x-ai': 'xai',
  github: 'github',
};

export function providerLogoAssetUrl(id: ProviderLogoId): string {
  return `${PROVIDER_LOGO_PUBLIC_DIR}/${PROVIDER_LOGO_FILES[id]}`;
}

export function resolveProviderLogoId(rawId: string | null | undefined): ProviderLogoId | null {
  if (typeof rawId !== 'string') return null;
  const normalized = rawId.trim().toLowerCase();
  if (!normalized) return null;
  return Object.hasOwn(PROVIDER_LOGO_ALIASES, normalized)
    ? (PROVIDER_LOGO_ALIASES[normalized] ?? null)
    : null;
}
