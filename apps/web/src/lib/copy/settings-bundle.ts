import { getCopy, type CopyBundle } from '../i18n.js';
import type { LocaleCode } from '../types.js';
import { MODELS_EN, MODELS_ZH, type ModelsCopy } from './models.js';
import { SETTINGS_EN, SETTINGS_ZH, type SettingsCopy } from './settings.js';

/**
 * Settings-only copy bundle (lazy-loaded with SettingsDialog) so the large settings/models
 * dictionaries stay out of the initial JS chunk (ADR-0068). Includes the shared base CopyBundle
 * for top-level fields such as cancel/save/empty-state copy.
 */
export interface SettingsCopyBundle extends CopyBundle {
  readonly settings: SettingsCopy;
  readonly models: ModelsCopy;
}

const settingsDomainsByLocale: Readonly<
  Record<LocaleCode, { readonly settings: SettingsCopy; readonly models: ModelsCopy }>
> = {
  'zh-CN': { settings: SETTINGS_ZH, models: MODELS_ZH },
  'en-US': { settings: SETTINGS_EN, models: MODELS_EN },
};

const bundleCache = new Map<LocaleCode, SettingsCopyBundle>();

export function getSettingsCopy(locale: LocaleCode): SettingsCopyBundle {
  const cached = bundleCache.get(locale);
  if (cached) return cached;
  const bundle: SettingsCopyBundle = {
    ...getCopy(locale),
    ...settingsDomainsByLocale[locale],
  };
  bundleCache.set(locale, bundle);
  return bundle;
}

// Convenience re-export so settings UI imports stay within the lazy copy bundle.
export { formatSettingsCopy } from './settings.js';
