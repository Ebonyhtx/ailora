import type { WorkerExecutionContext } from '../adapter.js';

type AvatarStateName = 'idle' | 'listening' | 'thinking' | 'working' | 'wait' | 'done' | 'quiet';

function extractPalette(styleNote: string): {
  readonly ink: string;
  readonly warm: string;
  readonly seal: string;
} {
  const lower = styleNote.toLowerCase();
  if (/青|绿|竹|茶|celadon|jade|sage|forest/.test(lower)) {
    return { ink: '#24352f', warm: '#d6e3dc', seal: '#3d7463' };
  }
  if (/蓝|夜|星|海|靛|indigo|night|moon|star|ocean/.test(lower)) {
    return { ink: '#1f2b3d', warm: '#d6deeb', seal: '#4b6891' };
  }
  if (/梅|粉|花|樱|桃|rose|blossom|sakura/.test(lower)) {
    return { ink: '#3a2428', warm: '#f2dfe2', seal: '#c05a65' };
  }
  return { ink: '#26221d', warm: '#eee7da', seal: '#c45a3b' };
}

export function buildCohesive7StateSvgPack(styleNote: string): Record<AvatarStateName, string> {
  const { ink, warm, seal } = extractPalette(styleNote);
  const buildStateSvg = (state: AvatarStateName): string => {
    const animCss =
      state === 'working'
        ? '@keyframes floatSlow{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}} .fig{animation:floatSlow 2.6s ease-in-out infinite;transform-origin:center}'
        : state === 'thinking'
          ? '@keyframes drift{0%,100%{transform:rotate(-1.2deg)}50%{transform:rotate(1.4deg)}} .fig{animation:drift 4s ease-in-out infinite;transform-origin:240px 260px}'
          : state === 'listening'
            ? '@keyframes pulseRing{0%,100%{opacity:.22;transform:scale(.97)}50%{opacity:.5;transform:scale(1.03)}} .ring{animation:pulseRing 2.4s ease-in-out infinite;transform-origin:center}'
            : '@keyframes breathe{0%,100%{transform:translateY(0)}50%{transform:translateY(-2px)}} .fig{animation:breathe 5s ease-in-out infinite}';

    const eyeLine =
      state === 'quiet'
        ? `<path d="M198 206 Q208 212 218 206 M262 206 Q272 212 282 206" stroke="${ink}" stroke-width="3.2" fill="none" stroke-linecap="round"/>`
        : state === 'wait'
          ? `<circle cx="208" cy="204" r="4.5" fill="${ink}"/><circle cx="272" cy="204" r="4.5" fill="${ink}"/><circle cx="352" cy="140" r="10" fill="${seal}" opacity="0.88"/>`
          : `<circle cx="208" cy="204" r="4.2" fill="${ink}"/><circle cx="272" cy="204" r="4.2" fill="${ink}"/>`;

    const mouthPath = state === 'done' ? `M228 232 Q240 242 252 232` : `M231 234 Q240 239 249 234`;

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 480">
  <style>${animCss}</style>
  <rect width="480" height="480" fill="#faf7f0"/>
  <circle class="ring" cx="240" cy="224" r="168" fill="${warm}" opacity="0.55"/>
  <g class="fig">
    <path d="M162 396 C168 326 196 300 240 300 C284 300 312 326 318 396 Z" fill="${ink}"/>
    <circle cx="240" cy="206" r="78" fill="#fcfaf5" stroke="${ink}" stroke-width="3.5"/>
    <path d="M160 198 C164 128 208 106 248 108 C294 110 322 146 320 206 C306 168 274 148 236 146 C200 144 176 168 160 198 Z" fill="${ink}"/>
    ${eyeLine}
    <path d="${mouthPath}" stroke="${ink}" stroke-width="2.8" fill="none" stroke-linecap="round"/>
    <circle cx="190" cy="222" r="9" fill="${seal}" opacity="0.18"/>
    <circle cx="290" cy="222" r="9" fill="${seal}" opacity="0.18"/>
    ${state === 'thinking' ? `<circle cx="332" cy="144" r="6" fill="${seal}" opacity="0.65"/><circle cx="348" cy="126" r="4" fill="${seal}" opacity="0.45"/>` : ''}
    ${state === 'working' ? `<path d="M276 286 L316 254" stroke="${seal}" stroke-width="4" stroke-linecap="round"/>` : ''}
  </g>
</svg>`;
  };

  return {
    idle: buildStateSvg('idle'),
    listening: buildStateSvg('listening'),
    thinking: buildStateSvg('thinking'),
    working: buildStateSvg('working'),
    wait: buildStateSvg('wait'),
    done: buildStateSvg('done'),
    quiet: buildStateSvg('quiet'),
  };
}

/**
 * Generates or applies a cohesive 7-state companion avatar pack using configured image/video
 * models first and falling back gracefully to crisp cotton-paper ink artwork.
 */
export async function executeAvatarPackSkill(
  params: {
    readonly styleNote: string;
    readonly imagePrompt?: string | undefined;
    readonly traceId: string;
    readonly runId?: string | undefined;
    readonly restoreDefault?: boolean | undefined;
  },
  ctx: WorkerExecutionContext,
): Promise<{ readonly ok: boolean; readonly mode: string; readonly summary: string }> {
  if (!ctx.deskBridge) {
    return { ok: false, mode: 'unavailable', summary: 'Worker desk bridge not attached' };
  }

  if (params.restoreDefault) {
    ctx.deskBridge.applyAvatarPack({ styleNote: '', restoreDefault: true });
    ctx.deskBridge.flushEvents();
    return { ok: true, mode: 'default_companion', summary: '已恢复默认案头陪伴形象。' };
  }

  if (ctx.gateway.hasMediaGenerationReady()) {
    try {
      const img = await ctx.gateway.generateAvatarImage({
        prompt:
          params.imagePrompt?.trim() ||
          `1:1 square centered bust portrait on soft warm paper background #faf7f0, clean delicate ink aesthetic, serene companion expression: ${params.styleNote}`,
        size: '512x512',
        traceId: params.traceId,
        ...(params.runId !== undefined ? { runId: params.runId } : {}),
      });
      if (img) {
        const ext = img.mimeType.includes('webp')
          ? 'webp'
          : img.mimeType.includes('jpeg') || img.mimeType.includes('jpg')
            ? 'jpg'
            : 'png';
        ctx.deskBridge.applyAvatarPack({
          styleNote: params.styleNote,
          binaryStates: { idle: { bytes: img.bytes, ext } },
        });
        ctx.deskBridge.flushEvents();
        return {
          ok: true,
          mode: 'generated_image',
          summary: `已用画面模型绘就新形象「${params.styleNote}」。`,
        };
      }
    } catch {
      // Fall back smoothly to deterministic cohesive 7-state SVG pack
    }
  }

  const svgStates = buildCohesive7StateSvgPack(params.styleNote);
  ctx.deskBridge.applyAvatarPack({
    styleNote: params.styleNote,
    svgStates,
  });
  ctx.deskBridge.flushEvents();
  return {
    ok: true,
    mode: 'cohesive_svg_pack',
    summary: `已按「${params.styleNote}」绘就全套七态素笺形象。`,
  };
}
