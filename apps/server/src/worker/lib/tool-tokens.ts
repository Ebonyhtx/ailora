import { asSchema } from 'ai';
import { estimateTextTokens } from '../context-compaction.js';

interface SerializedToolDefInput {
  readonly description?: unknown;
  readonly inputSchema?: unknown;
  readonly parameters?: unknown;
}

/**
 * Estimates the provider-facing token footprint of exposed tool schemas (sorted tool name,
 * description, and JSON Schema) using Ailora's CJK/Latin-aware `estimateTextTokens` estimator
 * so unified `AgentLoop` compaction and prefix-budget checks account for tool-definition overhead.
 */
export function estimateSerializedToolsTokens(tools: Readonly<Record<string, unknown>>): number {
  const entries = Object.entries(tools)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, raw]) => {
      const definition = (raw && typeof raw === 'object' ? raw : {}) as SerializedToolDefInput;
      const schemaRaw = definition.inputSchema ?? definition.parameters;
      let inputSchema: unknown = null;
      if (schemaRaw !== undefined && schemaRaw !== null) {
        try {
          inputSchema = asSchema(schemaRaw as Parameters<typeof asSchema>[0]).jsonSchema;
        } catch {
          inputSchema = { type: 'unknown' };
        }
      }
      return {
        name,
        description: typeof definition.description === 'string' ? definition.description : '',
        inputSchema,
      };
    });
  if (entries.length === 0) return 0;
  return estimateTextTokens(JSON.stringify(entries));
}
