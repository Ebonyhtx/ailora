import { z } from 'zod';
import { BrowserArtifactStepSchema } from './browser.js';
import { ReadLibraryInputSchema } from './workspace.js';

/**
 * @deprecated ADR-0123 WS-A removes this file after deleting `apps/server/src/worker/evaluator/**`
 * and `apps/server/src/orchestrator/acceptance/**`. Kept temporarily in Stage 0 so parallel
 * Stage 1 worktrees compile cleanly until WS-A completes excision.
 */

/** @deprecated ADR-0123 WS-A removes this file after deleting worker/evaluator & orchestrator/acceptance. */
export const EVAL_BUDGET_TIERS = ['light', 'standard', 'deep'] as const;
export const EvalBudgetTierSchema = z.enum(EVAL_BUDGET_TIERS);
export type EvalBudgetTier = z.infer<typeof EvalBudgetTierSchema>;

/** Reference envelopes (soft thresholds). Actual thresholds are derived from model pricing,
 * run.max_cost_usd and the elasticity coefficient; these are not fixed USD caps. */
export const EVAL_BUDGETS = {
  light: { calls: 30, time_ms: 180_000 },
  standard: { calls: 80, time_ms: 480_000 },
  deep: { calls: 180, time_ms: 900_000 },
} as const;
export type EvalBudgetEnvelope = (typeof EVAL_BUDGETS)[EvalBudgetTier];

export const EVAL_ELASTICITY_DEFAULT = 1.0;
export const EVAL_ELASTICITY_MIN = 0.5;
export const EVAL_ELASTICITY_MAX = 2.0;

export const EVAL_FUSE_REPEAT_WINDOW = 20;
export const EVAL_FUSE_REPEAT_LIMIT = 3;
export const EVAL_FUSE_COMPACTION_LIMIT = 2;

/** Logical recursive subtree-cost query identifier (not a persistent SQLite view). */
export const EVAL_UNIFIED_COST_GUARD_SOURCE = 'v_run_cost_subtree_sum' as const;

export const EVALUATOR_EVIDENCE_KINDS = [
  'artifact_read',
  'artifact_glob',
  'artifact_grep',
  'read_library',
  'verify_exec',
  'verify_job',
  'verify_browser',
  'inspect_image',
  'carrier',
] as const;
export const EvaluatorEvidenceKindSchema = z.enum(EVALUATOR_EVIDENCE_KINDS);
export type EvaluatorEvidenceKind = z.infer<typeof EvaluatorEvidenceKindSchema>;

export const EvaluatorEvidenceRefSchema = z.string().min(1).max(160);
export type EvaluatorEvidenceRef = z.infer<typeof EvaluatorEvidenceRefSchema>;

export const InspectImageCheckSchema = z.enum([
  'blank',
  'black',
  'solid_color',
  'error_text',
  'broken_image',
  'missing_region',
  'layout_overflow',
]);
export type InspectImageCheck = z.infer<typeof InspectImageCheckSchema>;

export const EvaluatorEvidenceLedgerEntrySchema = z
  .object({
    evidence_ref: EvaluatorEvidenceRefSchema,
    evaluator_run_id: z.string().min(1).max(120),
    session_epoch: z.string().min(1).max(120),
    tool_call_id: z.string().min(1).max(120).optional(),
    tool_name: z.string().min(1).max(80),
    kind: EvaluatorEvidenceKindSchema,
    created_at: z.string().min(1),
    artifact_sha256: z.string().max(128).optional(),
    storage_path: z.string().max(500).optional(),
    result_sha256: z.string().min(1).max(128),
    /** Additive Phase 3 detail: whether the evidence result was fully usable (partial = some checks unavailable). */
    availability: z.enum(['full', 'partial', 'unavailable']).optional(),
    /** Structured outcome for strong-evidence validation: failed runs cannot prove a passing criterion. */
    ok: z.boolean().optional(),
    exit_code: z.number().int().optional(),
    failure_flags: z.array(z.string().min(1).max(64)).max(16).optional(),
    /** Completed inspect_image checks (deterministic or real vision), used to verify check coverage. */
    image_checks: z.array(InspectImageCheckSchema).max(16).optional(),
  })
  .strict();
