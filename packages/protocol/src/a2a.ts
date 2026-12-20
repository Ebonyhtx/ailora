import { z } from 'zod';

/**
 * ADR-0071 A2A (Agent-to-Agent) protocol contracts and security constraints.
 * All remote payloads are bounded; endpoints are HTTPS-only and explicitly allowlisted.
 */
export const A2A_MAX_RESPONSE_BYTES = 512 * 1024;
export const A2A_MAX_TEXT_CHARS = 200_000;
export const A2A_MAX_ARTIFACTS = 24;
export const A2A_MAX_ARTIFACT_CHARS = 200_000;
export const A2A_MAX_POLL_MS = 120_000;
export const A2A_DEFAULT_POLL_INTERVAL_MS = 150;
export const A2A_REQUEST_TIMEOUT_MS = 30_000;

export const A2aTaskStateSchema = z.enum([
  'submitted',
  'working',
  'input-required',
  'completed',
  'failed',
  'cancelled',
]);
export type A2aTaskState = z.infer<typeof A2aTaskStateSchema>;

export const A2aTextPartSchema = z
  .object({
    type: z.literal('text'),
    text: z.string().max(A2A_MAX_TEXT_CHARS),
  })
  .strict();

export const A2aFilePartSchema = z
  .object({
    type: z.literal('file'),
    name: z.string().min(1).max(240),
    mime_type: z.string().min(1).max(160),
    data_b64: z.string().max(Math.ceil((A2A_MAX_ARTIFACT_CHARS * 4) / 3) + 16),
  })
  .strict();

export const A2aPartSchema = z.discriminatedUnion('type', [A2aTextPartSchema, A2aFilePartSchema]);
export type A2aPart = z.infer<typeof A2aPartSchema>;

export const A2aMessageSchema = z
  .object({
    role: z.enum(['user', 'agent']),
    messageId: z.string().min(1).max(120).optional(),
    taskId: z.string().min(1).max(160).optional(),
    contextId: z.string().min(1).max(160).optional(),
    parts: z.array(A2aPartSchema).min(1).max(16),
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();
export type A2aMessage = z.infer<typeof A2aMessageSchema>;

export const A2aArtifactSchema = z
  .object({
    artifactId: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(240).optional(),
    description: z.string().max(2000).optional(),
    parts: z.array(A2aPartSchema).min(1).max(16),
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();
export type A2aArtifact = z.infer<typeof A2aArtifactSchema>;

export const A2aTaskStatusSchema = z
  .object({
    state: A2aTaskStateSchema,
    message: A2aMessageSchema.optional(),
    timestamp: z.string().max(80).optional(),
  })
  .strict();

export const A2aTaskSchema = z
  .object({
    id: z.string().min(1).max(160),
    sessionId: z.string().min(1).max(160).optional(),
    status: A2aTaskStatusSchema,
    artifacts: z.array(A2aArtifactSchema).max(A2A_MAX_ARTIFACTS).optional(),
    history: z.array(A2aMessageSchema).max(64).optional(),
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();
export type A2aTask = z.infer<typeof A2aTaskSchema>;

export const A2aAgentSkillSchema = z
  .object({
    id: z.string().min(1).max(120),
    name: z.string().min(1).max(160),
    description: z.string().max(2000),
    tags: z.array(z.string().min(1).max(64)).max(32).optional(),
    examples: z.array(z.string().max(500)).max(16).optional(),
  })
  .strict();

export const A2aAgentCardSchema = z
  .object({
    name: z.string().min(1).max(160),
    description: z.string().max(2000).default(''),
    url: z.string().min(1).max(2048),
    version: z.string().min(1).max(80),
    protocolVersion: z.string().max(40).optional(),
    capabilities: z
      .object({
        streaming: z.boolean().optional(),
        pushNotifications: z.boolean().optional(),
        stateTransitionHistory: z.boolean().optional(),
      })
      .strict()
      .default({}),
    defaultInputModes: z.array(z.string().min(1).max(120)).max(16).default(['text/plain']),
    defaultOutputModes: z.array(z.string().min(1).max(120)).max(16).default(['text/plain']),
    skills: z.array(A2aAgentSkillSchema).max(32).default([]),
  })
  .strict();
export type A2aAgentCard = z.infer<typeof A2aAgentCardSchema>;

export const A2aJsonRpcResponseSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.union([z.string(), z.number()]),
    result: z.unknown().optional(),
    error: z
      .object({
        code: z.number().int(),
        message: z.string().max(1000),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!val.result && !val.error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'JSON-RPC response requires result or error',
      });
    }
  });

/**
 * Normalizes an HTTPS A2A endpoint (no credentials, query or fragment). Returns null when
 * the URL is not an acceptable explicit endpoint.
 */
export function normalizeA2aEndpoint(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  return `${url.origin}${pathname}`;
}

/** Returns true only when the normalized endpoint is explicitly allowlisted. */
export function isA2aEndpointAllowed(
  raw: string,
  allowlist: readonly string[],
): { readonly ok: boolean; readonly endpoint?: string | undefined } {
  const endpoint = normalizeA2aEndpoint(raw);
  if (!endpoint) return { ok: false };
  for (const allowedRaw of allowlist) {
    const allowed = normalizeA2aEndpoint(allowedRaw);
    if (allowed && allowed === endpoint) return { ok: true, endpoint };
  }
  return { ok: false };
}
