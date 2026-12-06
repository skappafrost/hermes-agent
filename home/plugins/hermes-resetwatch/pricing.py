"""Bảng giá tham chiếu: OpenRouter + models.dev, tải về đĩa, làm mới mỗi tuần.

Đây là tầng thứ ba của giá (spec mục 4): chỉ dùng khi lượt gọi không có hóa đơn vilao và Hermes cũng không
đọc được giá từ metadata. Hai nguồn đều công khai, không cần key; đích đến được kiểm bằng allowlist trước
khi gọi, và bảng cũ được giữ khi mạng hỏng — một bảng giá cũ còn tốt hơn một trang trắng.

Không bao giờ ném ra ngoài: `load()` trả `stale: true` + `errors` thay vì làm sập route đọc giá.
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any, Optional

import httpx

SOURCES = (
    ("openrouter", "https://openrouter.ai/api/v1/models"),
    ("modelsdev", "https://models.dev/api.json"),
)
ALLOWED_HOSTS = frozenset({"openrouter.ai", "models.dev"})
TTL_S = 7 * 86400
TIMEOUT = httpx.Timeout(20.0, connect=10.0)
MAX_BYTES = 8 * 1024 * 1024

_SUFFIX = re.compile(r"(:free|:nitro|:extended|:beta|-latest|-preview|-\d{8})$")
_QUANT = re.compile(r"-(q\d[\w.-]*|fp8|fp16|bf16|int4[\w.-]*|awq)$")


def _root() -> Path:
    try:
        from hermes_constants import get_default_hermes_root

        return Path(get_default_hermes_root())
    except Exception:
        return Path(os.environ.get("HERMES_HOME") or ".")

def path() -> Path:
    return _root() / "plugin-data" / "resetwatch" / "pricing" / "table.json"


def aliases_path() -> Path:
    return path().parent / "aliases.json"


def _public(url: str) -> bool:
    from urllib.parse import urlsplit

    u = urlsplit(url)
    return u.scheme == "https" and u.hostname in ALLOWED_HOSTS


def _num(value: Any) -> Optional[float]:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if out >= 0 else None


def normalize(model: Any) -> str:
    """Chuẩn hoá một model id để so khớp: bỏ vendor, tag, hậu tố ngày/phiên bản và lượng tử hoá.

    `claude-sonnet-4-20260101`, `claude-sonnet-4-latest` và `anthropic/claude-sonnet-4` là một model; một
    id không khớp sau khi chuẩn hoá thì trả None chứ không đoán — giá sai tệ hơn không có giá.
    """
    name = str(model or "").strip().lower()
    if not name:
        return ""
    if "/" in name:
        name = name.rsplit("/", 1)[1]
    changed = True
    while changed:
        changed = False
        for pattern in (_SUFFIX, _QUANT):
            stripped = pattern.sub("", name)
            if stripped != name:
                name, changed = stripped, True
    return name.strip(" -_")


def _row_openrouter(item: dict) -> Optional[dict]:
    mid = str(item.get("id") or "").strip()
    if not mid:
        return None
    pricing = item.get("pricing") or {}
    free = mid.endswith(":free")
    per_m = lambda v: None if v is None else (float(v) * 1_000_000 if _num(v) is not None else None)  # noqa: E731
    return {"canonical_id": mid, "vendor": mid.split("/", 1)[0] if "/" in mid else "",
            "model": normalize(mid), "source": "openrouter", "free": free,
            "input_per_1m_usd": 0.0 if free else per_m(pricing.get("prompt")),
            "output_per_1m_usd": 0.0 if free else per_m(pricing.get("completion")),
            "cache_read_per_1m_usd": 0.0 if free else per_m(pricing.get("input_cache_read"))}


def _rows_modelsdev(body: dict) -> list[dict]:
    out = []
    for vendor, entry in (body or {}).items():
        models = (entry or {}).get("models") if isinstance(entry, dict) else None
        if not isinstance(models, dict):
            continue
        for mid, meta in models.items():
            cost = (meta or {}).get("cost") if isinstance(meta, dict) else None
            if not isinstance(cost, dict):
                continue
            out.append({"canonical_id": str(mid), "vendor": str(vendor), "model": normalize(mid),
                        "source": "modelsdev", "free": False,
                        "input_per_1m_usd": _num(cost.get("input")),
                        "output_per_1m_usd": _num(cost.get("output")),
                        "cache_read_per_1m_usd": _num(cost.get("cache_read"))})
    return out


def refresh() -> dict[str, Any]:
    """Tải cả hai nguồn; nguồn nào hỏng thì giữ bảng cũ và ghi `errors` (không có chuỗi exception)."""
    rows, errors, fetched = [], {}, {}
    old = _read()
    by_source = {r.get("source"): r for r in (old.get("rows") or [])} if old else {}
    for source, url in SOURCES:
        if not _public(url):
            errors[source] = "host not allowed"
            continue
        try:
            resp = httpx.get(url, timeout=TIMEOUT, follow_redirects=False,
                             headers={"Accept": "application/json"})
            if resp.status_code != 200:
                errors[source] = "HTTP %d" % resp.status_code
                continue
            body = resp.json()
            if not isinstance(body, (dict, list)):
                errors[source] = "unexpected shape"
                continue
            if source == "openrouter":
                got = [r for r in (_row_openrouter(i) for i in (body.get("data") or [])) if r]
            else:
                got = _rows_modelsdev(body)
            if not got:
                errors[source] = "no rows"
                continue
            rows.extend(got)
            fetched[source] = time.time()
        except (httpx.HTTPError, ValueError, TypeError):
            errors[source] = "unreachable"
    if not rows:
        return dict(old or {"fetched_at": 0.0, "rows": []}, stale=True, errors=errors)
    doc = {"fetched_at": time.time(), "rows": rows, "sources": fetched,
           "errors": errors, "stale": False}
    path().parent.mkdir(parents=True, exist_ok=True)
    tmp = path().with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path())
    return doc


def _read() -> Optional[dict]:
    try:
        return json.loads(path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def load(force: bool = False) -> dict[str, Any]:
    doc = _read()
    fresh = bool(doc) and time.time() - float(doc.get("fetched_at") or 0) < TTL_S
    if doc and fresh and not force:
        return dict(doc, stale=False)
    if not doc:
        return refresh()
    out = refresh() if force else doc
    if not out.get("rows"):
        out = doc
    # A failed forced refresh already marked itself stale; that verdict must survive the TTL comparison
    # below, or the page would claim a week-old table is fresh because it failed to replace it.
    return dict(out, stale=bool(out.get("stale")) or not fresh)


def save_alias(model: Any, canonical: Any) -> None:
    slug = normalize(model)
    target = str(canonical or "").strip()
    if not slug or not target:
        return
    doc = {}
    try:
        doc = json.loads(aliases_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        doc = {}
    doc[slug] = target[:120]
    aliases_path().parent.mkdir(parents=True, exist_ok=True)
    aliases_path().write_text(json.dumps(doc, ensure_ascii=False, sort_keys=True), encoding="utf-8")


def aliases() -> dict:
    """The confirmed pairings, keyed by normalized slug. Read-only view for the audit page."""
    return _aliases()


def canonical(doc: Optional[dict], canonical_id: Any) -> Optional[dict]:
    """The table row a canonical id names, or None. The alias route refuses what this cannot find."""
    target = str(canonical_id or "").strip()
    if not target:
        return None
    for row in (doc if doc is not None else load()).get("rows") or []:
        if str(row.get("canonical_id") or "") == target:
            return row
    return None


_TOKEN_SPLIT = re.compile(r"[^a-z0-9]+")


def _tokens(text: Any) -> set:
    # Version digits are dropped: claude-sonnet-4 and claude-sonnet-4.5 are the same family, and the digit
    # is exactly what a normalizer is meant to forgive.
    return {t for t in _TOKEN_SPLIT.split(normalize(text)) if len(t) > 1 and not t.isdigit()}


def suggest(model: Any, doc: Optional[dict] = None, limit: int = 3) -> list[dict]:
    """The nearest rows for an unmatched id, with a score and the reason it was offered.

    Token overlap over the normalized names, lifted when one name is a prefix of the other, plus a small
    bonus when the vendor agrees. A suggestion is a question, never an automatic alias: a wrong pairing
    writes a wrong price into every future call, and only the user knows which model was meant.
    """
    doc = doc if doc is not None else load()
    raw = str(model or "").strip()
    slug = normalize(raw)
    if not slug:
        return []
    mine = _tokens(slug)
    vendor = raw.split("/", 1)[0].lower() if "/" in raw else ""
    best: dict[str, dict] = {}
    for row in doc.get("rows") or []:
        cand = str(row.get("canonical_id") or "")
        theirs = _tokens(cand)
        if not cand or not theirs:
            continue
        shared = mine & theirs
        row_model = str(row.get("model") or "")
        prefix = bool(row_model) and (slug.startswith(row_model) or row_model.startswith(slug))
        if not shared and not prefix:
            continue
        score = len(shared) / float(len(mine | theirs) or 1)
        reason, n = "tokens", len(shared)
        if prefix:
            score, reason = max(score, 0.6), "prefix"
        if vendor and vendor == str(row.get("vendor") or "").lower():
            score = min(1.0, score + 0.05)
        if score < 0.34:
            continue
        hit = {"canonical_id": cand, "source": row.get("source"), "free": bool(row.get("free")),
               "input_per_1m_usd": row.get("input_per_1m_usd"),
               "output_per_1m_usd": row.get("output_per_1m_usd"),
               "cache_read_per_1m_usd": row.get("cache_read_per_1m_usd"),
               "score": round(score, 3), "reason": reason, "shared": n}
        old = best.get(cand)
        if old is None or hit["score"] > old["score"]:
            best[cand] = hit
    return sorted(best.values(), key=lambda r: (-r["score"], r["canonical_id"]))[:max(1, int(limit))]


def _aliases() -> dict:
    try:
        raw = json.loads(aliases_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {str(k): str(v) for k, v in raw.items()} if isinstance(raw, dict) else {}


def match_model(model: Any, doc: Optional[dict] = None) -> Optional[dict]:
    """Khớp một model id với bảng; `:free` và namespace `free/` là 0 ngay, không tra bảng."""
    raw = str(model or "").strip().lower()
    if not raw:
        return None
    if raw.endswith(":free") or raw.startswith("free/"):
        return {"canonical_id": raw, "vendor": "", "model": normalize(raw), "source": "free",
                "free": True, "input_per_1m_usd": 0.0, "output_per_1m_usd": 0.0,
                "cache_read_per_1m_usd": 0.0}
    doc = doc if doc is not None else load()
    rows = doc.get("rows") or []
    slug = normalize(raw)
    alias = _aliases().get(slug)
    targets = [alias] if alias else [slug]
    for target in targets:
        for row in rows:
            if row.get("model") == normalize(target):
                return row
    return None