export type EvaluatorEvidenceLedgerEntry = z.infer<typeof EvaluatorEvidenceLedgerEntrySchema>;

export const SubmitVerdictCriterionSchema = z
  .object({
    criterion_id: z.string().min(1).max(64).optional(),
    criterion: z.string().min(1).max(500),
    status: z.enum(['satisfied', 'failed', 'not_verifiable', 'not_applicable']),
    evidence_refs: z.array(EvaluatorEvidenceRefSchema).max(16).default([]),
  })
  .strict();
export type SubmitVerdictCriterion = z.infer<typeof SubmitVerdictCriterionSchema>;

export const SubmitVerdictUnavailableReasonSchema = z.enum([
  'env_unavailable',
  'sandbox_unavailable',
  'browser_unavailable',
  'model_unavailable',
  'missing_artifact',
  'budget_exhausted',
  'other',
]);
export type SubmitVerdictUnavailableReason = z.infer<typeof SubmitVerdictUnavailableReasonSchema>;

export const SubmitVerdictSchema = z
  .object({
    verdict: z.enum(['pass', 'needs_fix', 'reject', 'unavailable']),
    summary: z.string().min(1).max(500),
    criteria: z.array(SubmitVerdictCriterionSchema).max(24),
    evidence_refs: z.array(EvaluatorEvidenceRefSchema).max(32),
    required_changes: z.array(z.string().min(1).max(300)).max(12).default([]),
    unavailable_reason: SubmitVerdictUnavailableReasonSchema.optional(),
  })
  .strict();
export type SubmitVerdict = z.infer<typeof SubmitVerdictSchema>;

export const InspectImageFindingSchema = z
  .object({
    kind: InspectImageCheckSchema,
    severity: z.enum(['info', 'warning', 'defect']),
    region: z
      .object({
        x: z.number().int().nonnegative(),
        y: z.number().int().nonnegative(),
        w: z.number().int().positive(),
        h: z.number().int().positive(),
      })
      .strict()
      .optional(),
    description: z.string().min(1).max(300),
  })
  .strict();
export type InspectImageFinding = z.infer<typeof InspectImageFindingSchema>;

// ---------------------------------------------------------------------------
// Clean-Room Evaluator provider-facing tool contracts. TOOL_REGISTRY and the
// server evaluator runtime both import these exact schemas/descriptions so the
// single source of truth cannot drift from the provider prompt definitions.
// ---------------------------------------------------------------------------

export const ArtifactReadInputSchema = z.object({
  root: z.enum(['artifact', 'evidence', 'scratch_logs']).default('artifact'),
  path: z.string().min(1).max(512),
  start_line: z.number().int().min(1).optional(),
  end_line: z.number().int().min(1).optional(),
  // Keep omitted max_chars undefined so the session can distinguish a whole-file request on a
  // completely previewed artifact (compact receipt) from an explicit range/page request.
  max_chars: z.number().int().min(200).max(120_000).optional(),
});

export const ArtifactGlobInputSchema = z.object({
  pattern: z.string().min(1).max(240).default('*'),
  limit: z.number().int().min(1).max(500).default(120),
});

export const ArtifactGrepInputSchema = z.object({
  query: z.string().min(1).max(400),
  is_regex: z.boolean().default(false),
  include: z.array(z.string().min(1).max(160)).max(20).optional(),
  exclude: z.array(z.string().min(1).max(160)).max(20).optional(),
  context_lines: z.number().int().min(0).max(8).default(0),
  case_sensitive: z.boolean().default(false),
  multiline: z.boolean().default(false),
  max_hits: z.number().int().min(1).max(500).default(60),
});

// `ReadLibraryInputSchema` moved canonically to `./workspace.js` under ADR-0123 so WS-A can
// delete `evaluator.ts` cleanly without removing `read_library`.

