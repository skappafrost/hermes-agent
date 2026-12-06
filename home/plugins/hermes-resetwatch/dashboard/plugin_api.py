"""Usage page: backend router.

FastAPI router mounted at ``/api/plugins/resetwatch/`` by the Hermes dashboard server. Reads the
plugin-private per-call SQLite and serves the aggregates the desktop page draws.

The store and bill modules are loaded by path, not imported: with ``plugins.isolation: host`` the
dashboard mounts this file inside the plugin host process, where there is no parent package to
resolve a relative import against.

Credential handling is read-only. Bill sync issues GETs only and never touches a write scope.
"""
from __future__ import annotations

import importlib.util
import logging
import re
import time
from functools import partial
from pathlib import Path
from typing import Any, Callable, Optional

from fastapi import APIRouter, Body, HTTPException

logger = logging.getLogger("hermes.resetwatch.api")

router = APIRouter()

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
SYNC_COOLDOWN_S = 60.0
# vilao's /llm/usage costs a few seconds per page and gets slower deeper in, so a request may only
# pull a handful of pages. The page drives the loop and shows progress; the cursor lives in the store
# so a dashboard restart resumes instead of re-reading from page 1.
DEFAULT_BUDGET = 3
MAX_BUDGET = 6
CURSOR_KEY = "bill_page"
# A key id as vilao issues them (uuid-shaped). Anything else is refused before it is pasted into an
# endpoint path that this module authenticates with a spend-capable token.
KEY_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
# A day filter comes from a click on the year grid, so the only honest shape is the stored one; anything
# else would silently match zero rows and read as "that day had no calls".
DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
# A Vilao-mode view refresh pulls two bill pages, which costs a few seconds of the billing endpoint's
# time. Filters change on every keystroke, so the refresh itself is rate-limited rather than free.
PULSE_COOLDOWN_S = 45.0

# Where a paged backfill stopped, one slot PER ACCOUNT: two vilao accounts are two different bills, and a
# shared cursor means account B's sync rewinds account A's walk in progress. The account's own homes share
# one slot, because one invoice read once is enough for all of them.
_states: dict[str, dict[str, Any]] = {}
_gates: dict[str, float] = {}
# The pre-wave-2 cursor was a single `bill_page`. A walk parked at page 21 must not be silently restarted,
# so the value is MOVED once, at import, and the old key stops being read afterwards.
LEGACY_CURSOR_KEY = "bill_page"


def cursor_key(account_id: Optional[str] = None) -> str:
    return CURSOR_KEY + ":" + (str(account_id) if account_id else "default")


def _migrate_cursor_keys() -> None:
    try:
        legacy = store.get_meta(LEGACY_CURSOR_KEY)
        if legacy and store.get_meta(cursor_key(None)) is None:
            store.set_meta(cursor_key(None), str(legacy))
            store.set_meta(LEGACY_CURSOR_KEY, "1")
    except Exception as exc:
        logger.warning("resetwatch: could not move the bill cursor: %s", exc)


def status_of(account_id: Optional[str] = None) -> dict[str, Any]:
    slot = _states.setdefault(str(account_id or ""),
                              {"at": None, "result": None, "error": None, "page": 1})
    page = int(store.get_meta(cursor_key(account_id), "1") or 1)
    return dict(slot, page=page, pending=page > 1, account_id=account_id)


def _status() -> dict[str, Any]:
    """The default account's view -- kept so the older callers and tests read one shape."""
    return status_of(None)


def _wanted_accounts(account: Optional[str]) -> list:
    if account:
        return [str(account)]
    return [str(a) for a, _t in bill.tokens()] or [None]


