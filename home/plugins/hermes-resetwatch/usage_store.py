"""Per-call usage store for the Usage page (plugin-private SQLite).

One file per profile at ``<profile home>/plugin-data/resetwatch/calls.sqlite``. This never opens
Hermes' ``state.db``: rows are written by the observer hook thread, the bill-sync thread and read by
dashboard request threads, so each thread keeps its own connection and WAL arbitrates.

Two ingestion paths land in one table:

- ``record_local``  — a call Hermes itself made, priced from Hermes' own price table (USD estimate).
- ``record_bill``   — a charge vilao billed, in real dong.

They are joined by :func:`match_rows`, never by averaging the two numbers: a row that cannot be
claimed stays ``local_only`` or ``bill_only`` so the UI can say which figure is which.
"""
from __future__ import annotations

import importlib.util
import json
import os
import sqlite3
import sys
import threading
import time
from pathlib import Path
from contextlib import contextmanager
from typing import Any, Iterable, Optional

# 400, not 180: the Trend tab draws twelve months of squares, and a store that pruned at six months
# would leave half the year blank no matter how deep the bill walk went. A year of this account's
# history is ~41k rows, a few tens of MB.
RETENTION_DAYS = 400
MATCH_WINDOW_S = 90.0
MATCH_LOOKBACK = 7 * 86400
TOKEN_TOLERANCE = 0.005

_local = threading.local()
_schema_lock = threading.Lock()
# Per-process boot state, keyed by database path: DDL and the one-time data fixes run once, and the
# legacy drain runs at most every DRAIN_INTERVAL_S (see _connect for the measured cost that made this
# necessary). close_connections() deliberately does not clear these: the schema is in the file.
_booted: set = set()
_last_drain: dict = {}
DRAIN_INTERVAL_S = 60.0


def _sibling(name: str, filename: str):
    """Load a module sitting next to this one.

    The plugin directory is not a package on ``sys.path`` — the host imports ``usage_store.py`` by path —
    so a plain ``import disk_cache`` would only work by accident."""
    here = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location(name, here / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


_cache = _sibling("resetwatch_disk_cache", "disk_cache.py")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    profile TEXT,
    session_id TEXT,
    platform TEXT,
    task TEXT,
    provider TEXT,
    model TEXT,
    model_key TEXT,
    api_mode TEXT,
    tok_in INTEGER DEFAULT 0,
    tok_out INTEGER DEFAULT 0,
    tok_cache_read INTEGER DEFAULT 0,
    tok_cache_write INTEGER DEFAULT 0,
    tok_reasoning INTEGER DEFAULT 0,
    tok_total INTEGER DEFAULT 0,
    duration_ms INTEGER,
    ttft_ms INTEGER,
    finish_reason TEXT,
    context_length INTEGER,
    est_cost_usd REAL,
    bill_cost_vnd REAL,
    bill_key_id TEXT,
    bill_account TEXT,
    match_state TEXT NOT NULL DEFAULT 'local_only',
    bill_request_id TEXT,
    source TEXT NOT NULL DEFAULT 'hook',
    day TEXT
);
CREATE INDEX IF NOT EXISTS idx_calls_ts ON calls (ts);
CREATE INDEX IF NOT EXISTS idx_calls_model_ts ON calls (model_key, ts);
CREATE INDEX IF NOT EXISTS idx_calls_state ON calls (match_state);
/* Indexes over columns this script cannot add to an existing store -- idx_calls_day, idx_calls_session,
 * idx_calls_key_ts, idx_calls_billed -- are created in _connect after _ensure_columns has run. Declaring
 * one here fails on a store written by an older build, because CREATE TABLE IF NOT EXISTS no-ops and the
 * index is then prepared against a column that does not exist yet. */
/* idx_calls_key_ts is created after _ensure_columns: on a store written before bill_key_id existed,
 * an index in this script would be prepared against a column the script cannot add. */
CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_bill ON calls (bill_request_id)
    WHERE bill_request_id IS NOT NULL;
/* The plugin now lives in the launch scope AND (via junction) the profile scope, and the multiplex
 * gateway hosts both managers in one process, so an observer hook can fire twice for one call.
 * Bill rows have a NULL session_id and NULLs never collide in a unique index, so this guards the
 * local rows only -- exactly where double-counting would inflate today's figures. */
CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_local ON calls (ts, session_id, model)
    WHERE source = 'hook';
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
);
/* ---- rollups ------------------------------------------------------------------------------
 * Everything the page reads in aggregate -- the Trend calendar, the day series, the per-model
 * rollup, the per-home strip, the billing span -- used to be a GROUP BY over all 42k call rows on
 * every request (30-97 ms each), which is why a 45-second memo was bolted on top of them. These two
 * tables replace that: one row per (day, home, feed) and one per (day, home, model), rebuilt for the
 * affected days inside the same transaction that wrote the calls. Reads become a scan of a few
 * hundred small rows, so the memo, its staleness window and its invalidation hooks are gone.
 *
 * Sums are stored raw (ms_sum with ms_n, not an average) so re-aggregating across days or models is
 * exact: an average of averages would silently weight a 3-call day like a 900-call one. */
CREATE TABLE IF NOT EXISTS day_stats (
    day TEXT NOT NULL,
    profile TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    tok_in INTEGER NOT NULL DEFAULT 0,
    tok_out INTEGER NOT NULL DEFAULT 0,
    tok_cache INTEGER NOT NULL DEFAULT 0,
    tok_reasoning INTEGER NOT NULL DEFAULT 0,
    dong REAL NOT NULL DEFAULT 0,
    usd REAL NOT NULL DEFAULT 0,
    ms_sum REAL NOT NULL DEFAULT 0,
    ms_n INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    matched INTEGER NOT NULL DEFAULT 0,
    local_only INTEGER NOT NULL DEFAULT 0,
    bill_only INTEGER NOT NULL DEFAULT 0,
    last_ts REAL,
    PRIMARY KEY (day, profile, source)
);
CREATE TABLE IF NOT EXISTS day_model_stats (
    day TEXT NOT NULL,
    profile TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    account TEXT NOT NULL DEFAULT '',
    model_key TEXT NOT NULL,
    providers TEXT,
    calls INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    tok_in INTEGER NOT NULL DEFAULT 0,
    tok_out INTEGER NOT NULL DEFAULT 0,
    tok_cache INTEGER NOT NULL DEFAULT 0,
    dong REAL NOT NULL DEFAULT 0,
    usd REAL NOT NULL DEFAULT 0,
    ms_sum REAL NOT NULL DEFAULT 0,
    ms_n INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    first_ts REAL,
    last_ts REAL,
    PRIMARY KEY (day, profile, source, account, model_key)
);
CREATE INDEX IF NOT EXISTS idx_dm_day ON day_model_stats (day);
CREATE INDEX IF NOT EXISTS idx_dm_model ON day_model_stats (model_key);
CREATE INDEX IF NOT EXISTS idx_ds_day ON day_stats (day);
/* One row per (day, offer) -- the price watch. The marketplace is the only place that says what a model
 * costs, and it says it differently every few days, so the page can answer "did this get cheaper" only
 * if the answer was written down when the catalogue was last read. Prices are stored net of promo, which
 * is what the invoice charges and what the screen shows: a promo ending is a price rise. */
CREATE TABLE IF NOT EXISTS catalog_prices (
    day TEXT NOT NULL,
    key TEXT NOT NULL,
    model_key TEXT NOT NULL,
    provider TEXT,
    price_in REAL,
    price_out REAL,
    cache_read REAL,
    context INTEGER,
    floor REAL,
    PRIMARY KEY (day, key)
);
CREATE INDEX IF NOT EXISTS idx_cp_day ON catalog_prices (day DESC);
"""


def profile_home() -> str:
    """The profile this call belongs to, resolved at write time.

    The multiplex host binds the owning profile in a contextvar while a turn runs, and ``os.environ``
    keeps the launch profile's home -- so reading the env here would silently file every profile's
    calls under whichever profile booted the gateway.
    """
    from hermes_constants import get_hermes_home

    return str(get_hermes_home())


# Trailing separators are stripped before comparing homes, so a home written with or
# without a final slash resolves to the same label.
SEPS = "/" + (os.sep if os.sep != "/" else "")
_VILAO_PREFIXES = ("vilao-ai/", "vilao/")


def model_key(model: Optional[str]) -> str:
    """Coarse join key: vilao bills ``cx/gpt-6-astra`` while Hermes calls it ``vilao-ai/cx/gpt-6-astra``.

    Only the vilao prefix is stripped. A bill row arrives with no prefix at all, so dropping a leading
    segment in general would turn ``cx/gpt-6-astra`` into ``gpt-6-astra`` and nothing would ever pair.
    """
    name = (model or "?").strip().lower()
    for prefix in _VILAO_PREFIXES:
        if name.startswith(prefix):
            return name[len(prefix):]
    return name


@contextmanager
def _tx(conn: sqlite3.Connection):
    """One explicit write transaction.

    Needed because every connection here runs in autocommit: without a paired BEGIN/COMMIT a
    multi-statement write (claim a pair, delete the bill) could be seen half-applied by another
    thread.
    """
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")


def _ensure_columns(conn: sqlite3.Connection) -> None:
    """Add columns that ``CREATE TABLE IF NOT EXISTS`` cannot add to a store written by an older build.

    Dropping and rebuilding is not an option: the bill rows in there are the only record of real dong
    spent, and re-fetching them means paging vilao's slow usage endpoint again.
    """
    have = {row[1] for row in conn.execute("PRAGMA table_info(calls)")}
    if "bill_key_id" not in have:
        conn.execute("ALTER TABLE calls ADD COLUMN bill_key_id TEXT")
    if "day" not in have:
        conn.execute("ALTER TABLE calls ADD COLUMN day TEXT")
    if "bill_account" not in have:
        conn.execute("ALTER TABLE calls ADD COLUMN bill_account TEXT")


DAY_BACKFILL = "day_column_backfilled"


def _backfill_day(conn: sqlite3.Connection, force: bool = False) -> int:
    """Fill ``day`` on rows written before the column existed.

    Every day-bucketed query used to run ``date(ts,'unixepoch','localtime')`` over all 42k rows, which is
    what made the Trend route 274 ms and the status-bar poll 26 ms every 5 s: no index can serve a
    function of a column. Storing the bucket costs one UPDATE over the rows that lack it.

    ``force`` is used after a legacy import, because those rows arrive from a file written by an older
    build (no ``day`` column at all) and the once-per-store flag would otherwise leave them invisible to
    every day-based view forever.

    The expression matches the write path: Python's ``localtime`` and SQLite's ``localtime`` modifier
    resolve through the same OS zone data, so a row backfilled here and a row written tomorrow bucket
    the same way.
    """
    if not force and conn.execute("SELECT 1 FROM meta WHERE key=? AND value='1'",
                                  (DAY_BACKFILL,)).fetchone():
        # The flag records that the bulk fill ran; it must not make the repair blind. A gateway process
        # still holding the previous build writes rows whose INSERT does not carry ``day`` at all, and
        # with a one-shot flag those rows would stay invisible to every day-based view -- and keep the
        # rollup permanently short of them -- until the app restarted. The probe is an index seek on
        # idx_calls_day, so the steady state costs one lookup rather than an UPDATE over 42k rows.
        if not conn.execute("SELECT 1 FROM calls WHERE day IS NULL LIMIT 1").fetchone():
            return 0
    with _tx(conn):
        cur = conn.execute("UPDATE calls SET day = date(ts, 'unixepoch', 'localtime') WHERE day IS NULL")
        fixed = cur.rowcount or 0
    if not force:
        conn.execute("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE"
                     " SET value='1'", (DAY_BACKFILL,))
    return fixed


def day_of(ts: float) -> str:
    """The local calendar day a call belongs to, in the same string the SQL buckets use."""
    return time.strftime("%Y-%m-%d", time.localtime(float(ts)))


# --------------------------------------------------------------------------- #
# Rollup maintenance
# --------------------------------------------------------------------------- #
# Every write to `calls` funnels through touch_days() with the days it changed, inside the same
# transaction. Recomputing a whole day (rather than applying a delta) is deliberate: pairing moves a
# charge from a bill row to a hook row and replay-drops delete rows outright, so a delta would have to
# know the difference between an insert, a delete and a re-source to stay exact -- and getting that wrong
# corrupts the one number the user watches. A day is a few hundred rows, so recomputing it is free.

_DAY_STATS_SQL = """
INSERT INTO day_stats (day, profile, source, calls, tokens, tok_in, tok_out, tok_cache,
                       tok_reasoning, dong, usd, ms_sum, ms_n, errors, matched, local_only,
                       bill_only, last_ts)
SELECT day, COALESCE(profile, ''), source, COUNT(*),
       SUM(COALESCE(tok_total, 0)), SUM(COALESCE(tok_in, 0)), SUM(COALESCE(tok_out, 0)),
       SUM(COALESCE(tok_cache_read, 0)), SUM(COALESCE(tok_reasoning, 0)),
       SUM(COALESCE(bill_cost_vnd, 0)), SUM(COALESCE(est_cost_usd, 0)),
       SUM(COALESCE(duration_ms, 0)), COUNT(duration_ms),
       SUM(CASE WHEN finish_reason = 'error' THEN 1 ELSE 0 END),
       SUM(CASE WHEN match_state = 'matched' THEN 1 ELSE 0 END),
       SUM(CASE WHEN match_state = 'local_only' THEN 1 ELSE 0 END),
       SUM(CASE WHEN match_state = 'bill_only' THEN 1 ELSE 0 END), MAX(ts)
FROM calls WHERE day = ? GROUP BY day, profile, source"""

_DAY_MODEL_SQL = """
INSERT INTO day_model_stats (day, profile, source, account, model_key, providers, calls, tokens, tok_in,
                             tok_out, tok_cache, dong, usd, ms_sum, ms_n, errors, first_ts, last_ts)
SELECT day, COALESCE(profile, ''), source, COALESCE(bill_account, ''), COALESCE(model_key, '?'),
       GROUP_CONCAT(DISTINCT provider), COUNT(*),
       SUM(COALESCE(tok_total, 0)), SUM(COALESCE(tok_in, 0)), SUM(COALESCE(tok_out, 0)),
       SUM(COALESCE(tok_cache_read, 0)), SUM(COALESCE(bill_cost_vnd, 0)),
       SUM(COALESCE(est_cost_usd, 0)),
       SUM(COALESCE(duration_ms, 0)), COUNT(duration_ms),
       SUM(CASE WHEN finish_reason = 'error' THEN 1 ELSE 0 END), MIN(ts), MAX(ts)
