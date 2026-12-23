import { useId } from 'react';
import {
  AnimatedMagnifyingGlass as Search,
  AnimatedPlus as Plus,
  AnimatedX as X,
} from '../motion/icons/index.js';

import { ScrollArea } from '../ui/ScrollArea.js';
import { useAiloraDialog } from '../ui/useAiloraDialog.js';
import { ProviderLogo } from '../ProviderLogo.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import type { CatalogTemplateItem, LocaleCode } from '../../lib/types.js';
import { TEMPLATE_GROUPS, getTemplateModels, getTemplateName } from './model-section-helpers.js';
export interface ModelProviderPickerProps {
  readonly open: boolean;
  readonly locale: LocaleCode;
  readonly templates: readonly CatalogTemplateItem[];
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly onAddCustomProvider: () => void;
  readonly onAddTemplate: (tpl: CatalogTemplateItem) => void;
  readonly onClose: () => void;
}

export function ModelProviderPicker({
  open,
  locale,
  templates,
  query,
  onQueryChange,
  onAddCustomProvider,
  onAddTemplate,
  onClose,
}: ModelProviderPickerProps) {
  const copy = getSettingsCopy(locale);
  const pickerHeadingId = useId();
  const {
    ref: pickerDialogRef,
    onCancel: onPickerCancel,
    onClickBackdrop: onPickerBackdrop,
    dialogProps: pickerDialogProps,
  } = useAiloraDialog(open, onClose);
  const normalizedQuery = query.trim().toLowerCase();
  const matchesTemplate = (tpl: CatalogTemplateItem) => {
    if (!normalizedQuery) return true;
    return (
      getTemplateName(tpl).toLowerCase().includes(normalizedQuery) ||
      tpl.id.toLowerCase().includes(normalizedQuery) ||
      getTemplateModels(tpl).some((m) => m.toLowerCase().includes(normalizedQuery))
    );
  };

  return open ? (
    <dialog
      ref={pickerDialogRef}
      aria-labelledby={pickerHeadingId}
      aria-label={copy.models.pickerAria}
      className="ailora-dialog ailora-modal m-auto rounded-3xl p-0 shadow-2xl overflow-hidden"
      style={{
        width: 'min(620px, calc(100vw - 32px))',
        maxHeight: '84dvh',
        background: 'var(--ailora-surface-paper)',
        border: '1px solid var(--ailora-border-strong)',
        color: 'var(--ailora-text-primary)',
      }}
      onCancel={onPickerCancel}
      onClick={onPickerBackdrop}
      {...pickerDialogProps}
    >
      <div className="flex flex-col max-h-[84dvh] min-h-0">
        <div
          className="flex items-center justify-between px-6 py-4 shrink-0"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <h3 id={pickerHeadingId} className="ailora-serif text-base font-semibold m-0">
            {copy.models.pickerHeading}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.models.close}
            className="icon-btn shrink-0"
          >
            <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
          </button>
        </div>

        <div className="px-6 pt-3.5 pb-2 shrink-0 space-y-3">
          <div className="relative">
            <Search
              size={16}
              aria-hidden="true"
              className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--ailora-text-muted)' }}
            />
            <input
              type="search"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder={copy.models.pickerSearchPlaceholder}
              aria-label={copy.models.pickerSearchAria}
              className="ailora-field w-full pl-9 pr-3 py-2 text-xs"
            />
          </div>

          {/* Peer-level Custom Provider Entry */}
          <button
            type="button"
            onClick={onAddCustomProvider}
            className="w-full rounded-2xl px-4 py-3 text-left border cursor-pointer flex items-center justify-between gap-3"
            style={{
              borderColor: 'var(--ailora-border-strong)',
              background: 'var(--ailora-surface-elevated)',
              color: 'var(--ailora-text-primary)',
            }}
          >
            <div className="flex items-center gap-3 min-w-0">
              <span
                className="w-8 h-8 rounded-lg inline-flex items-center justify-center shrink-0"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  border: '1px solid var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
              </span>
              <div className="min-w-0">
                <div className="text-xs font-medium">{copy.models.addCustomProvider}</div>
                <div
                  className="text-xs mt-0.5 truncate"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {copy.models.pickerCustomDesc}
                </div>
              </div>
            </div>
          </button>
        </div>

        <ScrollArea className="flex-1 min-h-0" viewportClassName="px-6 pb-6 pt-2 space-y-4">
          {TEMPLATE_GROUPS.map((grp) => {
            const items = templates.filter((t) => {
              const inferredGroup =
                t.group ??
                (t.id === 'openai' || t.id === 'anthropic' || t.id === 'google'
                  ? 'official'
                  : t.id === 'ollama' || t.id === 'lmstudio'
                    ? 'local'
                    : 'cloud');
              return inferredGroup === grp.group && matchesTemplate(t);
            });
            if (items.length === 0) return null;
            return (
              <div key={grp.group} className="space-y-2 pt-1 first:pt-0">
                <div
                  className="text-xs font-medium px-0.5 tracking-wide"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  {copy.models[grp.labelKey]}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {items.map((tpl) => {
                    const modelsList = getTemplateModels(tpl);
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => onAddTemplate(tpl)}
                        className="min-h-[52px] rounded-xl px-3 py-2.5 text-left text-[13px] border cursor-pointer transition-transform active:scale-[0.98]"
                        style={{
                          borderColor: 'var(--ailora-border-subtle)',
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <ProviderLogo id={tpl.id} size={15} />
                          <div className="font-medium truncate">{getTemplateName(tpl)}</div>
                        </div>
                        <div
                          className="text-xs truncate mt-0.5"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {modelsList[0] ?? copy.models.pickerCustomModelFallback}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </ScrollArea>
      </div>
    </dialog>
  ) : null;
}