const EvaluatorArgvSchema = z.array(z.string().min(1).max(2000)).min(1).max(64);

export const VerifyExecInputSchema = z.object({
  argv: EvaluatorArgvSchema,
  cwd: z.string().min(1).max(512).optional(),
  timeout_ms: z.number().int().min(1000).max(600_000).default(120_000),
  max_output_chars: z.number().int().min(200).max(16_000).default(400),
  stdin: z.string().max(65_536).optional(),
});

export const VerifyJobStartInputSchema = z.object({
  argv: EvaluatorArgvSchema,
  cwd: z.string().min(1).max(512).optional(),
  label: z.string().min(1).max(80).optional(),
  timeout_ms: z.number().int().min(1000).max(900_000).default(180_000),
  stdin: z.string().max(65_536).optional(),
});

export const VerifyJobPollInputSchema = z.object({
  job_id: z.string().min(1).max(120),
  cursor: z.number().int().min(0).default(0),
  wait_ms: z.number().int().min(0).max(30_000).default(0),
  max_chars: z.number().int().min(200).max(16_000).default(8000),
});

export const VerifyJobKillInputSchema = z.object({
  job_id: z.string().min(1).max(120),
  signal: z.enum(['SIGTERM', 'SIGKILL']).default('SIGTERM'),
});

export const VerifyBrowserInputSchema = z.object({
  artifact_path: z.string().min(1).max(512).default('/'),
  steps: z.array(BrowserArtifactStepSchema).max(20).optional(),
  viewport: z
    .object({
      width: z.number().int().min(320).max(1920),
      height: z.number().int().min(240).max(1080),
    })
    .optional(),
  full_page: z.boolean().default(false),
  timeout_ms: z.number().int().min(1000).max(90_000).default(60_000),
});

export const InspectImageInputSchema = z.object({
  source: z
    .object({
      artifact_path: z.string().min(1).max(512).optional(),
      evidence_ref: z.string().min(1).max(160).optional(),
    })
    .strict(),
  checks: z.array(InspectImageCheckSchema).min(1).max(7).optional(),
});

/** @deprecated ADR-0123 WS-A removes this file after deleting worker/evaluator & orchestrator/acceptance. */
export const EVALUATOR_TOOL_DESCRIPTIONS = {
  artifact_read:
    'Read frozen deliverable artifact or evaluator evidence/log files with optional line range. Read-only; paths are confined to the current evaluator artifact/evidence/scratch log roots.',
  artifact_glob:
    'List files inside the frozen deliverable artifact root matching a glob pattern. Read-only. Use only when the frozen preview index shows the artifact is incomplete or for non-previewed paths; never re-scan a complete preview.',
  artifact_grep:
    'Search files inside the frozen deliverable artifact root with controlled regex/text matching. Read-only. Use only for incomplete previews, logs or specific line extraction; never re-check text, links or counts already visible in a complete frozen preview.',
  read_library:
    'Read a Collection (library) item explicitly by its library item id. Read-only; returns metadata plus bounded text content with stable cursor pagination and source URI. Workers cannot access this directory through file paths; app bundles return manifest metadata and bounded entry HTML; evaluator reads are restricted to the frozen verification manifest.',
  verify_exec:
    'Execute a controlled argv command in the isolated clean-room sandbox (network_profile none; /artifact read-only, /scratch and /evidence writable; never mounts worker workspace). Large output spills to /scratch/logs. Read-only verification primitive for genuine CLI/runtime tests only — never use it to parse or re-check HTML/CSS/JS/Markdown already in the frozen preview. Keep argv tiny (total argv <=1200 chars, each argument <=2000; one concise script without comments) and use the default 400-char excerpts unless more output is essential.',
  verify_job_start:
    'Start a persistent background verification job in the isolated clean-room sandbox. Output is captured under /scratch/jobs/<job_id>/ and evidence referenced.',
  verify_job_poll:
    'Poll a persistent verification job for status, exit code and incremental stdout/stderr deltas with an output cursor.',
  verify_job_kill: 'Terminate a persistent verification job started by this evaluator session.',
  verify_browser:
    'Render the frozen artifact in an isolated browser context (local preview origin only; no user cookies/login/extension/egress), run bounded steps and capture console/page errors, failed requests, screenshots, step assertions, page excerpt and layout metrics as evidence. Prefer ONE batched call containing all interaction/assertion/screenshot steps for a viewport (at most two calls: primary + one narrow viewport). Keep selectors and assert_text fragments short (<=24 chars; never paste full article bodies); a failed assertion is evidence of a defect, not a reason to loop.',
  inspect_image:
    'Inspect an artifact screenshot/image for objective visible defects only (blank/black/solid color, error text, broken image, missing region, layout overflow). Aesthetic/subjective judgment is out of scope and must go to human gates; returns unavailable when vision is unsupported.',
  submit_verdict:
    'Terminal structured evaluator verdict. Every pass/needs_fix/reject must cite real evidence_ref values produced by this evaluator session; missing, forged, foreign or stale references are rejected by the runtime and never result in verified_pass. Criteria must exactly match the evaluation packet; submit criteria: [] when the packet has no objective criteria.',
} as const;

