import { describe, expect, it } from 'vitest';
import {
  getCopy,
  localizeApiProtocol,
  localizeCatalogPricingNote,
  localizeProviderKind,
} from '../lib/i18n.js';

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
});
