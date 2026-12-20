# ADR-0042: Closed Deterministic Acceptance Check Catalog & Check-Only Delivery Gate

- **Status**: Accepted (2026-12-16); **amended by ADR-0051 (2026-12-17)** — catalog v2 adds `image`/`pdf`/`media` families and 12 binary checks (`CHECK_CATALOG_VERSION = '2026-12-17.v1'`); **amended by ADR-0069 (2026-12-20)** — catalog ID list/version unchanged; **amended by ADR-0069 (2026-12-20) Phase 3** — active checks converge to the closed 8-item Layer 0 `carrier.*` catalog (`CARRIER_CHECK_CATALOG_VERSION='2026-12-20.v1'`); legacy 25 check IDs are historical read-only, no per-stack expansion; existing `web.*` checks are surface-aware for `app_bundle` targets (manifest/blob verification and `verifyBundle` browser smoke)
- **Date**: 2026-12-16
- **Domain**: Watch / Orchestrator / Worker / Interaction / Protocol / Testing
- **Amends**: ADR-0024 (acceptance gate), ADR-0028 (runtime eval), ADR-0037 (resilient app delivery), ADR-0041 (graded verification & route mapping)

## Context

Acceptance currently mixes three different judges in one path:

- `WatchObserver.inspectAcceptance` performs deterministic checks (persisted sandbox/workspace
  verdicts, summary/plan state) and can also call a model to "judge whether the finished
  deliverables satisfy every acceptance criterion".
- The post-turn validator guesses model intent from Chinese sentence patterns.
- Semantic quality has no bounded, read-only verifier role.

The frozen architecture separates them cleanly:

| Judge | Decides | Nature | Owner | Outcome |
| :--- | :--- | :--- | :--- | :--- |
| Deterministic check (the scale) | Artifact facts | Binary, reproducible, machine-decidable | Runtime read-only hard gate `watch/` | Failure → `deliverable_defect`/`missing_artifact` → decision table dispatches worker repair; report only |
| Verifier subagent (quality inspector) | Semantics / requirement consistency / quality | Read-only judgment with reasons/suggestions | Dispatcher-dispatched read-only subagent (ADR-0041 trigger) | `pass`/`needs_fix`/`reject`/`unavailable` back to dispatcher; cannot override a failed check |
| Post-turn intent guesser (legacy) | Guesses model intent/Chinese sentence claims | Patches that inevitably miss or misfire | Deleted (ADR-0041 §7) | Replaced by `ActionReceipt` reference invariants; no renamed revival |

This ADR freezes the **deterministic check catalog, its closed `check_id` set, the
`CHECK_ONLY_ARTIFACT_KINDS` whitelist, failure classification, static-fallback warning
semantics, and the ADR-only expansion process**. Phase 2 implements it; Phase 0 changes no
behavior.

## Decision

### 1. Deterministic check is a runtime read-only gate, not an Agent

- `WatchObserver.inspectAcceptance` is retained and narrowed into the closed deterministic check
  gate. It is **not** an Agent, not a subagent, occupies no role/depth (ADR-0040), and is not
  subject to `MAX_SUBAGENT_DEPTH`.
- It runs **before** any verifier. It is strictly fact-only:
  - **No LLM calls, no semantic prompts, no content-quality judgment.**
  - **No artifact modification, no fix, no retry, no suppression.** It only reports.
  - It may record read-only findings/acceptance evidence rows; it must not mutate run state,
    artifacts, plan steps, or prompts; orchestration decides repairs/reopens via the decision
    table.
- Check results use exactly four statuses: `passed | failed | unavailable | not_applicable`.
  `skipped` is forbidden (it must never mask unavailability). Static fallback must carry an
  explicit warning code (`WARN_BROWSER_SMOKE_UNAVAILABLE`) and follow ADR-0037.
