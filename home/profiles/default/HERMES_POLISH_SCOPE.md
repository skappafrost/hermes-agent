# Hermes Agent v0.23.5 — Full-Stack Polish / Rewrite Scope

## 1. Objective

Turn the Hermes Agent installation at `C:\Users\Ha Trung\AppData\Local\hermes\hermes-agent`
(version **v0.23.5**, commit **`a428f5344f777ccafe389c79d5b09384abef1437`**, tag `v0.23.5`)
into a fast, stable, battle-tested application comparable to Claude Code, Codex, Cline Desktop,
opencode desktop, Qoder or Zcode — **without losing any existing feature, configuration meaning,
or user workflow**.

This is explicitly a **full-stack rewrite** scope: the Desktop shell, local gateway/backend,
control plane, tool/MCP pipeline and their integration are all in scope. It is not a single PR
and not a cosmetic UI pass.

**Fleet mode:** autonomous. The agent fleet may plan, implement, test, verify and iterate across
layers without waiting for per-layer approval, under the constraints in this document. Escalate
only for the hard gates listed in section 9.

## 2. Non-negotiable constraints

1. **Baseline is immutable.** All work branches from commit `a428f5344f777ccafe389c79d5b09384abef1437`
   or a reviewed layer branch derived from it. Do not `git pull`, `hermes update`, rebase onto
   upstream `main`, or upgrade the installed version while the campaign is running. Upstream fixes
   are studied as evidence, not silently merged.
2. **Preserve config and behavior exactly.** Existing `config.yaml` and per-profile `config.yaml`
   keys (including custom providers, secret references, MCP definitions, terminal policy, skills,
   plugins, cron, kanban, profiles, external auth) must keep the same names, shapes, and meanings.
   No breaking config migrations. No data loss. If a config change is truly unavoidable, it needs
   an automatic, reversible migration and a documented rollback.
3. **Keep every capability.** The rewritten system must still support: CLI, TUI, Desktop,
   HTTP dashboard/serve, WebSocket sessions, local gateway, messaging platforms (Discord,
   Telegram, Slack, Matrix, Signal, WhatsApp, Teams, IRC, email, etc.), cron, kanban, delegation,
   MCP (stdio + HTTP + OAuth), skills, plugins, hooks, profiles, remote/SSH backends, computer use,
   local models, memory providers, providers/auth flows, and session history. "Deprecated" is not
   an excuse to delete a feature.
4. **Keep the user's current state untouched during planning.** Read logs/config/code freely; do not
   change the live install, running services, MCP server definitions, or disabled MCP state while
   writing plans. Implementation happens only inside the layer's isolated worktree.
5. **Work in an isolated fork/lab; never in the live install.** The user's current Hermes at
   `%LOCALAPPDATA%\hermes` stays untouched and serves as the control/baseline. Code lives in a
   private fork (the user already has `https://github.com/skappafrost/hermes-agent.git`), cloned
   to a lab directory on drive D. One layer = one git worktree = one branch in that fork. A layer
   touching the same files as another must wait or be merged first. No two agents write the same
   files at once. Do not push branches and do not open PRs unless the user explicitly asks. See
   section 2a for the full isolation rules.
6. **Evidence before claims.** Every layer must state what changed, what tests ran, and what was
   actually verified. A green unit test is not proof that the Desktop reconnect bug is fixed; use
   log-based or harness-based reproduction where possible.

## 2a. Lab isolation (fork + worktrees + separate runtime)

