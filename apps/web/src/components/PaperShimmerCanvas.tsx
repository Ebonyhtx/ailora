import { PaperTexture } from '@paper-design/shaders-react';

export interface PaperShimmerCanvasProps {
  readonly motion: 'full' | 'soft';
}

/**
 * Lazy Paper Shaders canvas for PaperShimmer (ADR-0081).
 * Uses PaperTexture's Flat-preset paper fiber settings with a transparent back/paper layer
 * and a black shadow layer, yielding an ink-alpha fiber mask that CSS tints per theme.
 */
export default function PaperShimmerCanvas({ motion }: PaperShimmerCanvasProps) {
  return (
    <div className="paper-shimmer-motion" data-shimmer-motion={motion}>
      <PaperTexture
        className="paper-shimmer-texture"
        aria-hidden="true"
        fit="cover"
        scale={1}
        speed={0}
        colorBack="#00000000"
        colorPaper="#00000000"
        colorShadow="#000000ff"
        blending={1}
        distortion={0}
        clip={false}
        angle={0}
        seed={455}
        roughness={1}
        roughnessSize={0.5}
        roughnessRows={0.6}
        fiber={0.7}
        fiberSize={1}
        folds={0}
        wrinkles={0}
        crumples={0}
        drops={0.2}
      />
    </div>
  );
}
