import { Script } from 'node:vm';
import type { ModelGateway } from '../../llm/index.js';

/**
 * Strips potentially unsafe external script references or nested frames before rendering
 * inside null-origin `<iframe sandbox="allow-scripts">`.
 */
export function sanitizeBoardHtml(rawHtml: string): string {
  return rawHtml
    .replace(/<script\b[^>]*\bsrc\s*=[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .trim();
}

export function containsCspBlockedEval(html: string): boolean {
  return (
    /\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(/.test(html) ||
    /\bset(?:Timeout|Interval)\s*\(\s*['"`]/.test(html)
  );
}

export function extractCleanBoardHtml(rawText: string): string | null {
  let text = rawText.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();

  if (/^<think\b/i.test(text)) {
    const htmlStart = text.search(
      /<!doctype\b|<html\b|<style\b|<article\b|<section\b|<div\b|<main\b/i,
    );
    if (htmlStart > 0) {
      text = text.slice(htmlStart).trim();
    } else {
      return null;
    }
  }

  const openFenceMatch = text.match(/```(?:html|htm)?[ \t]*\r?\n?/i);
  if (openFenceMatch && openFenceMatch.index !== undefined) {
    const afterOpen = text.slice(openFenceMatch.index + openFenceMatch[0].length);
    if (/<[a-z!]/i.test(afterOpen)) {
      text = afterOpen.trim();
    }
  }

  const closingHtmlMatch = text.match(/<\/html>/i);
  if (closingHtmlMatch && closingHtmlMatch.index !== undefined) {
    text = text.slice(0, closingHtmlMatch.index + closingHtmlMatch[0].length).trim();
  } else {
    const trailingFenceMatch = text.match(/\r?\n```[ \t]*(?:\r?\n[\s\S]*)?$/);
    if (trailingFenceMatch && trailingFenceMatch.index !== undefined) {
      text = text.slice(0, trailingFenceMatch.index).trim();
    }
    text = text.replace(/```[ \t]*$/i, '').trim();
  }

  const firstHtmlIdx = text.search(
    /<!doctype\b|<html\b|<head\b|<style\b|<article\b|<section\b|<main\b|<div\b|<form\b|<table\b|<h1\b/i,
  );
  if (firstHtmlIdx > 0) {
    text = text.slice(firstHtmlIdx).trim();
  }

  if (
    text.length < 32 ||
    !text.includes('<') ||
    !/<(?:!doctype|html|style|article|section|main|div|form|table|h1|svg|script)\b/i.test(text)
  ) {
    return null;
  }

  if (/<style\b[^>]*>(?![\s\S]*<\/style>)/i.test(text)) {
    return null;
  }
  if (/<script\b[^>]*>(?![\s\S]*<\/script>)/i.test(text)) {
    return null;
  }
  if (/^(?:<!doctype|<html\b|<head\b)/i.test(text) && !/(?:<\/body>|<\/html>)/i.test(text)) {
    return null;
  }
  if (
    !/<(?:div|main|section|article|form|button|input|table|canvas|svg|h1|h2|h3|p|ul|ol|span|label)\b/i.test(
      text,
    )
  ) {
    return null;
  }

  const headStyles = [...text.matchAll(/<style\b[^>]*>[\s\S]*?<\/style>/gi)].map((m) => m[0]);
  const bodyMatch = text.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch?.[1]) {
    const bodyInner = bodyMatch[1].trim();
    const bodyHasStyles = /<style\b/i.test(bodyInner);
    const missingStyles = bodyHasStyles
      ? ''
      : headStyles.filter((s) => !bodyInner.includes(s)).join('\n');
    return `${missingStyles ? `${missingStyles}\n` : ''}${bodyInner}`.trim();
  }

  return text;
}

export interface InteractiveAppVerification {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly smokeTestedInBrowser: boolean;
}

/**
 * Validates interactive HTML micro-app syntax, CSP compliance, and optional headless
 * browser DOM interactivity before publishing onto the top bookmark ribbon.
 */
export async function verifyInteractiveAppHtml(
  html: string,
  options: { readonly runBrowserSmoke?: boolean | undefined } = {},
): Promise<InteractiveAppVerification> {
  const errors: string[] = [];
  const warnings: string[] = [];

  const sanitized = sanitizeBoardHtml(html);
  if (sanitized.length < 24) {
    errors.push('HTML deliverable is unexpectedly empty.');
  }
  if (containsCspBlockedEval(sanitized)) {
    errors.push('CSP violation: eval(), Function(), or string timers are forbidden.');
  }

  const scripts = [...sanitized.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  scripts.forEach((m, idx) => {
    const code = m[1]?.trim() ?? '';
    if (!code) return;
    try {
      // Parse JS syntax safely without executing code
      new Script(code);
    } catch (err) {
      errors.push(
        `Script block #${idx + 1} syntax error: ${err instanceof Error ? err.message : 'invalid JS'}`,
      );
    }
  });

  if (errors.length > 0 || !options.runBrowserSmoke) {
    return { ok: errors.length === 0, errors, warnings, smokeTestedInBrowser: false };
  }

  try {
    const pw = await import('playwright-core');
    const browser = await pw.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const runtimeErrors: string[] = [];
      page.on('pageerror', (err) => runtimeErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') runtimeErrors.push(msg.text());
      });

      const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"></head><body><script>window.__AILORA_BOARD_STATE__={};window.ailoraBoard={storage:{get:function(k,d){return d;},set:function(){},remove:function(){}},updateState:function(){},citeToChat:function(){}};</script>${sanitized}</body></html>`;
      await page.setContent(doc, { waitUntil: 'domcontentloaded' });
      const interactiveCount = await page.locator('button, input, select').count();
      if (interactiveCount === 0) {
        warnings.push('No interactive button/input elements detected in DOM.');
      }
      if (runtimeErrors.length > 0) {
        errors.push(...runtimeErrors);
      }
      return { ok: errors.length === 0, errors, warnings, smokeTestedInBrowser: true };
    } finally {
      await browser.close();
    }
  } catch {
    warnings.push('Browser smoke check skipped (Chromium binary unavailable in environment).');
    return { ok: errors.length === 0, errors, warnings, smokeTestedInBrowser: false };
  }
}

