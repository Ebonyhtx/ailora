# Companion Avatar Craft Skill (`companion-avatar`)

> Standard specification for generating, planning, and applying Ailora's multi-state living companion visual packs.

---

## 1. Visual Philosophy & Identity Consistency

Ailora's virtual presence sits calmly at the center-top of the writing desk and inside the left companion folio. Whether illustrated, photographic, watercolor, ink-wash, or minimalist procedural art, every generated or adapted avatar MUST honor four craft invariants:

1. **Cohesive Character Continuity**: All states (`idle`, `listening`, `thinking`, `working`, `wait`, `done`, `quiet`) depict the **exact same character, silhouette, hairstyle/accessories, line weight, and palette**. Never morph facial proportions or swap clothing between states.
2. **Squircle Portrait Framing (`1:1`, `>= 480×480`)**: Keep clean margins around the head and shoulders with the focal eyes/face centered horizontally and positioned around `36%–44%` vertically so rounded square cropping never clips ears, hairlines, or key props.
3. **Quiet Paper & Ink Harmony**:
   - Favor transparent or soft neutral paper/studio backgrounds (`#faf7f0` / `#eef2f0` / soft wash) free of noisy text, watermarks, or harsh neon gradients.
   - Dark-theme surfaces apply gentle brightness toning, so line work needs clear luminance separation.
4. **Restrained Living Motion**:
   - `idle`: barely perceptible breathing rhythm (4–6s calm cycle, gentle eyelid/ambient shimmer, never rapid bouncing or startling sudden expressions).
   - `listening`: attentive slight head tilt, subtle acoustic ripple or soft ear/hair sway.
   - `thinking`: upward or sideward contemplative gaze, slow drifting ink/starlight mote.
   - `working`: focused lowered gaze or subtle desk/quill/page rhythm.
   - `wait`: warm expectant poise facing forward, soft seal-colored halo hint when awaiting a choice or approval.
   - `done`: brief gentle nod or serene exhale glow before settling back to `idle`.
   - `quiet`: serene lowered eyelids, dim moonlight/candlelight calm for late-night quiet hours.

---

## 2. State Contract & Minimum Coverage

| State Key | Meaning | Required | Fallback |
| :--- | :--- | :--- | :--- |
| `idle` | Calm resting companion at the desk | **Mandatory** | — |
| `listening` | User is composing text or dictating voice | Recommended | `idle` |
| `thinking` | Awaiting initial reasoning / first token | **Mandatory** | `idle` |
| `working` | Streaming reply, invoking tools, or background run | **Mandatory** | `idle` |
| `wait` | Pending choice slip or approval decision | **Mandatory** | `idle` |
| `done` | Brief confirmation after completing an action | Recommended | `idle` |
| `quiet` | Late-night quiet hours resting state | Recommended | `idle` |

Minimum viable custom pack: **at least 3 distinct states** (`idle`, `working`, `wait` — ideally all **7 states**) with missing optional states falling back cleanly to `idle`.

---

## 3. Reference-Image & Prompt Planning Workflow

When the user asks to change Ailora's virtual appearance (`"请把虚拟形象改成..."`) or attaches a reference image:

1. **Extract Core Style Spec (`style_brief`)**:
   - **Subject & Vibe**: persona archetype, expression, posture, attire/accessory signature.
   - **Medium & Line**: e.g., warm ink-wash editorial sketch, soft watercolor anime portrait, tactile clay/paper cut, botanical emblem, etc.
   - **Palette**: primary ink, warm paper tone, accent color (3–4 hex hues).
   - **Motion Plan**: define subtle state-specific micro-poses for `idle`, `listening`, `thinking`, `working`, `wait`, `done`, `quiet`.
2. **Choose Best Available Generation Backend**:
   - **Path A — Media Generation API** (when Settings has a configured image/video endpoint): synthesize crisp `1:1` base portrait (`idle`) and state variations preserving identity seed/reference prompt, store in `library/avatars/<pack-id>/<state>.<ext>`.
   - **Path B — Procedural Animated Multi-State SVG Pack** (always available with any text model, zero external API required): craft self-contained animated `<svg viewBox="0 0 480 480">` artworks for all 7 states with gentle CSS `@keyframes` (respecting breathing restraint), sanitized via strict kernel rules (no `<script>`, no external URLs, no inline event handlers).
   - **Path C — Direct User Media** (when the user uploads an image or looping MP4/WebM portrait and asks to use it directly as Ailora's look): adopt the uploaded asset as the base `idle` frame and pair compatible subtle ambient framing for active states.
   - **Path D — Restore Default**: restore Ailora's bundled 7-state monochrome ink-wash companion (`preset_id: 'companion'`).
3. **Apply & Confirm Warmly**:
   - Persist through the Worker desk bridge (`applyAvatarPack` / character-state update), triggering `identity.updated` so the top-center living companion and companion panel update immediately in-place.
   - The seven presence states (`idle`, `listening`, `thinking`, `working`, `wait`, `done`, `quiet`) are resolved at runtime by `resolveAvatarAssetManifest()`; the default preset uses enter/loop/exit clips for `working`, while custom packs fall back to their stored per-state media or `idle`.
   - In conversation, show the current look through the generic `present_media` tool (`asset_ids: ["avatar:all"]` for all seven states or `avatar:<state>` for one state) instead of a retired avatar-only tool; never say it was shown unless `present_media` succeeded in the same turn (ADR-0033).
   - Reply concisely in natural editorial prose describing the look and inviting adjustments—never mention schemas, file paths, or backend storage details.
