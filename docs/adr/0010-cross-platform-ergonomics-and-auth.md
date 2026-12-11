# ADR 0010: Cross-Platform Ergonomics, Web HttpOnly Auth & Mobile Biometric Step-Up

- **Status**: Accepted
- **Date**: 2026-12-11

## Context
As Ailora evolved into a 4-surface product (Web Browser, Tauri 2 Desktop, Expo Mobile, and Compact Mobile Web), relying on uniform desktop chrome and `localStorage` Bearer tokens created both ergonomic friction on phones and XSS credential exposure risks on browsers.

## Decision
1. **Surface-Specific Native Ergonomics (One Brand, Four Adaptations)**:
   - Web/Desktop use a borderless Top Margin (Living Desk Portrait in left desk margin at rest · Floating Studio Ribbon · Spread/Search/Settings) paired with GPU-slid asymmetric Open-Book Dual Wings (Left Companion Folio & Right Reading Spread); Desktop adds an OS Menu Bar portrait/status indicator and OS-wide `Alt/Opt+Space` Quick-Whisper.
   - Mobile Native uses a translucent top bar (`36px` framed Living Portrait + `翻找` / grouped `书案目录`), zero bottom tab bar on Home, iOS Frosted Bottom Sheets (`68% / 92%` detents with scroll clearance & compact horizontal Folio header), and `1-tap` back navigation on sub-pages instead of horizontal drawers.
   - Compact Web adapts via CSS `@container` queries and `100dvh`/`100svh` layout sizing.
2. **Platform-Optimal Token & Session Security**:
   - **Web / Compact PWA**: Store session credential strictly in an **`HttpOnly; Secure; SameSite=Strict` cookie** minted at QR/login completion, paired with strict `Origin` header validation on mutating routes—never putting raw bearer tokens in `localStorage`.
   - **Mobile / Desktop / CLI**: Store device bearer tokens inside OS hardware-backed stores (`expo-secure-store` / OS Keychain).
3. **Biometric Step-Up on Mobile High-Risk Approvals**:
   - Mobile Native integrates `expo-local-authentication` (`FaceID / TouchID`) before signing `risk_tier = 'high'` approval payloads (payments, external messaging, destructive actions).
4. **Compact Vector Configurability (`768d`)**:
   - Standardize default `claims_vec` dimension at `768d` (recorded alongside `embedding_model` in `system_meta`) to halve SQLite RAM/disk overhead on 2C/2G hosts while supporting clean background re-indexing when models change.

## Rejected Alternatives
- **Storing Web Bearer Tokens in `localStorage`**: Vulnerable to token exfiltration under any XSS flaw or third-party script bug.
- **Shrinking Desktop Sidebars onto Mobile**: Causes cramped horizontal panes and poor thumb reachability.

## Consequences
- Harder browser session security with zero UX change after pairing.
- Clear implementation blueprint for `apps/web`, `apps/desktop`, and `apps/mobile` teams.