export interface GenerateBoardHtmlOutcome {
  readonly html: string;
  readonly usedFallback: boolean;
  readonly ok: boolean;
  readonly error?: string | undefined;
}

export async function generateBoardHtmlDetailed(params: {
  readonly gateway: ModelGateway;
  readonly title: string;
  readonly purpose: string;
  readonly existingHtml?: string | undefined;
  readonly traceId: string;
  readonly runId?: string | undefined;
}): Promise<GenerateBoardHtmlOutcome> {
  const { gateway, title, purpose, existingHtml, traceId, runId } = params;
  const gatewayReady = gateway.isTierReady('deep') || gateway.isTierReady('balanced');
  const fallbackHtml = sanitizeBoardHtml(buildFallbackBoardTemplate(title, purpose));

  if (!gatewayReady) {
    if (existingHtml) {
      return {
        html: sanitizeBoardHtml(existingHtml),
        usedFallback: true,
        ok: false,
        error: 'No LLM model configured to update existing app.',
      };
    }
    return { html: fallbackHtml, usedFallback: true, ok: true };
  }

  const systemPrompt = [
    'Return ONLY self-contained HTML (<style> + markup + <script>) with zero markdown fences and zero prose outside the HTML.',
    'Keep CSS clean and concise (under 40 compact CSS rules, total HTML under 220 lines) so full HTML markup and complete <script> always fit well inside output limits.',
    'Never include external CDN links, external scripts, or external URLs, and NEVER call .focus() on initial page load (sandboxed iframes block unactivated autofocus).',
    'CRITICAL CSP RULE: Sandboxed micro-apps forbid eval(), new Function(), Function(...), and string setTimeout/setInterval. ALWAYS write pure JavaScript parsers and functions directly — NEVER use eval or Function constructors.',
    'Design with calm warm paper aesthetics using CSS vars --surface-canvas, --surface-paper, --surface-elevated, --text-primary, --text-secondary, --accent-seal, --border-subtle.',
    'Persist interactive data automatically using window.ailoraBoard.storage.get(key, fallback) / .set(key, val) / .remove(key) (or window.ailoraBoard.updateState(obj) / standard localStorage, which is transparently bridged to persistent server storage), and allow citing results into dialogue via window.ailoraBoard.citeToChat(text).',
    'Do NOT rely on native <form> submission (sandboxed iframes omit allow-forms); wire button type="button" click handlers and Enter keydown listeners directly.',
    'For calculators/evaluators, typing a fresh digit immediately after = starts a new entry cleanly rather than concatenating onto the previous result.',
    'When building fixed bottom toolbars or slide decks, give content containers overflow-y: auto and sufficient bottom padding (at least 96px) so cards never clip behind bottom controls.',
    'Build complete, genuinely usable interactive UI (real buttons, add/toggle/delete actions, keyboard & mouse responsiveness, visible empty/loaded states, clear hierarchy) — never static placeholder mockups.',
  ].join(' ');

  const userPrompt = existingHtml
    ? `Update and improve the existing interactive micro-app "${title}".\nRequested changes: ${purpose}\n\nExisting HTML:\n${existingHtml.slice(0, 16_000)}`
    : `Create a clean, fully functional, warm tactile interactive HTML micro-app titled "${title}" for: ${purpose}`;

  for (const disableReasoning of [false, true]) {
    try {
      const gen = await gateway.generateText({
        tier: 'deep',
        scenario: 'creation',
        plane: 'orchestrator',
        traceId,
        ...(runId !== undefined ? { runId } : {}),
        ...(disableReasoning ? { disableReasoning: true } : {}),
        system: systemPrompt,
        prompt: disableReasoning
          ? `${userPrompt}\n\nRespond IMMEDIATELY with valid self-contained HTML only (no eval, no Function constructor).`
          : userPrompt,
        maxOutputTokens: 16_384,
      });
      const extracted = extractCleanBoardHtml(gen.text);
      if (extracted && !containsCspBlockedEval(extracted)) {
        const verified = await verifyInteractiveAppHtml(extracted);
        if (verified.ok) {
          return {
            html: sanitizeBoardHtml(extracted),
            usedFallback: false,
            ok: true,
          };
        }
      }
    } catch {
      // Retry once without reasoning before falling back
    }
  }

  if (existingHtml) {
    return {
      html: sanitizeBoardHtml(existingHtml),
      usedFallback: true,
      ok: false,
      error:
        'Generated update did not produce valid CSP-safe HTML (contains dynamic eval or incomplete script).',
    };
  }
  return { html: fallbackHtml, usedFallback: true, ok: true };
}

