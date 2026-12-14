# ADR-0026 — Conversational Presence, Recall-Only Timestamps & Unified Slip Cards

> Follow-up: [ADR-0027](0027-delivery-plan-voice-and-ui-refinement.md) extends the slip-card scroll body with soft-scroll cues and separates delivery bubbles.

- **Status**: Accepted
- **Date**: 2026-12-14
- **Domain**: Interaction / LLM Prompt Assembly / Web UI
- **Supersedes**: the history timestamp-prefix rule recorded in ADR-0021's inline-memory follow-up and the old ephemeral-slip sizing notes in `docs/06`

## Context

Three product-quality issues surfaced in live conversation:

1. **Stiff, mechanical voice.** The agent contract and tool result fields encouraged the model to narrate interface mechanics ("我把改动写在了卡片上…") and to tag names with brackets (`[cake] 记下了。`), which broke the felt sense of a living companion.
2. **Per-message timestamps leaked into replies.** Every earlier message in `modelMessages` was prefixed with `[YYYY-MM-DD HH:mm]` and the prompt instructed the model to use those prefixes. Small models imitated them in assistant prose (`[2026-12-14 23:09] …`), producing noise and hurting immersion. Additionally the per-turn context carried minute-level time, which is unnecessary for ordinary dialogue.
3. **Inconsistent cards.** Interaction slips (`question`/`form`/`choice`/`theme`/`approval`/`proposal`/`browser_session`/reminder) rendered as bare padding boxes whose width, height, and internal layout changed with content.

## Decision

1. **Voice & Presence contract.** `AILORA_SELF_KNOWLEDGE_CONTRACT` adds an explicit Voice & Presence section: natural, warm, lived-in companion tone; short conversational replies; mirror the user's language; use names naturally (never in brackets); never narrate cards/slips/请示/diffs/tools/UI copy; no assistant clichés or ceremonial closings. Tool results no longer embed prose `note` fields that the model tends to parrot; the system tells the model to reply in one natural line after a tool call. Default `SOUL.md` gains the same "像身边人一样说话" trait for new desks.
2. **Recall-only timestamps.** Message history and reply-quote blocks carry no timestamps. `recall_messages` remains the sole way to look up when something was said. `turn_context` keeps only a date-only `date="YYYY-MM-DD"` in the cache-safe dynamic suffix (immutable prefix unchanged across turns/days), with explicit instructions never to echo it. `ReplyStreamSanitizer`/`stripReplyTimestamps` deterministically remove any leaked line-start or inline `[YYYY-MM-DD HH:mm]` markers from streamed and persisted replies while preserving ordinary user-requested dates.
3. **Unified slip card shell.** Every message-stream card renders inside one `.ephemeral-slip.slip-card` frame: fixed `520px × 344px` desktop (`94%` width on mobile, fixed height capped by viewport), consistent eyebrow + serif title header, scrollable body, and pinned action footer with shared `.slip-btn` / `.slip-option-btn` styles. Long forms scroll inside the body instead of stretching the card; single choices/theme picks keep one-tap resolution. Card decision semantics (out-of-band endpoints, sync with `请示`) are unchanged.

## Consequences

- Prompts are smaller and steadier; the immutable prefix cache is unaffected by date changes.
- Models can still answer "when did I send that?" accurately by calling `recall_messages`, but ordinary replies stay timestamp-free.
- Every card type shares fixed geometry and visual rhythm; no layout jump between card kinds.
- Tests cover the sanitizer/streaming filter, timestamp-free prompt history, default-on familiarity behavior, and the unified card shell.
