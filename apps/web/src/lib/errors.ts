import { ApiRequestError } from './api.js';
import type { LocaleCode } from './types.js';

const CODE_MESSAGES_ZH: Record<string, string> = {
  ERR_NETWORK: '连接暂时不稳定，请稍后再试',
  ERR_VALIDATION: '请检查填写的内容格式是否完整准确',
  ERR_UNAUTHORIZED: '会话已过期，请重新配对登录',
  ERR_FORBIDDEN: '当前没有这项操作的权限',
  ERR_NOT_FOUND: '没找到对应记录，可能已被清理或需要刷新页面',
  ERR_CONFLICT: '这条记录已存在，换个名称试试',
  ERR_RATE_LIMIT: '请求有些频繁，请稍等片刻再试',
  ERR_LLM_AUTH: '模型密钥验证未通过，请检查填写是否有误',
  ERR_LLM_RATE_LIMIT: '模型请求过于频繁，请稍后再试',
  ERR_LLM_UNCONFIGURED: '还没有配置可用的大模型',
  ERR_LLM_INVALID: '模型配置参数有误，请检查地址与模型名称',
  ERR_LLM_TIMEOUT: '模型响应超时，请稍后再试',
  ERR_VAULT_LOCKED: '安全箱暂未解锁，请先检查配置状态',
};

const CODE_MESSAGES_EN: Record<string, string> = {
  ERR_NETWORK: 'Network connection interrupted. Please try again.',
  ERR_VALIDATION: 'Please check the entered fields and try again.',
  ERR_UNAUTHORIZED: 'Session expired. Please pair again.',
  ERR_FORBIDDEN: 'Permission denied for this action.',
  ERR_NOT_FOUND: 'Requested item was not found or was already removed.',
  ERR_CONFLICT: 'This entry already exists.',
  ERR_RATE_LIMIT: 'Too many requests. Please wait a moment.',
  ERR_LLM_AUTH: 'Model API key verification failed.',
  ERR_LLM_RATE_LIMIT: 'Model rate limit reached. Please retry shortly.',
  ERR_LLM_UNCONFIGURED: 'No active language model is configured yet.',
  ERR_LLM_INVALID: 'Invalid model endpoint or model identifier.',
  ERR_LLM_TIMEOUT: 'Model request timed out.',
  ERR_VAULT_LOCKED: 'Credential vault is currently locked.',
};

export function formatLocalizedError(err: unknown, locale: LocaleCode): string {
  const isEn = locale === 'en-US';
  if (err instanceof ApiRequestError) {
    const codeMsg = (isEn ? CODE_MESSAGES_EN : CODE_MESSAGES_ZH)[err.code];
    if (codeMsg) return codeMsg;
    if (err.status === 0) {
      return isEn
        ? 'Network connection interrupted. Please try again.'
        : '连接暂时不稳定，请稍后再试';
    }
    if (err.status === 401) {
      return isEn ? CODE_MESSAGES_EN['ERR_UNAUTHORIZED']! : CODE_MESSAGES_ZH['ERR_UNAUTHORIZED']!;
    }
    if (err.status === 403) {
      return isEn ? CODE_MESSAGES_EN['ERR_FORBIDDEN']! : CODE_MESSAGES_ZH['ERR_FORBIDDEN']!;
    }
    if (err.status === 404) {
      return isEn ? CODE_MESSAGES_EN['ERR_NOT_FOUND']! : CODE_MESSAGES_ZH['ERR_NOT_FOUND']!;
    }
    if (err.status === 429) {
      return isEn ? CODE_MESSAGES_EN['ERR_RATE_LIMIT']! : CODE_MESSAGES_ZH['ERR_RATE_LIMIT']!;
    }
    if (err.status >= 500) {
      return isEn
        ? 'The server ran into a temporary issue. Please try again.'
        : '服务遇到一点小状况，请稍后再试';
    }
    if (!isEn && /\p{Script=Han}/u.test(err.message)) {
      return err.message;
    }
    if (isEn && err.message.trim()) {
      return err.message.trim();
    }
    return isEn
      ? 'Action could not be completed. Please try again.'
      : '操作未能完成，请检查填写内容后再试';
  }

  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (/failed to fetch|networkerror|load failed|network request/i.test(raw)) {
    return isEn
      ? 'Network connection interrupted. Please try again.'
      : '连接暂时不稳定，请稍后再试';
  }
  if (!isEn && /\p{Script=Han}/u.test(raw)) {
    return raw;
  }
  if (isEn && raw.trim()) {
    return raw.trim();
  }
  return isEn ? 'Action could not be completed. Please try again.' : '操作未能完成，请稍后再试';
}
