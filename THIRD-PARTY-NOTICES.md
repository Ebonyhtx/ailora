# Third-Party Notices

This file documents the third-party open-source dependencies, formats, and typography families specified in Ailora's architecture stack (`docs/05-tech-stack.md`, `DESIGN.md`, `package.json`). Because Ailora is currently in its **Foundation & Architecture phase**, application lockfiles will trigger automated dependency-notice synchronization once `apps/` packages are scaffolded.

## Declared Foundation & Runtime Stack

| Component / Standard | License | Role in Ailora |
| :--- | :--- | :--- |
| Node.js 24 LTS / 26 Active LTS (`node:sqlite`) | MIT | Core runtime & embedded SQLite engine |
| `sqlite-vec` | Apache-2.0 / MIT | Local 768d compact vector search extension |
| Drizzle ORM (`drizzle-orm`) | Apache-2.0 | Typed SQL query builder & forward-only migrations |
| Hono (`hono`, `@hono/node-server`) | MIT | Lightweight HTTP, SSE & WebSocket gateway |
| Vercel AI SDK Core (`ai`) | Apache-2.0 | Unified streaming, tool calling & token metering |
| Model Context Protocol SDK (`@modelcontextprotocol/sdk`) | MIT | Sandboxed Stdio & Streamable HTTP MCP transport |
| Zod (`zod`) | MIT | End-to-end boundary & IPC validation |
| Pino (`pino`) | MIT | Structured secret-redacting JSON logs |
| React, Vite & Tailwind CSS v4 | MIT | Web PWA shell & styling system |
| `eslint`, `typescript`, `prettier`, `turbo` | MIT / Apache-2.0 | Monorepo type safety, boundary checks & formatting |

## Self-Hosted Typography (`@fontsource-variable/*`)

- **Newsreader Variable** — SIL Open Font License 1.1 (`OFL-1.1`)
- **Noto Serif SC Variable** — SIL Open Font License 1.1 (`OFL-1.1`)
- **Inter Variable** — SIL Open Font License 1.1 (`OFL-1.1`)
- **JetBrains Mono Variable** — SIL Open Font License 1.1 (`OFL-1.1`)

## Local Voice Models (v1.1 Opt-In)

- **Silero VAD** — MIT
- **Moonshine ASR** — MIT (`moonshine-ai` / Useful Sensors)
- **Whisper.cpp** — MIT
- **Kokoro-82M** — Apache-2.0
