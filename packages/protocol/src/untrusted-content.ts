/**
 * ADR-0045 — untrusted external content delimiter boundary.
 *
 * Every external payload (web page, search result, MCP tool result, workspace file, browser
 * snapshot, verifier-visible artifact) must enter model prompts inside an explicit
 * `<... trust="untrusted">` wrapper. Untrusted content can contain delimiter-looking markup
 * in any case or with arbitrary whitespace, so a single shared defanging helper is required:
 * naive `replaceAll('</external_data>', ...)` is bypassed by `</EXTERNAL_DATA >` and lets
 * external instructions escape the untrusted block.
 */

const UNTRUSTED_DELIMITER_NAMES =
  'external_data|untrusted_artifact|untrusted_workspace_file|untrusted_workspace_search|untrusted_tool_result|verification_packet|handoff_presentation|tool_transcript|resume_context|context_recall|turn_followup|browser_runtime|approval_note|approval_decision|human_checkpoint_decision|resume_note|attached_context_ref|workspace_repo_map|active_run_delta|existing_app_html|system_contract|character_persona|tool_schemas|pinned_core_memory|pinned_facts|thread_summary|recalled_claims|memory_update|current_user_message|interactive_app_skill|worker_runtime_inventory|seeded_workspace|acceptance_feedback|quoted_message|observation_stub';

const UNTRUSTED_DELIMITER_TAG_RE = new RegExp(
  `<\\s*/?\\s*(?:${UNTRUSTED_DELIMITER_NAMES})\\b[^>]*>`,
  'gi',
);

const UNTRUSTED_DELIMITER_ATTR_RE =
  /\b(?:trust|source|path|uri|origin)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

export interface UntrustedWrapperOptions {
  readonly maxContentChars?: number | undefined;
}

/** Escapes an attribute value so it cannot terminate the wrapper's opening tag. */
export function escapeUntrustedAttribute(value: string): string {
  return String(value)
    .slice(0, 512)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
}

/**
 * Defangs case-insensitive/whitespace-tolerant delimiter tags inside untrusted payloads.
 * The literal text is preserved for the model, but escaped so it cannot close/reopen a
 * trusted delimiter or impersonate provenance/trust attributes.
 */
export function defangUntrustedMarkup(content: string): string {
  const text = String(content);
  return text.replace(UNTRUSTED_DELIMITER_TAG_RE, (tag) =>
    tag
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(UNTRUSTED_DELIMITER_ATTR_RE, (attr) => attr.replace(/=/, '&#61;')),
  );
}

/** Clips untrusted text without cutting a UTF-16 surrogate pair. */
export function clipUntrustedText(content: string, maxChars: number): string {
  const text = String(content);
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text;
  let end = Math.floor(maxChars);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, Math.max(0, end));
}

function wrapDelimitedTag(
  tag: string,
  attributes: Readonly<Record<string, string>>,
  content: string,
  options?: UntrustedWrapperOptions | undefined,
): string {
  const renderedAttrs = Object.entries(attributes)
    .map(([key, value]) => `${key}="${escapeUntrustedAttribute(value)}"`)
    .join(' ');
  const defanged = defangUntrustedMarkup(content);
  const bounded = clipUntrustedText(defanged, options?.maxContentChars ?? Number.POSITIVE_INFINITY);
  return `<${tag} ${renderedAttrs}>\n${bounded}\n</${tag}>`;
}

/** Wraps a remote/external payload with immutable source provenance and untrusted trust. */
export function wrapUntrustedExternalContent(
  sourceUri: string,
  content: string,
  options?: UntrustedWrapperOptions | undefined,
): string {
  return wrapDelimitedTag(
    'external_data',
    { source: sourceUri, trust: 'untrusted' },
    content,
    options,
  );
}

/** Wraps MCP/other external tool output as untrusted data with its provenance URI. */
export function wrapUntrustedToolResult(
  sourceUri: string,
  payload: unknown,
  options?: UntrustedWrapperOptions | undefined,
): string {
  const text =
    typeof payload === 'string'
      ? payload
      : (() => {
          try {
            return JSON.stringify(payload);
          } catch {
            return String(payload);
          }
        })();
  return wrapUntrustedExternalContent(sourceUri, text, options);
}

/** Wraps a workspace file or search snippet as untrusted data. */
export function wrapUntrustedWorkspaceFile(
  path: string,
  content: string,
  options?: UntrustedWrapperOptions | undefined,
): string {
  return wrapDelimitedTag(
    'untrusted_workspace_file',
    { path, trust: 'untrusted' },
    content,
    options,
  );
}

export function wrapUntrustedWorkspaceSearch(
  path: string,
  content: string,
  options?: UntrustedWrapperOptions | undefined,
): string {
  return wrapDelimitedTag(
    'untrusted_workspace_search',
    { path, trust: 'untrusted' },
    content,
    options,
  );
}

/** Wraps verifier-visible artifact content as untrusted data (verifier may never mutate it). */
export function wrapUntrustedArtifact(
  source: string,
  content: string,
  options?: UntrustedWrapperOptions | undefined,
): string {
  return wrapDelimitedTag(
    'untrusted_artifact',
    { source, trust: 'untrusted-data' },
    content,
    options,
  );
}
