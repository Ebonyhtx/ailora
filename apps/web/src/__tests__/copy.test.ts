import { describe, expect, it } from 'vitest';
import { ApiRequestError } from '../lib/api.js';
import { capabilityLabel } from '../lib/capability-labels.js';
import { MODELS_EN } from '../lib/copy/models.js';
import { SETTINGS_EN } from '../lib/copy/settings.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { formatLocalizedError } from '../lib/errors.js';
import {
  formatCommitmentCadence,
  formatCommitmentNextRun,
  formatCronHuman,
  getCopy,
  localizeApiProtocol,
  localizeCatalogPricingNote,
  localizeProviderKind,
} from '../lib/i18n.js';

function collectStrings(value: unknown, path: string, out: Array<[string, string]>): void {
  if (typeof value === 'string') {
    out.push([path, value]);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectStrings(item, `${path}[${index}]`, out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      collectStrings(child, path ? `${path}.${key}` : key, out);
    }
  }
}

describe('W3 localized model metadata', () => {
  const zh = getCopy('zh-CN');
  const en = getCopy('en-US');

  it('localizes protocol and provider kind labels through CopyBundle', () => {
    expect(localizeApiProtocol('anthropic_messages', zh)).toBe('Anthropic Messages 接口');
    expect(localizeApiProtocol('openai_responses', en)).toBe('OpenAI Responses');
    expect(localizeApiProtocol('google_genai', zh)).toBe('Google Gemini 接口');
    expect(localizeProviderKind('openai_compatible', zh)).toBe('兼容提供方');
    expect(localizeProviderKind('openai_compatible', en)).toBe('Compatible provider');
    expect(localizeProviderKind('anthropic', zh)).toBe('Anthropic');
  });

  it('translates catalog pricing notes without dropping facts or leaving English fragments', () => {
    const cacheWrite = localizeCatalogPricingNote('5m cache write $10; 1h write $16.', 'zh-CN', zh);
    expect(cacheWrite).toBe('5 分钟缓存写入 $10；1 小时缓存写入 $16。');
    expect(cacheWrite).not.toMatch(/write/i);

    const cacheRead = localizeCatalogPricingNote('Cache read $1.00; 1h write $20.', 'zh-CN', zh);
    expect(cacheRead).toBe('缓存读取 $1.00；1 小时缓存写入 $20。');

    const offPeak = localizeCatalogPricingNote(
      'Base rates are off-peak; peak is 2x (Chinese public holidays are off-peak).',
      'zh-CN',
      zh,
    );
    expect(offPeak).toContain('非高峰');
    expect(offPeak).toContain('2 倍');

    const longContext = localizeCatalogPricingNote(
      'Short-context list price; >272K input bills the whole request at the higher tier.',
      'zh-CN',
      zh,
    );
    expect(longContext).toContain('272K');
    expect(longContext).toContain('更高档');

    const deprecated = localizeCatalogPricingNote(
      'Deprecated; 400K context, Responses API only.',
      'zh-CN',
      zh,
    );
    expect(deprecated).toContain('已弃用');
    expect(deprecated).toContain('400K');

    expect(localizeCatalogPricingNote('Some unknown note.', 'zh-CN', zh)).toBe(
      zh.pricingNoteFallback,
    );
    expect(localizeCatalogPricingNote('5m cache write $10; 1h write $16.', 'en-US', en)).toBe(
      '5m cache write $10; 1h write $16.',
    );
  });

  it('formats cron cadence and next-run copy through the shared copy domain', () => {
    expect(formatCronHuman('0 9 * * *', 'zh-CN')).toBe('每日 09:00');
    expect(formatCronHuman('0 9 * * *', 'en-US')).toBe('Daily 09:00');
    expect(formatCronHuman('0 9 * * 1', 'zh-CN')).toBe('每周一 09:00');
    expect(formatCronHuman('0 9 * * 1', 'en-US')).toBe('Weekly 09:00');
    expect(formatCommitmentCadence('@weekly', 'zh-CN')).toBe('每周一');
    expect(formatCommitmentCadence('@weekly', 'en-US')).toBe('Every Mon');
    expect(formatCommitmentCadence('*/15 * * * *', 'zh-CN')).toBe('每 15 分钟');
    expect(formatCommitmentCadence('*/15 * * * *', 'en-US')).toBe('Every 15m');
    expect(formatCommitmentNextRun('2026-12-19T09:00:00Z', false, 'en-US', 'UTC')).toBe('Paused');
    expect(formatCommitmentNextRun('2026-12-19T09:00:00Z', false, 'zh-CN', 'UTC')).toBe('已暂停');
  });

  it('localizes API/model errors and capability labels in both locales', () => {
    const network = new ApiRequestError('ERR_NETWORK', 'raw', 0);
    expect(formatLocalizedError(network, 'en-US')).toBe(
      'Network connection interrupted. Please try again.',
    );
    expect(formatLocalizedError(network, 'zh-CN')).toBe('连接暂时不稳定，请稍后再试');
    expect(formatLocalizedError(new ApiRequestError('ERR_UNKNOWN', 'raw', 403), 'en-US')).toBe(
      'Permission denied for this action.',
    );
    expect(formatLocalizedError(new ApiRequestError('ERR_UNKNOWN', 'raw', 500), 'zh-CN')).toBe(
      '服务遇到一点小状况，请稍后再试',
    );
    expect(formatLocalizedError(new Error('insufficient_balance'), 'en-US')).toBe(
      'The model account has insufficient balance or quota.',
    );
    expect(formatLocalizedError(new Error('insufficient_balance'), 'zh-CN')).toBe(
      '模型账户余额不足或额度已用尽，请检查服务商账户',
    );
    expect(formatLocalizedError(new Error('invalid model'), 'en-US')).toBe(
      'Invalid model name or endpoint. Check the configuration.',
    );
    expect(capabilityLabel('http', 'worker_web_fetch', 'en-US')).toBe('Web reading');
    expect(capabilityLabel('http', 'worker_web_fetch', 'zh-CN')).toBe('读取网页');
    expect(capabilityLabel('browser', 'browser_payment', 'en-US')).toBe('Browser payment');
  });

  it('formats upload dates with localized month names', () => {
    expect(zh.common.uploadDateMonth).toBe('short');
    expect(en.common.uploadDateMonth).toBe('short');
    const sample = new Date('2026-12-19T12:00:00Z');
    const zhDate = new Intl.DateTimeFormat('zh-CN', {
      month: zh.common.uploadDateMonth,
      day: 'numeric',
      timeZone: 'UTC',
    }).format(sample);
    const enDate = new Intl.DateTimeFormat('en-US', {
      month: en.common.uploadDateMonth,
      day: 'numeric',
      timeZone: 'UTC',
    }).format(sample);
    expect(zhDate).toContain('月');
    expect(zhDate).toContain('日');
    expect(enDate).toMatch(/^Dec \d{1,2}$/);
  });

  it('keeps ZH and EN copy maps at identical recursive keys', () => {
    const keyPaths = (value: unknown, path = ''): string[] => {
      if (Array.isArray(value)) {
        return value.flatMap((item, index) => keyPaths(item, `${path}[${index}]`));
      }
      if (value && typeof value === 'object') {
        return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
          keyPaths(child, path ? `${path}.${key}` : key),
        );
      }
      return [path];
    };
    // `catalogPricingNotes` is keyed by external English source notes; EN intentionally returns
    // the source note directly, so only the fixed copy dictionaries require ZH/EN key parity.
    const isSourceKeyedMap = (key: string) =>
      key === 'catalogPricingNotes' || key.startsWith('catalogPricingNotes.');
    const zhKeys = new Set(
      keyPaths(getSettingsCopy('zh-CN')).filter((key) => !isSourceKeyedMap(key)),
    );
    const enKeys = new Set(
      keyPaths(getSettingsCopy('en-US')).filter((key) => !isSourceKeyedMap(key)),
    );
    const missingInEn = [...zhKeys].filter((key) => !enKeys.has(key)).sort();
    const extraInEn = [...enKeys].filter((key) => !zhKeys.has(key)).sort();
    expect({ missingInEn, extraInEn }).toEqual({ missingInEn: [], extraInEn: [] });
  });

  it('keeps English copy prefix punctuation ASCII and locale-aware', () => {
    expect(zh.chat.toolsPrefix).toBe('工具：');
    expect(zh.chat.sitesPrefix).toBe('站点：');
    expect(en.chat.toolsPrefix).toBe('Tools: ');
    expect(en.chat.sitesPrefix).toBe('Sites: ');

    const enEntries: Array<[string, string]> = [];
    const collectRendered = (value: unknown, path: string): void => {
      if (typeof value === 'string') {
        enEntries.push([path, value]);
        return;
      }
      if (typeof value === 'function') {
        const rendered = (value as (...args: string[]) => unknown)(
          'Sample',
          'Sample',
          'Sample',
          'Sample',
        );
        if (typeof rendered === 'string') enEntries.push([path, rendered]);
        return;
      }
      if (Array.isArray(value)) {
        value.forEach((item, index) => collectRendered(item, `${path}[${index}]`));
        return;
      }
      if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
          collectRendered(child, path ? `${path}.${key}` : key);
        }
      }
    };
    collectRendered(en, 'copy');
    collectRendered(getSettingsCopy('en-US'), 'settings');
    const fullWidthPunctuation = enEntries.filter(([, value]) =>
      /[\u3000-\u303f\uff00-\uffef]/.test(value),
    );
    expect(fullWidthPunctuation).toEqual([]);
  });

  it('keeps English domain copy free of Chinese text', () => {
    const entries: Array<[string, string]> = [];
    for (const domain of [
      'common',
      'errors',
      'chat',
      'collection',
      'watch',
      'footprint',
    ] as const) {
      collectStrings(en[domain], domain, entries);
    }
    collectStrings(SETTINGS_EN, 'settings', entries);
    collectStrings(MODELS_EN, 'models', entries);
    // Intentional: the seal glyph and the native language name ("中文") in the language picker.
    const intentionalChinese = new Set([
      'settings.shell.seal',
      'settings.appearance.localeLabels.zh-CN',
    ]);
    const chinese = entries.filter(
      ([path, value]) =>
        !intentionalChinese.has(path) && /[\u3400-\u9fff\uf900-\ufaff]/.test(value),
    );
    expect(chinese).toEqual([]);
  });
});
