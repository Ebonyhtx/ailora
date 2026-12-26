# ADR-0097: WAN Startup Bootstrap, Inline Theme Init & Read-Only API Compression

- **Date**: 2026-12-27
- **Status**: Accepted
- **Scope**: Interaction Server (`apps/server/src/interaction`), Web Shell (`apps/web`), Build (`apps/web/vite.config.ts`), Docs & Testing

## Context

Running Ailora behind remote WAN transports (Cloudflare Named Tunnel, Tailscale Serve, mobile networks) exposed startup latency that was invisible on `localhost` (1 ms RTT):

1. **Render-blocking `/theme-init.js`**: `apps/web/index.html` loaded the external `/theme-init.js` script with `Cache-Control: no-cache, no-store, must-revalidate`, adding 1 full blocking network RTT before React began parsing.
2. **4-wave serial hydration waterfall**: Opening or refreshing the Desk performed 4 serial network waves before rendering the interactive Desk or opening WebSocket:
   - Wave 1: `GET /api/auth/session`
   - Wave 2: 16 concurrent `/api/*` fetches (including non-visible Settings/Collection/Trash tabs and `GET /api/sync/events?since_seq=0`, which downloaded up to 200 historical event rows only to read `next_seq` and mis-anchored the cursor whenever `event_log` exceeded 200 rows)
   - Wave 3: serial `await GET /api/browser/sessions`
   - Wave 4: serial `await GET /api/threads/:id/messages`
3. **Uncompressed API JSON responses**: Only static files had Brotli/Gzip negotiation; large read-only `/api/*` JSON responses (thread messages, library lists, runs, catalog, bootstrap) were sent uncompressed over Tailscale Serve and direct reverse proxies.
4. **Generic pairing error copy**: Canonical `ERR_AUTH_INVITE_INVALID`, `ERR_AUTH_INVITE_REVOKED`, `ERR_AUTH_RATE_LIMITED`, `ERR_AUTH_UNAUTHENTICATED`, `ERR_AUTH_FORBIDDEN`, and `ERR_AUTH_ORIGIN_MISMATCH` error codes lacked localized copy entries in `apps/web/src/lib/copy/errors.ts`, falling back to a generic inline error message when a pairing invite expired.
5. **PWA manifest credentials behind edge auth**: The `<link rel="manifest">` tag for `/manifest.webmanifest` omitted `crossorigin="use-credentials"`, causing browsers to drop edge-auth cookies (such as Cloudflare Access `CF_Authorization`) when fetching the manifest.

## Decision

1. **Build-time inline `theme-init.js` & manifest credentials**:
   - Keep `apps/web/public/theme-init.js` as the single generated source of truth (`scripts/generate-theme-css.mjs`), preserving dev mode and `theme-init.test.ts`.
   - In `apps/web/vite.config.ts`, inline `public/theme-init.js` directly into `dist/index.html` during production builds (defensively escaping `</script`), removing `/theme-init.js` from the critical path and `sw.js` `PRECACHE_URLS`.
   - Add `crossorigin="use-credentials"` to `<link rel="manifest">` in `apps/web/index.html`.
2. **Unified read-only `GET /api/desk/bootstrap` endpoint**:
   - Export pure read helpers from existing interaction route modules (`settings-char-routes`, `threads-routes`, `runs-routes`, `approvals-routes`, `attention-routes`, `models-routes`, `browser-routes`) and add `RealtimeWsHub.getLatestSeq()` (`SELECT COALESCE(MAX(seq), 0) FROM event_log`) so there is zero duplicated SQL or schema drift.
   - Register `GET /api/desk/bootstrap` (optional `?thread_id=<id>`) with `Cache-Control: no-store, private`.
   - Fail closed identically to `GET /api/auth/session`: unauthenticated callers receive only `{ paired: false, can_bootstrap }`. Authenticated callers receive the full critical Desk snapshot (`session` fields, `settings`, `character`, `threads`, `active_thread_id`, `messages`, `runs`, `requests`, `attention_capsule`, `model_config` / `model_config_error`, `browser_sessions`, `sync_next_seq`) in 1 RTT.
   - Never mint auth/WS tickets or perform state mutations on `GET /api/desk/bootstrap`; `POST /api/ws-ticket` remains strictly `POST`.
   - Retain all existing `/api/*` endpoints unchanged for granular refreshes, tests, and external callers.
3. **Two-tier web hydration**:
   - `App.tsx` calls `GET /api/desk/bootstrap` on startup and cursor-expired resync, applies the critical Desk snapshot, sets `deskHydrated = true` immediately (unlocking interactive chat and WebSocket connection after 1 API RTT), and hydrates secondary tab data (`routines`, `goals`, `boards`, `library`, `libraryTrash`, `identityDocs`, `devices`, `runnerDevices`) asynchronously in the background.
   - If a test harness or older server returns 404 for `/api/desk/bootstrap`, `App.tsx` gracefully falls back to `GET /api/auth/session` + parallelized legacy hydration (moving `listBrowserSessions` and initial `loadMessagesForThread` out of serial waits).
4. **Shared RFC 9110 HTTP compression for static assets & safe read-only `/api/*` JSON**:
   - Extract `apps/server/src/interaction/http-compression.ts` (RFC 9110 `Accept-Encoding` negotiation + async Brotli/Gzip + zero-copy `Uint8Array` view).
   - Apply compression to read-only `GET`/`HEAD` `200` exact `application/json` responses `>= 1024 B` and `<= 16 MiB` with `Vary: Accept-Encoding` (skipping `Content-Disposition` downloads and `Cache-Control: no-transform`, and stripping `Accept-Ranges` and strong `ETag` when compressing), explicitly excluding auth/pairing/ticket/vault/backup/email/capability-token endpoints (`/api/auth`, `/api/pairing`, `/api/ws-ticket`, `/api/vault`, `/api/personal-vault`, `/api/backup`, `/api/email-accounts`, `/api/models/credentials`, `/api/models/vault`, `/api/runner/pairing`, `/api/bundle-preview`, `/api/library/:id/bundle-preview`) for defense-in-depth against compression side channels (BREACH).
5. **Explicit localized auth/pairing error copy**:
   - Map all canonical `ERR_AUTH_*` codes in `apps/web/src/lib/copy/errors.ts` (ZH and EN).

## Consequences

- Page refresh over WAN drops from 6 serial network round-trips (`HTML → theme-init.js → session → 16 APIs → browser sessions → messages`) to **2 round-trips** (`HTML → /api/desk/bootstrap`) with compressed JSON payloads and accurate `sync_next_seq` anchoring.
- Zero new runtime dependencies, zero DB schema migrations, zero relaxation of auth/CSRF/Origin/vault boundaries.
