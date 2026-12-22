# ADR-0051: Verifier Boundary, Human Delivery Routing & Media/PDF Deterministic Check Families

- **Status**: Accepted and implemented (2026-12-17); **amended by ADR-0069 (2026-12-20)** — human routing/verifier boundary unchanged; **amended by ADR-0069 (2026-12-20) Phase 3** — verifier primitives extend to the 11-tool clean-room evaluator; human gate is orthogonal/independent from machine routes and human criteria are never sent to the evaluator; media/PDF remain human-only artifact kinds; `app_bundle` deterministic failures route through existing `deliverable_defect`/`missing_artifact` and cannot be overridden by verifier; **amended by ADR-0074 (2026-12-22)** — default-off local auto-pass for non-external `plan`/`aesthetic`/`delivery` checkpoints, preserving real human approval refs/evidence in mixed runs
- **Date**: 2026-12-17
- **Domains**: Protocol / Watch / Orchestrator / Worker / Interaction / Approval / Testing
- **Amends**: ADR-0041 (route mapping, verifier role boundary, evidence/handoff), ADR-0042 (deterministic check catalog v2), ADR-0050 (human checkpoint kinds/evidence/runtime usage)
- **Related**: ADR-0037, ADR-0040, ADR-0047, ADR-0050

## Context

The verifier subagent is a bounded read-only semantic checker. Two gaps remained after
ADR-0041/ADR-0042:

1. Its prompt did not explicitly exclude subjective qualities (aesthetics, style, visual
   taste, price/value, willingness to spend), which no machine can decide reliably. Routing
   subjective criteria into the verifier either produced arbitrary verdicts or forced
   authors to leave them out of acceptance entirely.
2. Media, PDF, and image deliverables had no deterministic floor checks. They could only be
   "blind verified" via free text, and an image/PDF could be delivered with a corrupt header
   or wrong magic bytes without any fact-only gate catching it.

At the same time, the product rule remains: fewer approvals, no second task page, main is the
sole presentation exit, and no keyword/regex guessing for subjectivity. The fix must be
structural: route only from structured brief fields and artifact kinds, keep deterministic
checks fact-only and fail-closed, let the verifier judge only objective content, and let a
human decide subjective or media-delivery choices through the existing durable checkpoint.

## Decision

### 1. Verifier boundary (amend ADR-0041)

- `VERIFIER_SYSTEM_PREFIX` and `buildVerifierPrompt` state that the verifier judges only
  objective content correctness, requirement/acceptance consistency, factual/numeric
  self-consistency, and delivery completeness within the brief. It never grades aesthetics,
  style preferences, visual taste, price/value, or willingness to spend.
- `human_judgment_criteria` is never passed to the verifier prompt, verification packet, or
  verifier acceptance criteria. If a criterion text is duplicated in both
  `acceptance_criteria` and `human_judgment_criteria`, the exact human criterion is filtered
  out before the verifier sees it.
- A `human_checkpoint` route dispatches **no** verifier (deterministic floor → human delivery
  checkpoint → main presentation). A `check_plus_verifier` (or `external_commitment`) route
  with `human_checkpoint_required=true` still runs the verifier for its objective criteria;
  only after the verifier passes does the human checkpoint run. A verifier failure goes to
  repair/degrade first and never reaches the human checkpoint.
- The verifier still cannot override a failed deterministic check; deterministic checks run
  before any verifier or human checkpoint.

### 2. Structured brief extensions (ADR-0041 §3)

`VerificationBriefSchema` (strict, backward compatible — omitted new fields parse as
undefined and derive `human_checkpoint_required=false`) adds:

- `human_judgment_criteria?: string[]` — at most 24 entries, each 1..500 chars; subjective
  aesthetic/choice/price-willingness standards that only a human judges.
- `human_checkpoints?: Array<{ id: string(1..80), kind: CheckpointKind, title: string(1..120),
  prompt?: string(1..1200), required?: boolean }>` — at most 8 entries. `id` matches the
  worker's `request_human_checkpoint` `checkpoint_key`; `required` defaults to true.
- `buildVerificationBrief` and `DelegateWorkerInputSchema` / `delegate_worker` pass both
  fields through (projected/sanitized like other model brief strings). The main self-handbook
  and tool instructions direct subjective requirements into `human_judgment_criteria` and
  pre-declared human decisions into `human_checkpoints`; objective semantic requirements stay
  in `acceptance_criteria`.

### 3. Route mapping `2026-12-17.v1` (amends ADR-0041 §3)

`ROUTE_MAPPING_VERSION = '2026-12-17.v1'`, `CHECK_CATALOG_VERSION = '2026-12-17.v1'`.
`RouteDecisionSchema` accepts persisted legacy `2026-12-16.v1` rows (mapping versions enum)
and defaults missing new fields to `human_checkpoint_required=false` /
`human_checkpoint_reasons=[]`. New derivations always emit `2026-12-17.v1`.

