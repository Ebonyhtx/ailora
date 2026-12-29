# Postmortem 0002: Extension Silent All-Tab Auto-Grant & Detached Stop Control

- **Date**: 2026-12-29
- **Severity**: Critical (Security & Control Boundary)
- **Fix**: [ADR-0111](../adr/0111-security-hardening-vps-resilience-and-awareness.md), [ADR-0112](../adr/0112-tab-group-companion-and-browser-security.md)

## 1. Incident & Impact

1. Extension v2.0 defaulted `companionEnabled` to `true`, silently granting every tab the user switched to (including banking, webmail, and cloud consoles), reporting visited origins/titles to the server, and disabling `allowed_domains` restrictions so prompt-injected web content could drive cross-origin navigation with live user cookies.
2. Side Panel UI promised confirmation before deletes and external sends, yet `browser_delete` and `browser_send` classifications did not exist in the host permission boundary.
3. Clicking **Stop** in the Chrome Side Panel only aborted the Main dialogue stream without cancelling active background worker runs or detaching `extension-tab` browser sessions, allowing a worker to re-attach `chrome.debugger` on the next step.

## 2. Root Cause

Removing per-click confirmation friction was implemented by dropping the structural boundary (all-tab auto-grant + disabled domain guard) instead of scoping autonomy to an explicit user-controlled container. Meanwhile, `chat_stop` only targeted `MainTurnRouter` without cascading cancellation to thread-owned runs and active browser sessions.

## 3. Structural Fix

- Scoped extension companion control strictly to the user-managed **Ailora Tab Group** (`chrome.tabGroups`), ending silent all-tab auto-grant and server-side browsing-history collection.
- Added persistent **Never-Share Sites** exclusions and restored cross-origin navigation guards when leaving group-authorized origins.
- Added structural DOM/CDP red-line inspection (`extensions/ailora-browser/lib/redline-inspector.js`) enforcing host `PermissionEngine` confirmation on payment/checkout frames, password/card/OTP inputs, form submissions, delete controls, and external send actions.
- Upgraded `chat_stop` on `/browser-bridge` to cascade abort to active Main streams, thread-owned worker runs, and active `extension-tab` sessions immediately.

## 4. Permanent Regression Guards

- `scripts/e2e-extension.mjs` verifies Tab Group isolation, Never-Share exclusions, red-line gating, and Side Panel reconnection/stop closure against a real Chromium extension instance.
- `apps/server/src/__tests__/adr0111-batch1-hardening.test.ts` and `apps/server/src/__tests__/adr0112-browser-security.test.ts` assert fail-closed red-line and cross-run ownership invariants.
