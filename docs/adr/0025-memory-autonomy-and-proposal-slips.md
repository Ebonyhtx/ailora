# ADR-0025 — Consent-Bounded Memory Autonomy & Inline Proposal Slips

- **Status**: Accepted
- **Date**: 2026-12-14
- **Domain**: Interaction / Steward / Web UI / Protocol / DB
- **Supersedes**: none (extends [`ADR-0021`](0021-one-agent-core-turn-task.md) and [`ADR-0022`](0022-attention-gate-handoff-and-steward-lifecycles.md))

## Context

`propose_personality_edit` stored a diffed proposal in `personality_proposals`, but the conversational slip was never materialized in the message stream. Users only found the request by opening the `请示` ledger manually. In addition, every accepted edit to `USER.md` (`关于你`) and `SOUL.md` (`心性`) required an explicit approval, even after the user had opted into letting Ailora know them over time. Meanwhile the only memory switch (`暂缓记下新的日常细节` / `memory_paused`) toggled immediately on click with no explanation of its effect.

## Decision

1. **Inline proposal cards** — migration `0009_memory_autonomy.sql` rebuilds `interaction_cards` to accept `card_kind = 'proposal'` and adds `card_id` / `card_message_id` to `personality_proposals`. `propose_personality_edit` creates a deferred `proposal` card message beside Ailora's reply (containing the title, prompt, `doc_key`, `doc_label`, and diff) and links it to the proposal. The decision still happens exclusively through the authenticated out-of-band `POST /api/identity/proposals/:id/decide` endpoint; `/api/cards/:id/resolve` refuses `proposal` cards. Deciding via the inline slip or the `请示` ledger updates the proposal, marks the card `answered`/`expired`, updates the card message payload, and appends a `card.updated` event. `/api/requests` lists proposals once (no duplicate card rows) and `/api/requests/:id` resolves by proposal id, card id, or card message id.
2. **Familiarity autonomy (default on)** — `ui_prefs_v1.auto_approve_personality_edits` (default `true`, PATCH `/api/settings`, migration `0010` backfills existing local desks) lets `propose_personality_edit` auto-approve proposals for all three conversational manuscripts (`USER.md`, `SOUL.md`, `IDENTITY.md`), writing `last_edited_by = 'user'` and an `identity.proposal.auto_approved` audit row with `actor = 'system'`; no card is created and the tool result carries `auto_approved: true`. When the user turns the familiarity switch off, proposals return to inline cards awaiting explicit out-of-band approval. `MEMORY.md` plus ordinary memory capture keep their existing lifecycle. `memory_paused` remains the independent switch that pauses new daily-detail capture.
3. **Two-step confirmation in `分寸`** — both the familiarity switch and `暂缓记下新的日常细节` open a `<dialog class="ailora-dialog ailora-dialog-switch-confirm">` explaining in Ailora's literary voice what changes when turned on or off; nothing is persisted until the user confirms. Other autonomy surfaces follow the same pattern: literary copy, no backend jargon, no extra onboarding burden.

## Consequences

- Users encounter personality edits where the conversation happens and can approve or keep things unchanged in one click; the ledger remains the durable record.
- Familiarity autonomy is revocable, scoped to the three conversational manuscripts, and auditable; it defaults on to preserve conversational immersion and can be switched off with two-step confirmation.
- Migrations are forward-only: `0009` rebuilds the card table with existing rows preserved; `0010` flips the familiarity preference to `true` for existing desks; backups restore the preference with a `true` default.
