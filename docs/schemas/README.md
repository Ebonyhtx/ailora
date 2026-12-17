# Generated JSON Schemas

These JSON Schemas are documentation artifacts generated from the runtime zod schemas in
[`packages/protocol/src/manifests.ts`](../../packages/protocol/src/manifests.ts):

- `board.schema.json` ← `BoardManifestSchema`
- `character.schema.json` ← `CharacterConfigSchema`
- `mcp.schema.json` ← `McpServerRegistrySchema`
- `skill.schema.json` ← `SkillManifestSchema`

Regenerate with `pnpm generate:schemas`; verify drift with `pnpm check:schemas` (included in
`pnpm verify`). Runtime validation always uses the zod schemas directly — never edit these JSON
files by hand. Conditional `if`/`then` rules that mirror zod `.superRefine` validators (character
avatar `kind` requirements and MCP `auth_mode=oauth2_pkce` requiring `oauth`) are emitted as
generator patches.
