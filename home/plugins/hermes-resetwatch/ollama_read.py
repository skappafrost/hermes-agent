"""Ollama cloud meter: what ollama.com says this account used, next to what it says is left.

Only GETs, and the destination is checked rather than trusted: the key in ``.env`` is the account's own
API key, so an absolute URL that is not https on ollama.com's own host is refused before a header is
built (the same rule ``usage_bill._get`` applies to the vilao PAT).

The shape below is what the API answered on 2026-10-15, not what the docs promise
(``docs.ollama.com/api/usage``):
- the per-model breakdown arrives nested inside ``totals.groups`` while the top-level ``groups`` is empty;
- ``usage_usd`` is legitimately ``0`` for an account running on the included allowance, so a zero is a
  number here, never "missing";
- the newest bucket carries ``partial: true`` -- it is the day still being written;
- ``/api/balance`` returned only ``included``/``purchased`` for this account: the documented
  ``session``/``weekly`` quota objects were absent, so every field on those is optional.
"""
from __future__ import annotations

import importlib.util
import logging
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

RANGES = ("24h", "7d", "30d")
TTL_S = 300.0

def _sibling(name: str, filename: str):
    """Load a module next to this one; the plugin directory is not a package on ``sys.path``."""
    here = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location(name, here / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


_disk = _sibling("resetwatch_disk_cache", "disk_cache.py")
_keys = _sibling("resetwatch_ollama_keys", "ollama_keys.py")
_NS = "ollama"


def _cached(key: str) -> Optional[dict[str, Any]]:
    """One TTL slot per meter, not one slot overall: a page that reads usage and balance in the same
    second must not invalidate either of them. Bản cache nằm trên đĩa, nên khởi động lại host không còn
    trả lại giá 5 giây của một round trip."""
    hit = _disk.read(_NS, key)
    if not hit or hit["stale"]:
        return None
    return dict(hit["payload"], age_s=hit["age"])


def _store(key: str, payload: dict[str, Any]) -> dict[str, Any]:
    _disk.write(_NS, key, payload, TTL_S)
    return dict(payload, age_s=0.0)


def api_key() -> Optional[str]:
    rows = _keys.candidates()
    return rows[0]["token"] if rows else None


def key_health(homes, refresh=False):
    return _keys.inventory(homes, refresh=refresh)


def _get(path: str, params: Optional[dict[str, Any]] = None, selected=None) -> Any:
    return _keys.request(path, params, selected=selected)


def _meter_key(kind, selected):
    import hashlib
    home = hashlib.sha256(str(_keys.current_home()).encode()).hexdigest()[:16]
    # `checked_at` is part of the key: a fresh health probe carries a newer balance, and a cache slot that
    # ignored it would keep serving the old number for its remaining TTL.
    return home + ":" + selected["key_id"] + ":" + str(int(selected.get("checked_at") or 0)) + ":" + kind


_forced: dict = {}


def _force_allowed(key: str) -> bool:
    now = time.time()
    last = float(_forced.get(key) or 0)
    if now - last < _keys.RECHECK_S:
        return False
    _forced[key] = now
    return True


def _stamp(text: Any) -> Optional[float]:
    """ISO-8601 (Z or offset) to epoch; an unparseable stamp stays None rather than landing on 1970."""
    if not text:
        return None
    try:
        return datetime.fromisoformat(str(text).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _nums(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "requests": int(row.get("request_count") or 0),
        "usd": float(row.get("usage_usd") or 0.0),
        "tok_in": int(row.get("input_tokens") or 0),
        "tok_cached": int(row.get("cached_input_tokens") or 0),
        "tok_out": int(row.get("output_tokens") or 0),
    }


def _groups_of(node: dict[str, Any]) -> list:
    """Models appear under ``totals.groups`` on the live API and under the top-level ``groups`` in the
    docs; reading both and preferring whichever has rows is cheaper than betting on one."""
    for key in ("groups",):
        rows = node.get(key)
        if isinstance(rows, list) and rows:
            return rows
    return []


def _model_rows(node: dict[str, Any]) -> list:
    out = []
    for g in _groups_of(node):
        if not isinstance(g, dict):
            continue
        row = {"model": str(g.get("model") or "?")}
        row.update(_nums(g))
        row["tokens"] = row["tok_in"] + row["tok_out"] + row["tok_cached"]
        out.append(row)
    return sorted(out, key=lambda r: (-r["usd"], -r["requests"], -r["tokens"]))


def _day_rows(body: dict[str, Any]) -> list:
    days = []
    for b in body.get("buckets") or []:
        if not isinstance(b, dict):
            continue
        row = {"from": _stamp(b.get("from")), "to": _stamp(b.get("until")),
               "partial": bool(b.get("partial"))}
        row.update(_nums(b))
        row["tokens"] = row["tok_in"] + row["tok_out"] + row["tok_cached"]
        row["label"] = (datetime.fromtimestamp(row["from"]).strftime("%d/%m")
                        if row["from"] else "?")
        row["models"] = _model_rows(b)
        days.append(row)
    return sorted(days, key=lambda r: r["from"] or 0)


def normalize(body: dict[str, Any]) -> dict[str, Any]:
    """The meter's own shape: totals, per-day buckets, per-model rows, and the metadata that says what
    the numbers cover."""
    models = _model_rows(body.get("totals") or {}) or _model_rows(body)
    totals = dict(_nums(body.get("totals") or {}))
    totals["tokens"] = totals["tok_in"] + totals["tok_out"] + totals["tok_cached"]
    totals["models"] = len(models)
    days = _day_rows(body)
    return {
        "range": body.get("range"),
        "scope": body.get("scope"),
        "granularity": body.get("granularity"),
        "from": _stamp(body.get("from")), "until": _stamp(body.get("until")),
        "totals": totals,
        "models": models,
        "days": days,
        "partial_last": bool(days[-1]["partial"]) if days else False,
        "remainder": _nums(body.get("remainder") or {}) if isinstance(body.get("remainder"), dict) else None,
    }


def usage(range_: str = "30d", force: bool = False) -> dict[str, Any]:
    """``/api/usage`` for one window, cached for five minutes. Never raises: an unreadable meter is
    reported in ``error`` so the page still shows whatever else it has."""
    span = range_ if range_ in RANGES else "30d"
    try:
        selected = _keys.select(refresh=force)
        key = _meter_key("usage:" + span, selected)
        allow = _force_allowed(key) if force else False
        hit = _cached(key)
        if hit and not allow:
            return hit
        body = _get("/api/usage", {"range": span, "group_by": "model"}, selected=selected)
        payload = normalize(body)
        payload.update({"ok": True, "range": span, "error": None, "key": _keys.public_key(selected)})
        return _store(key, payload)
    except Exception as exc:
        reason = str(exc) if isinstance(exc, (PermissionError, RuntimeError)) else type(exc).__name__
        return {"ok": False, "range": span, "error": reason[:180],
                "totals": None, "days": [], "models": [], "partial_last": False, "remainder": None}


def balance(force: bool = False) -> dict[str, Any]:
    """``/api/balance``: what is left, in USD, with the period it is measured against. Optional fields
    stay optional -- this account has no session/weekly quota objects at all."""
    try:
        selected = _keys.select(refresh=force)
        key = _meter_key("balance", selected)
        if not force:
            hit = _cached(key)
            if hit:
                return hit
        body = _get("/api/balance", selected=selected)
        inc = body.get("included") or {}
        pur = body.get("purchased") or {}
        per = inc.get("period") or {}
        payload = {
            "ok": True, "error": None,
            "included_usd": inc.get("balance_usd"),
            "allowance_usd": inc.get("allowance_usd"),
            "purchased_usd": pur.get("balance_usd"),
            "period_from": _stamp(per.get("from")), "period_until": _stamp(per.get("until")),
            "session": _quota(inc.get("session")), "weekly": _quota(inc.get("weekly")),
            "key": _keys.public_key(selected),
        }
        return _store(key, payload)
    except Exception as exc:
        reason = str(exc) if isinstance(exc, (PermissionError, RuntimeError)) else type(exc).__name__
        return {"ok": False, "error": reason[:180]}


def _quota(node: Any) -> Optional[dict[str, Any]]:
    if not isinstance(node, dict):
        return None
    return {"remaining_percent": node.get("remaining_percent"), "resets_at": _stamp(node.get("resets_at"))}
