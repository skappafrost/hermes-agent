"""Read-only discovery and health checks for configured Ollama cloud credentials."""
from __future__ import annotations

import hashlib
import math
import re
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from dotenv import dotenv_values
import yaml

KEY_NAMES = ("OLLAMA_API_KEY", "HERMES_CUSTOM_OLLAMA_CLOUD_AI_API_KEY")
BASE = "https://ollama.com"
TTL_S = 300
RECHECK_S = 10
_TIMEOUT = httpx.Timeout(10.0, connect=5.0)
_health = {}
_lock = threading.RLock()


def current_home():
    from hermes_constants import get_hermes_home
    return Path(get_hermes_home()).resolve()


def _official(url):
    try:
        u = urlsplit(str(url))
        return (u.scheme == "https" and u.hostname in ("ollama.com", "www.ollama.com")
                and u.port in (None, 443) and not u.username and not u.password)
    except ValueError:
        return False


def _url(path):
    if path not in ("/api/balance", "/api/usage") or not _official(BASE):
        raise ValueError("Ollama meter only permits HTTPS balance/usage reads on ollama.com")
    return BASE + path


def _scope_values(home):
    from agent.secret_scope import build_profile_secret_scope
    # Re-resolving arbitrary aliases through get_secret can read process-global prefixes.
    return build_profile_secret_scope(home)


def candidates(home=None):
    home = Path(home).resolve() if home is not None else current_home()
    env = dotenv_values(home / ".env", interpolate=False)
    try:
        scoped = _scope_values(home)
    except (ImportError, OSError, RuntimeError):
        scoped = {}
    names = list(KEY_NAMES)
    try:
        config = yaml.safe_load((home / "config.yaml").read_text(encoding="utf-8")) or {}
    except FileNotFoundError:
        config = {}
    except (OSError, yaml.YAMLError):
        raise RuntimeError("Ollama configuration cannot be read") from None
    if not isinstance(config, dict) or not isinstance(config.get("providers", {}), dict):
        raise RuntimeError("Ollama configuration has an invalid shape")
    inline = []
    for pid, body in config.get("providers", {}).items():
        if not isinstance(body, dict):
            continue
        endpoint = body.get("base_url") or body.get("api") or body.get("base_url_http") or ""
        if not _official(endpoint):
            continue
        custom = "HERMES_CUSTOM_" + re.sub(r"[^A-Z0-9]", "_", str(pid).upper()) + "_API_KEY"
        for name in (body.get("key_env"), body.get("api_key_env"), custom):
            if name and name not in names:
                names.append(name)
        if body.get("api_key"):
            inline.append(("config.yaml:providers." + str(pid) + ".api_key", body["api_key"]))
    rows = {}
    for name in names:
        for source, value in (("secret_scope", scoped.get(name)), (".env", env.get(name))):
            if not value:
                continue
            token = str(value).strip()
            key_id = hashlib.sha256(token.encode()).hexdigest()[:24]
            row = rows.setdefault(key_id, {"key_id": key_id, "token": token, "variables": [], "sources": []})
            if name not in row["variables"]:
                row["variables"].append(name)
            origin = source + ":" + name
            if origin not in row["sources"]:
                row["sources"].append(origin)
    for name, value in inline:
        token = str(value).strip()
        key_id = hashlib.sha256(token.encode()).hexdigest()[:24]
        row = rows.setdefault(key_id, {"key_id": key_id, "token": token, "variables": [], "sources": []})
        row["variables"].append(name)
        row["sources"].append(name)
    return list(rows.values())


def public_key(row):
    token = row["token"]
    return {"key_id": row["key_id"], "tail": "…" + token[-4:] if len(token) > 8 else "…",
            "variables": list(row["variables"]), "sources": list(row["sources"])}


def _status(code):
    if code in (401, 403):
        return "rejected"
    if code == 429:
        return "rate_limited"
    return "unavailable" if code >= 500 else "unexpected_response"


def _num(value):
    return value if type(value) in (int, float) and math.isfinite(value) else _MISSING


_MISSING = object()


