"""Vilao billing client: the real-dong side of the Usage page.

Every read here is a GET. The only writes are the four the user triggers from the page (create a top-up,
poll it, subscribe a model to a key, remove that subscription). The account's Personal Access Token is
full-scope — vilao issues one token per account with no scoping, including ``wallet:write`` — so every
write goes through ``_send``: named paths only, the console's host allowed, and ``confirm=True`` required,
because a mis-click that creates a payable order is not something a UI may do quietly.
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import datetime
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

import httpx

logger = logging.getLogger(__name__)

BASE = "https://vilao.ai/api/v2"
# Writes live on the console's user API, not on v2: the public console calls
# ``POST /api/v1/user/llm/keys/{key}/subscribe`` with ``{provider_id, model_id}``. The v2 path used
# before this constant existed answered 404, which surfaced as "subscription unreachable".
USER_BASE = "https://vilao.ai/api/v1/user"
# The console host, spelled out because the token this module attaches is full-scope. Anything absolute
# that is not https on one of these hosts is refused before a header is built.
ALLOWED_HOSTS = frozenset({"vilao.ai", "www.vilao.ai"})
PAGE_SIZE = 100
MAX_PAGES = 200  # ~20k rows; the account had 7048 at integration time
# Deep offsets on the usage endpoint answer in tens of seconds; a year walk must not die on
# one slow page (it did, at ~90s in, on 2026-10-08).
PAGE_TIMEOUT = httpx.Timeout(90.0, connect=10.0)


def pat() -> Optional[str]:
    """The console PAT, scoped to the profile that is asking."""
    try:
        from agent.secret_scope import get_secret

        value = get_secret("VILAO_PAT")
        if value:
            return str(value)
    except Exception:
        pass
    try:
        from hermes_constants import get_hermes_home

        for line in (get_hermes_home() / ".env").read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith("VILAO_PAT="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return None


def _accounts():
    """The registry, loaded by path. This module runs both as part of the plugin package (agent side) and
    standalone by path (the dashboard plugin host), and only the first has a parent package to import."""
    global _accounts_mod
    if _accounts_mod is None:
        import importlib.util
        from pathlib import Path

        spec = importlib.util.spec_from_file_location(
            "resetwatch_bill_accounts_registry", Path(__file__).resolve().parent / "accounts.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _accounts_mod = mod
    return _accounts_mod


_accounts_mod = None


def tokens() -> list[tuple[Optional[str], str]]:
    """``[(account_id, token)]`` for every enabled account, one entry per account.

    The dedupe is the point, not a tidy-up: five homes share one PAT on this install (measured 2026-10-27
    in ``scratch/accounts_probe.txt``), so listing per home would bill-read the same account five times per
    pulse and queue five writers onto the same rows.

    An empty registry falls back to the profile's own PAT with ``account_id=None`` -- the page must keep
    working exactly as it did before the registry existed, rather than going blank because nobody pressed
    "import" yet.

    ``with_tokens()`` and not ``enabled()``: the public listing hands back a masked tail ("…bc27"), and a
    masked string would be sent as a credential and rejected as an unauthorized one.
    """
    try:
        rows = _accounts().with_tokens()
    except Exception as exc:
        logger.warning("usage page: account registry unreadable, using the profile PAT: %s",
                       "%s: %s" % (type(exc).__name__, str(exc)[:120]))
        rows = []
    out, seen = [], set()
    for row in rows:
        account_id = str(row.get("account_id") or "")
        token = str(row.get("pat") or "")
        if account_id and token and account_id not in seen:
            seen.add(account_id)
            out.append((account_id, token))
    if out:
        return out
    token = pat()
    return [(None, token)] if token else []


def _token_for(account_id: Optional[str] = None) -> str:
    """The PAT for one account. ``account_id=None`` keeps the old meaning: the profile's own secret.

    An unknown id is refused instead of falling back to some other token: silently answering a request for
    account B with account A's credential would print A's wallet under B's name, which is the failure this
    whole wave exists to remove.
    """
    if account_id:
        wanted = str(account_id)
        for aid, token in tokens():
            if aid == wanted and token:
                return token
        raise PermissionError("no PAT in the registry for account %r" % (wanted,))
    token = pat()
    if not token:
        raise PermissionError("VILAO_PAT is not configured for this profile")
    return token


def _ts(created_at: Optional[str]) -> float:
    """ISO-8601 (Z or offset) to epoch seconds; unparseable stamps land on 'now' rather than 1970."""
    if not created_at:
        return time.time()
    text = str(created_at).replace("Z", "+00:00")
    try:
        return datetime.fromisoformat(text).timestamp()
    except ValueError:
        return time.time()


def to_row(item: dict[str, Any]) -> dict[str, Any]:
    """One ``/llm/usage`` entry into the store's bill shape.

    ``consumer_key_id`` is carried as ``bill_key_id``: the account has six keys and the usage feed is
    the only place that says which one a call ran on, so dropping it would make per-key filtering
    impossible after the page is closed.
    """
    tokens = int(item.get("total_tokens") or 0)
    return {
        "ts": _ts(item.get("created_at")),
        "model": item.get("actual_model") or item.get("model_id"),
        "provider": "vilao-ai",
        "session_id": None,
        "platform": None,
        "task": None,
        "api_mode": item.get("provider_type"),
        "finish_reason": "error" if item.get("success") is False else "stop",
        "duration_ms": int(item.get("latency_ms") or 0) or None,
        "ttft_ms": int(item.get("time_to_first_token_ms") or 0) or None,
        "bill_cost_vnd": float(item.get("total_cost") or 0.0),
        "bill_key_id": str(item.get("consumer_key_id") or "") or None,
        "bill_request_id": str(item.get("id") or item.get("request_id") or ""),
        "tok_total": tokens,
        "usage": {
            "input_tokens": int(item.get("input_tokens") or 0),
            "output_tokens": int(item.get("output_tokens") or 0),
            "cache_read_tokens": int(item.get("cache_read_input_tokens") or 0),
            "reasoning_tokens": int(item.get("reasoning_tokens") or 0),
        },
    }


def _key_row(k: dict[str, Any]) -> dict[str, Any]:
    """One ``/llm/keys`` entry. ``id`` is what ``/llm/usage`` calls ``consumer_key_id``."""
    return {
        "id": str(k.get("id") or ""),
        "name": k.get("name"), "key_prefix": k.get("key_prefix"),
        "rate_limit_rpm": k.get("rate_limit_rpm"),
        "total_requests": k.get("total_requests"),
        "total_spent": k.get("total_spent"),
        "subscriptions": len(k.get("subscriptions") or []),
        "active": bool(k.get("active")), "favorite": bool(k.get("favorite")),
        "created_at": k.get("created_at"), "revoked_at": k.get("revoked_at"),
    }


def _get(path: str, params: Optional[dict[str, Any]] = None,
         account_id: Optional[str] = None) -> Any:
    """One authenticated GET, returning the envelope's ``data``.

    ``path`` may be absolute: the model catalogue and the published prices live on the v1 marketplace host
    rather than under ``/api/v2``, and this is the only place that knows how to authenticate a call.

    The token is full-scope, so the destination is validated rather than trusted: an absolute URL only
    counts if its host is the console's own and the scheme is https. Without that check, one caller
    passing a string it built from a request parameter would hand a spend-capable credential to a third
    party, and the plugin would look exactly the same in the logs. The gate is on the path, not on the
    token, so it fires identically for a registry account and for the profile's own PAT.

    ``account_id=None`` keeps the pre-wave-2 meaning (the profile's own secret) so every existing caller --
    ``vilao_read`` bound to this function, the wallet and keys routes -- is unchanged.
    """
    url = str(path) if str(path).startswith("http") else BASE + str(path)
    host = urlsplit(url).netloc.lower()
    if not url.startswith("https://") or host.split(":", 1)[0] not in ALLOWED_HOSTS:
        raise ValueError("refusing to send the PAT to a host other than the console: %r" % host)
    headers = {"Authorization": "Bearer " + _token_for(account_id)}
    # One retry on a transport failure, never on a rejection. Measured 2026-10-28: vilao.ai answered a
    # public GET in 8.7-9.9 s and failed three consecutive reads at `_ssl.c:999 The handshake operation
    # timed out` on three different endpoints — a page built from several reads reported "wallet
    # unreachable" while each read succeeded on its second try. 401/403 is the one failure a retry cannot
    # fix, and retrying it would double the cost of every wrong key.
    for attempt in range(3):
        try:
            resp = httpx.get(url, params=params or {}, timeout=20.0, headers=headers)
            break
        except (httpx.TransportError, httpx.TimeoutException):
            if attempt == 2:
                raise
            time.sleep(0.4 * (attempt + 1))
    if resp.status_code in (401, 403):
        raise PermissionError("vilao rejected the PAT (HTTP %d)" % resp.status_code)
    resp.raise_for_status()
    return (resp.json() or {}).get("data")


_keys_cache: dict[str, dict[str, Any]] = {}
KEYS_TTL_S = 300.0


def list_keys(refresh: bool = False, account_id: Optional[str] = None) -> list[dict[str, Any]]:
    """The API keys of ONE account, cached per account.

    They change when a key is created, not every minute, and the page asks on each filter render to label
    the per-key rows. The cache used to be a single slot, which after wave 2 means account B is served
    account A's key list -- a wrong name beside someone else's money, with no symptom to notice.
    """
    slot = _keys_cache.setdefault(str(account_id or ""), {"at": 0.0, "rows": None})
    age = time.time() - float(slot["at"] or 0)
    if not refresh and slot["rows"] is not None and age < KEYS_TTL_S:
        return list(slot["rows"])
    data = _get("/llm/keys", account_id=account_id) or []
    rows = [_key_row(k) for k in data if isinstance(k, dict)]
    slot.update(at=time.time(), rows=rows)
    return rows


def pull_recent(store, pages: int = 2, hours: float = 48.0,
                account_id: Optional[str] = None) -> dict[str, Any]:
    """Ingest the newest ``pages`` bill pages so a Vilao-mode view is current, then answer from the store.

    The usage endpoint ignores every filter we tried (same 41k ``total_count`` and the same rows for
    ``consumer_key_id``, ``days``, ``success``, ``model_id``), so filtering has to happen here, over a
    window this pull can actually reach. Newest-first means two pages cover the last few minutes of a
    busy account; the walk is idempotent per bill id, so a re-pull costs the reads and nothing else.
    """
    read = stored = 0
    for _page, rows in iter_pages(max(1, int(hours / 24)), start_page=1,
                                  budget=max(1, min(int(pages), 6)), account_id=account_id):
        read += len(rows)
        stored += store.record_bill_rows(rows)
    matched = store.match_rows() if read else 0
    return {"read": read, "stored": stored, "matched": matched, "pages": pages,
            "account_id": account_id}


# A pulse reads the newest two pages -- about a hundred bill rows, which is more than this account
# produces in the cooldown window -- so an idle hour costs no request at all.
AUTO_PULSE_COOLDOWN_S = 90.0
# vilao writes the bill row a moment after the response finishes. Reading immediately is the one way
# this job could still leave the call that triggered it unpriced.
AUTO_PULSE_SETTLE_S = 12.0
AUTO_PULSE_PAGES = 2
AUTO_PULSE_HOURS = 48.0
PULSE_CLAIM_KEY = "bill_pulse_at"

_pulse_gate: dict[str, Any] = {"next": 0.0}
_pulse_lock = threading.Lock()


def auto_pulse(store) -> bool:
    """Price the calls that just happened, whether or not anyone has the Usage page open.

    The call hook is the trigger because it is the only thing guaranteed to run where calls happen: this
    install has five gateways, the desktop app can be closed for hours, and every dong figure in the
    plugin is made from bill rows -- so a row parked at ``local_only`` until somebody opens a tab is the
    page quietly failing to answer its own headline question.

    Two gates keep that off the turn's critical path, and neither does IO: an in-process timestamp that
    holds the window, and a non-blocking lock so a slow pull cannot stack threads. Everything that
    touches the store -- the cross-process claim and the pull -- happens on the daemon thread, after the
    sleep that lets vilao finish writing the row it is about to read.
    """
    now = time.time()
    if now < float(_pulse_gate["next"] or 0) or not _pulse_lock.acquire(blocking=False):
        return False
    _pulse_gate["next"] = now + AUTO_PULSE_COOLDOWN_S

    def scheduled():
        try:
            time.sleep(AUTO_PULSE_SETTLE_S)
            # The claim is store-wide: five gateways and the dashboard host share one window rather than
            # each pulling the same bill and queueing five writers onto the same rows.
            if not store.claim_slot(PULSE_CLAIM_KEY, AUTO_PULSE_COOLDOWN_S):
                return False
            # Every enabled account gets its own read inside that one window, and one rejected PAT cannot
            # stop the others -- the reason lands in `errors` instead of the pulse dying before the money.
            logger.debug("usage page: background bill pulse %s",
                         pull_all(store, days=int(AUTO_PULSE_HOURS / 24), budget=AUTO_PULSE_PAGES))
            return True
        except Exception as exc:
            # Fail-open, and the claim already moved the stamp forward: a stalled network costs one
            # cooldown window rather than a retry storm behind every following call.
            logger.warning("usage page: background bill pulse failed: %s: %s",
                           type(exc).__name__, str(exc)[:160])
            return False
        finally:
            _pulse_lock.release()

    try:
        threading.Thread(target=scheduled, daemon=True, name="resetwatch-bill-pulse").start()
    except Exception as exc:
        _pulse_lock.release()
        logger.warning("usage page: could not start a bill pulse: %s", exc)
        return False
    return True


def account_snapshot(account_id: Optional[str] = None) -> dict[str, Any]:
    """Everything the Wallet tab needs for ONE account, in one round trip: wallet, pending top-ups, keys.

    Read-only by construction -- three GETs, and the account's token is full-scope so no write endpoint is
    ever named here. ``account_id`` is echoed back so a caller that asked several accounts can tell whose
    wallet it is looking at; the token itself never appears in the result.
    """
    out: dict[str, Any] = {"account_id": account_id}
    token = _token_for(account_id)
    with httpx.Client(timeout=20.0, headers={"Authorization": "Bearer " + token}) as client:
        for name, path, params in (
            ("wallet", "/account/balance", None),
            ("pending_topups", "/wallet/transactions", {"status": "pending", "page_size": 5}),
            ("keys", "/llm/keys", None),
        ):
            resp = client.get(BASE + path, params=params)
            if resp.status_code in (401, 403):
                raise PermissionError("vilao rejected the PAT (HTTP %d)" % resp.status_code)
            resp.raise_for_status()
            body = resp.json() or {}
            data = body.get("data")
            if name == "keys" and isinstance(data, list):
                out["keys"] = [_key_row(k) for k in data if isinstance(k, dict)]
            elif name == "pending_topups" and isinstance(data, list):
                out["pending_topups"] = [{
                    "transaction_id": t.get("id"), "amount_expected": t.get("amount_expected"),
                    "currency": t.get("currency"), "created_at": t.get("created_at"),
                    "expires_at": t.get("expires_at"),
                } for t in data if isinstance(t, dict)]
            else:
                out["wallet"] = data or {}
    return out


def iter_pages(days: int, start_page: int = 1, budget: int = 8,
               account_id: Optional[str] = None):
    """Yield up to ``budget`` bill pages, starting at ``start_page``, stopping at the horizon.

    ``start_page`` makes a bounded pull resumable: the route asks for a few pages per request, so no
    single HTTP call can be held open by a long backfill. Two guards on the walk, because ``days`` is
    not trustworthy on this endpoint (a 7-day pull kept returning rows from months back): the horizon
    is enforced from row timestamps, and the budget bounds the work per request.

    Deep offsets answer slowly and a read occasionally exceeds the timeout, so a page is retried once
    before the walk gives up: measured, a 415-page year walk died at page ~95 on a single stall, which
    threw away minutes of already-fetched history.

    One walk reads one account's invoice. Nothing here interleaves two tokens, because the failure mode
    of mixing them is a plausible-looking page with someone else's charges in it.
    """
    token = _token_for(account_id)
    cutoff = time.time() - max(1, int(days)) * 86400
    with httpx.Client(timeout=PAGE_TIMEOUT, headers={"Authorization": "Bearer " + token}) as client:
        for page in range(max(1, int(start_page)), max(1, int(start_page)) + max(1, int(budget))):
            items = _page(client, page, days)
            if not items:
                return
            rows = [to_row(item) for item in items if isinstance(item, dict)]
            fresh = [row for row in rows if float(row["ts"]) >= cutoff]
            if fresh:
                # Tagged HERE, at the one place a page becomes store rows, because `ingest` is not the
                # only reader: `pull_recent` (the pulse, and `pull_all` above it) walks this same
                # generator. Measured on the live invoice 2026-10-28, a pulse that tagged only inside
                # `ingest` re-read 100 charges and left every one of them with `bill_account` NULL --
                # an untagged charge has no owner, so per-account money silently stops growing.
                for row in fresh:
                    row["bill_account"] = account_id
                yield page, fresh
            if len(rows) < PAGE_SIZE or len(fresh) < len(rows):
                return


def _page(client, page: int, days: int) -> list:
    """One usage page, retried once on a transport failure."""
    last: Optional[Exception] = None
    for attempt in range(2):
        try:
            resp = client.get(f"{BASE}/llm/usage",
                              params={"page": page, "page_size": PAGE_SIZE, "days": days})
            if resp.status_code in (401, 403):
                raise PermissionError("vilao rejected the PAT (HTTP %d)" % resp.status_code)
            resp.raise_for_status()
            return (resp.json() or {}).get("data") or []
        except (httpx.TimeoutException, httpx.NetworkError, ValueError) as exc:
            # ValueError: a stalled response often arrives truncated, so the JSON parse fails too.
            last = exc
            time.sleep(1.5 * (attempt + 1))
    raise last


def ingest(store, days: int = 30, *, full: bool = False, start_page: int = 1,
           budget: int = 8, fresh_stop: bool = False,
           account_id: Optional[str] = None) -> dict[str, Any]:
    """Pull up to ``budget`` bill pages into ``store`` and pair what arrived.

    The store is passed in rather than imported: this module is loaded both as part of the plugin
    package (agent side) and standalone by path (the dashboard plugin host), and only the first has a
    parent package to import from.

    Returns the next cursor and whether the walk reached the horizon, so the caller can drive a long
    backfill a few pages per request. Idempotent per row (``bill_request_id`` is unique), so an
    interrupted pull simply resumes and a re-run costs only the new pages.

    ``fresh_stop`` ends the walk at the first page holding nothing new. Rows arrive newest-first, so
    that page is the frontier, and a poll that kept walking would re-read the whole horizon every
    five minutes.

    Every row that came from this account's invoice carries its ``account_id`` by the time it reaches the
    store -- :func:`iter_pages` puts it there, so the pulse path gets the same guarantee as this one. The
    id, not the label: labels are editable, history is not, and a per-account money column built on a
    label would move when somebody renames an account.
    """
    horizon = 3650 if full else max(1, int(days))
    read = stored = matched = 0
    pages_seen = 0
    last_page = start_page
    done = False
    for page, rows in iter_pages(horizon, start_page=start_page, budget=budget, account_id=account_id):
        pages_seen += 1
        last_page = page
        read += len(rows)
        new = store.record_bill_rows(rows)
        stored += new
        if fresh_stop and new == 0:
            done = True
            break
    # Pair once per request, not per page: pairing re-reads every unclaimed row, so doing it inside
    # the page loop costs pages x rows and stalls a full backfill.
    matched = store.match_rows()
    done = done or pages_seen < budget
    if done:
        last_page = 1
    return {"read": read, "stored": stored, "matched": matched, "done": done,
            "next_page": last_page, "pages": pages_seen, "account_id": account_id}


def pull_all(store, days: int = 2, budget: int = 2) -> dict[str, Any]:
    """Read every enabled account's newest bill pages, one account at a time.

    Two reasons this is not one loop over the registry. A dead PAT must not cost the healthy accounts
    their money: each round has its own try/except and its reason lands in ``errors``, so the page can say
    "tài khoản B: PAT bị từ chối" instead of showing a store that quietly stopped growing. And an account
    listed by two homes is read once -- reading it twice queues two writers onto the same rows for nothing.

    It walks through ``pull_recent`` rather than ``ingest`` so the pulse and the route share one bounded
    read per account, and the cooldown/claim split belongs to the cursor work that follows.
    """
    per, errors, seen = [], {}, set()
    for account_id, _token in tokens():
        key = str(account_id or "")
        if key in seen:
            continue
        seen.add(key)
        slot = key or "profile"
        try:
            per.append(pull_recent(store, pages=budget, hours=max(1, int(days)) * 24.0,
                                   account_id=account_id))
        except PermissionError as exc:
            errors[slot] = "rejected: " + str(exc)[:80]
        except Exception as exc:
            errors[slot] = type(exc).__name__ + ": " + str(exc)[:80]
        if slot in errors:
            # The component that failed says why, out loud. Returning the reason in a dict is only useful
            # if somebody reads the dict; a pulse that quietly stopped pricing calls used to be invisible
            # until the page disagreed with the wallet.
            logger.warning("usage page: bill pull failed for %s: %s",
                           account_id or "the profile PAT", errors[slot])
    return {"accounts": per, "errors": errors,
            "read": sum(int(p.get("read") or 0) for p in per),
            "stored": sum(int(p.get("stored") or 0) for p in per),
            "matched": sum(int(p.get("matched") or 0) for p in per)}


# --------------------------------------------------------------------------- #
# Writes: đúng bốn endpoint, và mỗi cái cần `confirm=True`
# --------------------------------------------------------------------------- #
# Token vilao là full-scope kể cả `wallet:write`, nên lớp này là chỗ duy nhất trong plugin được phép POST/
# DELETE. Ba rule giữ nó hẹp: chỉ ba đường dẫn viết được nêu tên dưới đây, mọi lần gọi phải có
# `confirm=True` (một cú click lạc không thể tạo lệnh nạp), và đích đến qua đúng cổng host của `_get`.
TOPUP_MIN_VND = 50_000
TOPUP_MAX_VND = 10_000_000
_TX_RE = __import__("re").compile(r"^[A-Za-z0-9_-]{1,64}$")
_KEY_RE = __import__("re").compile(r"^[A-Za-z0-9._-]{1,64}$")
_MODEL_RE = __import__("re").compile(r"^[A-Za-z0-9._:/-]{1,140}$")
_PROVIDER_RE = __import__("re").compile(r"^[A-Za-z0-9_-]{8,64}$")


def _send(method: str, path: str, payload: Optional[dict[str, Any]] = None,
          account_id: Optional[str] = None) -> Any:
    """One authenticated write, and the only one in this plugin."""
    url = str(path) if str(path).startswith("http") else BASE + str(path)
    host = urlsplit(url).netloc.lower()
    if not url.startswith("https://") or host.split(":", 1)[0] not in ALLOWED_HOSTS:
        raise ValueError("refusing to send the PAT to a host other than the console: %r" % host)
    resp = httpx.request(method, url, json=payload, timeout=20.0,
                         headers={"Authorization": "Bearer " + _token_for(account_id)})
    if resp.status_code in (401, 403):
        # The console's message is the diagnosis ("password required" vs "invalid token"); a bare 401 left
        # the reader guessing between a read-only PAT, a missing transaction password and an expired token.
        detail = ""
        try:
            body = resp.json() or {}
            detail = str(body.get("message") or body.get("detail") or body.get("error") or "")[:160]
        except Exception:
            detail = (resp.text or "")[:160]
        raise PermissionError("vilao rejected the PAT (HTTP %d)%s"
                              % (resp.status_code, (": " + detail) if detail else ""))
    if resp.status_code >= 400:
        # The status and the console's own message are the whole diagnosis; a bare status code turned a
        # 404 path and a rejected payload into the same "unreachable" line for a day.
        detail = ""
        try:
            body = resp.json() or {}
            detail = str(body.get("message") or body.get("detail") or body)[:180]
        except Exception:
            detail = (resp.text or "")[:180]
        raise RuntimeError("vilao HTTP %d: %s" % (resp.status_code, detail))
    return (resp.json() or {}).get("data")


def _confirmed(confirm: Any) -> None:
    if confirm is not True:
        raise ValueError("this write needs confirm=True: it spends or subscribes money")


def _qr_of(body: dict[str, Any]) -> Optional[str]:
    """Chỉ nhận data-URL ảnh hoặc https trên chính console; thứ khác trả None thay vì đưa vào <img>."""
    for key in ("qr_code", "qr_data_url", "qr_url", "payment_url"):
        value = str((body or {}).get(key) or "").strip()
        if not value:
            continue
        if value.startswith("data:image/"):
            return value
        if value.startswith("https://"):
            host = urlsplit(value).netloc.lower().split(":", 1)[0]
            if host in ALLOWED_HOSTS:
                return value
    return None


def topup_create(amount_vnd: Any, confirm: Any = False, account_id: Optional[str] = None) -> dict[str, Any]:
    """Tạo một lệnh nạp. Trả đúng số tiền đã gửi, không tự đổi mệnh giá."""
    try:
        amount = int(amount_vnd)
    except (TypeError, ValueError):
        raise ValueError("amount must be an integer number of dong") from None
    if not (TOPUP_MIN_VND <= amount <= TOPUP_MAX_VND):
        raise ValueError("amount must be between 50.000 and 10.000.000 dong")
    _confirmed(confirm)
    body = _send("POST", "/wallet/topup", {"amount": amount}, account_id) or {}
    return {"transaction_id": str(body.get("id") or body.get("transaction_id") or ""),
            "amount": amount, "qr": _qr_of(body),
            "expires_at": body.get("expires_at"), "status": str(body.get("status") or "pending")}


def topup_status(transaction_id: str, account_id: Optional[str] = None) -> dict[str, Any]:
    tx = str(transaction_id or "").strip()
    if not _TX_RE.match(tx):
        raise ValueError("transaction_id is not a transaction id")
    body = _send("GET", "/wallet/topup/" + tx, None, account_id) or {}
    return {"transaction_id": tx, "status": str(body.get("status") or "unknown"),
            "amount_actual": body.get("amount_actual"), "expires_at": body.get("expires_at")}


def subscribe(key_id: str, model_id: str, provider_id: str, confirm: Any = False,
              account_id: Optional[str] = None, password: Any = None) -> dict[str, Any]:
    """Subscribe one OFFER (provider + model) to a consumer key, the way the console does it.

    ``provider_id`` is not optional: one model_id is sold by several providers, and the write API picks
    the seller from that UUID. Sending only ``model_id`` cannot name the offer.
    """
    key, model = str(key_id or "").strip(), str(model_id or "").strip()
    provider = str(provider_id or "").strip()
    if not _KEY_RE.match(key):
        raise ValueError("key_id is not a key id")
    if not _MODEL_RE.match(model):
        raise ValueError("model_id is not a model id")
    if not _PROVIDER_RE.match(provider):
        raise ValueError("provider_id is not a provider id")
    _confirmed(confirm)
    payload: dict[str, Any] = {"provider_id": provider, "model_id": model}
    # Optional on the console's own call: some subscriptions are password-gated. It is sent only when the
    # user typed one, lives only in this request, and is never stored or logged.
    secret = str(password or "")
    if secret:
        if len(secret) > 200:
            raise ValueError("password is too long")
        payload["password"] = secret
    body = _send("POST", USER_BASE + "/llm/keys/%s/subscribe" % key, payload, account_id) or {}
    return {"subscription_id": str(body.get("id") or ""), "key_id": key,
            "model_id": model, "provider_id": provider}


def unsubscribe(key_id: str, subscription_id: str, confirm: Any = False,
                account_id: Optional[str] = None) -> dict[str, Any]:
    key, sub = str(key_id or "").strip(), str(subscription_id or "").strip()
    if not _KEY_RE.match(key) or not _TX_RE.match(sub):
        raise ValueError("key_id or subscription_id is malformed")
    _confirmed(confirm)
    _send("DELETE", USER_BASE + "/llm/keys/%s/subscribe/%s" % (key, sub), None, account_id)
    return {"key_id": key, "subscription_id": sub, "removed": True}
