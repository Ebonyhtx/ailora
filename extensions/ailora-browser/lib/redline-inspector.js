/**
 * Structural DOM red-line inspector executed inside the target tab via `chrome.scripting.executeScript`.
 * Must remain self-contained (zero outer closure references) so Chrome can serialize `func.toString()`.
 *
 * Enforces ADR-0112 (S3):
 * - Password / OTP / credit-card fields ALWAYS block for human takeover (even with `allowNonSecret`).
 * - Explicit DELETE formmethod/data-method emits `delete`.
 * - Non-GET form submission with compose body emits `external_send`; other non-GET emits `form_submit`.
 */
export function inspectActionRedLinesInPage(
  act,
  targetRef,
  targetSel,
  rawKey,
  submitFlag,
  allowNonSecret,
) {
  const reg = globalThis.__ailoraRefs;
  const refEl = targetRef && reg instanceof Map ? reg.get(targetRef) : null;
  const el =
    act === 'press_key'
      ? document.activeElement
      : targetRef
        ? refEl && refEl.isConnected
          ? refEl
          : null
        : targetSel
          ? document.querySelector(targetSel)
          : document.activeElement;
  if (!el || !(el instanceof Element)) {
    return { blocked: false, effects: ['read_only'] };
  }

  const isSecretField = (node) => {
    const inputEl =
      node instanceof HTMLInputElement ? node : node.closest ? node.closest('input') : null;
    if (!(inputEl instanceof HTMLInputElement)) return false;
    const t = (inputEl.type || '').toLowerCase();
    if (t === 'password') return true;
    const tokens = (inputEl.getAttribute('autocomplete') || '')
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    return tokens.some(
      (tok) =>
        tok === 'current-password' ||
        tok === 'new-password' ||
        tok === 'one-time-code' ||
        tok.startsWith('cc-'),
    );
  };

  if ((act === 'type' || act === 'click' || act === 'press_key') && isSecretField(el)) {
    return {
      blocked: true,
      reason: 'password_field',
      effects: ['password_field'],
      url: location.href,
      title: document.title || '',
    };
  }

  if (allowNonSecret) {
    return { blocked: false, effects: ['read_only'] };
  }

  const control =
    (el.closest
      ? el.closest('button, input[type="submit"], input[type="image"], a[data-method]')
      : null) || el;

  const effects = [];
  const formMethodAttr = (
    control.getAttribute('formmethod') ||
    control.getAttribute('data-method') ||
    el.getAttribute('formmethod') ||
    el.getAttribute('data-method') ||
    ''
  )
    .toLowerCase()
    .trim();
  if (formMethodAttr === 'delete') {
    effects.push('delete');
  }

  const form =
    ('form' in control && control.form instanceof HTMLFormElement ? control.form : null) ||
    (control.closest ? control.closest('form') : null);
  const isSubmitControl =
    (control instanceof HTMLButtonElement &&
      ((control.getAttribute('type') || '').toLowerCase() === 'submit' ||
        (!control.hasAttribute('type') && Boolean(form)))) ||
    (control instanceof HTMLInputElement &&
      ((control.type || '').toLowerCase() === 'submit' ||
        (control.type || '').toLowerCase() === 'image'));
  const keyStr = String(rawKey || '');
  const isSpaceSubmit =
    act === 'press_key' &&
    isSubmitControl &&
    (keyStr === ' ' || keyStr === 'Space' || keyStr === 'Spacebar');
  const isEnterSubmit =
    Boolean(form) &&
    ((act === 'type' && submitFlag === true) ||
      (act === 'press_key' && (keyStr === 'Enter' || keyStr === '\r' || keyStr === '\n')));

  if (form && ((act === 'click' && isSubmitControl) || isSpaceSubmit || isEnterSubmit)) {
    const method = (formMethodAttr || form.getAttribute('method') || 'get').toLowerCase().trim();
    if (method === 'delete') {
      if (!effects.includes('delete')) effects.push('delete');
    } else if (method === 'post' || method === 'put' || method === 'patch') {
      const hasComposeBody = Boolean(
        form.querySelector(
          'textarea, [contenteditable="true"], [role="textbox"][aria-multiline="true"]',
        ),
      );
      if (hasComposeBody) {
        effects.push('external_send');
      } else {
        effects.push('form_submit');
      }
    }
  }

  if (effects.length > 0) {
    return {
      blocked: true,
      reason: 'red_line_blocked',
      effects,
      url: location.href,
      title: document.title || '',
    };
  }
  return { blocked: false, effects: ['read_only'] };
}