FROM calls WHERE day = ?
GROUP BY day, COALESCE(profile, ''), source, COALESCE(bill_account, ''), COALESCE(model_key, '?')"""


def touch_days(conn: sqlite3.Connection, days: Iterable[Any]) -> int:
    """Rebuild the rollup rows for the given days. Returns how many days were rebuilt.

    Callers pass whatever they have -- a set of ``day`` strings, or the raw ``ts`` values of rows they
    inserted/deleted, which are converted here so no caller has to remember the format. A day that lost
    its last row simply ends up with no rollup row, which is what the readers expect.
    """
    wanted = set()
    for value in days:
        if value is None:
            continue
        if isinstance(value, (int, float)):
            wanted.add(day_of(value))
        else:
            text = str(value)
            wanted.add(text[:10] if len(text) > 10 and "-" in text[:10] else text)
    for day in sorted(wanted):
        conn.execute("DELETE FROM day_stats WHERE day = ?", (day,))
        conn.execute("DELETE FROM day_model_stats WHERE day = ?", (day,))
        conn.execute(_DAY_STATS_SQL, (day,))
        conn.execute(_DAY_MODEL_SQL, (day,))
    return len(wanted)


def _touch_ts(conn: sqlite3.Connection, ts_list: Iterable[Any]) -> None:
    touch_days(conn, ts_list)


def prune_calls(conn: sqlite3.Connection) -> int:
    """Drop rows past retention and rebuild the days they belonged to.

    The deleted rows' days are listed first because after the DELETE they are gone: without that, the
    rollup would keep counting calls the store no longer holds, and the only way to notice would be a
    Trend square that never fades.
    """
    cutoff = time.time() - RETENTION_DAYS * 86400
    days = [r[0] for r in conn.execute("SELECT DISTINCT day FROM calls WHERE ts < ?", (cutoff,))]
    cur = conn.execute("DELETE FROM calls WHERE ts < ?", (cutoff,))
    if days:
        touch_days(conn, days)
    return cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0


MODEL_KEY_FIX = "model_key_backfilled"


def _backfill_model_key(conn: sqlite3.Connection) -> int:
    """Derive ``model_key`` for rows stored before it was filled in.

    The pre-shared per-profile files wrote the column but left it NULL, so every one of those rows is
    invisible to the model rollup and cannot pair with a charge -- the join key is what both use. It is
    computed by the same model_key() the write path uses, so a healed row and a row written tomorrow
    land on the same key.
    """
    if conn.execute("SELECT 1 FROM meta WHERE key=? AND value='1'", (MODEL_KEY_FIX,)).fetchone():
        return 0
    rows = conn.execute("SELECT DISTINCT model FROM calls WHERE model_key IS NULL").fetchall()
    with _tx(conn):
        for (model,) in rows:
            conn.execute("UPDATE calls SET model_key = ? WHERE model_key IS NULL AND model IS ?",
                         (model_key(model), model))
        conn.execute("UPDATE calls SET model_key = '?' WHERE model_key IS NULL AND model IS NULL")
        conn.execute("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE"
                     " SET value='1'", (MODEL_KEY_FIX,))
    return len(rows)


def all_days(conn: sqlite3.Connection) -> list[str]:
    return [r[0] for r in conn.execute("SELECT DISTINCT day FROM calls WHERE day IS NOT NULL ORDER BY day")]


def rebuild_rollups(conn: sqlite3.Connection) -> int:
    """Recompute every day. Used by the first-run migration and by any consistency failure."""
    days = all_days(conn)
    with _tx(conn):
        conn.execute("DELETE FROM day_stats")
        conn.execute("DELETE FROM day_model_stats")
        touch_days(conn, days)
        conn.execute("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE"
                     " SET value=excluded.value", (ROLLUP_STAMP, _rollup_state(conn)))
    return len(days)


ROLLUP_STAMP = "rollup_state"


def _rollup_state(conn: sqlite3.Connection) -> str:
    """A fingerprint of what the rollup must describe: count, billed sum and newest row.

    Only rows that *have* a day are counted, because that is the domain a day-keyed rollup can describe.
    Including the rest would make the check permanently fail on a row ``_backfill_day`` has not reached
    yet, and every drain tick would pay a full rebuild that cannot converge.
    """
    row = conn.execute("SELECT COUNT(*), ROUND(COALESCE(SUM(bill_cost_vnd), 0), 4),"
                       " COALESCE(MAX(rowid), 0) FROM calls WHERE day IS NOT NULL").fetchone()
    return "%d|%s|%d" % (int(row[0]), row[1], int(row[2]))


def rollup_consistent(conn: sqlite3.Connection) -> bool:
    """Do the two tables still describe the calls table?

    A cheap cross-check, not a recompute: the calls-side fingerprint (rows, billed dong, highest rowid)
    against the same numbers as seen through the rollup. Anything that wrote to ``calls`` without going
    through touch_days -- an older build, a hand-edited file, a crash between a write and its rebuild --
    shows up here, and the caller rebuilds.
    """
    try:
        want = _rollup_state(conn)
        n = conn.execute("SELECT SUM(calls) FROM day_stats").fetchone()[0]
        dong = conn.execute("SELECT ROUND(SUM(dong), 4) FROM day_stats").fetchone()[0]
        last = conn.execute("SELECT MAX(rowid) FROM calls").fetchone()[0]
        if not n or int(n) == 0:
            return conn.execute("SELECT COUNT(*) FROM calls WHERE day IS NOT NULL").fetchone()[0] == 0
        if int(n) != int(want.split("|")[0]):
            return False
        if abs(float(dong or 0) - float(want.split("|")[1] or 0)) > 0.5:
            return False
        # The newest rowid has to be inside a day the rollup knows about, otherwise a write landed
        # without a rebuild even though the totals happen to still match.
        newest = conn.execute("SELECT day FROM calls WHERE rowid = ?", (last,)).fetchone()
        if newest and newest[0]:
            known = conn.execute("SELECT 1 FROM day_stats WHERE day = ? LIMIT 1", (newest[0],)).fetchone()
            return known is not None
        return True
    except sqlite3.Error:
        return False


def ensure_rollups(conn: sqlite3.Connection) -> str:
    """Build the rollups if they are missing or disagree with the calls table. Returns an action tag."""
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "day_stats" not in tables or "day_model_stats" not in tables:
        return "absent"
    if rollup_consistent(conn):
        return "ok"
    rebuild_rollups(conn)
    return "rebuilt"


def _conn_key(db_path: str) -> str:
    """One canonical key per database file.

    ``store_path()`` builds backslash paths and a caller may hand over the same file with forward slashes
    (a probe, a test, an as_posix() path). Keying the caches on the raw string made the same file boot
    twice and hold two connections, which measured 20 ms of duplicated migration work per alias.
    """
    return os.path.normcase(os.path.abspath(db_path))


def _connect(db_path: str) -> sqlite3.Connection:
    """One connection per (thread, path); the schema is created at most once per process.

    ``isolation_level=None`` is load-bearing. In the default legacy mode, the first bare SELECT opens
    an implicit read transaction that sqlite3 never closes, so a long-lived route thread would keep
    serving the snapshot it read at startup and never see calls written afterwards.

    The DDL and the data fixes are gated per path per process, and the legacy drain is throttled instead
    of gated. Measured on the live store, the ungated version cost 19-21 ms on every new connection --
    17 ms of that was ``_import_legacy`` scanning the profile directories -- and the route pool hands out
    a fresh thread per request, so a page that fires four queries paid it four times. Throttling the
    import (rather than running it once) is deliberate: the other four homes keep writing into their
    legacy files while this process lives, and a one-shot flag would strand everything written after it
    until the app restarted -- exactly the failure the incremental watermark was built to avoid.
    """
    conns = getattr(_local, "conns", None)
    if conns is None:
        conns = {}
        _local.conns = conns
    key = _conn_key(db_path)
    existing = conns.get(key)
    if existing is not None:
        return existing
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=15.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    if key not in _booted:
        with _schema_lock:
            if key not in _booted:
                if not _rollup_shape(conn):
                    _drop_rollups(conn)
                conn.executescript(_SCHEMA)
                _ensure_columns(conn)
                _ensure_rollup_columns(conn)
                conn.execute("CREATE INDEX IF NOT EXISTS idx_calls_key_ts ON calls (bill_key_id, ts)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_calls_account_ts ON calls (bill_account, ts)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_calls_billed ON calls (ts, day)"
                             " WHERE bill_cost_vnd IS NOT NULL")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_calls_day ON calls (day)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_calls_session ON calls (session_id)")
                _import_legacy(conn, db_path)
                _unattribute_bill_rows(conn)
                _backfill_day(conn)
                _backfill_model_key(conn)
                prune_calls(conn)
                prune_catalog(conn)
                ensure_rollups(conn)
                _booted.add(key)
                _last_drain[key] = time.time()
    elif time.time() - float(_last_drain.get(key) or 0) >= DRAIN_INTERVAL_S:
        _last_drain[key] = time.time()
        _import_legacy(conn, db_path)
        # A process still running the previous build writes rows without ``day`` (its INSERT does not
        # carry the column), and those rows would silently vanish from every day-bucketed view. Re-filling
        # NULL buckets on the drain tick makes the store self-heal within a minute of any old writer,
        # and costs nothing once nobody is writing the old shape. The same tick re-fingerprints the
        # rollups, which is how rows written by such a process get counted instead of going missing.
        _backfill_day(conn, force=True)
        _backfill_model_key(conn)
        prune_calls(conn)
        prune_catalog(conn)
        ensure_rollups(conn)
    else:
        # Retention on every open: 0.1 ms measured, and "pruned at the next open, not on write" is the
        # behaviour the page and its tests rely on. Gating it with the expensive migrations would have
        # let an old row live indefinitely in a long-lived process. prune_calls rebuilds the days it
        # empties, which is the part a bare DELETE cannot do.
        prune_calls(conn)
    conns[key] = conn
    return conn


def close_connections() -> None:
    """Release this thread's handles. Windows refuses to delete a directory while a SQLite file inside
    it is still open, so tests (and any host that retires a plugin) need this to run."""
    conns = getattr(_local, "conns", None)
    if not conns:
        return
    for conn in conns.values():
        try:
            conn.close()
        except sqlite3.Error:
            pass
    conns.clear()


def profile_label() -> str:
    """The home that made this call, named the way the page should show it.

    The root home is not a profile, and ``basename`` would call it ``hermes`` next to ``neo_agent``;
    it is the default, and that is what it is labelled.
    """
    home = profile_home().rstrip(SEPS)
    root = root_home().rstrip(SEPS)
    if home.lower() == root.lower():
        return "default"
    return os.path.basename(home) or "?"


def root_home() -> str:
    """The install root, which is where the shared store lives.

    ``get_default_hermes_root()`` unwraps ``<root>/profiles/<name>`` back to ``<root>``, so a hook running
    under any of the five homes resolves the same file.
    """
    try:
        from hermes_constants import get_default_hermes_root

        return str(get_default_hermes_root())
    except Exception:
        return profile_home()


# The Live tab's profile column.
#
# A hook row is stamped from whatever home is bound while the call runs (see profile_home above). The host
# binds the owning profile in a contextvar for the turn, but not every path that emits a hook has it: the
# audit on this machine found rows written for another profile's session and labelled with the home that
# booted the process. The store's own column therefore cannot be trusted as provenance, and it cannot be
# repaired retroactively.
#
# Each home's ``state.db`` is the authority on who owns a session id -- it minted the row -- so the read
# path asks it. Every ``sessions.id`` across the homes is a few thousand primary-key values, cheap to hold,
# and the map lives in the disk cache under ``owners`` với TTL 60 giây.
_OWNERS_TTL_S = 60.0


def _root_tag() -> str:
    """Dấu ngắn của root đang resolve, nằm trong key cache.

    Không có nó thì một `root_home()` giả (test, hoặc một home khác trong cùng process) ghi kết quả của nó
    vào đúng key mà home thật sẽ đọc — tức là số của install này bị install khác thay thế, im lặng."""
    import hashlib

    return hashlib.sha1(root_home().rstrip(SEPS).lower().encode("utf-8")).hexdigest()[:10]


def _installed_homes() -> list:
    """Every home on this install, as (profile label, home directory).

    Shared by the two readers that ask Hermes' own per-profile ``state.db`` a question the call ledger
    cannot answer: who owns a session id, and what the sessions/skills/tools tables say happened."""
    root = Path(root_home())
    out = [(_label_for_home(str(root)), root)]
    for home in sorted((root / "profiles").glob("*")):
        if home.is_dir():
            out.append((home.name, home))
    return out


def _label_for_home(home: str) -> str:
    """The profile label a home's rows should carry: the root home is ``default``, the rest are their dir."""
    root = root_home().rstrip(SEPS)
    if home.rstrip(SEPS).lower() == root.lower():
        return "default"
    return os.path.basename(home.rstrip(SEPS)) or "?"


def session_owners() -> dict:
    """``session_id`` -> owning profile label, cached on disk for a minute.

    Một lần quét là vài nghìn khóa chính trên năm file — rẻ, nhưng không miễn phí, và nó nằm trên đường
    trả lời của mọi trang có cột profile. Trả ``{}`` khi chưa từng đọc được home nào.
    """
    return _cache.get("owners", "v1-" + _root_tag(), _OWNERS_TTL_S, _collect_owners)["payload"] or {}


def _collect_owners() -> Optional[dict]:
    """Quét thật. Trả ``None`` khi không đọc được gì, để cache giữ bản cũ thay vì ghi đè bằng số rỗng."""
    found: dict = {}
    for _label, home in _installed_homes():
        db = home / "state.db"
        if not db.exists():
            continue
        conn = None
        try:
            conn = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=1.0)
            for (sid,) in conn.execute("SELECT id FROM sessions"):
                if sid:
                    found.setdefault(str(sid), _label)
        except Exception:
            continue
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
    return found or None


def attribute_profiles(rows: list) -> int:
    """Point each hook row's ``profile`` at the home that owns its session; return how many changed.

    The stamped value stays as ``profile_stamped`` so the page can say when it corrected a row, and rows
    whose session is not in any state.db (a pruned session, a sub-agent's own id) keep what they had.
    Billing rows are left alone: they carry no session and no home by design.
    """
    owners = session_owners()
    fixed = 0
    for row in rows:
        if row.get("source") != "hook":
            continue
        owner = owners.get(str(row.get("session_id") or ""))
        if owner and owner != row.get("profile"):
            row["profile_stamped"] = row.get("profile") or ""
            row["profile"] = owner
            fixed += 1
    return fixed


# The "what actually happened" read, taken from Hermes' own per-profile ``state.db``.
#
# The call ledger answers what each API call cost. It cannot answer how many conversations there were,
# which surface they arrived on (desktop / tui / cron / api_server), what the background work burned
# (compression, vision, titling, review — those calls never reach a turn hook), or which skills got used.
# The app's own Usage panel computes exactly those, per profile, from ``sessions`` / ``session_model_usage``
# / ``messages`` plus the ``skills/.usage.json`` sidecar.
#
# The SQL below is copied from that panel's shape, not imported from it: ``hermes_cli.web_routers.*`` and
# ``agent.insights`` are internal paths, and internal paths are not an API (plugins/AGENTS.md) — an import
# would turn a core refactor into a plugin that fails to mount.
#
# Measured on this machine over 30 days × 5 homes (scratch/native_stats_probe.txt, scratch/native_sources.txt):
# the session and aux aggregates cost 2–8 ms per home, the per-tool scan 0.3–420 ms, the skills sidecar a
# JSON read; the panel's own per-session reconciliation costs 7.4 s on the biggest home, which is why this
# reads tool names grouped once instead of per session. Kết quả nằm trong disk cache (namespace
# ``activity``) với TTL 2 phút, và payload tự mang theo ``age_s``/``stale`` để card nào cũng nói được nó
# cũ đến đâu thay vì giả vờ là số tươi.
_ACTIVITY_TTL_S = 120.0

_ACTIVITY_DAY_SQL = """
    SELECT date(started_at, 'unixepoch', 'localtime') AS day, COALESCE(source, '?') AS source,
           COUNT(*) AS sessions, SUM(COALESCE(message_count, 0)) AS messages,
           SUM(COALESCE(tool_call_count, 0)) AS tool_calls, SUM(COALESCE(api_call_count, 0)) AS api_calls,
           SUM(COALESCE(input_tokens, 0)) AS tok_in, SUM(COALESCE(output_tokens, 0)) AS tok_out
    FROM sessions WHERE started_at > ?
    GROUP BY day, source ORDER BY day
"""

_ACTIVITY_TOTALS_SQL = """
    SELECT COUNT(*) AS sessions, SUM(COALESCE(message_count, 0)) AS messages,
           SUM(COALESCE(tool_call_count, 0)) AS tool_calls, SUM(COALESCE(api_call_count, 0)) AS api_calls,
           SUM(COALESCE(input_tokens, 0)) AS tok_in, SUM(COALESCE(output_tokens, 0)) AS tok_out
    FROM sessions WHERE started_at > ?
"""

_ACTIVITY_AUX_SQL = """
    SELECT u.task AS task, COUNT(*) AS calls,
           SUM(COALESCE(u.input_tokens, 0) + COALESCE(u.output_tokens, 0)) AS tokens
    FROM session_model_usage u JOIN sessions s ON s.id = u.session_id
    WHERE s.started_at > ? AND u.task IS NOT NULL AND u.task != ''
    GROUP BY u.task
"""

# Driven from the session ids rather than joining messages→sessions: SQLite scans ``messages`` either way
# (no index covers role='tool'), and the subquery form measured 4-8x cheaper with identical counts.
_ACTIVITY_TOOLS_SQL = """
    SELECT m.tool_name AS tool, COUNT(*) AS calls
    FROM messages m
    WHERE m.role = 'tool' AND m.tool_name IS NOT NULL
      AND m.session_id IN (SELECT id FROM sessions WHERE started_at > ?)
    GROUP BY m.tool_name ORDER BY calls DESC LIMIT 40
"""