- **Code:** fork is the single source of truth. Clone once into `D:\hermes-lab\` (drive C is low on
  free space). Tag the baseline in the fork as `baseline/v0.23.5-local` before any layer starts.
- **Layer worktrees:** `D:\hermes-lab-worktrees\L0\`, `L1\`, ... Each is a worktree of the fork on
  its own branch. Agents must run all builds/tests from inside their own worktree, never from the
  live checkout.
- **Runtime data:** use a dedicated `HERMES_HOME`, e.g. `D:\hermes-lab-home\`, with copied config
  and profiles where secret values are replaced by placeholders. Never point a lab process at
  `%LOCALAPPDATA%\hermes`. Do not reuse the live `state.db`, sessions, auth tokens, or `.env` values.
- **Ports:** the live gateway owns port 8642 and the dashboard owns 9119. Lab services must use
  different ports (e.g. 9642 / 9919) and must not register Windows services, autostart entries, or
  gateway launcher scripts that could overwrite the live ones.
- **Resource discipline:** this machine is a 4-core/16 GB Windows 10 host. Do not run a second
  full 5-profile gateway plus Desktop 24/7 from day one. L0–L2 use lightweight harnesses; a single
  minimal-profile soak comes only at L6.
- **Live install as control:** compare lab logs/metrics against the untouched live install. Never
  "fix" the live install to make a test pass.
- **No system changes from agents:** Windows Defender exclusions, firewall rules, elevated commands,
  and installed-service changes stay with the user (hard gate, section 9).

## 3. Known problems this campaign must eliminate

These are observed on the baseline. The fleet must treat them as acceptance targets, not anecdotes:

- Desktop shows `Checking inference`, `Backend offline`, `Session controls unavailable`,
  and `hermes:api timeout` during/after a single prompt; switching profile or settings alone is fine.
- Mass 30–60s timeouts of unrelated endpoints (`/api/status`, `/api/profiles`,
  `/api/cron/jobs`, `/api/plugins/...`, `/api/local-models/hardware`) at the same time — the shared
  backend event loop is blocked.
- Electron main-process event-loop stalls logged by `main-process-lag-watchdog.ts`, worst
  ~29.7s on this machine. Synchronous log flush on failed IPC (`flushDesktopLogBufferSync`)
  amplifies the stall.
- `Gateway ticket bootstrap failed` → `forgot stale canonical endpoint ... re-ensuring` →
  repeated `hermes gateway ensure produced no result (exit 7): hermes gateway ensure timed out`
  (75s per cycle: 60s deadline + 15s client grace). The gateway PID stays alive throughout.
- Python gateway event loop blocked 10–20+ seconds: Discord heartbeat warnings with tracebacks
  through `_hosted_room_worker_watcher` → `ensure_hosted_service` → `_profile_runtime_scope` →
  `bind_state` → `prepare_profile_terminal_scope` → `load_env_file` (synchronous `.env` read,
  files up to 586 lines), and `gateway/status.py` deep copies on the loop.
- MCP tool availability probes (`tools/registry.py`) have a 10s timeout and 60s grace; under load
  tools disappear from the model's schema ("all tools dead", "0 tools").
- Cold boot on Windows: plugin discovery + byte-compile + scan is documented in
  `backend-health.ts` as 45–60s; readiness budget was raised to 180s; reconnect cap 20s;
  source-switch dial 135s.
- Provider overload (`deepseek/deepseek-v4.1-flash:free` via `numes` returning 429
  "provider capacity is exhausted") must be surfaced clearly, not mistaken for a dead backend or
  a configuration problem.
- Hot loops: hosted-room watcher every 1s, background sync polls 1.5–30s, status snapshot 60s,
  hardware statusbar poll 5s; all-profile views fan out tickets/DB reads per profile.

## 4. Architecture direction (full-stack rewrite)

The goal is a single, coherent runtime design rather than patching each timeout:

- **One authoritative event loop per process, with explicit off-loop work.** Any file I/O, YAML
  parsing, `.env` hydration, `deepcopy`, SQLite writes, subprocess spawn/wait, MCP discovery,
  and plugin scanning must run in a dedicated worker/thread/process, never inline on the loop that
  serves tickets or RPCs.
- **Separate control-plane from data-plane.** Ticket minting, session control, and health status
  must have an independent path from LLM turns/tool execution, so a busy agent turn cannot make
  Desktop think the gateway is dead.
- **Busy vs dead must be distinguishable at the protocol level.** A silent-but-live owner must be
  retried with backoff, never forgotten. Only concrete proof (PID gone, ECONNREFUSED/ENOENT,
  invalid reply) may invalidate a cached endpoint.
- **Desktop shell becomes a thin, resilient client.** No synchronous work in `ipcMain` handlers;
  no log flush on the main thread; bounded, deduplicated requests; one canonical connection state
  shared by renderer/main; no duplicated pollers hitting the backend from different surfaces.
- **Startup is staged and observable.** plugin preflight, gateway ensure, owner attach, skill sync,
  and readiness each have a deadline and a structured verdict; no unbounded "checking" state.
- **Tool availability is sticky and explicit.** A transient probe failure must not silently strip
  tools from the model; expose a clear "degraded" state and recover automatically.
- **Preserve the external contract.** All existing CLI flags, config keys, REST/WebSocket endpoints,
  environment variables, profile layout and auth flows keep working, even if the internal
  implementation is completely replaced.

## 5. Known upstream work to study (not blindly copy)

- Issue #147514 — Desktop treats a busy gateway as dead; PR #147624 — retain endpoints after
  ticket timeouts (reported green tests; still open at time of writing). Useful reference for the
  busy/dead classification seam.
- Issue #153063 — Windows gateway event loop blocked by scope setup / SQLite / hosted rooms /
  thread spawn; directly matches the local tracebacks.
- Issues #145762, #146538 — all-profile fan-out and filesystem metadata storms.
- Issue #130797 — slow CLI/multiplex gateway startup after v0.21.4 canary.
- Issue #140667 (closed) — one slow RPC starving all queued RPCs on the same WS.

Read these for hypotheses and acceptance criteria. Any upstream patch applied to a layer must be
attributed in that layer's notes and re-verified against this install.

## 6. Layer model — how the fleet should split the work

Each layer is **deeper and more concrete than the previous one**. The fleet should produce a plan
for layer N+1 only after layer N is implemented and verified. Each layer gets its own worktree and
branch in the **fork/lab** (section 2a), never in the live checkout. Suggested high-level sequence
(the fleet may refine the exact boundaries in its planning):

- **L0 — Baseline & harness.** Freeze the commit, build a reproduction/measurement harness:
  controlled event-loop stalls, ticket-timeout injection, log-marker counts, cold-boot timing,
  tool-probe failure injection. Record baseline numbers. No product code changes.
- **L1 — Connectivity classification & endpoint retention.** Fix the `Gateway ticket bootstrap
  failed` → forget endpoint → ensure-timeout loop. Split busy vs dead; add PID/liveness probe before
  invalidation; retain endpoint on timeout; keep existing config/behavior. Verify with harness.
- **L2 — Gateway event-loop isolation.** Move `.env` reads, YAML/config loads, `deepcopy(status)`,
  hosted-room watcher work, SQLite/state writes and thread spawns off the serving loop. Dedicated
  control-socket executor. Verify that a forced 20s "turn" does not stall ticket mint or `/api/status`.
- **L3 — Desktop main-process瘫-free IPC.** Remove synchronous flush from IPC error paths;
  deduplicate polls; unify connection state; replace 30/60s blind timeouts with explicit states and
  bounded retries; make renderer show precise states (`busy`, `degraded`, `offline`) while keeping
  the existing user-visible strings available for compatibility.
- **L4 — Tool availability & degradation.** Make 10s probe failures sticky/degraded rather than
  silently removing tools; ensure the model never sees a false "0 tools" state during transient
  backend load; add recovery tests.
- **L5 — Startup & profile scope redesign.** Stage plugin preflight, skill sync, profile scope
  binding, and gateway ensure with structured progress; eliminate repeated per-second `.env` reads
  and all-profile fan-out storms without changing what profiles users can see/do.
- **L6 — End-to-end stability soak.** 24/7 style soak in the lab with its own `HERMES_HOME` and
  non-conflicting ports: minimal profile set first, then multiple profiles, prompt streams,
  profile switches, settings changes, MCP disabled/enabled cycles, provider 429 injection and
  Windows cold boots. Never register lab services/autostart that could overwrite the live gateway.
  Capture before/after metrics against the untouched live control; fix regressions inside the
  owning layer.
- **L7 — Final integration review & delivery.** Full feature checklist against section 2,
  config-compatibility audit, migration/rollback notes, and a build artifact the user can run.
  No push, no PR without explicit approval.

Each layer plan must include: objective, files likely touched, invariants from section 2, concrete
tests, rollback strategy, and measurable exit criteria from the L0 harness.

## 7. Definition of done (global)

- A single prompt sent from Desktop during a busy gateway does **not** produce `Backend offline`,
  `Session controls unavailable`, or `hermes:api timeout`; it produces either progress or an
  explicit, accurate degraded message.
- No `forgot stale canonical endpoint ... re-ensuring` for a live owner during a forced event-loop
  stall; `hermes gateway ensure` is not invoked in a loop.
- Unrelated REST endpoints remain responsive (< the configured deadline) while an LLM turn or tool
  call is running, or fail with a precise reason rather than a generic timeout.
- Desktop main-process lag watchdog reports no stall above its 2s threshold during normal use.
- Tool list stays stable through transient probe failures; provider 429 is distinguishable from
  backend failure in logs and UI.
- All legacy config keys, profiles, CLI flags, endpoints, auth flows, skills, plugins, cron,
  kanban, messaging platforms and session history still work unchanged. Prove with a feature matrix.
- Fresh install and upgrade paths both boot reliably on Windows 10 with the user's current
  config shape.

## 8. Suggested fleet operating rules

- Read the actual source before planning a layer; do not infer behavior from upstream issue text
  alone.
- One writer per file set; layers that overlap files are serialized by dependency order.
- Commit inside each layer worktree with descriptive messages; do not merge into the live install.
- Tests must be run, not assumed. Record command + result in the layer report.
- When a fix requires a design trade-off that changes observable behavior, stop and document it in
  the layer report even in autonomous mode; do not silently break section 2.
- Keep a running `STATUS.md` per layer inside its worktree with what is done, what is verified,
  and what remains.

## 9. Hard gates that still require the user

- Any operation that changes the live installed Hermes version/checkout or restarts live services.
- Any git push, PR creation, or force-push.
- Any config migration that could alter user data or secrets.
- Installing new system-level software, changing Windows Defender/firewall settings, or running
  elevated commands.
- Deleting a feature, endpoint, config key, or profile data even if it seems unused.

## 10. Current user decisions (recorded)

- **Path:** full-stack rewrite (both Desktop and Python backend in scope).
- **Workspace:** private fork as source of truth, cloned to `D:\hermes-lab\`; isolated worktree per
  layer under `D:\hermes-lab-worktrees\`; dedicated `HERMES_HOME` and non-conflicting ports for any
  runtime test; no shared-file edits across concurrent agents; live install stays untouched.
- **Compatibility:** preserve config and behavior exactly; no breaking changes; no data loss.
- **Fleet mode:** full autonomous execution; plan → implement → test → verify → iterate across
  layers, stopping only for section 9 hard gates.

## 11. What the fleet should do first

1. Verify this file and the baseline commit with the user. Set up the fork clone at `D:\hermes-lab\`,
   tag `baseline/v0.23.5-local`, and create the dedicated lab home at `D:\hermes-lab-home\` with
   secret-masked config copies. Never redirect the live `HERMES_HOME`.
2. Create the L0 worktree at `D:\hermes-lab-worktrees\L0\`.
3. Build the reproduction harness and capture baseline numbers/log markers against both the lab
   harness and the untouched live control logs.
4. Produce a detailed L0 plan from the harness requirements, execute it, then continue to L1.
5. Keep each layer's report short but factual: what changed, what ran, what passed, what did not.

---

*Document created for the user's private agent fleet. Not an upstream issue/PR. Do not publish.*
