# Ailora Browser Bridge (Chrome / Edge MV3)

Load this unpacked folder in Chrome (`chrome://extensions` → Developer mode → Load unpacked) or
Microsoft Edge (`edge://extensions` → Load unpacked). Both browsers use the same MV3 artifact.

## Flow

1. In Ailora, create a one-time pairing token via `POST /api/browser/bridge/pair` (authenticated).
2. Open the extension Side Panel, paste the WebSocket URL (`ws://127.0.0.1:8080/browser-bridge` by
   default for WSL/local) and the pairing token, then click 连接.
3. Click **让 Ailora 使用此标签页** to grant only the active tab/site; Ailora shows a visible
   indicator on that tab while operating it.
4. Revoke the tab from the Side Panel at any time (this also removes the Chrome host permission
   granted for that tab), or click 停止 on the live session card in Ailora.
5. Click **撤销配对令牌** in the Side Panel to revoke the pairing token on the server, clear it
   from the browser and remove every host permission granted to bridge tabs (even when currently
   offline, local token and tracked permissions are cleared); the server API
   (`GET /api/browser/bridge/status`, `POST /api/browser/bridge/tokens/:id/revoke`) also lists
   and revokes active bridge tokens, notifying a connected extension via `token_revoked` so it
   clears its local token and tracked host permissions. Closing a granted tab removes its
   tracked host permission.

## Permissions & privacy

- Tabs are granted one at a time by explicit user gesture; there is no all-tabs control.
- No cookie export, no unrelated-tab reading, and no background browsing.
- The pairing token is stored in `chrome.storage.local`; tokens are hashed at rest on the server.
- Permissions are limited to `tabs`, `storage`, `sidePanel`, and `scripting`; the extension no
  longer requests or references `debugger`, and uses DOM scripting only inside a user-granted tab.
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
