# 01 · Product Vision, Core Tenets & Scope Boundaries

> **Document Status**: Authoritative v3.2 (2026-12-29)  
> **Identity**: Name **Ailora** · Technical Codename **Attn** (`attention`) · Repo `Ebonyhtx/ailora` · Domain `ailora.cloud` · License `Apache-2.0` (no CLA)

---

## 1. What Ailora Is

**One-Line Definition**:  
An open-source, self-hosted **Personal Attention Steward & Cloud Agent** (*"大脑 + 管家"*) that lives online 7×24—catching scattered thoughts, running real workflows quietly in the background, and surfacing only what genuinely deserves your attention.

**"One Brain, Every Surface"**:
- **The Brain** lives on your chosen host (a low-cost 24/7 cloud VPS, home server, or personal machine). It is the single transactional source of truth for memory, runs, approvals, and artifacts.
- **Every Surface** (mobile PWA, desktop browser, Chrome Side-Panel companion extension v2.0.0, plus native mobile/desktop in v1.1) connects to that same Brain—continuing seamlessly across devices without manual syncing or fractured context.

---

## 2. Who It Is For

People with **limited attention, fast-moving thoughts, and a fierce love for personal freedom**—people who want a calm, trustworthy companion keeping track of what matters and handling real tasks in the background without forcing them into prompt engineering, settings fatigue, or multi-tab chaos.

> *Author's Note*:  
> Ailora makes no pretentious claim of inventing everything from alien tech—it deliberately crafts a coherent, self-hosted personal workspace built for lived daily comfort.

---

## 3. Core Motto & Signature Design Philosophy

> **Prime Directive**: Only occupy the user's necessary attention and time.

Rather than imitating noisy multi-panel chat wrappers or heavy agent dashboards, **Ailora** establishes its own calm, unmistakable literary companion posture:

1. **Zero-Config Defaults**: Model tiers, memory retention, reminders, security gates, and cost ceilings work out of the box.
2. **Simple Surface ≠ Simple Power**: Deep power (durable workflows, MCP tools, interactive artifacts, granular capability approvals) stays invisible until summoned.
3. **Designed for Fast-Jumping Minds**: Jot a quick thought directly in the main conversation or inspect side-tangents without losing your place—and never bury unresolved approvals deep inside chat scrollback.
4. **Calm Attention Rhythm**: Proactive delivery follows fixed local morning/afternoon/evening windows with the two `分寸` switches (`主动提醒` / `主动联系`); Focus Mode and interruption-budget thresholds were removed by ADR-0060.
5. **One-Sentence Reversibility**: Anything Ailora decides autonomously can be undone or corrected in plain language (*"以后别这样"* / *"恢复昨天的主题"*).

---

## 4. Hard Product & Project Boundaries

| Boundary | Rule | Rationale |
| :--- | :--- | :--- |
| **Independent Codebase** | Purpose-built greenfield codebase with zero legacy coupling. | Clean plane separation and modular protocol boundaries across every surface. |
| **Single Companion Persona** | One Ailora identity (`character.json`) across all surfaces. | Background orchestration and stewardship never pose as separate bots; zero multi-bot contact lists. |
| **Apache-2.0, No CLA** | Apache-2.0 in root from Day 1, zero CLA friction. | Permissive adoption + explicit patent grant for contributors and self-hosters. |
| **Human Sovereignty on Irreversible Risk** | Payments and hard deletes are never delegable (always fresh explicit `once` approval); external emails/messages require per-action approval or a precise user-created scoped permission (unknown/bulk/public always ask; never model-granted); own-workspace reversible writes run automatically while external repository writes require explicit approval. | Capabilities propose; an out-of-band Approval Gateway authorizes execution. |
| **Zero Telemetry & Data Ownership** | No analytics beacons; selective ZIP export/restore with optional `ailora-enc-v1` scrypt + AES-256-GCM encryption (24-word recovery kit planned). | Your life history stays strictly between your devices and your Brain. |
| **Attention Accounting** | Pull-based delivery + lightweight model-led proactive gate (`Attention Gate`). | Keeps approval/checkpoint notices reachable while reducing low-value interruptions. |
