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

const DEFAULT_VIEWPORT_HEIGHT_PX = 820;
const DEFAULT_VH_UNIT_PX = (DEFAULT_VIEWPORT_HEIGHT_PX / 100).toFixed(2);

function isCssIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z0-9_-]/.test(ch);
}

function isCssDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function readBalancedParen(input: string, start: number): number {
  let i = start;
  let depth = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < input.length) {
        if (input[i] === '\\') i += 2;
        else if (input[i] === q) {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return input.length;
}

function rewriteCssViewportUnits(css: string, inHtmlAttr = false): string {
  // Token-aware CSS scanner that rewrites viewport-height length values (vh/svh/lvh/dvh)
  // to calc(N*var(--ailora-vh,8.20px)) without corrupting identifiers, comments, quoted strings,
  // entity-quoted attribute strings, url(...), attribute selectors [...], @media/@supports
  // preludes, unary '+', or scientific notation.
  let out = '';
  let i = 0;
  const len = css.length;
  const vhFallback = `${DEFAULT_VH_UNIT_PX}px`;

  while (i < len) {
    const ch = css[i];
    // CSS comments
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      out += css.slice(i, stop);
      i = stop;
      continue;
    }
    // Quoted CSS strings
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < len) {
        if (css[j] === '\\') j += 2;
        else if (css[j] === q) {
          j += 1;
          break;
        } else j += 1;
      }
      out += css.slice(i, j);
      i = j;
      continue;
    }
    // Entity-escaped quotes inside HTML style="..." attributes
    if (inHtmlAttr && ch === '&') {
      const ent = /^(&quot;|&#39;|&#x27;)/i.exec(css.slice(i));
      if (ent?.[1]) {
        const marker = ent[1];
        const closeIdx = css.toLowerCase().indexOf(marker.toLowerCase(), i + marker.length);
        const stop = closeIdx === -1 ? len : closeIdx + marker.length;
        out += css.slice(i, stop);
        i = stop;
        continue;
      }
    }
    // Attribute selectors [...]
    if (ch === '[') {
      let j = i + 1;
      while (j < len) {
        if (css[j] === '"' || css[j] === "'") {
          const q = css[j];
          j += 1;
          while (j < len) {
            if (css[j] === '\\') j += 2;
            else if (css[j] === q) {
              j += 1;
              break;
            } else j += 1;
          }
          continue;
        }
        if (css[j] === ']') {
          j += 1;
          break;
        }
        j += 1;
      }
      out += css.slice(i, j);
      i = j;
      continue;
    }
    // @media / @supports / @container preludes (var() is invalid inside query features)
    if (ch === '@' && !isCssIdentChar(css[i - 1])) {
      const atMatch = /^@(?:media|supports|container)\b/i.exec(css.slice(i));
      if (atMatch) {
        let j = i + atMatch[0].length;
        while (j < len && css[j] !== '{' && css[j] !== ';') {
          if (css[j] === '"' || css[j] === "'") {
            const q = css[j];
            j += 1;
            while (j < len) {
              if (css[j] === '\\') j += 2;
              else if (css[j] === q) {
                j += 1;
                break;
              } else j += 1;
            }
            continue;
          }
          if (css[j] === '/' && css[j + 1] === '*') {
            const end = css.indexOf('*/', j + 2);
            j = end === -1 ? len : end + 2;
            continue;
          }
          j += 1;
        }
        out += css.slice(i, j);
        i = j;
        continue;
      }
    }
    // url(...) values (quoted or unquoted)
    if ((ch === 'u' || ch === 'U') && !isCssIdentChar(css[i - 1])) {
      if (css.slice(i, i + 4).toLowerCase() === 'url(') {
        const stop = readBalancedParen(css, i + 3);
        out += css.slice(i, stop);
        i = stop;
        continue;
      }
    }
    // Numeric viewport-height length token with strict leading/trailing boundaries
    if (
      (ch === '-' || ch === '+' || ch === '.' || isCssDigit(ch)) &&
      !isCssIdentChar(css[i - 1]) &&
      css[i - 1] !== '.' &&
      css[i - 1] !== '#'
    ) {
      const numMatch = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))/.exec(css.slice(i));
      if (numMatch?.[1]) {
        const num = numMatch[1];
        const afterNum = i + num.length;
        // Preserve scientific notation tokens verbatim (e.g. 1e2vh)
        if (
          (css[afterNum] === 'e' || css[afterNum] === 'E') &&
          /^[+-]?\d/.test(css.slice(afterNum + 1))
        ) {
          const expMatch = /^[eE][+-]?\d+[a-zA-Z%]*/.exec(css.slice(afterNum));
          const stop = afterNum + (expMatch?.[0].length ?? 1);
          out += css.slice(i, stop);
          i = stop;
          continue;
        }
        const unitMatch = /^(?:s|l|d)?vh(?![a-zA-Z0-9_-])/i.exec(css.slice(afterNum));
        if (unitMatch) {
          const cleanNum = num.startsWith('+') ? num.slice(1) : num;
          out += `calc(${cleanNum}*var(--ailora-vh,${vhFallback}))`;
          i = afterNum + unitMatch[0].length;
          continue;
        }
        out += num;
        i = afterNum;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function findRawTextCloseTag(html: string, start: number, tagName: string): number {
  const needle = `</${tagName}`;
  let idx = start;
  while (idx < html.length) {
    const pos = html.toLowerCase().indexOf(needle, idx);
    if (pos === -1) return -1;
    const after = html[pos + needle.length];
    if (after === '>' || after === '/' || (after !== undefined && /[\s]/.test(after))) {
      return pos;
    }
    idx = pos + needle.length;
  }
  return -1;
}

function rewriteStartTagStyleAttr(tagHtml: string): string {
  // Rewrite exact `style` attribute value inside one HTML start tag; ignores data-style, etc.
  let out = '';
  let i = 0;
  const len = tagHtml.length;
  // Copy `<tagName`
  while (i < len && !/[\s/>]/.test(tagHtml[i]!)) {
    out += tagHtml[i];
    i += 1;
  }
  while (i < len) {
    // Copy whitespace
    while (i < len && /\s/.test(tagHtml[i]!)) {
      out += tagHtml[i];
      i += 1;
    }
    if (i >= len || tagHtml[i] === '>' || tagHtml[i] === '/') {
      out += tagHtml.slice(i);
      break;
    }
    // Read attribute name
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tagHtml[i]!)) i += 1;
    const attrName = tagHtml.slice(nameStart, i);
    out += attrName;
    while (i < len && /\s/.test(tagHtml[i]!)) {
      out += tagHtml[i];
      i += 1;
    }
    if (tagHtml[i] !== '=') continue;
    out += '=';
    i += 1;
    while (i < len && /\s/.test(tagHtml[i]!)) {
      out += tagHtml[i];
      i += 1;
    }
    const isStyle = attrName.toLowerCase() === 'style';
    const quote = tagHtml[i];
    if (quote === '"' || quote === "'") {
      const end = tagHtml.indexOf(quote, i + 1);
      const stop = end === -1 ? len : end;
      const val = tagHtml.slice(i + 1, stop);
      out +=
        quote + (isStyle ? rewriteCssViewportUnits(val, true) : val) + (end === -1 ? '' : quote);
      i = end === -1 ? len : end + 1;
    } else {
      const valStart = i;
      while (i < len && !/[\s>]/.test(tagHtml[i]!)) i += 1;
      const val = tagHtml.slice(valStart, i);
      out += isStyle ? rewriteCssViewportUnits(val, true) : val;
    }
  }
  return out;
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

