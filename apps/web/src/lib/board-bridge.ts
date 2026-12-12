import { getThemeColors, getThemePolarity, type ThemeId } from '@ailora/design-tokens';
import { BoardBridgeEnvelopeSchema, type BoardBridgeEnvelope } from '@ailora/protocol';

interface ModernOriginStatic {
  from(value: string): { opaque: boolean };
}

function isOpaqueNullOrigin(originString: string): boolean {
  const globalOrigin = (globalThis as { Origin?: ModernOriginStatic }).Origin;
  if (globalOrigin && typeof globalOrigin.from === 'function') {
    try {
      return globalOrigin.from(originString).opaque;
    } catch {
      return originString === 'null';
    }
  }
  return originString === 'null';
}

/**
 * Validates incoming postMessage events from `<iframe sandbox="allow-scripts">`.
 * Requires BOTH strict `Window` identity pinning AND opaque `null` origin validation,
 * followed by strict `BoardBridgeEnvelopeSchema` Zod parsing.
 */
export function verifyBoardBridgeMessage(
  event: Pick<MessageEvent, 'source' | 'origin' | 'data'>,
  expectedIframeWindow: Window | null,
): BoardBridgeEnvelope | null {
  if (!expectedIframeWindow || event.source !== expectedIframeWindow) {
    return null;
  }
  if (!isOpaqueNullOrigin(event.origin)) {
    return null;
  }

  const parsed = BoardBridgeEnvelopeSchema.safeParse(event.data);
  if (!parsed.success) {
    return null;
  }
  return parsed.data;
}

/**
 * Builds a strict null-origin `<iframe sandbox="allow-scripts">` HTML document with
 * parent DTCG CSS variables, explicit `color-scheme`, and bounded postMessage bridge helpers.
 */
export function buildSandboxedBoardDocument(
  boardId: string,
  title: string,
  boardHtml: string,
  themeId: ThemeId,
  initialState: Record<string, unknown> = {},
): string {
  const colors = getThemeColors(themeId);
  const polarity = getThemePolarity(themeId);
  const safeBoardId = /^[a-z0-9_-]{2,48}$/.test(boardId) ? boardId : 'custom_board';
  const escapedTitle = title.replace(/[<>&"']/g, (ch) => {
    const map: Record<string, string> = {
      '<': '&lt;',
      '>': '&gt;',
      '&': '&amp;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return map[ch] ?? ch;
  });

  const bridgeBootstrap = `
    (function() {
      var seq = 0;
      function emit(action, payload) {
        seq += 1;
        window.parent.postMessage({
          channel: 'ailora-board-v1',
          board_id: ${JSON.stringify(safeBoardId)},
          action: String(action),
          request_id: 'req_' + Date.now() + '_' + seq,
          payload: payload && typeof payload === 'object' ? payload : {}
        }, '*');
      }
      window.__AILORA_BOARD_STATE__ = ${JSON.stringify(initialState)};
      window.ailoraBoard = Object.freeze({
        theme: ${JSON.stringify(themeId)},
        state: ${JSON.stringify(initialState)},
        emitAction: emit,
        updateState: function(patch) {
          emit('update_board_state', patch && typeof patch === 'object' ? patch : {});
        },
        citeToChat: function(text) {
          emit('quote_to_chat', { text: String(text || '').slice(0, 2000) });
        }
      });
    })();
  `;

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="color-scheme" content="${polarity}" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:;"
    />
    <title>${escapedTitle}</title>
    <style>
      :root {
        color-scheme: ${polarity};
        --surface-canvas: ${colors.bg};
        --surface-paper: ${colors.panel};
        --surface-elevated: ${colors.chatBg};
        --text-primary: ${colors.ink};
        --text-secondary: ${colors.muted};
        --text-muted: ${colors.muted};
        --accent-seal: ${colors.coralDeep};
        --accent-indigo: ${colors.accent};
        --border-subtle: ${colors.line};
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        padding: 18px;
        background: var(--surface-paper);
        color: var(--text-primary);
        font-family: 'Inter Variable', 'PingFang SC', system-ui, sans-serif;
        line-height: 1.6;
      }
      h1, h2, h3 {
        font-family: 'Newsreader Variable', 'Noto Serif SC', Georgia, serif;
        font-weight: 500;
        margin-top: 0;
      }
      button {
        font: inherit;
        color: inherit;
        background: var(--surface-elevated);
        border: 1px solid var(--border-subtle);
        border-radius: 10px;
        padding: 8px 14px;
        cursor: pointer;
        min-height: 44px;
      }
    </style>
    <script>${bridgeBootstrap}</script>
  </head>
  <body>${boardHtml}</body>
</html>`;
}