- `VerificationRoute` adds `'human_checkpoint'`; `RouteRuleId` adds `'R-HUMAN-01'`;
  `RouteReasonCode` adds `'human_judgment'`, `'artifact_kind_not_verifiable'`,
  `'declared_human_checkpoint'`.
- `RouteDecision` adds `human_checkpoint_required: boolean` and
  `human_checkpoint_reasons: string[]` closed to `declared_human_criteria` |
  `human_only_artifact_kind` | `declared_checkpoint`. A `human_checkpoint` route requires
  `required=true` plus at least one reason; reasons require `required=true`; `check_only`
  requires mapped criterion check ids.
- Fixed precedence (**first match wins**):
  `R-EXT-01` → `R-NONE-01` → `R-SIMPLE-01` → `R-COMPLEX-FC-01` → **`R-HUMAN-01`** →
  `R-COMPLEX-02` → `R-COMPLEX-01`.
  - `R-EXT-01` remains first; declared human criteria/checkpoints add
    `human_checkpoint_required=true` (external commitment is still require-approval and is
    never `check_only`).
  - `R-NONE-01`/`R-SIMPLE-01`/`R-COMPLEX-FC-01` are unchanged for non-human briefs.
    `R-SIMPLE-01` is blocked by any human signal.
  - `R-HUMAN-01` (route `human_checkpoint`) fires when there is a structured human signal
    (`human_judgment_criteria` or required declared checkpoint, or a human-only artifact kind)
    and no machine semantic/flags complexity remains:
    - declared human signal with `acceptance_criteria` empty and no complex flags → pure
      human route (deterministic checks still run before the checkpoint);
    - all artifacts are human-only kinds with no complex flags → human route regardless of
      free-text acceptance criteria (rule b);
    - free-text acceptance criteria without structured human fields/kinds still route to
      `R-COMPLEX-01` (no keyword/regex downgrade!).
  - When a declared human signal or human-only artifact kind coexists with semantic
    criteria, multiple/mixed artifacts, or complex flags, the existing complex rules still
    match (`R-COMPLEX-02` / `R-COMPLEX-01`) and additionally set
    `human_checkpoint_required=true` with the human reasons; the verifier judges the
    objective part and the human checkpoint gates delivery afterward.
  - Human signals are derived only from structured fields and artifact kinds, never from
    natural-language content.
- `stricterVerificationRoute` ranks `none < check_only < check_plus_verifier <
  human_checkpoint < external_commitment` so reconciliation never downgrades a persisted
  human route to a verifier-only route.

### 4. Deterministic check catalog v2 (amends ADR-0042)

`CHECK_CATALOG_VERSION = '2026-12-17.v1'`. New families `image`, `pdf`, `media` and kinds
(`image_png`, `image_jpeg`, `image_webp`, `image_gif`, `pdf_document`, `audio_file`,
`video_file`) are added to `KNOWN_ARTIFACT_KINDS`/`ARTIFACT_KIND_FAMILY`, and are **not**
added to `CHECK_ONLY_ARTIFACT_KINDS` (the whitelist stays the original five kinds; media/PDF/
image route to human checkpointing after the deterministic floor). New checks are pure Node
built-in byte inspections on `rawBuffer` (never UTF-8 text), read-only and bounded; no new
dependencies.

