"""Hermes gateway + exposed-dashboard watchdog (Windows).

Task Scheduler's RestartOnFailure demonstrably does NOT resurrect tasks on
this machine (verified 2026-09-06 with an isolated dummy task: exit code 75
propagated correctly, Last Result=75, but no restart after 4+ minutes even
with UseUnifiedSchedulingEngine). This script is the external safety net: run it
every few minutes via a scheduled task; it checks each gateway's heartbeat and
re-runs the corresponding Hermes_Gateway task when dead.

Safety rules:
- Skips a gateway whose planned-stop marker (<home>/.gateway-planned-stop.json, TTL 60s, written
  by `hermes gateway stop`) is fresh: that's an intentional stop and the watchdog must not fight
  it.
- MultipleInstancesPolicy=IgnoreNew on the gateway tasks makes a /Run while the gateway is still
  starting a harmless no-op.
- Heartbeat threshold 240s (beat interval is 120s, so 2x + margin).
- HEARTBEAT_FRESH_S = max(240, 3 * <interval written in heartbeat JSON>) per home: the beat
  cadence differs between hosts, so trust the file over the constant to avoid false rescues
  (2026-09-08 incident: healthy gateways were "rescued" every ~2 min because the threshold was
  below the actual beat interval).
- Only tasks that still EXIST are rescued. The four per-profile Hermes_Gateway_<profile> tasks
  were retired when the profiles were folded into one multiplexed host, so their stale heartbeat
  files are not evidence of a dead gateway and must never trigger a /Run.
- The exposed dashboard (Tailscale Funnel target) gets the same treatment: no listener on its port
  means the public URL is live-but-empty, so the expose script is re-run -- unless the operator
  deliberately unexposed, which writes DASHBOARD_STOP_MARKER.
"""
import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(r"C:\Users\Ha Trung\AppData\Local\hermes")
# One host gateway serves every profile (multiplex). Add a row here only if a profile is given a
# task of its own again, otherwise a missing task turns a healthy profile into a false alarm.
TARGETS = [
    ("Hermes_Gateway", ROOT),
]
HEARTBEAT_FRESH_S = 240
PLANNED_STOP_GRACE_S = 120
LOG_PATH = ROOT / "logs" / "gateway-watchdog.log"

DASHBOARD_PORT = 9119
DASHBOARD_PROBE_S = 1.0
EXPOSE_SCRIPT = ROOT / "scripts" / "hermes-expose.ps1"
DASHBOARD_STOP_MARKER = ROOT / "state" / "dashboard-planned-stop.json"
DASHBOARD_DISABLE_SENTINEL = ROOT / "state" / "dashboard-disabled"
DASHBOARD_STOP_GRACE_S = 6 * 3600
LASTPASS = ROOT / "state" / "gateway-watchdog.lastpass"


def log(msg: str) -> None:
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        with LOG_PATH.open("a", encoding="utf-8") as fh:
            fh.write(f"{datetime.now().isoformat(timespec='seconds')}  {msg}\n")
    except OSError:
        pass


