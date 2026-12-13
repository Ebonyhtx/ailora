import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  BoardManifestSchema,
  SopSpecSchema,
  type SopSpec,
  type StepExecutionResult,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import type { RunRow, RunStore } from './checkpointer.js';
import { BoundedReactRunner } from './react-runner.js';
import { SopDagRunner } from './sop-runner.js';

export type BuiltInSopId = 'sop.digest.daily' | 'sop.review.weekly' | 'sop.library.triage';

export interface BuiltInSopCatalogItem {
  readonly id: BuiltInSopId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly spec: SopSpec;
}

export const BUILT_IN_SOPS: readonly BuiltInSopCatalogItem[] = [
  {
    id: 'sop.digest.daily',
    titleZh: '每日案头晨报',
    titleEn: 'Daily Desk Digest',
    spec: SopSpecSchema.parse({
      schema_version: '1.0',
      sop_id: 'sop.digest.daily',
      title: '每日案头晨报',
      description: 'Gather recent notes, sparks, and memories into a calm desk digest.',
      constraints: { max_cost_usd: 0.25, timeout_ms: 180_000, durability: 'async' },
      steps: [
        {
          step_id: 'collect_context',
          name: '汇总近况与惦记',
          capability: 'steward.context.read',
          depends_on: [],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'synthesize_digest',
          name: '拟写晨间摘要',
          capability: 'llm.fast_cheap.generate',
          depends_on: ['collect_context'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'publish_digest',
          name: '归档并递交轻声提示',
          capability: 'interaction.digest.publish',
          depends_on: ['synthesize_digest'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
      ],
    }),
  },
  {
    id: 'sop.review.weekly',
    titleZh: '每周回顾手记',
    titleEn: 'Weekly Reflection Review',
    spec: SopSpecSchema.parse({
      schema_version: '1.0',
      sop_id: 'sop.review.weekly',
      title: '每周回顾手记',
      description: 'Compile weekly reflection letter grounded in stored memories and goals.',
      constraints: { max_cost_usd: 0.4, timeout_ms: 240_000, durability: 'async' },
      steps: [
        {
          step_id: 'collect_week_context',
          name: '梳理过去七天行迹与记忆',
          capability: 'steward.context.read',
          depends_on: [],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'compose_reflection',
          name: '整理一周复盘信笺',
          capability: 'llm.balanced.generate',
          depends_on: ['collect_week_context'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'archive_review',
          name: '放入 Ailora 的家并记入对话',
          capability: 'library.markdown.save',
          depends_on: ['compose_reflection'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
      ],
    }),
  },
  {
    id: 'sop.library.triage',
    titleZh: '整理惦记与留存文档',
    titleEn: 'Sparks & Library Triage',
    spec: SopSpecSchema.parse({
      schema_version: '1.0',
      sop_id: 'sop.library.triage',
      title: '整理惦记与留存文档',
      description: 'Organize pending sparks and summarize saved library items.',
      constraints: { max_cost_usd: 0.25, timeout_ms: 180_000, durability: 'async' },
      steps: [
        {
          step_id: 'scan_items',
          name: '清点尚未整理的惦记与文档',
          capability: 'steward.sparks.read',
          depends_on: [],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'apply_triage',
          name: '归纳主题并生成整理目录',
          capability: 'library.triage.apply',
          depends_on: ['scan_items'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
      ],
    }),
  },
];

const SOP_LOOKUP = new Map<string, BuiltInSopCatalogItem>(
  BUILT_IN_SOPS.map((item) => [item.id, item]),
);

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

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

  // Strip unclosed leading <think> block if an HTML tag follows cleanly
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

  // Handle fenced code blocks even when preceded by English/Chinese prose OR missing closing fence
  // without breaking on backticks inside <script> template literals.
  const openFenceMatch = text.match(/```(?:html|htm)?[ \t]*\r?\n?/i);
  if (openFenceMatch && openFenceMatch.index !== undefined) {
    const afterOpen = text.slice(openFenceMatch.index + openFenceMatch[0].length);
    const hasTagAfterOpen = /<[a-z!]/i.test(afterOpen);
    if (hasTagAfterOpen) {
      text = afterOpen.trim();
    }
  }

  // Truncate cleanly at closing </html> if the model appended prose after the document
  const closingHtmlMatch = text.match(/<\/html>/i);
  if (closingHtmlMatch && closingHtmlMatch.index !== undefined) {
    text = text.slice(0, closingHtmlMatch.index + closingHtmlMatch[0].length).trim();
  } else {
    // Strip trailing markdown fence line (and any trailing explanation after the closing fence)
    const trailingFenceMatch = text.match(/\r?\n```[ \t]*(?:\r?\n[\s\S]*)?$/);
    if (trailingFenceMatch && trailingFenceMatch.index !== undefined) {
      text = text.slice(0, trailingFenceMatch.index).trim();
    }
    text = text.replace(/```[ \t]*$/i, '').trim();
  }

  // Strip any remaining leading prose before the first HTML document/root element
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

  // Reject truncated HTML with unclosed <style> or <script> tags
  if (/<style\b[^>]*>(?![\s\S]*<\/style>)/i.test(text)) {
    return null;
  }
  if (/<script\b[^>]*>(?![\s\S]*<\/script>)/i.test(text)) {
    return null;
  }
  // Reject incomplete full-document HTML truncated before closing </body> or </html>
  if (/^(?:<!doctype|<html\b|<head\b)/i.test(text) && !/(?:<\/body>|<\/html>)/i.test(text)) {
    return null;
  }
  // Require at least one visible DOM body tag (reject style/head-only fragments)
  if (
    !/<(?:div|main|section|article|form|button|input|table|canvas|svg|h1|h2|h3|p|ul|ol|span|label)\b/i.test(
      text,
    )
  ) {
    return null;
  }

  // If the model produced a complete <html> document, preserve <style> from <head> + <body> contents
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
    'Keep CSS clean and concise (under 40 compact CSS rules, total HTML under 180 lines) so full HTML markup and complete <script> always fit well inside output limits.',
    'Never include external CDN links, external scripts, or external URLs, and NEVER call .focus() on initial page load (sandboxed iframes block unactivated autofocus).',
    'CRITICAL CSP RULE: Sandboxed micro-apps forbid eval(), new Function(), Function(...), and string setTimeout/setInterval. ALWAYS write pure JavaScript parsers and functions directly — NEVER use eval or Function constructors.',
    'Design with calm warm paper aesthetics using CSS vars --surface-canvas, --surface-paper, --surface-elevated, --text-primary, --text-secondary, --accent-seal, --border-subtle.',
    'Persist interactive data automatically using window.ailoraBoard.storage.get(key, fallback) / .set(key, val) / .remove(key) (or window.ailoraBoard.updateState(obj) / standard localStorage, which is transparently bridged to persistent server storage), and allow citing results into dialogue via window.ailoraBoard.citeToChat(text).',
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
        return {
          html: sanitizeBoardHtml(extracted),
          usedFallback: false,
          ok: true,
        };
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
        'Generated update did not produce valid CSP-safe HTML (contains dynamic eval or incomplete script). Supply complete html_code directly.',
    };
  }
  return { html: fallbackHtml, usedFallback: true, ok: true };
}

export async function generateBoardHtmlWithGateway(params: {
  readonly gateway: ModelGateway;
  readonly title: string;
  readonly purpose: string;
  readonly existingHtml?: string | undefined;
  readonly traceId: string;
  readonly runId?: string | undefined;
}): Promise<string> {
  const outcome = await generateBoardHtmlDetailed(params);
  return outcome.html;
}

function buildFallbackBoardTemplate(title: string, purpose: string): string {
  const lower = `${title} ${purpose}`.toLowerCase();
  const esc = (s: string) =>
    s.replace(/[<>&"']/g, (ch) => {
      const m: Record<string, string> = {
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        '"': '&quot;',
        "'": '&#39;',
      };
      return m[ch] ?? ch;
    });

  if (/计算器|calc|算术|加减乘除/.test(lower)) {
    return `<style>
  .calc-shell{max-width:340px;margin:8px auto;padding:18px;border-radius:18px;background:var(--surface-paper);border:1px solid var(--border-subtle);font-family:inherit}
  .calc-screen{padding:14px 16px;border-radius:14px;background:var(--surface-canvas);border:1px solid var(--border-subtle);text-align:right;margin-bottom:14px}
  .calc-expr{min-height:18px;font-size:12px;color:var(--text-secondary)}
  .calc-val{font-size:28px;font-weight:600;word-break:break-all;margin-top:4px;font-family:var(--ailora-font-mono,monospace)}
  .calc-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
  .calc-btn{padding:12px 0;border-radius:12px;border:1px solid var(--border-subtle);background:var(--surface-canvas);color:var(--text-primary);font-size:15px;cursor:pointer}
  .calc-btn.op{color:var(--accent-seal);font-weight:600}
  .calc-btn.eq{background:var(--accent-seal);color:#fff;border-color:var(--accent-seal);grid-column:span 2;font-weight:600}
</style>
<div class="calc-shell">
  <div class="calc-screen"><div class="calc-expr" id="expr"></div><div class="calc-val" id="val">0</div></div>
  <div class="calc-grid">
    <button class="calc-btn op" type="button" onclick="clr()">AC</button>
    <button class="calc-btn op" type="button" onclick="del()">⌫</button>
    <button class="calc-btn op" type="button" onclick="op('%')">%</button>
    <button class="calc-btn op" type="button" onclick="op('/')">÷</button>
    <button class="calc-btn" type="button" onclick="num('7')">7</button>
    <button class="calc-btn" type="button" onclick="num('8')">8</button>
    <button class="calc-btn" type="button" onclick="num('9')">9</button>
    <button class="calc-btn op" type="button" onclick="op('*')">×</button>
    <button class="calc-btn" type="button" onclick="num('4')">4</button>
    <button class="calc-btn" type="button" onclick="num('5')">5</button>
    <button class="calc-btn" type="button" onclick="num('6')">6</button>
    <button class="calc-btn op" type="button" onclick="op('-')">−</button>
    <button class="calc-btn" type="button" onclick="num('1')">1</button>
    <button class="calc-btn" type="button" onclick="num('2')">2</button>
    <button class="calc-btn" type="button" onclick="num('3')">3</button>
    <button class="calc-btn op" type="button" onclick="op('+')">+</button>
    <button class="calc-btn" type="button" onclick="num('0')">0</button>
    <button class="calc-btn" type="button" onclick="num('.')">.</button>
    <button class="calc-btn eq" type="button" onclick="eq()">=</button>
  </div>
  <div style="margin-top:12px;display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--text-secondary)">
    <span id="hist"></span>
    <button class="calc-btn" style="padding:6px 12px;font-size:12px" type="button" onclick="cite()">记入对话</button>
  </div>
</div>
<script>
  var s = window.__AILORA_BOARD_STATE__ || {};
  var expr = typeof s.expr === 'string' ? s.expr : '';
  var cur = typeof s.cur === 'string' ? s.cur : '0';
  var lastHist = typeof s.lastHist === 'string' ? s.lastHist : '';
  var errMsg = '';
  function draw(){
    document.getElementById('expr').textContent = expr;
    document.getElementById('val').textContent = errMsg || cur;
    document.getElementById('hist').textContent = lastHist;
  }
  function save(){
    if(window.ailoraBoard && window.ailoraBoard.storage){
      window.ailoraBoard.storage.set('expr', expr);
      window.ailoraBoard.storage.set('cur', cur);
      window.ailoraBoard.storage.set('lastHist', lastHist);
    } else if(window.ailoraBoard){
      window.ailoraBoard.updateState({expr:expr,cur:cur,lastHist:lastHist});
    }
  }
  function evalExpr(raw){
    var tokens = [];
    var i = 0;
    while (i < raw.length) {
      var ch = raw.charAt(i);
      if (ch === ' ' || ch === '\t') { i++; continue; }
      if ('+-*/%()'.indexOf(ch) !== -1) { tokens.push(ch); i++; continue; }
      if ((ch >= '0' && ch <= '9') || ch === '.') {
        var numStr = '';
        var dots = 0;
        while (i < raw.length && ((raw.charAt(i) >= '0' && raw.charAt(i) <= '9') || raw.charAt(i) === '.')) {
          if (raw.charAt(i) === '.') dots++;
          if (dots > 1) return NaN;
          numStr += raw.charAt(i);
          i++;
        }
        var parsed = Number(numStr);
        if (!Number.isFinite(parsed)) return NaN;
        tokens.push(parsed);
        continue;
      }
      return NaN;
    }
    if (!tokens.length) return 0;
    var pos = 0;
    function peek(){ return tokens[pos]; }
    function next(){ return tokens[pos++]; }
    function parsePrimary(){
      var tok = peek();
      if (tok === '+' || tok === '-') {
        next();
        var u = parsePrimary();
        return tok === '-' ? -u : u;
      }
      if (tok === '(') {
        next();
        var inner = parseAddSub();
        if (peek() !== ')') return NaN;
        next();
        return inner;
      }
      if (typeof tok === 'number') { next(); return tok; }
      return NaN;
    }
    function parseFactor(){
      var val = parsePrimary();
      while (peek() === '%') { next(); val = val / 100; }
      return val;
    }
    function parseMulDiv(){
      var left = parseFactor();
      while (peek() === '*' || peek() === '/') {
        var opTok = next();
        var right = parseFactor();
        if (opTok === '/') {
          if (right === 0) return Infinity;
          left = left / right;
        } else {
          left = left * right;
        }
      }
      return left;
    }
    function parseAddSub(){
      var left = parseMulDiv();
      while (peek() === '+' || peek() === '-') {
        var opTok = next();
        var right = parseMulDiv();
        left = opTok === '+' ? left + right : left - right;
      }
      return left;
    }
    var out = parseAddSub();
    if (pos !== tokens.length) return NaN;
    return out;
  }
  function num(ch){
    errMsg = '';
    if(cur==='0'&&ch!=='.') cur=ch;
    else if(!(ch==='.'&&cur.includes('.'))) cur+=ch;
    draw();
  }
  function op(o){
    errMsg = '';
    if (o === '%') {
      var pVal = Number(cur);
      if (Number.isFinite(pVal)) {
        cur = String(Math.round((pVal / 100) * 1e10) / 1e10);
        draw(); save();
      }
      return;
    }
    expr = (expr ? expr + ' ' : '') + cur + ' ' + o;
    cur = '0';
    draw();
  }
  function clr(){ errMsg=''; expr=''; cur='0'; draw(); save(); }
  function del(){ errMsg=''; cur = cur.length > 1 ? cur.slice(0,-1) : '0'; draw(); }
  function eq(){
    var full = (expr ? expr + ' ' : '') + cur;
    var ans = evalExpr(full);
    if (ans === Infinity || ans === -Infinity) {
      errMsg = '除数不能为 0'; expr = ''; cur = '0'; draw(); save(); return;
    }
    if (typeof ans === 'number' && Number.isFinite(ans)) {
      var cleanAns = Math.round(ans * 1e10) / 1e10;
      lastHist = full + ' = ' + cleanAns; expr = ''; cur = String(cleanAns);
      draw(); save();
    } else {
      errMsg = '算式有误'; draw();
    }
  }
  function cite(){ if(window.ailoraBoard) window.ailoraBoard.citeToChat('计算结果：' + (lastHist || cur)); }
  window.addEventListener('keydown', function(e){
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key >= '0' && e.key <= '9') { num(e.key); }
    else if (e.key === '.') { num('.'); }
    else if (e.key === '+' || e.key === '-' || e.key === '*' || e.key === '/') { e.preventDefault(); op(e.key); }
    else if (e.key === '%') { op('%'); }
    else if (e.key === 'Enter' || e.key === '=') { e.preventDefault(); eq(); }
    else if (e.key === 'Backspace') { e.preventDefault(); del(); }
    else if (e.key === 'Escape') { e.preventDefault(); clr(); }
  });
  draw();
</script>`;
  }

  if (/随机|抽签|转盘|决定|骰子|random|dice|wheel|pick/.test(lower)) {
    return `<style>
  .rnd-shell{max-width:460px;margin:8px auto;padding:18px;border-radius:18px;background:var(--surface-paper);border:1px solid var(--border-subtle)}
  .rnd-result{margin:14px 0;padding:20px;border-radius:14px;background:var(--surface-canvas);border:1px solid var(--border-subtle);text-align:center;font-size:24px;font-weight:600;color:var(--accent-seal);min-height:72px;display:flex;align-items:center;justify-content:center}
  .rnd-row{display:flex;gap:8px;margin-bottom:10px}
  .rnd-chip{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:999px;background:var(--surface-canvas);border:1px solid var(--border-subtle);font-size:13px;margin:4px}
</style>
<div class="rnd-shell">
  <p style="margin:0 0 8px;color:var(--text-secondary);font-size:13px">${esc(purpose)}</p>
  <div class="rnd-result" id="picked">点一下试试看</div>
  <div class="rnd-row">
    <button type="button" onclick="pickOne()" style="flex:1;padding:10px;border-radius:12px;border:0;background:var(--accent-seal);color:#fff;cursor:pointer;font-size:14px">随机抽一个</button>
    <button type="button" onclick="citePicked()" style="padding:10px 14px;border-radius:12px;border:1px solid var(--border-subtle);background:var(--surface-canvas);color:var(--text-primary);cursor:pointer;font-size:13px">记入对话</button>
  </div>
  <div class="rnd-row" style="margin-top:14px">
    <input id="optIn" type="text" placeholder="添加选项…" style="flex:1;padding:8px 12px;border-radius:10px;border:1px solid var(--border-subtle);background:var(--surface-canvas);color:var(--text-primary)" />
    <button type="button" onclick="addOpt()" style="padding:8px 14px;border-radius:10px;border:1px solid var(--border-subtle);background:var(--surface-canvas);color:var(--text-primary);cursor:pointer">添上</button>
  </div>
  <div id="opts"></div>
</div>
<script>
  var st = window.__AILORA_BOARD_STATE__ || {};
  var opts = Array.isArray(st.opts) && st.opts.length ? st.opts.slice() : ['散步十五分钟', '泡一杯热茶', '读几页书', '早点休息'];
  var lastPicked = typeof st.lastPicked === 'string' ? st.lastPicked : '';
  function sync(){
    var box = document.getElementById('opts'); box.innerHTML = '';
    opts.forEach(function(item, idx){
      var span = document.createElement('span'); span.className='rnd-chip';
      span.textContent = item + ' ';
      var x = document.createElement('button'); x.type='button'; x.textContent='×';
      x.style.cssText='border:0;background:transparent;cursor:pointer;color:var(--text-secondary);padding:0 2px';
      x.onclick=function(){ opts.splice(idx,1); sync(); save(); };
      span.appendChild(x); box.appendChild(span);
    });
    if(lastPicked) document.getElementById('picked').textContent = lastPicked;
  }
  function save(){ if(window.ailoraBoard) window.ailoraBoard.updateState({opts:opts,lastPicked:lastPicked}); }
  function addOpt(){ var el=document.getElementById('optIn'); var v=(el.value||'').trim(); if(!v)return; opts.push(v); el.value=''; sync(); save(); }
  function pickOne(){
    if(!opts.length) return;
    var el=document.getElementById('picked'); var step=0;
    var timer=setInterval(function(){
      step++; el.textContent = opts[Math.floor(Math.random()*opts.length)];
      if(step>=10){ clearInterval(timer); lastPicked = el.textContent; save(); }
    }, 55);
  }
  function citePicked(){ if(window.ailoraBoard && lastPicked) window.ailoraBoard.citeToChat('在「${esc(title)}」里抽到了：' + lastPicked); }
  sync();
</script>`;
  }

  if (/番茄|专注|计时|timer|pomodoro/.test(lower)) {
    return `<article>
  <p style="margin-top:0;color:var(--text-secondary)">${esc(purpose)}</p>
  <div style="margin:18px 0;font-size:36px;font-family:var(--ailora-font-mono, monospace)" id="clock">25:00</div>
  <div style="display:flex;gap:8px;flex-wrap:wrap">
    <button type="button" onclick="startTimer()">开始专注</button>
    <button type="button" onclick="resetTimer()">重置</button>
    <button type="button" onclick="window.ailoraBoard.citeToChat('我在「${esc(title)}」里开启了一轮专注')">记入对话</button>
  </div>
  <script>
    var sec = 1500, handle = null;
    function render() {
      var m = String(Math.floor(sec / 60)).padStart(2, '0');
      var s = String(sec % 60).padStart(2, '0');
      document.getElementById('clock').textContent = m + ':' + s;
    }
    function startTimer() {
      if (handle) return;
      handle = setInterval(function(){ if (sec > 0) { sec--; render(); } else { clearInterval(handle); handle = null; } }, 1000);
    }
    function resetTimer() {
      clearInterval(handle); handle = null; sec = 1500; render();
    }
  </script>
</article>`;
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

export class BuiltInRunWorker {
  private readonly inFlightRunIds = new Set<string>();
  private readonly sopRunner: SopDagRunner;
  private readonly reactRunner: BoundedReactRunner;

  private readonly dataDir?: string | undefined;

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
    private readonly gateway: ModelGateway,
    private readonly onEventsFlushed?: (() => void) | undefined,
    options?: { readonly dataDir?: string | undefined },
  ) {
    this.dataDir = options?.dataDir;
    this.sopRunner = new SopDagRunner(db, store);
    this.reactRunner = new BoundedReactRunner(db, store, gateway);
  }

  async drainQueuedRuns(limit = 3): Promise<number> {
    const queued = this.db
      .prepare("SELECT * FROM runs WHERE status = 'queued' ORDER BY created_at ASC LIMIT ?")
      .all(limit) as unknown as RunRow[];

    let executed = 0;
    for (const run of queued) {
      if (this.inFlightRunIds.has(run.id)) continue;
      this.inFlightRunIds.add(run.id);
      try {
        await this.executeRun(run);
        executed += 1;
      } finally {
        this.inFlightRunIds.delete(run.id);
      }
    }
    return executed;
  }

  private async executeRun(run: RunRow): Promise<void> {
    const sopItem = run.sop_id ? SOP_LOOKUP.get(run.sop_id) : undefined;
    if (run.mode === 'sop' && sopItem) {
      await this.executeBuiltInSop(run, sopItem);
      return;
    }
    await this.executeGeneralOrBoardRun(run);
  }

  private async executeBuiltInSop(run: RunRow, sopItem: BuiltInSopCatalogItem): Promise<void> {
    const result = await this.sopRunner.execute({
      runId: run.id,
      spec: sopItem.spec,
      stepExecutor: async ({ step, attempt, contextByStep }) => {
        if (step.step_id.startsWith('collect') || step.step_id === 'scan_items') {
          const sparks = this.db
            .prepare(
              "SELECT id, content, created_at FROM sparks WHERE status = 'captured' ORDER BY created_at DESC LIMIT 12",
            )
            .all() as Array<{ id: string; content: string; created_at: string }>;
          const claims = this.db
            .prepare(
              "SELECT topic, text FROM claims WHERE status = 'active' ORDER BY salience DESC LIMIT 12",
            )
            .all() as Array<{ topic: string; text: string }>;
          const goals = this.db
            .prepare(
              "SELECT title, status FROM goals WHERE status = 'active' ORDER BY updated_at DESC LIMIT 10",
            )
            .all() as Array<{ title: string; status: string }>;
          return {
            step_id: step.step_id,
            attempt,
            status: 'succeeded',
            summary: `Collected ${sparks.length} sparks, ${claims.length} claims, ${goals.length} goals`,
            outputs: { sparks, claims, goals },
            artifacts: [],
          };
        }

        if (
          step.step_id === 'synthesize_digest' ||
          step.step_id === 'compose_reflection' ||
          step.step_id === 'apply_triage'
        ) {
          const collectKey = Object.keys(contextByStep)[0] ?? '';
          const collected = (contextByStep[collectKey] ?? {}) as {
            sparks?: Array<{ content: string }>;
            claims?: Array<{ topic: string; text: string }>;
            goals?: Array<{ title: string }>;
          };

          const sparkLines = (collected.sparks ?? []).map((s) => `- ${s.content}`).join('\n');
          const claimLines = (collected.claims ?? [])
            .map((c) => `- [${c.topic}] ${c.text}`)
            .join('\n');
          const goalLines = (collected.goals ?? []).map((g) => `- ${g.title}`).join('\n');

          let bodyMd = '';
          if (this.gateway.isTierReady('fast_cheap')) {
            const gen = await this.gateway.generateText({
              tier: sopItem.id === 'sop.review.weekly' ? 'balanced' : 'fast_cheap',
              scenario: 'watch',
              plane: 'orchestrator',
              traceId: run.trace_id,
              runId: run.id,
              system:
                'You are Ailora compiling a calm, concise personal desk note in warm prose Markdown. Stick strictly to the supplied data.',
              prompt: `Task: ${sopItem.titleZh}\nGoals:\n${goalLines || '(none)'}\nSparks:\n${sparkLines || '(none)'}\nMemories:\n${claimLines || '(none)'}`,
            });
            bodyMd = gen.text;
          } else {
            bodyMd = [
              `# ${sopItem.titleZh}`,
              '',
              `### 眼下记挂的「惦记」(${(collected.sparks ?? []).length} 条)`,
              sparkLines || '- 暂无未整理的惦记。',
              '',
              `### 进行中的「要做的事」(${(collected.goals ?? []).length} 项)`,
              goalLines || '- 案头暂未挂起固定事项。',
              '',
              `### 重点记忆锚点 (${(collected.claims ?? []).length} 条)`,
              claimLines || '- 记忆库仍很轻盈。',
            ].join('\n');
          }

          return {
            step_id: step.step_id,
            attempt,
            status: 'succeeded',
            summary: `Composed ${sopItem.titleZh}`,
            outputs: { markdown: bodyMd },
            artifacts: [],
          };
        }

        // publish_digest / archive_review
        const synthKey = Object.keys(contextByStep).at(-1) ?? '';
        const synth = contextByStep[synthKey] as { markdown?: string } | undefined;
        const md = synth?.markdown ?? `${sopItem.titleZh} 已完成。`;

        const nowIso = new Date().toISOString();
        const libId = `lib_${randomUUID()}`;
        if (this.dataDir) {
          const libDir = resolve(this.dataDir, 'library');
          mkdirSync(libDir, { recursive: true });
          writeFileSync(join(libDir, `${libId}.md`), md, 'utf8');
        }

        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `INSERT INTO library_items (
                 id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
               ) VALUES (?, ?, ?, 'markdown', 'text/markdown', ?, ?, ?, '["sop"]', ?)`,
            )
            .run(
              libId,
              run.id,
              sopItem.titleZh,
              sha256Hex(md),
              `library/${libId}.md`,
              Buffer.byteLength(md, 'utf8'),
              nowIso,
            );

          this.db
            .prepare(
              `INSERT INTO attention_queue (
                 id, kind, ref_id, title, urgency, actionability, surface_target, min_focus_mode, created_at
               ) VALUES (?, 'digest', ?, ?, 0.55, 0.5, 'capsule', 'life', ?)`,
            )
            .run(`att_${randomUUID()}`, libId, sopItem.titleZh, nowIso);

          appendEventLog(this.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: libId,
            payload: { title: sopItem.titleZh, run_id: run.id },
            createdAt: nowIso,
          });
        });

        this.postRunReplyToThread(run.thread_id, run.id, md, nowIso);
        return {
          step_id: step.step_id,
          attempt,
          status: 'succeeded',
          summary: `Published ${sopItem.titleZh} to library`,
          outputs: { library_item_id: libId },
          artifacts: [],
        };
      },
    });

    // If last step was apply_triage (which didn't hit publish step branch), persist summary clean too
    if (sopItem.id === 'sop.library.triage' && result.status === 'completed') {
      const hasMsg = this.db
        .prepare('SELECT id FROM messages WHERE run_id = ? AND role = ?')
        .get(run.id, 'ailora');
      if (!hasMsg) {
        this.postRunReplyToThread(
          run.thread_id,
          run.id,
          '「惦记与文档整理」已悄悄在台下收拢好了，随时可以从右上角打开「Ailora 的家」或「惦记」查看。',
        );
      }
    }

    this.onEventsFlushed?.();
  }

  private async executeGeneralOrBoardRun(run: RunRow): Promise<void> {
    const checkpoint = this.store.getLatestCheckpoint(run.id);
    const state = checkpoint ? checkpoint.state : {};
    const intent = typeof state['intent'] === 'string' ? state['intent'] : run.title;
    const isBoardRequest =
      state['action'] === 'create_board' ||
      /^(?:我要创建一个应用|创建一个应用|做个应用|帮我(?:加|建|做|新建|创建)一个?(?:画板|应用)|Help me create (?:a board|an app))/i.test(
        intent,
      ) ||
      intent.includes('画板') ||
      intent.includes('应用');

    if (isBoardRequest) {
      await this.executeBoardCreationRun(run, intent);
      return;
    }

    if (this.gateway.isTierReady('balanced')) {
      try {
        const res = await this.reactRunner.execute({
          runId: run.id,
          traceId: run.trace_id,
          systemPrompt:
            'You are Ailora executing a background task cleanly. Return strict JSON tool_call or finish actions.',
          goalPrompt: intent,
          dispatchTool: async ({ capability, args }): Promise<StepExecutionResult> => {
            if (capability === 'memory.recall') {
              const rows = this.db
                .prepare("SELECT text FROM claims WHERE status = 'active' LIMIT 8")
                .all();
              return {
                step_id: 'memory_recall',
                attempt: 1,
                status: 'succeeded',
                summary: 'Recalled active memory claims',
                outputs: { claims: rows },
                artifacts: [],
              };
            }
            return {
              step_id: capability.replace(/[^a-z0-9_-]/gi, '_'),
              attempt: 1,
              status: 'succeeded',
              summary: `Executed ${capability}`,
              outputs: { noted: capability, args },
              artifacts: [],
            };
          },
        });
        this.postRunReplyToThread(run.thread_id, run.id, res.summary);
        this.onEventsFlushed?.();
        return;
      } catch {
        // Fall through cleanly to local graceful summary below
      }
    }

    // Graceful deterministic fallback when no external LLM key is unlocked/configured yet
    this.store.transitionRun(run.id, 'running', {
      leaseOwner: 'local-orchestrator',
      leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
    });
    const res1 = this.store.reserveStep({
      runId: run.id,
      stepIndex: 0,
      name: '记录任务与上下文',
      capability: 'orchestrator.local',
      idempotencyKey: `${run.id}:prepare`,
    });
    this.store.completeStep(res1.step.id, {
      step_id: 'prepare',
      attempt: 1,
      status: 'succeeded',
      summary: 'Prepared task context locally',
      outputs: { intent, note: 'prepared' },
      artifacts: [],
    });
    this.store.transitionRun(run.id, 'completed', { currentRound: 1, reason: 'local_completed' });
    this.postRunReplyToThread(
      run.thread_id,
      run.id,
      `「${run.title}」已记下并理出头绪；点开右上角设置填好大模型密钥后，就能继续替你深入推进。`,
    );
    this.onEventsFlushed?.();
  }

  private async executeBoardCreationRun(run: RunRow, intent: string): Promise<void> {
    this.store.transitionRun(run.id, 'running', {
      leaseOwner: 'local-orchestrator',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const purpose =
      intent
        .replace(
          /^(?:我要创建一个应用(?:关于)?|创建一个应用(?:关于)?|做个应用|帮我(?:加|建|做|新建|创建)一个?(?:画板|应用)[，,\s]*(?:用来)?|Help me create (?:a board|an app) for\s*)/i,
          '',
        )
        .trim() || '日常随手记';
    const appMode: 'static' | 'interactive' = /原型|报告|对比表|简报|展示|static|report/.test(
      purpose.toLowerCase(),
    )
      ? 'static'
      : 'interactive';
    const shortTitle = purpose.slice(0, 14);
    const boardId = `brd_${randomUUID().slice(0, 12)}`;
    const slug = `board-${boardId.replace(/^brd_/, '')}`;

    const step1 = this.store.reserveStep({
      runId: run.id,
      stepIndex: 0,
      name: `构思画板：${shortTitle}`,
      capability: 'board.design',
      idempotencyKey: `${run.id}:design`,
    });

    const html = await generateBoardHtmlWithGateway({
      gateway: this.gateway,
      title: shortTitle,
      purpose,
      traceId: run.trace_id,
      runId: run.id,
    });

    this.store.completeStep(step1.step.id, {
      step_id: 'design',
      attempt: 1,
      status: 'succeeded',
      summary: `Designed board ${shortTitle}`,
      outputs: { boardId, shortTitle },
      artifacts: [],
    });

    const step2 = this.store.reserveStep({
      runId: run.id,
      stepIndex: 1,
      name: `钉选画板「${shortTitle}」至顶栏`,
      capability: 'board.publish',
      idempotencyKey: `${run.id}:publish`,
    });

    const nowIso = new Date().toISOString();
    BoardManifestSchema.parse({
      schema_version: '1.0',
      id: boardId,
      slug,
      title: shortTitle,
      icon: 'layout-grid',
      kind: 'html_app',
      pinned_to_rail: true,
      entry_path: `library/${boardId}.html`,
      data_bindings: [{ key: 'state', source: 'board_state', readonly: false }],
      allowed_actions: ['quote_to_chat', 'update_board_state'],
    });

    if (this.dataDir) {
      const libDir = resolve(this.dataDir, 'library');
      mkdirSync(libDir, { recursive: true });
      writeFileSync(join(libDir, `${boardId}.html`), html, 'utf8');
    }

    withImmediateTx(this.db, () => {
      const libId = `lib_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, ?, ?, 'html_preview', 'text/html', ?, ?, ?, '["board"]', ?)`,
        )
        .run(
          libId,
          run.id,
          shortTitle,
          sha256Hex(html),
          `library/${boardId}.html`,
          Buffer.byteLength(html, 'utf8'),
          nowIso,
        );

      this.db
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at
           ) VALUES (?, ?, ?, 'layout-grid', 'html_app', 1, 0, ?, ?, ?, ?)`,
        )
        .run(
          boardId,
          slug,
          shortTitle,
          libId,
          JSON.stringify({
            html,
            summary: purpose,
            app_mode: appMode,
            state: {},
            data_bindings: [{ key: 'state', source: 'board_state', readonly: false }],
            allowed_actions: ['quote_to_chat', 'update_board_state'],
          }),
          nowIso,
          nowIso,
        );

      appendEventLog(this.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: boardId,
        payload: { board_id: boardId, slug, title: shortTitle },
        createdAt: nowIso,
      });

      appendAuditLog(this.db, {
        actor: 'system:orchestrator',
        plane: 'orchestrator',
        action: 'board.created',
        targetRef: boardId,
        metadata: { title: shortTitle, run_id: run.id },
        timestamp: nowIso,
      });
    });

    this.store.completeStep(step2.step.id, {
      step_id: 'publish',
      attempt: 1,
      status: 'succeeded',
      summary: `Pinned board ${shortTitle}`,
      outputs: { boardId, published: true },
      artifacts: [],
    });
    this.store.transitionRun(run.id, 'completed', { currentRound: 2, reason: 'board_created' });

    this.postRunReplyToThread(
      run.thread_id,
      run.id,
      `应用「${shortTitle}」已经做好了，我把它放进书签栏了，随时点开就能用。`,
      nowIso,
    );
    this.onEventsFlushed?.();
  }

  private postRunReplyToThread(
    threadId: string,
    runId: string,
    text: string,
    nowIso = new Date().toISOString(),
  ): void {
    const msgId = `msg_${randomUUID()}`;

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
           ) VALUES (?, ?, 'ailora', ?, NULL, ?, 1, ?)`,
        )
        .run(msgId, threadId, JSON.stringify({ text }), runId, nowIso);

      this.db
        .prepare('INSERT INTO messages_fts (message_id, thread_id, body_text) VALUES (?, ?, ?)')
        .run(msgId, threadId, text);

      this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(nowIso, threadId);

      appendEventLog(this.db, {
        eventType: 'message.created',
        entityType: 'message',
        entityId: msgId,
        payload: { message_id: msgId, thread_id: threadId, role: 'ailora', run_id: runId },
        createdAt: nowIso,
      });
    });
  }
}
