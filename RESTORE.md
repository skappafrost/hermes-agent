# Home-state + config backup — 2026-12-07

Redacted snapshot of the **out-of-repo** Hermes customisation on this Windows box
(`%LOCALAPPDATA%\hermes\`, `~/.agentmemory`). Staged by an extended copy of
`scripts/home-backup-stage.py` that masks credential values, scrubs vendor-shaped tokens
anywhere in text, and runs a push-protection gate before publish. Gate result: **OK** —
515 files / 7.14 MiB, 13 values masked, 0 secret-shaped value left.

This is the **public-safe** half of the 2026-12-07 disaster-recovery set. The full plaintext
set (secrets included) lives only on this machine at `D:\hermes-recovery\` and must never be
pushed to this public fork.

## What is here

| Path in this branch | On disk | Notes |
|---|---|---|
| `home/plugins/` | `%LOCALAPPDATA%\hermes\plugins\` | 13 custom plugins (agentmemory, hermes-gemini-live, hermes-resetwatch, hermes-talk, hermes-security, provider-usage, web, …). `.install-metadata.json` records each install source. Excludes vendored `.update-*/`, `.git*`, `.github/`, `tests/`. |
| `home/scripts/` | `%LOCALAPPDATA%\hermes\scripts\` | Engine autostart, MCP bridge wrappers, probes/selftests, reconfig helpers, this stager, `home-backup-RESTORE.md`. |
| `home/profiles/<p>/config.yaml` | per-profile config | credential values masked to `REDACTED` |
| `home/profiles/<p>/*.md` | profile identity / SOUL / docs | plain |
| `home/profiles/<p>/env.keys.txt` | — | key NAMES per `.env` (71/87/46/64/34), values never backed up |
| `home/profiles/<p>/cron/jobs.json` | cron job definitions | prompts + schedules, any embedded credential masked |
| `agentmemory/env.masked` | `~/.agentmemory/.env` | engine env, keys masked |
| `SOUL.md` | `%LOCALAPPDATA%\hermes\SOUL.md` | agent soul doc |

**Deliberately excluded from this branch:** `memories/` (they quote raw credentials in prose,
which line-based masking cannot reliably catch on a public fork), every `.env` file, logs,
sessions, `*.db`, browser profiles, caches, venvs, skills (re-installable), state-snapshots.

## The full recovery set (local only — `D:\hermes-recovery\`)

| Item | Contents |
|---|---|
| `hermes-backup-2026-12-07-060442.zip` | `hermes backup` full HERMES_HOME — configs, `.env`, `auth.json`, DBs (state/kanban/projects/response/runs), sessions, memories, skills, plugins, cron, browser logins (chrome-debug/edge-debug `Login Data`+`Cookies`), kanban boards, usage ledgers. **75,743 entries, 8.71 GB uncompressed → 3.5 GB zip. Restore with `hermes import <zip>`.** |
| `extras/hermes-home/` | What the zip excludes but is real data: `profiles/neo_agent/cache/scratch` (repos/rokbot/sepolicy work, 445 MB), all `checkpoints`, `state-snapshots`, per-profile checkpoints/state-snapshots. |
| `extras/qoder-state/` | `~/.qoder/memory` + `~/.qoder/projects/*/memory` (Qoder auto-memory, 357 MB). |
| `extras/agentmemory/`, `extras/iii/` | agentmemory engine state + `.iii`. |
| `extras/dot-hermes/` | legacy `~/.hermes` (SOUL, tools, skills). |
| `extras/LOCAL-STASH-20261118-scheduler_prompt.patch` | **uncommitted local work**: `cron/scheduler_prompt.py` drift-reporting patch that was only in a `git stash`. Apply with `git stash apply` (or `git apply`). |

## Restore order on a fresh box

1. Install Hermes so `%LOCALAPPDATA%\hermes\hermes-agent\` + venv exist.
2. `hermes import D:\hermes-recovery\hermes-backup-*.zip` — restores `.env`, `auth.json`, DBs,
   skills, plugins, memories, cron in one step.
3. Copy `extras/hermes-home/*` back over `%LOCALAPPDATA%\hermes\` (scratch work, checkpoints).
4. Copy `extras/qoder-state/*` over `~/.qoder/`, `extras/agentmemory/*` over `~/.agentmemory/`, etc.
5. Re-apply the scheduler patch if it is not yet upstreamed.
6. This branch is the **fallback** for plugins/config structure when no zip survives: copy
   `home/plugins/*` → `plugins/`, `home/scripts/*` → `scripts/`, re-apply each
   `home/profiles/<p>/config.yaml`, paste real keys into `.env` using `env.keys.txt` as the checklist.

## Repo code needs no push here

The `hermes-agent` checkout was clean at `61c7946f945`; `my-fork/main` is an upstream mirror.
Only local customisation (plugins/scripts/config) is carried by this branch. The single
uncommitted change (the scheduler stash) is saved as the patch file above, not as a code commit.
