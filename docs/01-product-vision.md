# 01 · Product Vision, Core Tenets & Scope Boundaries

> **Document Status**: Authoritative v3.1 (2026-12-11)  
> **Identity**: Name **Ailora** · Technical Codename **Attn** (`attention`) · Repo `Ebonyhtx/ailora` · Domain `ailora.cloud` · License `Apache-2.0` (no CLA)

---

## 1. What Ailora Is

**One-Line Definition**:  
An open-source, self-hosted **Personal Attention Steward & Cloud Agent** (*"大脑 + 管家"*) that lives online 7×24—catching scattered thoughts, running real workflows quietly in the background, and surfacing only what genuinely deserves your attention.

**"One Brain, Every Surface"**:
- **The Brain** lives on your chosen host (a low-cost 24/7 cloud VPS, home server, or personal machine). It is the single transactional source of truth for memory, runs, approvals, sparks, and artifacts.
- **Every Surface** (mobile PWA, desktop browser, native mobile/desktop in v1.1) connects to that same Brain—continuing seamlessly across devices without manual syncing or fractured context.

---

## 2. Who It Is For

People with **limited attention, fast-moving thoughts, and a fierce love for personal freedom**—people who want a calm, trustworthy companion catching stray sparks and handling real tasks in the background without forcing them into prompt engineering, settings fatigue, or multi-tab chaos.

> *Author's Candid Note*:  
> Ailora makes no pretentious claim of inventing everything from alien tech—yes, it's lovingly building its own wheel and chasing a personal "white moonlight" (白月光). That sincerity and obsession with lived daily comfort is core to Ailora's identity.

---

## 3. Core Motto & Signature Design Philosophy

> **Prime Directive**: Only occupy the user's necessary attention and time.

Earlier ideation borrowed UI/UX conventions from Muse and Grok Bot. **v3.1 breaks free from imitation** to establish Ailora's own unmistakable product posture:

1. **Zero-Config Defaults**: Model tiers, memory retention, reminders, security gates, and cost ceilings work out of the box.
2. **Simple Surface ≠ Simple Power**: Deep power (durable workflows, MCP tools, interactive artifacts, granular capability approvals) stays invisible until summoned.
3. **Designed for Fast-Jumping Minds**: Catch stray thoughts (`Sparks`) or inspect side-tangents without losing your place in the main flow—and never bury unresolved approvals deep inside chat scrollback.
4. **Adaptive Focus Atmospheres**: Switch modes (`专注 / 工作 / 生活 / 休眠`) in one word; both Ailora's triage threshold and visual calmness adapt together.
5. **One-Sentence Reversibility**: Anything Ailora decides autonomously can be undone or corrected in plain language (*"以后别这样"* / *"恢复昨天的主题"*).

---

## 4. Hard Product & Project Boundaries

| Boundary | Rule | Rationale |
| :--- | :--- | :--- |
| **Independent Codebase** | Completely fresh repo; zero shared code with `NIBI`. | Clean architecture without legacy coupling; future interop (if any) uses clean protocol endpoints. |
| **Single Companion Persona** | One Ailora identity (`character.json`) across all surfaces. | Background orchestration and stewardship never pose as separate bots; zero multi-bot contact lists. |
| **Apache-2.0, No CLA** | Apache-2.0 in root from Day 1, zero CLA friction. | Permissive adoption + explicit patent grant for contributors and self-hosters. |
| **Human Sovereignty on Irreversible Risk** | Payments, external emails/messages, destructive deletes, and repo writes require explicit approval. | Capabilities propose; an out-of-band Approval Gateway authorizes execution. |
| **Zero Telemetry & Data Ownership** | No analytics beacons; full single-bundle encrypted export & restore. | Your life history stays strictly between your devices and your Brain. |
| **Attention Accounting** | Pull-based delivery + active interruption budgeting (`Attention Triage`). | Measures and actively minimizes how often Ailora taps you on the shoulder. |