function buildFallbackBoardTemplate(title: string, purpose: string): string {
  const lower = `${title} ${purpose}`.toLowerCase();
  const esc = (s: string) =>
    s.replace(/[<>&"']/g, (ch) => {
      if (ch === '<') return '&lt;';
      if (ch === '>') return '&gt;';
      if (ch === '&') return '&amp;';
      if (ch === '"') return '&quot;';
      return '&#39;';
    });

  if (/计算器|calculator|calc|算术|汇率/.test(lower)) {
    return `<style>
  .calc-shell{max-width:340px;margin:8px auto;padding:18px;border-radius:18px;background:var(--surface-paper);border:1px solid var(--border-subtle)}
  .calc-screen{padding:14px 16px;border-radius:12px;background:var(--surface-canvas);border:1px solid var(--border-subtle);text-align:right;margin-bottom:12px}
  .calc-expr{min-height:18px;font-size:12px;color:var(--text-secondary)}
  .calc-val{font-size:28px;font-weight:600;font-family:var(--ailora-font-mono,monospace);word-break:break-all}
  .calc-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
  .calc-btn{height:44px;border-radius:10px;border:1px solid var(--border-subtle);background:var(--surface-canvas);color:var(--text-primary);font-size:16px;cursor:pointer}
  .calc-btn.eq{background:var(--accent-seal);color:#fff;border-color:transparent}
  .calc-btn.op{background:var(--surface-elevated);font-weight:500}
</style>
<div class="calc-shell">
  <div class="calc-screen">
    <div class="calc-expr" id="calcExpr"></div>
    <div class="calc-val" id="calcVal">0</div>
  </div>
  <div class="calc-grid">
    <button type="button" class="calc-btn op" onclick="press('C')">C</button>
    <button type="button" class="calc-btn op" onclick="press('(')">(</button>
    <button type="button" class="calc-btn op" onclick="press(')')">)</button>
    <button type="button" class="calc-btn op" onclick="press('/')">÷</button>
    <button type="button" class="calc-btn" onclick="press('7')">7</button>
    <button type="button" class="calc-btn" onclick="press('8')">8</button>
    <button type="button" class="calc-btn" onclick="press('9')">9</button>
    <button type="button" class="calc-btn op" onclick="press('*')">×</button>
    <button type="button" class="calc-btn" onclick="press('4')">4</button>
    <button type="button" class="calc-btn" onclick="press('5')">5</button>
    <button type="button" class="calc-btn" onclick="press('6')">6</button>
    <button type="button" class="calc-btn op" onclick="press('-')">-</button>
    <button type="button" class="calc-btn" onclick="press('1')">1</button>
    <button type="button" class="calc-btn" onclick="press('2')">2</button>
    <button type="button" class="calc-btn" onclick="press('3')">3</button>
    <button type="button" class="calc-btn op" onclick="press('+')">+</button>
    <button type="button" class="calc-btn" onclick="press('0')">0</button>
    <button type="button" class="calc-btn" onclick="press('.')">.</button>
    <button type="button" class="calc-btn op" onclick="press('BK')">⌫</button>
    <button type="button" class="calc-btn eq" onclick="press('=')">=</button>
  </div>
</div>
<script>
  var expr = '';
  function tokenize(s){
    var out=[], i=0;
    while(i<s.length){
      var c=s[i];
      if(c===' '){i++;continue;}
      if((c>='0'&&c<='9')||c==='.'||(c==='-'&&(out.length===0||typeof out[out.length-1]==='string'&&'+-*/('.indexOf(out[out.length-1])>=0))){
        var j=i+(c==='-'?1:0);
        while(j<s.length&&((s[j]>='0'&&s[j]<='9')||s[j]==='.')) j++;
        var num=parseFloat(s.slice(i,j));
        if(isNaN(num)) return null;
        out.push(num); i=j;
      } else if('+-*/()'.indexOf(c)>=0){ out.push(c); i++; }
      else return null;
    }
    return out;
  }
  function evalExpr(s){
    var tk=tokenize(s); if(!tk||!tk.length) return NaN;
    var pos=0;
    function parseE(){ var v=parseT(); while(pos<tk.length&&(tk[pos]==='+'||tk[pos]==='-')){ var op=tk[pos++]; var r=parseT(); v=op==='+'?v+r:v-r; } return v; }
    function parseT(){ var v=parseF(); while(pos<tk.length&&(tk[pos]==='*'||tk[pos]==='/')){ var op=tk[pos++]; var r=parseF(); v=op==='*'?v*r:v/r; } return v; }
    function parseF(){ if(tk[pos]==='('){ pos++; var v=parseE(); if(tk[pos]===')') pos++; return v; } return typeof tk[pos]==='number'?tk[pos++]:NaN; }
    var res=parseE();
    return pos===tk.length?res:NaN;
  }
  function press(k){
    var exprEl=document.getElementById('calcExpr');
    var valEl=document.getElementById('calcVal');
    if(k==='C'){ expr=''; exprEl.textContent=''; valEl.textContent='0'; return; }
    if(k==='BK'){ expr=expr.slice(0,-1); exprEl.textContent=expr; valEl.textContent=expr||'0'; return; }
    if(k==='='){
      var r=evalExpr(expr);
      if(!isFinite(r)){ valEl.textContent='有误'; return; }
      var clean=String(Math.round(r*1e10)/1e10);
      exprEl.textContent=expr+' =';
      valEl.textContent=clean;
      expr=clean;
      if(window.ailoraBoard&&window.ailoraBoard.updateState) window.ailoraBoard.updateState({lastResult:clean});
      return;
    }
    expr+=k; exprEl.textContent=expr; valEl.textContent=expr;
  }
</script>`;
  }

  return `<article>
  <p style="margin-top:0;color:var(--text-secondary)">${esc(purpose)}</p>
  <div style="display:flex;gap:8px;margin:12px 0">
    <input id="noteInput" type="text" placeholder="写下一条记录…" style="flex:1;padding:10px;border-radius:10px;border:1px solid var(--border-subtle);background:var(--surface-paper);color:var(--text-primary)" />
    <button type="button" onclick="addEntry()">添上</button>
  </div>
  <ul id="entries" style="padding-left:18px;line-height:1.8"></ul>
  <script>
    var list = Array.isArray((window.__AILORA_BOARD_STATE__ || {}).entries) ? window.__AILORA_BOARD_STATE__.entries.slice() : [];
    function renderEntries() {
      var ul = document.getElementById('entries');
      ul.innerHTML = '';
      list.forEach(function(item) {
        var li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
      });
    }
    renderEntries();
    function addEntry() {
      var el = document.getElementById('noteInput');
      var v = (el.value || '').trim();
      if (!v) return;
      list.push(v);
      el.value = '';
      renderEntries();
      if (window.ailoraBoard && window.ailoraBoard.updateState) {
        window.ailoraBoard.updateState({ entries: list });
      }
    }
  </script>
</article>`;
}
