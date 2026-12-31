import { z } from 'zod';

/**
 * Shared elastic workspace bounds (ADR-0072). These are transport/abuse guards rather than
 * small product write caps: normal growth is limited by the short-window burst fuse and the
 * host disk waterlines in `db/workspace-service.ts`. HTTP/tool schemas use the char ceilings
 * below only to bound request transport; the service layer checks exact UTF-8 bytes and disk
 * pressure consistently for app_kv spill writes and Goal CAS commits.
 */
export const APP_KV_HTTP_MAX_VALUE_CHARS = 128 * 1024 * 1024;
export const GOAL_WORKSPACE_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const GOAL_WORKSPACE_MAX_COMMIT_BYTES = 128 * 1024 * 1024;
export const GOAL_WORKSPACE_HTTP_MAX_FILE_CHARS = GOAL_WORKSPACE_MAX_FILE_BYTES;

/**
 * ADR-0123 Pillar D / Revision 3: Canonical single persistent shared workspace layout under
 * `<dataDir>/workspace/` (NO duplicate `workspace/skills/` — the single canonical host
 * plugin/skill store is mounted read-only via `--ro-bind` / `/skills:ro` / `$AILORA_SKILLS_DIR`):
 * - `tools/`: persistent CLI tools and Python `.venv` reusable across turns/subagents.
 * - `projects/`: persistent multi-turn user projects and Git repositories.
 * - `files/`: general shared working files across turns.
 * - `goals/`: projected Goal workspaces (`goals/<goal-id>/`) synced via atomic `commit_goal_changes` CAS.
 * - `agents/`: custom user-authored `<slug>.md` subagent templates.
 * - `runs/<slug>-<shortId>/`: default per-subagent working directory.
 * - `.scratch/tool-outputs/`: automatic 8-12 KiB tool output spill storage (never auto-published).
 * Historical `<dataDir>/tasks/` remains read-only for legacy run inspection and backup compatibility.
 */
export const SHARED_WORKSPACE_ROOT_DIR = 'workspace' as const;
export const SHARED_WORKSPACE_LEGACY_TASKS_DIR = 'tasks' as const;
export const SHARED_WORKSPACE_SUBDIRS = [
  'tools',
  'projects',
  'files',
  'goals',
  'agents',
  'runs',
  '.scratch',
] as const;
export type SharedWorkspaceSubdir = (typeof SHARED_WORKSPACE_SUBDIRS)[number];
export const SHARED_WORKSPACE_GOALS_DIR = 'goals' as const;
export const SHARED_WORKSPACE_AGENTS_DIR = 'agents' as const;
export const SHARED_WORKSPACE_TOOL_OUTPUTS_REL = '.scratch/tool-outputs' as const;
export const SHARED_WORKSPACE_MEDIA_SCRATCH_REL = '.scratch/media' as const;

/** ADR-0123 Stage 0.2: Collection URI prefix accepted by unified adaptive `read`. */
export const READ_LIBRARY_URI_PREFIX = 'library://' as const;

/** PDF page selector pattern (e.g. `"1"`, `"1-10"`, `"1-5,8,10-12"`). */
export const READ_PAGES_PATTERN = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/;

/**
 * ADR-0123 Stage 0.2: Unified adaptive multimodal `read` tool input contract consolidating
 * text/code/Office file reading, `read_library` (`library://<library_item_id>`), PDF reading
 * (`pages`), `inspect_image` (`question` fallback only), and `transcribe_audio` / video windowing
 * (`start_sec` / `end_sec`). Runtime enforces workspace path/symlink guards and dispatches across
 * all 5 modalities strictly from `ModelModalCapabilitiesSchema` (zero hardcoded model names).
 */
