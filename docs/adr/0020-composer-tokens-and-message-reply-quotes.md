# ADR-0020: In-Composer Tokens, Message Reply Quotes & Long-Press Menu

- **Status**: Accepted (supersedes ADR-0019 decision 3)
- **Date**: 2026-12-14
- **Domain**: Interaction / Web UI / Wire Contract
- **Amendment (2026-12-14, ADR-0021 Wave 2)**: Desktop fine-pointer bubbles now expose a hover/focus `复制` / `回复` action bar (hidden during text selection); the custom right-click menu is retired on desktop so the native browser menu stays available for cross-bubble selection copy, while touch/pen retain the long-press `.message-menu`. In-pill tokens and `<quoted_message>` wire behavior remain unchanged.

## Context

ADR-0019 decision 3 treated every staged reference, detected link, image, and long paste as a
"structured block above an expandable writing area". In practice this created a floating chip
strip outside the input frame: links turned into chips while the user was still typing, long
paragraphs and Collection citations sat above the composer, image thumbnails were not clickable,
and there was no way to reply to a specific message. The product intent is narrower:

- Links are ordinary text that auto-link once they reach the message stream.
- Long passages and long Collection citations must stay inside the input as compact tokens that
  show only their opening words; deleting removes the whole passage and clicking opens an
  in-place editor.
- Replying to a message is the one quote block that belongs at the top of the input frame,
  and the quoted message must travel with the reply as model context.
- Messages expose `复制` / `回复` only through a long-press (or right-click) menu; persistent
  per-bubble copy chips remain forbidden.

## Decision

1. **Composer `.composer-pill` owns all staged state**:
   - `.composer-quote` (reply quote), `.composer-tokens` (snippet / citation / attachment tokens),
     and the optional `.composer-token-editor` render *inside* the pill, above the textarea row.
   - No `.composer-refs-strip` or equivalent floating strip exists above the pill.
   - Plain URLs are not extracted or converted into chips; `renderLiteraryMarkdown` auto-links them
     in dialogue bubbles.
   - Image attachments render as thumbnails inside the pill and open a large `<dialog>` preview.
   - Backspace on an empty composer removes the last token atomically.

2. **Reply quote wire field**:
   - `POST /api/threads/:id/messages` accepts an optional strict `quote` object
     `{ message_id?, role: 'user' | 'ailora', excerpt }`, capped at 4000 characters.
   - The quote is stored in the user message `content_json` so it survives reloads, and the router
     resolves the original message by `message_id` (same thread) before passing a delimited
     `<quoted_message>` block to the model as context, not as instructions.

3. **Ephemeral message menu**:
   - Long-press (480ms) or right-click on a dialogue bubble opens a fixed-position paper menu with
     `复制` and `回复`; it closes on scroll, outside pointer-down, or `Escape`.
   - `回复` seeds the composer quote block through `onReplyToMessage`; no persistent copy button,
     avatar, or timestamp is added to `#chatScroll`.

4. **Semantic corrections**:
   - A fired one-shot commitment leaves `约定` immediately; only active (or paused recurring)
     commitments remain listed.
   - A commitment is linked to `关注` only when it was created from that goal; reminders never
     auto-create goals.
   - Restoring a trashed app preserves its pre-delete `pinned_to_rail` state instead of forcing it
     back onto the bookmark ribbon.

## Consequences

- The composer stays one continuous writing surface; long context no longer floats above it.
- Replies carry provenance into the model without duplicating large messages.
- The UI no longer invents copy or engineering labels for links and images.
- `apps/web/src/__tests__/web.test.tsx` guards the in-pill token, reply quote, and menu behavior.
