"""Cache nằm trên đĩa, cho những số liệu đọc đắt mà không mới.

Hai con số đã đo trên máy này khiến file này tồn tại: đọc `state.db` của năm home một lượt mất ~0,5 s, và
một lần collect của popover mất ~5 s. Trước đây hai chỗ đó chỉ nhớ trong module, nên mỗi lần agent host
khởi động lại là trả lại giá đó một lần nữa — người dùng nhìn thành "tab không bao giờ load".

Ba quy tắc:

* **Hết hạn ≠ biến mất.** Một bản cũ vẫn tốt hơn không có gì, nhưng phải tự nhận là cũ (`stale`), để
  renderer in "cập nhật Xp trước" thay vì giả bộ là số tươi.
* **Loader hỏng thì trả bản cũ**, và nếu không có gì để trả thì raise — đừng trả 0 rồi để nó trông như dữ
  liệu (bài học từ cột giá: "không đo được" và "miễn phí" là hai chuyện khác nhau).
* **Ghi atomic.** tmp + `os.replace`, nên một lần mất điện giữa chừng không để lại file JSON cụt mà
  `read()` sẽ phải im lặng bỏ qua.

Đường đi resolve tại call time qua `get_hermes_home()`, không phải constant lúc import: một process phục vụ
nhiều profile, và constant sẽ đóng băng ở home khởi động.
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

HERE = Path(__file__).resolve().parent
_ALLOWED = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
_refreshing: set = set()
_refresh_lock = threading.Lock()


def root() -> Path:
    """Thư mục cache của bộ plugin này. Hai plugin dùng chung một chỗ, vì có những thứ (tỷ giá, catalogue)
    cố tình để giống nhau để status bar và Usage page không bao giờ in hai số khác nhau."""
    try:
        from hermes_constants import get_hermes_home

        home = Path(get_hermes_home())
    except Exception:
        # Cùng luật với settings.py: không có hermes_constants thì tin HERMES_HOME, đừng đoán từ cây plugin
        # — trên máy này cây plugin NẰM TRONG root cài đặt, nên "đoán" nghĩa là cache test ghi đè cache thật.
        env = str(os.environ.get("HERMES_HOME") or "").strip()
        home = Path(os.path.expanduser(os.path.expandvars(env))) if env else HERE.parent.parent
    return home / "plugin-data" / "resetwatch" / "cache"


def safe(text: Any) -> str:
    """Tên file an toàn từ một key tùy ý.

    Ký tự lạ thay bằng `_`, cắt xuống 80, rồi nối sha1 8 ký tự của bản gốc: `a/b` và `a_b` ra hai tên khác
    nhau dù đã sanitize giống hệt nhau, và một key cố tình `../../` không còn đường nào chui ra ngoài."""
    cleaned = "".join(c if c in _ALLOWED else "_" for c in str(text))[:80]
    digest = hashlib.sha1(str(text).encode("utf-8")).hexdigest()[:8]
    return (cleaned or "_") + "-" + digest


def path_of(ns: Any, key: Any) -> Path:
    base = root().resolve()
    path = (base / safe(ns) / (safe(key) + ".json")).resolve()
    if base not in path.parents:
        raise ValueError("cache path escaped the cache directory: %r/%r" % (ns, key))
    return path


def _envelope(payload: Any, at: float, ttl: float) -> dict:
    age = max(0.0, time.time() - at)
    return {"payload": payload, "at": at, "ttl": ttl, "age": round(age, 1),
            "stale": bool(ttl is not None and age > float(ttl))}


def read(ns: Any, key: Any) -> Optional[dict]:
    """`{"payload", "at", "ttl", "age", "stale"}` hoặc None khi chưa có / đọc không được.

    Mọi lỗi ở đây đều là miss: file giữa chừng bị cắt, đĩa đang bận, ai đó sửa tay thành JSON hỏng —
    không cái nào đáng làm hỏng cả trang chỉ để giữ một byte sai."""
    path = path_of(ns, key)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict) or "payload" not in raw:
        return None
    try:
        return _envelope(raw["payload"], float(raw.get("at") or 0.0), float(raw.get("ttl") or 0.0))
    except (TypeError, ValueError):
        return None


def write(ns: Any, key: Any, payload: Any, ttl: float) -> dict:
    path = path_of(ns, key)
    path.parent.mkdir(parents=True, exist_ok=True)
    now = time.time()
    tmp = path.parent / (path.name + ".tmp-%d" % os.getpid())
    tmp.write_text(json.dumps({"at": now, "ttl": float(ttl), "payload": payload},
                              ensure_ascii=False, default=str), encoding="utf-8")
    try:
        os.replace(tmp, path)
    except OSError:
        # Bản cũ vẫn dùng được (replace chưa kịp chạy), nhưng file tạm thì phải dọn — để nó nằm lại nghĩa
        # là mỗi lần hỏng tích thêm một rác vào thư mục cache.
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
    return _envelope(payload, now, ttl)


def _start_refresh(ns: Any, key: Any, ttl: float, loader: Callable[[], Any]) -> bool:
    """Một thread nền đang làm việc này chưa? Trả True nếu chính ta vừa cử nó đi.

    Không có cái khoá này thì mỗi lần mở tab trong lúc TTL vừa hết hạn sẽ cử thêm một thread đi quét lại
    năm home — và phép đo thực tế cho thấy một lần quét có thể tốn tới 11 giây dưới tải."""
    slot = ("%s/%s" % (ns, key))
    with _refresh_lock:
        if slot in _refreshing:
            return False
        _refreshing.add(slot)

    def run():
        try:
            payload = loader()
            if payload is not None:
                write(ns, key, payload, ttl)
        except Exception:
            pass                       # bản cũ vẫn trên đĩa và vẫn được phục vụ; lần sau thử lại
        finally:
            with _refresh_lock:
                _refreshing.discard(slot)

    threading.Thread(target=run, daemon=True, name="resetwatch-cache-%s" % key).start()
    return True


def get(ns: Any, key: Any, ttl: float, loader: Callable[[], Any], force: bool = False,
        background: bool = False) -> dict:
    """Đọc cache; miss hoặc quá TTL thì gọi `loader()` và ghi kết quả xuống.

    `force=True` là nút "Đọc lại" trên UI: vẫn gọi loader, nhưng kết quả được ghi vào cache chứ không vứt.
    `background=True` đổi hẳn hành vi khi hết hạn: trả bản cũ *ngay lập tức* và cử một thread đi làm bản
    mới. Dùng cho số liệu quét tốn tới phần giây (năm home state.db) — người đọc không nên phải chờ.
    Loader raise: trả bản cũ kèm `stale=True` nếu từng có bản cũ, ngược để lỗi bật lên — một payload rỗng
    giả là số mới là kiểu bug tệ nhất mà tầng này có thể tạo ra."""
    hit = None if force else read(ns, key)
    # Người đọc quyết định "cũ đến đâu là cũ", không phải người ghi: cùng một bản cache có thể đủ tươi cho
    # catalogue 6 tiếng và đã quá hạn với owner map 1 phút.
    if hit is not None and hit["age"] <= float(ttl):
        return hit
    if background and hit is not None:
        # Có bản cũ trong tay thì không bao giờ được quét lại ngay tại chỗ: hoặc ta cử thread, hoặc đã có
        # một thread khác đang làm — cả hai trường hợp người đọc đều nhận số cũ và đi tiếp.
        _start_refresh(ns, key, ttl, loader)
        return dict(hit, stale=True, refreshing=True)
    try:
        payload = loader()
    except Exception:
        if hit is not None:
            return dict(hit, stale=True)
        raise
    if payload is None:
        # "Không đọc được gì" không phải một kết quả để cache: state.db đang bị khoá là chuyện thoáng qua,
        # và ghi nó xuống đĩa sẽ đóng băng một trang đang có số thành trang trống suốt cả TTL.
        return hit if hit is not None else {"payload": None, "at": time.time(), "ttl": float(ttl),
                                            "age": 0.0, "stale": True}
    return write(ns, key, payload, ttl)


def purge(ns: Any = "", older_than: Optional[float] = None) -> int:
    """Dọn entry hết hạn trong một namespace (hoặc mọi namespace khi bỏ trống), trả số file đã xóa.

    `older_than` là trần tuổi tính bằng giây, dùng khi muốn giữ lịch sử non TTL (giá snapshot chẳng hạn)."""
    base = root()
    dirs = [base / safe(ns)] if str(ns) else [p for p in base.glob("*") if p.is_dir()]
    removed = 0
    for folder in dirs:
        if not folder.is_dir():
            continue
        for path in folder.glob("*.json"):
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
                at, item_ttl = float(raw.get("at") or 0.0), float(raw.get("ttl") or 0.0)
            except (OSError, ValueError, TypeError):
                at, item_ttl = 0.0, 0.0
            too_old = (time.time() - at > older_than) if older_than is not None else (time.time() - at > item_ttl)
            if too_old:
                try:
                    path.unlink()
                    removed += 1
                except OSError:
                    pass
    return removed
