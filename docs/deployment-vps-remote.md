# Deploying Ailora on a Personal Linux VPS (4C8G, No Domain Name)

This guide covers the recommended, production-hardened way to run Ailora on a personal 4C8G Linux VPS (for example, a Hong Kong VPS that also runs proxy services) **without purchasing a domain name** and **without opening any public firewall ports**.

---

## 1. Why Tailscale Serve Is the Best Practice Without a Domain

Modern browsers enforce **Secure Context** rules:
- **Microphone / Local Voice Input (`AudioWorklet` + `getUserMedia`)**, **Service Workers / PWA install**, and **`__Host-` Secure Cookies** only work on `https://` or `http://localhost`.
- Opening a remote VPS via plain `http://<VPS_IP>:8080` breaks browser voice input and exposes traffic in plaintext.
- Exposing a public port or public domain turns your personal assistant into a target for internet scanners and brute-force bots.

Mature self-hosted AI & personal server ecosystems (**OpenClaw**, **Home Assistant**, **Immich**, **Syncthing**) solve this cleanly with **Tailscale Serve**:
1. **Zero public open ports**: Ailora binds strictly to `127.0.0.1:8080` (invisible to the public internet, zero port conflict with your existing proxy services).
2. **Automatic trusted Let's Encrypt HTTPS with zero domain purchase**: Tailscale provides a private HTTPS URL (`https://<machine-name>.<tailnet>.ts.net`) reachable **only** from your own logged-in devices (laptop, phone, tablet).
3. **Full browser voice input, large uploads, and WebSockets**: Unlike Cloudflare Free Tunnel's 100 MB upload limit, Tailscale Serve handles streaming `/ws/voice` PCM frames, big files, and PWA installs natively.

*(Alternative if you already own a Cloudflare-managed domain: Cloudflare Tunnel + Cloudflare Zero Trust Access. Alternative for quick testing without installing Tailscale: `ssh -L 8080:127.0.0.1:8080 root@<VPS_IP>` then open `http://localhost:8080` locally.)*

---

## 2. One-Command VPS Install (Zero-Docker, 4C8G Tuned)

### Step 1: Join your VPS to Tailscale (one-time, ~1 min)
```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```
*(In the Tailscale Admin Console → DNS, ensure **MagicDNS** and **HTTPS Certificates** are enabled.)*

### Step 2: Install Ailora + Local Voice Engine (`sherpa-onnx`) + `systemd`
```bash
git clone https://github.com/Ebonyhtx/ailora.git /tmp/ailora-src
cd /tmp/ailora-src
sudo bash deploy/install-vps.sh
```
What `deploy/install-vps.sh` configures automatically:
- Creates a dedicated non-root `ailora` user and installs Node.js 24, self-contained global `pnpm@10.33.2`, Python 3 (`python3-venv` + `python3-pip`), `fonts-noto-cjk`, `xvfb`, official `google-chrome-stable` on `amd64` (or `chromium` fallback on non-`amd64`) plus an Ubuntu 24.04 AppArmor 4.0 userns profile (`/etc/apparmor.d/ailora-google-chrome`) when needed, Go (`golang-go`), Rust (`rustc` + `cargo`), C/C++ build tools (`build-essential` + `pkg-config`), `ffmpeg`, and `qrencode` (supported installer env overrides: `AILORA_INSTALL_DIR`, `AILORA_DATA_DIR`, `AILORA_ENV_FILE`, `AILORA_USER`, `AILORA_PORT`, `AILORA_REPO_URL`, and `AILORA_INSTALL_DEV_TOOLCHAINS=false` to skip Go/Rust/C/ffmpeg on minimal disks).
- Builds Ailora into `/usr/local/share/ailora` with **zero Docker** (`AILORA_LOCAL_EXEC_ENABLED=true`, `LocalWorkspaceExecClient` with per-run isolated `HOME`/Go/Rust/tmp state, shared download caches under `/var/lib/ailora/local-exec-cache` with pnpm & uv copy link modes, and automatic 4C8G `CARGO_BUILD_JOBS<=2` memory guard).
- Creates a PEP-668-safe Python virtual environment at `/var/lib/ailora/voice/venv` with `sherpa-onnx` pre-installed (automatically discovered by Ailora) and `/var/lib/ailora/playwright` for persistent Playwright browsers.
- Generates a 64-hex `AILORA_MASTER_KEY` (`chmod 600 root:root`, read by `systemd` before dropping privileges so local-exec jobs cannot read it) in `/etc/ailora/ailora.env`, writes `AILORA_LOCAL_EXEC_ENABLED=true`, and auto-sets `AILORA_PUBLIC_ORIGIN=https://<your-vps>.ts.net`.
- Hardens `ailora.service` with `ProtectSystem=strict`, `ProtectHome=true`, `RuntimeDirectory=ailora` (`HOME=/run/ailora`, `PLAYWRIGHT_BROWSERS_PATH=/var/lib/ailora/playwright`), `ReadWritePaths=/var/lib/ailora`, and `InaccessiblePaths` hiding standard proxy config directories (`/etc/hysteria`, `/etc/xray`, `/usr/local/etc/xray`, `/etc/sing-box`, `/etc/clash`, `/etc/v2ray`) from `ailora` at the kernel mount-namespace level without modifying your proxy services.
- Starts (or restarts on upgrade) `ailora.service` on `127.0.0.1:8080` and runs `tailscale serve --bg http://127.0.0.1:8080`.

