# ADR 0005: Brokered Sandbox, Lazy Browser Sidecar & Host Connector Egress

- **Status**: Accepted (Updated v3.0)
- **Date**: 2026-12-11

## Context
Mounting `/var/run/docker.sock` inside `ailora-core` undermines container isolation, HTTPS MITM proxies break certificate-pinned CLI tools, and keeping Playwright Chromium permanently warm wastes 400–700 MB RAM on a 2C/2G VPS.

## Decision
1. Isolate untrusted compute behind a dedicated **`sandbox-broker`** sidecar forcing `--network=none`, `--read-only`, `--cap-drop=ALL`, resource limits, and `tasks/<run-id>/`-only mounts.
2. Execute authenticated external integrations via typed **Host Connectors / Egress RPC** where `VAULT` injects real credentials in host memory strictly after `APPROVAL` 4-tuple verification.
3. Run `ailora-browser` (Playwright Chromium CDP) on demand with **lazy startup and 5-minute idle teardown**.

## Rejected Alternatives
- **Mounting `docker.sock` into Core**: Host-root equivalence.
- **Firecracker microVMs**: Requires KVM unavailable on typical budget VPS plans.
- **Always-warm Browser Container**: Unaffordable RAM baseline on 2 GB hosts.

## Consequences
- Strong isolation and zero-leak credential guarantees within a tight 2C/2G memory envelope.
