import { TOOL_REGISTRY } from '@ailora/protocol';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CANONICAL_TOOL_NAME_PATTERN = Object.keys(TOOL_REGISTRY)
  .sort((a, b) => b.length - a.length)
  .map(escapeRegExp)
  .join('|');

/**
 * ADR-0041 §6/§8: `containsInternalFailureLeak` is demoted to a last-resort fail-closed guard
 * on final output only. Its vocabulary is frozen; a new leak means the upstream handoff /
 * presentation boundary failed and must be fixed there with a regression test.
 */
const FORBIDDEN_USER_FACING_RE = new RegExp(
  '(?:ERR_[A-Z_]+|errorCode|error_code|worker|browser verification|browser unavailable|verification unavailable|browser sidecar|sidecar|CDP|loop_guard|loop guard|managed browser|沙箱|sandbox|tool_call|工具调用|acceptance|验收|SQLite|Vault|Router|Steward|Outbox|Prompt Cache|Exception|Traceback|TypeError|ReferenceError|浏览器|校验|验证|不可用|错误码|退出码|循环|超时|堆栈|崩溃|internal_(?:worker_report|failure_note)|\\b(?:run|brd|lib|gol|rtn|msg|thread|card|dg|tr)_[A-Za-z0-9-]{4,}\\b|\\b(?:tasks|library|memory|notes|vault|workspace|logs)/[^\\s]+|\\b(?:' +
    CANONICAL_TOOL_NAME_PATTERN +
    ')\\b)',
  'i',
);

/** Deterministic last-resort guard: worker internals must never leak into Ailora's voice. */
export function containsInternalFailureLeak(text: string): boolean {
  return FORBIDDEN_USER_FACING_RE.test(text);
}