def _parse_iso(ts: str) -> float:
    dt = datetime.fromisoformat(ts.replace("+00:00", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def heartbeat_info(home: Path):
    """Return (age_seconds, beat_interval_seconds or None) for a gateway home."""
    hb = home / "state" / "gateway.heartbeat"
    try:
        data = json.loads(hb.read_text(encoding="utf-8"))
        age = time.time() - _parse_iso(data["updated_at"])
        interval = data.get("interval_s") or data.get("interval")
        interval = float(interval) if interval else None
        return age, interval
    except (OSError, ValueError, KeyError, TypeError):
        return float("inf"), None


def planned_stop_recent(home: Path) -> bool:
    marker = home / ".gateway-planned-stop.json"
    try:
        return (time.time() - marker.stat().st_mtime) < PLANNED_STOP_GRACE_S
    except OSError:
        return False


def task_exists(name: str) -> bool:
    try:
        r = subprocess.run(["schtasks", "/Query", "/TN", name], capture_output=True,
                           text=True, timeout=20, **_hidden())
    except (OSError, subprocess.TimeoutExpired):
        return False
    return r.returncode == 0


def _hidden() -> dict:
    flag = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return {"creationflags": flag} if sys.platform == "win32" and flag else {}


def dashboard_alive() -> bool:
    import socket
    try:
        with socket.create_connection(("127.0.0.1", DASHBOARD_PORT), timeout=DASHBOARD_PROBE_S):
            return True
    except OSError:
        return False


def dashboard_deliberately_stopped() -> bool:
    # Permanent off-switch: the funnel/9119 stack was torn down by the operator, so a
    # dead port 9119 is the expected state, not an outage to rescue.
    if DASHBOARD_DISABLE_SENTINEL.exists():
        return True
    try:
        return (time.time() - DASHBOARD_STOP_MARKER.stat().st_mtime) < DASHBOARD_STOP_GRACE_S
    except OSError:
        return False


def rescue_dashboard(dry_run: bool) -> None:
    if not EXPOSE_SCRIPT.exists():
        log(f"DASHBOARD: no listener on {DASHBOARD_PORT} but {EXPOSE_SCRIPT.name} is missing -> cannot rescue")
        return
    if dry_run:
        log(f"DASHBOARD: would re-run {EXPOSE_SCRIPT.name} (port {DASHBOARD_PORT} down)")
        return
    # CREATE_NO_WINDOW (not DETACHED_PROCESS): powershell is a console app, so this runs it with no
    # window while still starting it -- DETACHED_PROCESS silently failed to launch expose in the
    # 2026-10-12 test (decision logged, nothing ran). Popen without waiting is mandatory: the
    # backend inherits handle lifetimes, so a capture+wait parent only sees EOF when it dies.
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        # NEVER wait on the child: hermes-expose.ps1 Start-Process'es the dashboard, and that
        # dashboard inherits the pipe handles, so a capture+wait parent reads EOF only when the
        # backend dies -- the 2026-10-12 test instance wedged for exactly that (PID lived for
        # hours, and IgnoreNew then blocked every later pass). Detach, and let the next pass
        # confirm the port came back.
        with open(os.devnull, "wb") as sink:
            subprocess.Popen(
                ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(EXPOSE_SCRIPT)],
                stdin=sink, stdout=sink, stderr=sink, close_fds=True,
                cwd=str(ROOT), **({"creationflags": flags} if flags else {}))
        log(f"DASHBOARD: no listener on {DASHBOARD_PORT} -> launched hermes-expose.ps1 (verified next pass)")
    except OSError as exc:
        log(f"DASHBOARD: rescue FAILED: {type(exc).__name__}: {exc}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="log decisions, change nothing")
    args = ap.parse_args()

    actions = 0
    worst_hb_age = 0.0
    for task_name, home in TARGETS:
        age, interval = heartbeat_info(home)
        worst_hb_age = max(worst_hb_age, age if age != float("inf") else 1e12)
        # The gateway's own heartbeat file tells us its beat cadence; require
        # at least 3 missed beats before declaring it dead. Constant is only
        # a floor for files without an interval field.
        threshold = max(HEARTBEAT_FRESH_S, (interval or 0) * 3)
        if age <= threshold:
            continue
        if not task_exists(task_name):
            log(f"{task_name}: heartbeat stale ({age:.0f}s > {threshold:.0f}s) and NO SUCH TASK "
                f"-> cannot rescue; check `schtasks /Query /TN {task_name}` and gateway.multiplex_profiles")
            continue
        if planned_stop_recent(home):
            log(f"{task_name}: heartbeat stale ({age:.0f}s > {threshold:.0f}s) but planned-stop marker is fresh -> skip")
            continue
        if args.dry_run:
            log(f"{task_name}: would schtasks /Run (heartbeat {age:.0f}s > {threshold:.0f}s)")
            continue
        r = subprocess.run(
            ["schtasks", "/Run", "/TN", task_name],
            capture_output=True, text=True, timeout=30, **_hidden())
        ok = r.returncode == 0
        log(f"{task_name}: heartbeat stale ({age:.0f}s > {threshold:.0f}s) -> schtasks /Run rc={r.returncode} {r.stdout.strip()!r}")
        actions += 1 if ok else 0

    dash_up = dashboard_alive()
    if dash_up:
        pass
    elif DASHBOARD_DISABLE_SENTINEL.exists():
        log(f"DASHBOARD: port {DASHBOARD_PORT} down, disable sentinel present -> skip (permanent teardown)")
    elif dashboard_deliberately_stopped():
        log(f"DASHBOARD: port {DASHBOARD_PORT} down but planned-stop marker is fresh -> skip")
    else:
        rescue_dashboard(args.dry_run)
        actions += 1
    # Every pass states what it saw: a silent healthy pass made "did the watchdog run,
    # and did it rescue?" unanswerable when the 2026-10-12 outage was being attributed.
    hb_txt = "inf" if worst_hb_age >= 1e12 else f"{worst_hb_age:.0f}s"
    log(f"PASS{ ' dry' if args.dry_run else ''} hb={hb_txt} dash={'UP' if dash_up else 'DOWN'} rescues={actions}")
    try:
        LASTPASS.parent.mkdir(parents=True, exist_ok=True)
        LASTPASS.write_text(datetime.now().isoformat(timespec="seconds") + "\n", encoding="utf-8")
    except OSError:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
