import { useEffect, useState, type CSSProperties } from 'react';
import { ailoraApi } from '../lib/api.js';
import { resolveBundlePreviewTarget } from '../lib/bundle-preview.js';
import type { CopyBundle } from '../lib/i18n.js';
import type { BundlePreviewTargetRecord } from '../lib/types.js';

export interface BundlePreviewFrameProps {
  readonly libraryItemId: string;
  readonly title: string;
  readonly copy: CopyBundle;
  readonly frameClassName?: string | undefined;
  readonly frameStyle?: CSSProperties | undefined;
  readonly tabIndex?: number | undefined;
  readonly showNotice?: boolean | undefined;
}

/**
 * Renders an `app_bundle` item through an isolated iframe. The server-issued descriptor
 * chooses either the per-bundle origin (`allow-scripts allow-same-origin`) or the tokenized
 * opaque fallback (`allow-scripts`); the main app never passes cookies or tokens in URLs.
 */
export function BundlePreviewFrame({
  libraryItemId,
  title,
  copy,
  frameClassName,
  frameStyle,
  tabIndex,
  showNotice = true,
}: BundlePreviewFrameProps) {
  const [target, setTarget] = useState<BundlePreviewTargetRecord | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    setTarget(null);
    setError(false);
    void ailoraApi
      .getBundlePreview(libraryItemId)
      .then(async (descriptor) => {
        const resolved = await resolveBundlePreviewTarget(descriptor);
        if (active) setTarget(resolved);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [libraryItemId]);

  if (error) {
    return (
      <div
        className="bundle-preview-fallback-text text-xs p-4 rounded-2xl"
        role="status"
        style={{
          background: 'var(--ailora-surface-subtle)',
          color: 'var(--ailora-text-muted)',
        }}
      >
        {copy.chat.bundlePreviewUnavailable}
      </div>
    );
  }
  if (!target) {
    return (
      <div
        className="bundle-preview-loading text-xs p-4 rounded-2xl"
        role="status"
        aria-busy="true"
        style={{
          background: 'var(--ailora-surface-subtle)',
          color: 'var(--ailora-text-muted)',
        }}
      >
        {copy.chat.bundlePreviewLoading}
      </div>
    );
  }
  const isOpaqueFallback = target.sandbox === 'allow-scripts';
  return (
    <div className="bundle-preview-shell flex flex-col gap-1.5 min-h-0">
      {showNotice && isOpaqueFallback ? (
        <div
          className="bundle-preview-notice text-xs leading-snug px-2 py-1 rounded-xl shrink-0"
          role="note"
          style={{
            background: 'var(--ailora-surface-subtle)',
            color: 'var(--ailora-text-muted)',
          }}
        >
          {copy.chat.bundleFallbackNotice}
        </div>
      ) : null}
      <iframe
        title={title}
        src={target.entry_url}
        sandbox={target.sandbox}
        referrerPolicy="no-referrer"
        allow="camera 'none'; microphone 'none'; geolocation 'none'"
        className={frameClassName}
        style={frameStyle}
        data-preview-mode={isOpaqueFallback ? 'opaque_fallback' : 'per_bundle'}
        {...(!showNotice ? { scrolling: 'no' } : {})}
        {...(tabIndex !== undefined ? { tabIndex } : {})}
      />
    </div>
  );
}
