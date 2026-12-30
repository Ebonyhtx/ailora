import { getThemeColors, getThemePolarity, type ThemeId } from '@ailora/design-tokens';
import {
  BoardBridgeEnvelopeSchema,
  MICRO_CARD_CSP,
  type AppDeclaredAction,
  type BoardBridgeEnvelope,
} from '@ailora/protocol';

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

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

function extractBodyStyleAttr(attrs: string): string {
  const styles: string[] = [];
  let i = 0;
  const len = attrs.length;
  while (i < len) {
    while (i < len && /\s/.test(attrs[i]!)) i += 1;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrs[i]!)) i += 1;
    const attrName = attrs.slice(nameStart, i);
    if (!attrName) break;
    while (i < len && /\s/.test(attrs[i]!)) i += 1;
    if (attrs[i] !== '=') continue;
    i += 1;
    while (i < len && /\s/.test(attrs[i]!)) i += 1;
    const quote = attrs[i];
    let val = '';
    if (quote === '"' || quote === "'") {
      const end = attrs.indexOf(quote, i + 1);
      val = attrs.slice(i + 1, end === -1 ? len : end);
      i = end === -1 ? len : end + 1;
    } else {
      const valStart = i;
      while (i < len && !/[\s>]/.test(attrs[i]!)) i += 1;
      val = attrs.slice(valStart, i);
    }
    if (attrName.toLowerCase() === 'style' && val) {
      styles.push(val);
      break;
    }
  }
  return styles.join(';');
}

/**
 * Builds a strict null-origin `<iframe sandbox="allow-scripts">` HTML document with
 * opt-in parent DTCG CSS variables (`--ailora-host-*`) and bounded postMessage bridge helpers.
 * Full HTML documents keep independent canvas, typography, and `color-scheme` styling;
 * partial HTML fragments retain comfortable host paper defaults.
 * The document keeps the host's real viewport: no layout or height plumbing is injected.
 */
