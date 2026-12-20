# eCloset — read first

Home-server build of Closet Lint (upstream remote `upstream` = stephthegeek/closetlint, GPL-3.0) for Tom's wife.
Team name polyvenom; no AI credits anywhere. Rolling handoff: `C:\Users\tomde\projects\homelab\HANDOFF.md` (rig).

- Our changes only: app name in `app/` (comment markers like `/* ---------- Closet Lint shell behavior */` must stay — tests and sync tools split on them), home-screen tags in `app/closet-lint.html`, GPU in `runtime/background_worker.py` + `runtime/photo_environment.py`, everything in `server/`. Keep the diff small so `git merge upstream/main` stays easy.
- Server layout: code `C:\homelab\ecloset`, wardrobe `C:\homelab\ecloset-data`, gate state/accounts/logs `C:\homelab\ecloset-gate`, backups `F:\eCloset-backups`. Task `eCloset` (SYSTEM). Funnel https :10000 -> gate 127.0.0.1:6690 -> app 127.0.0.1:6684. See `server/README.md`.
- Never commit wardrobe data, `ecloset-gate\*` (accounts, household code) or backups.
- GPU: onnxruntime-gpu 1.32 ships CUDA 13, which cannot start on the GTX 1050 Ti (error 801) -> installer keeps CPU there. CPU ~3 s per photo.
- Tests on Windows: `PYTHONUTF8=1`, and `core.autocrlf=false` locally (sync checks compare LF). 20 Python test errors are pre-existing Windows temp-file cleanup + missing Pillow; same on pristine upstream.
