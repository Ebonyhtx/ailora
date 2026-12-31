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
 * ADR-0123 Pillar D: Canonical single persistent shared workspace layout under `<dataDir>/workspace/`.
 * - `skills/`: host-managed read-only (`bwrap --ro-bind`), written only via host-approved `manage_plugin(install_skill)`.
 * - `tools/`: persistent CLI tools and Python `.venv` reusable across turns/subagents.
 * - `projects/`: persistent multi-turn user projects and Git repositories.
 * - `files/`: general shared working files across turns.
 * - `runs/<slug>-<shortId>/`: default per-subagent working directory.
 * - `.scratch/tool-outputs/`: automatic 8-12 KiB tool output spill storage (never auto-published).
 * Historical `<dataDir>/tasks/` remains read-only for legacy run inspection and backup compatibility.
 */
export const SHARED_WORKSPACE_ROOT_DIR = 'workspace' as const;
export const SHARED_WORKSPACE_LEGACY_TASKS_DIR = 'tasks' as const;
export const SHARED_WORKSPACE_SUBDIRS = Object.freeze({
  skills: 'skills',
  tools: 'tools',
  projects: 'projects',
  files: 'files',
  runs: 'runs',
  scratch: '.scratch',
  toolOutputs: '.scratch/tool-outputs',
} as const);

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
 * Canonical `read_library` tool schema & description (lifted from deprecated `evaluator.ts`
 * under ADR-0123 so deleting `evaluator.ts` in WS-A leaves `read_library` intact).
 */
export const ReadLibraryInputSchema = z.object({
  item_id: z.string().min(1).max(128),
  cursor: z.string().min(1).max(256).optional(),
  max_chars: z.number().int().min(200).max(24_000).optional(),
});
export type ReadLibraryInput = z.infer<typeof ReadLibraryInputSchema>;

export const READ_LIBRARY_TOOL_DESCRIPTION =
  'Read a Collection (library) item explicitly by its library item id. Read-only; returns metadata plus bounded text content with stable cursor pagination and source URI. App bundles return manifest metadata and bounded entry HTML.';