- Evidence is recorded in the handoff's `acceptance_evidence` (ADR-0041) with
  `{ check_id, kind, status, summary_ref, evidence_ref?, warning_code? }`. Deterministic check
  evidence uses `kind: 'deterministic' | 'sandbox' | 'browser' | 'static'`; verifier semantic
  evidence uses `kind: 'verifier'` (referencing its `VerificationDecision`) in the same evidence
  array or `verification_refs` and can never overwrite a failed deterministic check.
- A deterministic check failure maps to `failure_class: 'deliverable_defect'` (missing artifact
  maps to `'missing_artifact'`). There is **no** `check_failed` failure class. The check layer
  does not repair and does not decide retries; the dispatcher applies the ADR-0041 decision table
  (worker repair up to `MAX_AUTO_ACCEPTANCE_RETRIES = 2`, `MAX_RETRY_COST_USD = 0.50`, idempotency
  keys, rerun checks, then verify).

### 2. Closed artifact families and deterministic check catalog

`CHECK_CATALOG_VERSION = '2026-12-17.v1'` (v1 was `2026-12-16.v1`; see §7 for the v2 families).

Artifact families and their closed check lists (facts only, no runtime selection). The family
identifiers are exactly `web_app`, `document`, and `data_result`:

| Artifact family | Artifact kinds (`artifact_kind`) | Deterministic check IDs | Fact decided |
| :--- | :--- | :--- | :--- |
| `web_app` (web page / app) | `static_html` (the only `web_app` kind eligible for `check_only`) | `web.file_exists_readable`, `web.size_within_limit`, `web.syntax_parse`, `web.static_self_contained_csp`, `web.browser_render_smoke` | File exists/readable; ≤ 1 MiB (1,048,576 bytes raw and sanitized); HTML/JS syntax parse; self-contained + CSP-safe (no `eval`/`Function`/string timers); opens/renders with zero console/page errors when a browser sidecar/CDP is available |
| `document` | `markdown_document`, `plain_text_document` | `doc.file_exists`, `doc.non_empty`, `doc.encoding_format_parseable`, `doc.links_reachable` | File exists; non-empty; encoding/format parseable; links reachable (reachability only, never content quality) |
| `data_result` | `json_data`, `csv_data` | `data.parse_ok`, `data.schema_valid`, `data.required_fields_types`, `data.value_ranges_constraints` | Parse succeeds; schema valid; required fields/types present; numeric ranges/contract constraints hold |

Closed whitelist:

```ts
export const CHECK_ONLY_ARTIFACT_KINDS = [
  'static_html',
  'markdown_document',
  'plain_text_document',
  'json_data',
  'csv_data',
] as const;

export const CHECK_CATALOG_VERSION = '2026-12-17.v1';
```

Closed `check_id` catalog (unknown IDs are rejected by protocol/version validation, never
ignored):

```text
web.file_exists_readable
web.size_within_limit
web.syntax_parse
web.static_self_contained_csp
web.browser_render_smoke
doc.file_exists
doc.non_empty
doc.encoding_format_parseable
doc.links_reachable
data.parse_ok
data.schema_valid
data.required_fields_types
data.value_ranges_constraints
```

Acceptance criteria on the `check_only` route are structured predicates:

```ts
interface CheckCriterion {
  check_id: string; // must exist in the closed catalog above
  params?: Record<string, unknown>; // e.g. schema, required_fields, value_ranges; parsed and validated by that check
}
```

### 3. Static browser-smoke fallback and unavailable semantics

- `web.browser_render_smoke` when a managed browser/CDP sidecar is available and runs: `passed`
  when loading/rendering reports zero console/page errors, `failed` when the browser reports
  errors.
- When no browser sidecar/CDP is available: the check is recorded as `unavailable` with
  `warning_code: 'WARN_BROWSER_SMOKE_UNAVAILABLE'` and `smokeTestedInBrowser: false` — never
  rewritten to `passed`. ADR-0037 explicitly permits the deterministic static floor (the other
  web checks passing) to keep the deliverable eligible, preserving and surfacing the explicit
  warning in verification evidence and user-safe notes.