*(Coexistence with existing proxy services on your HK VPS: Ailora binds only `127.0.0.1:8080`. If port `8080` is occupied by a proxy panel, run with `AILORA_PORT=8787 sudo -E bash deploy/install-vps.sh`. Tailscale uses UDP 41641 / WireGuard and does not conflict with Clash / Xray / sing-box.)*

---

## 3. Beginner-Friendly Device Pairing (Browser, Phone & Future Desktop App)

### First Device (Phone or Laptop)
On the VPS, run one command (no secret env file needed):
```bash
sudo -u ailora node /usr/local/share/ailora/apps/server/dist/cli.js pair --data-dir /var/lib/ailora --origin https://<your-vps>.ts.net
```
It prints:
1. A **terminal QR code** (scan directly with your phone camera while Tailscale is on -> opens `https://<your-vps>.ts.net/#pair=...&secret=...` -> pairs in one tap).
2. A **one-click Browser URL** (paste into Chrome/Edge/Safari on your laptop -> pairs automatically and immediately scrubs the `#fragment` secret from browser history).
3. A **Desktop Deep Link** (`ailora://pair#origin=...&pair=...&secret=...`) for future native Desktop / Mobile companion apps — users simply scan the QR code or click/paste ONE link, never manually typing hostnames, ports, invite IDs, or tokens.

### Adding More Devices Later
Open **Settings → 设备与备份 (Devices & Backup) → 配对一台新设备 (Pair a new device)**:
- Because the server knows its canonical `AILORA_PUBLIC_ORIGIN`, the generated QR code always embeds the reachable `https://<your-vps>.ts.net/#pair=...` URL (if you also open Ailora over an `http://localhost:8080` SSH tunnel while `AILORA_PUBLIC_ORIGIN=https://...` is set, add `AILORA_ALLOWED_ORIGINS=http://localhost:8080` to `/etc/ailora/ailora.env` and restart).
- On iPhone (Safari) or Android (Chrome), choose **Add to Home Screen** to use Ailora as a full-screen PWA with working local voice input.

### Downloading Local Voice Models on the VPS
Open **Settings → 模型 → 本地语音输入**, choose **HuggingFace 官方** (fastest on an overseas VPS) or **国内加速镜像** (`hf-mirror.com`), and click **下载本地语音模型** (~459 MB total, SHA-256 verified, auto-unloads RAM after 10 min idle).

### Optional Cloud Browser & Cloudflare Access Tuning (`/etc/ailora/ailora.env`)
- **Display & Proxy (ADR-0105/0107)**: `AILORA_BROWSER_DISPLAY_MODE` defaults to `auto` (launches headed native Chrome inside on-demand `xvfb` on Linux for stronger site compatibility; set `xvfb` or `headless` explicitly if needed). Set `AILORA_BROWSER_PROXY_URL=http://127.0.0.1:<port>` (plus optional `AILORA_BROWSER_TIMEZONE` and `AILORA_BROWSER_LOCALE`, e.g. `Asia/Tokyo` / `ja-JP`, ADR-0107) to route cloud browser egress through a dedicated clean residential/VPS exit proxy without touching Ailora's main API traffic. Set `AILORA_BROWSER_NO_SANDBOX=true` only inside restricted containers where userns AppArmor cannot be installed.
- **Cloudflare Tunnel Transport Tuning (`ailora-cloudflared`, ADR-0124)**:
  - Use the repo templates [`deploy/cloudflared.yml.example`](../deploy/cloudflared.yml.example) and [`deploy/ailora-cloudflared.service.example`](../deploy/ailora-cloudflared.service.example) (or Compose `--profile tunnel`).
  - **Do NOT force `--protocol http2`**: keep `--protocol auto` so `cloudflared` negotiates QUIC over UDP `7844` first (eliminating TCP head-of-line stalls on WAN asset/chunk bursts) and falls back automatically to HTTP/2 if UDP is blocked. Only pin `--protocol http2` (or `CLOUDFLARED_PROTOCOL=http2`) when your network permanently blocks outbound UDP `7844`.
  - Keep local origin pooling warm (`keepAliveTimeout: 90s`, `keepAliveConnections: 100`, `tcpKeepAlive: 30s`, `connectTimeout: 10s`, `http2Origin: false` so WebSocket upgrades on `/ws*` and `/browser-bridge` pass through cleanly).
  - Verify active transport in logs: `sudo journalctl -u ailora-cloudflared -n 50 | grep -i protocol` (look for `protocol=quic`).
- **Cloudflare Tunnel + Zero Trust Access Bypass (ADR-0102/0105)**: if you put Ailora behind a Cloudflare Access email-OTP policy on your own domain, add **Bypass** policies for the four machine-authenticated paths so webhooks, runners, and the Chrome extension connect cleanly (each path enforces its own cryptographic token/signature inside Ailora):
  - `POST /api/webhooks/email/*` (inbound email webhook signature)
  - `POST /api/runner/pairing/redeem` (256-bit hashed one-time pairing code)
  - `WS /ws/runner` (`arn_` hashed bearer token)
  - `WS /browser-bridge` (hashed extension pairing token)

---

## 4. Day-2 Maintenance Commands
```bash
# View live logs
sudo journalctl -u ailora -f

# Check health locally
curl -s http://127.0.0.1:8080/healthz

# Print a fresh 3-minute pairing QR code
sudo -u ailora node /usr/local/share/ailora/apps/server/dist/cli.js pair --data-dir /var/lib/ailora --origin https://<your-vps>.ts.net

# Update to latest main
cd /usr/local/share/ailora && sudo bash deploy/install-vps.sh
```
