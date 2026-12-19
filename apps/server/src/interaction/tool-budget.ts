import { asSchema } from 'ai';
import { allToolDefinitions } from '@ailora/protocol';

interface BudgetToolDefinition {
  readonly description?: unknown;
  readonly inputSchema?: unknown;
}

/**
 * Deterministic serialization of the provider-facing tool definitions (name, description,
 * JSON input schema) used only for context-budget accounting. The prompt prefix keeps its
 * compact tool-name list so existing KV prefixes stay byte-stable.
 */
export function serializeToolDefinitionsForBudget(
  tools: Readonly<Record<string, unknown>>,
): string {
  const entries = Object.entries(tools)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, raw]) => {
      const definition = (raw && typeof raw === 'object' ? raw : {}) as BudgetToolDefinition;
      let inputSchema: unknown = null;
      if (definition.inputSchema !== undefined && definition.inputSchema !== null) {
        try {
          inputSchema = asSchema(
            definition.inputSchema as Parameters<typeof asSchema>[0],
          ).jsonSchema;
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
  return JSON.stringify(entries);
}

export function serializeMainToolDefinitionsForBudget(): string {
  const definitions = allToolDefinitions().filter((definition) =>
    definition.metadata.profile.includes('main'),
  );
  return serializeToolDefinitionsForBudget(
    Object.fromEntries(
      definitions.map((definition) => [
        definition.metadata.name,
        {
          description: definition.description,
          inputSchema: definition.inputSchema,
        },
      ]),
    ),
  );
}
