import { ApiRequestError } from './api.js';
import { getCopy } from './i18n.js';
import type { ErrorsCopy } from './copy/errors.js';
import type { LocaleCode } from './types.js';

function localizeProviderMessage(raw: string, errors: ErrorsCopy): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (
    /authentication fail|invalid api[_\s-]?key|api[_\s-]?key.*(?:invalid|expired)|invalid x-api-key|incorrect api key|authentication_error|unauthorized|\b401\b/i.test(
      text,
    )
  ) {
    return errors.providerAuth;
  }
  if (
    /insufficient[_\s-]?balance|insufficient[_\s-]?quota|payment required|billing|余额不足|欠费/i.test(
      text,
    )
  ) {
    return errors.providerBalance;
  }
  if (/rate[_\s-]?limit|too many requests|overloaded|\b(429|503|529)\b/i.test(text)) {
    return errors.providerRateLimit;
  }
  if (
    /invalid model|model.*not.*found|model_not_found|unsupported model|does not exist|unknown model|invalid.*endpoint/i.test(
      text,
    )
  ) {
    return errors.providerInvalidModel;
  }
  if (/timeout|timed out|aborted|\b(408|504)\b/i.test(text)) {
    return errors.providerTimeout;
  }
  if (
    /failed to fetch|networkerror|load failed|network request|econnrefused|econnreset|econnaborted|epipe|etimedout|enotfound|eai_again|fetch failed|socket hang up|connection error|connection reset|connection refused|connection closed/i.test(
      text,
    )
  ) {
    return errors.providerNetwork;
  }
  return null;
}

export function formatLocalizedError(err: unknown, locale: LocaleCode): string {
  const errors = getCopy(locale).errors;
  if (err instanceof ApiRequestError) {
    const codeMsg = errors.codeMessages[err.code];
    if (codeMsg) return codeMsg;
    if (err.status === 0) {
      return errors.codeMessages['ERR_NETWORK'] ?? errors.actionFailedInline;
    }
    if (err.status === 401) {
      return errors.codeMessages['ERR_UNAUTHORIZED'] ?? errors.actionFailedInline;
    }
    if (err.status === 403) {
      return errors.codeMessages['ERR_FORBIDDEN'] ?? errors.actionFailedInline;
    }
    if (err.status === 404) {
      return errors.codeMessages['ERR_NOT_FOUND'] ?? errors.actionFailedInline;
    }
    if (err.status === 429) {
      return errors.codeMessages['ERR_RATE_LIMIT'] ?? errors.actionFailedInline;
    }
    if (err.status >= 500) {
      return errors.serverError;
    }
    if (errors.rawMessagePolicy === 'nonempty' && err.message.trim()) {
      return err.message.trim();
    }
    if (errors.rawMessagePolicy === 'han-only' && /\p{Script=Han}/u.test(err.message)) {
      return err.message;
    }
    return errors.actionFailedInline;
  }

  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const providerMsg = localizeProviderMessage(raw, errors);
  if (providerMsg) return providerMsg;
  if (errors.rawMessagePolicy === 'nonempty' && raw.trim()) {
    return raw.trim();
  }
  if (errors.rawMessagePolicy === 'han-only' && /\p{Script=Han}/u.test(raw)) {
    return raw;
  }
  return errors.actionFailedRetry;
}
