import { getCopy } from './i18n.js';
import type { LocaleCode } from './types.js';

/**
 * Single capability/approval label mapping shared by chat approval slips and Settings
 * authorization rows. Copy lives in the common copy domain (ZH/EN typed parity).
 */
export function capabilityLabel(
  connector: string,
  useCase: string | undefined,
  locale: LocaleCode,
): string {
  const common = getCopy(locale).common;
  const byUseCase = useCase ? common.capabilityUseCases[useCase] : undefined;
  if (byUseCase) return byUseCase;
  const key = `${connector} ${useCase ?? ''}`.toLowerCase();
  if (key.includes('payment') || key.includes('purchase')) return common.capabilityPayment;
  if (key.includes('delete') || key.includes('destroy') || key.includes('trash')) {
    return common.capabilityDelete;
  }
  if (key.includes('email') || key.includes('send') || key.includes('message')) {
    return common.capabilityMessage;
  }
  if (key.includes('browser')) return common.capabilityBrowser;
  if (key.includes('search')) return common.capabilitySearch;
  if (key.includes('fetch') || key.includes('http') || key.includes('web')) {
    return common.capabilityFetch;
  }
  if (key.includes('mcp')) return common.capabilityMcp;
  if (key.includes('github')) return 'GitHub';
  if (key.includes('sandbox') || key.includes('shell')) {
    return common.capabilitySandbox;
  }
  const byConnector = common.capabilityConnectors[connector.toLowerCase()];
  if (byConnector) return byConnector;
  return common.capabilityFallback;
}
