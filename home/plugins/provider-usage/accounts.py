"""Danh sách tài khoản vilao — một file, chứa PAT, dùng chung cho cả năm home.

Vì sao file này tồn tại: chủ máy có năm home, mỗi home một ``VILAO_PAT``, và store không có cột nào nói PAT
nào sinh ra dòng bill (đo 2026-10-27: 6 ``bill_key_id``, một ``provider`` duy nhất). Không có registry thì
"tài khoản này tiêu bao nhiêu" là câu không trả lời được.

Ba quy tắc:

* **Nhận diện bằng ``id`` của ``/account/me``, không bằng tên biến môi trường.** Một PAT dùng ở hai home là
  MỘT tài khoản; hai PAT cùng tài khoản cũng là MỘT. Tên env không mang thông tin đó.
* **Token không rời file này.** Mọi đường đọc ra công khai đi qua ``all(redact=True)``; payload route, log,
  message lỗi không bao giờ thấy chuỗi đầy đủ.
* **Không có đường nào ghi đè bằng danh sách rỗng khi đọc lỗi.** ``save()`` chỉ được gọi với danh sách chủ
  động; file hỏng → đọc ra rỗng nhưng **không** ghi lại.
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any, Optional

HERE = Path(__file__).resolve().parent
BASE = "https://vilao.ai/api/v2"
ALLOWED_HOSTS = ("vilao.ai", "www.vilao.ai")
TOKEN_MIN, TOKEN_MAX = 8, 200
NAME_MAX = 40
_WS = re.compile(r"\s")


def _installed_root() -> Path:
    """Root của bản cài, cởi bỏ ``<root>/profiles/<name>``; registry nằm ở đây nên mọi home thấy nhau.

    ``accounts.json`` là file chứa PAT. Khi ``hermes_constants`` không import được, đường lui bắt buộc là
    ``HERMES_HOME``: đoán từ vị trí cây plugin sẽ trỏ về đúng root cài đặt thật trên máy này, và một lần
    chạy test như thế đã ghi đè file cấu hình production (sửa cùng khuôn với ``settings.py``).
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
    try:
        from hermes_constants import get_hermes_home

        return Path(get_hermes_home())
    except Exception:
        env = str(os.environ.get("HERMES_HOME") or "").strip()
        if env:
            return Path(os.path.expanduser(os.path.expandvars(env)))
        return HERE.parent.parent


def PATH() -> Path:
    return _installed_root() / "plugin-data" / "resetwatch" / "accounts.json"


def _clip(value: Any, limit: int) -> str:
    return str(value or "").strip()[:limit]


def _sibling(name: str) -> Path:
    """Đường dẫn tới một module của plugin, hoặc của plugin anh em nếu bên này không có.

    ``accounts.py`` được nhân bản nguyên vẹn sang ``provider-usage`` (và có test chặn lệch), nhưng
    ``vilao_read.py``/``usage_store.py`` chỉ tồn tại một bên. Không có hàm này thì bản copy bên status bar
    sẽ hỏng đúng hai đường cần đọc file khác: ``discover()`` và ``import_from_homes()``.
    """
    own = HERE / name
    if own.exists():
        return own
    for peer in ("hermes-resetwatch", "provider-usage"):
        cand = HERE.parent / peer / name
        if cand.exists():
            return cand
    return own