def _load(modname: str, filename: str):
    spec = importlib.util.spec_from_file_location(modname, PLUGIN_ROOT / filename)
    if spec is None or spec.loader is None:
        raise HTTPException(status_code=500, detail="cannot load %s" % filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


store = _load("resetwatch_usage_store", "usage_store.py")
bill = _load("resetwatch_usage_bill", "usage_bill.py")
fx = _load("resetwatch_fx", "fx.py")
rd = _load("resetwatch_vilao_read", "vilao_read.py")
ollama = _load("resetwatch_ollama_read", "ollama_read.py")
cfg = _load("resetwatch_settings", "settings.py")
pricing = _load("resetwatch_pricing", "pricing.py")
acc = _load("resetwatch_accounts", "accounts.py")
_migrate_cursor_keys()


def _span(raw: Optional[str]) -> str:
    return raw if raw in ollama.RANGES else "30d"



def _days(raw: Optional[str], default: int) -> int:
    try:
        return max(1, min(int(raw), 365))
    except (TypeError, ValueError):
        return default


@router.get("/health")
def get_health() -> dict[str, Any]:
    """One screen for "is the page reading anything": the token, every account's cursor, and the rows.

    ``accounts`` is keyed by account id and covers the registry, not just the home that booted the
    dashboard -- a second account whose PAT stopped working has to be visible here or it reads as
    "nothing spent" rather than "not read".
    """
    return {"ok": True, "pat_configured": bool(bill.pat()), "sync": _status(),
            "accounts": {str(a): status_of(a) for a, _t in bill.tokens()},
            "rows": store.stats()}


@router.get("/settings")
def get_settings() -> dict[str, Any]:
    """The shared configuration (language, currency, which meters are on) plus the homes it applies to.

    One file for the whole install, so this answers the same thing whichever profile opened the page --
    ``homes`` is listed only so the UI can say which homes that covers instead of implying it is one.
    """
    return {"settings": cfg.shared(),
            "homes": [{"label": label, "path": str(home)} for label, home in store._installed_homes()]}


@router.post("/settings")
def post_settings(patch: dict = Body(...)) -> dict[str, Any]:
    """Merge a patch into the settings file and answer with the whole result.

    The only write route in this router, and it writes a local file of whitelisted scalars -- no credential
    reaches it and none comes back. A malformed body cannot blank the configuration: unknown keys are
    dropped and an empty ``meters`` is read as "no change" (see ``settings.py``).
    """
    return {"settings": cfg.save(patch or {})}


def _public(row: Optional[dict]) -> dict:
    """Bỏ `pat` khỏi một dòng registry. Hàng rào duy nhất giữa file chứa secret và payload của route."""
    return {k: v for k, v in (row or {}).items() if k != "pat"}


def _default_account_id() -> Optional[str]:
    """Tài khoản của home đang chạy, so bằng token chứ không gọi mạng.

    Route này được mỗi lượt mở trang chạm tới; `discover()` sẽ biến một lần load trang thành một request
    tới vilao. Home nào chưa có PAT trong registry thì trả `None`, trang sẽ hiện đúng một nút "Nhận diện".
    """
    current = str(bill.pat() or "")
    rows = acc.with_tokens()
    if current:
        for row in rows:
            if str(row.get("pat") or "") == current:
                return str(row.get("account_id"))
    # The root home's .env can be stale while accounts.json holds the working PAT. With exactly one
    # enabled account there is no ambiguity about which account a write belongs to; with two or more,
    # guessing would bill somebody else, so the pre-wave-2 "no account" meaning stays.
    enabled = [r for r in rows if r.get("account_id") and r.get("pat") and r.get("enabled") is not False]
    return str(enabled[0]["account_id"]) if len(enabled) == 1 else None


@router.get("/accounts")
def get_accounts() -> dict[str, Any]:
    """Registry tài khoản, đã che token. Một file dùng chung mọi home nên mọi home trả cùng danh sách."""
    return {"accounts": acc.all(), "default": _default_account_id()}


@router.post("/accounts")
def post_accounts(op: dict = Body(...)) -> dict[str, Any]:
    """Thêm/xoá/đổi tên/bật-tắt/import — và không đường nào trả về token đầy đủ.

    `add` với PAT thô là thao tác duy nhất nhận secret từ phía trình duyệt; nó được đổi lại thành
    `account_id` + nhãn trước khi trả, nên payload không bao giờ mang token. Route POST này chỉ ghi
    `accounts.json` cục bộ: không có write nào phía vilao (đợt 2 là read-only theo spec mục 0.2).
    """
    action = str((op or {}).get("op") or "")
    try:
        if action == "add":
            identity = (op or {}).get("identity") or acc.discover((op or {}).get("pat"))
            row = acc.add((op or {}).get("pat"), name=(op or {}).get("name") or "", identity=identity)
            out = {"accounts": acc.all(), "added": _public(row)}
        elif action == "remove":
            account_id = str((op or {}).get("account_id") or "")
            acc.remove(account_id)
            out = {"accounts": acc.all(), "removed": account_id}
        elif action == "rename":
            acc.rename((op or {}).get("account_id"), (op or {}).get("name"))
            out = {"accounts": acc.all()}
        elif action == "enable":
            acc.set_enabled((op or {}).get("account_id"), bool((op or {}).get("enabled")))
            out = {"accounts": acc.all()}
        elif action == "import":
            out = {"accounts": acc.all(), "import": acc.import_from_homes()}
        else:
            raise HTTPException(status_code=400, detail="unknown op")
    except HTTPException:
        raise
    except (ValueError, PermissionError) as exc:
        # Message của hai lỗi này do chính accounts.py soạn, không chứa token; vẫn cắt để chắc chắn.
        raise HTTPException(status_code=400, detail=str(exc)[:120])
    return out


@router.get("/providers")
def get_providers() -> dict[str, Any]:
    """Custom provider của ĐÚNG home đang mở trang, cùng danh sách home đó thực sự cấu hình.

    `config` là whitelist: UI chỉ được phép gắn trần vào một provider có thật trong `config.yaml`, và
    `base_url`/`host` của mỗi dòng lấy từ đó chứ không từ trình duyệt -- nếu không thì một lần POST sẽ
    đổi endpoint mà token đang đi tới.
    """
    return {"providers": cfg.providers(), "config": cfg.config_providers(),
            "home": str(cfg._profile_home())}


@router.post("/providers")
def post_providers(patch: dict = Body(...)) -> dict[str, Any]:
    """Lưu trần RPM/TPM/TPH/TPD cho một custom provider của home này.

    Route POST thứ hai của router, và vẫn chỉ ghi một file cục bộ (`providers.json` per-home). Provider
    lạ bị bỏ qua im lặng chứ không dựng lên một mục mới: `providers()` sau khi ghi là sự thật duy nhất
    mà UI hiển thị, nên một id không có trong cấu hình sẽ hiện ra như một đồng hồ đo không tồn tại.
    """
    body = patch or {}
    saved = cfg.save_providers(body.get("patch") if isinstance(body.get("patch"), dict) else body)
    return {"providers": saved, "config": cfg.config_providers(), "home": str(cfg._profile_home())}


@router.get("/accounts/discover")
def get_accounts_discover() -> dict[str, Any]:
    """"PAT này là tài khoản nào" — một GET phía vilao, không ghi gì vào registry."""
    return {"discovery": acc.discover()}


@router.get("/accounts/summary")
def get_accounts_summary(days: str = "30", balance: bool = False) -> dict[str, Any]:
    """Every vilao account the store has actually charged, with the rules written out as remarks.

    Opening the tab must not fire N wallet reads: the numbers here come from the local store only, and the
    balance (and therefore the "sắp cạn" line) is fetched when the page asks with ``balance=1``. A missing
    balance stays missing -- the renderer drops the line rather than showing "0 ngày".

    The ``unknown`` bucket is a row on purpose. Most of this store's history was ingested before wave 2 and
    belongs to no PAT; hiding it would make the table's total disagree with the wallet.
    """
    span = _days(days, 30)
    rows = store.account_rollup(days=span)
    names = {str(r.get("account_id")): str(r.get("name") or "") for r in acc.all(redact=False)}
    for row in rows:
        row["name"] = names.get(row["account"]) or (
            "chưa gắn tài khoản" if row["account"] == "unknown" else row["account"])
    if balance:
        wallets = {}
        for account_id, _token in bill.tokens():
            try:
                snap = bill.account_snapshot(account_id)
                left = float((snap.get("wallet") or {}).get("balance"))
                wallets[str(account_id)] = left
            except Exception as exc:
                logger.warning("accounts summary: no balance for %s (%s)", account_id,
                               type(exc).__name__)
        rows = store.account_rollup(days=span, balances=wallets)
        for row in rows:
            row["name"] = names.get(row["account"]) or (
                "chưa gắn tài khoản" if row["account"] == "unknown" else row["account"])
    return {"days": span, "accounts": rows, "median_per_m": store.median_per_m(rows),
            "total_dong": round(sum(float(r["dong"] or 0) for r in rows), 2),
            "registry": acc.all(), "balance_read": bool(balance)}


def _previous(since: float, until: float) -> dict[str, float]:
    """The same-length window immediately before ``[since, until)``: the baseline a delta is measured
    against. Half-open on both windows, so a call at exactly ``since`` is counted once, in the newer one."""
    span = float(until) - float(since)
    return {"since": float(since) - span, "until": float(since)}


def _totals(rows: list[dict[str, Any]]) -> dict[str, float]:
    return {"calls": sum(int(r.get("calls") or 0) for r in rows),
            "dong": round(sum(float(r.get("dong") or 0) for r in rows), 2),
            "tokens": sum(int(r.get("tokens") or 0) for r in rows),
            "usd_estimated": round(sum(float(r.get("usd") or 0) for r in rows), 6)}


@router.get("/calls")
def get_calls(page: int = 1, per: int = 100, provider: Optional[str] = None,
              model: Optional[str] = None, since: Optional[float] = None,
              until: Optional[float] = None,
              main_only: bool = False, key_id: Optional[str] = None,
              billed: bool = False, outcome: Optional[str] = None, min_dong: Optional[float] = None,
              hours: Optional[float] = None, profile: Optional[str] = None,
              source: Optional[str] = None, pulse: bool = False,
              day: Optional[str] = None,
              pages: int = 2, account: Optional[str] = None) -> dict[str, Any]:
    """The call log, one page at a time. ``billed=1`` is the Vilao view, ``pulse=1`` refreshes it first.

    A pulse is what makes the Vilao mode live rather than a mirror of the last sync: it ingests the
    newest pages before answering. The cooldown keeps a fast-fingered filter change from paging the
    billing endpoint once per keystroke; reading the store itself is free.

    Paging is server-side and the total comes back with the rows: the store holds ~42k calls, so a
    client that only ever asks for the first N can never reach the rest, and a pager that has to guess
    whether another page exists would guess wrong on an exact multiple.
    """
    pulled = None
    pull_error = None
    if account and str(account) not in {str(a) for a, _t in bill.tokens()}:
        # An id nobody configured must not fall through to "some account": the page would show an empty
        # log and a zero spend that reads as a quiet account instead of a wrong filter.
        pull_error = "unknown account %r: not in the registry" % (account,)
    elif pulse:
        # The ceiling is per token and a page costs seconds, so the gate belongs to the ACCOUNT: an
        # "all accounts" refresh must not re-read one that was pulled seconds ago just because this
        # request did not name it.
        now = time.time()
        asked = [str(account)] if account else [str(a) for a, _t in bill.tokens()]
        fresh = [a for a in asked if now - float(_gates.get("pulse:" + a) or 0) >= PULSE_COOLDOWN_S]
        if not fresh:
            pulled = {"skipped": "cooldown"}
        else:
            for a in fresh:
                _gates["pulse:" + a] = now
            per_account, errors = [], {}
            for account_id in fresh:
                try:
                    per_account.append(bill.pull_recent(store, pages=pages, account_id=account_id))
                except PermissionError as exc:
                    errors[account_id or "default"] = "rejected: " + str(exc)[:120]
                except Exception as exc:
                    errors[account_id or "default"] = type(exc).__name__ + ": " + str(exc)[:120]
            pulled = {"accounts": per_account, "errors": errors,
                      "read": sum(int(x.get("read") or 0) for x in per_account),
                      "stored": sum(int(x.get("stored") or 0) for x in per_account)}
            if errors and not per_account:
                raise HTTPException(status_code=401 if any(e.startswith("rejected") for e in errors.values())
                                    else 502, detail="; ".join(errors.values())[:160])
            for slot, why in errors.items():
                logger.warning("usage page: pulse failed for %s: %s", slot, why)
    lower = since if since else (time.time() - float(hours) * 3600 if hours else None)
    win = store.window(since=lower, until=until) if (lower or until) else None
    window = win["since"] if win else None
    if day:
        if not DAY_RE.match(day):
            raise HTTPException(status_code=400, detail="day must look like 2026-10-09")
        try:
            time.strptime(day, "%Y-%m-%d")
        except ValueError as exc:
            # 2026-02-30 has the right shape and no such day; answering "zero calls" would be a lie
            # about a date that never happened.
            raise HTTPException(status_code=400, detail="no such day: %s" % day) from exc
    per = max(1, min(int(per), 500))
    number = max(1, int(page))
    who = profile or None
    rows = store.recent(limit=per, offset=(number - 1) * per, provider=provider, model=model,
                        since=window, main_only=bool(main_only), key_id=key_id or None,
                        profile=who, billed_only=bool(billed), outcome=outcome or None,
                        min_dong=min_dong, source=source or None, day=day or None,
                        account=account, until=until)
    # The stamped column is what the writing process believed; the owning home's state.db is the truth.
    # Correcting it here fixes what a page shows for rows already in the store, which no write-side change
    # can do. A `profile=` filter still matches the stamped value -- see the note in the store.
    fixed = store.attribute_profiles(rows)
    total = store.recent_count(provider=provider, model=model, since=window,
                               main_only=bool(main_only), key_id=key_id or None, profile=who,
                               billed_only=bool(billed), outcome=outcome or None,
                               min_dong=min_dong, source=source or None, day=day or None,
                               account=account, until=until)
    out = {"fetched_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "count": len(rows), "total": total,
           "page": number, "per": per, "pages": max(1, -(-total // per)), "calls": rows,
           "profile_fixed": fixed, "pulled": pulled, "account": account, "error": pull_error}
    if win:
        out["window"] = dict(win, granularity="call")
    return out


@router.get("/fx")
def get_fx() -> dict[str, Any]:
    """USD and yuan spot rates, for turning Hermes' dollar estimates into the dong the account spends.

    Separate from ``/calls`` because the page wants it once per session while the log refills every
    few minutes, and the shared cache file means provider-usage's status bar and this page cannot
    disagree about the rate they print.
    """
    return {"fx": fx.rates()}


@router.get("/rate")
def get_rate(hours: float = 24.0, profile: Optional[str] = None) -> dict[str, Any]:
    """Self-measured request rate per provider.

    The free tiers this account leans on publish a request limit and return no usage API, so the only
    number that exists is our own count. The page must label it as measured, not as the provider's word.

    ``by_provider`` walks the same window per provider (one query each, plus the rolling-hour loop) and
    ``overall`` re-buckets for the requested profile; both read the call table through its ts index, which
    measured 2 ms for a day of this account's calls.
    """
    span = max(0.25, min(float(hours), 720.0))
    return {"hours": span,
            "by_provider": store.rate_by_provider(span),
            "overall": store.rate_window(span, profile or None)}


@router.get("/quota")
def get_quota(hours: float = 24.0) -> dict[str, Any]:
    """Trần người nhập (Cài đặt → Custom provider) đặt cạnh lưu lượng đo được, chia theo key.

    Hai con số có nguồn khác nhau và payload nói rõ cái nào là cái nào: `used`/`pct` đến từ chính log cuộc
    gọi của home này, `ceiling` là số người dùng gõ vào vì các provider free tier không có endpoint usage
    nào. `alert_mode` đi theo để thanh trạng thái in đúng kiểu người dùng chọn mà không phải đọc file của
    home khác.
    """
    span = max(0.25, min(float(hours), 720.0))
    return {"hours": span, "providers": store.quota_pools(span),
            "alert_mode": cfg.shared()["alert_mode"], "home": str(cfg._profile_home())}


@router.get("/catalog")
def get_catalog(refresh: bool = False, q: Optional[str] = None) -> dict[str, Any]:
    """The model price list, and nothing else.

    This route used to bolt the account's own use and spend onto every offer row, and it could not say
    what it looked like it said: the list is *offers* -- one model sold by many sellers, 903 rows over 323
    model ids, ``gpt-6-astra`` alone by 32 -- while the invoice names no seller at all. So each seller row
    carried the model's whole-account total, and readers took it per-seller. "What do I actually pay for
    the models I reach for" is a per-model question and has its own table now: ``/my-models``.

    What stays is the price watch, which genuinely is about the offers: a snapshot is only possible while
    the prices are in hand, so the read path writes it. A failure there must not cost the user the table
    they asked for, so the watch degrades to "no changes known" and says so rather than turning the tab
    into an error card. ``refresh=1`` still means "re-read the catalogue now".
    """
    def build() -> dict[str, Any]:
        data = rd.catalog(bill._get, force=bool(refresh))
        rows = data.get("models") or []
        watch: dict[str, Any] = {"days": [], "count": 0}
        if rows:
            try:
                store.record_catalog(rows)
                changes = store.catalog_changes()
                by_key: dict[str, list[dict[str, Any]]] = {}
                for c in changes["rows"]:
                    by_key.setdefault(str(c["key"]), []).append(c)
                for m in rows:
                    moved = by_key.get(str(m.get("key")))
                    if moved:
                        m["chg"] = moved
                watch = {"days": changes["days"], "count": changes["count"]}
            except Exception as exc:
                watch = {"days": [], "count": 0, "error": str(exc)[:120]}
        return {"count": len(rows), "total": data.get("count"), "models": rows, "watch": watch,
                "cached_at": data.get("at"), "source": data.get("source"), "error": data.get("error")}

    try:
        payload = build()
    except Exception as exc:
        raise HTTPException(status_code=502, detail="catalog unreachable: %s" % str(exc)[:120]) from exc
    term = (q or "").strip().lower()
    rows = payload["models"] if not term else [
        m for m in payload["models"]
        if term in str(m.get("id") or "").lower()
        or term in str(m.get("name") or "").lower() or term in str(m.get("provider") or "").lower()]
    # The search filter is applied to the built payload, not cached per term: a cache keyed on a text
    # field the user types into grows without bound and buys nothing this side of a second.
    return {**payload, "count": len(rows), "models": rows}


@router.get("/keys/detail")
def get_key_detail(key_id: str, account: Optional[str] = None) -> dict[str, Any]:
    """Budget reset times and limits, which only the per-key route answers correctly.

    ``key_id`` is interpolated into the endpoint path, so it is checked first: an id carrying ``..`` or a
    query string would otherwise make this authenticated GET read some other route with a spend-capable
    token attached.
    """
    if not KEY_ID_RE.match(str(key_id or "")):
        raise HTTPException(status_code=400, detail="key_id is not a key id")
    account = account or _default_account_id()
    get = partial(bill._get, account_id=account)
    try:
        return {"key": rd.key_detail(get, key_id), "models": rd.key_models(get, key_id), "account_id": account}
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="vilao key unreachable: %s" % str(exc)[:120]) from exc


@router.get("/topups")
def get_topups(pages: int = 2, account: Optional[str] = None) -> dict[str, Any]:
    """Every top-up on record: the audit trail behind the ledger invariant the page trusts."""
    account = account or _default_account_id()
    get = partial(bill._get, account_id=account)
    try:
        rows = rd.transactions(get, pages=min(4, max(1, int(pages))))
        identity = rd.me(get)
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="vilao wallet unreachable: %s" % str(exc)[:120]) from exc
    paid = [r for r in rows if r.get("status") == "paid"]
    return {"transactions": rows, "paid_total": round(sum(float(r.get("paid") or 0) for r in paid), 2),
            "paid_count": len(paid), "account": identity, "account_id": account}


@router.get("/keys")
def get_keys(refresh: bool = False, account: Optional[str] = None) -> dict[str, Any]:
    """The account's vilao API keys, for the Vilao mode's per-key filter and row labels."""
    account = account or _default_account_id()
    try:
        rows = rd.keys(partial(bill._get, account_id=account))
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="vilao keys unreachable: %s" % str(exc)[:120]) from exc
    return {"keys": rows, "account_id": account}


