import { getThemeColors, getThemePolarity, type ThemeId } from '@ailora/design-tokens';
import {
  BOARD_BRIDGE_MAX_REPORTED_HEIGHT,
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
      var MAX_REPORTED_HEIGHT = ${BOARD_BRIDGE_MAX_REPORTED_HEIGHT};
      var MIN_REPORTED_HEIGHT = 160;
      var lastReportedHeight = -1;
      var lastInnerHeight = 0;
      var lastHeightGap = 0;
      var heightTimer = null;
      var viewportCoupledLocked = false;
      var lockedMeasuredHeight = 0;
      var lockedReportedHeight = 0;
      var repeatedViewportGapCount = 0;
      var recentReportTimes = [];
      function clampReportedHeight(value) {
        return Math.min(MAX_REPORTED_HEIGHT, Math.max(MIN_REPORTED_HEIGHT, Math.round(value)));
      }
      function markHeightMutation() {
        scheduleHeightReport();
      }
      function shouldSkipHeightElement(el, cs) {
        var tag = el.tagName;
        if (
          tag === 'SCRIPT' ||
          tag === 'STYLE' ||
          tag === 'LINK' ||
          tag === 'TEMPLATE' ||
          tag === 'META'
        ) {
          return true;
        }
        if (!cs) return true;
        if (cs.display === 'none' || cs.position === 'fixed') return true;
        if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
        return false;
      }
      function clipsVerticalOverflow(el, cs) {
        var overflowY = cs.overflowY || '';
        if (overflowY === 'hidden' || overflowY === 'clip') return true;
        if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1) {
          return true;
        }
        return false;
      }
      function measureDocumentHeight() {
        var body = document.body;
        if (!body) return 0;
        var scrollY = window.pageYOffset || window.scrollY || 0;
        var bodyRect = body.getBoundingClientRect();
        var bodyStyle = null;
        try { bodyStyle = getComputedStyle(body); } catch (_bodyStyleErr) {}
        var bodyMarginBottom = bodyStyle ? parseFloat(bodyStyle.marginBottom) || 0 : 0;
        // bodyRect.bottom already includes body padding (never add padding again); adding the
        // bottom margin covers margins that collapse outside body.
        var maxBottom = bodyRect.bottom + scrollY + bodyMarginBottom;
        // Walk rendered flow subtrees so absolute menus count, while skipping fixed chrome
        // (and its descendants), invisible branches, and content clipped inside internal
        // scroll containers. Intrinsic geometry (not scrollHeight) avoids viewport loops.
        function visit(el) {
          if (!el || el.nodeType !== 1) return;
          var cs = null;
          try { cs = getComputedStyle(el); } catch (_elStyleErr) {}
          if (shouldSkipHeightElement(el, cs)) return;
          var rect = el.getBoundingClientRect();
          if (rect.width !== 0 || rect.height !== 0) {
            var marginBottom = parseFloat(cs.marginBottom) || 0;
            var bottom = rect.bottom + scrollY + marginBottom;
            if (bottom > maxBottom) maxBottom = bottom;
          }
          if (clipsVerticalOverflow(el, cs)) return;
          var children = el.children;
          for (var i = 0; i < children.length; i++) visit(children[i]);
        }
        var bodyChildren = body.children;
        for (var j = 0; j < bodyChildren.length; j++) visit(bodyChildren[j]);
        return Math.ceil(maxBottom);
      }
      function freezeViewportCoupledBoxes(viewportHeight) {
        var body = document.body;
        if (!body || !isFinite(viewportHeight) || viewportHeight <= 0) return false;
        var changed = false;
        var target = Math.max(1, Math.round(viewportHeight));
        var candidates = [body];
        var all = body.getElementsByTagName('*');
        for (var i = 0; i < all.length; i++) candidates.push(all[i]);
        for (var j = 0; j < candidates.length; j++) {
          var el = candidates[j];
          if (!el || el.nodeType !== 1) continue;
          var tag = el.tagName;
          if (
            tag === 'SCRIPT' ||
            tag === 'STYLE' ||
            tag === 'LINK' ||
            tag === 'TEMPLATE' ||
            tag === 'META'
          ) {
            continue;
          }
          var cs = null;
          try { cs = getComputedStyle(el); } catch (_freezeStyleErr) { continue; }
          if (!cs || cs.display === 'none' || cs.position === 'fixed') continue;
          var minHeight = parseFloat(cs.minHeight);
          if (isFinite(minHeight) && minHeight >= viewportHeight - 1 && minHeight > 0) {
            // A viewport-sized minimum grows by the exact resize gap whenever the frame
            // resizes. Freeze only that resolved pixel floor so the layout keeps its intent
            // while content height can grow/shrink freely with a single outer scrollbar.
            el.style.setProperty('min-height', target + 'px', 'important');
            changed = true;
            continue;
          }
          var heightValue = parseFloat(cs.height);
          if (
            cs.height !== 'auto' &&
            isFinite(heightValue) &&
            Math.abs(heightValue - viewportHeight) <= 1 &&
            (!isFinite(minHeight) || minHeight <= 0)
          ) {
            el.style.setProperty('height', target + 'px', 'important');
            changed = true;
          }
        }
        return changed;
      }
      function pruneRecentReports() {
        var now = Date.now();
        while (recentReportTimes.length > 0 && now - recentReportTimes[0] > 1500) {
          recentReportTimes.shift();
        }
        return recentReportTimes.length >= 10;
      }
      function enterViewportLock(measuredHeight, inner) {
        viewportCoupledLocked = true;
        lockedMeasuredHeight = measuredHeight;
        lockedReportedHeight =
          lastReportedHeight > 0 ? lastReportedHeight : clampReportedHeight(inner);
      }
      function emitHeight(height, inner) {
        recentReportTimes.push(Date.now());
        lastReportedHeight = height;
        lastInnerHeight = inner;
        var gap = height - inner;
        lastHeightGap = gap > 0 ? gap : 0;
        emit('report_height', { height: height });
      }
      function reportDocumentHeight(force) {
        if (force) {
          viewportCoupledLocked = false;
          lockedMeasuredHeight = 0;
          lockedReportedHeight = 0;
          repeatedViewportGapCount = 0;
          recentReportTimes.length = 0;
        }
        var height = measureDocumentHeight();
        if (!isFinite(height) || height <= 0) return;
        height = clampReportedHeight(height);
        var inner = window.innerHeight || 0;
        if (!force && viewportCoupledLocked) {
          // Keep tracking genuine content deltas while locked: viewport reflow leaves the
          // measured height unchanged, whereas DOM growth/shrink moves it by the content delta.
          var measuredDelta = height - lockedMeasuredHeight;
          if (Math.abs(measuredDelta) < 1) return;
          if (pruneRecentReports()) {
            if (heightTimer === null) {
              heightTimer = setTimeout(function() {
                heightTimer = null;
                reportDocumentHeight(false);
              }, 160);
            }
            return;
          }
          var adjusted = clampReportedHeight(lockedReportedHeight + measuredDelta);
          lockedMeasuredHeight = height;
          if (Math.abs(adjusted - lastReportedHeight) < 1) return;
          lockedReportedHeight = adjusted;
          emitHeight(adjusted, inner);
          return;
        }
        if (!force && Math.abs(height - lastReportedHeight) < 1) return;
        var gap = height - inner;
        var justResizedToOurReport =
          lastReportedHeight > 0 && Math.abs(inner - lastReportedHeight) <= 2;
        if (!force && justResizedToOurReport && gap > 0 && lastHeightGap > 0) {
          var innerDelta = inner - lastInnerHeight;
          var repeatedViewportGap =
            Math.abs(gap - lastHeightGap) <= 2 && Math.abs(innerDelta - lastHeightGap) <= 2;
          if (repeatedViewportGap) {
            repeatedViewportGapCount += 1;
            if (repeatedViewportGapCount >= 1) {
              // Freeze first, even when the app mutates text/attributes every frame: only
              // viewport-sized boxes are touched, so real content growth remains unaffected.
              if (freezeViewportCoupledBoxes(inner)) {
                repeatedViewportGapCount = 0;
                height = measureDocumentHeight();
                if (!isFinite(height) || height <= 0) return;
                height = clampReportedHeight(height);
                if (Math.abs(height - lastReportedHeight) < 1) return;
                if (pruneRecentReports()) {
                  enterViewportLock(height, inner);
                  return;
                }
                emitHeight(height, inner);
                return;
              }
              enterViewportLock(height, inner);
              return;
            }
          } else {
            repeatedViewportGapCount = 0;
          }
        } else {
          repeatedViewportGapCount = 0;
        }
        if (!force && pruneRecentReports()) {
          // Hard fuse: unexpected rapid report loops lock instead of flooding the host.
          enterViewportLock(height, inner);
          return;
        }
        emitHeight(height, inner);
      }
      function scheduleHeightReport() {
        if (heightTimer !== null) clearTimeout(heightTimer);
        heightTimer = setTimeout(function() {
          heightTimer = null;
          reportDocumentHeight(false);
        }, 60);
      }
      function startHeightObserver() {
        if (!document.body) return;
        if (typeof ResizeObserver === 'function') {
          try {
            var heightObserver = new ResizeObserver(function() { scheduleHeightReport(); });
            heightObserver.observe(document.body);
            if (document.documentElement) heightObserver.observe(document.documentElement);
          } catch (_heightObserverErr) {}
        }
        if (typeof MutationObserver === 'function') {
          try {
            var heightMutationObserver = new MutationObserver(markHeightMutation);
            heightMutationObserver.observe(document.documentElement || document.body, {
              childList: true,
              subtree: true,
              characterData: true,
              attributes: true,
              attributeFilter: [
                'class',
                'style',
                'src',
                'hidden',
                'open',
                'aria-hidden',
                'aria-expanded',
                'data-open',
                'data-state',
                'data-active',
                'data-visible'
              ]
            });
          } catch (_heightMutationErr) {}
        }
        document.addEventListener('load', markHeightMutation, true);
        document.addEventListener('transitionend', markHeightMutation, true);
        document.addEventListener('animationend', markHeightMutation, true);
        scheduleHeightReport();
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
        },
        reportHeight: function() {
          reportDocumentHeight(true);
        }
      });

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startHeightObserver, { once: true });
      } else {
        startHeightObserver();
      }
      window.addEventListener('load', function() { scheduleHeightReport(); });
      window.addEventListener('resize', function() { scheduleHeightReport(); });
      if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
        document.fonts.ready.then(function() { scheduleHeightReport(); }).catch(function() {});
      }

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
  // preventing nested <!doctype>/<html> tags inside <body> and removing fixed-viewport height seams.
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
      const styleAttr = /\bstyle\s*=\s*["']([^"']*)["']/i.exec(attrs);
      if (styleAttr?.[1]) userBodyAttrStyle = styleAttr[1];
      resolvedBody = bodyMatch[2] ?? '';
    } else {
      resolvedBody = boardHtml
        .replace(/<!doctype\b[^>]*>/gi, '')
        .replace(/<\/?(?:html|head)\b[^>]*>/gi, '')
        .replace(/<\/?body\b[^>]*>/gi, '');
    }
  }

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="color-scheme" content="${polarity}" />
    <meta http-equiv="Content-Security-Policy" content="${MICRO_CARD_CSP}" />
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
        ${hasFullDoc ? '' : 'padding: 18px;'}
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
    </style>
    <!-- Bridge must exist before any user <head> script runs so window.ailoraBoard,
         window.ailoraStorage and the localStorage shim are available during startup. -->
    <script>${bridgeBootstrap}</script>
    ${userHeadFragments}
    <style>
      /* Prevent horizontal two-tone cutoff when user/AI CSS puts height: 100% + radial-gradient on html/body */
      html {
        min-height: 100%;
        height: auto !important;
      }
      body {
        min-height: 100%;
        height: auto !important;
        background-attachment: fixed;
      }${
        isPreview
          ? `
      html, body {
        overflow: hidden !important;
        scrollbar-width: none !important;
      }
      html::-webkit-scrollbar, body::-webkit-scrollbar {
        display: none !important;
        width: 0 !important;
        height: 0 !important;
      }`
          : ''
      }
    </style>
  </head>
  <body${userBodyAttrStyle ? ` style="${userBodyAttrStyle.replace(/"/g, '&quot;')}"` : ''}>${resolvedBody}</body>
</html>`;
}