def _clean_balance(body):
    """Chỉ giữ những ô đã dùng và đúng kiểu; một trường lạ không được đi tiếp vào payload.

    Một key hợp lệ trả về đúng shape; một proxy méo trả về chuỗi ở bất kỳ ô nào thì cả phép đo không còn
    nghĩa, và trả nguyên body là đường một credential phản chiếu lọt ra ngoài.
    """
    if not isinstance(body, dict):
        return None
    out = {}
    for name in ("included", "purchased"):
        part = body.get(name)
        if part is None:
            continue
        if not isinstance(part, dict):
            return None
        cleaned = {}
        for field in ("balance_usd", "allowance_usd"):
            if field not in part:
                continue
            value = _num(part.get(field))
            if value is _MISSING:
                return None
            cleaned[field] = value
        if name != "included":
            out[name] = cleaned
            continue
        for field in ("session", "weekly"):
            quota = part.get(field)
            if quota is None:
                continue
            if not isinstance(quota, dict):
                return None
            kept = {}
            for k in ("remaining_percent", "resets_at"):
                if k in quota:
                    kept[k] = quota[k]
            if "remaining_percent" in kept and _num(kept["remaining_percent"]) is _MISSING:
                return None
            cleaned[field] = kept
        period = part.get("period")
        if period is not None:
            if not isinstance(period, dict):
                return None
            cleaned["period"] = {k: period[k] for k in ("from", "until") if k in period}
        out[name] = cleaned
    if not isinstance(out.get("included", {}).get("balance_usd"), (int, float)):
        return None
    return out


def probe(row, refresh=False):
    url = _url("/api/balance")
    with _lock:
        now = time.time()
        hit = _health.get(row["key_id"])
        if hit and now - hit["checked_at"] < (RECHECK_S if refresh else TTL_S):
            return hit
        result = {"status": "unreachable", "http_status": None, "checked_at": now}
        try:
            response = httpx.get(url, headers={"Authorization": "Bearer " + row["token"]},
                                 timeout=_TIMEOUT, follow_redirects=False)
            result["http_status"] = response.status_code
            result["status"] = _status(response.status_code)
            if response.status_code == 200:
                try:
                    cleaned = _clean_balance(response.json())
                except ValueError:
                    cleaned = None
                if cleaned is not None:
                    result.update(status="valid", balance=cleaned)
                else:
                    result["status"] = "unexpected_response"
        except httpx.RequestError:
            pass
        except (ValueError, TypeError):
            result["status"] = "unexpected_response"
        _health[row["key_id"]] = result
        for key in list(_health):
            if now - _health[key]["checked_at"] > TTL_S:
                del _health[key]
        return result


def select(home=None, refresh=False):
    rows = candidates(home)
    if not rows:
        raise PermissionError("No Ollama key configured for this home")
    reasons = []
    for row in rows:
        health = probe(row, refresh)
        if health["status"] == "valid":
            return dict(row, balance=health["balance"], checked_at=health["checked_at"])
        reasons.append(health["status"] + (" HTTP %s" % health["http_status"] if health["http_status"] else ""))
    message = "; ".join(sorted(set(reasons)))
    if all(probe(row)["status"] == "rejected" for row in rows):
        raise PermissionError("Ollama: " + message)
    raise RuntimeError("Ollama: " + message)


def request(path, params=None, selected=None):
    url = _url(path)
    row = selected if selected is not None else select()
    if path == "/api/balance":
        return row["balance"]
    try:
        response = httpx.get(url, params=params or {}, headers={"Authorization": "Bearer " + row["token"]},
                             timeout=_TIMEOUT, follow_redirects=False)
    except httpx.RequestError:
        raise RuntimeError("Ollama meter unreachable") from None
    if response.status_code != 200:
        if response.status_code in (401, 403):
            with _lock:
                _health[row["key_id"]] = {"status": "rejected", "http_status": response.status_code,
                                           "checked_at": time.time()}
            raise PermissionError("Ollama rejected the key (HTTP %s)" % response.status_code)
        raise RuntimeError("Ollama meter HTTP %s" % response.status_code)
    try:
        return response.json()
    except ValueError:
        raise RuntimeError("Ollama meter returned invalid JSON") from None


def inventory(homes, refresh=False):
    rows, errors, ids = [], [], set()
    for label, home in homes:
        try:
            found = candidates(home)
        except (OSError, ValueError, RuntimeError, yaml.YAMLError, AttributeError) as exc:
            errors.append({"home": label, "error": type(exc).__name__})
            continue
        selected = False
        for row in found:
            health = probe(row, refresh)
            chosen = not selected and health["status"] == "valid"
            selected = selected or chosen
            rows.append(dict(public_key(row), home=label, home_path=str(home), selected=chosen,
                             status=health["status"], http_status=health["http_status"],
                             checked_at=health["checked_at"]))
            ids.add(row["key_id"])
    return {"keys": rows, "distinct_keys": len(ids), "errors": errors, "ttl_s": TTL_S,
            "recheck_s": RECHECK_S, "endpoint": BASE + "/api/balance"}