def _activity_home(conn, cutoff: float) -> dict:
    """One home's totals, day rows, aux tasks and tool counts. Raises; the caller decides what that costs."""
    day_rows = [
        dict(zip(("day", "source", "sessions", "messages", "tool_calls", "api_calls", "tok_in", "tok_out"), r))
        for r in conn.execute(_ACTIVITY_DAY_SQL, (cutoff,)).fetchall() if r[0] is not None]
    totals = dict(zip(("sessions", "messages", "tool_calls", "api_calls", "tok_in", "tok_out"),
                      conn.execute(_ACTIVITY_TOTALS_SQL, (cutoff,)).fetchone()))
    aux = [(r[0], int(r[1] or 0), int(r[2] or 0))
           for r in conn.execute(_ACTIVITY_AUX_SQL, (cutoff,)).fetchall()]
    tools = [(r[0], int(r[1] or 0)) for r in conn.execute(_ACTIVITY_TOOLS_SQL, (cutoff,)).fetchall()]
    return {"day_rows": day_rows, "totals": totals, "aux": aux, "tools": tools}


def _skills_of(home: Path) -> list:
    """The durable per-skill counters this home keeps. Cumulative by construction, not windowed."""
    path = home / "skills" / ".usage.json"
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    out = []
    for name, rec in (data.items() if isinstance(data, dict) else []):
        if not isinstance(rec, dict):
            continue
        use = int(rec.get("use_count") or 0)
        view = int(rec.get("view_count") or 0)
        patch = int(rec.get("patch_count") or 0)
        if not (use or view or patch):
            continue
        out.append({"skill": str(name), "use": use, "view": view, "patch": patch,
                    "last_used_at": rec.get("last_used_at")})
    return out


def native_activity(days: int = 30, force: bool = False) -> dict:
    """Sessions, surfaces, background work, tools and skills across every home — the app's own numbers.

    Bản trên đĩa được trả ngay; chỉ khi quá TTL (2 phút) hoặc người dùng bấm "Đọc lại" mới quét lại năm
    home, và lần quét đó tự ghi kết quả xuống. Đó là lý do tab Hoạt động không còn cold load 0,5 s mỗi lần
    agent host khởi động lại.
    """
    span = max(1, min(int(days or 30), 365))
    # background: hết hạn thì trả số cũ ngay, quét lại sau lưng. Lần quét bình thường 0,65 s, nhưng đo
    # dưới tải (vài process cùng quét năm state.db, hai file trong số đó ~0,5 GB) nó lên tới 11 s — không
    # có lý do gì để người mở tab phải chờ con số đó.
    hit = _cache.get("activity", "%s-%d" % (_root_tag(), span), _ACTIVITY_TTL_S,
                   lambda: _collect_activity(span), bool(force), background=True)
    return dict(hit["payload"], age_s=round(hit["age"], 1), stale=bool(hit["stale"]),
                refreshing=bool(hit.get("refreshing")))


def _collect_activity(span: int) -> dict:
    """Vòng quét thật: năm home, mỗi home một ``state.db`` chỉ-đọc.

    Never raises. A home whose ``state.db`` is missing, locked or older than these tables contributes an
    entry in ``errors`` and nothing else, so the page still answers with the homes it could read.
    """
    now = time.time()
    cutoff = now - span * 86400

    days_map: dict = {}
    sources: dict = {}
    totals = {"sessions": 0, "messages": 0, "tool_calls": 0, "api_calls": 0, "tok_in": 0, "tok_out": 0}
    aux: dict = {}
    tools: dict = {}
    skills: dict = {}
    homes: list = []
    errors: list = []
    t0 = time.perf_counter()

    for label, home in _installed_homes():
        db = home / "state.db"
        entry = {"home": label, "sessions": 0, "api_calls": 0, "tools": 0, "aux_tokens": 0, "skills": 0}
        if db.exists():
            conn = None
            try:
                conn = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2.0)
                part = _activity_home(conn, cutoff)
                for row in part["day_rows"]:
                    bucket = days_map.setdefault(row["day"], {"day": row["day"], "sessions": 0, "messages": 0,
                                                              "tool_calls": 0, "api_calls": 0, "tokens": 0,
                                                              "sources": {}})
                    for key in ("sessions", "messages", "tool_calls", "api_calls"):
                        bucket[key] += int(row[key] or 0)
                    tok = int(row["tok_in"] or 0) + int(row["tok_out"] or 0)
                    bucket["tokens"] += tok
                    src = bucket["sources"].setdefault(row["source"], {"sessions": 0, "api_calls": 0, "tokens": 0})
                    src["sessions"] += int(row["sessions"] or 0)
                    src["api_calls"] += int(row["api_calls"] or 0)
                    src["tokens"] += tok
                    agg = sources.setdefault(row["source"], {"source": row["source"], "sessions": 0,
                                                             "api_calls": 0, "tokens": 0})
                    agg["sessions"] += int(row["sessions"] or 0)
                    agg["api_calls"] += int(row["api_calls"] or 0)
                    agg["tokens"] += tok
                for key, value in part["totals"].items():
                    totals[key] += int(value or 0)
                for task, calls, tokens in part["aux"]:
                    row = aux.setdefault(task, {"task": task, "calls": 0, "tokens": 0})
                    row["calls"] += calls
                    row["tokens"] += tokens
                for tool, calls in part["tools"]:
                    tools[tool] = tools.get(tool, 0) + calls
                entry["sessions"] = int(part["totals"]["sessions"] or 0)
                entry["api_calls"] = int(part["totals"]["api_calls"] or 0)
                entry["tools"] = sum(c for _, c in part["tools"])
                entry["aux_tokens"] = sum(t for _, _, t in part["aux"])
            except Exception as exc:
                errors.append({"home": label, "error": "%s: %s" % (type(exc).__name__, str(exc)[:120])})
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
        else:
            entry["state_db"] = False
        try:
            recs = _skills_of(home)
            for rec in recs:
                merged = skills.setdefault(rec["skill"], {"skill": rec["skill"], "use": 0, "view": 0,
                                                          "patch": 0, "last_used_at": None, "homes": []})
                merged["use"] += rec["use"]
                merged["view"] += rec["view"]
                merged["patch"] += rec["patch"]
                merged["homes"].append(label)
                stamp = rec["last_used_at"]
                if isinstance(stamp, str) and (not merged["last_used_at"] or stamp > merged["last_used_at"]):
                    merged["last_used_at"] = stamp
            entry["skills"] = len(recs)
        except Exception as exc:
            errors.append({"home": label, "error": "skills: %s" % str(exc)[:120]})
        homes.append(entry)

    aux_rows = sorted(aux.values(), key=lambda r: -r["tokens"])
    aux_tokens = sum(r["tokens"] for r in aux_rows) or 1
    tool_rows = [{"tool": k, "calls": v} for k, v in sorted(tools.items(), key=lambda kv: -kv[1])[:20]]
    tool_calls = sum(r["calls"] for r in tool_rows) or 1
    skill_rows = sorted(skills.values(), key=lambda r: -(r["use"] + r["view"]))[:40]
    ledger_rows, ledger_tokens = _ledger_window(cutoff)

    payload = {
        "days": span,
        "ms": round((time.perf_counter() - t0) * 1e3, 1),
        "homes": homes,
        "errors": errors,
        "totals": dict(totals, tokens=totals["tok_in"] + totals["tok_out"]),
        "by_day": sorted(days_map.values(), key=lambda r: r["day"]),
        "sources": sorted(sources.values(), key=lambda r: -r["sessions"]),
        "aux": {"tokens": aux_tokens, "calls": sum(r["calls"] for r in aux_rows),
                "rows": [dict(r, share=round(r["tokens"] / aux_tokens, 4)) for r in aux_rows]},
        "tools": {"rows": [dict(r, share=round(r["calls"] / tool_calls, 4)) for r in tool_rows]},
        "skills": {"distinct": len(skills), "cumulative": True, "rows": skill_rows},
        "ledger": {"rows": ledger_rows, "tokens": ledger_tokens},
    }
    return payload


def _ledger_window(cutoff: float) -> tuple:
    """What the call ledger holds for the same window, so the page can show the two side by side."""
    try:
        row = _connect(store_path()).execute(
            "SELECT COUNT(*), COALESCE(SUM(tok_total), 0) FROM calls WHERE source = 'hook' AND ts > ?",
            (cutoff,)).fetchone()
        return int(row[0] or 0), int(row[1] or 0)
    except Exception:
        return 0, 0


_COLUMNS = ("ts", "profile", "session_id", "platform", "task", "provider", "model", "model_key",
            "api_mode", "tok_in", "tok_out", "tok_cache_read", "tok_cache_write", "tok_reasoning",
            "tok_total", "duration_ms", "ttft_ms", "finish_reason", "context_length", "est_cost_usd",
            "bill_cost_vnd", "bill_key_id", "match_state", "bill_request_id", "source", "day",
            "bill_account")


def _import_legacy(conn: sqlite3.Connection, db_path: str) -> int:
    """Copy rows out of the per-profile stores this shared file replaces, incrementally.

    Those files hold the only record of what was billed before the merge (tens of thousands of charges),
    and a page that woke up on a new path and showed nothing would read as "this account never spent".

    It runs on every connect and takes a per-file watermark, not a one-shot flag, because the app keeps
    writing through whichever build it booted with: a flag would strand every call made between the
    import and the restart. Additive throughout -- the unique indexes reject a charge two homes both
    ingested -- and the source files are never touched, so an interrupted run loses nothing.

    Only the shared store imports. If the path resolved to a home under ``profiles/`` the root could not
    be determined, and pulling a sibling's history into that home's file would corrupt both.
    """
    if "profiles" in Path(db_path).parts:
        return 0
    root = Path(root_home())
    total = 0
    for src_path in sorted(root.glob("profiles/*/plugin-data/resetwatch/calls.sqlite")):
        if str(src_path).lower() == str(db_path).lower():
            continue
        key = "legacy:" + src_path.parts[-4]
        row = conn.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        watermark = float(row["value"]) if row else 0.0
        try:
            src = sqlite3.connect(src_path.as_uri() + "?mode=ro", uri=True)
        except sqlite3.Error:
            continue
        try:
            if not src.execute("SELECT COUNT(*) FROM sqlite_master WHERE name='calls'").fetchone()[0]:
                continue
            # An old file may predate a column this build adds; take the intersection and let the
            # missing one stay NULL instead of losing the whole store to one OperationalError.
            have = {r[1] for r in src.execute("PRAGMA table_info(calls)")}
            cols = [c for c in _COLUMNS if c in have]
            sql = "SELECT %s FROM calls" % ",".join(cols)
            args: list[Any] = []
            if watermark and "ts" in have:
                sql += " WHERE ts > ?"
                args = [watermark]
            rows = src.execute(sql, args).fetchall()
            top = float(src.execute("SELECT COALESCE(MAX(ts), 0) FROM calls").fetchone()[0] or 0)
        except sqlite3.Error:
            src.close()
            continue
        src.close()
        if rows:
            with _tx(conn):
                conn.executemany("INSERT OR IGNORE INTO calls (%s) VALUES (%s)"
                                 % (",".join(cols), ",".join("?" * len(cols))), rows)
                conn.execute("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE"
                             " SET value=excluded.value", (key, str(top)))
            total += len(rows)
        elif top > watermark:
            conn.execute("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE"
                         " SET value=excluded.value", (key, str(top)))
    if total:
        # Legacy files predate the `day` column, so the rows just copied in have no bucket yet and would
        # be missing from every day-based view while the once-per-store flag says the backfill is done.
        _backfill_day(conn, force=True)
        # Those rows also arrived without passing through touch_days, so rebuild exactly the days that
        # have calls but no rollup -- stated that way rather than guessed from timestamps.
        touch_days(conn, [r[0] for r in conn.execute(
            "SELECT DISTINCT c.day FROM calls c LEFT JOIN day_stats d ON d.day = c.day"
            " WHERE c.day IS NOT NULL AND d.day IS NULL")])
    return total


# Billing rows used to be stamped with the home that ran the ingest, which filed 41k account-level
# charges under whichever profile woke up first. The rewrite of the write path only fixes rows from now
# on, so the existing ones are corrected once, here, and remembered so a restart does not rescan 42k rows.
BILL_ATTRIBUTION_FIX = "bill_profile_blanked"


def _unattribute_bill_rows(conn: sqlite3.Connection) -> int:
    """Blank ``profile`` on every billing row, once. Returns how many rows were corrected.

    A charge belongs to the account and to the API key that was billed, not to a Hermes profile; the
    pairing that gives a call its profile keeps the *hook* row and deletes the bill row, so no row that
    still says ``source='bill'`` was ever attributed to a real profile.
    """
    done = conn.execute("SELECT 1 FROM meta WHERE key=? AND value='1'", (BILL_ATTRIBUTION_FIX,)).fetchone()
    if done:
        return 0
    with _tx(conn):
        cur = conn.execute("UPDATE calls SET profile='' WHERE source='bill' AND profile<>''")
        fixed = cur.rowcount or 0
        conn.execute("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE"
                     " SET value='1'", (BILL_ATTRIBUTION_FIX,))
    return fixed


def store_path() -> str:
    """One database for every profile's calls, under the install root.

    Each home used to keep its own file, which made the page blind to the other four and re-ingested the
    same vilao charges once per home -- charges belong to the account, not to a profile. Provenance does
    not need the path any more: a hook row carries the acting profile in ``profile``, and a billing row
    deliberately carries none (see :func:`_unattribute_bill_rows`).

    Falls back to the acting home when the install root cannot be resolved, so a standalone process (the
    test runner, a CLI probe) still gets a writable store instead of an import error.
    """
    return os.path.join(root_home(), "plugin-data", "resetwatch", "calls.sqlite")


def _row_values(ts: float, payload: dict[str, Any], source: str) -> dict[str, Any]:
    usage = payload.get("usage") or {}
    tok_in = int(usage.get("input_tokens") or usage.get("prompt_tokens") or 0)
    tok_out = int(usage.get("output_tokens") or usage.get("completion_tokens") or 0)
    return {
        "ts": float(ts),
        # Only a hook row knows which home made the call. A bill row is an account-level charge: the
        # profile that happened to run the ingest did not necessarily make it, so billing rows are
        # stored unattributed and the page shows the API key they were charged to instead.
        "profile": profile_label() if source == "hook" else "",
        "session_id": payload.get("session_id"),
        "platform": payload.get("platform"),
        "task": payload.get("aux_task") or payload.get("task"),
        "provider": payload.get("provider"),
        "model": payload.get("model") or payload.get("response_model"),
        "model_key": model_key(payload.get("model") or payload.get("response_model")),
        "api_mode": payload.get("api_mode"),
        "tok_in": tok_in,
        "tok_out": tok_out,
        "tok_cache_read": int(usage.get("cache_read_tokens") or usage.get("cached_input_tokens")
                              or usage.get("cache_read_input_tokens") or 0),
        "tok_cache_write": int(usage.get("cache_write_tokens") or 0),
        "tok_reasoning": int(usage.get("reasoning_tokens") or 0),
        "tok_total": tok_in + tok_out,
        "duration_ms": payload.get("duration_ms"),
        "ttft_ms": payload.get("ttft_ms"),
        "finish_reason": payload.get("finish_reason"),
        "context_length": payload.get("context_length"),
        "est_cost_usd": payload.get("est_cost_usd"),
        "bill_cost_vnd": payload.get("bill_cost_vnd"),
        "bill_key_id": payload.get("bill_key_id"),
        # Which vilao account was charged. Only a bill row can know that, and only the ingest that fetched
        # the page knows which PAT it asked with -- a hook row must never inherit one from its payload.
        "bill_account": (str(payload.get("bill_account") or "") or None) if source == "bill" else None,
        "bill_request_id": payload.get("bill_request_id"),
        "source": source,
        "day": day_of(ts),
    }


