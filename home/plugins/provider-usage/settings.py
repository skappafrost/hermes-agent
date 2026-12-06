"""Settings: ngôn ngữ, tiền tệ, meter nào đang bật — một file dùng chung cho cả năm home.

File nằm ở **root của bản cài** chứ không nằm cạnh home đang chạy, vì một tiến trình dashboard phục vụ cả
năm profile: một setting per-home sẽ khiến trang in ra hai đơn vị tiền khác nhau tùy vào profile nào khởi
động app, và đúng cái lỗi mà cột "Profile" vừa gặp. Chỉ ``providers()`` là per-home — một proxy tự dựng là
thuộc về profile đã cấu hình nó (đợt 2 mới ghi file này; đợt 1 chỉ có reader).

Ba quy tắc file này phải giữ:

* **Value phải nằm trong whitelist.** Payload đến từ trình duyệt, nên key lạ bị bỏ chứ không được lưu;
  "false" từ form cũng không được thành True chỉ vì nó là chuỗi không rỗng.
* **Một request rỗng không được xoá sạch cấu hình.** Cùng thư mục này sẽ chứa PAT của đợt 2, nên một POST
  half-baked không có quyền biến trang đang chạy thành trang trắng.
* **Ghi atomic.** tmp + ``os.replace`` — mất điện giữa chừng không để lại JSON cụt.
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent

LANGS = ("vi", "en")
CURRENCIES = ("VND", "USD")
ALERT_MODES = ("percent", "rpm")
CHOICES = {"lang": LANGS, "currency": CURRENCIES, "alert_mode": ALERT_MODES}
CEILINGS = ("rpm", "rph", "tpm", "tph", "tpd")
RESET_MODES = ("rolling", "window", "clock")
# Before schema 2, tph meant requests/hour. A stored row written by an older build is read
# with tph moved to rph and a fresh tph=0; the marker makes that a one-time interpretation.
METRIC_SCHEMA = 2
# A provider id the user may track: native Hermes ids and custom ones share this shape. The
# whitelist is a character set, not a config membership test -- the user asked to track providers
# that config.yaml never declares, and the quota pool matches them by the id calls carry.
PROVIDER_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,40}$")
METER_KEY_MAX = 64
DEFAULTS: dict[str, Any] = {"lang": "vi", "currency": "VND", "alert_mode": "percent", "meters": {}}


def _installed_root() -> Path:
    """Root của bản cài, cởi bỏ ``<root>/profiles/<name>``.

    Không import được ``hermes_constants`` (tiến trình chạy bằng python hệ thống thay vì venv của app) thì
    đường lui phải là ``HERMES_HOME`` chứ không phải vị trí của cây plugin: trên máy này plugin nằm ngay
    trong root cài đặt, nên một lần đoán nhầm biến mỗi test thành một lần ghi đè cấu hình đang chạy.
    """
    try:
        from hermes_constants import get_default_hermes_root

        return Path(get_default_hermes_root())
    except Exception:
        home = _profile_home()
        if home.parent.name == "profiles":
            return home.parent.parent
        return home


def _profile_home() -> Path:
    """Home đang chạy — contextvar override của app được tôn trọng, không đóng băng lúc import."""
    try:
        from hermes_constants import get_hermes_home

        return Path(get_hermes_home())
    except Exception:
        env = str(os.environ.get("HERMES_HOME") or "").strip()
        if env:
            return Path(os.path.expanduser(os.path.expandvars(env)))
        return HERE.parent.parent


def path() -> Path:
    return _installed_root() / "plugin-data" / "resetwatch" / "settings.json"


def providers_path() -> Path:
    return _profile_home() / "plugin-data" / "resetwatch" / "providers.json"


def _read_raw(file: Path) -> dict:
    """Cả file, kể cả những key module này chưa biết.

    Đọc ra cả file chứ không chỉ lấy ba key whitelist: một field do đợt sau thêm vào phải còn nguyên sau
    khi đợt này ghi, nếu không mỗi lần đổi ngôn ngữ sẽ âm thầm xoá thứ mà nó không hiểu."""
    try:
        raw = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def _stored_meters(doc: dict) -> dict:
    meters = doc.get("meters")
    if not isinstance(meters, dict):
        return {}
    return {str(k)[:METER_KEY_MAX]: bool(v) for k, v in meters.items() if str(k).strip()}


def _clean(patch: Any) -> dict:
    """Chỉ key đã biết, chỉ giá trị đã biết, và ``meters`` rỗng thì coi như không nói gì."""
    if not isinstance(patch, dict):
        return {}
    out: dict[str, Any] = {}
    for key, choices in CHOICES.items():
        value = patch.get(key)
        if value in choices:
            out[key] = value
    meters = patch.get("meters")
    if isinstance(meters, dict):
        cleaned = {str(k)[:METER_KEY_MAX]: bool(v) for k, v in meters.items() if str(k).strip()}
        if cleaned:
            out["meters"] = cleaned
    return out


def _number(value: Any) -> int:
    try:
        return max(0, int(float(value)))
    except (TypeError, ValueError):
        return 0


def shared() -> dict:
    """``{"lang", "currency", "alert_mode", "meters", "refreshed_at"}`` — không bao giờ raise.

    File hỏng thì trả mặc định: một byte sai không đáng làm cả trang Usage mở không được.
    ``refreshed_at`` là 0.0 khi chưa từng lưu, để UI nói "chưa lưu lần nào" thay vì bịa thời gian.
    """
    doc = _read_raw(path())
    out: dict[str, Any] = dict(DEFAULTS, meters=_stored_meters(doc))
    for key, choices in CHOICES.items():
        if doc.get(key) in choices:
            out[key] = doc[key]
    out["refreshed_at"] = _number(doc.get("saved_at")) or 0.0
    return out


def _atomic_write(file: Path, doc: dict) -> None:
    file.parent.mkdir(parents=True, exist_ok=True)
    tmp = file.parent / (file.name + ".tmp-%d" % os.getpid())
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
    try:
        os.replace(tmp, file)
    except OSError:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def save(patch: Any) -> dict:
    """Merge rồi ghi. Trả đúng shape ``shared()`` sau khi ghi để UI cập nhật từ response, không đọc lại.

    ``meters`` được **hợp nhất** chứ không thay: một công tắc tắt thì gửi về ``{id: false}`` và phải được
    ghi, còn ``{}`` thì có nghĩa là "không đổi gì" chứ không phải "tắt hết".
    """
    cleaned = _clean(patch)
    doc = _read_raw(path())
    if "meters" in cleaned:
        doc["meters"] = {**_stored_meters(doc), **cleaned["meters"]}
    else:
        doc.setdefault("meters", _stored_meters(doc))
    for key in CHOICES:
        if key in cleaned:
            doc[key] = cleaned[key]
    doc["saved_at"] = time.time()
    _atomic_write(path(), doc)
    return shared()


def _host_of(url: Any) -> str:
    """Host của một ``base_url``, đã bỏ port. Đây là khoá để nhận `provider_match`: hai provider khác id
    trỏ cùng một host là cùng một đồng hồ đo."""
    from urllib.parse import urlsplit

    text = str(url or "").strip()
    if not text:
        return ""
    return urlsplit(text if "//" in text else "//" + text).netloc.lower().split(":", 1)[0]


def config_providers() -> list:
    """Provider home đang chạy định nghĩa trong ``config.yaml`` — chỉ ĐỌC, không bao giờ ghi file đó.

    Danh sách này là whitelist cho `save_providers`: một trần nhập cho provider không tồn tại trong cấu
    hình sẽ thành một con số không gắn với dòng nào, và trang thì in "0/60" như một sự thật.
    """
    home = _profile_home()
    file = home / "config.yaml"
    try:
        text = file.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    data: Any = None
    try:
        import yaml

        data = yaml.safe_load(text)
    except Exception:
        data = None
    if not isinstance(data, dict):
        # `yaml` vắng mặt hoặc file không parse được: đọc tay phần `providers: -> {id: {base_url, name}}`.
        # Thà mất `models` còn hơn làm hỏng cả tab Cài đặt vì một thư viện.
        data = _providers_from_text(text)
    providers = (data or {}).get("providers") if isinstance(data, dict) else None
    if not isinstance(providers, dict):
        return []
    out = []
    for pid, body in providers.items():
        if isinstance(body, str):
            body = {"base_url": body}
        if not isinstance(body, dict):
            continue
        base = str(body.get("base_url") or body.get("base_url_http") or "").strip()[:200]
        models = body.get("models")
        out.append({"provider_id": str(pid)[:40], "name": str(body.get("name") or pid)[:60],
                    "base_url": base, "host": _host_of(base),
                    "api_key_env": str(body.get("api_key_env") or "")[:60],
                    "model_count": len(models) if isinstance(models, dict) else 0})
    return out


def _providers_from_text(text: str) -> dict:
    """Fallback tối giản cho `config.yaml` khi không có `yaml`: lấy `base_url` / `name` theo thụt lề 2 cấp."""
    out: dict[str, Any] = {}
    in_providers = False
    current = ""
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        stripped = line.strip()
        if indent == 0:
            in_providers = stripped == "providers:"
            current = ""
            continue
        if not in_providers:
            continue
        if indent == 2 and stripped.endswith(":"):
            current = stripped[:-1].strip()
            out[current] = {}
        elif indent >= 4 and current and ":" in stripped:
            key, _, value = stripped.partition(":")
            out[current][key.strip()] = value.strip().strip('"').strip("'")
    return {"providers": out} if out else {}


def _clean_ceilings(body: Any) -> dict:
    ceilings = body.get("ceilings") if isinstance(body, dict) else None
    return {k: _number((ceilings or {}).get(k)) for k in CEILINGS} if isinstance(ceilings, dict) else {}


def _clean_per_key(body: Any) -> dict:
    raw = body.get("per_key") if isinstance(body, dict) else None
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    for key, ceilings in raw.items():
        pid = str(key).strip()[:64]
        if not pid or not isinstance(ceilings, dict):
            continue
        out[pid] = {k: _number(ceilings.get(k)) for k in CEILINGS}
    return out


def _migrate_metrics(cells: dict) -> dict:
    """Old ``tph`` was requests/hour; schema 2 splits requests (rph) from tokens (tph)."""
    out = dict(cells or {})
    out["rph"] = int(out.get("rph") or out.get("tph") or 0)
    out["tph"] = 0
    return out


def providers() -> dict:
    """Custom provider của home đang chạy: ``{"<id>": {label, base_url, host, ceilings, per_key, enabled}}``.

    Shape được DỰNG LẠI từ đầu thay vì trả nguyên văn file, để một tay sửa JSON hỏng không thể đưa
    ``base_url`` lạ (hoặc một key điều hướng) vào đường đi của request. `host` suy ra từ `base_url` tại
    đây, nên nó luôn có kể cả với file viết từ trước khi cột đó tồn tại.
    """
    out: dict[str, Any] = {}
    for pid, body in _read_raw(providers_path()).items():
        if not isinstance(body, dict):
            continue
        base = str(body.get("base_url") or "").strip()[:200]
        label = str(body.get("label") or "").strip()[:60]
        schema = int(body.get("metric_schema") or 1)
        ceilings = _clean_ceilings(body)
        per_key = _clean_per_key(body)
        if schema < METRIC_SCHEMA:
            ceilings = _migrate_metrics(ceilings)
            per_key = {key: _migrate_metrics(value) for key, value in per_key.items()}
        reset_mode = str(body.get("reset_mode") or "clock")
        out[str(pid)[:40]] = {
            "label": label or str(pid)[:40],
            "base_url": base,
            "host": str(body.get("host") or "").strip()[:120].lower() or _host_of(base),
            "ceilings": ceilings,
            "per_key": per_key,
            "enabled": bool(body.get("enabled", True)),
            "metric_schema": schema,
            "reset_mode": reset_mode if reset_mode in RESET_MODES else "rolling",
            "reset_hour": _number(body.get("reset_hour")) if _number(body.get("reset_hour")) <= 23 else 0,
        }
    return out


def provider_for_base(base_url: Any) -> Optional[str]:
    """Which provider id this home declares on a base URL, or None when the answer is ambiguous.

    Hermes reports ``provider='custom'`` for an OpenAI-compatible endpoint even when the session was routed
    to a named provider (apinex-ai on this install). The base URL is the discriminator that does not lie;
    two ids sharing a host is an answer we refuse to guess, like ``provider_match`` does.
    """
    from urllib.parse import urlsplit

    base = str(base_url or "").strip().rstrip("/")[:200]
    if not base:
        return None
    rows = config_providers()
    exact = [r["provider_id"] for r in rows
             if str(r.get("base_url") or "").rstrip("/") == base]
    if len(exact) == 1:
        return exact[0]
    host = (urlsplit(base).hostname or "").strip().lower()
    if not host:
        return None
    ids = [r["provider_id"] for r in rows if str(r.get("host") or "").lower() == host]
    return ids[0] if len(ids) == 1 else None


def provider_match(name: Any, providers: dict, host: Optional[str] = None) -> Optional[str]:
    """Host trước, tên sau.

    `base_url` là thứ ít nói dối nhất về một custom provider: hai id khác nhau trỏ cùng `api.vilao.ai` là
    cùng một đồng hồ đo, trong khi `kilo` vs `kilocode` (cả hai đều có trong store này) thì chỉ còn cách
    so tên. Khớp sai tệ hơn không khớp: trần của nhà này bị đem chia cho lưu lượng của nhà khác.
    """
    h = str(host or "").strip().lower().split(":", 1)[0]
    if h:
        for pid, body in (providers or {}).items():
            if str((body or {}).get("host") or "").lower() == h:
                return pid
    text = str(name or "").strip().lower()
    if not text or not providers:
        return None
    if text in providers:
        return text
    for pid in providers:
        if text.startswith(pid) or pid.startswith(text):
            return pid
    return None


def save_providers(patch: Any) -> dict:
    """Ghi trần cho provider của home này, rồi trả đúng shape `providers()`.

    Ba rule: id phải đúng hình dạng provider (một regex, không phải membership trong config.yaml — người
    dùng track cả provider native mà config không khai); `base_url`/`host` chỉ lấy từ cấu hình, không bao
    giờ lấy từ trình duyệt (nếu không, một lần POST là một lần đổi endpoint mà token đang đi tới); và
    `ceilings` được hợp nhất từng ô — một form chỉ đổi RPM không được xoá im lặng TPH.
    """
    known = {row["provider_id"]: row for row in config_providers()}
    doc = _read_raw(providers_path())
    existing = {str(k): v for k, v in doc.items() if isinstance(v, dict)}
    if isinstance(patch, dict):
        for pid, body in patch.items():
            key = str(pid).strip()[:40]
            if not PROVIDER_ID_RE.match(key) or not isinstance(body, dict):
                continue
            row = dict(existing.get(key) or {})
            # Interpret an old row before merging, then mark it so the next read does not migrate again.
            if int(row.get("metric_schema") or 1) < METRIC_SCHEMA:
                row["ceilings"] = _migrate_metrics(_clean_ceilings(row))
                row["per_key"] = {kid: _migrate_metrics(cells)
                                  for kid, cells in _clean_per_key(row).items()}
                row["metric_schema"] = METRIC_SCHEMA
            # Endpoint and host come from the home's own config when it declares this id. An id it does not
            # declare (a native provider, or one typed by hand) keeps whatever was stored before and can
            # never acquire a host from the request body.
            if key in known:
                row["base_url"] = known[key]["base_url"]
                row["host"] = known[key]["host"]
            if "label" in body:
                row["label"] = str(body.get("label") or "").strip()[:60]
            row.setdefault("label", known[key]["name"] if key in known else key)
            if "enabled" in body:
                row["enabled"] = bool(body.get("enabled"))
            row.setdefault("enabled", True)
            if body.get("reset_mode") in RESET_MODES:
                row["reset_mode"] = body["reset_mode"]
            if "reset_hour" in body:
                h = _number(body.get("reset_hour"))
                row["reset_hour"] = h if h <= 23 else 0
            row.setdefault("reset_mode", "clock")
            row.setdefault("reset_hour", 0)
            incoming = body.get("ceilings")
            if isinstance(incoming, dict):
                merged = _clean_ceilings(row)
                merged.update({k: _number(incoming.get(k)) for k in CEILINGS if k in incoming})
                row["ceilings"] = merged
            incoming_keys = body.get("per_key")
            if isinstance(incoming_keys, dict):
                merged_keys = dict(_clean_per_key(row))
                for kid, ceilings in incoming_keys.items():
                    ck = str(kid).strip()[:64]
                    if ck and isinstance(ceilings, dict):
                        merged_keys[ck] = {k: _number(ceilings.get(k)) for k in CEILINGS}
                row["per_key"] = merged_keys
            row["metric_schema"] = METRIC_SCHEMA
            existing[key] = row
    doc_out = {k: v for k, v in existing.items() if PROVIDER_ID_RE.match(str(k))}
    for key in list(doc_out):
        if not doc_out[key]:
            doc_out.pop(key)
    _atomic_write(providers_path(), doc_out)
    return providers()