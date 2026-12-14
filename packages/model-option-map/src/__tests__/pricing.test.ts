import { describe, expect, it } from 'vitest';
import {
  MODEL_PRICE_CATALOG,
  PRICING_CATALOG_CHECKED_AT,
  estimateCatalogCostUsd,
  lookupModelPrice,
  normalizeModelKey,
} from '../index.js';

describe('@ailora/model-option-map built-in official pricing catalog', () => {
  it('normalizes provider prefixes, separators, and dated snapshots', () => {
    expect(normalizeModelKey('anthropic/claude-opus-5.5-20260101')).toBe('claude-opus-5-5');
    expect(normalizeModelKey('openai/gpt-5.4')).toBe('gpt-5-4');
    expect(normalizeModelKey('Claude_Sonnet_4_5')).toBe('claude-sonnet-4-5');
    expect(PRICING_CATALOG_CHECKED_AT).toBe('2026-12-15');
    expect(MODEL_PRICE_CATALOG.length).toBeGreaterThan(15);
  });

  it('prices known models with cache reads and output tokens', () => {
    const lookup = lookupModelPrice({ provider: 'openai', model: 'gpt-5.4' });
    expect(lookup.status).toBe('priced');
    expect(lookup.inputPer1M).toBe(2.5);
    expect(lookup.outputPer1M).toBe(15);

    const estimate = estimateCatalogCostUsd({
      provider: 'openai',
      model: 'gpt-5.4',
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 200_000,
      timestamp: '2026-12-15T12:00:00.000Z',
    });
    // >272K input bills the whole request at the long-context tier:
    // 800k uncached * 5 + 200k cached * 0.5 + 100k output * 22.5 = 6.35
    expect(estimate.status).toBe('priced');
    expect(estimate.costUsd).toBeCloseTo(6.35, 5);
  });

  it('selects effective-dated promotional prices and context tiers', () => {
    const promo = lookupModelPrice({
      provider: 'google',
      model: 'gemini-4-carbon',
      timestamp: '2026-11-15T00:00:00.000Z',
    });
    const standard = lookupModelPrice({
      provider: 'google',
      model: 'gemini-4-carbon',
      timestamp: '2026-12-15T00:00:00.000Z',
    });
    expect(promo.inputPer1M).toBe(2);
    expect(standard.inputPer1M).toBe(4);

    const small = lookupModelPrice({
      provider: 'xai',
      model: 'grok-4.7',
      inputTokens: 50_000,
    });
    const large = lookupModelPrice({
      provider: 'xai',
      model: 'grok-4.7',
      inputTokens: 250_000,
    });
    expect(small.inputPer1M).toBe(2);
    expect(large.inputPer1M).toBe(4);
  });

  it('applies DeepSeek peak-hour multipliers and off-peak pricing', () => {
    // Wednesday 02:00 UTC is inside a weekday peak window; Saturday 02:00 UTC is off-peak.
    const peak = lookupModelPrice({
      provider: 'deepseek',
      model: 'deepseek-flash',
      timestamp: '2026-12-16T02:00:00.000Z',
    });
    const offPeak = lookupModelPrice({
      provider: 'deepseek',
      model: 'deepseek-flash',
      timestamp: '2026-12-19T02:00:00.000Z',
    });
    expect(peak.inputPer1M).toBeCloseTo(0.3, 5);
    expect(offPeak.inputPer1M).toBeCloseTo(0.15, 5);
  });

  it('marks local/free providers and returns explicit unknown fallback for unlisted models', () => {
    const local = estimateCatalogCostUsd({
      provider: 'ollama',
      model: 'llama3.2',
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 0,
    });
    expect(local.status).toBe('free');
    expect(local.costUsd).toBe(0);
    expect(local.pricedTokens).toBe(1100);

    const unknown = lookupModelPrice({ provider: 'openai', model: 'mystery-model-9' });
    expect(unknown.status).toBe('unknown');
    const unknownEstimate = estimateCatalogCostUsd({
      provider: 'openai',
      model: 'mystery-model-9',
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
    });
    expect(unknownEstimate.status).toBe('unknown');
    expect(unknownEstimate.costUsd).toBe(0);
    expect(unknownEstimate.pricedTokens).toBe(0);
  });
});