/** @deprecated ADR-0123 WS-A removes this file after deleting worker/evaluator & orchestrator/acceptance. */
export const EVALUATOR_TOOL_INPUT_SCHEMAS = {
  artifact_read: ArtifactReadInputSchema,
  artifact_glob: ArtifactGlobInputSchema,
  artifact_grep: ArtifactGrepInputSchema,
  read_library: ReadLibraryInputSchema,
  verify_exec: VerifyExecInputSchema,
  verify_job_start: VerifyJobStartInputSchema,
  verify_job_poll: VerifyJobPollInputSchema,
  verify_job_kill: VerifyJobKillInputSchema,
  verify_browser: VerifyBrowserInputSchema,
  inspect_image: InspectImageInputSchema,
  submit_verdict: SubmitVerdictSchema,
} as const;

export const EvaluatorBudgetCheckpointSchema = z.enum([
  'none',
  'soft_reached',
  'continued',
  'budget_checkpoint',
  'hard_stopped',
]);
export type EvaluatorBudgetCheckpoint = z.infer<typeof EvaluatorBudgetCheckpointSchema>;

export const EvaluatorBudgetStateSchema = z
  .object({
    version: z.literal(1).default(1),
    tier: EvalBudgetTierSchema,
    elasticity: z.number().min(EVAL_ELASTICITY_MIN).max(EVAL_ELASTICITY_MAX),
    reference: z
      .object({
        calls: z.number().int().nonnegative(),
        time_ms: z.number().int().nonnegative(),
      })
      .strict(),
    soft: z
      .object({
        calls: z.number().int().nonnegative(),
        time_ms: z.number().int().nonnegative(),
        cost_usd: z.number().nonnegative().nullable().optional(),
      })
      .strict(),
    hard: z
      .object({
        cost_usd: z.number().nonnegative().nullable(),
        remaining_task_usd: z.number().nonnegative().nullable().optional(),
        max_calls: z.number().int().positive().optional(),
        max_time_ms: z.number().int().positive().optional(),
      })
      .strict(),
    consumed: z
      .object({
        calls: z.number().int().nonnegative(),
        cost_usd: z.number().nonnegative(),
        time_ms: z.number().int().nonnegative(),
      })
      .strict(),
    continuations: z.number().int().nonnegative().default(0),
    user_added: z
      .object({
        cost_usd: z.number().nonnegative().default(0),
        calls: z.number().int().nonnegative().optional(),
      })
      .strict()
      .default({ cost_usd: 0 }),
    checkpoint: z
      .object({
        state: EvaluatorBudgetCheckpointSchema.default('none'),
        last_at: z.string().nullable().optional(),
        reason: z.string().max(200).optional(),
      })
      .strict()
      .default({ state: 'none' }),
  })
  .strict();
export type EvaluatorBudgetState = z.infer<typeof EvaluatorBudgetStateSchema>;
