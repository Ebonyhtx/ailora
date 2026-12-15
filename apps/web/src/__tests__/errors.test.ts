import { describe, expect, it } from 'vitest';
import { formatLocalizedError } from '../lib/errors.js';

describe('formatLocalizedError provider messages', () => {
  it('maps upstream authentication failures to an actionable key message', () => {
    const raw =
      'Authentication Fails, Your api key: ****d6dc is invalid (request_id: cdea53b8-acdc-4d46-880d-c0f96527a1a3)';
    expect(formatLocalizedError(raw, 'zh-CN')).toBe('模型密钥验证未通过，请检查密钥是否填写正确');
    expect(formatLocalizedError(raw, 'en-US')).toBe(
      'Model API key verification failed. Please check the key and try again.',
    );
  });

  it('maps insufficient balance and quota errors', () => {
    expect(formatLocalizedError('Error: Insufficient Balance', 'zh-CN')).toBe(
      '模型账户余额不足或额度已用尽，请检查服务商账户',
    );
    expect(formatLocalizedError('402 Payment Required', 'en-US')).toBe(
      'The model account has insufficient balance or quota.',
    );
  });

  it('maps rate limits, invalid models, timeouts and network failures', () => {
    expect(formatLocalizedError('429 Too Many Requests', 'zh-CN')).toBe(
      '模型请求过于频繁或服务繁忙，请稍后再试',
    );
    expect(formatLocalizedError('model_not_found: unknown model deepseek-x', 'zh-CN')).toBe(
      '模型名称或接口地址无效，请检查配置',
    );
    expect(formatLocalizedError('Request timed out', 'zh-CN')).toBe('模型响应超时，请稍后再试');
    expect(formatLocalizedError('TypeError: fetch failed', 'zh-CN')).toBe(
      '连接暂时不稳定，请稍后再试',
    );
    expect(formatLocalizedError('Connection error.', 'zh-CN')).toBe('连接暂时不稳定，请稍后再试');
    expect(formatLocalizedError('read ECONNRESET', 'en-US')).toBe(
      'Network connection interrupted. Please try again.',
    );
  });

  it('keeps Chinese error text and still falls back for unknown English errors', () => {
    expect(formatLocalizedError('模型响应格式异常', 'zh-CN')).toBe('模型响应格式异常');
    expect(formatLocalizedError('some unexpected upstream text', 'zh-CN')).toBe(
      '操作未能完成，请稍后再试',
    );
  });
});
