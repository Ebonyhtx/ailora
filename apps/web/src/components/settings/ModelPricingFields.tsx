import { lookupModelPrice } from '@ailora/model-option-map';
import { localizeCatalogPricingNote, type CopyBundle } from '../../lib/i18n.js';
import type { LocaleCode } from '../../lib/types.js';
export interface ModelPricingFieldsProps {
  readonly isEn: boolean;
  readonly locale: LocaleCode;
  readonly copy: CopyBundle;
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
  isEn,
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
    `$${new Intl.NumberFormat(isEn ? 'en-US' : 'zh-CN', { maximumFractionDigits: 4 }).format(value)}`;
  return (
    <section className="model-edit-price" aria-label={isEn ? 'Price estimate' : '价格估算'}>
      <div className="model-edit-price-head">
        <div>
          <div className="model-edit-eyebrow">{isEn ? 'Pricing' : '计费'}</div>
          <h4 className="model-edit-title">{isEn ? 'Price estimate' : '价格估算'}</h4>
        </div>
        <div className="model-edit-price-tags">
          <span className="model-edit-price-unit">USD / 1M tokens</span>
          <span className="model-edit-price-badge" data-status={officialPrice?.status ?? 'unknown'}>
            {hasCustomOverride
              ? isEn
                ? 'Custom override'
                : '自定义覆盖'
              : !officialPrice
                ? isEn
                  ? 'Awaiting model ID'
                  : '待填写模型 ID'
                : officialPrice.status === 'free'
                  ? isEn
                    ? 'Local · free'
                    : '本地 · 免费'
                  : officialPrice.status === 'priced'
                    ? isEn
                      ? 'Official reference'
                      : '官方参考'
                    : isEn
                      ? 'Not catalogued'
                      : '未收录'}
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
                  label: isEn ? 'Input' : '输入',
                  value: officialPrice.inputPer1M,
                },
                {
                  key: 'output',
                  label: isEn ? 'Output' : '输出',
                  value: officialPrice.outputPer1M,
                },
                {
                  key: 'cacheRead',
                  label: isEn ? 'Cache read' : '缓存读取',
                  value: officialPrice.cacheReadPer1M,
                },
                {
                  key: 'cacheWrite',
                  label: isEn ? 'Cache write' : '缓存写入',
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
            {officialPrice.stale ? (isEn ? ' · latest known price' : ' · 最近已知价格') : ''}
            {officialPrice.note
              ? ` · ${localizeCatalogPricingNote(officialPrice.note, locale, copy)}`
              : ''}
          </div>
        </>
      ) : (
        <p className="model-edit-price-note">
          {!officialPrice
            ? isEn
              ? 'Enter a model ID to match the built-in public reference price.'
              : '填入模型 ID 后会自动匹配内置公开参考价。'
            : officialPrice.status === 'free'
              ? isEn
                ? 'Runs locally — no provider token billing.'
                : '本地运行模型，不产生云端调用费用。'
              : isEn
                ? 'Not in the built-in list yet. Leave overrides blank and usage stays unpriced.'
                : '内置清单尚未收录该型号；不填自定义价时，用量会标为未定价。'}
        </p>
      )}

      <div className="model-edit-price-divider" />
      <div className="model-edit-override-head">
        <span className="model-edit-label">
          {isEn ? 'Custom rates (optional)' : '自定义价格（可选）'}
        </span>
        <span className="model-edit-hint">
          {officialPrice?.status === 'priced'
            ? isEn
              ? 'Blank follows official reference'
              : '留空沿用官方参考价'
            : isEn
              ? 'Leave blank to keep unpriced'
              : '留空则保持未定价'}
        </span>
      </div>
      <div className="model-edit-price-fields">
        {(
          [
            {
              key: 'input',
              label: isEn ? 'Input' : '输入',
              value: inputCostDraft,
              set: setInputCostDraft,
              placeholder:
                officialPrice?.status === 'priced' ? String(officialPrice.inputPer1M ?? '') : '0',
              ariaLabel: isEn ? 'Custom input price per million tokens' : '自定义输入价格',
            },
            {
              key: 'output',
              label: isEn ? 'Output' : '输出',
              value: outputCostDraft,
              set: setOutputCostDraft,
              placeholder:
                officialPrice?.status === 'priced' ? String(officialPrice.outputPer1M ?? '') : '0',
              ariaLabel: isEn ? 'Custom output price per million tokens' : '自定义输出价格',
            },
            {
              key: 'cacheRead',
              label: isEn ? 'Cache read' : '缓存读取',
              value: cacheReadCostDraft,
              set: setCacheReadCostDraft,
              placeholder:
                officialPrice?.status === 'priced' && officialPrice.cacheReadPer1M !== undefined
                  ? String(officialPrice.cacheReadPer1M)
                  : '—',
              ariaLabel: isEn ? 'Custom cache read price per million tokens' : '自定义缓存读取价格',
            },
            {
              key: 'cacheWrite',
              label: isEn ? 'Cache write' : '缓存写入',
              value: cacheWriteCostDraft,
              set: setCacheWriteCostDraft,
              placeholder:
                officialPrice?.status === 'priced' && officialPrice.cacheWritePer1M !== undefined
                  ? String(officialPrice.cacheWritePer1M)
                  : '—',
              ariaLabel: isEn
                ? 'Custom cache write price per million tokens'
                : '自定义缓存写入价格',
            },
          ] as const
        ).map((field) => (
          <label key={field.key} className="model-edit-price-field">
            <span>
              {field.label}
              <em>$ / 1M</em>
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
          ? isEn
            ? 'Entered rates override the built-in reference for usage estimates.'
            : '填写后，用量估算按自定义价格计算；未填项目继续沿用参考价。'
          : isEn
            ? 'Entered rates are used for usage estimates; blank items stay unpriced.'
            : '填写后，用量估算按自定义价格计算；未填写的项目仍会标为未定价。'}
      </p>
    </section>
  );
}
