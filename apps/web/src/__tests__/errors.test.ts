import { describe, expect, it } from 'vitest';
import { ApiRequestError } from '../lib/api.js';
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

  it('localizes canonical ERR_AUTH_* pairing and session codes in ZH and EN', () => {
    const expiredErr = new ApiRequestError(
      'ERR_AUTH_INVITE_INVALID',
      'Pairing invite has expired',
      400,
    );
    expect(formatLocalizedError(expiredErr, 'zh-CN')).toContain('配对链接已过期');
    expect(formatLocalizedError(expiredErr, 'en-US')).toContain('expired');

    const revokedErr = new ApiRequestError(
      'ERR_AUTH_INVITE_REVOKED',
      'Pairing invite is redeemed',
      400,
    );
    expect(formatLocalizedError(revokedErr, 'zh-CN')).toContain('已被使用');
    expect(formatLocalizedError(revokedErr, 'en-US')).toContain('already used');

    const rateErr = new ApiRequestError('ERR_AUTH_RATE_LIMITED', 'Too many attempts', 429);
    expect(formatLocalizedError(rateErr, 'zh-CN')).toContain('过于频繁');
    expect(formatLocalizedError(rateErr, 'en-US')).toContain('Too many pairing attempts');

    const originErr = new ApiRequestError('ERR_AUTH_ORIGIN_MISMATCH', 'Origin mismatch', 403);
    expect(formatLocalizedError(originErr, 'zh-CN')).toContain('未获授权');
    expect(formatLocalizedError(originErr, 'en-US')).toContain('not authorized');

    const unauthErr = new ApiRequestError('ERR_AUTH_UNAUTHENTICATED', 'Session expired', 401);
    expect(formatLocalizedError(unauthErr, 'zh-CN')).toContain('会话已过期');
    expect(formatLocalizedError(unauthErr, 'en-US')).toContain('Session expired');

    const forbiddenErr = new ApiRequestError('ERR_AUTH_FORBIDDEN', 'Forbidden', 403);
    expect(formatLocalizedError(forbiddenErr, 'zh-CN')).toContain('权限');
    expect(formatLocalizedError(forbiddenErr, 'en-US')).toContain('Permission denied');
  });
});
