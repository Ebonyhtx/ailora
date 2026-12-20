import { tool, type ToolSet } from 'ai';
import { EVALUATOR_TOOL_DESCRIPTIONS, EVALUATOR_TOOL_INPUT_SCHEMAS } from '@ailora/protocol';
import type { EvaluatorSession } from './session.js';

/**
 * Builds the 11 verifier-profile Clean-Room Evaluator tools backed by one session runtime.
 * Schemas and descriptions come from `@ailora/protocol` so `TOOL_REGISTRY` and the provider
 * definitions cannot drift; they remain stable across runs to protect provider prompt caching.
 */
export function createEvaluatorTools(session: EvaluatorSession): ToolSet {
  return {
    artifact_read: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.artifact_read,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.artifact_read,
      execute: async (input) => session.artifactRead(input),
    }),
    artifact_glob: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.artifact_glob,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.artifact_glob,
      execute: async (input) => session.artifactGlob(input),
    }),
    artifact_grep: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.artifact_grep,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.artifact_grep,
      execute: async (input) => session.artifactGrep(input),
    }),
    read_library: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.read_library,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.read_library,
      execute: async (input) => session.readLibrary(input),
    }),
    verify_exec: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.verify_exec,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_exec,
      execute: async (input) => session.verifyExec(input),
    }),
    verify_job_start: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.verify_job_start,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_job_start,
      execute: async (input) => session.verifyJobStart(input),
    }),
    verify_job_poll: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.verify_job_poll,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_job_poll,
      execute: async (input) => session.verifyJobPoll(input),
    }),
    verify_job_kill: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.verify_job_kill,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_job_kill,
      execute: async (input) => session.verifyJobKill(input),
    }),
    verify_browser: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.verify_browser,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_browser,
      execute: async (input) => session.verifyBrowser(input),
    }),
    inspect_image: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.inspect_image,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.inspect_image,
      execute: async (input) => session.inspectImage(input),
    }),
    submit_verdict: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.submit_verdict,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.submit_verdict,
      execute: async (input) => session.submitVerdict(input),
    }),
  } satisfies ToolSet;
}
