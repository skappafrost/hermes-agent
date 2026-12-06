"""Preflight for the Hermes config files the boot launcher depends on.

PM reads the plugin selection from the default home and every profile with a strict YAML
loader, so one duplicated top-level key makes dependency preparation fail for ALL homes.
The launcher then starts a dashboard that exits immediately, and the only trace left was
"backend not listening after 60s".

Repair is deliberately narrow: heal only a trailing `# 9remote hooks begin/end` block that
duplicates, key for key, the `hooks:` mapping already in the file. Anything else is reported
with its file and line so the operator sees the real reason instead of a timeout.

Exit 0 when every home parses (healed or not) so the launcher may proceed; 2 when a config is
still unreadable, which is the case where starting a backend is known to be pointless.
"""
from __future__ import annotations

import argparse
import datetime
import pathlib
import shutil
import sys

BEGIN = "# 9remote hooks begin"
END = "# 9remote hooks end"


def top_level(lines, i):
    ln = lines[i].rstrip("\r\n")
    return bool(ln) and not ln[0].isspace() and not ln.startswith("#")


def block_end(lines, start):
    j = start + 1
    while j < len(lines) and not top_level(lines, j):
        j += 1
    return j


def key_lines(lines, key):
    return [i for i, ln in enumerate(lines) if ln.rstrip("\r\n") == f"{key}:"]


def load_strict(utils, text):
    return utils.fast_safe_load(text)


def heal(home, path, y, utils):
    """Drop the duplicated 9remote block when it is byte-for-byte redundant. True if healed."""
    lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
    starts = [i for i, ln in enumerate(lines) if ln.rstrip("\r\n") == BEGIN]
    ends = [i for i, ln in enumerate(lines) if ln.rstrip("\r\n") == END]
    hooks = key_lines(lines, "hooks")
    if len(starts) != 1 or len(ends) != 1 or len(hooks) != 2:
        return False
    b, e = starts[0], ends[0]
    if not (b < e and hooks[1] == b + 1 and block_end(lines, hooks[0]) < b):
        return False
    if any(top_level(lines, i) for i in range(hooks[1] + 1, e)):
        return False

    kept = y.load("".join(lines[hooks[0]:block_end(lines, hooks[0])]))
    removed = y.load("".join(lines[hooks[1]:e + 1]))
    if kept != removed:
        return False

    ts = datetime.datetime.now(datetime.UTC).strftime("%Y%m%dT%H%M%SZ")
    shutil.copy2(path, path.with_name(f"{path.name}.bak-duphooks-{ts}"))
    path.write_text("".join(lines[:b] + lines[e + 1:]), encoding="utf-8", newline="")
    load_strict(utils, path.read_text(encoding="utf-8"))
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", default=str(pathlib.Path(__file__).resolve().parents[1]))
    ap.add_argument("--repo", default=None, help="hermes-agent checkout that provides the strict loader")
    ap.add_argument("--repair", action="store_true", help="delete a provably redundant duplicate block")
    a = ap.parse_args()

    home = pathlib.Path(a.home)
    repo = pathlib.Path(a.repo) if a.repo else home / "hermes-agent"
    sys.path.insert(0, str(repo))
    try:
        import utils
    except ImportError as exc:
        print(f"CONFIG-PROBE-BROKEN khong import duoc utils tu {repo}: {exc}")
        return 3
    if not hasattr(utils, "fast_safe_load"):
        # A different `utils` on sys.path: reporting OK from here would be a false verdict.
        print(f"CONFIG-PROBE-BROKEN utils khong co fast_safe_load (repo sai: {repo})")
        return 3

    from ruamel.yaml import YAML

    y = YAML(typ="safe")
    files = [home / "config.yaml"] + sorted((home / "profiles").glob("*/config.yaml"))
    bad = 0
    for f in files:
        if not f.exists():
            continue
        try:
            load_strict(utils, f.read_text(encoding="utf-8"))
            print(f"CONFIG-OK {f}")
        except Exception as exc:  # noqa: BLE001
            bad += 1
            if a.repair and heal(home, f, y, utils):
                print(f"CONFIG-HEALED {f} (xoa khoi hooks trung lap cua 9remote)")
                bad -= 1
                continue
            detail = str(exc).replace("\n", " ")
            print(f"CONFIG-BAD {f} :: {detail[:200]}")
    return 2 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
