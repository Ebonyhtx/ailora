# Ailora Browser Bridge (Chrome / Edge MV3)

Load this unpacked folder in Chrome (`chrome://extensions` → Developer mode → Load unpacked) or
Microsoft Edge (`edge://extensions` → Load unpacked). Both browsers use the same MV3 artifact.

## Flow

1. Download the extension bundle (`GET /api/browser/bridge/extension.zip`) from Ailora (it includes
   non-secret `server-defaults.json` pointing at your Ailora origin) and load the unzipped folder in
   `chrome://extensions` with Developer mode enabled.
2. Click the Ailora icon in Chrome's toolbar to open the Side Panel and click **一键连接 Ailora**.
   The extension requests a temporary permission on your Ailora origin, creates a pairing token via
   same-origin `POST /api/browser/bridge/pair` inside your authenticated Ailora tab, immediately
   drops the temporary origin permission, and connects `/browser-bridge` after verifying `hello_ack`.
   (Manual URL/token entry stays available inside the collapsible Settings drawer.)
3. Chat with Ailora directly inside the Side Panel (`thread_main` synced over `/browser-bridge`).
   When you want Ailora to inspect or operate the webpage you're viewing, click **授权此标签页**
   (which requests host permission synchronously on the click gesture); Ailora shows a visible
   indicator on that tab and you can click **收回授权** at any time.
4. Click **撤销配对令牌** inside the Settings drawer to revoke the pairing token on the server,
   clear it from the browser and remove every host permission granted to bridge tabs (even when
   currently offline, local token and tracked permissions are cleared); the server API
   (`GET /api/browser/bridge/status`, `POST /api/browser/bridge/tokens/:id/revoke`) also lists
   and revokes active bridge tokens, notifying a connected extension via `token_revoked` so it
   clears its local token and tracked host permissions. Closing a granted tab removes its
   tracked host permission.

## Permissions & privacy

- Tabs are granted one at a time by explicit user gesture; there is no all-tabs control.
- No cookie export, no unrelated-tab reading, and no background browsing.
- The pairing token is stored in `chrome.storage.local`; tokens are hashed at rest on the server.
- Permissions are limited to `tabs`, `storage`, `sidePanel`, `scripting`, and `alarms`; the
  extension no longer requests or references `debugger`, and uses DOM scripting only inside a
  user-granted tab (or temporarily on your authenticated Ailora origin during one-click pairing).
- Page text/screenshots are treated as untrusted data by Ailora; payments still require a fresh
  per-action approval even when a tab is granted.

## Verification

Run `pnpm e2e:extension` after `pnpm build`. The loopback E2E launches Edge/Chromium with this
unpacked extension, connects through the side panel to an isolated Ailora server, grants a local
tab, verifies server-initiated token revoke cleanup, and round-trips snapshot/navigate/click/type/
scroll/tab-revoke/disconnect/revoke-token flows against an in-process mock WebSocket bridge.
This is a wiring-level E2E: it exercises the real extension service worker, storage, server pairing,
tab grant/revoke and `chrome.tabs.update` navigation, while `chrome.permissions.request`/`remove`
and `chrome.scripting.executeScript` are stubbed (snapshot/click/type/scroll validate action routing
rather than real DOM mutation).
