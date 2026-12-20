# eCloset home-server setup

eCloset runs the wardrobe app on a Windows home server and publishes it with Tailscale Funnel, so it opens from a phone anywhere and installs to the home screen.

```
iPhone ──HTTPS──> Tailscale Funnel :10000 ──> gate.mjs (127.0.0.1:6690) ──> runtime/server.py (127.0.0.1:6684)
                                              name + PIN sign-in            the wardrobe app, never exposed
                                              nightly backup
```

## What the gate does

- **Accounts:** a name plus a 4-digit PIN. Creating an account also needs the **household code**, so strangers who find the address can't sign up. Everyone signed in shares the one wardrobe.
- **Sessions:** stay signed in for a year (HttpOnly cookie). PINs are scrypt-hashed. Five wrong PINs lock that name for 15 minutes, doubling each time. Past 30 wrong tries from anywhere in 10 minutes, all sign-ins pause for 10 minutes.
- **The app** starts as a child process, restarts if it stops, and only ever listens on 127.0.0.1.
- **Backups:** every night at 04:00 the gate pauses the app for a few seconds, exports a full backup ZIP (records + photos) with the app's own exporter, and keeps the last 14.

## Install (admin PowerShell on the server)

```powershell
git clone https://github.com/polyvenom/eCloset.git C:\homelab\ecloset
cd C:\homelab\ecloset
powershell -ExecutionPolicy Bypass -File server\install.ps1
```

The installer:

1. installs Python 3.13 for all users if it's missing (Node must already be installed),
2. creates the wardrobe in `C:\homelab\ecloset-data`,
3. installs the photo tools and both background-removal models,
4. installs the Microsoft Visual C++ runtime if missing; if an NVIDIA GPU is present, times GPU vs CPU and keeps the GPU build only when it is actually faster (older cards such as a GTX 1050 Ti stay on CPU),
5. writes machine settings to `C:\homelab\ecloset-gate\env.cmd` and registers the `eCloset` startup task (SYSTEM),
6. runs `tailscale funnel --bg --https=10000 6690`,
7. prints the address and the household code.

Options: `-Data`, `-State`, `-Backups` (default `F:\eCloset-backups`), `-FunnelPort`, `-GatePort`, `-NoGpu`. The settings file and `run.cmd` assume the default `-State` folder.

## Day to day

| Task | Command |
| --- | --- |
| Status | `Get-ScheduledTask eCloset`, `tailscale funnel status`, `Get-Content C:\homelab\ecloset-gate\gate.log -Tail 30` |
| Household code | `node server\gate.mjs code` |
| List accounts | `node server\gate.mjs users` |
| Reset a PIN / new household code | `Stop-ScheduledTask eCloset`, then `node server\gate.mjs reset-pin <name> <pin>` or `node server\gate.mjs new-code`, then `Start-ScheduledTask eCloset` |
| Update | `git pull`, then `Stop-ScheduledTask eCloset; Start-ScheduledTask eCloset` (re-run `install.ps1` if photo requirements changed) |

## AI assistant on the server

The app's "direct" import and Oracle routes need an assistant that can run commands on the machine running the wardrobe. A Claude Code session on this server can do that: copy the request from **Add → Bulk import pieces** (or **Ask the Oracle**) into that session. The commands work against `C:\homelab\ecloset-data`. From a phone, the "AI chat" routes (download a request, attach it to a chat, upload the result) work with no server access.

## Pulling upstream updates

```powershell
git fetch upstream; git merge upstream/main
```

eCloset's own changes are small: the app name in `app/`, home-screen tags in `app/closet-lint.html`, GPU support in `runtime/background_worker.py` and `runtime/photo_environment.py`, and this `server/` folder.