export function buildSandboxedBoardDocument(
  boardId: string,
  title: string,
  boardHtml: string,
  themeId: ThemeId,
  initialState: Record<string, unknown> = {},
  declaredActions: readonly AppDeclaredAction[] = [],
  options?: { readonly preview?: boolean },
): string {
  const isPreview = Boolean(options?.preview);
  const colors = getThemeColors(themeId);
  const polarity = getThemePolarity(themeId);
  const safeBoardId = /^[a-z0-9_-]{2,48}$/.test(boardId) ? boardId : 'custom_board';
  const actionMetadata = declaredActions.map((action) => ({
    id: action.id,
    label: action.label,
    kind: action.kind,
    trigger: action.trigger,
    required_approval_class: action.required_approval_class,
  }));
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
      var stateStore = ${safeInlineJson(initialState)} || {};
      if (typeof stateStore !== 'object' || Array.isArray(stateStore) || !stateStore) {
        stateStore = {};
      }
      var declaredActions = ${safeInlineJson(actionMetadata)} || [];
      if (!Array.isArray(declaredActions)) {
        declaredActions = [];
      }
      var allowedActionIds = {};
      declaredActions.forEach(function(action) {
        if (action && typeof action === 'object' && typeof action.id === 'string') {
          allowedActionIds[action.id] = true;
        }
      });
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
      function cloneObj(o) {
        try { return JSON.parse(JSON.stringify(o)); } catch { return {}; }
      }
      var storageApi = Object.freeze({
        get: function(key, fallback) {
          var k = String(key || '');
          if (!k) return fallback === undefined ? null : fallback;
          return Object.prototype.hasOwnProperty.call(stateStore, k) ? stateStore[k] : (fallback === undefined ? null : fallback);
        },
        set: function(key, value) {
          var k = String(key || '').slice(0, 180);
          if (!k) return;
          stateStore[k] = value;
          emit('kv_set', { key: k, value: value });
        },
        remove: function(key) {
          var k = String(key || '');
          if (!k) return;
          delete stateStore[k];
          emit('kv_delete', { key: k });
        },
        clear: function() {
          for (var prop in stateStore) {
            if (Object.prototype.hasOwnProperty.call(stateStore, prop)) {
              delete stateStore[prop];
            }
          }
          emit('kv_clear', {});
        },
        keys: function() {
          return Object.keys(stateStore);
        },
        all: function() {
          return cloneObj(stateStore);
        }
      });

      var LS_PREFIX = '__ls:';
      var lsShim = {
        get length() {
          return Object.keys(stateStore).filter(function(k){ return k.indexOf(LS_PREFIX) === 0; }).length;
        },
        key: function(index) {
          var lsKeys = Object.keys(stateStore).filter(function(k){ return k.indexOf(LS_PREFIX) === 0; });
          var rawKey = lsKeys[index];
          return typeof rawKey === 'string' ? rawKey.slice(LS_PREFIX.length) : null;
        },
        getItem: function(key) {
          var k = LS_PREFIX + String(key);
          if (!Object.prototype.hasOwnProperty.call(stateStore, k)) return null;
          var val = stateStore[k];
          return val === undefined || val === null ? null : String(val);
        },
        setItem: function(key, value) {
          storageApi.set(LS_PREFIX + String(key), String(value));
        },
        removeItem: function(key) {
          storageApi.remove(LS_PREFIX + String(key));
        },
        clear: function() {
          var toDelete = Object.keys(stateStore).filter(function(k){ return k.indexOf(LS_PREFIX) === 0; });
          toDelete.forEach(function(k){ storageApi.remove(k); });
        }
      };

      try {
        var nativeLs = window.localStorage;
        nativeLs.setItem('__ailora_probe__', '1');
        nativeLs.removeItem('__ailora_probe__');
      } catch (_lsBlocked) {
        try {
          Object.defineProperty(window, 'localStorage', {
            configurable: true,
            enumerable: true,
            get: function() { return lsShim; }
          });
        } catch (_defineErr) {}
      }

      window.__AILORA_BOARD_STATE__ = stateStore;
      window.ailoraStorage = lsShim;
      window.ailoraBoard = Object.freeze({
        theme: ${JSON.stringify(themeId)},
        actions: Object.freeze(declaredActions.map(function(action) { return Object.freeze(action); })),
        get state() { return cloneObj(stateStore); },
        getState: function() { return cloneObj(stateStore); },
        storage: storageApi,
        emitAction: emit,
        triggerAction: function(actionId) {
          var id = String(actionId || '');
          if (!Object.prototype.hasOwnProperty.call(allowedActionIds, id)) return false;
          emit('app_action', { action_id: id });
          return true;
        },
        updateState: function(patch) {
          if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
            for (var pk in patch) {
              if (Object.prototype.hasOwnProperty.call(patch, pk)) {
                stateStore[pk] = patch[pk];
              }
            }
          }
          emit('update_board_state', patch && typeof patch === 'object' ? patch : {});
        },
        citeToChat: function(text) {
          emit('quote_to_chat', { text: String(text || '').slice(0, 2000) });
        }
      });

      document.addEventListener('click', function(e) {
        var tgt = e.target;
        if (!tgt || typeof tgt.closest !== 'function') return;
        var btn = tgt.closest('button, input[type="submit"]');
        if (!btn) return;
        var form = btn.form || btn.closest('form');
        if (!form) return;
        var btnType = btn.hasAttribute('type') ? String(btn.getAttribute('type') || '').toLowerCase() : '';
        var isSubmitBtn = btn.tagName === 'INPUT' ? btnType === 'submit' : (!btnType || btnType === 'submit');
        if (isSubmitBtn) {
          e.preventDefault();
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }
      }, true);

      document.addEventListener('keydown', function(e) {
        if (e.key !== 'Enter') return;
        var el = e.target;
        if (!el || el.tagName !== 'INPUT') return;
        var inputType = String(el.type || 'text').toLowerCase();
        if (inputType === 'button' || inputType === 'submit' || inputType === 'reset' || inputType === 'checkbox' || inputType === 'radio') return;
        var form = el.form || (typeof el.closest === 'function' ? el.closest('form') : null);
        if (!form) return;
        e.preventDefault();
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }, true);
    })();
  `;

  // Extract inner <head> styles/metas & <body> content when custom HTML supplies a full document,
  // preventing nested <!doctype>/<html> tags inside <body>.
  let userHeadFragments = '';
  let userBodyAttrStyle = '';
  let resolvedBody = boardHtml;
  const hasFullDoc = /<(?:!doctype|html|head|body)\b/i.test(boardHtml);
  if (hasFullDoc) {
    const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(boardHtml);
    if (headMatch?.[1]) {
      userHeadFragments = headMatch[1]
        .replace(/<script\b[^>]*\bsrc\s*=[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<meta\b[^>]*http-equiv\s*=\s*["']content-security-policy["'][^>]*>/gi, '')
        .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '');
    }
    const bodyMatch = /<body\b([^>]*)>([\s\S]*?)<\/body>/i.exec(boardHtml);
    if (bodyMatch) {
      const attrs = bodyMatch[1] ?? '';
      userBodyAttrStyle = extractBodyStyleAttr(attrs);
      resolvedBody = bodyMatch[2] ?? '';
    } else {
      resolvedBody = boardHtml
        .replace(/<!doctype\b[^>]*>/gi, '')
        .replace(/<\/?(?:html|head)\b[^>]*>/gi, '')
        .replace(/<\/?body\b[^>]*>/gi, '');
    }
  }

  const hostTokensCss = `
        --ailora-host-bg: ${colors.bg};
        --ailora-host-panel: ${colors.panel};
        --ailora-host-ink: ${colors.ink};
        --ailora-host-muted: ${colors.muted};
        --ailora-host-accent: ${colors.accent};
        --ailora-host-seal: ${colors.coralDeep};
        --ailora-host-border: ${colors.line};
        --surface-canvas: ${colors.bg};
        --surface-paper: ${colors.panel};
        --surface-elevated: ${colors.chatBg};
        --text-primary: ${colors.ink};
        --text-secondary: ${colors.muted};
        --text-muted: ${colors.muted};
        --accent-seal: ${colors.coralDeep};
        --accent-indigo: ${colors.accent};
        --border-subtle: ${colors.line};`;

  const baseStyleBlock = hasFullDoc
    ? `
    <style>
      :root {${hostTokensCss}
      }
      * { box-sizing: border-box; }
      html, body { margin: 0; }
    </style>`
    : `
    <style>
      :root {
        color-scheme: ${polarity};${hostTokensCss}
      }
      * { box-sizing: border-box; }
      html {
        scrollbar-width: thin;
        scrollbar-color: rgba(98, 91, 82, 0.28) transparent;
      }
      @supports not (scrollbar-color: auto) {
        ::-webkit-scrollbar { width: 6px; height: 6px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: rgba(98, 91, 82, 0.28); border-radius: 999px; }
      }
      body {
        margin: 0;
        padding: 18px;
        background: var(--surface-paper);
        color: var(--text-primary);
        font-family: 'Inter Variable', 'Noto Sans SC Variable', 'PingFang SC', 'Microsoft YaHei',
          system-ui, sans-serif;
        -webkit-font-smoothing: antialiased;
        line-height: 1.6;
      }
      :where(a, button, input, select, textarea):focus-visible {
        outline: 2px solid var(--accent-seal);
        outline-offset: 2px;
      }
      h1, h2, h3 {
        font-family: 'Newsreader Variable', 'Noto Serif SC Variable', 'Noto Serif SC', Georgia,
          serif;
        font-weight: 500;
        margin-top: 0;
      }
      :where(button) {
        font: inherit;
        color: inherit;
        cursor: pointer;
      }
      :where(button:not([class])) {
        background: var(--surface-elevated);
        border: 1px solid var(--border-subtle);
        border-radius: 10px;
        padding: 8px 14px;
        min-height: 44px;
      }
    </style>`;

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />${hasFullDoc ? '' : `\n    <meta name="color-scheme" content="${polarity}" />`}
    <meta http-equiv="Content-Security-Policy" content="${MICRO_CARD_CSP}" />
    <title>${escapedTitle}</title>${baseStyleBlock}
    <!-- Bridge must exist before any user <head> script runs so window.ailoraBoard,
         window.ailoraStorage and the localStorage shim are available during startup. -->
    <script>${bridgeBootstrap}</script>
    ${userHeadFragments}${
      isPreview
        ? `
    <style>
      html, body {
        overflow: hidden !important;
        scrollbar-width: none !important;
      }
      html::-webkit-scrollbar, body::-webkit-scrollbar {
        display: none !important;
        width: 0 !important;
        height: 0 !important;
      }
    </style>`
        : ''
    }
  </head>
  <body${userBodyAttrStyle ? ` style="${userBodyAttrStyle.replace(/"/g, '&quot;')}"` : ''}>${resolvedBody}</body>
</html>`;
}
