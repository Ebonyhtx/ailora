# ADR 0006: Tiered Zero-Config Connectivity & QR-Pinned LAN TLS

- **Status**: Accepted (Updated v3.0)
- **Date**: 2026-12-11

## Context
Earlier notes assumed Let's Encrypt TLS, local WiFi mDNS discovery, and free project-hosted public WireGuard relays—which contradict technically (no ACME certs for `.local`/private IPs) and financially (unbounded relay bandwidth).

## Decision
Enforce end-to-end TLS across three explicit paths behind a single HTTPS/WSS edge:
1. **Cloud VPS + Domain**: `caddy` automatic Let's Encrypt TLS (`直连`).
2. **Same WiFi LAN**: mDNS (`_ailora._tcp.local`) + Brain-minted ECDSA cert whose **SPKI SHA-256 fingerprint is pinned during QR pairing** (`局域网直连`).
3. **Home Behind CGNAT**: Outbound zero-port tunnel via `cloudflared` (default) or Tailscale/Headscale (`加密隧道`).

## Rejected Alternatives
- **Project-Subsidized Public WireGuard Relays**: Unsustainable bandwidth cost & abuse liability for an OSS repo.
- **Plaintext HTTP on LAN**: Exposes device bearer tokens on shared networks.

## Consequences
- Zero unencrypted traffic on any path while preserving 1-scan QR onboarding for non-technical self-hosters.
