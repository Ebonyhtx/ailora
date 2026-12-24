import type { ChatCopy } from './copy/chat.js';

export interface ApprovalProvenanceProjectionFields {
  readonly body_source?: string | undefined;
  readonly tainted?: boolean | undefined;
  /** Legacy pre-localization fields kept for already-persisted cards. */
  readonly content_source?: string | undefined;
  readonly taint_warning?: string | undefined;
}

/**
 * Localizes structured approval provenance in the UI layer. Server payloads carry only
 * locale-neutral `body_source` / `tainted` values, never pre-baked Chinese prose.
 */
export function formatApprovalProvenance(
  source: ApprovalProvenanceProjectionFields,
  copy: ChatCopy,
): { readonly contentSource?: string | undefined; readonly taintWarning?: string | undefined } {
  let contentSource: string | undefined;
  if (source.body_source) {
    const bodyLabel =
      source.body_source === 'routine_report'
        ? copy.approvalEmailSourceRoutine
        : source.body_source === 'task_text'
          ? copy.approvalEmailSourceTask
          : copy.approvalEmailSourceOther;
    contentSource = `${copy.approvalEmailSourcePrefix}${bodyLabel}`;
  } else {
    contentSource = source.content_source;
  }
  const taintWarning =
    source.tainted === true ? copy.approvalEmailTaintWarning : source.taint_warning;
  return {
    ...(contentSource ? { contentSource } : {}),
    ...(taintWarning ? { taintWarning } : {}),
  };
}
