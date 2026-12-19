# Mothership

![Mothership architecture: phone and computer bridge connect outward to your private Cloudflare Worker relay](docs/img/mothership-how-it-works.png)

**Your machines — and a local operator watching the floor — in your pocket.**

Mothership is a self-hosted remote control deck and multi-CLI agent supervisor for computers you own. From your phone or browser, run persistent coding sessions across **Claude Code**, **Codex**, **Grok CLI**, **Antigravity**, and **OpenCode**, fail over automatically when a subscription hits a usage cap, and let **CARL** (your local operator sitting beside the bridge) supervise every session with four-stage receipts and routed approvals.

```
 Phone / Browser PWA  ──wss──▶  Cloudflare Worker (Durable Object per machine)  ◀──wss──  Bridge + CARL on each machine
```

No open inbound ports, no VPN, and no tunnel daemons: every machine dials **out** over WebSocket, gated by your private `HUB_TOKEN`.

> **Before you start:** Mothership is a self-hosted developer tool (ZIP + PowerShell installer on Windows, not a one-click cloud SaaS). You need a Cloudflare account, Node.js 20+ on each computer you connect, and whichever provider CLIs you use signed in on that computer. Mothership never asks for your provider passwords and never walks onto a metered API key automatically.

## What's New in This Release

- **CARL (Local Operator):** Sits right beside the bridge on your machine with his own conversation, standing orders, startup self-check, and read-only MCP fleet door (`what's running on the fleet right now?`).
- **Multi-CLI Helm Failover:** Automatic flat-rate failover across Claude Code, Codex, Grok CLI, Antigravity, and OpenCode when a usage wall hits, preserving conversation continuity.
- **Four-Stage Message Receipts:** Every message carries its own receipt trail — `sent → received → replying → done` — instead of an ambiguous green dot.
- **Supervision Board & Routed Approvals:** Honest activity labels (including `activity unknown` when a native terminal doesn't emit telemetry), composer drafts that survive closing the app, quiet notifications while actively chatting, and approval buttons routed back to the exact session that asked.
- **Safe Windows Installer Lifecycle:** DPAPI-protected hub token storage (`%APPDATA%\Mothership\hub-token.dpapi`, never plaintext in `config.json`), path-checked `-Status`, `update.ps1` with automatic rollback on failure, and `-Uninstall` with safety-manifest verification.

## How It Fits Together

| Folder | Role | Where It Runs |
|---|---|---|
| `worker/` | Cloudflare Worker + `MachineRelay` Durable Object; serves the PWA and relays WebSocket traffic | Cloudflare edge |
| `bridge/` | Outbound Node agent, multi-CLI runner registry, CARL operator, and DPAPI installer/updater | Each computer you own |
| `web/` | Vanilla JS PWA (no framework, no CDN dependencies) + illustrated [How Mothership Works](web/how-it-works.html) guide | Served by `worker/` |
| `desktop/` | Optional Electron desktop wrapper | Your desktop |

## Quick Start

### 1. Pack & Deploy Your Private Hub (Cloudflare Worker)

```powershell
# From the repository root, build web/bridge.zip from the bridge source:
.\scripts\pack-bridge.ps1

cd worker
# Edit wrangler.jsonc: set YOUR_CLOUDFLARE_ACCOUNT_ID and YOUR_HUB_KV_NAMESPACE_ID
npx wrangler@4 kv namespace create HUB_KV
npx wrangler@4 secret put HUB_TOKEN            # Required (32+ random bytes). Hub fails closed without it.
npx wrangler@4 secret put VAPID_PRIVATE_JWK    # Optional: payload-free web push
npx wrangler@4 secret put VAPID_PUBLIC_KEY     # Optional
npx wrangler@4 deploy
```

### 2. Install the Bridge on Each Windows Computer

```powershell
cd $env:USERPROFILE
Invoke-WebRequest https://mothership-hub.YOUR_SUBDOMAIN.workers.dev/bridge.zip -OutFile ms-bridge.zip
Expand-Archive ms-bridge.zip -DestinationPath mothership-bridge -Force
cd mothership-bridge
.\install.ps1 -HubUrl https://mothership-hub.YOUR_SUBDOMAIN.workers.dev -Machine my-workstation
```

Enter your `HUB_TOKEN` at the masked prompt. `install.ps1` encrypts it with Windows DPAPI for your user account, installs dependencies, registers the `MothershipBridge` scheduled task, and starts the bridge.

### 3. Manage, Update, or Uninstall

```powershell
.\install.ps1 -Status                              # Check health (never prints credentials)
.\update.ps1 -ZipPath .\ms-bridge.zip              # Safe update with automatic rollback on failure
.\install.ps1 -Uninstall -PlanOnly                 # Preview clean removal
.\install.ps1 -Uninstall                           # Removes task, DPAPI token, and bridge folder
```

See [`bridge/SETUP.md`](bridge/SETUP.md) for full recovery details and [`KIT.md`](KIT.md) for an agent paste-prompt.

## Security Notes

- **Fails closed:** Without `HUB_TOKEN`, the Worker answers nothing — no machines, no WebSocket relay, no files.
- **One Worker, one URL:** Do not deploy a second unauthenticated "dev" copy attached to the same KV namespace.
- **DPAPI token protection:** `install.ps1` stores `HUB_TOKEN` encrypted under `%APPDATA%\Mothership\hub-token.dpapi` and removes plaintext `token` from `config.json`.
- **Payload-free push:** Web push notifications carry zero chat text.

## Pairing with Second Brain

Mothership handles live multi-CLI session control, CARL supervision, and context rollover; [Second Brain](https://github.com/lennymadethat/second-brain) provides long-term persistent markdown + vector memory for your agents.

## License

MIT — see [LICENSE](LICENSE).