def _read() -> list:
    """Cả file, hoặc []. File hỏng là rỗng — nhưng người gọi không bao giờ được ghi ngược cái rỗng đó."""
    try:
        raw = json.loads(PATH().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    return [r for r in raw if isinstance(r, dict) and str(r.get("account_id") or "")]


def check_token(token: Any) -> str:
    """Đừng nhận một chuỗi vô hình: token rỗng/chứa khoảng trắng/sai độ dài là dấu hiệu caller đã nối
    nhầm thứ khác (header, tên biến) vào đây, và ghi nó xuống file sẽ làm hỏng cả registry."""
    text = str(token or "").strip()
    if not text or _WS.search(text) or not (TOKEN_MIN <= len(text) <= TOKEN_MAX):
        raise ValueError("not a usable PAT")
    return text


def _redact(row: dict) -> dict:
    token = str(row.get("pat") or "")
    return dict(row, pat=("…" + token[-4:]) if token else "", pat_set=bool(token))


def all(redact: bool = True) -> list:
    rows = _read()
    return [(_redact(r) if redact else dict(r)) for r in rows]


def by_id(account_id: Any) -> Optional[dict]:
    """Bản không che, để client gọi API. Cùng luật với ``with_tokens()``: không vào payload, không vào log."""
    wanted = str(account_id or "")
    for row in _read():
        if str(row.get("account_id")) == wanted:
            return dict(row)
    return None


def enabled(only_ids: Optional[list] = None) -> list:
    """Những tài khoản đang bật, **đã che token** — đây là danh sách mà route và UI được phép chạm vào.

    Ai cần token thật phải gọi ``with_tokens()`` một cách tường minh: một lần ``enabled()`` lọt vào payload
    là một lần PAT rời khỏi máy.
    """
    wanted = None if only_ids is None else {str(x) for x in only_ids}
    return [r for r in all(redact=True)
            if r.get("enabled", True) and (wanted is None or str(r.get("account_id")) in wanted)]


def with_tokens(only_ids: Optional[list] = None) -> list:
    """Bản CHƯA che, chỉ dành cho client gọi API vilao. Không bao giờ được trả về từ một route.

    `added_at` của bản trong là thứ mà registry dựa vào để đặt nhãn ``PAT_<n>``, nên hai hàm này phải đọc
    cùng một thứ tự dòng.
    """
    wanted = None if only_ids is None else {str(x) for x in only_ids}
    return [r for r in all(redact=False)
            if r.get("enabled", True) and (wanted is None or str(r.get("account_id")) in wanted)]


def label_of(account_id: Any) -> str:
    row = by_id(account_id)
    if not row:
        return "không rõ tài khoản"
    return str(row.get("name") or row.get("account_id") or "")


def save(rows: list) -> list:
    """Ghi atomic. ``rows`` là danh sách CHỦ ĐỘNG (kể cả ``[]`` khi người dùng xoá hết); không có đường nào
    để một lần đọc lỗi biến thành lần ghi rỗng — ``_read()`` hỏng trả ``[]`` nhưng không gọi hàm này."""
    path = PATH()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / (path.name + ".tmp-%d" % os.getpid())
    tmp.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        os.replace(tmp, path)
    except OSError:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
    return all()


def add(token: Any, name: str = "", identity: Optional[dict] = None) -> dict:
    clean = check_token(token)
    identity = identity or {}
    account_id = _clip(identity.get("id"), 64)
    if not account_id:
        raise ValueError("/account/me did not return an account id")
    rows = _read()
    label = _clip(name, NAME_MAX) or _clip(identity.get("username"), NAME_MAX) or ("PAT_%d" % (len(rows) + 1))
    for row in rows:
        if str(row.get("account_id")) == account_id:
            row.update(pat=clean, name=label, last_seen=time.time())
            save(rows)
            return by_id(account_id)
    rows.append({"account_id": account_id, "name": label, "pat": clean, "enabled": True,
                 "added_at": time.time(), "last_seen": time.time(), "source": "manual"})
    save(rows)
    return by_id(account_id)


def rename(account_id: Any, name: Any) -> list:
    rows = _read()
    hit = False
    for row in rows:
        if str(row.get("account_id")) == str(account_id or ""):
            row["name"] = _clip(name, NAME_MAX) or row.get("name")
            hit = True
    return save(rows) if hit else []


def set_enabled(account_id: Any, on: bool) -> list:
    rows = _read()
    hit = False
    for row in rows:
        if str(row.get("account_id")) == str(account_id or ""):
            row["enabled"] = bool(on)
            hit = True
    return save(rows) if hit else []


def remove(account_id: Any) -> list:
    rows = _read()
    left = [r for r in rows if str(r.get("account_id")) != str(account_id or "")]
    return save(left) if len(left) != len(rows) else all()


def touch(account_id: Any) -> None:
    """Ghi dấu vết "vừa thấy tài khoản này" mà không đổi gì khác — route gọi mỗi lần pull thành công."""
    rows = _read()
    now = time.time()
    hit = False
    for row in rows:
        if str(row.get("account_id")) == str(account_id or ""):
            row["last_seen"] = now
            hit = True
    if hit:
        save(rows)


_ABS = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.\-]*://")


def _target(path: Any) -> str:
    """Nơi duy nhất biến một tham số thành URL, và từ chối trước khi có header.

    Hai rule, cả hai vì một lý do: token không được rời máy tới chỗ khác.
    * URL tuyệt đối chỉ được nhận nguyên `https://` viết thường. `HTTPS://…` mà lẫn vào nhánh nối chuỗi thì
      vẫn ra một URL host thật (nên không lộ), nhưng là một request hỏng không ai hiểu nổi — thà từ chối.
    * Host so sau khi đã cắt port và hạ chữ thường: `www.vilao.ai:8443` là cùng một bên đang nói chuyện,
      `vilao.ai.evil.test` và `vilao.ai@evil.com` thì không.
    """
    from urllib.parse import urlsplit

    text = str(path or "")
    if _ABS.match(text):
        if not text.startswith("https://"):
            raise ValueError("refusing to send the PAT over a non-https URL")
        url = text
    else:
        url = BASE + text
    if urlsplit(url).netloc.lower().split(":", 1)[0] not in ALLOWED_HOSTS:
        raise ValueError("refusing to send the PAT to a host other than the console")
    return url