@router.get("/matrix")
def get_matrix(days: str = "30") -> dict[str, Any]:
    span = _days(days, 30)
    return {"days": span, "rows": store.matrix(span)}


@router.get("/summary")
def get_summary(days: str = "30", profile: Optional[str] = None,
                source: Optional[str] = None, since: Optional[float] = None,
                until: Optional[float] = None) -> dict[str, Any]:
    """Day series + day×model matrix for the Trend and Log tabs.

    ``source`` separates the two feeds the store mixes: ``hook`` is what Hermes itself called (every
    provider, dollars estimated), ``bill`` is what vilao charged (dong, real). The Log tab reads the first,
    the bill trend reads the second, and "all" is the account total.
    """
    span = _days(days, 30)
    who = profile or None
    win = store.window(since=since, until=until, days=span) if (since or until) else None
    daily = store.daily(span, who, source or None, since=since, until=until)
    matrix = store.matrix(span, who, since=since, until=until)
    out = {"days": span, "summary": _rollup(span, daily), "matrix": matrix,
            "bill": store.bill_span(),
            "profiles": store.profiles_seen(),
            "store_root": str(Path(store.store_path()).parent),
            "sync": _status(), "balance_available": bool(bill.pat())}
    if win:
        out["window"] = dict(win, granularity="call")
        out["summary"]["window"] = out["window"]
        prev = _previous(win["since"], win["until"])
        out["previous"] = _totals(store.daily(span, who, source or None, **prev))
    return out