_INSERT_SQL = """INSERT INTO calls (
    ts, profile, session_id, platform, task, provider, model, model_key, api_mode,
    tok_in, tok_out, tok_cache_read, tok_cache_write, tok_reasoning, tok_total,
    duration_ms, ttft_ms, finish_reason, context_length,
    est_cost_usd, bill_cost_vnd, bill_key_id, match_state, bill_request_id, source, day, bill_account
) VALUES (:ts, :profile, :session_id, :platform, :task, :provider, :model, :model_key, :api_mode,
    :tok_in, :tok_out, :tok_cache_read, :tok_cache_write, :tok_reasoning, :tok_total,
    :duration_ms, :ttft_ms, :finish_reason, :context_length,
    :est_cost_usd, :bill_cost_vnd, :bill_key_id, :match_state, :bill_request_id, :source, :day,
    :bill_account)"""


def record_local(*, ts: float, payload: dict[str, Any], est_cost_usd: Optional[float] = None) -> Optional[dict[str, Any]]:
    """Store one call Hermes made, or return None when this exact call is already stored.

    The None path is what keeps a double-fired observer hook (launch-scope manager plus profile-scope
    manager in one multiplex process) from counting the same call twice.
    """
    values = _row_values(ts, {**payload, "est_cost_usd": est_cost_usd}, "hook")
    values["match_state"] = "local_only"
    conn = _connect(store_path())
    try:
        with _tx(conn):
            conn.execute(_INSERT_SQL, values)
            touch_days(conn, [values["day"]])
    except sqlite3.IntegrityError:
        # Only idx_calls_local can reject a hook row (bill ids are NULL here), so this is the
        # already-stored case rather than a real fault.
        return None
    return dict(values)


def record_bill_rows(rows: Iterable[dict[str, Any]]) -> int:
    """Insert vilao charges, skipping ones already ingested. Returns the number newly stored.

    Two fields get backfilled onto a row that is already there: the API key id, because rows stored before
    the key was tracked are otherwise invisible to the per-key filter, and the account id, because every
    charge ingested before wave 2 knows its bill id but not whose wallet it hit. Re-deriving either would
    mean paging the slow usage endpoint for history that is already here.
    """
    incoming = [r for r in rows if r.get("bill_request_id")]
    if not incoming:
        return 0
    conn = _connect(store_path())
    known = {r["bill_request_id"] for r in incoming}
    placeholders = ",".join("?" * len(known))
    touched: set[str] = set()
    with _tx(conn):
        seen = {row["bill_request_id"]: (row["bill_key_id"], row["bill_account"]) for row in conn.execute(
            f"SELECT bill_request_id, bill_key_id, bill_account FROM calls"
            f" WHERE bill_request_id IN ({placeholders})", tuple(known))}
        added = 0
        for raw in incoming:
            if raw["bill_request_id"] in seen:
                have_key, have_account = seen[raw["bill_request_id"]]
                fills = {}
                if not have_key and raw.get("bill_key_id"):
                    fills["bill_key_id"] = raw["bill_key_id"]
                if not have_account and raw.get("bill_account"):
                    fills["bill_account"] = str(raw["bill_account"])
                if fills:
                    conn.execute("UPDATE calls SET %s WHERE bill_request_id=?"
                                 % ", ".join("%s=?" % k for k in fills),
                                 (*fills.values(), raw["bill_request_id"]))
                continue
            values = _row_values(raw["ts"], raw, "bill")
            values["model_key"] = model_key(raw.get("model"))
            values["bill_cost_vnd"] = raw.get("bill_cost_vnd")
            values["bill_account"] = str(raw.get("bill_account") or "") or None
            values["match_state"] = "bill_only"
            values["bill_request_id"] = raw["bill_request_id"]
            values["tok_total"] = raw.get("tok_total") or values["tok_total"]
            conn.execute(_INSERT_SQL, values)
            touched.add(values["day"])
            added += 1
        if touched:
            touch_days(conn, touched)
    return added


def _claimable(conn: sqlite3.Connection, since: float) -> dict[str, tuple[list, list]]:
    """Unclaimed local calls and unclaimed bills, bucketed per model key and sorted by time."""
    buckets: dict[str, dict[str, list]] = {}
    for row in conn.execute(
            "SELECT rowid AS rid, * FROM calls WHERE match_state IN ('local_only','bill_only') AND ts >= ? "
            "ORDER BY model_key, ts", (since,)):
        bucket = buckets.setdefault(row["model_key"], {"local": [], "bill": []})
        bucket["local" if row["match_state"] == "local_only" else "bill"].append(row)
    return buckets


def _drop_replayed(conn: sqlite3.Connection, since: float) -> int:
    """Fold bill rows that re-arrive for an already-paired call back into that call, then drop them.

    Pairing folds a charge into the call row. Rows paired before the call row kept the bill's id have
    no id to be recognised by, so the next walk of the same page re-inserts the charge and the call
    bills twice. Cost is precise to the micro-dong and the pairing window is 90 s, so an identical
    (model, cost, instant) triple is the same charge. Zero-cost duplicates are left alone: they cannot
    distort a sum, and two genuinely free calls in the same minute are plausible.

    The replay is also the only surviving copy of that call's API key when the pairing predates key
    tracking, so its ``bill_key_id`` is handed over before the row goes.

    Pairing deletes the bill row and folds the charge onto the call row, so an account id that is
    not copied here is lost money: most of this store's dong lives on matched rows, and a
    per-account column that only saw the unpaired remainder would understate every account by
    exactly that much.
    """
    conn.execute(
        """UPDATE calls SET bill_key_id = (
               SELECT b.bill_key_id FROM calls b
               WHERE b.match_state = 'bill_only' AND b.bill_key_id IS NOT NULL
                 AND b.model_key = calls.model_key
                 AND b.bill_cost_vnd = calls.bill_cost_vnd
                 AND (b.bill_account IS NULL OR calls.bill_account IS NULL
                      OR b.bill_account = calls.bill_account)
                 AND abs(b.ts - calls.ts) <= ?
               LIMIT 1)
           WHERE match_state = 'matched' AND bill_key_id IS NULL AND ts >= ?""",
        (MATCH_WINDOW_S, since))
    # Account-compatible only: two identical charges from two accounts are two charges. Folding B's into
    # A's call deletes B's money from the ledger (measured: 38,8đ in, 19,4đ kept) — and the invoice is the
    # authority the store exists to mirror.
    cur = conn.execute(
        """DELETE FROM calls WHERE match_state = 'bill_only' AND bill_cost_vnd > 0 AND ts >= ?
           AND EXISTS (SELECT 1 FROM calls m WHERE m.match_state = 'matched'
                       AND m.model_key = calls.model_key
                       AND m.bill_cost_vnd = calls.bill_cost_vnd
                       AND (m.bill_account IS NULL OR calls.bill_account IS NULL
                            OR m.bill_account = calls.bill_account)
                       AND abs(m.ts - calls.ts) <= ?)""", (since, MATCH_WINDOW_S))
    return cur.rowcount if cur.rowcount > 0 else 0


def match_rows(since: Optional[float] = None) -> int:
    """Pair unmatched local calls with unmatched bills inside the pairing window.

    Candidates are generated per model key with a moving time window, then claimed by ascending gap so
    the closest pair wins -- first-come-first-served would let a call 80 s away take a bill that a call
    2 s away was waiting for.

    The default window is ``MATCH_LOOKBACK``, not the whole retention: only rows recorded while the
    hook was live can pair, and rescanning months of pre-install bills on every sync is quadratic
    cost for zero matches. Pass an explicit ``since`` to widen it.
    """
    conn = _connect(store_path())
    window_start = since if since is not None else time.time() - MATCH_LOOKBACK
    pairs: list[tuple[float, int, int]] = []
    with _tx(conn):
        buckets = _claimable(conn, window_start)
        by_rid = {b["rid"]: b for group in buckets.values() for b in group["bill"]}
        for group in buckets.values():
            locals_, bills = group["local"], group["bill"]
            left = 0
            for bill in bills:
                b_ts = float(bill["ts"])
                while left < len(locals_) and float(locals_[left]["ts"]) < b_ts - MATCH_WINDOW_S:
                    left += 1
                for local in locals_[left:]:
                    if float(local["ts"]) > b_ts + MATCH_WINDOW_S:
                        break
                    if _tokens_agree(local, bill):
                        pairs.append((abs(float(local["ts"]) - b_ts), local["rid"], bill["rid"]))
        pairs.sort()
        claimed_local: set[int] = set()
        claimed_bill: set[int] = set()
        matched = 0
        for _gap, local_rid, bill_rid in pairs:
            if local_rid in claimed_local or bill_rid in claimed_bill:
                continue
            claimed_local.add(local_rid)
            claimed_bill.add(bill_rid)
            bill = by_rid[bill_rid]
            # Delete first, then claim the id: copying the bill id onto the call row is what stops a
            # later re-sync from re-ingesting a paired charge as a fresh bill_only row (that doubled
            # every matched call's cost), but the unique index will not tolerate the two rows holding
            # it at the same moment.
            conn.execute("DELETE FROM calls WHERE rowid=?", (bill_rid,))
            conn.execute(
                "UPDATE calls SET match_state='matched', bill_cost_vnd=?, "
                "  bill_key_id=COALESCE(bill_key_id, ?), bill_request_id=?, "
                "  bill_account=COALESCE(bill_account, ?), "
                "  tok_total=COALESCE(tok_total, ?) WHERE rowid=?",
                (bill["bill_cost_vnd"], bill["bill_key_id"], bill["bill_request_id"],
                 bill["bill_account"], bill["tok_total"], local_rid))
            matched += 1
        _drop_replayed(conn, window_start)
        # Every row pairing can have deleted or re-sourced lies inside the window it worked on, and the
        # distinct-day list for a window is a handful of index lookups. Listing the days rather than
        # threading them through the loop is the difference between "correct by construction" and
        # "correct because no future edit forgets one".
        touch_days(conn, [r[0] for r in conn.execute(
            "SELECT DISTINCT day FROM calls WHERE ts >= ?", (window_start,))])
    return matched


def _tokens_agree(local: sqlite3.Row, bill: sqlite3.Row) -> bool:
    """Reject a pairing whose token mass disagrees beyond the tolerance, comparing each side's own units.

    Hermes reports a call as ``input + output``; vilao bills ``input + output + cache read`` (verified on
    the live store: a 3,019/126/107,520-token call arrives locally as 3,145 and on the bill as 110,665).
    Comparing the raw totals therefore rejected 377 of the 386 unpaired rows on this account -- nearly
    every cached call, which are exactly the expensive ones -- so the local side is rebuilt in the
    billing shape before it is compared.
    """
    billed = (int(local["tok_in"] or 0) + int(local["tok_out"] or 0)
              + int(local["tok_cache_read"] or 0)) or local["tok_total"]
    a, b = billed, bill["tok_total"]
    if not a or not b:
        return True
    return abs(float(a) - float(b)) / max(float(a), float(b)) <= TOKEN_TOLERANCE


# The filter value the page uses for "billing rows, profile unknown". A real home can never be named
# "-": profile labels come from a path basename, which cannot be a single dash.
NO_PROFILE = "-"


def _profile_clause(profile: Optional[str]) -> tuple[str, list[Any]]:
    """SQL fragment for a profile filter, with room for the unattributed bucket.

    Billing rows carry no profile, because a charge belongs to the account and to the API key it was
    billed to -- not to whichever home happened to run the ingest. They still have to be reachable from
    the filter, so ``'-'`` selects them instead of selecting nothing.
    """
    if not profile:
        return "", []
    if profile == NO_PROFILE:
        return " AND profile=''", []
    return " AND profile=?", [profile]


def window(since: Optional[float] = None, until: Optional[float] = None,
           days: Optional[int] = None, hours: Optional[float] = None,
           now: Optional[float] = None) -> dict[str, Any]:
    """Một cửa sổ thời gian đã chuẩn hoá, kèm phần phủ của nó.

    ``since``/``until`` là biên thật; ``days``/``hours`` là đường lui cho mọi caller cũ. ``partial`` nói
    cửa sổ có cắt giữa một ngày lịch hay không — một ngày bị cắt mà báo tổng cả ngày là sai số không nhìn
    thấy, còn một ngày trọn vẹn bị gắn nhãn "một phần" thì người đọc bỏ qua cảnh báo thật.
    """
    end = float(until if until is not None else (now if now is not None else time.time()))
    if since is not None:
        start = float(since)
    elif hours is not None:
        start = end - float(hours) * 3600.0
    else:
        start = end - max(1, int(days or 30)) * 86400.0
    start = max(start, end - RETENTION_DAYS * 86400.0)
    if start >= end:
        start = end - 60.0

    def midnight(ts: float) -> float:
        lt = time.localtime(ts)
        return time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1))

    first, last = midnight(start), midnight(end)
    return {"since": start, "until": end, "hours": round((end - start) / 3600.0, 2),
            "partial": {"from": start > first + 0.5, "to": end < last + 86399.5},
            "days_covered": int(round((last - first) / 86400.0)) + 1}


def _filter_sql(*, provider: Optional[str] = None, model: Optional[str] = None,
                since: Optional[float] = None, until: Optional[float] = None, main_only: bool = False,
                key_id: Optional[str] = None, billed_only: bool = False,
                outcome: Optional[str] = None, min_dong: Optional[float] = None,
                profile: Optional[str] = None, source: Optional[str] = None,
                day: Optional[str] = None, account: Optional[str] = None) -> tuple[str, list[Any]]:
    """The one WHERE clause the row page and its count share, so a pager can never disagree with a list."""
    sql, args = " WHERE 1=1", []
    clause, extra = _profile_clause(profile)
    sql += clause
    args += extra
    acc, acc_args = _account_clause(account)
    sql += acc
    args += acc_args
    if source:
        sql += " AND source=?"
        args.append(source)
    if day:
        # Clicking a square in the year grid asks for that calendar day; the bucket is stored, so this
        # is an index seek rather than the date(ts,...) scan that used to cost 75 ms per call.
        sql += " AND day=?"
        args.append(day)
    if provider:
        sql += " AND provider=?"
        args.append(provider)
    if model:
        sql += " AND model_key=?"
        args.append(model_key(model))
    if since:
        sql += " AND ts >= ?"
        args.append(float(since))
    if until:
        # Half-open upper bound: a call at exactly `until` belongs to the next window, so two adjacent
        # windows can never both contain the same row (which would make a delta count it twice).
        sql += " AND ts < ?"
        args.append(float(until))
    if main_only:
        sql += " AND task IS NULL"
    if key_id:
        sql += " AND bill_key_id=?"
        args.append(key_id)
    if billed_only:
        sql += " AND bill_cost_vnd IS NOT NULL"
    if min_dong:
        sql += " AND COALESCE(bill_cost_vnd, 0) >= ?"
        args.append(float(min_dong))
    # vilao marks a failed call with success=false, which to_row folds into finish_reason.
    if outcome == "error":
        sql += " AND finish_reason='error'"
    elif outcome == "ok":
        sql += " AND COALESCE(finish_reason, '') <> 'error'"
    return sql, args


def recent(limit: int = 200, offset: int = 0, provider: Optional[str] = None,
           model: Optional[str] = None, since: Optional[float] = None,
           until: Optional[float] = None,
           main_only: bool = False, key_id: Optional[str] = None,
           billed_only: bool = False, outcome: Optional[str] = None,
           min_dong: Optional[float] = None, profile: Optional[str] = None,
           source: Optional[str] = None, day: Optional[str] = None,
           account: Optional[str] = None) -> list[dict[str, Any]]:
    sql, args = _filter_sql(provider=provider, model=model, since=since, until=until,
                            main_only=main_only, key_id=key_id, billed_only=billed_only,
                            outcome=outcome, min_dong=min_dong, profile=profile, source=source,
                            day=day, account=account)
    sql = "SELECT * FROM calls" + sql + " ORDER BY ts DESC LIMIT ? OFFSET ?"
    args = args + [max(1, min(int(limit), 500)), max(0, int(offset))]
    return [dict(r) for r in _connect(store_path()).execute(sql, args)]


