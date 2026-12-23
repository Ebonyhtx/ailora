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

## Provider & Connector Brand Marks (Offline, Monochrome)

The local SVG marks live in `apps/web/public/assets/provider-logos/` and are bundled with the web app (no CDN or runtime network fetch). They were retrieved on 2026-12-23 from the open-source [theSVG](https://github.com/glincker/thesvg) icon collection pinned to commit [`a4e63d1930b012ea032008e8991740e073b4d1b8`](https://github.com/glincker/thesvg/commit/a4e63d1930b012ea032008e8991740e073b4d1b8), then deterministically reduced to single-color `currentColor` paths with `<title>`, colors, and non-path markup removed, arc flags preserved, and coordinates rounded to two decimals. Each file is used solely as a decorative, `aria-hidden` identity cue for a supported provider or connector; all trademarks and brand names remain the property of their respective owners, inclusion does not imply endorsement or affiliation, and upstream license texts plus per-icon metadata remain available in the pinned theSVG repository.

| File (`apps/web/public/assets/provider-logos/`) | theSVG slug / variant | License | Source |
| :--- | :--- | :--- | :--- |
| `openai.svg` | `openai-legacy` / `default` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/openai-legacy/default.svg` |
| `anthropic.svg` | `anthropic` / `mono` | CC0-1.0 | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/anthropic/mono.svg` |
| `google-gemini.svg` | `google-gemini` / `mono` | CC0-1.0 | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/google-gemini/mono.svg` |
| `deepseek.svg` | `deepseek` / `default` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/deepseek/default.svg` |
| `qwen.svg` | `qwen` / `default` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/qwen/default.svg` |
| `zhipu.svg` | `zhipu` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/zhipu/mono.svg` |
| `moonshot.svg` | `moonshot` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/moonshot/mono.svg` |
| `xiaomi-mimo.svg` | `xiaomi-mimo` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/xiaomi-mimo/mono.svg` |
| `tencentcloud.svg` | `tencentcloud` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/tencentcloud/mono.svg` |
| `volcengine.svg` | `volcengine` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/volcengine/mono.svg` |
| `stepfun.svg` | `stepfun` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/stepfun/mono.svg` |
| `siliconflow.svg` | `siliconcloud-siliconflow` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/siliconcloud-siliconflow/mono.svg` |
| `openrouter.svg` | `openrouter` / `mono` | CC0-1.0 | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/openrouter/mono.svg` |
| `opencode.svg` | `opencode` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/opencode/mono.svg` |
| `ollama.svg` | `ollama` / `mono` | CC0-1.0 | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/ollama/mono.svg` |
| `lm-studio.svg` | `lm-studio` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/lm-studio/mono.svg` |
| `xai.svg` | `xai` / `mono` | MIT | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/xai/mono.svg` |
| `github.svg` | `github` / `mono` | CC0-1.0 | `https://github.com/glincker/thesvg/blob/a4e63d1930b012ea032008e8991740e073b4d1b8/public/icons/github/mono.svg` |

## Paper Shaders (Optional Web UI Decoration)

- **Packages**: `@paper-design/shaders-react@0.0.84` and transitive `@paper-design/shaders@0.0.84` (declared only in `apps/web/package.json`).
- **License**: Apache-2.0 for both packages; the upstream `NOTICE` is reproduced verbatim below.
- **Source**: `https://github.com/paper-design/shaders` / `https://shaders.paper.design` (pinned via `pnpm-lock.yaml`).
- **Bundled attribution (upstream NOTICE)**:

  ```text
  Paper Shaders
  Copyright 2026 Paper

  Powered by Paper Shaders:
  https://shaders.paper.design
  ```

- **Usage**: A lazy-loaded, decorative WebGL2 paper-fiber layer (`apps/web/src/components/PaperShimmer.tsx` + `PaperShimmerCanvas.tsx`, ADR-0081) rendered only on startup/onboarding and listed empty surfaces. It uses the `PaperTexture` preset's built-in fragment shader with resolved colors and its bundled noise image; Ailora's color/opacity/motion treatment is applied by CSS. The package imports no network, analytics, or telemetry code, and no CDN or runtime fetch is used. When WebGL2 is unavailable or motion is off/reduced, the shader chunk is not loaded and the existing static `.ailora-grain` paper texture remains.