def _rollup(span: int, rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Totals derived from the same day rows the page draws, so a sum can never disagree with its chart."""
    dong = sum(float(r["dong"] or 0) for r in rows)
    usd = sum(float(r["usd"] or 0) for r in rows)
    tokens = {k: round(sum(float(r[k] or 0) for r in rows))
              for k in ("tokens", "tok_in", "tok_out", "tok_cache_read", "tok_reasoning")}
    spend = [r for r in rows if float(r["dong"] or 0) > 0][-7:]
    return {
        "days": span,
        "calls": sum(int(r["calls"]) for r in rows),
        "dong": round(dong, 2),
        "usd_estimated": round(usd, 6),
        "dong_per_day": round((sum(float(r["dong"]) for r in spend) / len(spend)) if spend else 0.0, 2),
        "tokens": int(tokens["tokens"]), "token_parts": tokens,
        "days_by_date": rows,
        "counts": store.match_states(),
    }


def _price_origin(row: dict, origins: dict) -> Optional[str]:
    """The tier a model's money came from, named even when reprice never wrote a row for it.

    ``price_origin`` is only written by the third-tier reprice. A model that was always billed never needed
    that pass, so its origin row is absent while its money is the real invoice -- the column said "—" about
    a figure it could name. The numbers themselves are the authority: bill first, then a Hermes estimate.
    """
    origin = (origins or {}).get(row.get("model_key") or "")
    if origin:
        return origin
    if float(row.get("dong") or 0) > 0:
        return "bill"
    if float(row.get("usd") or 0) > 0:
        return "hermes"
    return None


@router.get("/log")
def get_log(days: str = "30", profile: Optional[str] = None,
            source: Optional[str] = None, since: Optional[float] = None,
            until: Optional[float] = None) -> dict[str, Any]:
    """Per-model totals from the call log -- every model Hermes touched, not only the billed ones."""
    span = _days(days, 30)
    who = profile or None
    rows = store.usage_by_model(days=span, profile=who, source=source or None,
                                since=since, until=until)
    origins = store.price_origins()
    for row in rows:
        row["price_origin"] = _price_origin(row, origins)
    out = {"days": span, "models": rows}
    if since or until:
        win = store.window(since=since, until=until, days=span)
        out["window"] = dict(win, granularity="call")
        prev = _previous(win["since"], win["until"])
        out["previous"] = _totals(store.usage_by_model(days=span, profile=who,
                                                       source=source or None, **prev))
    return out


@router.get("/my-models")
def get_my_models(days: str = "400", profile: Optional[str] = None) -> dict[str, Any]:
    """Model of mine: one row per model this account used, with what it cost and which instrument said so.

    The window is the whole store by default, not the charts' 365-day cap: "what have I ever paid through
    this model" is the question, and a model last used in August is not a model that stopped costing money.
    ``total_dong`` is the sum of the rows, so the footer can never disagree with the column it totals.
    """
    try:
        span = max(1, min(int(days), store.RETENTION_DAYS))
    except (TypeError, ValueError):
        span = store.RETENTION_DAYS
    rows = store.my_models(days=span, profile=profile or None)
    return {"days": span, "count": len(rows), "rows": rows, "profiles": store.profiles_seen(),
            "total_dong": round(sum(float(r["dong"] or 0) for r in rows), 2),
            "store": str(Path(store.store_path()).parent)}


@router.get("/sessions")
def get_sessions(days: str = "30", profile: Optional[str] = None, limit: int = 60,
                 since: Optional[float] = None, until: Optional[float] = None) -> dict[str, Any]:
    """Per-session rollup of the Hermes log -- what one conversation actually cost.

    Only hook rows carry a session id, so this is a log view by construction: the billing feed has no
    session to group by and is not silently folded in.
    """
    span = _days(days, 30)
    who = profile or None
    rows = store.sessions(span, who, limit, since=since, until=until)
    out = {"days": span, "sessions": rows}
    if since or until:
        out["window"] = dict(store.window(since=since, until=until, days=span), granularity="call")
    return out


@router.get("/keys/health")
def get_key_health(refresh: bool = False) -> dict[str, Any]:
    return ollama.key_health(store._installed_homes(), refresh=refresh)


@router.get("/ollama")
def get_ollama(span: str = "30d", refresh: bool = False) -> dict[str, Any]:
    """Ollama cloud's own meter: what it charged, what is left, and which model it was.

    Provider-side aggregates, deliberately kept out of the call log. ollama.com answers in day buckets
    and per-model groups with no request id of their own, and inventing ``calls`` rows to make them fit
    would collide with the partial unique index that stops a double-fired hook from counting one call
    twice -- a ledger row is a call this plugin observed, not a number someone published.
    """
    want = _span(span)
    return {"span": want,
            "usage": ollama.usage(want, force=bool(refresh)),
            "balance": ollama.balance(force=bool(refresh)),
            "key_configured": bool(ollama.api_key())}


@router.get("/pricing")
def get_pricing(refresh: bool = False) -> dict[str, Any]:
    """Bảng giá tham chiếu: tuổi, độ tươi, và những model chưa khớp được.

    ``refresh=1`` tải lại hai nguồn (tối đa 7 ngày một lần là đủ); mạng hỏng thì trả bảng cũ kèm
    ``stale`` chứ không 502 — một bảng giá cũ vẫn dùng được, một route chết thì không.
    """
    doc = pricing.load(force=bool(refresh))
    rows = doc.get("rows") or []
    unmatched = [r[0] for r in store._connect(store.store_path()).execute(
        "SELECT model_key FROM calls WHERE source='hook' AND COALESCE(est_cost_usd,0)=0"
        " GROUP BY model_key ORDER BY COUNT(*) DESC LIMIT 12")]
    return {"fetched_at": doc.get("fetched_at"), "stale": bool(doc.get("stale")),
            "errors": doc.get("errors") or {}, "rows": len(rows),
            "sources": sorted((doc.get("sources") or {}).keys()),
            "unmatched": unmatched, "origins": store.price_origins()}


@router.get("/pricing/matches")
def get_pricing_matches(days: str = "400", refresh: bool = False) -> dict[str, Any]:
    """Every model in the store, how the third tier matched it, and which models still have no price.

    Three states stay apart on purpose: the table priced the model (reference/free), the table matched it
    while a higher tier already pays for it (bill/hermes -- the invoice wins), or the table does not know
    it. The last group carries nearest candidates; the page turns one into a confirmed alias.
    """
    span = _days(days, 400)
    doc = pricing.load(force=bool(refresh))
    table = doc.get("rows") or []
    by_canon = {str(r.get("canonical_id") or ""): r for r in table}
    applied = store.price_matches()
    origins = store.price_origins()
    pairs = pricing.aliases()
    rows: list[dict[str, Any]] = []
    counts = {"scopes": 0, "models": 0, "bill": 0, "hermes": 0, "reference": 0, "free": 0,
              "ready": 0, "unmatched": 0, "multi": 0, "homes": 0, "providers": 0}
    suggestions: dict[str, list[dict]] = {}
    seen_models: dict[str, dict] = {}
    homes, providers = set(), set()

    def model_info(key: str) -> dict:
        if key not in seen_models:
            live = pricing.match_model(key, doc)
            hit = applied.get(key) or {}
            canonical_id = (live or {}).get("canonical_id") or hit.get("canonical_id")
            price_row = by_canon.get(str(canonical_id or "")) or live or {}
            seen_models[key] = {
                "live": live, "hit": hit, "canonical_id": canonical_id,
                "price_row": price_row, "source": (live or hit).get("source"),
                "alias": pairs.get(pricing.normalize(key)), "matched_now": bool(live),
                "applied_at": hit.get("decided_at")}
        return seen_models[key]

    for m in store.usage_by_scope(days=span):
        key = str(m.get("model_key") or "")
        if not key:
            continue
        info = model_info(key)
        live, canonical_id = info["live"], info["canonical_id"]
        origin = origins.get(key) or ""
        dong = float(m.get("dong") or 0)
        usd = float(m.get("usd") or 0)
        if not origin:
            origin = "bill" if dong > 0 else ("hermes" if usd > 0 else "")
        # This scope's own money decides its tier. One home can pay an invoice for a model while another
        # only has Hermes' estimate for the same id; a single model-level label would hide that.
        if dong > 0:
            state = "bill"
        elif origin == "reference":
            state = "reference"
        elif origin == "free" or (not origin and (live or {}).get("free")):
            state = "free"
        elif usd > 0:
            state = "hermes"
        elif canonical_id:
            state = "ready"
        else:
            state = "unmatched"
        profile = str(m.get("profile") or "")
        provider = str(m.get("provider") or "")
        homes.add(profile)
        providers.add(provider)
        counts["scopes"] += 1
        counts[state] = counts.get(state, 0) + 1
        if state == "unmatched":
            suggestions.setdefault(key, pricing.suggest(key, doc, 3))
        price_row = info["price_row"]
        rows.append({
            "model": key, "profile": profile, "provider": provider,
            "accounts": m.get("accounts") or "", "errors": int(m.get("errors") or 0),
            "calls": int(m.get("calls") or 0), "tokens": int(m.get("tokens") or 0),
            "dong": round(dong, 4), "usd": round(usd, 8),
            "origin": origin or None, "state": state,
            "canonical_id": canonical_id or None, "source": info["source"],
            "alias": info["alias"], "matched_now": info["matched_now"],
            "applied_at": info["applied_at"],
            "input_per_1m_usd": price_row.get("input_per_1m_usd"),
            "output_per_1m_usd": price_row.get("output_per_1m_usd"),
            "cache_read_per_1m_usd": price_row.get("cache_read_per_1m_usd")})
    counts["models"] = len(seen_models)
    counts["multi"] = sum(1 for key in seen_models
                          if sum(1 for r in rows if r["model"] == key) > 1)
    counts["homes"] = len(homes)
    counts["providers"] = len(providers)
    rows.sort(key=lambda r: (r["state"] != "unmatched", r["profile"], r["provider"], -r["calls"]))
    return {"days": span, "fetched_at": doc.get("fetched_at"), "stale": bool(doc.get("stale")),
            "errors": doc.get("errors") or {}, "table_rows": len(table),
            "sources": sorted((doc.get("sources") or {}).keys()),
            "aliases": len(pairs), "counts": counts, "rows": rows, "suggestions": suggestions}


@router.post("/pricing/alias")
def post_pricing_alias(op: dict = Body(...)) -> dict[str, Any]:
    """Save a confirmed model → canonical pairing, then re-run the (idempotent) reprice.

    Only a local file is written; the canonical id must exist in the current table, so a typo cannot
    create a price. `confirm` is required because this changes the money every future call carries.
    """
    body = op or {}
    if body.get("confirm") is not True:
        raise HTTPException(status_code=400, detail="alias needs confirm=true")
    model = str(body.get("model") or "").strip()
    canonical_id = str(body.get("canonical_id") or "").strip()
    if not model or len(model) > 160 or not canonical_id or len(canonical_id) > 160:
        raise HTTPException(status_code=400, detail="model and canonical_id are required")
    doc = pricing.load()
    if pricing.canonical(doc, canonical_id) is None:
        raise HTTPException(status_code=400, detail="canonical_id is not in the price table")
    pricing.save_alias(model, canonical_id)
    return {"saved": {pricing.normalize(model): canonical_id},
            "reprice": store.reprice(pricing)}


@router.post("/pricing/reprice")
def post_pricing_reprice() -> dict[str, Any]:
    """Điền giá tầng ba vào những lượt gọi chưa có hóa đơn lẫn giá Hermes. Idempotent: chạy lại đổi 0 dòng.

    Ghi vào store của chính plugin (không phải vilao), và chỉ vào `est_cost_usd` của dòng chưa khớp hóa đơn.
    """
    return {"reprice": store.reprice(pricing), "pricing_stale": bool(pricing.load().get("stale"))}
@router.get("/activity")
def get_activity(days: str = "30", since: Optional[float] = None,
                 until: Optional[float] = None) -> dict[str, Any]:
    """Hermes' own activity numbers: sessions per surface, background work, tool calls, skill use.

    Read from every profile's ``state.db`` and ``skills/.usage.json`` — the same sources the app's Usage
    panel uses — because the call ledger cannot answer any of them: it has no session rows, aux calls
    never reach a turn hook, and skills are not a model. Two-minute cache, because the tool scan costs
    about half a second across five homes; the payload carries its own ``age_s`` so the page says how
    fresh a number is instead of implying it is live.
    """
    span = _days(days, 30)
    got = store.native_activity(span)
    if since or until:
        # Hermes' own counters are day buckets inside state.db; this route narrows them to whole days and
        # says so, rather than implying a minute-precise filter the source cannot give.
        win = store.window(since=since, until=until, days=span)
        got["native_days"] = span
        got["window"] = dict(win, granularity="day")
        # state.db holds day buckets, not per-call rows, so a "previous window" of the same length cannot
        # be cut off this payload. Null plus a reason beats a delta computed from a different period.
        got["previous"] = None
        got["previous_reason"] = "day-buckets" 
    return got


@router.get("/profiles")
def get_profiles() -> dict[str, Any]:
    """Which homes the shared store actually holds calls for.

    The page needs this to say what it is showing: the store covers every profile, so a home whose plugin
    is not enabled simply does not appear, and an empty number then means "not contributing", not "no use".
    A row with an empty label is the vilao billing feed, which belongs to the account and carries no home.
    """
    return {"profiles": store.profiles_seen(), "store": store.store_path()}


@router.get("/balance")
def get_balance(account: Optional[str] = None) -> dict[str, Any]:
    """Live vilao wallet figures for the Wallet tab, read on demand, plus the local 24 h bill total.

    ``spent_24h`` comes from the store, not vilao: the account has no rolling-24-hour endpoint, and the
    per-call rows already hold every billed dong.
    """
    account = account or _default_account_id()
    try:
        data = bill.account_snapshot(account_id=account)
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="vilao bill unreachable: %s" % str(exc)[:120]) from exc
    return {"balance": data, "account_id": account,
            "spent_24h": store.dong_since(86400.0, account=account or "unknown"),
            "per_key_24h": store.dong_by_key_since(86400.0, account=account or "unknown")}


@router.post("/sync")
def post_sync(days: str = "30", pages: int = DEFAULT_BUDGET, pulse: bool = False,
              restart: bool = False, account: Optional[str] = None) -> dict[str, Any]:
    """Pull up to ``pages`` bill pages now and report the cursor, for one account or for all of them.

    The cursor is the whole point of this route: a deep walk spans hundreds of pages, so it has to be
    driven a few pages per request and RESUME on the next one -- and since wave 2 it resumes per account,
    because two accounts are two invoices. ``restart`` is therefore only ever sent on the first request of
    a run; sending it every time would re-read the same newest pages forever. The 60 s cooldown is per
    account too: a refresh asked for account A no longer gets to refuse account B.

    ``pulse`` is the scheduled refresh: it always starts at the newest page (the durable cursor belongs to
    deep walks, and resuming one would make the refresh read months-old rows and call that current) and
    stops at the first page holding nothing new.

    One account's failure is a line in ``errors``, not a lost page: if every account failed the route
    answers 401/502 as before, because reporting ``started`` with nothing pulled is the silent version of
    the same bug the money columns were fixed for.
    """
    budget = max(1, min(int(pages), MAX_BUDGET))
    span = _days(days, 30)
    wanted = _wanted_accounts(account)
    per, errors, ran = {}, {}, []
    for account_id in wanted:
        cursor = 1 if (restart or pulse) else int(store.get_meta(cursor_key(account_id), "1") or 1)
        slot_key = str(account_id or "")
        if not restart and not pulse and cursor == 1:
            last = _gates.get(slot_key)
            if last and time.time() - float(last) < SYNC_COOLDOWN_S:
                continue
        try:
            result = bill.ingest(store, days=span, start_page=cursor, budget=budget,
                                 fresh_stop=bool(pulse), account_id=account_id)
        except PermissionError as exc:
            errors[str(account_id or "default")] = "rejected: " + str(exc)[:120]
            _states.setdefault(slot_key, {}).update(error=str(exc)[:160], at=time.time(), page=1)
            store.set_meta(cursor_key(account_id), "1")
            continue
        except Exception as exc:
            errors[str(account_id or "default")] = (type(exc).__name__ + ": " + str(exc)[:120])
            _states.setdefault(slot_key, {}).update(error=str(exc)[:160], at=time.time(), page=1)
            continue
        ran.append(account_id)
        per[account_id] = result
        # A pulse reads the newest page and reports page 1 when done, so writing its cursor would rewind a
        # deep walk still in progress. Only real walks move the cursor.
        if not pulse:
            store.set_meta(cursor_key(account_id), str(result["next_page"]))
            _gates[slot_key] = time.time()
        _states.setdefault(slot_key, {}).update(at=time.time(), result=result, error=None,
                                                page=result["next_page"])
    if not ran and not errors:
        return {"started": False, "reason": "cooldown", **status_of(wanted[0]),
                "seconds_left": round(SYNC_COOLDOWN_S - (time.time() - float(_gates.get(str(wanted[0] or "")) or 0)))}
    if errors and not ran:
        detail = next(iter(errors.values()))
        raise HTTPException(status_code=401 if detail.startswith("rejected") else 502,
                            detail=detail[:160])
    return {"started": True, "restart": bool(restart), "pulse": bool(pulse), "days": span,
            "accounts": {str(k): status_of(k) for k in wanted}, "errors": errors,
            "read": sum(int(r.get("read") or 0) for r in per.values()),
            "stored": sum(int(r.get("stored") or 0) for r in per.values()),
            "matched": sum(int(r.get("matched") or 0) for r in per.values()),
            **status_of(wanted[0])}


@router.post("/wallet/topup")
def post_wallet_topup(body: dict = Body(...)) -> dict[str, Any]:
    """Tạo lệnh nạp — write thứ nhất, và nó **không** tự xảy ra: body phải có ``confirm: true``.

    Số tiền do người dùng gõ được gửi nguyên văn (đã kẹp 50.000–10.000.000đ ở tầng client); route không tự
    đổi mệnh giá vì một lệnh nạp sai số là tiền thật.
    """
    if body.get("confirm") is not True:
        raise HTTPException(status_code=400, detail="confirmation required for a top-up")
    try:
        return bill.topup_create(body.get("amount"), confirm=True, account_id=body.get("account") or None)
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)[:140]) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="vilao top-up unreachable: %s" % str(exc)[:120]) from exc


@router.get("/wallet/topup/{transaction_id}")
def get_wallet_topup(transaction_id: str, account: Optional[str] = None) -> dict[str, Any]:
    """Poll một lệnh nạp. Chỉ đọc — trang poll 5 giây một lần tới khi trạng thái kết thúc."""
    try:
        return bill.topup_status(transaction_id, account_id=account or None)
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)[:140]) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="vilao top-up unreachable: %s" % str(exc)[:120]) from exc


@router.post("/keys/{key_id}/subscriptions")
def post_key_subscription(key_id: str, body: dict = Body(...)) -> dict[str, Any]:
    """Đăng ký một offer (provider + model) cho một key — write thứ hai, cũng cần xác nhận lần hai."""
    if body.get("confirm") is not True:
        raise HTTPException(status_code=400, detail="confirmation required for a subscription")
    if not str(body.get("provider_id") or "").strip():
        # Without the seller the write cannot name which offer to subscribe; refuse before the network
        # instead of letting vilao answer a generic error.
        raise HTTPException(status_code=400, detail="provider_id is required to subscribe an offer")
    try:
        return bill.subscribe(key_id, body.get("model_id"), body.get("provider_id"), confirm=True,
                              account_id=body.get("account") or None,
                              password=body.get("password") or None)
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)[:140]) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="vilao subscription unreachable: %s" % str(exc)[:120]) from exc


@router.delete("/keys/{key_id}/subscriptions/{subscription_id}")
def delete_key_subscription(key_id: str, subscription_id: str, confirm: bool = False,
                            account: Optional[str] = None) -> dict[str, Any]:
    if confirm is not True:
        raise HTTPException(status_code=400, detail="confirmation required to remove a subscription")
    try:
        return bill.unsubscribe(key_id, subscription_id, confirm=True, account_id=account or None)
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)[:140]) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="vilao subscription unreachable: %s" % str(exc)[:120]) from exc