- A browser verification attempt that throws fails closed (`failed`), never silently static-pass.
  If a static check fails, the result is `failed` regardless of browser availability.
- Any other check `unavailable` has no permitted fallback: it must not be silently treated as
  pass; it maps to `failure_class: 'verifier_unavailable'`/needs-user-decision and `main`
  explicitly tells the user (no auto-pass).

### 4. Check-only gate and route mapping examples

`check_only` is valid only when the server proves all of:

1. Exactly **1** artifact;
2. `artifact_kind` is in `CHECK_ONLY_ARTIFACT_KINDS`;
3. Every acceptance criterion is a structured predicate whose `check_id` is in the closed catalog
   (no free-text/semantic/aesthetic/accuracy/interaction criterion);
4. No external commitment;
5. Manifest is complete and no required brief field is missing.

Any deviation fails closed: multiple artifacts, semantic/free-text criteria (R-COMPLEX-01),
non-whitelisted known kinds (R-COMPLEX-02), unknown/undeclared kinds, invalid/missing declared
`check_id`s or incomplete manifests (R-COMPLEX-FC-01), or external commitment (`external_commitment`)
upgrades the route (ADR-0041 §3). The server re-derives and validates `RouteDecision`; the
worker/main cannot declare simplicity in free text.

Route examples frozen as part of the contract (new examples/entries require an ADR amendment plus
regression tests):

| Rule | Example | Expected result |
| :--- | :--- | :--- |
| `R-SIMPLE-01` | One `static_html` deliverable; criteria are `web.file_exists_readable`, `web.size_within_limit`, `web.syntax_parse`, `web.static_self_contained_csp`, `web.browser_render_smoke`; no aesthetics/interaction/content semantics | `check_only`: deterministic checks pass → single main presentation turn (30s / 300 tokens), **0 verifier calls** |
| `R-SIMPLE-01` | One `markdown_document`/`plain_text_document` converted from provided text; criteria are `doc.file_exists`, `doc.non_empty`, `doc.encoding_format_parseable`, `doc.links_reachable` | `check_only`, 0 verifier calls |
| `R-SIMPLE-01` | One `json_data`/`csv_data` conversion with concrete schema/fields/ranges mapped to `data.parse_ok`, `data.schema_valid`, `data.required_fields_types`, `data.value_ranges_constraints` | `check_only`, 0 verifier calls |
| `R-COMPLEX-01` | Single `static_html` file with criteria requiring aesthetics, brand tone, accuracy, or usability; interactive to-do app (single HTML artifact); industry report/creative copy; data analysis with conclusions; any natural-language semantic/free-text criterion | `check_plus_verifier`: check → verifier → single main acceptance/presentation turn (60s / 600 tokens) |
| `R-COMPLEX-02` | Report + chart + summary whose numbers must agree; research requiring external fact verification with citations; multi-file app/code change; dynamic content; known/declared artifact kind not in the `check_only` whitelist (e.g. `code_patch`) | `check_plus_verifier` |
| `R-COMPLEX-FC-01` | Unknown/undeclared artifact kind; a declared structured check criterion with missing/invalid/unknown `check_id`; missing manifest/brief field | `check_plus_verifier` (fail-closed) |
| `R-EXT-01` | External send/publish/submit/booking, or deliverable before payment — even one small file | `external_commitment`, never `check_only`; approval remains independent and per-action |
| `R-NONE-01` | Chat, Q&A, pure reminder, artifact-less lightweight action (even with acceptance text) | `none`, no verifier |

Rule matching precedence is fixed by ADR-0041 §3 (`R-EXT-01` → `R-NONE-01` → `R-SIMPLE-01` →
`R-COMPLEX-FC-01` → `R-COMPLEX-02` → `R-COMPLEX-01`; first match wins) so `matched_rule_id` is
unique and deterministic. A known/declared artifact kind that is not in the `check_only` whitelist
maps to `R-COMPLEX-02`; an unknown/undeclared kind, missing field/manifest, or a declared
structured criterion with an invalid/missing `check_id` maps to `R-COMPLEX-FC-01`. Natural-language
semantic/free-text requirements are intentional semantic criteria and map to `R-COMPLEX-01`, not
`R-COMPLEX-FC-01`.

