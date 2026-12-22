import { useEffect, useMemo, useState } from 'react';
import { AnimatedPalette as Palette, AnimatedX as X } from './motion/icons/index.js';
import { Popover as BasePopover } from '@base-ui/react/popover';
import {
  APP_ICON_FINISHES,
  APP_ICON_GLYPHS,
  APP_ICON_TONES,
  type AppIconSpec,
} from '@ailora/protocol';

import type { CollectionCopy } from '../lib/copy/collection.js';
import { APP_ICON_COMPONENTS, AppSquircleIcon } from './AppSquircleIcon.js';

export interface AppIconPickerProps {
  readonly boardId: string;
  readonly spec: AppIconSpec;
  readonly copy: CollectionCopy;
  readonly errorLabel: string;
  readonly showLabel?: boolean;
  readonly onSave: (boardId: string, spec: AppIconSpec) => Promise<void> | void;
}

type AppIconChoicePatch = Partial<Pick<AppIconSpec, 'glyph' | 'tone' | 'finish'>>;

/**
 * Manual glyph/tone/finish choices replace any stored local asset image, so the picker always
 * previews and persists the selected curated icon instead of leaving the old image on top.
 */
function withAppIconChoice(spec: AppIconSpec, patch: AppIconChoicePatch): AppIconSpec {
  return {
    glyph: patch.glyph ?? spec.glyph,
    tone: patch.tone ?? spec.tone,
    finish: patch.finish ?? spec.finish,
  };
}

export function AppIconPicker({
  boardId,
  spec,
  copy,
  errorLabel,
  showLabel = false,
  onSave,
}: AppIconPickerProps) {
  const [open, setOpen] = useState(false);
  const [optimistic, setOptimistic] = useState<AppIconSpec | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const specKey = useMemo(() => JSON.stringify(spec), [spec]);
  const displayed = optimistic ?? spec;

  useEffect(() => {
    if (optimistic && JSON.stringify(optimistic) === specKey) setOptimistic(null);
  }, [specKey, optimistic]);

  const commit = async (next: AppIconSpec) => {
    if (
      saving ||
      (next.glyph === displayed.glyph &&
        next.tone === displayed.tone &&
        next.finish === displayed.finish &&
        next.asset_id === displayed.asset_id)
    ) {
      return;
    }
    const previous = displayed;
    setOptimistic(next);
    setFailed(false);
    setSaving(true);
    try {
      await onSave(boardId, next);
    } catch {
      setOptimistic(previous);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <BasePopover.Root open={open} onOpenChange={setOpen} modal={false}>
      <BasePopover.Trigger
        type="button"
        className={`icon-btn app-icon-picker-trigger${showLabel ? ' app-icon-picker-trigger-wide' : ''}`}
        aria-label={copy.changeAppIcon}
        aria-haspopup="dialog"
        title={copy.changeAppIcon}
      >
        <Palette size={16} weight="regular" aria-hidden="true" />
        {showLabel ? <span>{copy.changeAppIcon}</span> : null}
      </BasePopover.Trigger>
      <BasePopover.Portal>
        <BasePopover.Positioner
          sideOffset={8}
          align="end"
          collisionPadding={20}
          className="app-icon-picker-positioner"
        >
          <BasePopover.Popup
            className="app-icon-picker-popup"
            aria-label={copy.iconPickerTitle}
            data-saving={saving ? 'true' : 'false'}
          >
            <div className="app-icon-picker-head">
              <span className="app-icon-picker-title">{copy.iconPickerTitle}</span>
              <BasePopover.Close
                type="button"
                className="icon-btn app-icon-picker-close"
                aria-label={copy.iconPickerClose}
              >
                <X size={16} weight="regular" aria-hidden="true" />
              </BasePopover.Close>
            </div>

            <div className="app-icon-picker-preview">
              <AppSquircleIcon spec={displayed} size={72} />
              <div className="app-icon-picker-preview-meta">
                <span className="app-icon-picker-preview-label">{copy.iconPickerPreview}</span>
                <span className="app-icon-picker-preview-value">
                  {copy.iconGlyphLabels[displayed.glyph]} ·{' '}
                  {copy.iconFinishLabels[displayed.finish]}
                </span>
              </div>
            </div>

            {failed ? (
              <div role="alert" className="app-icon-picker-error">
                {errorLabel}
              </div>
            ) : null}

            <div className="app-icon-picker-section">
              <div className="app-icon-picker-section-label">{copy.iconPickerGlyphs}</div>
              <div
                className="app-icon-picker-glyphs"
                role="group"
                aria-label={copy.iconPickerGlyphs}
              >
                {APP_ICON_GLYPHS.map((glyph) => {
                  const GlyphIcon = APP_ICON_COMPONENTS[glyph];
                  const active = displayed.glyph === glyph;
                  return (
                    <button
                      key={glyph}
                      type="button"
                      className="app-icon-glyph-btn"
                      aria-label={copy.iconGlyphLabels[glyph]}
                      title={copy.iconGlyphLabels[glyph]}
                      aria-pressed={active}
                      data-active={active ? 'true' : 'false'}
                      onClick={() => void commit(withAppIconChoice(displayed, { glyph }))}
                    >
                      <GlyphIcon
                        size={20}
                        weight={active ? 'fill' : 'regular'}
                        aria-hidden="true"
                      />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="app-icon-picker-section">
              <div className="app-icon-picker-section-label">{copy.iconPickerTones}</div>
              <div className="app-icon-picker-tones" role="group" aria-label={copy.iconPickerTones}>
                {APP_ICON_TONES.map((tone) => {
                  const active = displayed.tone === tone;
                  return (
                    <button
                      key={tone}
                      type="button"
                      className={`app-icon-tone-btn app-icon-tone-${tone}`}
                      aria-label={copy.iconToneLabels[tone]}
                      title={copy.iconToneLabels[tone]}
                      aria-pressed={active}
                      data-active={active ? 'true' : 'false'}
                      onClick={() => void commit(withAppIconChoice(displayed, { tone }))}
                    >
                      <span className="app-icon-tone-dot" aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="app-icon-picker-section">
              <div className="app-icon-picker-section-label">{copy.iconPickerFinishes}</div>
              <div
                className="app-icon-picker-finishes"
                role="group"
                aria-label={copy.iconPickerFinishes}
              >
                {APP_ICON_FINISHES.map((finish) => {
                  const active = displayed.finish === finish;
                  return (
                    <button
                      key={finish}
                      type="button"
                      className="app-icon-finish-btn"
                      aria-pressed={active}
                      data-active={active ? 'true' : 'false'}
                      onClick={() => void commit(withAppIconChoice(displayed, { finish }))}
                    >
                      {copy.iconFinishLabels[finish]}
                    </button>
                  );
                })}
              </div>
            </div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
