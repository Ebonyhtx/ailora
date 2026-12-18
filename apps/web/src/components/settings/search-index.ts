import type { LocaleCode } from '../../lib/types.js';
import {
  SETTINGS_SEARCH_INDEX,
  type SettingsSearchEntry,
  type SettingsTabId,
} from '../../lib/copy/settings-search.js';

export { SETTINGS_SEARCH_INDEX };
export type { SettingsSearchEntry, SettingsTabId };

export function filterSettingsTabs(
  query: string,
  locale: LocaleCode,
): {
  readonly matchedTabs: ReadonlySet<SettingsTabId>;
  readonly matchedEntries: readonly SettingsSearchEntry[];
} {
  const q = query.trim().toLowerCase();
  if (!q) {
    return {
      matchedTabs: new Set<SettingsTabId>([
        'appearance',
        'models',
        'memory',
        'security',
        'usage',
        'plugins',
        'devices',
      ]),
      matchedEntries: [],
    };
  }
  const matched = SETTINGS_SEARCH_INDEX.filter((entry) => {
    const label = (entry.labels[locale] ?? entry.labels['zh-CN'] ?? '').toLowerCase();
    return label.includes(q) || entry.keywords.some((k) => k.toLowerCase().includes(q));
  });
  return {
    matchedTabs: new Set(matched.map((m) => m.tab)),
    matchedEntries: matched,
  };
}