### 5. Failure classification and check layer red lines

- Deterministic check `failed` → `deliverable_defect`; file/artifact missing → `missing_artifact`.
  Both go to the ADR-0041 decision table: the dispatcher dispatches worker repair (prefer original
  worker; otherwise a new worker with check feedback/evidence), reruns deterministic checks, then
  re-verifies if the route requires a verifier. Retry cap `MAX_AUTO_ACCEPTANCE_RETRIES = 2`,
  cost cap `MAX_RETRY_COST_USD = 0.50` (and `<= run.max_cost_usd`), idempotency key on every
  retry; counts/cost persist at task level.
- The check layer must never repair, modify, retry, suppress, or auto-reopen artifacts/runs.
- A verifier can never override a `failed` deterministic check; check always runs before the
  verifier. A verifier `unavailable` is never auto-pass; `main` asks the user.
- Three anti-bloat red lines (hard):
  1. **Check decides facts only, never semantics.** Adding "content quality", "copy is
     appropriate", "matches user intent", or similar semantic judgments to a check is rejected —
     that belongs to the verifier.
  2. **The check list is closed.** A new check requires amending this ADR with: the exact fact it
     decides, why a machine can decide it, how failures classify, simple/complex examples, and
     regression tests; bump `CHECK_CATALOG_VERSION` (and `mapping_version` if routing changes).
     Incident-driven "last time we missed X, add check X" is forbidden.
  3. **Check failure goes to the decision table.** The check layer only reports; repair is a
     worker action dispatched by the dispatcher, never logic inside the check.

### 6. Phase 2 implementation and verification

- Refactor `WatchObserver.inspectAcceptance` to evaluate the closed catalog and emit structured
  `acceptance_evidence` with the frozen `check_id`/status/warning fields; keep it read-only and
  fact-only.
- **Delete** the model-based semantic acceptance judgement from the check path (the `watch`
  scenario acceptance LLM call and its semantic prompt); semantic evaluation moves exclusively
  to the bounded read-only verifier subagent (ADR-0041). `containsInternalFailureLeak` and the
  post-hoc sentence validator are not part of the check layer.
- Wire `SubagentHandoff.acceptance_evidence` and `RouteDecision` validation: server rejects
  `check_only` with free-text criteria, multiple artifacts, unknown artifact kinds, unknown
  `check_id`s, or external commitment; `check_only` passes flow directly to one main presentation
  turn with zero verifier calls.
- Preserve ADR-0037 static-floor semantics and real-browser-error failure.
- Verification required before Phase 2 acceptance:
  - Unit/integration tests for each catalog family's pass/fail/unavailable cases: web syntax/static
    failure, real browser error failure, no-sidecar static fallback with
    `WARN_BROWSER_SMOKE_UNAVAILABLE`, document empty/unparseable/broken link, data schema/range
    errors, missing artifact classification.
  - Ordering & non-override tests: deterministic check runs before verifier; verifier cannot
    override a failed check; check `unavailable` is never auto-passed; check layer makes zero LLM
    calls and performs zero artifact writes.
  - Route mapping tests: the R-SIMPLE/R-COMPLEX/R-EXT/R-NONE/R-FC examples above (including
    server-side rejection of `check_only` free-text/multi-artifact/unknown kind and
    `external_commitment` never `check_only`).
  - Repair loop tests: check failure → worker repair (max 2, cost cap, idempotency key) → rerun
    check → verify/deliver; user sees only final result; exceeding caps is explained.
  - E2E: simple deliverable makes 0 verifier calls and one main presentation turn; complex/external
    goes check → verifier → main single acceptance/presentation turn; **failed check cannot be
    overridden by verifier**; verifier unavailable never auto-passes.

