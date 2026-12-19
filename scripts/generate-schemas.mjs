#!/usr/bin/env node
/**
 * Generate the public JSON Schema documents from the runtime zod schemas in
 * `packages/protocol/src/manifests.ts`. The JSON schemas are documentation artifacts;
 * runtime validation always uses the zod schemas directly. Run `--check` in gates to
 * guarantee the checked-in JSON never drifts from zod.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import prettier from 'prettier';
import { zodToJsonSchema } from 'zod-to-json-schema';

const ROOT = process.cwd();
const DIST = join(ROOT, 'packages/protocol/dist/index.js');

if (!existsSync(DIST)) {
  console.error('[schemas] protocol dist missing; run pnpm --filter @ailora/protocol build first');
  process.exit(1);
}

const { BoardManifestSchema, CharacterConfigSchema, McpServerRegistrySchema, SkillManifestSchema } =
  await import(pathToFileURL(DIST).href);

const schemas = [
  {
    file: 'board.schema.json',
    schema: BoardManifestSchema,
    meta: {
      $id: 'https://ailora.cloud/schemas/board.schema.json',
      title: 'Ailora Custom App Manifest (应用)',
      description:
        'Schema for user-grown Left-Rail Custom Boards (html_app, gallery, collection, dashboard, note).',
    },
  },
  {
    file: 'character.schema.json',
    schema: CharacterConfigSchema,
    meta: {
      $id: 'https://ailora.cloud/schemas/character.schema.json',
      title: 'Ailora Character & Persona Configuration',
      description:
        'Schema for the companion persona & tone configuration payload (legacy $AILORA_DATA_DIR/config/character.json path is retired).',
    },
    patch(json) {
      // zod `.superRefine` enforces kind-specific required fields; JSON Schema mirrors it
      // with conditional `if`/`then` because the generator only emits structural rules.
      const avatar = json.properties?.avatar;
      if (avatar && typeof avatar === 'object') {
        avatar.allOf = [
          { if: { properties: { kind: { const: 'preset' } } }, then: { required: ['preset_id'] } },
          {
            if: { properties: { kind: { const: 'custom_file' } } },
            then: { required: ['file_path'] },
          },
        ];
      }
    },
  },
  {
    file: 'mcp.schema.json',
    schema: McpServerRegistrySchema,
    meta: {
      $id: 'https://ailora.cloud/schemas/mcp.schema.json',
      title: 'Ailora Pinned MCP Server Registry',
      description:
        'Schema for pinned MCP server registry entries (now represented in Agent Plugins 1.0.0 mcp.json; legacy $AILORA_DATA_DIR/config/mcp.json path is retired) enforcing manifest pinning and egress allowlists.',
    },
    patch(json) {
      // zod `.superRefine` requires `oauth` for oauth2_pkce; mirror it with conditional if/then.
      const item = json.properties?.servers?.items;
      if (item && typeof item === 'object') {
        item.allOf = [
          {
            if: { properties: { auth_mode: { const: 'oauth2_pkce' } } },
            then: { required: ['oauth'] },
          },
        ];
      }
    },
  },
  {
    file: 'skill.schema.json',
    schema: SkillManifestSchema,
    meta: {
      $id: 'https://ailora.cloud/schemas/skill.schema.json',
      title: 'Ailora Vetted SKILL.md Manifest',
      description:
        'Schema for vetted SKILL.md frontmatter & plugin skill component manifests (Agent Plugins 1.0.0 packages and legacy workspace/custom-skills import). Enforces least-privilege tool allowlists and pre-install static vetting.',
    },
  },
];

async function generate(entry, file) {
  const raw = zodToJsonSchema(entry.schema, {
    target: 'jsonSchema2019-09',
    $refStrategy: 'root',
  });
  delete raw.$schema;
  entry.patch?.(raw);
  const ordered = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    ...entry.meta,
    ...raw,
  };
  const config = (await prettier.resolveConfig(join(ROOT, 'docs/schemas', file))) ?? {};
  return prettier.format(JSON.stringify(ordered), { ...config, parser: 'json' });
}

let drifted = false;
for (const entry of schemas) {
  const target = join(ROOT, 'docs/schemas', entry.file);
  const next = await generate(entry, entry.file);
  const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
  if (process.argv.includes('--check')) {
    if (current !== next) {
      console.error(`[schemas] DRIFT: docs/schemas/${entry.file} is out of date with zod`);
      drifted = true;
    }
  } else if (current !== next) {
    writeFileSync(target, next, 'utf8');
    console.log(`[schemas] wrote docs/schemas/${entry.file}`);
  }
}

if (process.argv.includes('--check')) {
  if (drifted) {
    console.error('[schemas] run `pnpm generate:schemas` to regenerate');
    process.exitCode = 1;
  } else {
    console.log(`[schemas] OK: ${schemas.length} JSON Schemas match zod definitions.`);
  }
}