def recent_count(provider: Optional[str] = None, model: Optional[str] = None,
                 since: Optional[float] = None, until: Optional[float] = None,
                 main_only: bool = False,
                 key_id: Optional[str] = None, billed_only: bool = False,
                 outcome: Optional[str] = None, min_dong: Optional[float] = None,
                 profile: Optional[str] = None, source: Optional[str] = None,
                 day: Optional[str] = None, account: Optional[str] = None) -> int:
    """How many rows the same filter matches -- what a pager needs to know it can go further."""
    sql, args = _filter_sql(provider=provider, model=model, since=since, until=until,
                            main_only=main_only, key_id=key_id, billed_only=billed_only,
                            outcome=outcome, min_dong=min_dong, profile=profile, source=source,
                            day=day, account=account)
    row = _connect(store_path()).execute("SELECT COUNT(*) FROM calls" + sql, args).fetchone()
    return int(row[0] or 0)


def dong_since(seconds: float, account: Optional[str] = None) -> float:
    """Real dong billed over the last ``seconds`` -- the window the Wallet tab headlines."""
    acc, acc_args = _account_clause(account)
    row = _connect(store_path()).execute(
        "SELECT COALESCE(SUM(bill_cost_vnd), 0) AS d FROM calls WHERE ts >= ?" + acc,
        (time.time() - max(1.0, float(seconds)), *acc_args)).fetchone()
    return round(float(row["d"] or 0), 4)


def dong_by_key_since(seconds: float, account: Optional[str] = None) -> dict[str, float]:
    """The same window split by API key; rows whose key is unknown are left out rather than guessed."""
    acc, acc_args = _account_clause(account)
    rows = _connect(store_path()).execute(
        "SELECT bill_key_id AS k, COALESCE(SUM(bill_cost_vnd), 0) AS d FROM calls "
        "WHERE ts >= ? AND bill_key_id IS NOT NULL" + acc + " GROUP BY k",
        (time.time() - max(1.0, float(seconds)), *acc_args)).fetchall()
    return {r["k"]: round(float(r["d"] or 0), 4) for r in rows}


ROLLUP_REMARK_KEYS = ("đắt bất thường", "im lặng", "sắp cạn", "chiếm >60%")
SILENT_DAYS = 7
TOP_KEY_SHARE = 0.6
ROLLUP_MIN_TOKENS = 100000
_PRICEY = "đắt bất thường: {:.0f}đ/1M ≥ 2× trung vị {:.0f}đ/1M"
_SILENT = "im lặng {} ngày (ngưỡng {})"
_DOMINANT = "chiếm >{}%: key {} = {}%"
_RUNS_OUT = "sắp cạn: còn ~{} ngày ở tốc độ 30 ngày gần nhất"


def median_per_m(rows: list) -> Optional[float]:
    """Trung vị đ/1M của những account thực sự có token, để lời so sánh dùng cùng một loại số."""
    priced = sorted(r["per_m"] for r in rows if r["per_m"])
    if not priced:
        return None
    mid = len(priced) // 2
    if len(priced) % 2:
        return priced[mid]
    return round((priced[mid - 1] + priced[mid]) / 2.0, 2)


def account_rollup(days: int = 30, balances: Optional[dict] = None) -> list:
    """Per-account totals for the Accounts tab, with the remarks spelled out as rules.

    Money is summed over BOTH feeds, keyed by ``bill_account``: pairing deletes the bill row and folds the
    charge onto the call row, so reading only ``source='bill'`` would show the unpaired remainder and hide
    every matched call. Rows no PAT claimed -- all of the history ingested before wave 2 -- land in
    ``unknown`` rather than vanishing, and ``share_pct`` still adds up to 100.

    It never touches the network: the wallet figure arrives in ``balances``, prepared by the route. A
    missing balance gives ``runs_out_in_days = None`` so the page drops the line, instead of printing
    "0 ngày", which would read as "about to run out" about something never measured.
    """
    span = max(1, min(int(days), RETENTION_DAYS))
    since = time.time() - span * 86400.0
    conn = _connect(store_path())
    where = " WHERE ts >= ? AND (bill_cost_vnd IS NOT NULL OR source = 'bill')"
    bucket = lambda r: str(r["a"] or "") or "unknown"

    agg = {}
    for r in conn.execute(
            "SELECT COALESCE(bill_account, '') AS a, COUNT(*) AS rows_n,"
            " COALESCE(SUM(bill_cost_vnd), 0) AS dong, COALESCE(SUM(tok_total), 0) AS tok,"
            " MAX(ts) AS last_ts FROM calls" + where + " GROUP BY a", (since,)):
        key = bucket(r)
        agg[key] = {"account": key, "name": None, "rows": int(r["rows_n"] or 0),
                    "dong": round(float(r["dong"] or 0), 2), "tokens": int(r["tok"] or 0),
                    "last_ts": float(r["last_ts"] or 0), "dong_7d": 0.0, "dong_30d": 0.0,
                    "keys": {}, "models": set()}

    day7, day30 = day_of(time.time() - 7 * 86400), day_of(time.time() - 30 * 86400)
    for r in conn.execute(
            "SELECT COALESCE(bill_account, '') AS a, day, COALESCE(SUM(bill_cost_vnd), 0) AS dong"
            " FROM calls" + where + " GROUP BY a, day", (since,)):
        slot = agg.get(bucket(r))
        if not slot:
            continue
        if str(r["day"]) >= day30:
            slot["dong_30d"] = round(slot["dong_30d"] + float(r["dong"] or 0), 2)
        if str(r["day"]) >= day7:
            slot["dong_7d"] = round(slot["dong_7d"] + float(r["dong"] or 0), 2)

    for r in conn.execute(
            "SELECT COALESCE(bill_account, '') AS a, bill_key_id AS k,"
            " COALESCE(SUM(bill_cost_vnd), 0) AS dong FROM calls" + where +
            " AND bill_key_id IS NOT NULL GROUP BY a, k", (since,)):
        slot = agg.get(bucket(r))
        if slot:
            slot["keys"][str(r["k"])] = round(float(r["dong"] or 0), 2)
    for r in conn.execute(
            "SELECT DISTINCT COALESCE(bill_account, '') AS a, model_key FROM calls" + where +
            " AND model_key IS NOT NULL", (since,)):
        slot = agg.get(bucket(r))
        if slot:
            slot["models"].add(str(r["model_key"]))

    rows = []
    for acc, slot in agg.items():
        dong, tok = slot["dong"], slot["tokens"]
        keys = slot["keys"]
        top = max(keys.items(), key=lambda kv: kv[1]) if keys else None
        burn = round(slot["dong_30d"] / 30.0, 2)
        raw_bal = (balances or {}).get(acc)
        try:
            balance = float(raw_bal) if raw_bal is not None else None
        except (TypeError, ValueError):
            balance = None
        rows.append({
            "account": acc, "name": slot["name"], "rows": slot["rows"], "dong": dong,
            "dong_7d": slot["dong_7d"], "dong_30d": slot["dong_30d"], "tokens": tok,
            "per_m": round(dong / tok * 1e6, 2) if tok > 0 else None,
            "keys": len(keys),
            "key_names": [k for k, _v in sorted(keys.items(), key=lambda kv: -kv[1])[:5]],
            "top_key": ({"key": top[0], "dong": top[1],
                         "share": round(top[1] / dong, 3) if dong else 0.0} if top else None),
            "models_only": sorted(slot["models"])[:8], "model_count": len(slot["models"]),
            "last_ts": slot["last_ts"],
            "quiet_days": (int(max(0.0, (time.time() - slot["last_ts"]) / 86400.0))
                           if slot["last_ts"] else None),
            "burn_per_day": burn, "balance": balance,
            "runs_out_in_days": round(balance / burn, 1) if balance is not None and burn > 0 else None,
            "share_pct": 0.0, "remarks": []})

    total = round(sum(r["dong"] for r in rows), 2)
    for r in rows:
        r["share_pct"] = round(100.0 * r["dong"] / total, 1) if total else 0.0

    # "chỉ tài khoản này dùng model đó" phải là phát biểu đúng: loại model nào bucket khác cũng chạm.
    counted = {}
    for r in rows:
        for model in r["models_only"]:
            counted[model] = counted.get(model, 0) + 1
    if len(rows) > 1:
        for r in rows:
            r["models_only"] = [m for m in r["models_only"] if counted.get(m) == 1][:8]

    median = median_per_m(rows)
    for r in rows:
        if median and r["per_m"] and r["tokens"] >= ROLLUP_MIN_TOKENS and r["per_m"] >= 2 * median:
            r["remarks"].append(_PRICEY.format(r["per_m"], median))
        if r["quiet_days"] is not None and r["quiet_days"] >= SILENT_DAYS:
            r["remarks"].append(_SILENT.format(r["quiet_days"], SILENT_DAYS))
        if r["top_key"] and r["top_key"]["share"] > TOP_KEY_SHARE:
            r["remarks"].append(_DOMINANT.format(int(TOP_KEY_SHARE * 100), r["top_key"]["key"],
                                                 int(round(100.0 * r["top_key"]["share"]))))
        if r["runs_out_in_days"] is not None:
            r["remarks"].append(_RUNS_OUT.format(r["runs_out_in_days"]))
    rows.sort(key=lambda r: -r["dong"])
    return rows


def dong_by_account(seconds: float) -> dict[str, float]:
    """The same window split by the vilao account that was charged; untagged rows answer as ``unknown``.

    ``unknown`` is a bucket, not a discard: every charge ingested before wave 2 carries a bill id but no
    account, and dropping those rows would make the per-account column disagree with the wallet. It shrinks
    on its own as ``record_bill_rows`` backfills the id onto rows it re-sees. Sums across both feeds,
    because pairing deletes the bill row, so a charge lives on exactly one of them.
    """
    rows = _connect(store_path()).execute(
        "SELECT COALESCE(bill_account, '') AS a, COALESCE(SUM(bill_cost_vnd), 0) AS d FROM calls "
        "WHERE ts >= ? GROUP BY a", (time.time() - max(1.0, float(seconds)),)).fetchall()
    return {(r["a"] or "unknown"): round(float(r["d"] or 0), 4) for r in rows}



def _day_start(days: int) -> str:
    """The first day a ``days``-wide window includes, as a ``day`` string."""
    return day_of(time.time() - max(1, min(int(days), RETENTION_DAYS)) * 86400)


def matrix(days: int = 30, profile: Optional[str] = None,
           account: Optional[str] = None, since: Optional[float] = None,
           until: Optional[float] = None) -> list[dict[str, Any]]:
    """Day x model totals, read from the rollup instead of the 42k-row call table.

    The old version grouped ``calls`` on every request -- 75 ms measured -- which is why a memo had to be
    bolted over it. day_model_stats holds one row per (day, home, feed, account, model), so this reads a
    few hundred, and the account filter is a column on the rollup rather than a second pass over calls.

    A ``since``/``until`` window reads ``calls`` instead: the rollup is keyed by calendar day and cannot
    answer "from 09:30" without over-reporting the edge days.
    """
    clause, extra = _profile_clause(profile)
    if since or until:
        acc, acc_args = _account_clause(account, "bill_account")
        sql = """
            SELECT day, model_key, COUNT(*) AS calls, SUM(COALESCE(tok_total, 0)) AS tokens,
                   SUM(COALESCE(bill_cost_vnd, 0)) AS dong, SUM(COALESCE(est_cost_usd, 0)) AS usd
            FROM calls WHERE ts >= ? AND ts < ?""" + clause + acc + \
            " GROUP BY day, model_key ORDER BY day, dong DESC"
        args = [float(since if since is not None else 0),
                float(until if until is not None else time.time())]
        rows = _connect(store_path()).execute(sql, args + extra + acc_args).fetchall()
        return [dict(r) for r in rows]
    acc, acc_args = _account_clause(account, "account")
    clause += acc
    extra += acc_args
    sql = """
        SELECT day, model_key, SUM(calls) AS calls, SUM(tokens) AS tokens,
               SUM(dong) AS dong, SUM(usd) AS usd
        FROM day_model_stats WHERE day >= ?""" + clause + \
        " GROUP BY day, model_key ORDER BY day, dong DESC"
    rows = _connect(store_path()).execute(sql, [_day_start(days)] + extra).fetchall()
    return [dict(r) for r in rows]


def daily(days: int = 30, profile: Optional[str] = None,
          source: Optional[str] = None, account: Optional[str] = None,
          since: Optional[float] = None, until: Optional[float] = None) -> list[dict[str, Any]]:
    """Per-day totals, optionally restricted to one feed (the Hermes log or the vilao bill).

    ``avg_ms`` is stored sum over stored count, never an average of averages -- weighting a 3-call day
    like a 900-call one is the mistake a rollup makes easy and a reader makes invisible.

    ``account`` is the one filter ``day_stats`` cannot serve: the day rollup deliberately carries no
    account dimension, because it would multiply every row by the number of accounts for a table the
    status bar reads every five seconds. A filtered day view therefore reads the call rows, where
    ``idx_calls_day`` and ``idx_calls_account_ts`` keep it an index walk rather than a scan.
    """
    clause, extra = _profile_clause(profile)
    if source:
        clause += " AND source=?"
        extra.append(source)
    if since or until:
        # Exact window: the rollups are keyed by calendar day, so an edge day would otherwise be counted
        # whole. Reads the call rows -- the same trade the account branch below already makes.
        acc, acc_args = _account_clause(account, "bill_account")
        bounds = " AND ts >= ? AND ts < ?"
        bound_args = [float(since if since is not None else 0),
                      float(until if until is not None else time.time())]
        sql = """
            SELECT day, COUNT(*) AS calls, SUM(COALESCE(tok_total, 0)) AS tokens,
                   SUM(COALESCE(bill_cost_vnd, 0)) AS dong, SUM(COALESCE(est_cost_usd, 0)) AS usd,
                   CASE WHEN COUNT(duration_ms) > 0 THEN SUM(COALESCE(duration_ms, 0)) / COUNT(duration_ms)
                        ELSE NULL END AS avg_ms,
                   SUM(COALESCE(tok_cache_read, 0)) AS tok_cache_read, SUM(COALESCE(tok_in, 0)) AS tok_in,
                   SUM(COALESCE(tok_out, 0)) AS tok_out, SUM(COALESCE(tok_reasoning, 0)) AS tok_reasoning
            FROM calls WHERE 1=1""" + bounds + clause + acc + " GROUP BY day ORDER BY day"
        rows = _connect(store_path()).execute(sql, bound_args + extra + acc_args).fetchall()
        return [dict(r) for r in rows]
    if account:
        acc, acc_args = _account_clause(account, "bill_account")
        sql = """
            SELECT day, COUNT(*) AS calls, SUM(COALESCE(tok_total, 0)) AS tokens,
                   SUM(COALESCE(bill_cost_vnd, 0)) AS dong, SUM(COALESCE(est_cost_usd, 0)) AS usd,
                   CASE WHEN COUNT(duration_ms) > 0 THEN SUM(COALESCE(duration_ms, 0)) / COUNT(duration_ms)
                        ELSE NULL END AS avg_ms,
                   SUM(COALESCE(tok_cache_read, 0)) AS tok_cache_read, SUM(COALESCE(tok_in, 0)) AS tok_in,
                   SUM(COALESCE(tok_out, 0)) AS tok_out, SUM(COALESCE(tok_reasoning, 0)) AS tok_reasoning
            FROM calls WHERE day >= ?""" + clause + acc + " GROUP BY day ORDER BY day"
        rows = _connect(store_path()).execute(sql, [_day_start(days)] + extra + acc_args).fetchall()
        return [dict(r) for r in rows]
    sql = """
        SELECT day, SUM(calls) AS calls, SUM(tokens) AS tokens, SUM(dong) AS dong, SUM(usd) AS usd,
               CASE WHEN SUM(ms_n) > 0 THEN SUM(ms_sum) / SUM(ms_n) ELSE NULL END AS avg_ms,
               SUM(tok_cache) AS tok_cache_read, SUM(tok_in) AS tok_in, SUM(tok_out) AS tok_out,
               SUM(tok_reasoning) AS tok_reasoning
        FROM day_stats WHERE day >= ?""" + clause + " GROUP BY day ORDER BY day"
    rows = _connect(store_path()).execute(sql, [_day_start(days)] + extra).fetchall()
    return [dict(r) for r in rows]