def _get_with(path: str, token: str, params: Optional[dict] = None) -> Any:
    """One GET for this file, and it is the only place a PAT leaves it.

    The host check runs **before** the header is built (``_target`` raises, no request is sent): a redirect
    or a caller-supplied absolute URL cannot carry the token to a host that is not the console.

    A transport failure is retried once. Measured 2026-10-27 with the probe in ``scratch/accounts_probe.py``:
    five GETs with the same PAT on this box, two died on ``RemoteProtocolError``/``SSL UNEXPECTED_EOF`` —
    without a retry an import run would report two healthy homes as ``unreachable``.
    """
    import httpx

    url = _target(path)
    headers = {"Authorization": "Bearer " + token}
    for attempt in range(2):
        try:
            resp = httpx.get(url, params=params or {}, timeout=20.0, headers=headers)
            break
        except httpx.TransportError:
            if attempt:
                raise
            time.sleep(1.0)
    if resp.status_code in (401, 403):
        raise PermissionError("vilao rejected the PAT (HTTP %d)" % resp.status_code)
    resp.raise_for_status()
    return (resp.json() or {}).get("data")


def _identity(token: str) -> dict:
    """``GET /account/me`` bằng đúng token này. Tách thành hàm để test giả được, và để đường đọc token
    duy nhất nằm ở đây."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("resetwatch_accounts_vilao_read", _sibling("vilao_read.py"))
    rd = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rd)
    return rd.me(lambda path, params=None, tok=token: _get_with(path, tok))


def home_tokens() -> dict:
    """``{label: token}`` của mọi home đã cài plugin — đọc qua secret scope của **chính home đó**.

    Không dùng ``os.environ``: một process phục vụ năm home, và môi trường launch chỉ thuộc về home đã khởi
    động app (cái bẫy khiến cột Profile từng sai).
    """
    out: dict[str, str] = {}
    try:
        import importlib.util

        spec = importlib.util.spec_from_file_location("resetwatch_accounts_store", _sibling("usage_store.py"))
        store = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(store)
        homes = store._installed_homes()
    except Exception:
        return out
    for label, home in homes:
        token = ""
        try:
            from agent.secret_scope import build_profile_secret_scope

            token = str((build_profile_secret_scope(Path(home)) or {}).get("VILAO_PAT") or "")
        except Exception:
            token = ""
        if not token:
            try:
                for line in (Path(home) / ".env").read_text(encoding="utf-8", errors="ignore").splitlines():
                    if line.startswith("VILAO_PAT="):
                        token = line.split("=", 1)[1].strip().strip('"').strip("'")
                        break
            except OSError:
                token = ""
        if token:
            out[str(label)] = token
    return out


def import_from_homes() -> dict:
    """Copy PAT của từng home vào registry, nhận diện bằng ``/account/me``, một tài khoản đúng một dòng.

    ``skipped`` nói lý do bằng tên thật (``known-account`` = home khác đã mang cùng account id), không im
    lặng: người dùng cần biết vì sao thêm 5 PAT mà chỉ ra 4 tài khoản.
    """
    added, skipped, homes = [], [], {}
    for label, token in home_tokens().items():
        try:
            identity = _identity(token)
        except PermissionError as exc:
            homes[label] = "rejected"
            skipped.append({"home": label, "reason": "rejected", "detail": str(exc)[:80]})
            continue
        except Exception as exc:
            homes[label] = "unreachable"
            skipped.append({"home": label, "reason": "unreachable", "detail": type(exc).__name__})
            continue
        account_id = str((identity or {}).get("id") or "")
        homes[label] = "ok"
        if not account_id:
            skipped.append({"home": label, "reason": "no-account-id"})
            continue
        if by_id(account_id):
            touch(account_id)
            skipped.append({"account_id": account_id, "home": label, "reason": "known-account"})
            continue
        try:
            add(token, identity=identity)
        except ValueError as exc:
            homes[label] = "bad-token"
            skipped.append({"home": label, "reason": "bad-token", "detail": str(exc)[:60]})
            continue
        added.append(account_id)
    return {"added": added, "skipped": skipped, "homes": homes}


def discover(token: Optional[str] = None) -> dict:
    """``GET /accounts/discover``: chỉ nói tài khoản này là ai, không ghi gì."""
    text = str(token or "")
    if not text:
        tokens = home_tokens()
        text = tokens.get(next(iter(tokens), ""), "")
    if not text:
        return {"ok": False, "error": "no PAT configured on this install"}
    try:
        identity = _identity(text)
    except Exception as exc:
        return {"ok": False, "error": (type(exc).__name__ + ": " + str(exc))[:120]}
    return {"ok": True, "id": _clip((identity or {}).get("id"), 64),
            "username": _clip((identity or {}).get("username"), NAME_MAX),
            "email": _clip((identity or {}).get("email"), 60)}
