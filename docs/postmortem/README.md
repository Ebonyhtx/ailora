# Ailora Postmortem Archive

Concise engineering postmortems for real security, reliability, and cross-platform incidents fixed in `Ebonyhtx/ailora`. Every entry records:

1. **Incident & Impact** — What broke or could have been exploited.
2. **Root Cause** — The faulty contract or architectural gap (never a symptom summary).
3. **Structural Fix** — How the contract was repaired without finite lists or regex patches.
4. **Permanent Regression Guards** — Exact test files and gates preventing recurrence.

## Index

| ID | Date | Area | Summary | ADR |
| :--- | :--- | :--- | :--- | :--- |
| [0001](0001-vault-namespace-isolation.md) | 2026-12-29 | Security / Vault | Cross-namespace credential read bypass across MCP/HTTP/GitHub/A2A connectors | [ADR-0111](../adr/0111-security-hardening-vps-resilience-and-awareness.md) |
| [0002](0002-extension-tab-group-boundary-and-stop-control.md) | 2026-12-29 | Browser Extension / Security | Silent all-tab auto-grant, unguarded cross-origin jump, and detached Side Panel Stop button | [ADR-0111](../adr/0111-security-hardening-vps-resilience-and-awareness.md) / [ADR-0112](../adr/0112-tab-group-companion-and-browser-security.md) |
| [0003](0003-mobile-visual-viewport-and-keyboard-sizing.md) | 2026-12-29 | Web / Mobile PWA | Soft-keyboard double-subtraction and portrait/landscape viewport baseline flip | [ADR-0114](../adr/0114-mobile-first-pwa-sidepanel-and-frontend-destorm.md) |