export const ReadInputSchema = z
  .object({
    path: z.string(),
    start_line: z.number().int().optional(),
    end_line: z.number().int().optional(),
    pages: z.string().optional(),
    start_sec: z.number().optional(),
    end_sec: z.number().optional(),
    question: z.string().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.path.length < 1 || val.path.length > 512 || val.path.includes('\0')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path'],
        message: 'path must be 1-512 chars without null bytes',
      });
    }
    if (val.start_line !== undefined && val.start_line < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['start_line'],
        message: 'start_line must be >= 1',
      });
    }
    if (val.end_line !== undefined && val.end_line < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end_line'],
        message: 'end_line must be >= 1',
      });
    }
    if (
      val.start_line !== undefined &&
      val.end_line !== undefined &&
      val.end_line < val.start_line
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end_line'],
        message: 'end_line must be >= start_line',
      });
    }
    if (
      val.pages !== undefined &&
      (val.pages.length < 1 || val.pages.length > 64 || !READ_PAGES_PATTERN.test(val.pages))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pages'],
        message: 'pages must be page range like "1-10" or "1,3-5"',
      });
    }
    if (val.start_sec !== undefined && val.start_sec < 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['start_sec'],
        message: 'start_sec must be >= 0',
      });
    }
    if (val.end_sec !== undefined && val.end_sec <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end_sec'],
        message: 'end_sec must be > 0',
      });
    }
    if (val.start_sec !== undefined && val.end_sec !== undefined && val.end_sec <= val.start_sec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end_sec'],
        message: 'end_sec must be > start_sec',
      });
    }
    if (val.question !== undefined && (val.question.length < 1 || val.question.length > 1000)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['question'],
        message: 'question must be 1-1000 chars',
      });
    }
  });
export type ReadInput = z.infer<typeof ReadInputSchema>;

/** ADR-0123 Pillar B: Deterministic 8-12 KiB tool output auto-spill threshold bounds. */
export const TOOL_OUTPUT_SPILL_MIN_BYTES = 8_192;
export const TOOL_OUTPUT_SPILL_DEFAULT_BYTES = 12_288;
export const TOOL_OUTPUT_SPILL_MAX_BYTES = 12_288;

/** ADR-0123 Pillar B: Non-blocking soft delegation nudge threshold for heavy workspace steps in main. */
export const SOFT_DELEGATION_NUDGE_HEAVY_STEPS = 4;

/**
 * ADR-0123 Pillar D: Structured details attached to `ERR_FILE_CONFLICT` (HTTP 409) when
 * `fs-tools` real-time SHA-256 optimistic locking detects a concurrent write on a shared file.
 */
export const FileConflictDetailsSchema = z
  .object({
    path: z.string().min(1).max(1024),
    expected_sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    actual_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    actual_bytes: z.number().int().nonnegative().optional(),
    hint: z.string().min(1).max(500).optional(),
  })
  .strict();
export type FileConflictDetails = z.infer<typeof FileConflictDetailsSchema>;

/**
 * @deprecated ADR-0123 Stage 0.2: consolidated into unified `ReadInputSchema` (`read` with
 * `path: "library://<library_item_id>"`). Kept temporarily until Integrator migrates
 * `apps/server/src/worker/tools/fs-tools.ts` (owned by WS-C) off `read_library`.
 */
export const ReadLibraryInputSchema = z.object({
  item_id: z.string().min(1).max(128),
  cursor: z.string().min(1).max(256).optional(),
  max_chars: z.number().int().min(200).max(24_000).optional(),
});
/** @deprecated ADR-0123 Stage 0.2: replaced by `ReadInput`. */
export type ReadLibraryInput = z.infer<typeof ReadLibraryInputSchema>;

/** @deprecated ADR-0123 Stage 0.2: replaced by unified `read`. */
export const READ_LIBRARY_TOOL_DESCRIPTION = 'Read Collection item by id (bounded text + cursor).';

/**
 * @deprecated TODO(integrator): temporary read_library-only shim kept solely for unedited
 * `worker/tools/fs-tools.ts` (owned by WS-C) after `evaluator.ts` deletion. Delete once
 * `fs-tools.ts` removes standalone `read_library`.
 */
export const EVALUATOR_TOOL_DESCRIPTIONS = {
  read_library: READ_LIBRARY_TOOL_DESCRIPTION,
} as const;

/**
 * @deprecated TODO(integrator): temporary read_library-only shim kept solely for unedited
 * `worker/tools/fs-tools.ts` (owned by WS-C) after `evaluator.ts` deletion. Delete once
 * `fs-tools.ts` removes standalone `read_library`.
 */
export const EVALUATOR_TOOL_INPUT_SCHEMAS = {
  read_library: ReadLibraryInputSchema,
} as const;