def match_states() -> dict[str, int]:
    """How many rows sit in each pairing state -- the store's own honesty report.

    A page that shows dong totals without this cannot say how much of the bill it has actually managed to
    attach to a call of its own. Counted per day into the rollup, because GROUP BY over 42k rows on every
    /summary was the last read that still walked the whole call table.
    """
    rows = _connect(store_path()).execute(
        "SELECT SUM(matched), SUM(local_only), SUM(bill_only) FROM day_stats").fetchone()
    return {"matched": int(rows[0] or 0), "local_only": int(rows[1] or 0),
            "bill_only": int(rows[2] or 0)}


ROLLUP_COLUMNS = {
    "day_stats": ("matched", "local_only", "bill_only"),
    "day_model_stats": (),
}


def _rollup_shape(conn: sqlite3.Connection) -> bool:
    """Is the model rollup already shaped like the current _SCHEMA?

    A missing ``source`` column cannot be ALTERed into usefulness: the primary key would still be
    (day, profile, model_key), so a model billed on both feeds would collide on one row. Same for
    ``account`` -- two vilao accounts touching one model in one day would collapse onto one row and the
    per-account column would silently show only the first. The rollups are derived data, so the
    old-shaped table is dropped and rebuilt instead of carried forward.
    """
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='day_model_stats'").fetchone():
        return True
    have = {row[1] for row in conn.execute("PRAGMA table_info(day_model_stats)")}
    return {"source", "account"} <= have


def _account_clause(account: Optional[str], column: str = "bill_account") -> tuple:
    """`None` = mọi tài khoản; `'unknown'` = những dòng chưa từng biết PAT nào sinh ra nó.

    Bucket vô danh phải CHỌN được, nếu không bộ lọc tài khoản làm tổng tiền nhỏ hơn tổng thật một cách im
    lặng -- và `calls.bill_account` là NULL với 52k dòng cũ trong khi rollup lưu `''` cho cùng ý nghĩa,
    nên một cột được đọc ở hai chỗ phải khớp cả hai cách viết. `column` chỉ đến từ code này, không từ input.
    """
    if not account:
        return "", []
    if str(account) == "unknown":
        return " AND COALESCE(%s, '') = ''" % column, []
    return " AND %s = ?" % column, [str(account)]


def migrate_account_column(conn: sqlite3.Connection) -> dict[str, Any]:
    """Add the account dimension and report the invariants, so a migration can be ASSERTED not trusted.

    The schema work itself happens at boot (``_rollup_shape`` -> ``_drop_rollups`` -> rebuild), which is
    the path already proven on the ``source`` split; this function is the one call that measures rows and
    dong before and after and says whether anything moved. A migration that loses a row or a dong is a bug,
    not "the data changed" -- the bill rows are the only record of what was really spent.
    """
    before_rows = int(conn.execute("SELECT COUNT(*) FROM calls").fetchone()[0])
    before_dong = float(conn.execute("SELECT COALESCE(SUM(bill_cost_vnd),0) FROM calls").fetchone()[0] or 0)
    added = get_meta("account_column_migrated") != "1"
    if added:
        set_meta("account_column_migrated", "1")
    rebuilt = bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='day_model_stats'"
                                " AND sql LIKE '%account%'").fetchone())
    after_rows = int(conn.execute("SELECT COUNT(*) FROM calls").fetchone()[0])
    after_dong = float(conn.execute("SELECT COALESCE(SUM(bill_cost_vnd),0) FROM calls").fetchone()[0] or 0)
    return {"added": added, "rows_before": before_rows, "rows_after": after_rows,
            "dong_before": round(before_dong, 2), "dong_after": round(after_dong, 2),
            "rollup_rebuilt": rebuilt}


def _drop_rollups(conn: sqlite3.Connection) -> None:
    conn.execute("DROP TABLE IF EXISTS day_model_stats")
    conn.execute("DROP TABLE IF EXISTS day_stats")


def _ensure_rollup_columns(conn: sqlite3.Connection) -> None:
    """Add counters to a rollup table an earlier build of this feature already created.

    Same failure mode as an index over a column _ensure_columns has not added yet: CREATE TABLE IF NOT
    EXISTS no-ops on the old shape, and the new INSERT then names columns that are not there.
    """
    for table, columns in ROLLUP_COLUMNS.items():
        if not columns:
            continue
        have = {row[1] for row in conn.execute("PRAGMA table_info(%s)" % table)}
        if not have:
            continue
        for column in columns:
            if column not in have:
                conn.execute("ALTER TABLE %s ADD COLUMN %s INTEGER NOT NULL DEFAULT 0"
                             % (table, column))


CATALOG_RETENTION_DAYS = 120


def _net_price(row: dict[str, Any], base: str, promo: Optional[str] = None) -> Optional[float]:
    """The price the invoice will use: the promo figure while a promo is on, the list price otherwise."""
    off = float(row.get("promo_off") or 0)
    if off > 0 and promo:
        value = row.get(promo)
        if value is not None:
            return float(value)
    value = row.get(base)
    return None if value is None else float(value)


def record_catalog(rows: list[dict[str, Any]]) -> int:
    """Store today's snapshot of the catalogue prices the page just read.

    Called from the read path on purpose: the catalogue is fetched at most four times a day and the only
    moment its prices are known is the moment they arrive. Writing here is what lets the page answer
    "did this get cheaper" instead of only "what does it cost right now".
    """
    if not rows:
        return 0
    day = day_of(time.time())
    conn = _connect(store_path())
    stored = 0
    with _tx(conn):
        for r in rows:
            key = r.get("key")
            if not key:
                continue
            context = r.get("context")
            conn.execute(
                "INSERT INTO catalog_prices (day, key, model_key, provider, price_in, price_out,"
                " cache_read, context, floor) VALUES (?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(day, key) DO UPDATE SET model_key=excluded.model_key,"
                " provider=excluded.provider, price_in=excluded.price_in,"
                " price_out=excluded.price_out, cache_read=excluded.cache_read,"
                " context=excluded.context, floor=excluded.floor",
                (day, str(key), model_key(r.get("id")), str(r.get("provider") or ""),
                 _net_price(r, "in", "promo_in"), _net_price(r, "out", "promo_out"),
                 _net_price(r, "cache_read"), None if context is None else int(context),
                 None if r.get("floor") is None else float(r["floor"])))
            stored += 1
    return stored


def prune_catalog(conn: sqlite3.Connection) -> int:
    """Drop price history older than the watch needs. The call rows keep their own retention."""
    cutoff = time.strftime("%Y-%m-%d", time.localtime(
        time.time() - CATALOG_RETENTION_DAYS * 86400))
    cur = conn.execute("DELETE FROM catalog_prices WHERE day < ?", (cutoff,))
    return cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0


def catalog_changes() -> dict[str, Any]:
    """What moved between the two most recent catalogue snapshots.

    A field-by-field diff of the same offer key, not a fuzzy match on the model name: the same model is
    sold by many providers and each offer is priced on its own. An offer that appears or disappears is
    reported as such -- a delisted offer is the more expensive answer of the two.
    """
    conn = _connect(store_path())
    days = [r[0] for r in conn.execute(
        "SELECT DISTINCT day FROM catalog_prices ORDER BY day DESC LIMIT 2")]
    out = {"days": days, "rows": [], "count": 0}
    if len(days) < 2:
        return out
    newer, older = days[0], days[1]
    prev = {r["key"]: r for r in conn.execute(
        "SELECT key, model_key, provider, price_in, price_out, cache_read, floor FROM catalog_prices"
        " WHERE day=?", (older,))}
    seen = set()
    fields = (("price_in", "vào"), ("price_out", "ra"), ("cache_read", "cache"))
    for r in conn.execute(
            "SELECT key, model_key, provider, price_in, price_out, cache_read, floor FROM catalog_prices"
            " WHERE day=?", (newer,)):
        seen.add(r["key"])
        before = prev.get(r["key"])
        if before is None:
            out["rows"].append({"key": r["key"], "model_key": r["model_key"],
                                 "provider": r["provider"], "kind": "new", "field": "",
                                 "from": None, "to": None, "pct": None})
            continue
        for name, label in fields:
            a, b = before[name], r[name]
            if a is None or b is None or abs(float(a) - float(b)) < 1e-12:
                continue
            out["rows"].append({"key": r["key"], "model_key": r["model_key"],
                                "provider": r["provider"], "kind": "price", "field": label,
                                "from": float(a), "to": float(b),
                                "pct": (float(b) - float(a)) / float(a) * 100.0 if a else None})
        if (before["floor"]) is not None and (r["floor"]) is not None \
                and abs(float(before["floor"]) - float(r["floor"])) > 1e-12:
            a, b = float(before["floor"]), float(r["floor"])
            out["rows"].append({"key": r["key"], "model_key": r["model_key"],
                                "provider": r["provider"], "kind": "price", "field": "sàn",
                                "from": a, "to": b, "pct": (b - a) / a * 100.0 if a else None})
    for key, before in prev.items():
        if key not in seen:
            out["rows"].append({"key": key, "model_key": before["model_key"],
                                "provider": before["provider"], "kind": "gone", "field": "",
                                "from": before["price_in"], "to": None, "pct": None})
    out["count"] = len(out["rows"])
    return out


def summary(days: int = 30, profile: Optional[str] = None,
            account: Optional[str] = None, since: Optional[float] = None,
            until: Optional[float] = None) -> dict[str, Any]:
    """The headline block. With ``account`` set, every number in it comes from the filtered call rows --
    including ``counts``, because reporting the store-wide pairing state beside one account's money would
    be a number that quietly belongs to somebody else."""
    span = max(1, min(int(days), RETENTION_DAYS))
    rows = daily(span, profile, account=account, since=since, until=until)
    dong = sum(float(r["dong"] or 0) for r in rows)
    usd = sum(float(r["usd"] or 0) for r in rows)
    if account:
        clause, extra = _profile_clause(profile)
        acc, acc_args = _account_clause(account, "bill_account")
        counts = {name: 0 for name in ("matched", "local_only", "bill_only")}
        for state, n in _connect(store_path()).execute(
                "SELECT match_state, COUNT(*) FROM calls WHERE 1=1" + clause + acc + " GROUP BY 1",
                extra + acc_args):
            if state in counts:
                counts[state] = int(n or 0)
    else:
        counts = match_states()
    tokens = {k: round(sum(float(r[k] or 0) for r in rows))
              for k in ("tokens", "tok_in", "tok_out", "tok_cache_read", "tok_reasoning")}
    recent_days = [r for r in rows if float(r["dong"] or 0) > 0][-7:]
    burn = (sum(float(r["dong"]) for r in recent_days) / len(recent_days)) if recent_days else 0.0
    out = {
        "days": span,
        "calls": sum(int(r["calls"]) for r in rows),
        "dong": round(dong, 2),
        "usd_estimated": round(usd, 6),
        "dong_per_day": round(burn, 2),
        "tokens": int(tokens["tokens"]), "token_parts": tokens,
        "days_by_date": rows,
        "counts": counts,
    }
    if since or until:
        out["window"] = window(since=since, until=until, days=span)
    return out



def accounts_seen() -> list[dict[str, Any]]:
    """Which vilao accounts the store actually holds charges for, with row counts and money.

    So the Accounts tab can name `unknown` and its size instead of dropping 52k pre-wave-2 rows off the
    bottom of a per-account list -- a missing row is invisible, a labelled bucket is at least arguable.
    """
    rows = _connect(store_path()).execute(
        "SELECT COALESCE(bill_account, '') AS a, COUNT(*) AS n,"
        " ROUND(SUM(COALESCE(bill_cost_vnd, 0)), 2) AS dong, MAX(ts) AS last_ts"
        " FROM calls WHERE source = 'bill' GROUP BY a ORDER BY dong DESC").fetchall()
    return [{"account": (r["a"] or "unknown"), "rows": int(r["n"] or 0),
             "dong": float(r["dong"] or 0), "last_ts": r["last_ts"]} for r in rows]


def bill_span(account: Optional[str] = None) -> dict[str, Any]:
    """What the store actually holds of the account's billing history.

    The calendar has to say which months it can fill: a blank square means either the account did not
    spend that day or the walk never reached it, and only this span tells the two apart. Days come from
    the rollup, where counting them is an index walk; the endpoints come from calls, where MIN/MAX ts are
    answered straight from the index.
    """
    conn = _connect(store_path())
    acc, acc_args = _account_clause(account)
    edges = conn.execute(
        "SELECT MIN(ts), MAX(ts), COUNT(*) FROM calls WHERE bill_cost_vnd IS NOT NULL" + acc,
        acc_args).fetchone()
    if account:
        days = conn.execute(
            "SELECT COUNT(DISTINCT day) FROM calls WHERE bill_cost_vnd IS NOT NULL" + acc,
            acc_args).fetchone()[0]
    else:
        days = conn.execute("SELECT COUNT(DISTINCT day) FROM day_stats WHERE dong > 0").fetchone()[0]
    return {"first_ts": edges[0], "last_ts": edges[1],
            "rows": int(edges[2] or 0), "days": int(days or 0)}



# A ceiling counts every token the provider charges against the window: uncached input, output, cache
# reads and cache writes. `tok_total` is in+out only; a cached prompt repeats its prefix on every call,
# and that prefix is exactly what a rate limit counts. Reasoning is NOT added separately: the chat,
# Anthropic and Codex wire shapes already include it in completion_tokens, so adding the column again
# would inflate the meter by the whole thinking budget.
TOKEN_BILLED_SQL = ("COALESCE(tok_in, 0) + COALESCE(tok_out, 0) + "
                    "COALESCE(tok_cache_read, 0) + COALESCE(tok_cache_write, 0)")


