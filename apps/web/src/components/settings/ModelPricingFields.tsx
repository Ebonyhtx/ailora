import { lookupModelPrice } from '@ailora/model-option-map';
import { localizeCatalogPricingNote } from '../../lib/i18n.js';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import type { LocaleCode } from '../../lib/types.js';
export interface ModelPricingFieldsProps {
  readonly locale: LocaleCode;
  readonly copy: SettingsCopyBundle;
  readonly officialPrice: ReturnType<typeof lookupModelPrice> | null | undefined;
  readonly hasCustomOverride: boolean;
  readonly inputCostDraft: string;
  readonly setInputCostDraft: (value: string) => void;
  readonly outputCostDraft: string;
  readonly setOutputCostDraft: (value: string) => void;
  readonly cacheReadCostDraft: string;
  readonly setCacheReadCostDraft: (value: string) => void;
  readonly cacheWriteCostDraft: string;
  readonly setCacheWriteCostDraft: (value: string) => void;
}

export function ModelPricingFields({
  locale,
  copy,
  officialPrice,
  hasCustomOverride,
  inputCostDraft,
  setInputCostDraft,
  outputCostDraft,
  setOutputCostDraft,
  cacheReadCostDraft,
  setCacheReadCostDraft,
  cacheWriteCostDraft,
  setCacheWriteCostDraft,
}: ModelPricingFieldsProps) {
  const formatUsd = (value: number) =>
    `$${new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(value)}`;
  return (
    <section className="model-edit-price" aria-label={copy.models.pricingTitle}>
      <div className="model-edit-price-head">
        <div>
          <div className="model-edit-eyebrow">{copy.models.pricingEyebrow}</div>
          <h4 className="model-edit-title">{copy.models.pricingTitle}</h4>
        </div>
        <div className="model-edit-price-tags">
          <span className="model-edit-price-unit">{copy.models.pricingUnit}</span>
          <span className="model-edit-price-badge" data-status={officialPrice?.status ?? 'unknown'}>
            {hasCustomOverride
              ? copy.models.pricingBadgeCustomOverride
              : !officialPrice
                ? copy.models.pricingBadgeAwaitingModelId
                : officialPrice.status === 'free'
                  ? copy.models.pricingBadgeLocalFree
                  : officialPrice.status === 'priced'
                    ? copy.models.pricingBadgeOfficialReference
                    : copy.models.pricingBadgeNotCatalogued}
          </span>
        </div>
      </div>

      {officialPrice?.status === 'priced' ? (
        <>
          <div className="model-edit-price-metrics">
            {(
              [
                {
                  key: 'input',
                  label: copy.models.priceMetricInput,
                  value: officialPrice.inputPer1M,
                },
                {
                  key: 'output',
                  label: copy.models.priceMetricOutput,
                  value: officialPrice.outputPer1M,
                },
                {
                  key: 'cacheRead',
                  label: copy.models.priceMetricCacheRead,
                  value: officialPrice.cacheReadPer1M,
                },
                {
                  key: 'cacheWrite',
                  label: copy.models.priceMetricCacheWrite,
                  value: officialPrice.cacheWritePer1M,
                },
              ] as const
            ).map((metric) => (
              <div key={metric.key} className="model-edit-price-metric">
                <span className="model-edit-price-metric-label">{metric.label}</span>
                <strong>{metric.value === undefined ? '—' : formatUsd(metric.value)}</strong>
              </div>
            ))}
          </div>
          <div className="model-edit-price-meta">
            {officialPrice.providerLabel ?? officialPrice.providerId}
            {officialPrice.checkedAt ? ` · ${officialPrice.checkedAt}` : ''}
            {officialPrice.stale ? copy.models.pricingStaleSuffix : ''}
            {officialPrice.note
              ? ` · ${localizeCatalogPricingNote(officialPrice.note, locale, copy)}`
              : ''}
          </div>
        </>
      ) : (
        <p className="model-edit-price-note">
          {!officialPrice
            ? copy.models.pricingNoteEnterModelId
            : officialPrice.status === 'free'
              ? copy.models.pricingNoteLocalFree
              : copy.models.pricingNoteNotCatalogued}
        </p>
      )}

      <div className="model-edit-price-divider" />
      <div className="model-edit-override-head">
        <span className="model-edit-label">{copy.models.customRates}</span>
        <span className="model-edit-hint">
          {officialPrice?.status === 'priced'
            ? copy.models.pricingHintFollowOfficial
            : copy.models.pricingHintKeepUnpriced}
        </span>
      </div>
      <div className="model-edit-price-fields">
        {(
          [
            {
              key: 'input',
              label: copy.models.priceMetricInput,
              value: inputCostDraft,
              set: setInputCostDraft,
              placeholder:
                officialPrice?.status === 'priced' ? String(officialPrice.inputPer1M ?? '') : '0',
              ariaLabel: copy.models.customInputPriceAria,
            },
            {
              key: 'output',
              label: copy.models.priceMetricOutput,
              value: outputCostDraft,
              set: setOutputCostDraft,
              placeholder:
                officialPrice?.status === 'priced' ? String(officialPrice.outputPer1M ?? '') : '0',
              ariaLabel: copy.models.customOutputPriceAria,
            },
            {
              key: 'cacheRead',
              label: copy.models.priceMetricCacheRead,
              value: cacheReadCostDraft,
              set: setCacheReadCostDraft,
              placeholder:
                officialPrice?.status === 'priced' && officialPrice.cacheReadPer1M !== undefined
                  ? String(officialPrice.cacheReadPer1M)
                  : '—',
              ariaLabel: copy.models.customCacheReadPriceAria,
            },
            {
              key: 'cacheWrite',
              label: copy.models.priceMetricCacheWrite,
              value: cacheWriteCostDraft,
              set: setCacheWriteCostDraft,
              placeholder:
                officialPrice?.status === 'priced' && officialPrice.cacheWritePer1M !== undefined
                  ? String(officialPrice.cacheWritePer1M)
                  : '—',
              ariaLabel: copy.models.customCacheWritePriceAria,
            },
          ] as const
        ).map((field) => (
          <label key={field.key} className="model-edit-price-field">
            <span>
              {field.label}
              <em>{copy.models.pricePerMillionUnit}</em>
            </span>
            <input
              type="text"
              inputMode="decimal"
              value={field.value}
              onChange={(e) => field.set(e.target.value)}
              placeholder={field.placeholder}
              aria-label={field.ariaLabel}
              className="ailora-field w-full px-3 py-2 text-xs"
            />
          </label>
        ))}
      </div>
      <p className="model-edit-price-note">
        {officialPrice?.status === 'priced'
          ? copy.models.pricingNoteOverridePriced
          : copy.models.pricingNoteOverrideUnpriced}
      </p>
    </section>
  );
}