| Family | Kind(s) | Check IDs | Fact / why machine-decidable / failure class |
| :--- | :--- | :--- | :--- |
| `image` | `image_png`, `image_jpeg`, `image_webp`, `image_gif` | `image.file_exists_readable`, `image.size_within_limit`, `image.signature_valid`, `image.dimensions_parseable` | Exists/readable (missing file → `missing_artifact`); byte size within default 25 MiB (params `min_bytes`/`max_bytes`, integer 0..1 GiB, min≤max) decided from file stat/byte count; magic bytes match PNG/JPEG/WebP/GIF and declared kind (signature parsed from fixed magic bytes); PNG IHDR, JPEG SOF segment scan (bounded 2048 segments), GIF header, WebP VP8/VP8L/VP8X width/height parsed from bytes (optional `min_width`/`max_width`/`min_height`/`max_height` positive integers ≤100000, min≤max; summary `dimensions:WxH`). Parse/mismatch/bounds → `deliverable_defect`; scan-truncated cannot-judge → `unavailable`. |
| `pdf` | `pdf_document` | `pdf.file_exists_readable`, `pdf.size_within_limit`, `pdf.header_valid`, `pdf.basic_structure` | Exists/readable; size within default 25 MiB (same closed size params); header starts with `%PDF-1.x`/`%PDF-2.x`; basic structure checks tail `%%EOF`, `startxref` numeric offset within file pointing to `xref` or `/Type /XRef`, at least one `obj` and `endobj` count ≥ obj count. Encrypted (`/Encrypt`), compressed object streams (`/Type /ObjStm`), or files exceeding the 16 MiB scan cap report `unavailable` (never guessed passed); missing markers/pairing/xref offset → `deliverable_defect`. Summary records `pdf_structure_ok:objs=N,xref=table|stream`. |
| `media` | `audio_file`, `video_file` | `media.file_exists_readable`, `media.size_within_limit`, `media.magic_matches`, `media.container_duration_parseable` | Exists/readable; size within default audio 50 MiB / video 200 MiB (same closed size params); magic matches declared kind/MIME among WAV RIFF/WAVE, MP3 ID3/frame sync, AAC ADTS, Ogg, FLAC, MP4/M4A `ftyp`, QuickTime `qt`, WebM EBML (`magic_matches` mismatch → `deliverable_defect`); container duration parsed only for reliable formats WAV (fmt byteRate + data size), MP4/MOV (`moov`→`mvhd` timescale/duration), WebM (`Segment`→`Info`→`TimecodeScale`+`Duration`) with optional `min_duration_ms`/`max_duration_ms` (integer 0..30 days, min≤max); reliable-container malformed → `deliverable_defect`, truncated/missing moov or unknown duration → `unavailable`; unreliable formats (MP3/Ogg/FLAC/AAC) report `not_applicable` when no duration bounds are requested, and `unavailable` (`duration_bounds_unverifiable`) if bounds were requested so constraints are never silently ignored. Summary `duration_ms:N` / `magic:<fmt>`. |

- Closed parameter validation (`validateCheckCriterionParams`): all new check params reject
  unknown keys; no-param checks (`image.file_exists_readable`, `image.signature_valid`,
  `pdf.file_exists_readable`, `pdf.header_valid`, `pdf.basic_structure`,
  `media.file_exists_readable`, `media.magic_matches`) reject non-empty params; invalid
  params fail route derivation (`R-COMPLEX-FC-01`) and catalog criteria (`invalid_check_criteria`).
- Raw bytes and bounded scanning: binary targets are read via `resolveSafeDataPath` and a
  raw buffer (inline harnesses may pass `contentBase64`); files up to a 16 MiB scan cap are
  read fully (tail kept for marker checks), larger files keep only a bounded head/tail and
  size checks use real file byte length. Binary files are never decoded as UTF-8. `read`
  returns metadata (mime, bytes, binary flag, PDF note) for `application/pdf` like media;
  `read_library` already returns metadata for non-text items.
- Family empty-set bypass removed: explicit criteria for a kind with no allowed check IDs
  (e.g. `code_patch`, unknown kinds) are invalid instead of being accepted; explicit criteria
  must belong to the target kind's allowed family. Default criteria derive all
  parameter-free family checks (for `json`/`csv` still only `data.parse_ok`) when no explicit
  criteria are supplied.
- Artifact metadata (dimensions/duration) is stored only in deterministic evidence
  `summary_ref` (e.g. `dimensions:1024x1024`, `duration_ms:2500`) and mirrored into
  checkpoint evidence width/height/duration fields; `library_items`/handoff artifact top-level
  schemas are unchanged.
- Both `watch/observer.ts` and `orchestrator/acceptance-pipeline.ts` share
  `inferArtifactKindFromMetadata` for MIME/extension → canonical kind inference; missing
  manifest evidence selects the first existence check of the expected family rather than a
  hardcoded document check.

### 5. Human delivery checkpoint runtime (amend ADR-0050)

- After deterministic checks pass (including any verifier pass for complex/external routes)
  and before delivery, `resolveHumanDeliveryGate` (pipeline minimal integration, no pipeline
  rewrite) suspends through the existing checkpoint runtime when:
  - a declared required checkpoint (`brief.human_checkpoints` with `required !== false`) is
    not yet approved, keyed by its `id` (`checkpoint_key`), using its `kind`/`title`/`prompt`;
  - or delivery requires human judgment (route `human_checkpoint`, reason
    `artifact_kind_not_verifiable`, or `human_judgment`), keyed by
    `delivery:<sha256(artifact manifest ids/sha/bytes/kinds).slice(0,16)>`.
- Evidence is built from the collected deliverable manifest: library item ids for safe
  previews, safe `tasks/<run-id>/` path refs only when not in Collection, mime/bytes,
  dimensions/duration parsed from deterministic evidence, kind mapped to
  image/pdf/audio/video/document/file, capped at 12 items; if no previewable item exists a
  bounded text evidence lists only artifact titles (never worker prose).
