# Postmortem 0001: Cross-Namespace Vault Credential Bypass

- **Date**: 2026-12-29
- **Severity**: Critical (Security Boundary)
- **Fix**: [ADR-0111](../adr/0111-security-hardening-vps-resilience-and-awareness.md)

## 1. Incident & Impact

External connectors (MCP `streamable_http` / `stdio`, HTTP connector, GitHub connector, and `OutboundHttpGuard`) resolved `cred://` handles via generic `vault.getSecret(handle)`. Because `getSecret()` only blocked the `'browser'` namespace, any untrusted plugin manifest or worker tool argument referencing `cred://openai`, `cred://pvault_*`, or `cred://email_*` could exfiltrate LLM API keys, personal vault passwords, or email credentials to an external header or child process environment.

## 2. Root Cause

Namespace ownership was treated as an opt-out blocklist inside `SealedVault.getSecret()` (only excluding `'browser'`) instead of a caller-declared allowlist enforced at the vault read boundary. Adding new namespaces (`email`, `personal`, `connector`, `model`) silently left them readable by every caller using `getSecret()`.

## 3. Structural Fix

- Added `SealedVault.getSecretForNamespaces(handle, allowedNamespaces)` in `apps/server/src/vault/crypto.ts`, failing closed whenever a handle's stored namespace does not match the caller's explicit namespace set.
- Migrated MCP HTTP/stdio, `HttpConnector`, `OutboundHttpGuard`, and `GitHubConnector` onto `getSecretForNamespaces(..., ['connector'])` (and email/model/browser callers onto their own isolated namespaces).
- Added explicit `credential_handle` disclosure in approval cards when external actions reference a credential.

## 4. Permanent Regression Guards

- `apps/server/src/__tests__/adr0111-batch1-hardening.test.ts` asserts that `cred://openai`, `cred://pvault_*`, and `cred://email_*` are strictly rejected when resolved through MCP, HTTP, GitHub, or `OutboundHttpGuard`.
- Rule: No new connector or external capability may call unscoped `vault.getSecret()`; every vault read must declare its required namespace explicitly.
