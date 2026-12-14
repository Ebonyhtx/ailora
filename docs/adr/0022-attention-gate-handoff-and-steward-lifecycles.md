# ADR-0022: Attention Gate, Handoff & Steward Lifecycles

- **Status**: Accepted (Wave 4 shipped 2026-12-14; Wave 5 Handoff/approval/browser hardening shipped 2026-12-14)
- **Date**: 2026-12-14
- **Domain**: Interaction / Steward / Orchestrator / Memory
- **Amends**: ADR-0012 (3-file identity, when the memory migration lands), ADR-0017 (attention/steward role), ADR-0019 (trash/housekeeping).
- **Supersession note**: Wave 4 (2026-12-14) shipped the four-file identity (`USER.md` via migration `0007`), standalone Attention Gate, durable `run_handoffs`, skill/hygiene/evolution stewards, Day-0 reset, and recycle-bin reminders. Wave 5 (2026-12-14) added approval/connector policy, range pre-approvals, browser sessions, encrypted backup envelope, Receipt API and drain/resume. Native `apps/mobile`/`apps/desktop` remain v1.1 planned.

## Context

The product has two related but distinct responsibilities that were previously bundled into “attention”:

1. **Delivery policy**: should a background result interrupt the user now, become a digest, or stay in footprints?
2. **Background stewardship**: keeping memory, skills, and the local environment useful and free of entropy over time.

The runtime also needs a durable handoff: background workers must not talk to the user directly, and “run succeeded” is not the same as “the user was informed.” Finally, the current three-file identity model (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`) conflates Ailora's persona with the user's portrait; the user needs a separate, visible `USER.md`.

## Decision

### 1. Attention Gate is a policy gate, not a second persona

- A completed Task produces a durable **Handoff Envelope**: goal, status, summary, artifacts, evidence, acceptance, freshness, suggested delivery, recovery snapshot.
- The **main agent** revalidates freshness and decides whether to say anything, what to say, and in what form; no new content means `nothing_to_do`.
- **Attention Gate** then applies Focus Mode, quiet hours, `interruption_budget_daily`, dedupe keys, cooldowns, and expiry. It may delay/downgrade/archive; it does not compose a second voice.
- Workers and Steward never send user messages directly. “Run success” is not “delivered”; delivery is recorded separately.
- Handoffs are persisted and idempotent; restart must not lose or repeat them.

### 2. Steward owns four background lifecycles

- **Memory**: claims consolidation, dedupe, bi-temporal validity, contradiction handling, salience/decay, archival, forgetting with tombstones, provenance, reflection isolation.
- **Skills**: candidate mining from successful runs, static vetting, sandbox trial, scoring, canary, version pin, deprecation/retirement, rollback. System skills are read-only and replaced on deploy; user skills live in persistent user space.
- **Hygiene / anti-entropy**: cache/temp/task workspaces/logs/WAL/orphan cleanup, retention classes, DB maintenance, disk quotas, entropy metrics. Audit logs are append-only and never deleted; user library items follow the 30-day recycle-bin policy.
- **Controlled evolution**: observe failures/corrections, propose prompt/SOP/skill/memory changes, evaluate against golden tasks, canary, approve high-risk changes, roll back. The Steward schedules; the agent cannot schedule arbitrary self-modification.

All background jobs use leases, idempotency, dry-run where deletion is possible, and audit records. They never compete unboundedly with active runs; frequency and budget are configurable, but there is **no new settings UI**—users adjust them by talking to Ailora.

### 3. Memory model v2 (shipped in Wave 4)

The standing identity is four files (migration `0007` preserves prior snapshots/diffs):

| File | Contents | Change rule |
| :--- | :--- | :--- |
| `IDENTITY.md` | Ailora's identity, role, boundaries | User can read/edit; Ailora proposes; notify |
| `SOUL.md` | Personality, voice, values, aesthetics | User can read/edit; **persona changes must notify the user, show a diff, and be undoable** |
| `USER.md` | User portrait, preferences, relationship, communication habits | User-owned; inferred content marked `inferred`; no silent overwrite |
| `MEMORY.md` | Distilled long-term facts, commitments, events | Steward maintains; user can edit; versioned/provenanced |

`性格` exposes four literary cards: `自述` / `心性` / `关于你` / `记忆`; no new navigation entry. Prior versions remain in `config_snapshots` and can be undone from the document editor.

Additional memory surfaces:

- daily notes `memory/YYYY-MM-DD.md` (full timeline, not injected every turn);
- `memory/people/` and `memory/groups/` relationship pages with an index and recency;
- user-editable `PROACTIVE_PREFERENCES.md` (tell me / never tell me / pause / time window / format) used by Attention; no UI;
- `ALIGNMENT.md` (versioned “how to get along with this user”, marked inferred, user-correctable);
- claim provenance: source message/quote, first/last reinforced, confidence, supersede chain, retrieval path/line, “how do you know?” explanation;
- imports from other assistants require user confirmation; exports include chat/workspace/memory; reset semantics below.

### 4. Deletion, reset and recycle-bin semantics

- **Main chat is not deletable**; branches can be deleted/archived. Ordinary conversation deletion does not erase distilled memory.
- **Reset Day 0** is the only full wipe: messages, files, tasks, memory, identity documents, recycle bin, pending approvals, and vault credentials. It requires a content summary, explicit second confirmation, an optional export, and is irreversible. Audit logs stay append-only and record only the reset event without content.
- **Recycle bin auto-deletes at 30 days**, not indefinitely. A proactive reminder is sent before expiry (for example, three days ahead); the reminder is a `请示` record and can be snoozed/disabled. The user can restore or let it expire.

### 5. `PROACTIVE_PREFERENCES.md` and configuration ergonomics

- Preferences are readable/editable **through conversation only**.
- Users who never discover the file simply get sensible defaults; no settings surface is added.
- Frequency/budget controls follow the same rule: Ailora accepts natural-language adjustments and writes the configuration; no dedicated UI.

## Consequences

- The user gets one voice and one delivery decision-maker, with Attention enforcing interruption discipline.
- Memory becomes auditable and separable: persona, user portrait, facts, daily timeline, and relationship pages no longer collapse into one document.
- Background maintenance becomes a first-class, bounded responsibility rather than an implicit “cleanup” side effect.
- Migration risk was concentrated in Wave 4: migration `0007_steward_lifecycles.sql` rebuilds the doc/proposal/card checks, preserves existing rows, and snapshots prior document versions for undo.
