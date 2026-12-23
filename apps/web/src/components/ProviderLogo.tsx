import type { CSSProperties } from 'react';
import { providerLogoAssetUrl, resolveProviderLogoId } from '../lib/provider-logos.js';

export interface ProviderLogoProps {
  readonly id: string | null | undefined;
  readonly size?: number;
  readonly className?: string;
}

export function ProviderLogo({ id, size = 16, className }: ProviderLogoProps) {
  const logoId = resolveProviderLogoId(id);
  if (!logoId) return null;
  const style = {
    '--provider-logo-url': `url("${providerLogoAssetUrl(logoId)}")`,
    '--provider-logo-size': `${size}px`,
  } as CSSProperties;
  return (
    <span
      className={className ? `provider-logo ${className}` : 'provider-logo'}
      style={style}
      data-provider-logo={logoId}
      aria-hidden="true"
    />
  );
}
