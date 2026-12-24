import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG } from '@ailora/model-option-map';
import { OnboardingHero } from '../components/OnboardingHero.js';
import { ProviderLogo } from '../components/ProviderLogo.js';
import { ModelProviderPicker } from '../components/settings/ModelProviderPicker.js';
import { ModelsSection } from '../components/settings/ModelsSection.js';
import { SecuritySection } from '../components/settings/SecuritySection.js';
import { getCopy } from '../lib/i18n.js';
import {
  PROVIDER_LOGO_IDS,
  providerLogoAssetUrl,
  resolveProviderLogoId,
} from '../lib/provider-logos.js';
import type { AutonomyGrantView, CatalogTemplateItem, ModelConfigState } from '../lib/types.js';

const ASSET_DIR = resolve(process.cwd(), 'public/assets/provider-logos');
const NOTICES_PATH = resolve(process.cwd(), '../../THIRD-PARTY-NOTICES.md');
const CONTROLS_CSS_PATH = resolve(process.cwd(), 'src/styles/desk-controls.css');
const PROVIDER_LOGO_COMPONENT_PATH = resolve(process.cwd(), 'src/components/ProviderLogo.tsx');

const EXPECTED_ASSETS = [
  { file: 'openai.svg', slug: 'openai-legacy', variant: 'default', license: 'MIT' },
  { file: 'anthropic.svg', slug: 'anthropic', variant: 'mono', license: 'CC0-1.0' },
  { file: 'google-gemini.svg', slug: 'google-gemini', variant: 'mono', license: 'CC0-1.0' },
  { file: 'deepseek.svg', slug: 'deepseek', variant: 'default', license: 'MIT' },
  { file: 'qwen.svg', slug: 'qwen', variant: 'default', license: 'MIT' },
  { file: 'zhipu.svg', slug: 'zhipu', variant: 'mono', license: 'MIT' },
  { file: 'moonshot.svg', slug: 'moonshot', variant: 'mono', license: 'MIT' },
  { file: 'xiaomi-mimo.svg', slug: 'xiaomi-mimo', variant: 'mono', license: 'MIT' },
  { file: 'tencentcloud.svg', slug: 'tencentcloud', variant: 'mono', license: 'MIT' },
  { file: 'volcengine.svg', slug: 'volcengine', variant: 'mono', license: 'MIT' },
  { file: 'stepfun.svg', slug: 'stepfun', variant: 'mono', license: 'MIT' },
  {
    file: 'siliconflow.svg',
    slug: 'siliconcloud-siliconflow',
    variant: 'mono',
    license: 'MIT',
  },
  { file: 'openrouter.svg', slug: 'openrouter', variant: 'mono', license: 'CC0-1.0' },
  { file: 'opencode.svg', slug: 'opencode', variant: 'mono', license: 'MIT' },
  { file: 'ollama.svg', slug: 'ollama', variant: 'mono', license: 'CC0-1.0' },
  { file: 'lm-studio.svg', slug: 'lm-studio', variant: 'mono', license: 'MIT' },
  { file: 'xai.svg', slug: 'xai', variant: 'mono', license: 'MIT' },
  { file: 'github.svg', slug: 'github', variant: 'mono', license: 'CC0-1.0' },
] as const;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('provider logo mapping and component (offline brand marks)', () => {
  it('maps every shipped catalog template, preset, and connector identity with a licensed mark', () => {
    const catalogTemplateIds = BUNDLED_CATALOG.templates.map((template) => template.id);
    expect(catalogTemplateIds).toHaveLength(39);
    for (const id of catalogTemplateIds) {
      if (id === 'minimax' || id === 'minimax-m-plan-cn') {
        // Upstream theSVG license is `Custom`, so these deliberately fall back to text.
        expect(resolveProviderLogoId(id)).toBeNull();
      } else {
        expect(resolveProviderLogoId(id), id).not.toBeNull();
      }
    }

    expect(resolveProviderLogoId('deepseek')).toBe('deepseek');
    expect(resolveProviderLogoId('bigmodel-api')).toBe('zhipu');
    expect(resolveProviderLogoId('zai-standard-api')).toBe('zhipu');
    expect(resolveProviderLogoId('kimi-code-cn')).toBe('moonshot');
    expect(resolveProviderLogoId('qwen-token-plan-team-cn')).toBe('qwen');
    expect(resolveProviderLogoId('xiaomi-mimo-token-plan')).toBe('xiaomi-mimo');
    expect(resolveProviderLogoId('tencent-tokenhub-intl')).toBe('tencentcloud');
    expect(resolveProviderLogoId('volcengine-agent-plan')).toBe('volcengine');
    expect(resolveProviderLogoId('stepfun-step-plan')).toBe('stepfun');
    expect(resolveProviderLogoId('siliconflow-cn')).toBe('siliconflow');
    expect(resolveProviderLogoId('opencode-zen-google')).toBe('opencode');
    expect(resolveProviderLogoId('lmstudio')).toBe('lm-studio');
    expect(resolveProviderLogoId('google')).toBe('google-gemini');
    expect(resolveProviderLogoId('xai')).toBe('xai');
    expect(resolveProviderLogoId('github')).toBe('github');
    expect(resolveProviderLogoId('  DeepSeek ')).toBe('deepseek');

    expect(resolveProviderLogoId('minimax')).toBeNull();
    expect(resolveProviderLogoId('custom')).toBeNull();
    expect(resolveProviderLogoId('openai_compatible')).toBeNull();
    expect(resolveProviderLogoId('http')).toBeNull();
    expect(resolveProviderLogoId('constructor')).toBeNull();
    expect(resolveProviderLogoId('toString')).toBeNull();
    expect(resolveProviderLogoId('__proto__')).toBeNull();
    expect(resolveProviderLogoId('')).toBeNull();
    expect(resolveProviderLogoId(null)).toBeNull();
    expect(resolveProviderLogoId(undefined)).toBeNull();

    for (const id of PROVIDER_LOGO_IDS) {
      expect(resolveProviderLogoId(id)).toBe(id);
      expect(providerLogoAssetUrl(id)).toBe(`/assets/provider-logos/${id}.svg`);
    }
  });

  it('renders a decorative currentColor mask and returns null for unknown ids', () => {
    const view = render(<ProviderLogo id="deepseek" size={18} />);
    const logo = view.container.querySelector('[data-provider-logo="deepseek"]') as HTMLElement;
    expect(logo).toBeTruthy();
    expect(logo.getAttribute('aria-hidden')).toBe('true');
    expect(logo.style.getPropertyValue('--provider-logo-size')).toBe('18px');
    expect(logo.style.getPropertyValue('--provider-logo-url')).toContain(
      '/assets/provider-logos/deepseek.svg',
    );
    view.unmount();

    const unknown = render(<ProviderLogo id="not-a-real-provider" />);
    expect(unknown.container.firstChild).toBeNull();

    const componentSource = readFileSync(PROVIDER_LOGO_COMPONENT_PATH, 'utf8');
    expect(componentSource).not.toMatch(/<svg\b/);
    const controlsCss = readFileSync(CONTROLS_CSS_PATH, 'utf8');
    expect(controlsCss).toMatch(/\.provider-logo\s*\{/);
    expect(controlsCss).toContain('background-color: currentColor');
    expect(controlsCss).toContain('mask-image: var(--provider-logo-url)');
    expect(controlsCss).toContain('pointer-events: none');
  });

  it('shows decorative logos in onboarding presets and falls back to text for custom', async () => {
    const copy = getCopy('zh-CN');
    const view = render(
      <OnboardingHero
        locale="zh-CN"
        canBootstrap
        errorText={null}
        onBootstrapComplete={vi.fn(async () => true)}
        onRedeemInvite={vi.fn(async () => true)}
        onQuickModelSetup={vi.fn(async () => undefined)}
        onEnterDeskAfterModel={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: copy.chat.startTogether }));
    await waitFor(() => {
      expect(view.container.querySelector('.onboarding-preset-grid')).toBeTruthy();
    });
    const logos = Array.from(
      view.container.querySelectorAll('.onboarding-preset-grid [data-provider-logo]'),
    ).map((el) => el.getAttribute('data-provider-logo'));
    expect(logos).toEqual([
      'deepseek',
      'zhipu',
      'moonshot',
      'openai',
      'anthropic',
      'google-gemini',
      'openrouter',
      'ollama',
    ]);
    const customButton = screen.getByRole('button', {
      name: copy.chat.modelPresetLabels['custom']!,
    });
    expect(customButton.querySelector('[data-provider-logo]')).toBeNull();
    expect(customButton.textContent).toContain(copy.chat.modelPresetLabels['custom']!);
  });

  it('shows logos in the provider picker, model provider list, and GitHub capability row', () => {
    const templates: CatalogTemplateItem[] = [
      {
        id: 'zai-api',
        displayName: '智谱 GLM',
        defaultProtocol: 'openai_chat',
        defaultModels: ['GLM-5.4'],
      },
      {
        id: 'unknown-relay',
        displayName: '未知中转',
        defaultProtocol: 'openai_chat',
        defaultModels: ['relay-model'],
      },
    ];
    const picker = render(
      <ModelProviderPicker
        open
        locale="zh-CN"
        templates={templates}
        query=""
        onQueryChange={vi.fn()}
        onAddCustomProvider={vi.fn()}
        onAddTemplate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const pickerLogos = Array.from(picker.container.querySelectorAll('[data-provider-logo]')).map(
      (el) => el.getAttribute('data-provider-logo'),
    );
    expect(pickerLogos).toEqual(['zhipu']);
    const unknownCard = screen.getByText('未知中转').closest('button');
    expect(unknownCard?.querySelector('[data-provider-logo]')).toBeNull();
    picker.unmount();

    const modelConfig: ModelConfigState = {
      vault_unlocked: true,
      configured_handles: [],
      providers_v2: {
        version: 2,
        assignments: { primaryModelRef: null },
        providers: [
          {
            id: 'prv_deepseek',
            name: 'DeepSeek',
            templateId: 'deepseek',
            providerKind: 'openai_compatible',
            apiProtocol: 'openai_chat',
            credentialHandle: 'cred://prv_deepseek',
            enabled: true,
            models: [],
          },
          {
            id: 'anthropic',
            name: 'anthropic',
            providerKind: 'anthropic',
            apiProtocol: 'anthropic_messages',
            credentialHandle: 'cred://anthropic',
            enabled: true,
            models: [],
          },
          {
            id: 'prv_custom',
            name: 'OpenAI',
            providerKind: 'openai_compatible',
            apiProtocol: 'openai_chat',
            credentialHandle: 'cred://prv_custom',
            enabled: true,
            models: [],
          },
        ],
      },
    };
    const models = render(
      <ModelsSection
        locale="zh-CN"
        modelConfig={modelConfig}
        catalog={null}
        onSaveModelConfig={vi.fn(async () => undefined)}
        onTestModel={vi.fn(async () => ({ ok: true }))}
        onNotify={vi.fn()}
      />,
    );
    expect(
      models.container
        .querySelector('[data-provider-logo="deepseek"]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
    expect(
      models.container
        .querySelector('[data-provider-logo="anthropic"]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
    expect(models.container.querySelectorAll('[data-provider-logo]')).toHaveLength(2);
    models.unmount();

    const now = new Date().toISOString();
    const rows: AutonomyGrantView[] = [
      {
        id: 'ag_github_read',
        kind: 'read_source',
        title_zh: '只读 · github.com',
        title_en: 'Read-only · github.com',
        detail_zh: '只读取这些来源：github.com',
        detail_en: 'Only reads these sources: github.com',
        scope: { connector: 'http', destinations: ['github.com'] },
        constraints: {},
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        max_actions: 10,
        used_count: 0,
        remaining_actions: 10,
        routine_id: null,
        task_id: null,
        run_id: null,
        created_at: now,
        last_used_at: null,
      },
      {
        id: 'ag_http_read',
        kind: 'read_source',
        title_zh: '只读 · example.com',
        title_en: 'Read-only · example.com',
        detail_zh: '只读取这些来源：example.com',
        detail_en: 'Only reads these sources: example.com',
        scope: { connector: 'http', destinations: ['example.com'] },
        constraints: {},
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        max_actions: 10,
        used_count: 0,
        remaining_actions: 10,
        routine_id: null,
        task_id: null,
        run_id: null,
        created_at: now,
        last_used_at: null,
      },
    ];
    const security = render(
      <SecuritySection
        locale="zh-CN"
        authorizations={rows}
        onRevokeAuthorization={vi.fn(async () => undefined)}
        onNotify={vi.fn()}
      />,
    );
    expect(security.getByText('只读 · github.com')).toBeTruthy();
    expect(security.getByText('只读 · example.com')).toBeTruthy();
    // Generic autonomy grant kinds do not invent a brand logo when no provider is known.
    expect(security.container.querySelectorAll('[data-provider-logo]')).toHaveLength(0);
  });
});

describe('provider logo offline assets (safety, size, licenses)', () => {
  it('ships exactly the expected files under per-file and batch size budgets', () => {
    const files = readdirSync(ASSET_DIR).sort();
    expect(files).toEqual(EXPECTED_ASSETS.map((asset) => asset.file).sort());
    let totalBytes = 0;
    for (const asset of EXPECTED_ASSETS) {
      const bytes = statSync(resolve(ASSET_DIR, asset.file)).size;
      expect(bytes).toBeGreaterThan(0);
      // Target <= 4 KiB per mark (stronger than the 8 KiB hard ceiling).
      expect(bytes).toBeLessThanOrEqual(4096);
      totalBytes += bytes;
    }
    expect(totalBytes).toBeLessThanOrEqual(64 * 1024);
  });

  it('keeps every SVG to fixed, inert, single-color path markup', () => {
    const rootPattern =
      /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="(-?[0-9.]+ -?[0-9.]+ -?[0-9.]+ -?[0-9.]+)" fill="currentColor" aria-hidden="true" focusable="false">([\s\S]+)<\/svg>$/;
    const forbidden =
      /<!DOCTYPE|<!ENTITY|<script|<foreignObject|<image|<use|<style|<title|<text|<rect|<circle|<g\b|<defs|<linearGradient|<radialGradient|javascript:|data:|url\s*\(|on[a-z]+\s*=|href\s*=|xlink:href|@import|@font-face/i;
    const pathPattern = /<path\b([^>]*)\/>/g;
    const attrPattern = /([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g;
    const allowedPathAttrs = new Set(['d', 'fill-rule', 'clip-rule', 'fill-opacity', 'opacity']);
    const safePathData = /^[0-9a-zA-Z\s.,+-]+$/;

    for (const asset of EXPECTED_ASSETS) {
      const text = readFileSync(resolve(ASSET_DIR, asset.file), 'utf8');
      expect(text).not.toMatch(forbidden);
      const withoutXmlns = text.replace('http://www.w3.org/2000/svg', '');
      expect(withoutXmlns).not.toMatch(/https?:\/\//i);
      const root = rootPattern.exec(text);
      expect(root, `${asset.file} root shape`).toBeTruthy();
      const inner = root![2]!;
      const paths = Array.from(inner.matchAll(pathPattern));
      expect(paths.length).toBeGreaterThan(0);
      expect(inner.replace(pathPattern, '')).toBe('');

      for (const pathMatch of paths) {
        const attrs = Object.fromEntries(
          Array.from(pathMatch[1]!.matchAll(attrPattern)).map((m) => [m[1]!, m[2]!]),
        );
        expect(attrs.d).toBeTruthy();
        expect(attrs.d!).toMatch(safePathData);
        for (const [key, value] of Object.entries(attrs)) {
          expect(allowedPathAttrs.has(key), `${asset.file} attr ${key}`).toBe(true);
          if (key === 'd') continue;
          expect(key).not.toBe('fill');
          if (key === 'fill-rule' || key === 'clip-rule') {
            expect(['evenodd', 'nonzero']).toContain(value);
          } else {
            expect(value).toMatch(/^(0?(\.\d+)?|1(\.0+)?)$/);
          }
        }
      }
    }

    const evenOddFiles = [
      'qwen.svg',
      'zhipu.svg',
      'moonshot.svg',
      'xiaomi-mimo.svg',
      'tencentcloud.svg',
      'volcengine.svg',
      'stepfun.svg',
      'siliconflow.svg',
      'opencode.svg',
      'lm-studio.svg',
      'xai.svg',
    ];
    for (const file of evenOddFiles) {
      const text = readFileSync(resolve(ASSET_DIR, file), 'utf8');
      const paths = Array.from(text.matchAll(/<path\b([^>]*)\/>/g));
      expect(paths.length).toBeGreaterThan(0);
      for (const pathMatch of paths) {
        expect(pathMatch[1], `${file} preserves root fill-rule`).toContain('fill-rule="evenodd"');
      }
    }
  });

  it('keeps THIRD-PARTY-NOTICES.md consistent with every shipped mark and license', () => {
    const notices = readFileSync(NOTICES_PATH, 'utf8');
    for (const asset of EXPECTED_ASSETS) {
      expect(notices).toContain(
        `| \`${asset.file}\` | \`${asset.slug}\` / \`${asset.variant}\` | ${asset.license} |`,
      );
      expect(notices).toContain(
        `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/${asset.slug}/${asset.variant}.svg`,
      );
    }
    expect(notices).toMatch(/all trademarks and brand names remain the property/i);
    expect(notices).toMatch(/no CDN or runtime network fetch/i);
  });
});