def rate_window(hours: float = 24.0, profile: Optional[str] = None,
              provider: Optional[str] = None, key_id: Optional[str] = None) -> dict[str, Any]:
    """Self-measured request rate: per-minute buckets over a window, plus the peaks.

    NVIDIA, OpenCode Zen and Kilo publish request limits but expose no usage API and send no
    ``x-ratelimit-*`` headers, so the call log is the only signal that exists. Peaks are computed from
    the buckets rather than from a single clock minute: a free tier's limit is a sliding window, and the
    worst rolling hour is what actually predicts a 429.
    """
    span = max(60.0, float(hours) * 3600.0)
    since = time.time() - span
    sql = ("SELECT CAST(ts / 60 AS INTEGER) * 60 AS minute, COUNT(*) AS calls, "
           "SUM(%s) AS tokens, SUM(COALESCE(bill_cost_vnd, 0)) AS dong, "
           "SUM(COALESCE(est_cost_usd, 0)) AS usd FROM calls WHERE ts >= ?" % TOKEN_BILLED_SQL)
    args: list[Any] = [since]
    clause, extra = _profile_clause(profile)
    sql += clause
    args += extra
    if provider:
        sql += " AND provider=?"
        args.append(provider)
    if key_id:
        sql += " AND bill_key_id=?"
        args.append(key_id)
    sql += " GROUP BY minute ORDER BY minute"
    rows = [dict(r) for r in _connect(store_path()).execute(sql, args)]
    peaks = _peaks(rows, since)
    counts = [int(r["calls"] or 0) for r in rows]
    now_minute = int(time.time() // 60)
    return {
        "hours": span / 3600.0,
        "minutes": [{"minute": int(r["minute"]), "calls": int(r["calls"] or 0),
                     "tokens": int(r["tokens"] or 0), "dong": round(float(r["dong"] or 0), 4),
                     "usd": round(float(r["usd"] or 0), 8)}
                    for r in rows],
        "rpm_now": counts[-1] if rows and int(rows[-1]["minute"]) == now_minute else 0,
        "tokens_now": int(rows[-1]["tokens"] or 0) if rows and int(rows[-1]["minute"]) == now_minute else 0,
        "peak_rpm": peaks["rpm"],
        "peak_rph": peaks["rph"],
        "peak_tpm": peaks["tpm"],
        "peak_tph": peaks["tph"],
        "peak_tpd": peaks["tpd"],
        "calls": sum(counts),
        "tokens": sum(int(r["tokens"] or 0) for r in rows),
        "dong": round(sum(float(r["dong"] or 0) for r in rows), 4),
        "usd": round(sum(float(r["usd"] or 0) for r in rows), 8),
    }


CEILING_METRICS = ("rpm", "rph", "tpm", "tph", "tpd")
# rpm/tpm are the busiest single minute; rph/tph are the worst rolling 60 minutes, tpd the
# worst rolling 1440. Requests (rpm, rph) and tokens (tpm, tph, tpd) are separate series.
_METRIC_SPAN = {"rpm": 1, "rph": 60, "tpm": 1, "tph": 60, "tpd": 1440}
_METRIC_UNIT = {"rpm": "requests/phút", "rph": "requests/giờ", "tpm": "token/phút",
                "tph": "token/giờ", "tpd": "token/ngày"}


def _peaks(rows: list, since: float) -> dict[str, int]:
    """Bốn đỉnh cửa sổ, tính từ các bucket phút đã được đặt lên lưới thật.

    Lưới phải dày: SQL chỉ trả về những phút CÓ lưu lượng, nên cộng 60 *phần tử* thay vì 60 *phút* sẽ
    gom cả một lượt gọi nhiều giờ trước vào "giờ đắt nhất". Đo trên store thật của máy này (52.769 dòng,
    49 bucket có mặt trong 24 h): cách cũ báo đỉnh giờ 216 trong khi cửa sổ 60 phút đắt nhất thật là 142,
    tức +52% — và một đỉnh cao hơn thật thì khiến trần người dùng nhập trông như còn xa.
    """
    grid = int(max(1.0, (time.time() - since) / 60.0)) + 1
    first = int(since // 60)
    calls = [0] * grid
    tokens = [0] * grid
    for r in rows:
        idx = int(r["minute"]) // 60 - first
        if 0 <= idx < grid:
            calls[idx] += int(r["calls"] or 0)
            tokens[idx] += int(r["tokens"] or 0)
    out: dict[str, Any] = {}
    for metric, size in _METRIC_SPAN.items():
        series = tokens if metric in ("tpm", "tph", "tpd") else calls
        run = sum(series[:size])
        best = run
        for i in range(size, grid):
            run += series[i] - series[i - size]
            if run > best:
                best = run
        out[metric] = best
    return out


_settings_mod: Any = None


def _settings():
    """``settings.py`` của chính plugin này, nạp một lần.

    usage_store không phải một package nên ``import settings`` chỉ tình cờ mà chạy; ``_sibling`` là khuôn
    mà ``disk_cache`` đã dùng. Module được nạp dưới tên riêng để không ghi đè instance mà
    ``dashboard/plugin_api.py`` đang giữ — hai instance cùng đọc một file, và settings.py không giữ state.
    """
    global _settings_mod
    if _settings_mod is None:
        _settings_mod = _sibling("resetwatch_settings_store", "settings.py")
    return _settings_mod


def _period_bounds(now: float, reset_hour: int) -> dict[str, tuple[float, float]]:
    """Start/end of the current fixed periods: minute, clock hour, and day starting at ``reset_hour``."""
    from datetime import datetime, timedelta

    dt = datetime.fromtimestamp(now)
    minute = dt.replace(second=0, microsecond=0)
    hour = minute.replace(minute=0)
    day = dt.replace(hour=max(0, min(23, int(reset_hour))), minute=0, second=0, microsecond=0)
    if day > dt:
        day -= timedelta(days=1)
    return {
        "rpm": (minute.timestamp(), (minute + timedelta(minutes=1)).timestamp()),
        "tpm": (minute.timestamp(), (minute + timedelta(minutes=1)).timestamp()),
        "rph": (hour.timestamp(), (hour + timedelta(hours=1)).timestamp()),
        "tph": (hour.timestamp(), (hour + timedelta(hours=1)).timestamp()),
        "tpd": (day.timestamp(), (day + timedelta(days=1)).timestamp()),
    }


def _period_used(rows: list[dict], bounds: dict[str, tuple[float, float]]) -> dict[str, int]:
    out: dict[str, int] = {}
    for metric in CEILING_METRICS:
        lo, hi = bounds[metric]
        field = "calls" if metric in ("rpm", "rph") else "tokens"
        out[metric] = sum(int(r[field] or 0) for r in rows
                          if lo <= float(r["minute"] or 0) < hi)
    return out


def quota_pool(hours: float = 24.0, provider: Optional[str] = None,
               key_id: Optional[str] = None) -> dict[str, Any]:
    """Trần người nhập (Cài đặt → Custom provider) đối chiếu với lưu lượng đo được, chia theo key.

    Không có đường nào lấy trần từ API của các provider free tier — không endpoint usage, không
    ``x-ratelimit-*`` — nên mọi con số ở đây là số người dùng tự nhập, và ``source`` phải nói đúng điều
    đó thay vì giả vờ là số đo từ nhà cung cấp. Cửa sổ đọc luôn lấy tối thiểu 24 h: một trần theo ngày
    đo trong một giờ thì thấp hơn thật, và thấp hơn thật nghĩa là không bao giờ nhấp nháy.

    ``reset_mode='clock'`` changes what ``used`` means: the amount accumulated in the current minute,
    clock hour and day (day starts at ``reset_hour``) instead of the worst rolling window. ``peak`` stays
    in the payload either way, and ``reset_at`` is the next boundary; ``rolling`` keeps the old meaning
    so no existing ceiling changes behaviour without an explicit choice.
    """
    prov = str(provider or "")
    cfg = _settings().providers().get(prov) or {}
    ceilings = {k: int((cfg.get("ceilings") or {}).get(k) or 0) for k in CEILING_METRICS}
    per_key_cfg = cfg.get("per_key") or {}
    reset_mode = cfg.get("reset_mode") if cfg.get("reset_mode") in ("window", "clock") else "rolling"
    reset_hour = int(cfg.get("reset_hour") or 0)
    span = max(24.0, min(float(hours), 720.0))
    now = time.time()
    if reset_mode == "clock":
        bounds = _period_bounds(now, reset_hour)
    elif reset_mode == "window":
        bounds = {
            "rpm": (now - 60, now), "tpm": (now - 60, now),
            "rph": (now - 3600, now), "tph": (now - 3600, now),
            "tpd": (now - 86400, now),
        }
    else:
        bounds = {}
    since = now - span * 3600.0
    if bounds:
        since = min(since, bounds["tpd"][0])
    sql = ("SELECT CAST(ts / 60 AS INTEGER) * 60 AS minute, COALESCE(bill_key_id, '') AS key,"
           " COUNT(*) AS calls, SUM(%s) AS tokens FROM calls WHERE ts >= ?" % TOKEN_BILLED_SQL)
    args: list[Any] = [since]
    if prov:
        sql += " AND provider=?"
        args.append(prov)
    if key_id:
        sql += " AND bill_key_id=?"
        args.append(key_id)
    sql += " GROUP BY minute, key ORDER BY minute"
    rows = [dict(r) for r in _connect(store_path()).execute(sql, args)]

    def envelope(used: dict, peaks: dict, periods: dict, keys: list, mode: str,
                 pct: dict, at: bool, hits: set) -> dict:
        windows = []
        for m in CEILING_METRICS:
            windows.append({
                "metric": m, "label": m.upper(), "used": int(used.get(m) or 0),
                "peak": int(peaks.get(m) or 0),
                "period_used": int(periods.get(m) or 0) if reset_mode != "rolling" else None,
                "ceiling": int(ceilings.get(m) or 0),
                "pct": pct.get(m), "unit": _METRIC_UNIT[m],
                "mode": reset_mode,
                "reset_at": bounds[m][1] if reset_mode == "clock" and bounds else None,
                # Một ô cửa sổ là một đơn vị nhấp nháy: key đơn độc chạm trần cũng làm cả dòng báo
                # đúng một lần, nên `at_ceiling` của cửa gộp cả đỉnh của key.
                "at_ceiling": bool(ceilings.get(m) and used.get(m) >= ceilings[m]) or m in hits,
            })
        return {"provider_id": prov, "label": cfg.get("label") or prov, "host": cfg.get("host") or "",
                "base_url": cfg.get("base_url") or "", "source": "user-entered" if any(ceilings.values())
                or per_key_cfg else "none", "reset_mode": reset_mode, "reset_hour": reset_hour,
                "ceiling": ceilings, "used": used, "pct": pct, "keys": keys, "windows": windows,
                "at_ceiling": at, "mode": mode, "window_h": round(span, 2)}

    if not rows:
        zero = {m: 0 for m in CEILING_METRICS}
        return envelope(zero, zero, zero, [], "unknown", {}, False, set())

    grouped: dict[str, list] = {}
    for r in rows:
        grouped.setdefault(str(r["key"] or ""), []).append(r)
    peaks = {m: int(v) for m, v in _peaks(rows, since).items() if m in CEILING_METRICS}
    periods = _period_used(rows, bounds) if reset_mode != "rolling" else {}
    used = periods if reset_mode != "rolling" else peaks
    keys = []
    pct: dict[str, float] = {}
    hits: set = set()
    for m in CEILING_METRICS:
        if ceilings[m]:
            pct[m] = round(100.0 * used[m] / float(ceilings[m]), 1)
    for key, buckets in grouped.items():
        key_peaks = {m: int(v) for m, v in _peaks(buckets, since).items() if m in CEILING_METRICS}
        key_periods = _period_used(buckets, bounds) if reset_mode != "rolling" else {}
        key_used = key_periods if reset_mode != "rolling" else key_peaks
        own = {m: int((per_key_cfg.get(key) or {}).get(m) or ceilings[m]) for m in CEILING_METRICS}
        hit = [m for m in CEILING_METRICS if own[m] and key_used[m] >= own[m]]
        key_pct = {m: round(100.0 * key_used[m] / float(own[m]), 1) for m in CEILING_METRICS if own[m]}
        for m, value in key_pct.items():
            pct[m] = max(pct.get(m, 0.0), value)
        hits.update(hit)
        keys.append({"key_id": key, "label": key or "chưa gắn key API", "used": key_used,
                     "peak": key_peaks, "ceiling": own, "pct": key_pct, "at_ceiling": bool(hit)})
    keys.sort(key=lambda k: -k["used"]["rpm"])
    live = [k for k in keys if k["key_id"]]
    mode = "unknown" if not any(ceilings.values()) and not per_key_cfg else (
        "pool" if len(live) > 1 else "single")
    at_ceiling = any(ceilings[m] and used[m] >= ceilings[m] for m in CEILING_METRICS) or any(
        k["at_ceiling"] for k in keys)
    return envelope(used, peaks, periods, keys, mode, pct, bool(at_ceiling), hits)

def quota_pools(hours: float = 24.0) -> list[dict[str, Any]]:
    """Mọi provider home này từng gọi, cộng thêm provider đã nhập trần nhưng chưa có lưu lượng.

    Hai tập hợp vì một lý do: trần nhập cho một provider chưa lên tiếng trong cửa sổ vẫn phải hiện ra để
    người dùng biết nó đã được khai báo — nếu chỉ lấy theo lưu lượng thì một trần vừa nhập biến mất khi
    traffic im lặng.
    """
    seen = [str(r["provider"]) for r in _connect(store_path()).execute(
        "SELECT DISTINCT provider FROM calls WHERE ts >= ?", (time.time() - max(24.0, float(hours)) * 3600.0,))
        if r["provider"]]
    ordered = seen + [p for p in _settings().providers() if p not in seen]
    return [quota_pool(hours=hours, provider=p) for p in ordered]




def rate_by_provider(hours: float = 24.0) -> list[dict[str, Any]]:
    """Per-provider request rate, because a limit belongs to one provider and not to the account.

    A single global peak would read as 253 req/h against Kilo's published 200 and be wrong: that hour is
    the sum of everything routed at once. Each provider gets its own buckets, and the caller is left to
    say which limits are published fact and which are community folklore.
    """
    out = []
    for row in _connect(store_path()).execute(
            "SELECT provider, COUNT(*) AS calls, SUM(%s) AS tokens, "
            "SUM(COALESCE(bill_cost_vnd,0)) AS dong, SUM(COALESCE(est_cost_usd,0)) AS usd, "
            "MAX(ts) AS last_ts, "
            "SUM(CASE WHEN finish_reason='error' THEN 1 ELSE 0 END) AS errors "
            "FROM calls WHERE ts >= ? GROUP BY provider ORDER BY calls DESC" % TOKEN_BILLED_SQL,
            (time.time() - max(60.0, float(hours) * 3600.0),)):
        d = dict(row)
        one = rate_window(hours, provider=d.get("provider"))
        d.update(peak_rpm=one["peak_rpm"], peak_rph=one["peak_rph"], rpm_now=one["rpm_now"])
        out.append(d)
    return out



def usage_by_scope(days: int = 400) -> list[dict[str, Any]]:
    """Per (home, provider, model) totals -- the same model once for every route it actually took.

    ``usage_by_model`` deliberately collapses homes and providers (it answers "what did this model cost
    me"). This is the opposite question: the price audit must account for every route, so the same model
    billed on vilao and estimated through kilo are two rows. It reads ``calls`` rather than the rollup
    because ``day_model_stats.providers`` is a comma list -- the per-provider split does not exist there.
    """
    span = max(1, min(int(days), RETENTION_DAYS))
    sql = """
        SELECT COALESCE(profile, '') AS profile, COALESCE(provider, '') AS provider,
               model_key, COUNT(*) AS calls, SUM(COALESCE(tok_total, 0)) AS tokens,
               SUM(COALESCE(bill_cost_vnd, 0)) AS dong, SUM(COALESCE(est_cost_usd, 0)) AS usd,
               SUM(CASE WHEN finish_reason = 'error' THEN 1 ELSE 0 END) AS errors,
               GROUP_CONCAT(DISTINCT NULLIF(bill_account, '')) AS accounts,
               MIN(ts) AS first_ts, MAX(ts) AS last_ts
        FROM calls
        WHERE ts >= ? AND model_key IS NOT NULL AND model_key != ''
        GROUP BY profile, provider, model_key
        ORDER BY calls DESC"""
    rows = [dict(r) for r in _connect(store_path()).execute(
        sql, (time.time() - span * 86400,))]
    for r in rows:
        r["accounts"] = ",".join(sorted({a for a in str(r.get("accounts") or "").split(",") if a}))
    return rows


def usage_by_model(models: Optional[list[str]] = None, days: int = 400,
                   profile: Optional[str] = None, source: Optional[str] = None,
                   since: Optional[float] = None,
                   until: Optional[float] = None) -> list[dict[str, Any]]:
    """Per-model totals over the window, summed from the day x model rollup.

    The window defaults to the whole retention: "what have I ever spent through this model" is the
    question, and a 30-day default answers it wrongly for anything last used in August.

    ``tok_billed`` is in + out + cache read, the shape the invoice divides by. Hermes reports a call as
    input+output only, so a đ/1M derived from that overstates the price by exactly the cached share --
    measured as 3,145 tokens locally against 110,665 billed on one call.
    """
    clause, extra = _profile_clause(profile)
    if source:
        clause += " AND source=?"
        extra.append(source)
    if since or until:
        sql = """
            SELECT model_key, GROUP_CONCAT(DISTINCT provider) AS providers,
                   GROUP_CONCAT(DISTINCT NULLIF(profile, '')) AS profiles,
                   COUNT(*) AS calls, SUM(COALESCE(tok_total, 0)) AS tokens,
                   SUM(COALESCE(tok_in, 0)) AS tok_in, SUM(COALESCE(tok_out, 0)) AS tok_out,
                   SUM(COALESCE(tok_cache_read, 0)) AS tok_cache,
                   SUM(COALESCE(tok_in, 0) + COALESCE(tok_out, 0) + COALESCE(tok_cache_read, 0)) AS tok_billed,
                   SUM(COALESCE(bill_cost_vnd, 0)) AS dong, SUM(COALESCE(est_cost_usd, 0)) AS usd,
                   CASE WHEN COUNT(duration_ms) > 0 THEN SUM(COALESCE(duration_ms, 0)) / COUNT(duration_ms)
                        ELSE NULL END AS avg_ms,
                   MIN(ts) AS first_ts, MAX(ts) AS last_ts, COUNT(DISTINCT day) AS days,
                   SUM(CASE WHEN finish_reason = 'error' THEN 1 ELSE 0 END) AS errors
            FROM calls WHERE ts >= ? AND ts < ?""" + clause + \
            " GROUP BY model_key ORDER BY dong DESC, calls DESC"
        args = [float(since if since is not None else 0),
                float(until if until is not None else time.time())] + extra
        if models:
            sql = sql.replace(" GROUP BY model_key", " AND model_key IN (%s) GROUP BY model_key"
                              % ",".join("?" * len(models)))
            args += [model_key(m) for m in models]
        rows = [dict(r) for r in _connect(store_path()).execute(sql, args)]
        for r in rows:
            for col in ("providers", "profiles"):
                r[col] = ",".join(sorted({p for p in str(r[col] or "").split(",") if p}))
        return rows
    span = max(1, min(int(days), RETENTION_DAYS))
    args: list[Any] = [day_of(time.time() - span * 86400)] + extra
    if models:
        clause += " AND model_key IN (%s)" % ",".join("?" * len(models))
        args.extend(model_key(m) for m in models)
    sql = """
        SELECT model_key, GROUP_CONCAT(DISTINCT providers) AS providers,
               GROUP_CONCAT(DISTINCT NULLIF(profile, '')) AS profiles,
               SUM(calls) AS calls, SUM(tokens) AS tokens,
               SUM(tok_in) AS tok_in, SUM(tok_out) AS tok_out, SUM(tok_cache) AS tok_cache,
               SUM(tok_in) + SUM(tok_out) + SUM(tok_cache) AS tok_billed,
               SUM(dong) AS dong, SUM(usd) AS usd,
               CASE WHEN SUM(ms_n) > 0 THEN SUM(ms_sum) / SUM(ms_n) ELSE NULL END AS avg_ms,
               MIN(first_ts) AS first_ts, MAX(last_ts) AS last_ts,
               COUNT(DISTINCT day) AS days, SUM(errors) AS errors
        FROM day_model_stats WHERE day >= ?""" + clause + \
        " GROUP BY model_key ORDER BY dong DESC, calls DESC"
    rows = [dict(r) for r in _connect(store_path()).execute(sql, args)]
    # providers is a comma list per (day, feed) row, and the outer DISTINCT cannot see inside it, so a
    # model billed through two feeds arrives as "dogi,dogi". Splitting and rejoining is what makes the
    # column honest -- the page prints it as the set of sellers seen.
    for r in rows:
        for col in ("providers", "profiles"):
            r[col] = ",".join(sorted({p for p in str(r[col] or "").split(",") if p}))
    return rows



MY_MODELS_KEYS_SQL = """
    SELECT model_key, GROUP_CONCAT(DISTINCT bill_key_id) AS keys,
           COUNT(DISTINCT bill_key_id) AS key_count
    FROM calls WHERE bill_key_id IS NOT NULL AND ts >= ?"""


def my_models(days: int = RETENTION_DAYS, profile: Optional[str] = None,
              account: Optional[str] = None) -> list[dict[str, Any]]:
    """One row per model this account actually touched, with the two instruments kept side by side.

    Why this table exists: the price list cannot answer "what did *I* pay through this model", because it
    sells one model through many sellers and an invoice row names none of them. Bolting the totals onto
    offer rows printed the same model-wide figure on each of a model's 32 seller rows, so the table gets
    its own home and the price list goes back to being a price list.

    ``dong`` is the sum over BOTH feeds, and that is not a double count: pairing deletes the bill row and
    folds the charge onto the call row, so any given charge lives on exactly one feed. Measured on this
    store 2026-10-27: bill rows 147.702,02đ + hook rows 42.285,89đ = 189.987,91đ against the wallet's own
    189.993,60đ spent of the 190.000,00đ ever topped up. Reading only ``source='bill'`` -- which an earlier
    version of this page did -- would call 147.702đ the whole bill and lose a fifth of the money, so the
    split is exposed instead of hidden: ``bill_only_dong`` is what never paired, ``matched_dong`` is what
    paired onto a logged call.

    ``calls`` is what Hermes logged and ``bill_calls`` what vilao answered as its own ledger row; a model
    can have one and not the other, which is exactly the case the old columns blurred. ``usd`` is Hermes'
    estimate (bill rows carry none), ``tok_billed`` is in+out+cache, the shape the invoice divides by.
    Rows whose feed is neither label count as logged rather than vanishing -- a missing row is invisible,
    a wrong bucket is at least arguable.
    """
    clause, extra = _profile_clause(profile)
    # Two spellings of the same filter: the rollup stores '' for an unaccounted charge, `calls` stores
    # NULL. Building both from `_account_clause` is what keeps a model's per-account money and its key
    # list from disagreeing about which rows the filter even selected.
    rollup_acc, acc_args = _account_clause(account, "account")
    calls_acc, calls_acc_args = _account_clause(account, "bill_account")
    span = max(1, min(int(days), RETENTION_DAYS))
    since_day = day_of(time.time() - span * 86400)
    sql = """
        SELECT model_key,
               SUM(CASE WHEN source='bill' THEN 0 ELSE calls END) AS calls,
               SUM(CASE WHEN source='bill' THEN calls ELSE 0 END) AS bill_calls,
               SUM(tokens) AS tokens, SUM(tok_in) AS tok_in, SUM(tok_out) AS tok_out,
               SUM(tok_cache) AS tok_cache,
               SUM(tok_in) + SUM(tok_out) + SUM(tok_cache) AS tok_billed,
               ROUND(SUM(dong), 4) AS dong,
               ROUND(SUM(CASE WHEN source='bill' THEN dong ELSE 0 END), 4) AS bill_only_dong,
               ROUND(SUM(CASE WHEN source='bill' THEN 0 ELSE dong END), 4) AS matched_dong,
               ROUND(SUM(usd), 6) AS usd,
               CASE WHEN SUM(ms_n) > 0 THEN ROUND(SUM(ms_sum) / SUM(ms_n), 1) ELSE NULL END AS avg_ms,
               SUM(errors) AS errors,
               MIN(first_ts) AS first_ts, MAX(last_ts) AS last_ts, COUNT(DISTINCT day) AS days,
               GROUP_CONCAT(DISTINCT providers) AS providers,
               GROUP_CONCAT(DISTINCT NULLIF(profile, '')) AS profiles
        FROM day_model_stats WHERE day >= ?""" + clause + rollup_acc + \
        " GROUP BY model_key ORDER BY dong DESC, calls DESC"
    rows = [dict(r) for r in _connect(store_path()).execute(sql, [since_day] + extra + acc_args)]
    for r in rows:
        for col in ("providers", "profiles"):
            r[col] = ",".join(sorted({p for p in str(r[col] or "").split(",") if p}))
        r["price_source"] = "bill" if (r["dong"] or r["bill_calls"]) else "log"
    # The key lives on the ledger row, not in the rollup, so it costs one pass over the billed index.
    keyed = {str(k): (keys, count) for k, keys, count in _connect(store_path()).execute(
        MY_MODELS_KEYS_SQL + clause + calls_acc + " GROUP BY model_key",
        [time.time() - span * 86400] + extra + calls_acc_args)}
    for r in rows:
        keys, count = keyed.get(r["model_key"], ("", 0))
        r["keys"] = str(keys or "")
        r["key_count"] = int(count or 0)
    return rows


def sessions(days: int = 30, profile: Optional[str] = None, limit: int = 60,
             since: Optional[float] = None,
             until: Optional[float] = None) -> list[dict[str, Any]]:
    """Per-session rollup of the Hermes log: what one conversation actually cost.

    The per-call log answers "which call was expensive" and the day aggregates answer "which day", but the
    question a user asks when the wallet drops is usually "what did that session do" -- how many calls,
    which models, how much of it cache reads. Only hook rows carry a session id, so the bill feed is
    excluded by construction rather than by filter.
    """
    span = max(1, min(int(days), RETENTION_DAYS))
    clause, extra = _profile_clause(profile)
    sql = """
        SELECT session_id,
               MIN(profile) AS profile, MIN(platform) AS platform,
               COUNT(*) AS calls, COUNT(DISTINCT model_key) AS models,
               GROUP_CONCAT(DISTINCT provider) AS providers,
               SUM(COALESCE(tok_total, 0)) AS tokens,
               SUM(COALESCE(tok_cache_read, 0)) AS tok_cache,
               SUM(COALESCE(bill_cost_vnd, 0)) AS dong,
               SUM(COALESCE(est_cost_usd, 0)) AS usd,
               SUM(COALESCE(duration_ms, 0)) AS ms,
               MIN(ts) AS first_ts, MAX(ts) AS last_ts,
               SUM(CASE WHEN finish_reason = 'error' THEN 1 ELSE 0 END) AS errors
        FROM calls WHERE source = 'hook' AND session_id IS NOT NULL AND ts >= ?""" + \
        (" AND ts < ?" if (since or until) else "") + clause + \
        " GROUP BY session_id ORDER BY dong DESC, last_ts DESC LIMIT ?"
    args: list[Any] = [float(since if since is not None else time.time() - span * 86400)]
    if since or until:
        args.append(float(until if until is not None else time.time()))
    args += extra + [max(1, min(int(limit), 500))]
    return [dict(r) for r in _connect(store_path()).execute(sql, args)]



def profiles_seen() -> list[dict[str, Any]]:
    """Which homes the shared store holds calls for, most recent first.

    Sharing one file is only useful if the page can say what it covers: a profile whose plugin is not
    enabled simply does not appear, which is the honest signal, where a zero would read as "unused".
    The empty-named bucket is the vilao billing feed, which belongs to the account, not to a home.
    """
    sql = """
        SELECT profile, SUM(calls) AS calls, MAX(last_ts) AS last_ts,
               SUM(dong) AS dong, SUM(tokens) AS tokens,
               SUM(CASE WHEN source = 'hook' THEN calls ELSE 0 END) AS local_rows,
               SUM(CASE WHEN source = 'bill' THEN calls ELSE 0 END) AS bill_rows
        FROM day_stats GROUP BY profile ORDER BY last_ts DESC"""
    rows = _connect(store_path()).execute(sql).fetchall()
    return [dict(r) for r in rows]



def stats() -> dict[str, Any]:
    conn = _connect(store_path())
    row = conn.execute(
        "SELECT COUNT(*) AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts FROM calls").fetchone()
    return {"rows": int(row["n"] or 0), "first_ts": row["first_ts"], "last_ts": row["last_ts"]}


def get_meta(key: str, default: Optional[str] = None) -> Optional[str]:
    """Small durable scratch (the bill cursor) so a backfill resumes across host restarts."""
    row = _connect(store_path()).execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row["value"] if row else default


def set_meta(key: str, value: str) -> None:
    conn = _connect(store_path())
    with _tx(conn):
        conn.execute("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                     (key, str(value)))


def claim_slot(key: str, cooldown_s: float, now: Optional[float] = None) -> bool:
    """Take a recurring-job slot that every process sharing this store competes for.

    The claim is a single UPDATE whose WHERE clause *is* the cooldown, because the five profile gateways
    and the dashboard host all write this one file: a read-then-write pair would have all six decide the
    last run was stale, and then all six go and pull the same bill.
    """
    stamp = time.time() if now is None else float(now)
    conn = _connect(store_path())
    with _tx(conn):
        conn.execute("INSERT INTO meta (key, value) VALUES (?, '0') ON CONFLICT(key) DO NOTHING", (key,))
        cur = conn.execute("UPDATE meta SET value=? WHERE key=? AND CAST(value AS REAL) <= ?",
                           (stamp, key, stamp - max(0.0, float(cooldown_s))))
        return cur.rowcount == 1


# ---------- giá: ba tầng, và nguồn được lưu theo model ----------

def _price_tables(conn: sqlite3.Connection) -> None:
    """Hai bảng nhỏ thay vì thêm cột vào `calls`: nguồn giá là thuộc tính của (model), không của từng lượt
    gọi, và một cột lặp lại trên 52k dòng là phình schema để lưu cùng một chữ."""
    conn.execute("CREATE TABLE IF NOT EXISTS price_match (model_key TEXT PRIMARY KEY, canonical_id TEXT,"
                 " source TEXT, confidence REAL, decided_at REAL)")
    conn.execute("CREATE TABLE IF NOT EXISTS price_origin (model_key TEXT PRIMARY KEY, origin TEXT,"
                 " decided_at REAL)")


def price_origins() -> dict[str, str]:
    conn = _connect(store_path())
    try:
        _price_tables(conn)
        return {r[0]: r[1] for r in conn.execute("SELECT model_key, origin FROM price_origin")}
    except sqlite3.Error:
        return {}


def price_matches() -> dict[str, dict[str, Any]]:
    """The applied layer-3 pairings, one row per model. Empty when reprice never wrote one."""
    conn = _connect(store_path())
    try:
        _price_tables(conn)
        return {r["model_key"]: dict(r) for r in conn.execute(
            "SELECT model_key, canonical_id, source, confidence, decided_at FROM price_match")}
    except sqlite3.Error:
        return {}


def reprice(pricing) -> dict[str, Any]:
    """Điền tầng giá thứ ba vào `est_cost_usd` cho những model chưa có hóa đơn lẫn giá Hermes.

    Chỉ đụng dòng `hook` `local_only`: dòng đã khớp hóa đơn có tiền thật, dòng đã có giá Hermes là tầng 2.
    Chạy lại cho cùng kết quả (so từng dòng trước khi ghi), và trả số dòng đã đổi thay vì "đã chạy xong".
    """
    conn = _connect(store_path())
    _price_tables(conn)
    now = time.time()
    out: dict[str, Any] = {"changed": 0, "hermes": 0, "unmatched": 0, "models": []}
    days: set[str] = set()
    with _tx(conn):
        models = conn.execute(
            "SELECT c.model_key AS model_key,"
            " MAX(CASE WHEN COALESCE(c.est_cost_usd, 0) > 0 AND COALESCE(o.origin, '')"
            "          NOT IN ('reference', 'free') THEN 1 ELSE 0 END) AS priced"
            " FROM calls c LEFT JOIN price_origin o ON o.model_key = c.model_key"
            " WHERE c.source='hook' AND c.match_state='local_only' AND c.model_key IS NOT NULL"
            " GROUP BY c.model_key").fetchall()
        for model in models:
            key = model["model_key"]
            if model["priced"]:
                conn.execute("INSERT OR REPLACE INTO price_origin VALUES (?,?,?)", (key, "hermes", now))
                out["hermes"] += 1
                continue
            hit = pricing.match_model(key) if pricing is not None else None
            if not hit:
                out["unmatched"] += 1
                continue
            conn.execute("INSERT OR REPLACE INTO price_match VALUES (?,?,?,?,?)",
                         (key, hit.get("canonical_id"), hit.get("source"), 1.0, now))
            per_m = {k: float(hit.get(k) or 0.0)
                     for k in ("input_per_1m_usd", "output_per_1m_usd", "cache_read_per_1m_usd")}
            changed = 0
            for row in conn.execute(
                    "SELECT rowid AS rid, day, ts, COALESCE(tok_in, 0) AS ti, COALESCE(tok_out, 0) AS to_,"
                    " COALESCE(tok_cache_read, 0) AS tc, est_cost_usd AS est"
                    " FROM calls WHERE source='hook' AND match_state='local_only' AND model_key=?",
                    (key,)):
                est = round((row["ti"] * per_m["input_per_1m_usd"]
                             + row["to_"] * per_m["output_per_1m_usd"]
                             + row["tc"] * per_m["cache_read_per_1m_usd"]) / 1_000_000.0, 8)
                # NULL is "never priced", 0 is "priced at zero". A free model's computed price is 0, so
                # comparing against COALESCE(est,0) would call an unpriced row unchanged and leave it
                # blank forever -- the row must be stamped 0 to mean free rather than unknown.
                if row["est"] is None or abs(est - float(row["est"])) > 1e-12:
                    conn.execute("UPDATE calls SET est_cost_usd=? WHERE rowid=?", (est, row["rid"]))
                    changed += 1
                    if row["day"]:
                        days.add(row["day"])
            conn.execute("INSERT OR REPLACE INTO price_origin VALUES (?,?,?)",
                         (key, "free" if hit.get("free") else "reference", now))
            if changed:
                out["changed"] += changed
                out["models"].append(key)
        if days:
            touch_days(conn, sorted(days))
    return out