- The run transitions to `awaiting_user` with a `messages role='card'` checkpoint card
  (kind `delivery` or the declared kind) and structured blocked handoff (`failure_class:
  'needs_user_decision'`, `checkpoint_refs`); worker prose never reaches the user, and main
  remains the sole presentation exit. No verifier is dispatched for `human_checkpoint`.
- Decisions use the existing authenticated `POST /api/checkpoints/:id/decide`:
  - `approved`: run resumes; on pipeline re-entry the matching approved checkpoint satisfies
    the gate, its id is appended as acceptance evidence `{check_id:'human.checkpoint',
    kind:'human', status:'passed', evidence_ref:<checkpoint_id>}` and
    `handoff.checkpoint_refs`, and normal delivery proceeds.
  - `changes_requested`: resumes the worker with the user's comment (existing durable steer +
    `<human_checkpoint_decision>` suffix); repaired deliverables re-enter deterministic
    checks and a fresh delivery checkpoint is created on re-entry (same manifest fingerprint
    reuses the key with a new pending row/card; changed artifacts yield a new fingerprint).
    Human change requests do **not** consume `MAX_AUTO_ACCEPTANCE_RETRIES`/`MAX_RETRY_COST_USD`;
    the run's `max_rounds`/`max_cost_usd`/`timeout_ms` bounds remain the loop guard.
  - `rejected`: cancels the run, cancels pending checkpoints, emits no further model call and
    no user bubble.
- A deterministic check failure still repairs/degrades before this gate; neither a verifier
  pass nor a human approval can be reached for a permanently failed deterministic check.
- `AcceptanceEvidenceSchema` adds `kind:'human'` and allows only `check_id:'human.checkpoint'`
  with `evidence_ref` pointing at the checkpoint; `SubagentHandoffSchema` already carries
  `checkpoint_refs` (up to 16) and `acceptance_evidence` (up to 64).

### 6. Tests and verification

- Protocol tests: constants/versions, closed families/kinds/check ids, closed param contracts,
  all route precedence examples, human flag/reason invariants, legacy brief/mapping
  compatibility, evidence human kind, kind inference.
- Watch tests: every new family pass/fail/unavailable/not_applicable, raw binary PDF/image
  handling, corrupt magic/dimensions/size/structure, duration bounds, missing files, invalid
  params, family empty-set bypass, default derivation, observer route persistence.
- Runtime/acceptance tests: media image delivery → deterministic floor → no verifier →
  delivery checkpoint → approval/resume/delivery with width/height evidence and human
  evidence/handoff refs; text + semantic + human criteria → verifier objective-only prompt
  (no human criteria leaked) → human checkpoint → changes_requested/reject lifecycle;
  deterministic failure repairs under caps and never reaches a human checkpoint or verifier.
- E2E: `e2e:phase2-invariants` covers the media routing approval path and the corrupt-media
  deterministic-failure path; `e2e-agent.mjs` accepts both mapping versions and the new
  `human_checkpoint`/`R-HUMAN-01` contract while asserting existing route invariants.

## Alternatives Considered

- **Ask the verifier to score aesthetics/style/price**: rejected; subjective and
  non-reproducible, violates the verifier boundary and would create arbitrary pass/fail.
- **Keyword/regex routing for aesthetics**: rejected; free text never downgrades a route;
  only structured brief fields and artifact kinds route to human checkpoints.
- **Auto-pass media/PDF when no browser/checker**: rejected; unavailable facts never silently
  pass. PDF encrypted/object-stream cases report `unavailable` instead of guessing.
- **Add image/PDF/media to `check_only`**: rejected; these artifacts still need human
  delivery judgment even after the deterministic floor passes.
- **Count human changes_requested as automatic repair retries**: rejected; human iteration
  is user-driven and bounded by the run's cost/time/round limits, not automatic repair caps.

## Consequences

- Verifier verdicts stay objective and reproducible; subjective and media-delivery decisions
  are explicitly gated by the user through durable, auditable checkpoints.
- Media/PDF/image deliverables gain fact-only floor checks without new dependencies; corrupt
  artifacts are repaired or degraded before a human is ever asked.
- Route decisions remain deterministic and server-derived; legacy rows remain readable and
  old briefs stay compatible.
- Regression coverage spans protocol, Watch binary checks, runtime checkpoint suspension and
  resume, pipeline routing, and the E2E invariant harness.

### Revision 2026-12-20 — ADR-0069 Phase 2 (bundle verification boundary)

Verifier scope, human routing table, and mapping version are unchanged. Bundle files are untrusted content; deterministic bundle/manifest/blob/syntax/browser checks run before any verifier and map failures to the existing repair/degrade paths. Verifier never overrides a failed bundle check, and bundle browser verification is read-only route interception with no core filesystem or main-origin exposure.
