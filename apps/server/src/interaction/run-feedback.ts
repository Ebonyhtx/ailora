import { TOOL_REGISTRY } from '@ailora/protocol';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CANONICAL_TOOL_NAMES = Object.keys(TOOL_REGISTRY).sort((a, b) => b.length - a.length);
const SNAKE_CASE_TOOL_PATTERN = CANONICAL_TOOL_NAMES.filter((name) => name.includes('_'))
  .map(escapeRegExp)
  .join('|');
const PLAIN_TOOL_PATTERN = CANONICAL_TOOL_NAMES.filter((name) => !name.includes('_'))
  .map(escapeRegExp)
  .join('|');

/**
 * ADR-0041 §6/§8: `containsInternalFailureLeak` is demoted to a last-resort fail-closed guard
 * on final output only. Vocabulary is narrowed to internal identifiers/error codes/paths and
 * tool identifiers; ordinary product words (浏览器/验证/校验/不可用/循环/超时...) are allowed so
 * legitimate model prose is not replaced by fallback. A new leak means the upstream handoff /
 * presentation boundary failed and must be fixed there with a regression test.
 */
const FORBIDDEN_USER_FACING_RE = new RegExp(
  '(?:ERR_[A-Z0-9_]+|errorCode|error_code|worker|sidecar|CDP|loop_guard|loop guard|managed browser|沙箱|sandbox|tool_call|工具调用|acceptance|验收|SQLite|Vault|Router|Steward|Outbox|Prompt Cache|Exception|Traceback|TypeError|ReferenceError|错误码|退出码|堆栈|崩溃|internal_(?:worker_report|failure_note)|\\b(?:run|brd|lib|gol|rtn|msg|thread|card|dg|tr)_[A-Za-z0-9-]{4,}\\b|\\b(?:tasks|library|memory|notes|vault|workspace|logs)/[^\\s]+' +
    (SNAKE_CASE_TOOL_PATTERN ? `|\\b(?:${SNAKE_CASE_TOOL_PATTERN})\\b` : '') +
    ')',
  'i',
);

// Plain tool words such as "write"/"read"/"browser"/"shell" are also everyday English/UI
// vocabulary; only flag them when explicitly named as a callable tool.
const TOOL_INVOCATION_RE = new RegExp(
  `(?:\\b(?:call(?:ing)?|invoke|use)\\s+|(?:调用|使用|运行)\\s*)(?:${PLAIN_TOOL_PATTERN})(?![\\w-])`,
  'i',
);

/** Deterministic last-resort guard: worker internals must never leak into Ailora's voice. */
export function containsInternalFailureLeak(text: string): boolean {
  return FORBIDDEN_USER_FACING_RE.test(text) || TOOL_INVOCATION_RE.test(text);
}