## Consequences

- Deterministic facts are weighed by a closed, versioned, reproducible machine gate; semantic
  quality is judged only by a separate bounded read-only verifier when the frozen trigger predicate
  requires it.
- Simple deliverables avoid an unnecessary verifier call and are delivered by one short main turn;
  complex/external deliverables get explicit semantic verification under hard caps.
- The check layer cannot grow into an accidental blacklist or auto-repair loop: additions require
  an ADR amendment with facts/examples/tests, and failures always route to dispatcher decisions.
- Legacy mixed judging (LLM semantic evaluation inside `watch/` acceptance and regex claim
  guessing) is removed in Phase 2/3 rather than extended; legacy data-shape compatibility remains
  read-only for release N and is deleted at N+1 (ADR-0041 §11).


### 7. Revision 2026-12-17 — catalog v2: `image`, `pdf`, and `media` families (ADR-0051)

`CHECK_CATALOG_VERSION = '2026-12-17.v1'` adds three closed families and seven known artifact
kinds without changing the `CHECK_ONLY_ARTIFACT_KINDS` whitelist (still the original five
kinds; media/PDF/image are never `check_only` and route to a human delivery checkpoint after
the deterministic floor). All new checks are pure Node built-in byte inspections on the raw
buffer (never UTF-8 text), read-only, dependency-free, and bounded.

| Family | Kinds | Check IDs | Fact / why machine-decidable / failure class | Simple + complex examples |
| :--- | :--- | :--- | :--- | :--- |
| `image` | `image_png`, `image_jpeg`, `image_webp`, `image_gif` | `image.file_exists_readable`, `image.size_within_limit`, `image.signature_valid`, `image.dimensions_parseable` | Readable/exists (`missing_artifact`); size within default 25 MiB with optional `min_bytes`/`max_bytes` (integer 0..1 GiB, min≤max) decided from byte count (`deliverable_defect`); magic bytes match PNG/JPEG/WebP/GIF and declared kind (`deliverable_defect`); PNG IHDR / JPEG bounded SOF scan / GIF header / WebP VP8·VP8L·VP8X width×height parsed from bytes with optional `min_width`/`max_width`/`min_height`/`max_height` (positive int ≤100000, min≤max) (`deliverable_defect`; truncated scan → `unavailable`); summary `dimensions:WxH`. | Simple: one generated 1024×1024 PNG passes all four checks → human delivery checkpoint. Complex: a JPEG declared as `image_png` fails `image.signature_valid`; a 24-bit poster exceeding `max_bytes` or below `min_width` fails bounds and repairs before any human. |
| `pdf` | `pdf_document` | `pdf.file_exists_readable`, `pdf.size_within_limit`, `pdf.header_valid`, `pdf.basic_structure` | Readable/exists; size within default 25 MiB (same closed size params); header starts with `%PDF-1.x`/`%PDF-2.x`; basic structure checks tail `%%EOF`, numeric `startxref` offset within the file pointing at `xref` or `/Type /XRef`, ≥1 `obj` and `endobj` count ≥ obj count. Encrypted (`/Encrypt`), compressed object streams (`/Type /ObjStm`), and files above the 16 MiB scan cap report `unavailable` (never guessed passed); invalid/missing markers → `deliverable_defect`. Summary `pdf_structure_ok:objs=N,xref=table|stream`. | Simple: an uncompressed generated PDF passes header/structure/size. Complex: a truncated PDF missing `%%EOF` fails; an encrypted or object-stream-compressed PDF is `unavailable` (explicit needs-user handling, not silent pass); a binary PDF with non-UTF-8 bytes is parsed via raw buffer. |
| `media` | `audio_file`, `video_file` | `media.file_exists_readable`, `media.size_within_limit`, `media.magic_matches`, `media.container_duration_parseable` | Readable/exists; size within default audio 50 MiB / video 200 MiB (same closed size params); magic matches declared kind/MIME among WAV (`RIFF`/`WAVE`), MP3 (`ID3`/frame sync), AAC ADTS, Ogg, FLAC, MP4/M4A `ftyp`, QuickTime `qt`, WebM EBML (`deliverable_defect`); duration parsed only for reliable WAV/MP4(MOV)/WebM containers with optional `min_duration_ms`/`max_duration_ms` (int 0..30 days, min≤max): malformed reliable container → `deliverable_defect`, missing moov/unknown duration/truncated scan → `unavailable`; unreliable formats (MP3/Ogg/FLAC/AAC) → `not_applicable` without bounds, `unavailable` (`duration_bounds_unverifiable`) when bounds requested. Summary `magic:<fmt>`, `duration_ms:N`. | Simple: a 1 s WAV passes magic/duration checks. Complex: an MP4 declared with `video/webm` MIME fails `media.magic_matches`; an MP3 has duration `not_applicable` (but bounds request yields `unavailable`); a 2.5 s MP4/WebM is parsed from `mvhd`/EBML Info. |

