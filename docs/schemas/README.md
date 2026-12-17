# Generated JSON Schemas

These JSON Schemas are documentation artifacts generated from the runtime zod schemas in
[`packages/protocol/src/manifests.ts`](../../packages/protocol/src/manifests.ts):

- `board.schema.json` ← `BoardManifestSchema`
- `character.schema.json` ← `CharacterConfigSchema`
- `mcp.schema.json` ← `McpServerRegistrySchema`
- `skill.schema.json` ← `SkillManifestSchema`

Regenerate with `pnpm generate:schemas`; verify drift with `pnpm check:schemas` (included in
`pnpm verify`). Runtime validation always uses the zod schemas directly — never edit these JSON
files by hand. The character avatar `kind` conditional (`if`/`then`) is emitted as a generator
patch mirroring the zod `.superRefine`.
