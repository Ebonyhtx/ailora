import type { DatabaseSync } from 'node:sqlite';
import {
  DECISION_PORT_META_KEY,
  DecisionPortConfigSchema,
  type DecisionPort,
  type DecisionPortConfig,
  type DecisionPortSelection,
  type DecisionPortSelectionInput,
} from '@ailora/protocol';
import type { DnsLookupFn, SealedVault, TransportFetchFn } from '../vault/index.js';
import { fetchWithSsrfGuard } from '../vault/index.js';

const MAX_RESPONSE_BYTES = 64 * 1024;

export function defaultDecisionPortConfig(): DecisionPortConfig {
  return DecisionPortConfigSchema.parse({ mode: 'off' });
}

export function loadDecisionPortConfig(db: DatabaseSync): DecisionPortConfig {
  const row = db
    .prepare('SELECT value FROM system_meta WHERE key = ?')
    .get(DECISION_PORT_META_KEY) as { value: string } | undefined;
  if (!row) return defaultDecisionPortConfig();
  try {
    const parsed = DecisionPortConfigSchema.safeParse(JSON.parse(row.value));
    // Fail closed to off when the persisted config is corrupt.
    return parsed.success ? parsed.data : defaultDecisionPortConfig();
  } catch {
    return defaultDecisionPortConfig();
  }
}

export function computeDecisionPortConfigValue(config: DecisionPortConfig): string {
  const parsed = DecisionPortConfigSchema.parse(config);
  return JSON.stringify({
    mode: parsed.mode,
    ...(parsed.base_url !== undefined ? { base_url: parsed.base_url } : {}),
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    ...(parsed.api_key_ref !== undefined ? { api_key_ref: parsed.api_key_ref } : {}),
    timeout_ms: parsed.timeout_ms,
  });
}

export interface DecisionPortFactoryOptions {
  readonly db: DatabaseSync;
  readonly vault: SealedVault;
  readonly config?: DecisionPortConfig | undefined;
  /** Test-only transport seam; production calls use default fetch through fetchWithSsrfGuard. */
  readonly transport?: TransportFetchFn | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
}

function parseSelection(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const selected = (parsed as { selected_id?: unknown }).selected_id;
    return typeof selected === 'string' ? selected : null;
  } catch {
    return null;
  }
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string | null> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    await reader.cancel().catch(() => undefined);
    return null;
  }
}

/**
 * ADR-0070 thin DecisionPort.
 *
 * - `off` (default) returns null and is never wired into any production main path.
 * - `compatible_http` sends only the task sentence + already-pruned candidate labels/ids
 *   to an explicit HTTPS endpoint through the shared vault SSRF guard.
 * - Request/response bodies are never persisted or logged; only selection id is returned.
 * - Any transport/config/timeout error fails open as `{selected_id:null}`.
 */
export function createDecisionPort(options: DecisionPortFactoryOptions): DecisionPort | null {
  const config = options.config ?? loadDecisionPortConfig(options.db);
  if (config.mode !== 'compatible_http') return null;
  const parsed = DecisionPortConfigSchema.safeParse(config);
  if (!parsed.success) return null;
  const cfg = parsed.data;
  if (!cfg.base_url || !cfg.model) return null;
  let endpoint: URL;
  try {
    endpoint = new URL(cfg.base_url);
  } catch {
    return null;
  }
  if (endpoint.protocol !== 'https:') return null;

  return {
    async select(input: DecisionPortSelectionInput): Promise<DecisionPortSelection> {
      const candidateIds = new Set(input.candidates.map((candidate) => candidate.id));
      if (candidateIds.size === 0) return { selected_id: null };
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (cfg.api_key_ref) {
        try {
          const secret = options.vault.getSecretForNamespace(cfg.api_key_ref, 'model');
          headers['authorization'] = `Bearer ${secret}`;
        } catch {
          return { selected_id: null };
        }
      }
      const payload = {
        model: cfg.model,
        task_sentence: input.task_sentence,
        candidates: input.candidates.map((candidate) => ({
          id: candidate.id,
          label: candidate.label,
        })),
      };
      const controller = new AbortController();
      const runSelection = async (): Promise<DecisionPortSelection> => {
        try {
          const { response } = await fetchWithSsrfGuard(endpoint.toString(), {
            dnsLookup: options.dnsLookup,
            transport: options.transport,
            // Never follow redirects: a 3xx could downgrade HTTPS or move to another origin
            // and fetchWithSsrfGuard would replay the Authorization header and request body.
            maxRedirects: 0,
            init: {
              method: 'POST',
              headers,
              body: JSON.stringify(payload),
              signal: controller.signal,
            },
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return { selected_id: null };
          }
          const raw = await readBoundedResponseText(response, MAX_RESPONSE_BYTES);
          if (raw === null) return { selected_id: null };
          const selected = parseSelection(raw);
          return { selected_id: selected && candidateIds.has(selected) ? selected : null };
        } catch {
          // Fail-open: never log request/response bodies or propagate provider errors.
          return { selected_id: null };
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<DecisionPortSelection>((resolve) => {
        const handle = setTimeout(() => {
          controller.abort();
          resolve({ selected_id: null });
        }, cfg.timeout_ms);
        handle.unref?.();
        timer = handle;
      });
      try {
        // Bound the whole operation, including DNS validation inside fetchWithSsrfGuard,
        // which is not abortable through the fetch signal.
        return await Promise.race([runSelection(), timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}