Closed parameter contract (validated in `validateCheckCriterionParams`): all new checks reject
unknown param keys; no-param checks (`image.file_exists_readable`, `image.signature_valid`,
`pdf.file_exists_readable`, `pdf.header_valid`, `pdf.basic_structure`,
`media.file_exists_readable`, `media.magic_matches`) reject non-empty params; invalid params
make criteria invalid → route `R-COMPLEX-FC-01` / catalog `invalid_check_criteria`.

Reading and bypass red lines: binary targets use `resolveSafeDataPath` + raw buffer (inline
harnesses may pass base64), with a 16 MiB full-scan cap and bounded head/tail for larger
files; binary bytes are never decoded as UTF-8 (`read` returns PDF metadata like media;
`read_library` already returns non-text metadata). Explicit criteria for a kind with no allowed
check IDs (e.g. `code_patch`, unknown kinds) are invalid rather than accepted — the family
empty-set bypass is removed (`!allowed.has(check_id)` is checked unconditionally). Default
criteria derive all parameter-free family checks when none are supplied (`json`/`csv` keep
`data.parse_ok` only). Dimensions/duration metadata live only in evidence `summary_ref` (and
checkpoint evidence fields); library/handoff artifact top-level schemas are unchanged. Both
observer and pipeline share `inferArtifactKindFromMetadata`; missing-manifest evidence selects
the first existence check of the expected family.

Regression coverage: protocol tests for constants/check ids/params/route precedence;
`watch.test.ts` for pass/fail/unavailable/not_applicable on each family, raw binary PDF/image,
corrupt magic/dimensions/size/structure, duration bounds, missing files, malformed params,
family empty-set bypass, default derivation, and observer route persistence; runtime tests for
media floor → human checkpoint approval; corrupt-media repair/degrade never reaching verifier
or human.

### Revision 2026-12-20 — ADR-0069 Phase 2 (surface-aware `web.*` checks)

No check IDs are added and `CHECK_CATALOG_VERSION` remains `2026-12-17.v1`. For targets declaring `presentation_surface='app_bundle'`, `loadTarget` verifies the stored manifest, content-addressed bundle id, every blob's existence/type/size/SHA-256 and static JavaScript syntax; `web.file_exists_readable` reports `bundle_readable:<bytes>`, `web.size_within_limit` enforces 64 MiB total/16 MiB per file/500 files, `web.syntax_parse` reports `bundle_static_syntax_ok` or bundle errors, `web.static_self_contained_csp` reports `bundle_surface_compatible` or bundle errors, and `web.browser_render_smoke` calls `verifyBundle` with the verified manifest files (never `verifyHtml`). Tampered/missing blobs fail closed before browser verification; unavailable browser keeps the existing explicit static-floor/unavailable semantics with `WARN_BROWSER_SMOKE_UNAVAILABLE`. `micro_card` targets keep the exact prior checks and limits.