function rewriteHtmlViewportUnits(html: string): string {
  let out = '';
  let i = 0;
  const len = html.length;
  while (i < len) {
    if (html[i] !== '<') {
      const next = html.indexOf('<', i);
      const stop = next === -1 ? len : next;
      out += html.slice(i, stop);
      i = stop;
      continue;
    }
    // HTML comment
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      const stop = end === -1 ? len : end + 3;
      out += html.slice(i, stop);
      i = stop;
      continue;
    }
    // Start tag
    const tagMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(i));
    if (!tagMatch?.[1]) {
      out += html[i];
      i += 1;
      continue;
    }
    const tagName = tagMatch[1].toLowerCase();
    // Advance to closing '>' respecting quoted attribute values
    let j = i + tagMatch[0].length;
    while (j < len && html[j] !== '>') {
      if (html[j] === '"' || html[j] === "'") {
        const end = html.indexOf(html[j]!, j + 1);
        j = end === -1 ? len : end + 1;
        continue;
      }
      j += 1;
    }
    const tagEnd = j < len ? j + 1 : len;
    const rawStartTag = html.slice(i, tagEnd);
    out += rewriteStartTagStyleAttr(rawStartTag);
    i = tagEnd;

    if (rawStartTag.endsWith('/>')) continue;
    if (tagName === 'script' || tagName === 'textarea' || tagName === 'title') {
      const closePos = findRawTextCloseTag(html, i, tagName);
      if (closePos === -1) {
        out += html.slice(i);
        break;
      }
      const closeEnd = html.indexOf('>', closePos);
      const stop = closeEnd === -1 ? len : closeEnd + 1;
      out += html.slice(i, stop);
      i = stop;
    } else if (tagName === 'style') {
      const closePos = findRawTextCloseTag(html, i, 'style');
      if (closePos === -1) {
        out += rewriteCssViewportUnits(html.slice(i));
        break;
      }
      out += rewriteCssViewportUnits(html.slice(i, closePos));
      const closeEnd = html.indexOf('>', closePos);
      const stop = closeEnd === -1 ? len : closeEnd + 1;
      out += html.slice(closePos, stop);
      i = stop;
    }
  }
  return out;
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
  options?: { readonly preview?: boolean; readonly viewportHeightPx?: number },
): string {
  const isPreview = Boolean(options?.preview);
  const rawVh = options?.viewportHeightPx;
  const clampedViewportH =
    typeof rawVh === 'number' && Number.isFinite(rawVh)
      ? Math.max(480, Math.min(1440, Math.round(rawVh)))
      : DEFAULT_VIEWPORT_HEIGHT_PX;
  const vhUnitPx = (clampedViewportH / 100).toFixed(2);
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
      userBodyAttrStyle = extractBodyStyleAttr(attrs);
      resolvedBody = bodyMatch[2] ?? '';
    } else {
      resolvedBody = boardHtml
        .replace(/<!doctype\b[^>]*>/gi, '')
        .replace(/<\/?(?:html|head)\b[^>]*>/gi, '')
        .replace(/<\/?body\b[^>]*>/gi, '');
    }
  }

  if (!isPreview) {
    userHeadFragments = rewriteHtmlViewportUnits(userHeadFragments);
    userBodyAttrStyle = rewriteCssViewportUnits(userBodyAttrStyle, true);
    resolvedBody = rewriteHtmlViewportUnits(resolvedBody);
  }
  const vhVarDecl = isPreview ? '' : `\n        --ailora-vh:${vhUnitPx}px;`;

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="color-scheme" content="${polarity}" />
    <meta http-equiv="Content-Security-Policy" content="${MICRO_CARD_CSP}" />
    <title>${escapedTitle}</title>
    <style>
      :root {
        color-scheme: ${polarity};${vhVarDecl}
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
