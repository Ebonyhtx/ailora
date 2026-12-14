# ADR-0032: Settings Autosave, Delivery Resilience & Shared Sandbox Workspace Access

- **Status**: Accepted (2026-12-15)
- **Date**: 2026-12-15
- **Domain**: Web UI / Settings / Interaction / Worker / Orchestrator / Config / Sandbox / Testing
- **Amends**: ADR-0024 (delivery completeness), ADR-0027/0028 (acceptance/delivery), ADR-0030 (font scale & controls), ADR-0031 (pre-approval ledger empty state). Adds no new top-level dependency and no database migration.

## Context

A round of real usage exposed five classes of defects:

1. Settings edits could silently disappear: the proactive-reminder `NumberField` only updated a local draft without committing on step buttons, `MemoryRhythmSection` dropped updates while another request was pending, and App replaced concurrent `ui_prefs` PATCHes without ordering. Quiet-hours inputs were raw text/time fields that were hard to use on small screens. The font-size control only changed message text with three steps, and desktop settings typography was too small.
2. A writing task with vague user wording (“每篇几百字”) had invented numeric gates (`400–600 字`) injected into the delegated brief and acceptance criteria. When acceptance failed after reopen, the failed-run reply suppressed `delivery_group`, and repeated `write` publications from the same source file created several library items with the same filename title.
3. Model prices were not discoverable in Settings, and the model-ID input offered an unmanageably long native datalist.
4. When no automatic-execution grants existed, `权限与凭据` hid the entire ledger entry instead of showing a calm empty state.
5. Hardened sandbox containers run as uid/gid `10001:10001` on a host bind mount. Per-run workspaces created by the core process (uid 1000 locally or 65532 in the distroless image) were mode `0755`/`0644`, so `shell` and declared checks failed with `Permission denied` even when Docker and the broker were reachable. This also affected host-deployed preview setups where the broker is started natively.

## Decision

### 1. Settings persistence & controls

- `NumberField` gains an `onCommit` hook invoked by step buttons and keyboard stepping; `TimeField` becomes a Base UI `Popover` two-column hour/minute picker (with a “now” shortcut) that portals into the enclosing settings `<dialog>` so it is never occluded by the top layer. Both use styled triggers instead of raw inputs.
- `MemoryRhythmSection` tracks a set of pending preference keys instead of a single slot so rapid changes are queued rather than dropped. Proactive-limit edits commit on blur, Enter, and every +/- step with clamping to `0..999` and reflection of the latest intended value.
- `App` serializes `ui_prefs` PATCH requests through a promise queue with a monotonic sequence counter: UI updates optimistically from the latest ref, server responses only replace local state when they belong to the latest request, and failures roll back to the pre-edit snapshot and surface an error notice. Settings that cannot auto-save keep explicit save actions; model/provider saves already use a serialized draft-ref queue and keep their own save badge.
- `FontScale` expands to five levels (`small`, `compact`, `comfortable`, `large`, `xlarge`) in web types, `PATCH /api/settings`, and backup restore validation. Root CSS variable `--ailora-ui-scale` scales all typographic tokens; Settings sizes, contrast tokens (`--ailora-text-secondary` for descriptions), headings, and responsive spacing scale with it. English and Chinese labels are provided, and mobile layout stacks controls cleanly.

### 2. Delegation truthfulness & delivery resilience

- The Agent Core prompt and `delegate_worker` protocol descriptions explicitly forbid converting vague length wording into fixed numeric requirements.
- As a deterministic backstop, `delegate_worker` reads the latest user message from the thread: numeric length ranges/single bounds in `acceptance_criteria` that the user never stated are dropped, and invented numeric phrases in `goal` / `constraints` / deliverable descriptions are softened to qualitative wording (`篇幅适中`). Explicit numeric bounds from the user are preserved.
- `publishLibraryItem` accepts an optional `sourcePath`; publications are tagged with `worker_source_path:<path>` and the same run + same source path updates the existing library item in place (overwriting its stored file and metadata) rather than creating duplicates. `write`, `finish.deliverable_paths`, artifact auto-publishing, and worker completion all pass `sourcePath`.
- A failed run that nevertheless has deliverables publishes them: the thread reply includes a partial, friendly summary (“已经写好了…还有一处没达到要求…”) followed by the normal separate `delivery_group` bubble. Hard acceptance failure remains fail-closed for run status; advisory runs stay unaffected.
- Multi-file worker completion only derives a shared quoted title when there is one deliverable, avoiding identical titles for distinct files.

### 3. Model pricing & compact model suggestion

- `ModelsSection` shows a concise price line per model (custom override, official reference, local free, or not catalogued).
- `ModelEditModal` displays the bundled official reference price card for the selected provider/model (input/output per 1M USD, provider, checked date, cache-read price when known, stale/note indicators) and exposes optional custom input/output per-1M USD overrides that persist on the model entry. Blank custom fields fall back to the official catalog.
- The model-ID field is a controlled combobox with a filtered suggestion list capped at eight entries rather than a native `<datalist>` containing the entire catalog.

### 4. Scheduled-automation ledger empty state

- Settings → `权限与凭据` always renders the `自动执行授权` card with an explanatory description; when there are no active grants it shows a calm empty state instead of hiding the entry. Active rows still show range/usage/expiry and a single `收回` action. This amends ADR-0031's visibility rule.

### 5. Shared sandbox workspace permissions

- `config/workspace-fs.ts` adds `prepareSandboxWorkspaceDir`, `relaxSandboxWorkspacePath`, and `sandboxShellCommand`:
  - per-run task workspaces are created and normalized to directory `0777` / file `0666` (symlinks and dependency/cache directories skipped) so uid `10001:10001` can read and write the bind mount;
  - core atomic writes inside a workspace chmod the temp file `0666` and keep parent directories shared before rename;
  - sandbox shell commands and declared acceptance checks prepend `umask 000` so files/directories created inside the container stay shared with the core process.
- Worker tool construction, acceptance checks, stdio MCP sandbox jobs, and the capability sandbox bridge all prepare their workspace before invoking the broker. Broker security flags remain unchanged (`--network=none`, `--read-only`, `--cap-drop=ALL`, `--user=10001:10001`, allowlisted image, `tasks/<run-id>` mount).

## Consequences

- Rapid settings changes no longer revert or drop; quiet hours and proactive limits are usable on desktop and mobile; text sizing is a global five-step preference.
- Failed writing tasks disclose deliverables instead of looking like total failure, repeated rewrites stay one library item, and unstated numeric gates no longer poison delegation.
- Official model pricing is visible and overridable without hunting; model selection is compact and searchable.
- Hardened sandboxes work on host-bind-mount deployments (including local WSL preview with Docker Desktop integration) without weakening container isolation.
- Tests: web settings/autosave/time-picker/permission-empty-state tests, server delegation sanitization/library source-path/failed-run delivery/repair tests, plus existing server and web suites.
