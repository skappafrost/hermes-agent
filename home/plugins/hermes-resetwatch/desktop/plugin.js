/**
 * Usage: per-model call log and cost charts for Hermes Desktop.
 *
 * The page keeps Resetwatch's identity (plugin id, `/resetwatch` route, watch icon, sidebar entry,
 * palette command, keybind) and replaces everything that used to live in it. Rows come from the
 * plugin's own backend (`/api/plugins/resetwatch/`), which stores one row per model call from two
 * feeds: Hermes' observer hooks (every provider, USD estimate) and vilao's billing API (real dong).
 * A new call arrives by event, not by polling; aggregates refresh every 5 minutes.
 *
 * House rules inherited from the previous page: no polling faster than 5 minutes, no cookies and no
 * credential CLIs. Colour comes from the app's own CSS tokens with a neutral fallback, which is why
 * the filter widgets are hand-built instead of native: a native dropdown paints its popup with the
 * OS palette, and on a dark skin that arrived as a white box carrying the page's light text.
 */

import * as sdk from '@hermes/plugin-sdk'
import { useEffect, useMemo, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

/* Must equal the agent-side plugin.yaml name: ctx.rest addresses /api/plugins/<this id>/ and the
 * dashboard drops any dashboard manifest whose name is not a known agent plugin (spoof guard), so a
 * mismatched id 404s the whole page. */
const PLUGIN_ID = 'hermes-resetwatch'
const PLUGIN_NAME = 'Usage'
const ROUTE = '/resetwatch'
const VERSION = '0.21.3'
const POLL_MS = 5 * 60 * 1000
const TABS = ['live', 'log', 'activity', 'trend', 'quota', 'wallet', 'keys', 'accounts',
  'mymodels', 'models', 'matches', 'settings']

/* ---------- i18n ---------- */

/* The dictionary lives in this file: Desktop evaluates the plugin from a blob URL and rejects relative
 * imports, so a separate i18n module would never resolve (measured 2026-10-27, wave 1). Same contract as
 * the status-bar popover: a key missing from the chosen language falls back to Vietnamese, then to the key
 * itself, so a translation gap shows up as readable Vietnamese rather than as `tab.activity`. */
const TXT = {
  vi: {
    'tab.live': 'Live', 'tab.log': 'Log', 'tab.activity': 'Hoạt động', 'tab.trend': 'Xu hướng',
    'tab.quota': 'Hạn mức', 'tab.wallet': 'Ví vilao', 'tab.keys': 'Keys', 'tab.accounts': 'Tài khoản',
    'tab.mymodels': 'Model của tôi', 'tab.models': 'Bảng giá', 'tab.matches': 'Đối chiếu giá',
    'tab.settings': 'Cài đặt',
    'frame.error': 'Lỗi: {msg}',
    'frame.sync.scanning': 'Đang quét hóa đơn vilao {days} ngày… trang {page} · {read} dòng đã đọc',
    'frame.sync.done': 'Đồng bộ: {read} dòng đọc, {stored} mới, {matched} khớp',
    'frame.keys': 'phím: [ ] trang · / lọc · 1-9 tab · bấm chuột cho tab sau · Esc đóng',
    'set.currency': 'Đơn vị tiền',
    'set.currency.note': 'Áp cho mọi số tiền trên trang và trên thanh trạng thái, kể cả hóa đơn vilao. '
      + 'Khi hiển thị bằng USD, số đồng vẫn nằm trong tooltip.',
    'set.lang': 'Ngôn ngữ',
    'set.lang.note': 'Đổi ngay ngôn ngữ của thanh trạng thái, khung trang, thanh tab và mọi bảng bên trong '
      + 'từng tab. Trang này theo lựa chọn ngay, không cần tải lại.',
    'set.alert': 'Cách hiển thị hạn mức',
    'set.alert.note': 'Áp dụng cho popover trên thanh trạng thái: in “62%” hay in “124 / 200”. Trang này '
      + 'hiện cả số dùng lẫn trần trong mọi bảng, nên không đổi gì ở đây cả.',
    'set.homes': 'File này áp dụng cho',
    'set.neverSaved': 'chưa lưu lần nào — trang đang dùng giá trị mặc định',
    'set.savedAt': 'lần lưu gần nhất: {at}',
    'prov.title': 'Custom provider (home này)',
    'prov.none': 'Home này không khai báo provider nào trong config.yaml — không có chỗ nào để gắn trần.',
    'prov.enabled': 'dùng trần này khi tính hạn mức',
    'price.title': 'Bảng giá gốc (tầng thứ ba)',
    'price.none': 'chưa có bảng giá trên đĩa — bấm "Tải bảng giá"',
    'price.load': 'Tải bảng giá',
    'price.reprice': 'Định giá lại',
    'price.unmatched': 'Chưa khớp bảng giá: {list}',
    'wal.left': 'Còn lại', 'wal.spent24': '24 giờ qua · hóa đơn', 'wal.used': 'Đã tiêu · cả đời',
    'wal.topupTotal': 'Tổng đã nạp · suy ra từ ledger', 'wal.withdrawable': 'Rút được',
    'wal.low': 'Sắp hết tiền', 'wal.pending': 'Lệnh nạp đang chờ (QR hết hạn sau 30 phút)',
    'wal.keys': 'API key của bạn trên vilao · cột “24 h” lấy từ log cuộc gọi đã sync',
    'wal.noKeys': 'Chưa có API key nào trên tài khoản.',
    'wal.quotaHint': 'Cửa sổ quota/reset của từng provider vẫn nằm ở popover trên status bar (Provider Usage).',
    'top.title': 'Nạp tiền · lệnh do bạn tạo, không tự động', 'top.create': 'Tạo lệnh nạp',
    'top.confirm': 'Xác nhận {amount}', 'top.cancel': 'Huỷ', 'top.creating': 'đang tạo…',
    'top.paid': 'đã nhận tiền', 'top.waiting': 'đang chờ chuyển khoản', 'top.expired': 'hết hạn',
    'top.status': 'trạng thái: {status}', 'top.polling': 'đang kiểm tra mỗi 5 giây ({n}/{max})',
    'top.pollStopped': 'đã dừng kiểm tra sau {max} lần — mở lại để kiểm tra tiếp',
    'top.done': 'xong · không còn kiểm tra', 'top.another': 'Tạo lệnh khác',
    'top.txid': 'mã {id}',
    'top.noQr': 'Vilao không trả về ảnh QR cho lệnh này — mở app vilao, mục nạp tiền, và dùng mã {id}.',
    'top.amountLabel': 'số tiền nạp', 'top.qrAlt': 'QR nạp tiền',
    'top.hintOk': 'sẽ tạo lệnh nạp {amount} · tối thiểu {min}',
    'top.hintBad': 'tối thiểu {min} và tối đa {max} mỗi lệnh',
    'top.history': 'Lịch sử nạp tiền · tổng đã trả {total}',
    'q.window.1': '1 giờ', 'q.window.24': '24 giờ', 'q.window.168': '7 ngày',
    'q.note': 'đo từ log Hermes — các provider này không có API usage để đọc',
    'q.calls': 'Lượt · trong cửa sổ', 'q.tokens': 'Token',
    'q.peakMin': 'đỉnh mỗi phút', 'q.peakHour': 'đỉnh mỗi giờ',
    'q.billed': 'Bị trừ tiền · hóa đơn', 'q.empty': 'Chưa có lượt gọi nào trong cửa sổ này.',
    'col.provider': 'provider', 'col.calls': 'lượt · log', 'col.tokens': 'token',
    'col.billed': 'tiền thật · hóa đơn', 'col.nowRpm': 'bây giờ · rpm',
    'col.peakRpm': 'đỉnh · rpm', 'col.peakRph': 'đỉnh · rph', 'col.errors': 'lỗi',
    'col.last': 'gần nhất',
    'log.source': 'nguồn: log Hermes (mọi provider), không chỉ hóa đơn vilao',
    'log.calls': 'Lượt gọi', 'log.models': 'Model đã dùng', 'log.errors': 'Lỗi',
    'log.billedHint': 'chỉ phần khớp được hóa đơn',
    'log.chart': 'Usage mỗi ngày · {window} (log Hermes)',
    'acct.account': 'tài khoản', 'acct.dong': 'tiền thật · hóa đơn', 'acct.wallet': 'số dư ví',
    'acct.share7': '7 ngày', 'acct.perM': 'hóa đơn · /1M', 'acct.keys': 'key bị trừ tiền',
    'acct.burn': 'tốc độ đốt', 'acct.runsOut': 'dự kiến cạn', 'acct.notes': 'nhận xét',
    'acct.reload': 'đọc lại', 'acct.walletOn': 'đọc ví', 'acct.walletOff': 'ngừng đọc ví',
    'acct.import': 'Nhận diện & thêm PAT của các home',
    'acct.empty': 'Chưa có PAT nào trong registry. Bấm "Nhận diện & thêm PAT của các home" để thêm.',
    'acct.noPat': 'chưa có PAT', 'acct.homePat': 'PAT của home này', 'acct.saveName': 'Lưu tên',
    'acct.rename': 'Đổi tên', 'acct.enabled': 'đang bật', 'acct.disabled': 'đã tắt',
    'acct.on': 'Bật', 'acct.off': 'Tắt', 'acct.remove': 'Xóa',
    'acct.confirmRemove': 'Xác nhận xóa PAT này',
    'acct.removeHint': 'xóa khỏi registry chứ không thu hồi PAT bên vilao; cần bấm hai lần',
    'acct.loading': 'đang cộng sổ…',
    'acct.totals': 'Trung vị đ/1M mọi tài khoản có token: {v}',
    'acct.unowned': 'Lịch sử chưa gắn chủ: {v}',
    'acct.noStore': 'Không đọc được sổ theo tài khoản từ store của plugin.',
    'my.calls': 'lượt log', 'my.billCalls': 'lượt hóa đơn', 'my.dong': 'tiền thật',
    'my.paidPerM': 'đã trả /1M token', 'my.parts': 'vào / ra / cache', 'my.avg': 'trung bình',
    'my.days': 'ngày dùng', 'my.last': 'lần cuối',
    'my.note': 'Mỗi dòng là một model, không phải một offer — seller không xuất hiện trong tên.',
    'my.noStore': 'Không đọc được sổ model từ store của plugin.'
  },
  en: {
    'tab.live': 'Live', 'tab.log': 'Log', 'tab.activity': 'Activity', 'tab.trend': 'Trends',
    'tab.quota': 'Limits', 'tab.wallet': 'Vilao wallet', 'tab.keys': 'Keys', 'tab.accounts': 'Accounts',
    'tab.mymodels': 'My models', 'tab.models': 'Price list', 'tab.matches': 'Price matches',
    'tab.settings': 'Settings',
    'frame.error': 'Error: {msg}',
    'frame.sync.scanning': 'Scanning vilao invoices for {days} days… page {page} · {read} rows read',
    'frame.sync.done': 'Sync: {read} rows read, {stored} new, {matched} matched',
    'frame.keys': 'keys: [ ] page · / filter · 1-9 tab · click for later tabs · Esc close',
    'set.currency': 'Display currency',
    'set.currency.note': 'Applies to every amount on the page and in the status bar, including vilao '
      + 'invoices. In USD, the dong figure stays in the tooltip.',
    'set.lang': 'Language',
    'set.lang.note': 'Changes the status bar, the page frame, the tab strip and every table inside each '
      + 'tab immediately. The page follows the choice without a reload.',
    'set.alert': 'How limits are shown',
    'set.alert.note': 'Applies to the status-bar popover: print “62%” or print “124 / 200”. This page '
      + 'shows both the used figure and the ceiling in every table, so nothing changes here.',
    'set.homes': 'This file applies to',
    'set.neverSaved': 'never saved — the page is using the defaults',
    'set.savedAt': 'last saved: {at}',
    'prov.title': 'Custom provider (this home)',
    'prov.none': 'This home declares no provider in config.yaml, so there is nothing to attach a ceiling to.',
    'prov.enabled': 'use this ceiling when computing limits',
    'price.title': 'Reference prices (third tier)',
    'price.none': 'no price table on disk — press "Download prices"',
    'price.load': 'Download prices',
    'price.reprice': 'Re-price',
    'price.unmatched': 'Not matched to a price: {list}',
    'wal.left': 'Left', 'wal.spent24': 'Last 24 h · invoice', 'wal.used': 'Spent · lifetime',
    'wal.topupTotal': 'Topped up · from the ledger', 'wal.withdrawable': 'Withdrawable',
    'wal.low': 'Running low', 'wal.pending': 'Pending top-up (QR expires in 30 minutes)',
    'wal.keys': 'Your vilao API keys · the “24 h” column comes from synced calls',
    'wal.noKeys': 'No API key on this account yet.',
    'wal.quotaHint': 'Per-provider quota/reset windows still live in the status-bar popover (Provider Usage).',
    'top.title': 'Top up · an order you create, never automatic', 'top.create': 'Create top-up order',
    'top.confirm': 'Confirm {amount}', 'top.cancel': 'Cancel', 'top.creating': 'creating…',
    'top.paid': 'payment received', 'top.waiting': 'waiting for the transfer', 'top.expired': 'expired',
    'top.status': 'status: {status}', 'top.polling': 'checking every 5 s ({n}/{max})',
    'top.pollStopped': 'stopped checking after {max} tries — reopen to check again',
    'top.done': 'done · no more checks', 'top.another': 'Create another order',
    'top.txid': 'id {id}',
    'top.noQr': 'Vilao returned no QR image for this order — open the vilao app, top-up section, and use id {id}.',
    'top.amountLabel': 'top-up amount', 'top.qrAlt': 'Top-up QR',
    'top.hintOk': 'will create a {amount} top-up · minimum {min}',
    'top.hintBad': 'minimum {min} and at most {max} per order',
    'top.history': 'Top-up history · paid so far {total}',
    'q.window.1': '1 hour', 'q.window.24': '24 hours', 'q.window.168': '7 days',
    'q.note': 'measured from the Hermes log — these providers expose no usage API to read',
    'q.calls': 'Calls · in window', 'q.tokens': 'Tokens',
    'q.peakMin': 'peak per minute', 'q.peakHour': 'peak per hour',
    'q.billed': 'Charged · invoice', 'q.empty': 'No calls in this window yet.',
    'col.provider': 'provider', 'col.calls': 'calls · log', 'col.tokens': 'tokens',
    'col.billed': 'real money · invoice', 'col.nowRpm': 'now · rpm',
    'col.peakRpm': 'peak · rpm', 'col.peakRph': 'peak · rph', 'col.errors': 'errors',
    'col.last': 'latest',
    'log.source': 'source: Hermes log (every provider), not only the vilao invoice',
    'log.calls': 'Calls', 'log.models': 'Models used', 'log.errors': 'Errors',
    'log.billedHint': 'only the part matched to an invoice',
    'log.chart': 'Daily usage · {window} (Hermes log)',
    'acct.account': 'account', 'acct.dong': 'real money · invoice', 'acct.wallet': 'wallet balance',
    'acct.share7': '7 days', 'acct.perM': 'invoice · /1M', 'acct.keys': 'keys charged',
    'acct.burn': 'burn rate', 'acct.runsOut': 'projected run-out', 'acct.notes': 'remarks',
    'acct.reload': 'reload', 'acct.walletOn': 'read wallets', 'acct.walletOff': 'stop reading wallets',
    'acct.import': "Detect and add every home's PAT",
    'acct.empty': 'No PAT in the registry yet. Press "Detect and add every home\'s PAT" to add one.',
    'acct.noPat': 'no PAT yet', 'acct.homePat': "this home's PAT", 'acct.saveName': 'Save name',
    'acct.rename': 'Rename', 'acct.enabled': 'enabled', 'acct.disabled': 'disabled',
    'acct.on': 'Enable', 'acct.off': 'Disable', 'acct.remove': 'Remove',
    'acct.confirmRemove': 'Confirm removing this PAT',
    'acct.removeHint': 'removes it from the registry, does not revoke the PAT at vilao; needs two clicks',
    'acct.loading': 'totalling…',
    'acct.totals': 'Median đ/1M across accounts with tokens: {v}',
    'acct.unowned': 'History nobody claimed: {v}',
    'acct.noStore': 'Cannot read the per-account ledger from the plugin store.',
    'my.calls': 'calls · log', 'my.billCalls': 'calls · invoice', 'my.dong': 'real money',
    'my.paidPerM': 'paid /1M tokens', 'my.parts': 'in / out / cache', 'my.avg': 'average',
    'my.days': 'days used', 'my.last': 'last used',
    'my.note': 'Each row is a model, not an offer — the seller does not appear in the name.',
    'my.noStore': 'Cannot read the model ledger from the plugin store.'
  }
}

/* The second half of the dictionary keys by the Vietnamese sentence itself, so an inline label is
 * translated by wrapping it in t(...) rather than inventing a name for it. The vi table is filled from
 * these keys below, which keeps the parity check strict instead of one-sided. */
const SRC_EN = {
  "sắp xếp theo ": "sort by ",
  "chọn cột muốn xem (lưu lại cho lần sau)": "choose the columns to show (remembered next time)",
  "cột · ": "columns · ",
  "không rõ key": "unknown key",
  "gốc ": "original ",
  " · tỷ giá ": " · rate ",
  "đ/USD": " VND/USD",
  " (gốc ": " (original ",
  "Hermes ước tính ": "Hermes estimate ",
  " (tỷ giá cố định)": " (fixed rate)",
  "s trước": "s ago",
  "p trước": "m ago",
  "h trước": "h ago",
  "ngày trước": " days ago",
  " ngày": " days",
  " · nguồn ": " · source ",
  " (giá cũ)": " (stale)",
  "Chưa lấy được tỷ giá USD→đ, nên phần ước tính vẫn in bằng đô la.": "The USD→VND rate could not be read, so estimates are still printed in dollars.",
  "mới": "new",
  "kỳ này ": "this period ",
  " · kỳ trước ": " · previous period ",
  "Khoảng thời gian phải có bắt đầu trước kết thúc.": "The range must start before it ends.",
  "tuỳ chọn · ": "custom · ",
  "tuỳ chọn…": "custom…",
  "từ": "from",
  "đến": "to",
  "Áp dụng": "Apply",
  "đỉnh ": "peak ",
  "rê chuột vào đồ thị để đọc từng ngày": "hover the chart to read any day",
  " ngày · từ ": " days · from ",
  "tới ": "to ",
  " lượt · ": " calls · ",
  " · chưa tới": " · not reached",
  " · sớm hơn dữ liệu hóa đơn sớm nhất (": " · earlier than the oldest invoice data (",
  " · không có lượt gọi nào": " · no calls",
  "\nbấm để xem log ngày này": "\nclick to see that day's log",
  "Năm ": "Year ",
  " (T1→T12) · store giữ hóa đơn từ ": " (Jan→Dec) · the store keeps invoices from ",
  " ngày có lượt gọi tới hôm nay · bấm một ô để xem log ngày đó": " days had calls up to today · click a square to see that day's log",
  "Chưa có hóa đơn trong store.": "No invoice in the store yet.",
  "ít": "less",
  "nhiều (lượt/ngày)": "more (calls/day)",
  "Những dòng vilao tính tiền nhưng log Hermes không có lượt tương ứng — ": "Charges vilao billed but the Hermes log has no matching call — ",
  "charges thuộc về account, không thuộc về home nào cả.": "a charge belongs to the account, not to any home.",
  "trang ": "page ",
  " dòng khớp · ": " matching rows · ",
  "/trang": "/page",
  "‹ trước": "‹ prev",
  "sau ›": "next ›",
  "ngưng · ": "stopped · ",
  " lượt": " calls",
  "không còn liệt kê": "no longer listed",
  "khung giờ": "time range",
  "đang lọc đúng một ngày nên khung giờ không áp dụng — bấm để bỏ": "filtering exactly one day, so the range does not apply — click to clear",
  "ngày ": "day ",
  "kết quả": "outcome",
  "lọc model…": "filter model…",
  "chỉ lượt gọi chính": "main calls only",
  "Đọc thêm hóa đơn cho tới trang đầu tiên đã có sẵn trong store.": "Read more invoices until the first page already in the store.",
  "Đồng bộ hóa đơn": "Sync invoices",
  "Quét lại 30 ngày hóa đơn: nạp dòng mới, ghép cặp với log Hermes và điền API key cho những dòng cũ.": "Rescan 30 days of invoices: load new rows, pair them with the Hermes log and fill the API key on old rows.",
  "Quét lại 30 ngày": "Rescan 30 days",
  "Hóa đơn vilao đọc bằng PAT; bộ lọc áp lên ": "Vilao invoices are read with the PAT; the filter applies to ",
  " dòng khớp trong số đã cập nhật về máy.": " matching rows among those already synced.",
  "Chưa có dòng hóa đơn nào khớp bộ lọc trong số đã cập nhật. Bấm “Quét lại 30 ngày” để đọc sâu hơn.": "No invoice row matches the filter among those synced. Press “Rescan 30 days” to read deeper.",
  "Không đọc được log: ": "Cannot read the log: ",
  "Chưa có lượt gọi nào trong cửa sổ này. Lần mở tab sẽ quét ngược hóa đơn vilao; log tại máy đầy dần khi bạn chạy agent.": "No calls in this window yet. Opening this tab walks the vilao invoice back; the local log fills as the agent runs.",
  "home: ": "home: ",
  "Dòng hóa đơn vilao — account-level charge, log Hermes không có lượt tương ứng nên không home nào gọi cả": "Vilao invoice row — account-level charge, the Hermes log has no matching call so no home made it",
  "home của session theo state.db: ": "home of the session per state.db: ",
  " · nhãn ghi lúc gọi: ": " · label recorded at call time: ",
  "hóa đơn": "invoice",
  "home được đối chiếu lại từ state.db": "home reconciled from state.db",
  "chỉ hiện model này": "show only this model",
  "lỗi": "error",
  "cache = ": "cache = ",
  " của token": " of tokens",
  "tổng trang này": "this page total",
  " dòng": " rows",
  "bộ lọc khớp ": "filter matches ",
  "Thời điểm": "Time",
  "Nền tảng": "Platform",
  "Loại": "Kind",
  "chính": "main",
  "Tokens vào/ra": "Tokens in/out",
  "Cache đọc/ghi": "Cache read/write",
  "Độ trễ / TTFT": "Latency / TTFT",
  "Kết quả": "Outcome",
  "Hermes ước tính": "Hermes estimate",
  "Vilao hóa đơn": "Vilao invoice",
  "Khớp hóa đơn": "Invoice match",
  "Chi tiết lượt gọi": "Call detail",
  "Đóng": "Close",
  "Quét tiếp từ trang ": "Resume from page ",
  " (đang dở). Store chỉ tô được những ngày nó đang giữ.": " (unfinished). The store can only shade the days it holds.",
  "Đọc hóa đơn vilao ngược về 12 tháng (~41.000 dòng, tính bằng phút).": "Read vilao invoices back twelve months (~41,000 rows, takes minutes).",
  "Quét tiếp 12 tháng": "Resume 12 months",
  "Quét 12 tháng": "Scan 12 months",
  "xuất ": "export ",
  " dòng đang hiển thị ra file CSV": " visible rows to a CSV file",
  "Lượt gọi": "Calls",
  "vào ": "in ",
  " · ra ": " · out ",
  " · cache ": " · cache ",
  "Tiền thật · hóa đơn": "Real money · invoice",
  "tiền thật đã trừ vào ví": "real money already taken from the wallet",
  "Ước tính · bảng giá Hermes": "Estimate · Hermes price list",
  "bảng giá nội bộ, quy đổi ra đ": "internal price list, converted to dong",
  "Trung bình · mỗi ngày": "Average · per day",
  "/tháng": "/month",
  "chưa có chi tiêu": "no spending yet",
  "Chi tiêu ": "Spending ",
  "/ngày trong ": "/day over ",
  " ngày gần đây có hoạt động.": " recent days with activity.",
  " · T1→T12, mỗi ô vuông là một ngày, đậm theo số lượt gọi": " · Jan→Dec, one square per day, darker with the calls",
  "Usage mỗi ngày · ": "Daily usage · ",
  " ngày gần nhất": " most recent days",
  "tiền bị trừ": "money taken",
  "Chưa có ngày nào trong cửa sổ này.": "No day in this window yet.",
  "Tiền mỗi ngày (đ, chỉ ngày có chi tiêu)": "Money per day (VND, spending days only)",
  "Chưa có dòng nào khớp hóa đơn.": "No row matched an invoice.",
  "Độ trễ trung bình mỗi ngày (ms)": "Average latency per day (ms)",
  " của tổng đã nạp": " of the total topped up",
  "/tuần": "/week",
  "Không đọc được ví vilao: ": "Cannot read the vilao wallet: ",
  "Còn ": "Left ",
  ". Nạp thêm trong app vilao trước khi các lượt gọi fail.": ". Top up in the vilao app before calls start failing.",
  "xuất toàn bộ key đang hiển thị": "export every key shown",
  "chưa nhập": "not entered",
  " · đỉnh đo được ": " · measured peak ",
  " trên trần ": " against the ceiling ",
  " (số bạn nhập)": " (a number you entered)",
  "chưa nhập trần cho ": "no ceiling entered for ",
  " — vào Cài đặt → Custom provider": " — go to Settings → Custom provider",
  "số nhập tay, lưu lượng đo từ log của home này · ": "a number you typed, traffic measured from this home's log · ",
  " key cùng dùng một trần": " keys share one ceiling",
  "một key trong cửa sổ": "one key in the window",
  "chưa nhập trần nào": "no ceiling entered",
  "chưa nhập trần cho provider này": "no ceiling entered for this provider",
  " key": " keys",
  "một key": "one key",
  "chạm trần": "at ceiling",
  "trần riêng của key này": "this key's own ceiling",
  "trần chung của provider": "the provider's shared ceiling",
  "có": "yes",
  "Trần bạn nhập trong Cài đặt · Custom provider, đối chiếu với ": "Ceilings you typed in Settings · Custom provider, compared with ",
  "đỉnh lưu lượng đo được trong ": "the measured peak over ",
  " giờ. Trần per-key chỉ hiện khi provider có từ hai key.": " hours. A per-key ceiling only appears when the provider has two keys or more.",
  "xuất các trần đã nhập kèm số đo cùng cửa sổ": "export the entered ceilings with the same-window measurement",
  "Chưa nhập trần cho provider nào của home này, và cũng chưa có lượt gọi nào — vào Cài đặt → ": "No ceiling entered for any provider in this home, and no calls yet — go to Settings → ",
  "Custom provider (home này) để gõ RPM/TPM/TPH/TPD.": "Custom provider (this home) to type RPM/TPM/TPH/TPD.",
  "Từng key trong pool": "Each key in the pool",
  "Không đọc được nhịp gọi: ": "Cannot read the call rate: ",
  "/phút": "/min",
  "/giờ": "/hour",
  "Đang đọc số liệu từ ollama.com…": "Reading metrics from ollama.com…",
  "Ollama cloud · 30 ngày · số liệu do ollama.com tổng hợp, không phải từng lượt trong log": "Ollama cloud · 30 days · summarised by ollama.com, not per call in the log",
  "Metric của ollama cache 5 phút; bấm để đọc lại ngay.": "ollama caches this metric for 5 minutes; press to read it again now.",
  "Đọc lại": "Read again",
  "Home này chưa có OLLAMA_API_KEY trong .env, nên không có gì để đọc. Thêm key vào .env của home rồi bấm Đọc lại.": "This home has no OLLAMA_API_KEY in .env, so there is nothing to read. Add the key to the home's .env, then press Read again.",
  "ollama.com không trả lời được metric của tài khoản này.": "ollama.com did not answer with metrics for this account.",
  "Key được đọc từ .env của home đang chạy; 401 nghĩa là ollama.com không nhận key đó cho cloud API.": "The key is read from the running home's .env; a 401 means ollama.com does not accept it for the cloud API.",
  "Còn lại · included": "Left · included",
  " hạn mức": " of the allowance",
  "Hạn mức tháng": "Monthly allowance",
  "hạn mức tới ": "allowance until ",
  "Đã mua thêm": "Purchased extra",
  "Model đắt nhất (USD/1M token làm tròn bởi ollama)": "Most expensive model (USD/1M tokens, rounded by ollama)",
  "Model đã dùng (theo lượt gọi — chưa vượt hạn mức nên chưa bị tính phí)": "Models used (by calls — inside the allowance, so not charged)",
  "cập nhật ": "updated ",
  "s trước · ": "s ago · ",
  " · bucket cuối cùng đang tính dở nên chưa đủ ngày": " · the last bucket is still being filled, so it is not a full day",
  "mới bán": "newly listed",
  "ngừng bán": "no longer sold",
  "độ trễ ": "latency ",
  " lượt toàn marketplace": " calls marketplace-wide",
  "so với giá đã lưu ngày trước\n": "against the price saved yesterday\n",
  "offer mới xuất bản": "newly published offer",
  "offer không còn trên marketplace": "offer gone from the marketplace",
  "tìm model / provider…": "find model / provider…",
  "mọi provider (": "every provider (",
  "đang đọc bảng giá từ vilao…": "reading the price list from vilao…",
  " offer đang bán · ": " offers on sale · ",
  " — mỗi model thật sự tốn bao nhiêu nằm ở tab Model của tôi": " — what each model really costs is on the My models tab",
  "đổi giá · ": "price change · ",
  " so với ": " against ",
  "Bảng giá là trang công khai, cache 6 giờ; bấm để đọc lại ngay.": "The price list is a public page cached for 6 hours; press to read it again now.",
  "Đọc lại bảng giá": "Read the price list again",
  "Không đọc được bảng model từ vilao.": "Cannot read the model list from vilao.",
  "Mỗi dòng là một offer: cùng một model có nhiều provider bán với giá khác nhau — đó là lý do bảng này dài hơn số model.": "Each row is an offer: one model is sold by several providers at different prices — which is why this table is longer than the model count.",
  " offer đang lọc (toàn bộ, không chỉ trang này)": " filtered offers (all of them, not just this page)",
  "Không offer nào khớp bộ lọc.": "No offer matches the filter.",
  "đang đọc bảng giá…": "reading the price list…",
  "hôm trước": "yesterday",
  "ghép vào lượt log ": "matched into log calls ",
  "hóa đơn riêng ": "standalone invoice ",
  "chưa đủ số để suy ra giá (cần tiền hóa đơn và token đã tính)": "not enough data to infer a price (needs invoice money and billed tokens)",
  "hóa đơn ": "invoice ",
  " token (gồm cache đọc)": " tokens (cache reads included)",
  "đã tính tiền ": "billed ",
  " token": " tokens",
  "thời gian phản hồi trung bình của các lượt log": "average response time of the logged calls",
  "profile đã gọi model này (hóa đơn không mang home)": "profiles that called this model (invoices carry no home)",
  "key đã bị trừ tiền: ": "keys charged: ",
  "chưa hóa đơn nào nêu key": "no invoice named a key",
  "lần đầu ": "first ",
  " · lần cuối ": " · last ",
  "hóa đơn không rõ home": "invoice · unknown home",
  "đang cộng sổ…": "totalling…",
  " cả store": " · whole store",
  " trong ": " in ",
  'dấu * là phần ước tính (Hermes hoặc bảng giá), chưa có hóa đơn xác nhận':
    'a * marks an estimated share (Hermes or the price table) with no confirming invoice',
  "Không đọc được sổ model từ store của plugin.": "Cannot read the model ledger from the plugin store.",
  "Mỗi dòng là một model, không phải một offer — seller không xuất hiện trên hóa đơn, ": "Each row is a model, not an offer — the seller does not appear on the invoice, ",
  "nên giá theo seller nằm ở tab Bảng giá.": "so per-seller prices live on the Price list tab.",
  " model đang lọc ra file CSV": " filtered models to a CSV file",
  "Chưa model nào trong cửa sổ này.": "No model in this window yet.",
  "Store chưa ghi lượt nào trong cửa sổ này.": "The store recorded no call in this window.",
  "đang dùng": "active",
  "đã thu hồi": "revoked",
  "ngưng": "stopped",
  "Không đọc được trạng thái key. Thử kiểm tra lại khi backend kết nối được.": "Cannot read key status. Try again once the backend is reachable.",
  "Trạng thái key Ollama": "Ollama key status",
  "Ollama · trạng thái key": "Ollama · key status",
  "Đang kiểm tra key…": "Checking the key…",
  "Kiểm tra lại key": "Check the key again",
  "Kiểm tra GET /api/balance trên ollama.com, cache 5 phút. ": "Checks GET /api/balance on ollama.com, cached 5 minutes. ",
  "Key bị từ chối không dùng cho bộ đo; lỗi mạng chưa chứng minh key hỏng. Không đổi key gọi model.": "A rejected key is not used as the meter; a network error does not prove the key is broken. The key used for calls is never changed.",
  "Không đọc được trạng thái key. Backend cần nạp route /keys/health.": "Cannot read key status. The backend needs to load the /keys/health route.",
  " key khác nhau · ": " distinct keys · ",
  " cấu hình home": " home configurations",
  "Chưa cấu hình key Ollama trong các home. Thêm key trong cấu hình Ollama của home cần dùng.": "No Ollama key configured in any home. Add a key in the Ollama config of the home that needs one.",
  ": không đọc được cấu hình (": ": cannot read the config (",
  "Bộ đo đang dùng": "meter in use",
  "Chưa kiểm tra": "not checked yet",
  "Kiểm tra lúc ": "checked at ",
  "Chưa có kết quả": "no result yet",
  "chi tiết": "detail",
  "Không đọc được danh sách key.": "Cannot read the key list.",
  "Ngân sách ngày": "Daily budget",
  "không đặt": "not set",
  "reset sau ": "resets in ",
  "vilao không trả lời ngày reset": "vilao did not return the reset date",
  "Ngân sách tháng": "Monthly budget",
  "Lượt của key": "Calls on this key",
  "Key này đã trả · vilao": "Paid by this key · vilao",
  "cả đời, theo vilao": "lifetime, per vilao",
  "vilao trả về ngày reset nhưng không trả về số đã tiêu trong kỳ — hai ô ngân sách là hạn mức, không phải thanh tiến trình.": "vilao returns the reset date but not the amount spent this period — the two budget boxes are limits, not progress bars.",
  "Key này không có bảng giá riêng.": "This key has no price list of its own.",
  "vai ": "role ",
  "mở ": "opened ",
  "hoạt động ": "active ",
  "tài khoản ": "account ",
  "đã trả": "paid",
  "đang chờ": "pending",
  "đang đọc…": "reading…",
  "Không đọc được lịch sử nạp.": "Cannot read the top-up history.",
  "còn ~": "~",
  " ngày ở tốc độ 30 ngày gần nhất": " days left at the last-30-day rate",
  "Lịch sử chưa gắn chủ: ": "History nobody claimed: ",
  " dòng hóa đơn đã vào store trước khi có registry ": " invoice rows entered the store before the registry ",
  "). Đọc lại bill một lần là nó tự chia về từng tài khoản.": "). One invoice re-read splits them back to their owners.",
  "% tổng tiền": "% of the money",
  "không có token nào trên hóa đơn nên không tính được đ/1M": "no tokens on the invoice, so đ/1M cannot be computed",
  "cả hai feed, ghép theo bill_account": "both feeds, paired by bill_account",
  "chưa đọc ví — bấm \"đọc ví\" ở đầu tab để lấy số dư còn lại": "wallet not read — press \"read wallets\" at the top of the tab to get the remaining balance",
  "còn lại trong ví sau lần đọc gần nhất · ": "left in the wallet as of the last read · ",
  "tiền thật · hóa đơn trong 7 ngày lịch gần nhất": "real money · invoice in the last 7 calendar days",
  "tiền thật · hóa đơn trong 30 ngày lịch gần nhất": "real money · invoice in the last 30 calendar days",
  "không đủ số để suy ra giá: tài khoản này có hóa đơn nhưng 0 token đã billed": "not enough data to infer a price: this account has invoices but 0 billed tokens",
  " · trung vị mọi tài khoản xem ở dòng dưới": " · the all-account median is on the line below",
  "key nhiều nhất: ": "top key: ",
  "chưa có lần nào": "never yet",
  " ngày trước": " days ago",
  "trung bình mỗi ngày trong 30 ngày gần nhất": "average per day over the last 30 days",
  "/ngày": "/day",
  "chỉ có sau khi bấm \"đọc ví\": cần cả số dư còn lại lẫn tốc độ đốt": "only after pressing \"read wallets\": needs both the remaining balance and the burn rate",
  "không có nhận xét nào: mọi ngưỡng đều chưa chạm": "no remark: no threshold has been reached",
  "chưa gắn tài khoản": "not attached to an account",
  "đã thêm ": "added ",
  " tài khoản": " accounts",
  " · bỏ qua ": " · skipped ",
  "vilao/store từ chối: ": "vilao/store refused: ",
  "một GET /account/balance cho mỗi tài khoản đang bật — ": "one GET /account/balance per enabled account — ",
  "tắt chế độ này thì tab chỉ đọc store nhà, không gọi vilao": "with this off the tab only reads the local store and never calls vilao",
  "đọc VILAO_PAT của từng home, hỏi /account/me xem mỗi PAT là tài khoản nào, và ghi kết quả vào accounts.json": "reads each home's VILAO_PAT, asks /account/me which account each PAT is, and writes the answer to accounts.json",
  " nhóm chi tiêu · ": " spending groups · ",
  " tiền thật · hóa đơn": " real money · invoice",
  "Không đọc được sổ theo tài khoản từ store của plugin.": "Cannot read the per-account ledger from the plugin store.",
  "Mỗi dòng là một tài khoản vilao (một PAT). Tiền cộng cả hai feed; \"chưa gắn tài khoản\" ": "Each row is a vilao account (one PAT). Money sums both feeds; \"not attached to an account\" ",
  "là hóa đơn vào store trước đợt này và sẽ tự chia về đúng chủ khi đọc lại bill.": "means the invoice entered the store before this wave and will split back to its owner when the bill is re-read.",
  " tài khoản đang lọc ra file CSV": " filtered accounts to a CSV file",
  "Chưa có hóa đơn nào trong cửa sổ này.": "No invoice in this window yet.",
  "Store chưa ghi hóa đơn nào trong cửa sổ này.": "The store recorded no invoice in this window.",
  "Trung vị đ/1M mọi tài khoản có token: ": "Median đ/1M across accounts with tokens: ",
  " · đọc ví: ": " · wallets read: ",
  "chưa (bấm \"đọc ví\")": "no (press \"read wallets\")",
  " tài khoản · token chỉ hiện 4 ký tự cuối": " accounts · tokens show only the last 4 characters",
  "trống — mọi số liệu đang dùng PAT của home đang chạy": "empty — every figure is using the running home's PAT",
  "Chưa có PAT nào trong registry. Bấm \"Nhận diện & thêm PAT của các home\" ở trên.": "No PAT in the registry yet. Press \"Detect and add every home's PAT\" above.",
  "xóa khỏi registry chứ không thu hồi PAT bên vilao; cần bấm hai lần": "removes it from the registry without revoking the PAT at vilao; needs two clicks",
  " · lần cuối dùng ": " · last used ",
  " · thêm từ ": " · added from ",
  "từ ": "from ",
  " tới ": " to ",
  " · bấm để xem từng lượt gọi": " · click to see every call",
  "tiền thật từ hóa đơn vilao — không ai đè": "real money from the vilao invoice — nothing overrides it",
  "Hermes tự đọc từ metadata của provider": "Hermes read it from the provider's metadata",
  "model :free — 0đ theo khuyến mãi, không tra bảng giá": ":free model — 0đ under the promotion, no price lookup",
  "bảng giá gốc (OpenRouter/models.dev) — tầng thứ ba, làm mới mỗi tuần": "reference price (OpenRouter/models.dev) — third tier, refreshed weekly",
  "chưa có nguồn giá cho model này": "no price source for this model yet",
  "tham chiếu": "reference",
  "so kỳ trước cùng độ dài · ": "against the previous window of the same length · ",
  "lượt ": "calls ",
  "lượt": "calls",
  "tiền thật ": "real money ",
  "tiền thật": "real money",
  "lượt gọi": "calls",
  "token đọc từ cache": "tokens read from cache",
  "Lượt gọi chia theo home": "Calls split by home",
  "Chưa có phiên nào trong cửa sổ này.": "No session in this window yet.",
  "Chưa có model nào trong log ở cửa sổ này.": "No model in the log for this window.",
  "Backend đang chạy chưa có route /activity — plugin Python chỉ nạp lại khi tiến trình dashboard ": "The running backend has no /activity route — the Python plugin only reloads when the dashboard process ",
  "khởi động lại (đóng/mở ứng dụng không đủ).": "restarts (closing and opening the app is not enough).",
  "Không đọc được state.db của các home.": "Cannot read any home's state.db.",
  "Đang đọc state.db của các home…": "Reading the homes' state.db…",
  "nguồn: state.db + skills/.usage.json của ": "source: state.db + skills/.usage.json from ",
  " home · cùng số với tab Usage của ứng dụng Hermes": " homes · the same numbers as the Hermes app's Usage tab",
  "Route đọc lại toàn bộ mỗi 2 phút; ": "The route re-reads everything every 2 minutes; ",
  " ms cho lần đọc vừa rồi.": " ms for the last read.",
  "state.db giữ số theo ngày nên không cắt được một kỳ trước cùng độ dài.": "state.db keeps daily numbers, so a previous window of the same length cannot be cut.",
  "không có delta: nguồn chỉ có bucket ngày": "no delta: the source only has day buckets",
  "Vài home không đọc được — số liệu dưới chỉ tính phần còn lại.": "Some homes could not be read — the figures below cover only the rest.",
  "Phiên": "Sessions",
  "mọi phiên Hermes ghi lại, không chỉ phiên có lượt gọi trong ledger": "every session Hermes recorded, not only those with calls in the ledger",
  "Lượt API": "API calls",
  "Tool đã gọi": "Tool calls",
  "theo cửa sổ ngày": "over the day window",
  "Skill đã dùng": "Skills used",
  "số liệu tích lũy, không theo cửa sổ ngày": "lifetime figures, not limited to the day window",
  "Việc nền": "Background work",
  "nén ngữ cảnh, vision, đặt tên, review — ledger không thấy những lượt này": "context compression, vision, titling, review — the ledger does not see these calls",
  "Mỗi ngày · ": "Each day · ",
  " (đếm theo phiên, không theo tiền)": " (counted by session, not by money)",
  "lượt API": "API calls",
  "phiên": "sessions",
  "source là cột Hermes ghi lại phiên được mở từ đâu.": "source is the column where Hermes records where the session was opened from.",
  "Phiên đến từ đâu": "Where sessions come from",
  "session_model_usage là bảng Hermes ghi mọi lượt gọi phụ; lượt chính của phiên nằm ở bảng ": "session_model_usage is the table where Hermes records every auxiliary call; the session's main calls live in the ",
  "sessions nên không bị tính hai lần ở đây.": "sessions table, so they are not counted twice here.",
  "Việc nền đốt token (theo cửa sổ ": "Background work burning tokens (window ",
  "Tool được gọi nhiều nhất · ": "Most-called tools · ",
  "Skill đã dùng · tích lũy từ trước tới nay, gộp từ .usage.json của cả ": "Skills used · lifetime totals, merged from every .usage.json across ",
  " home": " homes",
  "Hai cách đếm, cùng cửa sổ ": "Two ways of counting, same window ",
  "state.db (Hermes đếm mọi lượt API): ": "state.db (Hermes counts every API call): ",
  "ledger của plugin (chỉ lượt hook bắt được): ": "plugin ledger (only calls the hook caught): ",
  " dòng · ": " rows · ",
  "Khoảng chênh là những lượt nằm ngoài tầm hook: việc nền, phiên của home chưa bật ": "The gap is the calls beyond the hook's reach: background work, sessions from a home without the ",
  "plugin, cron và sub-agent. Tab này hiển thị cả hai thay vì tự hoà giải chúng.": "plugin enabled, cron and sub-agents. This tab shows both instead of quietly reconciling them.",
  "chưa dùng": "never used",
  "Không có dòng nào.": "No rows.",
  "Tạo lệnh nạp ": "Create a top-up order for ",
  "kiểm định thất bại": "SVG check failed",
  "chưa có kiểm định SVG": "no SVG check yet",
  "không rõ ngày": "unknown date",
  "thất bại, không có điểm": "failed, no score",
  "chưa chạy": "not run",
  "phản hồi": "responses",
  " thành công · ": " succeeded · ",
  " lỗi": " errors",
  "chưa có số liệu": "no data yet",
  "độ trễ": "latency",
  "giá vào/ra": "input/output price",
  " · provider đã xác minh": " · verified provider",
  " · chưa xác minh": " · not verified",
  " · nhấn \"mở\" để xem trang Vilao của offer này": " · press \"open\" to see this offer's Vilao page",
  " · qua ": " · via ",
  " · không rõ provider": " · unknown provider",
  "Hermes ghi log ": "Hermes logged ",
  " lượt lỗi": " error calls",
  " · ": " · ",
  "vilao xuất ": "vilao issued ",
  " hóa đơn riêng cho model này": " standalone invoices for this model",
  "không có hóa đơn độc lập — tiền (nếu có) nằm trên các lượt đã ghép cặp": "no standalone invoice — the money, if any, sits on matched calls",
  "(toàn bộ ": "(of ",
  "đã quá hạn": "already expired",
  " ngày ": " days ",
  "không có host": "no host",
  "(config.yaml không có base_url)": "(config.yaml has no base_url)",
  " model trong config.yaml": " models in config.yaml",
  " · đã lưu vào providers.json": " · saved to providers.json",
  "0 = không trần": "0 = no ceiling",
  "Trần tự nhập, dùng khi nhà cung cấp không công bố hạn mức. Để trống hoặc 0 là tắt.": "A ceiling you type in, for when the provider publishes no limit. Empty or 0 turns it off.",
  "chọn từ ": "choose from ",
  " provider home này khai báo": " providers this home declares",
  " · đã lưu trần cho ": " · ceilings saved for ",
  "đang lưu…": "saving…",
  "Trần đã lưu nhưng không còn trong cấu hình: ": "Ceilings saved but no longer in the config: ",
  " — những ô này không đo dòng nào, xoá chúng khỏi providers.json là đủ.": " — these boxes measure no traffic; deleting them from providers.json is enough.",
  "Lưu vào ": "Saved to ",
  "/plugin-data/resetwatch/providers.json — per-home, nên hai home cùng dùng một host vẫn có hai trần ": "/plugin-data/resetwatch/providers.json — per-home, so two homes sharing one host still get two ",
  "riêng. Trần per-key cần số liệu của từng key nên nằm ở tab Hạn mức (đợt này chưa có).": "separate ceilings. A per-key ceiling needs per-key data, so it lives on the Limits tab.",
  "đổi ": "changed ",
  " dòng · giữ giá Hermes cho ": " rows · kept the Hermes price for ",
  " model · không khớp ": " models · unmatched ",
  "nguồn đang lỗi — vẫn dùng bảng cũ (": "the source is failing — still using the old table (",
  "đã tải ": "loaded ",
  " dòng giá": " price rows",
  "Không chạy được: ": "Could not run: ",
  "tải lúc ": "downloaded at ",
  " dòng · nguồn ": " rows · source ",
  " · ĐÃ CŨ": " · STALE",
  "Chỉ điền giá cho lượt gọi chưa có hóa đơn và chưa có giá Hermes; chạy lại không đổi gì.": "Only fills a price for calls with no invoice and no Hermes price; running it again changes nothing.",
  "không đọc được /settings từ backend của plugin": "cannot read /settings from the plugin backend",
  "VND (đ)": "VND (đ)",
  "Tiếng Việt": "Tiếng Việt",
  "Lượt gọi · 30 ngày": "Calls · 30 days",
  "ollama tính phí · 30 ngày": "ollama charged · 30 days",
  "trong hạn mức, chưa mất phí": "inside the allowance, not charged",
  "Token vào/ra": "Tokens in/out",
  " token đọc từ cache": " tokens read from cache",
  "Tiền · vilao + ước tính": "Money · vilao + estimate",
  "tiền · vilao + ước tính": "money · vilao + estimate",
  "tiền · vilao + ước tính ": "money · vilao + estimate ",
  "ước tính được tính như tiền đã tiêu": "estimates count as money already spent",
  " (vilao ": " (vilao ",
  " + ước tính ": " + estimate ",
  " (ước tính ": " (estimate ",
  "Tiền mỗi ngày (đ, vilao + ước tính)": "Money per day (VND, vilao + estimate)",
  "Chưa có ngày nào có chi tiêu.": "No day with spending yet.",
  "reset ": "reset ",
  " · dùng trong kỳ ": " · used this period ",
  " / trần ": " / ceiling ",
  " · chưa nhập": " · no ceiling",
  " · đã dùng ": " · used ",
  " · dùng trong cửa sổ trượt ": " · used in the trailing window ",
}
const KEY_VI = {
  'acct.addPat': 'Thêm / cập nhật PAT',
  'acct.patPlaceholder': 'dán PAT vilao (không hiện lại)',
  'acct.nameOpt': 'tên (tuỳ chọn)',
  'acct.patHint': 'PAT chỉ đi tới vilao.ai để hỏi /account/me và được lưu trong accounts.json trên máy này; trang chỉ hiện 4 ký tự cuối.',
  'acct.patAdded': 'đã thêm {name} ({tail})',
  'ước tính ': 'ước tính ', ' · ước tính ': ' · ước tính ',
  'sub.goModels': 'Đăng ký model ở tab Bảng giá để chọn đúng provider (seller) — ở đây chỉ huỷ được.',
  'sub.openModels': 'Mở Bảng giá',
  'sub.hintKeys': 'Bảng bên dưới cho biết mỗi subscription thuộc provider nào; nút huỷ cần xác nhận lần hai.',
  'sub.stale': 'tải lại bảng giá',
  'sub.noProvider': 'Dòng này thiếu provider_id (cache cũ) — bấm "Đọc lại bảng giá" ở đầu tab.',
  'sub.passPlaceholder': 'mật khẩu giao dịch (nếu vilao hỏi)',
  'sub.passHint': 'Chỉ gửi kèm lần đăng ký này tới vilao, không lưu vào đĩa/registry; để trống nếu tài khoản không đặt mật khẩu giao dịch.',
  'đang bật': 'đang bật',
  'riêng. Trần per-key nằm ở tab Hạn mức.': 'riêng. Trần per-key nằm ở tab Hạn mức.',
  'native · đo được': 'native · đo được',
  'đã lưu trần': 'đã lưu trần',
  'tự nhập': 'tự nhập',
  'provider id chỉ gồm chữ, số và . _ : - (tối đa 40 ký tự)':
    'provider id chỉ gồm chữ, số và . _ : - (tối đa 40 ký tự)',
  ' · không khai báo trong config.yaml — đo theo tên provider trong log':
    ' · không khai báo trong config.yaml — đo theo tên provider trong log',
  'provider khả dụng: ': 'provider khả dụng: ',
  ' · config.yaml: ': ' · config.yaml: ',
  'thêm provider id (vd openai, anthropic, nvidia)': 'thêm provider id (vd openai, anthropic, nvidia)',
  'Dùng id này': 'Dùng id này',
  'Đang theo dõi ': 'Đang theo dõi ',
  ' provider': ' provider',
  'đã tắt': 'đã tắt',
  'set.bar': 'Thanh trạng thái',
  'set.bar.note': 'Chọn mục hiện trên thanh trạng thái và popover của nó. Mặc định hiện tất cả.',
  'bar.balance': 'Khối số dư', 'bar.ceilings': 'Hạn mức provider', 'bar.recent': 'Request gần đây',
  'Tắt một provider thì cả khối số dư lẫn hạn mức của provider đó biến mất khỏi status bar.':
    'Tắt một provider thì cả khối số dư lẫn hạn mức của provider đó biến mất khỏi status bar.',
  'mcol.subscribe': 'đăng ký',
  'sub.already': 'đã đăng ký',
  'sub.confirmShort': 'Xác nhận',
  'sub.noteKey': 'đã đăng ký {model} cho {key}',
  'chưa có key': 'chưa có key',
  'đăng ký model vào key này': 'subscribe a model to this key',
  'kcol.sub': 'đăng ký',
  'sub.placeholder': 'model id để đăng ký (vd cx/gpt-6-astra)',
  'sub.add': 'Đăng ký',
  'sub.confirm': 'Xác nhận đăng ký {model}',
  'sub.busy': 'đang gửi…',
  'sub.note': 'đã đăng ký {model}',
  'sub.removed': 'đã huỷ {model}',
  'sub.remove': 'huỷ',
  'sub.removeConfirm': 'Xác nhận huỷ',
  'sub.hint': 'Gõ model id từ tab Bảng giá hoặc Model của tôi; mỗi thao tác đăng ký/huỷ cần bấm xác nhận lần hai.',
  'svg.ok': 'đạt', 'svg.maybe': 'nghi ngờ', 'svg.fail': 'không đạt',
  'mwin.30d': '30 ngày', 'mwin.90d': '90 ngày', 'mwin.all': 'cả store',
  'ceil.rpm': 'lượt mỗi phút', 'ceil.rph': 'lượt mỗi giờ', 'ceil.tpm': 'token mỗi phút',
  'ceil.tph': 'token mỗi giờ',
  'ceil.tpd': 'token mỗi ngày', 'alert.percent': '% của trần', 'alert.rpm': 'dùng / trần (RPM)',
  'lwin.1m': '1 tháng', 'lwin.3m': '3 tháng', 'lwin.1y': '1 năm',
  'sess.session': 'phiên', 'sess.platform': 'nền', 'sess.length': 'dài',
  'lmcol.origin': 'nguồn giá', 'lmcol.money': 'tiền · hóa đơn + ước tính', 'lmcol.avg': 'trễ TB',
  'skill.use': 'dùng', 'skill.view': 'xem', 'skill.patch': 'sửa', 'skill.last': 'lần cuối',
  'acc.col.dong': 'tiền thật · hóa đơn', 'acc.col.30d': '30 ngày', 'acc.col.last': 'lần cuối',
  'awin.30d': '30 ngày', 'awin.90d': '90 ngày', 'awin.all': 'cả store',
  'kcol.status': 'trạng thái', 'kcol.calls': 'lượt gọi', 'kcol.24h': '24 giờ · hóa đơn',
  'kcol.spent': 'đã tiêu · hóa đơn', 'kcol.total': 'tổng lượt', 'kcol.paidLife': 'đã trả · vilao (cả đời)',
  'kcol.created': 'mở từ', 'kcol.models': 'model này gọi được', 'kcol.callsMade': 'lượt đã gọi',
  'kcol.paid': 'đã trả', 'pay.method': 'hình thức', 'pay.created': 'lúc tạo', 'pay.settled': 'tiền về ví',
  'kstatus.valid': 'Hợp lệ', 'kstatus.rejected': 'Bị từ chối', 'kstatus.unreachable': 'Chưa kết nối được',
  'kstatus.rateLimited': 'Giới hạn tần suất', 'kstatus.unavailable': 'Dịch vụ đang lỗi',
  'kstatus.unexpected': 'Chưa xác minh được',
  'mcol.kind': 'loại', 'mcol.context': 'ngữ cảnh', 'mcol.in': 'giá vào', 'mcol.out': 'giá ra',
  'mcol.cacheRead': 'cache đọc', 'mcol.floor': 'sàn · mỗi lượt', 'mcol.success': 'thành công',
  'mcol.change': 'đổi giá', 'mcol.open': 'mở',
  'mycol.dong': 'tiền · hóa đơn + ước tính', 'mycol.days': 'ngày dùng', 'mycol.last': 'lần cuối',
  'pay.amount': 'số tiền', 'pay.txid': 'mã giao dịch', 'pay.expires': 'hết hạn',
  'poolcol.ceiling': 'trần', 'poolcol.atCeiling': 'chạm trần', 'poolcol.reset': 'reset',
  'reset.mode': 'Kiểu reset', 'reset.rolling': 'đỉnh cửa sổ trượt', 'reset.window': 'cửa sổ trượt',
  'reset.clock': 'mốc giờ cố định',
  'reset.dayHour': 'giờ reset ngày', 'reset.clockShort': 'mốc {h}:00', 'reset.rollingShort': 'cuộn',
  'reset.clock.tip': 'reset đầu mỗi phút/giờ; ngày reset lúc {h}:00',
  'reset.rolling.tip': 'luôn là cửa sổ trượt 1 phút / 1 giờ / 24 giờ',
  'reset.note': 'clock: phút và giờ reset ở đầu mốc, ngày reset lúc giờ chọn; rolling: luôn là cửa sổ trượt.',
  'range.1h': '1 giờ', 'range.6h': '6 giờ', 'range.24h': '24 giờ', 'range.7d': '7 ngày',
  'range.30d': '30 ngày', 'range.90d': '90 ngày', 'range.all': 'toàn bộ',
  'outcome.all': 'mọi kết quả', 'outcome.ok': 'thành công', 'outcome.error': 'lỗi',
  'state.matched': 'đã ghép hai nguồn', 'state.local': 'chỉ log Hermes', 'state.bill': 'chỉ hóa đơn vilao',
  'opt.everyHome': 'mọi home', 'opt.billNoHome': 'hóa đơn · không rõ home',
  'opt.everyKey': 'mọi key', 'opt.everyProvider': 'mọi provider',
  'mode.hermes': 'Hermes gọi', 'mode.vilao': 'Hóa đơn Vilao',
  'logcol.hour': 'giờ', 'logcol.day': 'ngày', 'logcol.inout': 'vào → ra', 'logcol.total': 'tổng token',
  'price.matchesLink': 'Xem đối chiếu giá →',
  'pm.title': 'Đối chiếu giá · tầng 3 đã ghép model nào với giá nào',
  'pm.order': 'Thứ tự tầng: hóa đơn vilao → giá Hermes đọc được → bảng giá tham chiếu. Bảng không bao giờ đè lên hai tầng trên.',
  'pm.openList': 'Mở bảng giá', 'pm.err': 'không đọc được /pricing/matches từ backend của plugin',
  'pm.viaAlias': ' · ghép qua alias', 'pm.aliasTitle': 'alias đã xác nhận: {alias}',
  'pm.unknown': 'không có trong bảng hiện tại', 'pm.noPrice': 'bảng không có giá cho model này',
  'pm.usdPerM': '{v} USD/1M',
  'pm.c.scopes': 'Tổ hợp home × provider × model', 'pm.c.models': 'Model (id)',
  'pm.h.scopes': '{homes} home · {providers} provider', 'pm.h.multi': '{n} model đi qua nhiều tổ hợp',
  'pm.c.applied': 'Đã áp bảng giá',
  'pm.c.shadow': 'Bảng chỉ tham khảo', 'pm.c.free': 'Miễn phí', 'pm.c.unmatched': 'Chưa khớp giá',
  'pm.h.applied': 'tiền của model này do tầng 3 tính',
  'pm.h.shadow': 'hóa đơn hoặc Hermes đã có giá, bảng chỉ để đối chiếu',
  'pm.h.unmatched': 'không tầng nào biết giá — đang là 0đ',
  'pm.f.all': 'tất cả', 'pm.f.unmatched': 'chưa khớp', 'pm.f.applied': 'đã áp',
  'pm.f.shadow': 'tham khảo', 'pm.f.free': 'miễn phí',
  'pm.s.bill': 'hóa đơn vilao', 'pm.s.hermes': 'giá Hermes', 'pm.s.reference': 'bảng giá đã áp',
  'pm.s.free': 'miễn phí', 'pm.s.ready': 'khớp được, chưa dùng', 'pm.s.unmatched': 'chưa khớp',
  'pm.empty': 'Chưa có model nào trong store.', 'pm.emptyFilter': 'Không có dòng nào ở bộ lọc này.',
  'pm.suggest.title': 'Gợi ý ghép cho model chưa khớp',
  'pm.suggest.note': 'Bấm một ứng viên để chọn, bấm lần nữa để xác nhận; alias được lưu vào aliases.json và giá được tính lại ngay. Chỉ ghép khi bạn chắc đó là cùng một model.',
  'pm.suggest.none': 'Không có ứng viên đủ gần — để nguyên thì model này vẫn 0đ.',
  'pm.reason.tokens': 'trùng {n} từ', 'pm.reason.prefix': 'cùng tiền tố', 'pm.free': 'miễn phí',
  'pm.confirm': 'Xác nhận ghép {id}',
  'pm.saved': 'đã ghép {model} → {canonical} và định giá lại',
  'pm.aliasErr': 'Không lưu được alias: ',
  'pmcol.home': 'home', 'pmcol.provider': 'provider', 'pmcol.state': 'trạng thái',
  ' · tài khoản ': ' · account ',
  'pmcol.canonical': 'model trong bảng', 'pmcol.source': 'nguồn',
  ' alias': ' alias',
  'Chưa có PAT nào trong registry. Dán PAT ở trên, hoặc bấm "Nhận diện & thêm PAT của các home".':
    'Chưa có PAT nào trong registry. Dán PAT ở trên, hoặc bấm "Nhận diện & thêm PAT của các home".',
  'pmcol.in': 'giá vào /1M', 'pmcol.out': 'giá ra /1M', 'pmcol.money': 'tiền · vilao + ước tính',
}
const KEY_EN = {
  'acct.addPat': 'Add / update PAT',
  'acct.patPlaceholder': 'paste the vilao PAT (never shown again)',
  'acct.nameOpt': 'name (optional)',
  'acct.patHint': 'The PAT only goes to vilao.ai for /account/me and is stored in accounts.json on this machine; the page shows only the last 4 characters.',
  'acct.patAdded': 'added {name} ({tail})',
  'ước tính ': 'estimate ', ' · ước tính ': ' · estimate ',
  'sub.goModels': 'Subscribe a model on the Price list tab to pick the exact provider (seller); here you can only remove.',
  'sub.openModels': 'Open Price list',
  'sub.hintKeys': 'The table below shows which provider each subscription belongs to; removal needs a second click.',
  'sub.stale': 'reload list',
  'sub.noProvider': 'This row has no provider_id (old cache) — press "Read the price list again" at the top of the tab.',
  'sub.passPlaceholder': 'transaction password (if vilao asks)',
  'sub.passHint': 'Sent only with this subscription to vilao; never written to disk or the registry. Leave empty when the account has no transaction password.',
  'đang bật': 'on',
  'riêng. Trần per-key nằm ở tab Hạn mức.': 'separate. Per-key ceilings live on the Limits tab.',
  'native · đo được': 'native · measured',
  'đã lưu trần': 'ceiling saved',
  'tự nhập': 'typed',
  'provider id chỉ gồm chữ, số và . _ : - (tối đa 40 ký tự)':
    'provider id may only contain letters, digits and . _ : - (40 characters max)',
  ' · không khai báo trong config.yaml — đo theo tên provider trong log':
    ' · not declared in config.yaml — measured by the provider name in the log',
  'provider khả dụng: ': 'providers available: ',
  ' · config.yaml: ': ' · config.yaml: ',
  'thêm provider id (vd openai, anthropic, nvidia)': 'add a provider id (e.g. openai, anthropic, nvidia)',
  'Dùng id này': 'Use this id',
  'Đang theo dõi ': 'Tracking ',
  ' provider': ' providers',
  'đã tắt': 'off',
  'set.bar': 'Status bar',
  'set.bar.note': 'Choose what the status bar and its popover show. Everything is on by default.',
  'bar.balance': 'Balance block', 'bar.ceilings': 'Provider ceilings', 'bar.recent': 'Recent requests',
  'Tắt một provider thì cả khối số dư lẫn hạn mức của provider đó biến mất khỏi status bar.':
    'Turning a provider off hides both its balance block and its ceilings from the status bar.',
  'mcol.subscribe': 'subscribe',
  'sub.already': 'subscribed',
  'sub.confirmShort': 'Confirm',
  'sub.noteKey': 'subscribed {model} on {key}',
  'chưa có key': 'no key yet',
  'đăng ký model vào key này': 'subscribe a model to this key',
  'kcol.sub': 'subscription',
  'sub.placeholder': 'model id to subscribe (e.g. cx/gpt-6-astra)',
  'sub.add': 'Subscribe',
  'sub.confirm': 'Confirm subscribing {model}',
  'sub.busy': 'sending…',
  'sub.note': 'subscribed {model}',
  'sub.removed': 'removed {model}',
  'sub.remove': 'remove',
  'sub.removeConfirm': 'Confirm removal',
  'sub.hint': 'Type a model id from the Price list or My models tab; every subscribe or remove needs a second click.',
  'svg.ok': 'pass', 'svg.maybe': 'doubtful', 'svg.fail': 'fail',
  'mwin.30d': '30 days', 'mwin.90d': '90 days', 'mwin.all': 'whole store',
  'ceil.rpm': 'calls per minute', 'ceil.rph': 'calls per hour', 'ceil.tpm': 'tokens per minute',
  'ceil.tph': 'tokens per hour',
  'ceil.tpd': 'tokens per day', 'alert.percent': '% of the ceiling', 'alert.rpm': 'used / ceiling (RPM)',
  'lwin.1m': '1 month', 'lwin.3m': '3 months', 'lwin.1y': '1 year',
  'sess.session': 'session', 'sess.platform': 'platform', 'sess.length': 'length',
  'lmcol.origin': 'price source', 'lmcol.money': 'money · invoice + estimate', 'lmcol.avg': 'avg latency',
  'skill.use': 'used', 'skill.view': 'viewed', 'skill.patch': 'edited', 'skill.last': 'last used',
  'acc.col.dong': 'real money · invoice', 'acc.col.30d': '30 days', 'acc.col.last': 'last seen',
  'awin.30d': '30 days', 'awin.90d': '90 days', 'awin.all': 'whole store',
  'kcol.status': 'status', 'kcol.calls': 'calls', 'kcol.24h': '24 h · invoice',
  'kcol.spent': 'spent · invoice', 'kcol.total': 'total calls', 'kcol.paidLife': 'paid · vilao (lifetime)',
  'kcol.created': 'created', 'kcol.models': 'models this key can call', 'kcol.callsMade': 'calls made',
  'kcol.paid': 'paid', 'pay.method': 'method', 'pay.created': 'created at', 'pay.settled': 'paid into wallet',
  'kstatus.valid': 'Valid', 'kstatus.rejected': 'Rejected', 'kstatus.unreachable': 'Not reachable',
  'kstatus.rateLimited': 'Rate limited', 'kstatus.unavailable': 'Service error',
  'kstatus.unexpected': 'Unverified response',
  'mcol.kind': 'kind', 'mcol.context': 'context', 'mcol.in': 'input price', 'mcol.out': 'output price',
  'mcol.cacheRead': 'cache read', 'mcol.floor': 'floor · per call', 'mcol.success': 'success rate',
  'mcol.change': 'price change', 'mcol.open': 'open',
  'mycol.dong': 'money · invoice + estimate', 'mycol.days': 'days used', 'mycol.last': 'last used',
  'pay.amount': 'amount', 'pay.txid': 'transaction id', 'pay.expires': 'expires',
  'poolcol.ceiling': 'ceiling', 'poolcol.atCeiling': 'at ceiling', 'poolcol.reset': 'reset',
  'reset.mode': 'Reset mode', 'reset.rolling': 'rolling peak', 'reset.window': 'rolling window',
  'reset.clock': 'fixed clock',
  'reset.dayHour': 'daily reset hour', 'reset.clockShort': 'clock {h}:00', 'reset.rollingShort': 'rolling',
  'reset.clock.tip': 'resets at the start of each minute/hour; the day resets at {h}:00',
  'reset.rolling.tip': 'always a trailing 1 minute / 1 hour / 24 hour window',
  'reset.note': 'clock: minutes and hours reset on the boundary, the day at the chosen hour; rolling: always a trailing window.',
  'range.1h': '1 hour', 'range.6h': '6 hours', 'range.24h': '24 hours', 'range.7d': '7 days',
  'range.30d': '30 days', 'range.90d': '90 days', 'range.all': 'everything',
  'outcome.all': 'every outcome', 'outcome.ok': 'success', 'outcome.error': 'error',
  'state.matched': 'both feeds matched', 'state.local': 'Hermes log only', 'state.bill': 'vilao invoice only',
  'opt.everyHome': 'every home', 'opt.billNoHome': 'invoice · unknown home',
  'opt.everyKey': 'every key', 'opt.everyProvider': 'every provider',
  'mode.hermes': 'Hermes calls', 'mode.vilao': 'Vilao invoice',
  'logcol.hour': 'time', 'logcol.day': 'date', 'logcol.inout': 'in → out', 'logcol.total': 'total tokens',
  'price.matchesLink': 'Open price matches →',
  'pm.title': 'Price matches · which model the third tier paired with which price',
  'pm.order': 'Tier order: vilao invoice → price Hermes read → reference table. The table never overrides the two tiers above.',
  'pm.openList': 'Open price list', 'pm.err': 'cannot read /pricing/matches from the plugin backend',
  'pm.viaAlias': ' · paired by alias', 'pm.aliasTitle': 'confirmed alias: {alias}',
  'pm.unknown': 'not in the current table', 'pm.noPrice': 'the table has no price for this model',
  'pm.usdPerM': '{v} USD/1M',
  'pm.c.scopes': 'home × provider × model scopes', 'pm.c.models': 'Models (ids)',
  'pm.h.scopes': '{homes} homes · {providers} providers', 'pm.h.multi': '{n} models run on several scopes',
  'pm.c.applied': 'Priced by the table',
  'pm.c.shadow': 'Table as reference only', 'pm.c.free': 'Free', 'pm.c.unmatched': 'No price anywhere',
  'pm.h.applied': 'this model’s money comes from tier 3',
  'pm.h.shadow': 'invoice or Hermes already had a price; the table is only a cross-check',
  'pm.h.unmatched': 'no tier knows a price — currently 0đ',
  'pm.f.all': 'all', 'pm.f.unmatched': 'unmatched', 'pm.f.applied': 'applied',
  'pm.f.shadow': 'reference', 'pm.f.free': 'free',
  'pm.s.bill': 'vilao invoice', 'pm.s.hermes': 'Hermes price', 'pm.s.reference': 'priced by table',
  'pm.s.free': 'free', 'pm.s.ready': 'matchable, unused', 'pm.s.unmatched': 'unmatched',
  'pm.empty': 'No model in the store yet.', 'pm.emptyFilter': 'No row in this filter.',
  'pm.suggest.title': 'Pairing suggestions for unmatched models',
  'pm.suggest.note': 'Click a candidate to select it, click again to confirm; the alias is stored in aliases.json and prices are recomputed immediately. Only pair models you are sure are the same.',
  'pm.suggest.none': 'No close candidate — leave it and this model stays at 0đ.',
  'pm.reason.tokens': '{n} shared words', 'pm.reason.prefix': 'shared prefix', 'pm.free': 'free',
  'pm.confirm': 'Confirm pairing with {id}',
  'pm.saved': 'paired {model} → {canonical} and repriced',
  'pm.aliasErr': 'Could not save the alias: ',
  'pmcol.home': 'home', 'pmcol.provider': 'provider', 'pmcol.state': 'state',
  ' · tài khoản ': ' · account ',
  'pmcol.canonical': 'table model', 'pmcol.source': 'source',
  ' alias': ' aliases',
  'Chưa có PAT nào trong registry. Dán PAT ở trên, hoặc bấm "Nhận diện & thêm PAT của các home".':
    'No PAT in the registry yet. Paste one above, or press "Detect and add every home\'s PAT".',
  'pmcol.in': 'in price /1M', 'pmcol.out': 'out price /1M', 'pmcol.money': 'money · vilao + estimate',
}
Object.assign(TXT.en, SRC_EN)
Object.assign(TXT.vi, KEY_VI)
Object.assign(TXT.en, KEY_EN)
for (const k of Object.keys(SRC_EN)) if (!(k in TXT.vi)) TXT.vi[k] = k

let LANG = 'vi'
const setLang = raw => {
  LANG = TXT[String(raw || '').toLowerCase()] ? String(raw).toLowerCase() : 'vi'
  return LANG
}

function t(key, vars) {
  const table = TXT[LANG] || TXT.vi
  let text = table[key]
  if (text === undefined) text = TXT.vi[key]
  if (text === undefined) return String(key)
  return String(text).replace(/\{(\w+)\}/g, (all, name) =>
    (vars && vars[name] !== undefined ? String(vars[name]) : all))
}

const host = sdk.host

const { useValue, atom, useQuery, queryClient, ROUTES_AREA, SIDEBAR_NAV_AREA, PALETTE_AREA, KEYBINDS_AREA } = sdk

let rest = null
let onEvent = typeof host.onEvent === 'function' ? host.onEvent.bind(host) : null

const $tab = atom('live')
const $error = atom(null)
const $sync = atom(null)
const $mode = atom('hermes')      /* 'hermes' = mọi lượt gọi Hermes ghi | 'vilao' = hóa đơn vilao */
const $provider = atom('')
const $key = atom('')             /* vilao consumer_key_id, '' = mọi key */
const $outcome = atom('')         /* '' | 'ok' | 'error' */
const $search = atom('')
const $mainOnly = atom(false)
const $profile = atom('')          /* '' = mọi home; '-' = các dòng hóa đơn không rõ home */
const $page = atom(1)              /* trang của bảng log; bộ lọc đổi là về trang 1 */
const $modelsPage = atom(1)        /* trang bảng offer — để phím [ ] đổi được trang ở mọi tab */
const $day = atom('')              /* '' = mọi ngày; một ngày cụ thể khi bấm vào ô lịch */
const $acctBalance = atom(false)   /* tab Tài khoản chỉ gọi vilao khi người dùng bấm "đọc ví" */
const $openRow = atom(null)

/* The store is paged because it holds tens of thousands of calls and the page used to read the first 400
 * and call that the whole picture. */
const PER_PAGE = 100
/* A billing row carries no home: a charge belongs to the account and to the API key it was billed to.
 * The backend reads this exact value back as "the unattributed ones". */
const NO_HOME = '-'

/* ---------- formatting ---------- */

/* Dong prints after the amount, the way the account itself writes it: 500đ, never ₫500. This is the raw
 * formatter: it always says dong, and it is what a tooltip's "số gốc" is made of. Anything the user reads
 * as a price goes through fmtMoney instead. */
const dong = v => Math.round(Number(v) || 0).toLocaleString('vi-VN') + 'đ'
const num = v => (Number(v) || 0).toLocaleString('en-US')
const pct = v => (Math.round((Number(v) || 0) * 10) / 10).toFixed(1) + '%'

/* Hermes prices models in dollars and vilao bills in dong, and the store speaks dong, so every money
 * number reaches the renderer in dong and only the printing end knows about units. The rate is the
 * backend's -- one cached table shared with provider-usage, so the status bar and this page cannot
 * disagree. If that table has never arrived, the page converts at the same bootstrap rate the backend
 * hardcodes rather than showing a dollar sign: a figure labelled as an estimate is honest, a mixed-unit
 * page is not. */
const FALLBACK_USD_VND = 26200
let FX = null
let MONEY = { currency: 'VND', usdVnd: FALLBACK_USD_VND }

/* Both useFx and useSettings call this, each with only its own half, so the merge is the contract: a
 * settings reply must not be able to reset the rate, and a rate refresh must not reset the unit. */
function setMoney(patch) {
  if (!patch) return MONEY
  const cur = patch.currency ? String(patch.currency).toUpperCase() : MONEY.currency
  const vnd = Number(patch.usd_vnd) || MONEY.usdVnd
  MONEY = { currency: cur === 'USD' ? 'USD' : 'VND', usdVnd: vnd || FALLBACK_USD_VND }
  return MONEY
}

const rate = () => MONEY.usdVnd
/* Under USD a sub-cent price is the normal case (a token price, one cheap call), and rounding it to
 * "0,00 USD" would read as "the model is free" -- the exact failure the price layer is here to prevent. */
const fmtMoney = v => {
  const value = Number(v) || 0
  if (MONEY.currency !== 'USD') return dong(value)
  const usd = value / MONEY.usdVnd
  const dp = usd < 1 ? 4 : 2
  return usd.toLocaleString('vi-VN', { minimumFractionDigits: dp, maximumFractionDigits: dp }) + ' USD'
}
/* The dong figure never disappears: in USD mode the original rides in the tooltip so a number on this
 * page can still be tied to the invoice and to the status bar. */
const moneyTip = v => (MONEY.currency === 'USD' && Number(v)
  ? t('gốc ') + dong(v) + t(' · tỷ giá ') + MONEY.usdVnd.toLocaleString('vi-VN') + t('đ/USD') : '')
/* For the places that cannot carry a tooltip: the hover card is pointer-events:none on purpose (it must
 * not steal the row's hover), so there the original goes in the text itself, not in a title. */
const moneyText = v => {
  if (v == null) return '—'
  return MONEY.currency === 'USD' ? fmtMoney(v) + t(' (gốc ') + dong(v) + ')' : fmtMoney(v)
}
const est = v => v == null || v === '' ? '—' : fmtMoney(Number(v) * rate())
const estTitle = v => v == null ? '' : t('Hermes ước tính ') + Number(v).toFixed(4) + ' USD × ' +
  rate().toLocaleString('vi-VN') + t('đ/USD') + (FX && FX.usd_vnd ? '' : t(' (tỷ giá cố định)'))

/* vi-VN writes the time FIRST and the date last ("21:48:49 8/10/2026"), so slicing the tail of the
 * combined locale string returns the date, not the clock -- which is the bug this replaces. Each part
 * is formatted on its own, with an explicit 24-hour cycle rather than hour12, because hour12 is only a
 * preference and some ICU builds still answer with CH/SA. */
const CLOCK = new Intl.DateTimeFormat('vi-VN',
  { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const DATE = new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' })
const LONG = new Intl.DateTimeFormat('vi-VN', { weekday: 'short', day: '2-digit', month: '2-digit',
  year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
/* The weekday name is the one part of a timestamp that carries language, so it gets an English twin
 * rather than leaving "Thứ Ba" in an English table. */
const LONG_EN = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: '2-digit', month: '2-digit',
  year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const dateOf = ts => ts ? DATE.format(new Date(Number(ts) * 1000)) : '—'
const clockOf = ts => ts ? CLOCK.format(new Date(Number(ts) * 1000)) : '—'
const longOf = ts => ts ? (LANG === 'en' ? LONG_EN : LONG).format(new Date(Number(ts) * 1000)) : '—'

/* Token counts are read as magnitude, not digits: 107520 is a wall of text, 107,5k is a number. */
/* Tokens are read as magnitude: 110665 is a wall of digits, 110,7k is a number you can compare. */
const tok = v => {
  const n = Number(v) || 0
  if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1).replace('.', ',') + 'M'
  if (n >= 1000) return (n / 1000).toFixed(n >= 100000 ? 0 : 1).replace('.', ',') + 'k'
  return String(Math.round(n))
}

function ago(ts) {
  if (!ts) return '—'
  const secs = Math.max(0, Math.floor(Date.now() / 1000 - Number(ts)))
  if (secs < 60) return secs + t('s trước')
  if (secs < 3600) return Math.floor(secs / 60) + t('p trước')
  if (secs < 86400) return Math.floor(secs / 3600) + t('h trước')
  return Math.floor(secs / 86400) + t('ngày trước')
}

function shortModel(model) {
  const parts = String(model || '?').split('/')
  return parts.length > 1 ? parts.slice(-2).join('/') : parts[0]
}

/* A session id is a uuid; the first block is the only part a human can compare by eye, and the tooltip
   carries the whole thing. */
const shortSession = id => String(id || '?').slice(0, 8)

/* How long a session ran, in the unit that fits. Same-day spans are the common case, so hours and
   minutes carry the detail rather than a bare "0 ngày". */
function spanOf(first, last) {
  const secs = Math.max(0, Number(last) - Number(first))
  if (!secs) return '—'
  if (secs < 60) return Math.round(secs) + 's'
  if (secs < 3600) return Math.round(secs / 60) + 'p'
  if (secs < 86400) return (secs / 3600).toFixed(secs < 36000 ? 1 : 0).replace('.', ',') + 'h'
  return Math.round(secs / 86400) + t(' ngày')
}

const money = row => (row.bill_cost_vnd != null ? fmtMoney(row.bill_cost_vnd) : est(row.est_cost_usd))

/* One money number per model: the invoice where it exists, the priced estimate where it does not, and
 * both added for a model split across them. The user asked to treat the estimate as money; the star keeps
 * it visible that part of the figure was priced, and the tooltip splits the two. */
const spendParts = row => {
  const dong = Number(row && row.dong) || 0
  const est = (Number(row && row.usd) || 0) * rate()
  return { dong, est, total: dong + est, hasEst: est > 0, hasBill: dong > 0 }
}
const moneyOf = row => spendParts(row).total
const moneySplit = row => t('hóa đơn ') + fmtMoney(spendParts(row).dong)
  + t(' · ước tính ') + fmtMoney(spendParts(row).est)
/* "X (vilao A + ước tính B)": the total leads, the split follows, and a day that is pure estimate says so
 * once instead of printing a 0đ invoice beside its only real figure. */
const spendHint = row => {
  const p = spendParts(row)
  const split = p.hasBill && p.hasEst
    ? t(' (vilao ') + fmtMoney(p.dong) + t(' + ước tính ') + fmtMoney(p.est) + ')'
    : p.hasEst ? t(' (ước tính ') + fmtMoney(p.est) + ')' : ''
  return fmtMoney(p.total) + split
}

/* ---------- data ---------- */

async function api(path, options) {
  if (!rest) throw new Error('plugin backend not mounted')
  return rest(path, options)
}

const CALLS_KEY = ['usage', 'calls']
const VILAO_KEY = ['usage', 'vilao']
const SUMMARY_KEY = ['usage', 'summary']
const BALANCE_KEY = ['usage', 'balance']
const KEYS_KEY = ['usage', 'keys']
const PROFILES_KEY = ['usage', 'profiles']
const RATE_KEY = ['usage', 'rate']
const QUOTA_KEY = ['usage', 'quota']
const CATALOG_KEY = ['usage', 'catalog']
const TOPUPS_KEY = ['usage', 'topups']
const DETAIL_KEY = ['usage', 'key-detail']
const LOG_KEY = ['usage', 'log']
const SESSIONS_KEY = ['usage', 'sessions']

const q = params => Object.entries(params)
  .filter(([, v]) => v !== '' && v != null)
  .map(([k, v]) => k + '=' + encodeURIComponent(v))
  .join('&')

/* Both log queries are one page of a paged table: the answer carries `total`/`pages`, so the pager knows
 * whether there is a next page instead of guessing from a short list. */
function useCalls(active) {
  const provider = useValue($provider)
  const search = useValue($search)
  const mainOnly = useValue($mainOnly)
  const win = useValue($win)
  const outcome = useValue($outcome)
  const profile = useValue($profile)
  const page = useValue($page)
  const day = useValue($day)
  const w = winQuery(win)
  return useQuery({
    queryKey: [...CALLS_KEY, provider, search, mainOnly, winKey(win), outcome, profile, page, day],
    queryFn: () => api('/calls?' + q({
      per: PER_PAGE, page, provider, model: search, outcome, profile,
      ...(day ? {} : w),
      day, main_only: mainOnly ? 1 : ''
    })),
    enabled: active,
    refetchInterval: active ? POLL_MS : false,
    staleTime: 20000
  })
}

/* The Vilao mode of the Live tab: the same store, restricted to rows vilao actually billed, and
 * refreshed by pulsing the bill endpoint (the backend rate-limits the pulse, not the read). */
function useVilaoCalls(active) {
  const search = useValue($search)
  const key = useValue($key)
  const win = useValue($win)
  const outcome = useValue($outcome)
  const profile = useValue($profile)
  const page = useValue($page)
  const day = useValue($day)
  const w = winQuery(win)
  return useQuery({
    queryKey: [...VILAO_KEY, key, search, winKey(win), outcome, profile, page, day],
    queryFn: () => api('/calls?' + q({
      per: PER_PAGE, page, billed: 1, pulse: 1, key_id: key, model: search, outcome,
      profile, ...(day ? {} : w), day
    })),
    enabled: active,
    refetchInterval: active ? POLL_MS : false,
    staleTime: 15000
  })
}

/* Which homes are contributing. Without this a profile that never called looks identical to one whose
 * plugin is switched off, and the second is a configuration problem, not a usage fact. */
function useProfiles() {
  return useQuery({ queryKey: PROFILES_KEY, queryFn: () => api('/profiles'), refetchInterval: POLL_MS, staleTime: 30000 })
}

function useRate(hours) {
  const profile = useValue($profile)
  return useQuery({
    queryKey: [...RATE_KEY, hours, profile],
    queryFn: () => api('/rate?' + q({ hours, profile })),
    refetchInterval: POLL_MS,
    staleTime: 20000
  })
}

/* `quota` rides its own request because its numbers come from a different place than `/rate`: ceilings are
 * typed by the user into providers.json and only the used side is measured. Same 5 minute cadence. */
function useQuota(hours) {
  return useQuery({
    queryKey: [...QUOTA_KEY, hours],
    queryFn: () => api('/quota?' + q({ hours })),
    refetchInterval: POLL_MS,
    staleTime: 20000
  })
}

function useCatalog(search) {
  return useQuery({
    queryKey: [...CATALOG_KEY, search],
    queryFn: () => api('/catalog?' + q({ q: search })),
    refetchInterval: 30 * POLL_MS,
    staleTime: 10 * 60 * 1000
  })
}

function useTopups() {
  return useQuery({ queryKey: TOPUPS_KEY, queryFn: () => api('/topups'), refetchInterval: 6 * POLL_MS, staleTime: 5 * 60 * 1000 })
}

function useKeyDetail(id, account) {
  return useQuery({
    queryKey: [...DETAIL_KEY, id, account || ''],
    queryFn: () => api('/keys/detail?' + q({ key_id: id, account })),
    enabled: !!id,
    staleTime: 60000
  })
}

function useKeys(enabled) {
  return useQuery({
    queryKey: KEYS_KEY,
    queryFn: () => api('/keys'),
    enabled,
    refetchInterval: enabled ? POLL_MS : false,
    staleTime: 60000
  })
}

const KEY_HEALTH_KEY = ['usage', 'key-health']

function useKeyHealth() {
  return useQuery({ queryKey: KEY_HEALTH_KEY, queryFn: () => api('/keys/health'),
    refetchInterval: POLL_MS, staleTime: POLL_MS })
}

function keyName(map, id) {
  if (!id) return t('không rõ key')
  const k = map && map[id]
  return k ? (k.name || k.key_prefix || id.slice(0, 8)) : id.slice(0, 8)
}

function useSummary(win, source) {
  const profile = useValue($profile)
  const w = winQuery(win)
  return useQuery({
    queryKey: [...SUMMARY_KEY, winKey(win), profile, source || ''],
    queryFn: () => api('/summary?' + q({ ...w, profile, source })),
    refetchInterval: POLL_MS,
    staleTime: 60000
  })
}

/* Per-model totals from the Hermes log itself. ``source=hook`` is the point: this is the view that covers
 * every provider Hermes can route to, and mixing in the billing feed would hide the free tiers behind
 * rows that only exist because vilao charged for something else. */
/* ---------- khung thời gian ---------- */

/* Preset chỉ là một cách ghi `since/until`; mọi thứ gửi lên route đều là biên thật, nên 1 giờ và "từ 09:30"
 * đi cùng một đường và cùng trả `window`. `all` là toàn bộ hồ sơ còn giữ (400 ngày), không phải vô cực. */
const TIME_RANGES = [
  { value: '1h', label: 'range.1h', hours: 1 },
  { value: '6h', label: 'range.6h', hours: 6 },
  { value: '24h', label: 'range.24h', hours: 24 },
  { value: '7d', label: 'range.7d', days: 7 },
  { value: '30d', label: 'range.30d', days: 30 },
  { value: '90d', label: 'range.90d', days: 90 },
  { value: 'all', label: 'range.all', days: 400 }
]
const $win = atom('30d')

const rangeDef = v => TIME_RANGES.find(r => r.value === v) || TIME_RANGES[4]

/* One function decides what a window means, and it refuses an inverted one instead of sending a query
 * that can only answer zero. `now` is a parameter so the harness can pin it. */
const rangeQuery = (win, now) => {
  const at = Number(now || Date.now() / 1000)
  const custom = win && typeof win === 'object' && win.since != null && win.until != null
  if (custom) {
    const since = Number(win.since)
    const until = Number(win.until)
    if (!isFinite(since) || !isFinite(until) || !(since < until)) return null
    return { since: Math.round(since), until: Math.round(until) }
  }
  const def = rangeDef(typeof win === 'string' ? win : (win || {}).preset)
  const span = def.hours ? def.hours * 3600 : def.days * 86400
  return { since: Math.round(at - span), until: Math.round(at) }
}

const rangeLabel = win => {
  const custom = win && typeof win === 'object' && win.since != null && win.until != null
  if (!custom) return t(rangeDef(typeof win === 'string' ? win : (win || {}).preset).label)
  const f = ts => new Date(Number(ts) * 1000).toLocaleString('vi-VN', { hour12: false })
  return f(win.since) + ' → ' + f(win.until)
}

const winQuery = win => {
  if (typeof win === 'number') return { days: Math.max(1, Math.min(400, Math.round(win))) }
  const r = rangeQuery(win)
  return r ? { since: r.since, until: r.until, days: 400 } : { days: 400 }
}

/* A query key must not move with the clock: the preset id or the custom edges identify the window. Keying
 * on the computed since/until made every render -- and every keystroke in a filter -- a new cache entry,
 * which threw away staleTime and fetched once per typed character. */
const winKey = win => (win && typeof win === 'object' && win.since != null && win.until != null)
  ? win.since + '-' + win.until : String(win == null ? '' : win)

/* A delta needs a baseline: a previous window of zero prints `mới` (spending started), never a division
 * by zero or a "+100%" that sounds like growth out of nothing. */
const deltaText = (now, before) => {
  const a = Number(now) || 0
  const b = Number(before)
  if (before === null || before === undefined || !isFinite(b)) return null
  if (b === 0) return a > 0 ? { text: t('mới'), fresh: true } : null
  const pct = ((a - b) / b) * 100
  return { text: (pct > 0 ? '+' : '') + pct.toLocaleString('vi-VN', { maximumFractionDigits: 1 }) + '%', fresh: false }
}

function Delta({ now, before, what }) {
  const d = deltaText(now, before)
  if (!d) return null
  return jsx('span', {
    title: what + ': ' + t('kỳ này ') + num(now) + t(' · kỳ trước ') + num(before),
    style: { ...faint, color: d.fresh ? ACCENT : d.text.startsWith('+') ? INK_WARN : INK_OK },
    children: d.text
  })
}

/* Ô chọn cửa sổ dùng chung cho Log và Hoạt động; "tuỳ chọn" mở hai ô đến phút và không áp dụng khi
 * `until <= since` — một cửa sổ ngược chỉ có thể trả 0. */
function RangePicker({ value, onChange }) {
  const [open, setOpen] = useState(false)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [err, setErr] = useState('')
  const custom = value && typeof value === 'object'
  const apply = () => {
    const s = Math.floor(new Date(from).getTime() / 1000)
    const u = Math.floor(new Date(to).getTime() / 1000)
    if (!isFinite(s) || !isFinite(u) || !(s < u)) {
      setErr(t('Khoảng thời gian phải có bắt đầu trước kết thúc.'))
      return
    }
    setErr('')
    setOpen(false)
    onChange({ since: s, until: u })
  }
  return jsxs('div', { style: { display: 'grid', gap: 6 }, children: [
    jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
      jsx(Segmented, { value: custom ? '' : value, options: TIME_RANGES,
        onChange: v => { setOpen(false); onChange(v) } }),
      jsx(Choice, { on: custom || open, onClick: () => setOpen(v => !v), children: custom ? t('tuỳ chọn · ') + rangeLabel(value) : t('tuỳ chọn…') })
    ] }),
    open ? jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
      jsx('input', { type: 'datetime-local', style: field, value: from, onChange: e => setFrom(e.target.value), 'aria-label': t('từ') }),
      jsx('input', { type: 'datetime-local', style: field, value: to, onChange: e => setTo(e.target.value), 'aria-label': t('đến') }),
      jsx('button', { type: 'button', style: field, disabled: !from || !to, onClick: apply, children: t('Áp dụng') })
    ] }) : null,
    err ? jsx('div', { role: 'alert', style: { color: INK_CEIL, fontSize: 11 }, children: err }) : null
  ] })
}

function useWin() {
  return useValue($win)
}

function useLog(win) {
  const profile = useValue($profile)
  const w = winQuery(win)
  return useQuery({
    queryKey: [...LOG_KEY, winKey(win), profile],
    queryFn: () => api('/log?' + q({ ...w, profile, source: 'hook' })),
    refetchInterval: POLL_MS,
    staleTime: 60000
  })
}

/* What one conversation cost. Only hook rows carry a session id, so this is a log view by construction. */
function useSessions(win) {
  const profile = useValue($profile)
  const w = winQuery(win)
  return useQuery({
    queryKey: [...SESSIONS_KEY, winKey(win), profile],
    queryFn: () => api('/sessions?' + q({ ...w, profile })),
    refetchInterval: POLL_MS,
    staleTime: 60000
  })
}

const FX_KEY = ['usage', 'fx']
/* The conversion table is read once and kept for the session: the backend holds the real cache (six
 * hours) in the same file provider-usage reads, so a refetch here is a disk read, not an API call.
 * Assigning to module state is deliberate -- every money formatter needs the rate and none of them
 * takes a prop. */
function useFx() {
  const found = useQuery({
    queryKey: FX_KEY,
    queryFn: () => api('/fx'),
    staleTime: 30 * 60 * 1000,
    refetchInterval: 6 * POLL_MS
  })
  /* Assigned during the render, not in an effect: the money this very render prints has to use the rate
   * it just read, and an effect only runs after the first paint has already gone out in dong. */
  FX = (found.data && found.data.fx) || null
  if (FX && FX.usd_vnd) setMoney({ usd_vnd: FX.usd_vnd })
  return found
}

const SETTINGS_KEY = ['usage', 'settings']

/* One read for the whole page: currency drives every money print (through setMoney) and the language
 * arrives on the same reply, so the two surfaces cannot drift apart by holding two opinions. Only the
 * unit is kept in module state, because that is the only key with a consumer today. */
function useSettings() {
  const found = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: () => api('/settings'),
    staleTime: 10 * 60 * 1000,
    refetchInterval: POLL_MS
  })
  const s = found.data && found.data.settings
  if (s) setMoney(s)
  if (s && s.lang) setLang(s.lang)
  return found
}

/* POST and let the reply be the truth: the backend returns the whole merged settings, so a control that
 * saved does not have to guess what its own patch did to the rest of the file. */
function saveSettings(patch) {
  return api('/settings', { method: 'POST', body: patch })
    .then(data => {
      if (data && data.settings) queryClient.setQueryData(SETTINGS_KEY, data)
      return data
    })
}

const PROVIDERS_KEY = ['usage', 'providers']

/* Custom provider ceilings live in `providers.json` of the home that owns the page -- the same file the
 * meter reader opens -- so the read is a disk read on a 5 minute cadence, like settings. The reply is
 * the rebuilt map rather than the patch, which is what makes a refused id visible: an id that is not in
 * this home's config.yaml simply never appears. */
function useProviders() {
  return useQuery({
    queryKey: PROVIDERS_KEY,
    queryFn: () => api('/providers'),
    staleTime: 10 * 60 * 1000,
    refetchInterval: POLL_MS
  })
}

function saveProviders(patch) {
  return api('/providers', { method: 'POST', body: patch })
    .then(data => {
      if (data && data.providers) queryClient.setQueryData(PROVIDERS_KEY, data)
      // Reset mode/hour changes how the quota payload is computed; do not leave the table on the old mode.
      queryClient.invalidateQueries(QUOTA_KEY)
      return data
    })
}

const rateLine = fx => fx && fx.usd_vnd
  ? '1 USD ≈ ' + dong(fx.usd_vnd) + (fx.cny_vnd ? ' · 1 CNY ≈ ' + dong(fx.cny_vnd) : '') +
    t(' · nguồn ') + (fx.source || '') + (fx.stale ? t(' (giá cũ)') : '')
  : t('Chưa lấy được tỷ giá USD→đ, nên phần ước tính vẫn in bằng đô la.')

function useBalance(enabled) {
  return useQuery({
    queryKey: BALANCE_KEY,
    queryFn: () => api('/balance'),
    enabled,
    refetchInterval: enabled ? POLL_MS : false,
    staleTime: 30000
  })
}

/* A new call is prepended straight into the cache, so the log moves without a refetch.
 * The gateway hands the listener the whole event frame ({type, session_id, payload}) and the row is the
 * payload: reading the frame as if it were the row drops every live call silently, because `frame.ts`
 * is undefined and the guard below then returns early. */
function useCallFeed() {
  useEffect(() => {
    if (!onEvent || !queryClient) return undefined
    return onEvent('plugin.' + PLUGIN_ID + '.call', event => {
      const row = event && event.payload
      if (!row || !row.ts) return
      if ($mode.get() === 'vilao') {
        /* The hook row is Hermes' estimate; the Vilao mode lists what the account was charged, and
         * that only exists after the pulse reads the bill. */
        queryClient.invalidateQueries({ queryKey: VILAO_KEY })
        return
      }
      for (const base of [CALLS_KEY, VILAO_KEY]) {
        const cached = queryClient.getQueryData(base)
        if (!cached || !Array.isArray(cached.calls)) continue
        /* Prepending belongs to the newest page only; shoving a row into page 4 would show a call that
         * is not part of that slice, and the pager's count would disagree with the table. */
        if (cached.page !== 1) continue
        if (cached.calls.some(c => c.ts === row.ts && c.model === row.model)) continue
        queryClient.setQueryData(base, {
          ...cached,
          calls: [row, ...cached.calls].slice(0, cached.per || 100),
          total: (Number(cached.total) || 0) + 1
        })
      }
    })
  }, [])
}

function refreshCaches() {
  if (!queryClient) return
  queryClient.invalidateQueries(SUMMARY_KEY)
  queryClient.invalidateQueries(CALLS_KEY)
  queryClient.invalidateQueries(VILAO_KEY)
  queryClient.invalidateQueries(BALANCE_KEY)
}

/* The backend pulls a few pages per request; the page drives the walk until vilao reports done.
 * No worker thread on our side, so a long backfill never holds an HTTP request open.
 *
 * ``pulse`` is the routine refresh: it stops at the first page that is already known, so keeping the
 * log current costs the new rows rather than a re-read of the whole horizon. ``full`` walks everything
 * vilao still bills for, and a plain walk covers the stored 30 days -- what refills the API-key tags
 * on rows ingested before the bill carried them. */
/* The backend pulls a few pages per request and keeps the cursor; the page drives the walk. No worker
 * thread on our side, so a long backfill never holds an HTTP request open.
 *
 * ``pulse`` is the routine refresh: newest pages only, stopping at the first page already known, so
 * keeping the log current costs the new rows rather than a re-read of the horizon.
 *
 * ``restart`` is sent on the FIRST request of a deep run only. The walk resumes from the saved cursor,
 * and a run that restarted every request would re-read the same newest pages forever and never reach
 * the older charges -- which is how a twelve-month grid stays half empty. */
async function runSync({ days = 30, pulse = false, restart = false } = {}) {
  $error.set(null)
  const steps = pulse ? 4 : (days >= 365 ? 200 : 60)
  for (let step = 0; step < steps; step++) {
    let body = null
    try {
      body = await api('/sync?' + q({ pages: 3, days, pulse: pulse ? 1 : '',
        restart: restart && step === 0 ? 1 : '' }), { method: 'POST' })
    } catch (err) {
      $error.set(String((err && err.message) || err))
      return
    }
    $sync.set(body)
    if (!body || body.started === false) { refreshCaches(); return }
    refreshCaches()
    if (body.done) return
    await new Promise(resolve => setTimeout(resolve, 250))
  }
}

function useFirstRunBackfill(days) {
  const started = useRef(false)
  const summary = useSummary(days)
  useEffect(() => {
    if (started.current || !summary.data) return
    started.current = true
    const rows = Number((summary.data.summary || {}).calls || 0)
    // An empty store has nothing to lose: read the year the calendar draws. A filled one just refreshes.
    runSync(rows === 0 ? { days: 365, restart: true } : { pulse: true })
  }, [summary.data])
  return summary
}

/* ---------- primitives ---------- */

/* The page is painted by whatever skin the app is wearing, so colour comes from the app's own tokens
 * with a neutral fallback. A native <select> was the one place that could not be themed: its popup is
 * drawn by the OS, and over a dark surface it arrived as a white box with the page's light text on it. */
const tk = (name, fallback) => 'var(' + name + ', ' + fallback + ')'
const INK = tk('--ui-text-primary', 'currentColor')
const INK_FAINT = tk('--ui-text-secondary', 'rgba(128,128,128,0.85)')
const HAIRLINE = tk('--ui-stroke-tertiary', 'rgba(128,128,128,0.22)')
const EDGE = tk('--ui-stroke-secondary', 'rgba(128,128,128,0.32)')
const FILL = tk('--ui-control-hover-background', 'rgba(128,128,128,0.14)')
const PANEL = tk('--ui-widget-surface-background', tk('--ui-bg-chrome', 'rgba(128,128,128,0.16)'))
const TRACK = 'rgba(128,128,128,0.20)'
const ACCENT = tk('--ui-accent', 'currentColor')

const gap = { display: 'flex', gap: 8, alignItems: 'center' }
const card = { border: '1px solid ' + HAIRLINE, borderRadius: 8, padding: 12 }
const faint = { color: INK_FAINT, fontSize: 11 }
const mono = { fontVariantNumeric: 'tabular-nums' }
const numCell = { ...mono, textAlign: 'right', whiteSpace: 'nowrap' }
const field = { ...gap, justifyContent: 'space-between', gap: 6, padding: '3px 8px', fontSize: 12,
  borderRadius: 6, border: '1px solid ' + HAIRLINE, background: 'transparent', color: INK, cursor: 'pointer' }

function Stat({ label, value, hint, tip }) {
  return jsx('div', { style: { ...card, minWidth: 130 }, children: jsxs('div', { children: [
    jsx('div', { style: faint, children: label }),
    jsx('div', { style: { fontSize: 19, fontWeight: 600, ...mono, color: INK },
      title: tip || undefined, children: value }),
    hint ? jsx('div', { style: faint, children: hint }) : null
  ] }) })
}

/* One option row, reused by the segmented control and the dropdown. */
function Choice({ on, onClick, children, wide }) {
  return jsx('button', {
    type: 'button', onClick, 'aria-pressed': on,
    style: { ...gap, justifyContent: 'space-between', gap: 10, width: wide ? '100%' : 'auto',
      padding: '4px 10px', borderRadius: 6, cursor: 'pointer', fontSize: 12, color: INK,
      background: on ? FILL : 'transparent', border: '1px solid ' + (on ? EDGE : 'transparent'),
      textAlign: 'left' },
    children
  })
}

function Segmented({ options, value, onChange }) {
  return jsx('div', { style: { ...gap, gap: 4 }, children: options.map(o => jsx(Choice, {
    on: value === o.value, onClick: () => onChange(o.value), children: t(o.label)
  }, o.value || 'all')) })
}

/* A themed dropdown that replaces <select>: the trigger and the list are both our own DOM, so both
 * pick up the active skin. Keyboard: Escape closes, Enter/Space picks. */
function Pick({ label, value, options, onChange, width }) {
  const [open, setOpen] = useState(false)
  const box = useRef(null)
  const current = options.find(o => o.value === value) || options[0]
  useEffect(() => {
    if (!open) return undefined
    const away = e => { if (box.current && !box.current.contains(e.target)) setOpen(false) }
    const key = e => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', key)
    }
  }, [open])
  return jsxs('div', { ref: box, style: { position: 'relative', width: width || undefined }, children: [
    jsxs('button', {
      type: 'button', onClick: () => setOpen(v => !v), 'aria-haspopup': 'listbox', 'aria-expanded': open,
      title: current ? t(current.title || current.label) : '',
      style: { ...field, minWidth: 120, width: '100%' },
      children: [
        jsx('span', { style: { ...faint, marginRight: 6 }, children: label }),
        jsx('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          children: current ? t(current.label) : '—' }),
        jsx('span', { style: { ...faint, transform: open ? 'rotate(180deg)' : 'none' }, children: '▾' })
      ]
    }),
    open ? jsx('div', {
      role: 'listbox',
      style: { position: 'absolute', zIndex: 30, top: '100%', left: 0, marginTop: 4, minWidth: '100%',
        maxHeight: 280, overflowY: 'auto', padding: 4, borderRadius: 8, background: PANEL,
        border: '1px solid ' + EDGE, boxShadow: '0 10px 28px rgba(0,0,0,0.35)' },
      children: jsxs('div', { style: { display: 'grid', gap: 2 }, children: options.map(o => jsxs('button', {
        type: 'button', role: 'option', 'aria-selected': o.value === value,
        onClick: () => { onChange(o.value); setOpen(false) },
        title: t(o.title || o.label),
        style: { ...gap, justifyContent: 'space-between', gap: 12, width: '100%', padding: '4px 8px',
          borderRadius: 6, fontSize: 12, color: INK, cursor: 'pointer', border: 'none',
          background: o.value === value ? FILL : 'transparent', textAlign: 'left' },
        children: [
          jsx('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            children: t(o.label) }, o.value),
          jsx('span', { style: { ...faint, flexShrink: 0 }, children: o.meta || (o.value === value ? '●' : '') },
            o.value + 'm')
        ]
      }, o.value)) })
    }) : null
  ] })
}

const tabLabel = key => t('tab.' + key)

function TabBar() {
  const active = useValue($tab)
  return jsx('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', borderBottom: '1px solid rgba(128,128,128,0.28)', padding: '8px 0' },
    children: TABS.map(key => jsx('button', {
      type: 'button',
      onClick: () => $tab.set(key),
      style: { ...gap, padding: '4px 12px', borderRadius: 999, cursor: 'pointer', fontSize: 12,
        background: active === key ? 'rgba(128,128,128,0.22)' : 'transparent',
        color: 'inherit', border: '1px solid transparent' },
      children: tabLabel(key)
    }, key)) })
}

function Banner() {
  const err = useValue($error)
  const sync = useValue($sync)
  if (!err && !sync) return null
  if (err) return jsx('div', { style: { ...faint, padding: '6px 0' },
    children: t('frame.error', { msg: String(err).slice(0, 180) }) })
  const label = sync.pending
    ? t('frame.sync.scanning', { days: sync.days || 30, page: sync.page || 1, read: sync.read || 0 })
    : t('frame.sync.done', { read: sync.read || 0, stored: sync.stored || 0, matched: sync.matched || 0 })
  return jsx('div', { style: { ...faint, padding: '6px 0' }, children: label })
}

/* Label | bar | value on one grid row, so the numbers of every row share a column. */
function Bars({ rows, valueKey, labelKey, format, max, titleKey }) {
  const top = max || Math.max(1, ...rows.map(r => Number(r[valueKey]) || 0))
  return jsx('div', { style: { display: 'grid', gap: 5 }, children: rows.map(r => {
    const value = Number(r[valueKey]) || 0
    return jsxs('div', {
      style: { display: 'grid', gridTemplateColumns: 'minmax(90px, 170px) 1fr auto', gap: 10,
        alignItems: 'center', fontSize: 12 },
      children: [
        jsx('span', { style: { ...mono, color: INK, overflow: 'hidden', textOverflow: 'ellipsis',
          whiteSpace: 'nowrap' }, title: titleKey ? r[titleKey] : String(r[labelKey]),
          children: String(r[labelKey]) }),
        jsx('span', { style: { height: 7, borderRadius: 4, background: TRACK, overflow: 'hidden' },
          children: jsx('span', { style: { display: 'block', height: '100%',
            width: (value / top * 100).toFixed(1) + '%', borderRadius: 4,
            background: ACCENT, opacity: 0.55 } }) }),
        jsx('span', { style: { ...numCell, minWidth: 74 }, children: format(value) })
      ]
    }, String(r[labelKey]))
  }) })
}

/* Smooth a polyline without inventing data: monotone cubic interpolation (Fritsch-Carlson tangents, the
 * harmonic mean weighted by the neighbouring spans). A plain Catmull-Rom spline through the same points
 * overshoots -- one expensive day between two zeros draws a peak taller than the day itself and a dip
 * below the baseline, which on a money chart is a lie. Monotone tangents are zeroed at a local extremum,
 * so the curve turns at the point instead of sailing past it.
 *
 * This exists because the popover's sparkline is 14 points over 150 px: its straight segments are short
 * enough to read as a soft ribbon. The same segments stretched over a 900 px pane read as tent poles. */
function curveOf(pts) {
  const n = pts.length
  if (!n) return ''
  if (n === 1) return 'M' + pts[0][0].toFixed(2) + ',' + pts[0][1].toFixed(2)
  const x = pts.map(p => p[0]), y = pts.map(p => p[1])
  const run = [], rise = []
  for (let i = 0; i < n - 1; i++) {
    run[i] = x[i + 1] - x[i]
    rise[i] = run[i] === 0 ? 0 : (y[i + 1] - y[i]) / run[i]
  }
  const tan = new Array(n)
  tan[0] = rise[0]
  tan[n - 1] = rise[n - 2]
  for (let i = 1; i < n - 1; i++) {
    if (rise[i - 1] * rise[i] <= 0) tan[i] = 0
    else {
      const w1 = 2 * run[i] + run[i - 1]
      const w2 = run[i] + 2 * run[i - 1]
      tan[i] = (w1 + w2) / (w1 / rise[i - 1] + w2 / rise[i])
    }
  }
  let d = 'M' + x[0].toFixed(2) + ',' + y[0].toFixed(2)
  for (let i = 0; i < n - 1; i++) {
    const third = run[i] / 3
    d += 'C' + (x[i] + third).toFixed(2) + ',' + (y[i] + tan[i] * third).toFixed(2)
      + ' ' + (x[i + 1] - third).toFixed(2) + ',' + (y[i + 1] - tan[i + 1] * third).toFixed(2)
      + ' ' + x[i + 1].toFixed(2) + ',' + y[i + 1].toFixed(2)
  }
  return d
}

/* A line chart in plain SVG: no chart library is bundled with the desktop plugin host, and 30 points of
 * daily totals do not need one. Two series so the two questions people actually ask sit on one axis --
 * how much money, and how much work -- each scaled to its own maximum because dong and token counts
 * never share a sensible scale.
 *
 * Hover reads the point. The x mapping is already pure arithmetic (pad + i * step in viewBox units), so a
 * mouse position converts back to a row index without any measurement of the polyline itself, and both
 * series share that index because they share the rows array. The readout row is always rendered -- empty
 * when nothing is hovered -- so reading a value never changes the chart's height under the cursor. */
function Lines({ rows, series, height = 128 }) {
  const [idx, setIdx] = useState(-1)
  if (!rows || !rows.length) return jsx('div', { style: faint, children: '—' })
  const w = 100, pad = 3
  const step = rows.length > 1 ? (w - pad * 2) / (rows.length - 1) : 0
  const firstRow = rows[0], lastRow = rows[rows.length - 1]
  const hover = idx >= 0 && idx < rows.length ? rows[idx] : null
  /* One handler for both series: the two svgs are the same width and the same x scale, so whichever one
   * the pointer is over addresses the same day. */
  const track = e => {
    const el = e.currentTarget
    if (!el || !el.getBoundingClientRect) return
    const r = el.getBoundingClientRect()
    if (!r.width) return
    const pct = ((e.clientX - r.left) / r.width) * w
    const i = step > 0 ? Math.round((pct - pad) / step) : 0
    setIdx(Math.max(0, Math.min(rows.length - 1, i)))
  }
  const mark = s => {
    if (!hover) return null
    const values = rows.map(r => Number(r[s.key]) || 0)
    const top = Math.max(1, ...values)
    /* Both shapes carry non-scaling strokes on purpose. The box is 100x100 units stretched over a wide,
     * short pane, so anything measured in units is drawn at a different thickness horizontally than
     * vertically: the polyline turns into a smear and a `r=1.6` circle into an 11x2 px ellipse. The point
     * marker is therefore a zero-length line with a round cap -- with a non-scaling stroke that renders as
     * a perfect dot of the stroke's diameter at any pane width, which is what makes the popover's own
     * sparkline look clean. */
    return jsxs('g', { children: [
      jsx('line', { x1: (pad + idx * step).toFixed(2), x2: (pad + idx * step).toFixed(2), y1: 0, y2: 100,
        stroke: s.color || ACCENT, strokeWidth: 0.8, strokeDasharray: '2 2', opacity: 0.6,
        vectorEffect: 'non-scaling-stroke' }, 'v'),
      jsx('line', { x1: (pad + idx * step).toFixed(2),
        x2: (pad + idx * step).toFixed(2),
        y1: (100 - (values[idx] / top) * 92).toFixed(2),
        y2: (100 - (values[idx] / top) * 92).toFixed(2),
        stroke: s.color || ACCENT, strokeWidth: 4.5, strokeLinecap: 'round',
        vectorEffect: 'non-scaling-stroke' }, 'c')
    ] })
  }
  return jsxs('div', { style: { display: 'grid', gap: 6 }, children: [
    ...series.map(s => {
      const values = rows.map(r => Number(r[s.key]) || 0)
      const top = Math.max(1, ...values)
      const xy = values.map((v, i) => [pad + i * step, 100 - (v / top) * 92])
      return jsxs('div', { style: { display: 'grid', gap: 2 }, children: [
        jsxs('div', { style: { ...gap, justifyContent: 'space-between' }, children: [
          jsx('span', { style: { ...faint, color: s.color || ACCENT }, children: s.label }, 'l'),
          jsx('span', { style: { ...numCell, fontSize: 11, color: INK },
            children: t('đỉnh ') + s.format(top) }, 'm')
        ] }),
        jsx('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none',
          onMouseMove: track, onMouseLeave: () => setIdx(-1),
          style: { width: '100%', height, display: 'block', overflow: 'visible', cursor: 'crosshair' },
          children: jsxs('g', { children: [
            jsx('path', { fill: 'none', stroke: s.color || ACCENT, strokeWidth: 1.25,
              vectorEffect: 'non-scaling-stroke', opacity: 0.85,
              strokeLinejoin: 'round', strokeLinecap: 'round', d: curveOf(xy) }, 'p'),
            mark(s)
          ] }) }, s.key)
      ] }, s.key)
    }),
    jsx('div', { style: { ...gap, justifyContent: 'flex-start', fontSize: 11, minHeight: 16,
      lineHeight: '16px', color: hover ? INK : INK_FAINT, fontVariantNumeric: 'tabular-nums' },
      children: hover
        ? hover.day + ' · ' + series.map(s => s.label + ' ' + s.format(Number(hover[s.key]) || 0)).join(' · ')
        : t('rê chuột vào đồ thị để đọc từng ngày') }, 'read'),
    jsxs('div', { style: { ...gap, justifyContent: 'space-between', ...faint, fontSize: 10 }, children: [
      jsx('span', { children: String(rows.length) + t(' ngày · từ ')
        + String((firstRow && firstRow.day) || '—') }, 'a'),
      jsx('span', { children: t('tới ') + String((lastRow && lastRow.day) || '—')
        + ' · ' + series[0].label + ' ' + series[0].format(Number(lastRow && lastRow[series[0].key]) || 0) }, 'b')
    ] }, 'axis')
  ] })
}

/* GitHub's contribution graph, drawn the same way: seven weekday rows, one square per day, and enough
 * week columns to cover twelve months. Cells stay square rather than stretching to the pane, and the
 * grid scrolls sideways when the window is narrower than the year -- which it always is.
 *
 * Intensity is that day's request count on a quantile scale, and the tooltip leads with the billed dong
 * plus the models that day's money went to, so the day x model detail this replaced is still one hover
 * away. Days the store never ingested look exactly like days with no calls, so the card states the window
 * it actually holds. */
const CELL = 13
const CELL_GAP = 3
const GUTTER = 30

function dayKey(date) {
  const pad = n => String(n).padStart(2, '0')
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

/* One calendar year as whole weeks starting Monday: Jan 1 is pulled back to the Monday before it and
 * Dec 31 pushed to the Sunday after, so every column is a week and T1 always comes first. The old view
 * was a rolling 365 days, which started wherever the year happened to be and read as T10 → T10. */
function weekColumns(year) {
  const start = new Date(year, 0, 1)
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7))
  const end = new Date(year, 11, 31)
  end.setDate(end.getDate() + (6 - ((end.getDay() + 6) % 7)))
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const cols = []
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const row = (d.getDay() + 6) % 7
    if (row === 0) cols.push([])
    cols[cols.length - 1].push(dayKey(d))
  }
  return { cols: cols.map(c => { while (c.length < 7) c.push(null); return c }), today: dayKey(today) }
}

const MONTH_LABEL = m => 'T' + m

function Calendar({ matrix, bill }) {
  const picked = useValue($day)
  const byDay = useMemo(() => {
    const acc = new Map()
    for (const r of matrix) {
      const item = acc.get(r.day) || { calls: 0, dong: 0, usd: 0, models: [] }
      item.calls += Number(r.calls) || 0
      item.dong += Number(r.dong) || 0
      item.usd += Number(r.usd) || 0
      item.models.push([String(r.model_key || ''), Number(r.dong) || 0, Number(r.usd) || 0])
      acc.set(r.day, item)
    }
    for (const v of acc.values()) v.models.sort((a, b) => (b[1] + b[2] * rate()) - (a[1] + a[2] * rate()))
    return acc
  }, [matrix])
  const year = new Date().getFullYear()
  const { cols: weeks, today } = useMemo(() => weekColumns(year), [year])
  const firstDay = bill && bill.first_ts ? dayKey(new Date(bill.first_ts * 1000)) : '0000-00-00'
  const filled = Array.from(byDay.values()).filter(v => v.calls > 0).length
  /* Shade by how many requests a day carried rather than by what it cost. Two reasons, both about reading
   * the page on a busy account: a cost ramp spends its whole life at the darkest square -- every working
   * day clears any fixed ceiling -- and the number that answers "was I at the keyboard that day" is the
   * request count. The money did not move: it leads the tooltip, where it is still the first thing shown.
   *
   * The four cut points are quantiles of the days that carry traffic, so "dark" means one of this year's
   * busiest days instead of a constant nobody calibrated. Re-derived per render on purpose: an absolute
   * threshold would have to be re-tuned every time the account's volume changes, and a relative scale
   * always keeps the top band at the same ~20% of days no matter how big the account grows. */
  const dayCalls = Array.from(byDay.values(), v => v.calls).filter(c => c > 0).sort((a, b) => a - b)
  const cut = q => (dayCalls.length
    ? dayCalls[Math.min(dayCalls.length - 1, Math.floor(dayCalls.length * q))] : Infinity)
  const LEVELS = [0.2, 0.4, 0.62, 0.84, 1]
  const q20 = cut(0.2), q40 = cut(0.4), q60 = cut(0.6), q80 = cut(0.8)
  const levelOf = c => (c > 0
    ? (c > q80 ? 4 : c > q60 ? 3 : c > q40 ? 2 : c > q20 ? 1 : 0) : -1)
  let shownMonth = -1
  /* The first column usually begins in the December before Jan 1 (weeks are whole), and the last one can
   * finish in the January after Dec 31. Labelling those cells would print T12 before T1, so a column is
   * labelled from the first day inside the year it actually belongs to. */
  const months = weeks.map(w => {
    const inYear = w.filter(d => d && String(d).slice(0, 4) === String(year))
    const m = inYear.length ? Number(String(inYear[0]).slice(5, 7)) : 0
    const label = m && m !== shownMonth ? MONTH_LABEL(m) : ''
    if (label) shownMonth = m
    return label
  })
  const cols = `repeat(${weeks.length}, ${CELL}px)`
  const cellStyle = o => ({ width: CELL, height: CELL, borderRadius: 2, background: 'currentColor',
    opacity: o })
  return jsxs('div', { style: { position: 'relative', paddingLeft: GUTTER }, children: [
    jsx('div', { style: { ...faint, position: 'absolute', left: 0, top: 16, display: 'grid',
      gridTemplateRows: `repeat(7, ${CELL + CELL_GAP}px)`, gap: CELL_GAP, fontSize: 9, width: GUTTER,
      fontVariantNumeric: 'tabular-nums' },
      children: ['T2', '', 'T4', '', 'T6', '', ''].map((w, i) =>
        jsx('span', { style: { height: CELL, lineHeight: CELL + 'px' }, children: w }, 'w' + i)) }),
    jsx('div', { style: { overflowX: 'auto', paddingBottom: 4 }, children: jsxs('div', { children: [
      jsx('div', { style: { display: 'grid', gridTemplateColumns: cols, gap: CELL_GAP, height: 14,
        marginBottom: 2 }, children: months.map((m, i) =>
        jsx('span', { style: { fontSize: 9, color: INK_FAINT, whiteSpace: 'nowrap' }, children: m },
          'm' + i)) }),
      jsx('div', { style: { display: 'grid', gridTemplateColumns: cols, gridTemplateRows:
        `repeat(7, ${CELL}px)`, gridAutoFlow: 'column', gap: CELL_GAP, width:
        weeks.length * (CELL + CELL_GAP) },
        children: weeks.flatMap((w, i) => w.map((day, row) => {
          if (!day) return jsx('div', { style: cellStyle(0) }, 'e' + i + row)
          const item = byDay.get(day)
          const calls = item ? item.calls : 0
          const future = day > today
          const lv = levelOf(calls)
          const tip = new Date(day + 'T12:00:00').toLocaleDateString('vi-VN')
          const chosen = day === picked
          /* A square is a question and an answer at once: it shows the day's spend and, on click, opens
           * the log filtered to exactly that day. The empty ones stay clickable too -- "what happened on
           * a day I spent nothing" is a real question, and an unresponsive cell reads as a broken grid. */
          return jsx('button', {
            type: 'button',
            onClick: () => { $day.set(chosen ? '' : day); $page.set(1); if (!chosen) $tab.set('live') },
            title: (calls > 0
              ? [tip + ' · ' + calls + t(' lượt · ') + spendHint(item),
                 item.models.slice(0, 3)
                   .map(x => x[0] + ' ' + fmtMoney(x[1] + x[2] * rate())).join(', ')].join('\n')
              : future ? tip + t(' · chưa tới')
              : day < firstDay ? tip + t(' · sớm hơn dữ liệu hóa đơn sớm nhất (')
                + firstDay.slice(8) + '/' + firstDay.slice(5, 7) + ')'
              : tip + t(' · không có lượt gọi nào')) + t('\nbấm để xem log ngày này'),
            style: { ...cellStyle(lv >= 0 ? LEVELS[lv]
              : future ? 0.02 : day < firstDay ? 0.04 : 0.07),
              border: chosen ? '1px solid ' + ACCENT : '1px solid transparent', padding: 0,
              cursor: future ? 'default' : 'pointer', outline: 'none' }
          }, day)
        })) })
    ] }) }),
    jsxs('div', { style: { ...gap, justifyContent: 'space-between', marginTop: 8 }, children: [
      jsx('span', { style: faint, children: bill && bill.first_ts
        ? t('Năm ') + year + t(' (T1→T12) · store giữ hóa đơn từ ') + clockOf(bill.first_ts).slice(0, 10)
          + ' · ' + filled + t(' ngày có lượt gọi tới hôm nay · bấm một ô để xem log ngày đó')
        : t('Chưa có hóa đơn trong store.') }),
      jsxs('div', { style: gap, children: [
        jsx('span', { style: faint, children: t('ít') }),
        LEVELS.map(o => jsx('span', { style: { width: 11, height: 11,
          borderRadius: 2, flexShrink: 0, background: 'currentColor', opacity: o } }, 'l' + o)),
        jsx('span', { style: faint, children: t('nhiều (lượt/ngày)') })
      ] })
    ] })
  ] })
}

/* ---------- tabs ---------- */

const OUTCOMES = [{ value: '', label: 'outcome.all' }, { value: 'ok', label: 'outcome.ok' },
  { value: 'error', label: 'outcome.error' }]
const STATE = { matched: 'state.matched', local_only: 'state.local', bill_only: 'state.bill' }

/* Two feeds, one table. 'hermes' is every call the agent logged through any provider; 'vilao' is the
 * account's own bill, which also carries calls Hermes never saw (other machines, other keys). */
function homeOptions(rows) {
  /* Every home the store has calls for, plus the billing bucket: a vilao charge is an account-level
   * event, so it carries no home and would otherwise be unreachable once the filter exists. */
  const out = [{ value: '', label: 'opt.everyHome' }]
  for (const h of rows || []) {
    if (!h.profile) {
      out.push({ value: NO_HOME, label: 'opt.billNoHome',
        meta: tok(h.calls) + t(' lượt · ') + fmtMoney(h.dong),
        title: t('Những dòng vilao tính tiền nhưng log Hermes không có lượt tương ứng — ')
          + t('charges thuộc về account, không thuộc về home nào cả.') })
      continue
    }
    out.push({ value: h.profile, label: h.profile,
      meta: tok(h.calls) + t(' lượt · ') + fmtMoney(h.dong),
      title: h.profile + ' · ' + num(h.last_ts ? longOf(h.last_ts) : '') })
  }
  return out
}

/* Page numbers around the current page, so a 400-page table still fits in one row of buttons. */
function pageList(page, pages) {
  const out = []
  const push = p => { if (p >= 1 && p <= pages && out[out.length - 1] !== p) out.push(p) }
  push(1)
  for (let p = page - 2; p <= page + 2; p++) push(p)
  push(pages)
  return out.filter((p, i, a) => i === 0 || p !== a[i - 1])
}

/* The Pager of whichever table is on screen claims this slot, so one keyboard handler can page through
 * the Live log or the offer catalogue without either tab plumbing its page count up to the shell. */
const PAGER = { go: null }

function Pager({ data, onPage }) {
  const total = Number(data && data.total) || 0
  const pages = Number(data && data.pages) || 1
  const page = Number(data && data.page) || 1
  useEffect(() => {
    if (!total) return undefined
    PAGER.go = d => {
      const next = Math.min(pages, Math.max(1, page + d))
      if (next !== page) onPage(next)
    }
    return () => { PAGER.go = null }
  }, [page, pages, total])
  if (!total) return null
  const btn = { padding: '2px 8px', fontSize: 11, borderRadius: 6, cursor: 'pointer',
    border: '1px solid ' + HAIRLINE, background: 'transparent', color: INK }
  const off = { ...btn, opacity: 0.45, cursor: 'default' }
  const go = p => { if (p >= 1 && p <= pages) { onPage(p); $openRow.set(null) } }
  return jsxs('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '7px 10px',
      borderTop: '1px solid ' + EDGE, flexWrap: 'wrap' }, children: [
    jsx('span', { style: { ...faint, fontSize: 11 },
      children: t('trang ') + page + '/' + pages + ' · ' + num(total) + t(' dòng khớp · ') + (data.per || PER_PAGE) + t('/trang') }, 'info'),
    jsx('button', { type: 'button', style: page > 1 ? btn : off, onClick: () => go(1), children: '«' }, 'first'),
    jsx('button', { type: 'button', style: page > 1 ? btn : off, onClick: () => go(page - 1), children: t('‹ trước') }, 'prev'),
    ...pageList(page, pages).map(p => jsx('button', {
      type: 'button',
      style: p === page ? { ...btn, borderColor: ACCENT, color: ACCENT, fontWeight: 600 } : btn,
      onClick: () => go(p), children: String(p) }, p)),
    jsx('button', { type: 'button', style: page < pages ? btn : off, onClick: () => go(page + 1), children: t('sau ›') }, 'next'),
    jsx('button', { type: 'button', style: page < pages ? btn : off, onClick: () => go(pages), children: '»' }, 'last')
  ] })
}

function LiveTab() {
  const mode = useValue($mode)
  const vilao = mode === 'vilao'
  const provider = useValue($provider)
  const key = useValue($key)
  const win = useWin()
  const outcome = useValue($outcome)
  const search = useValue($search)
  const mainOnly = useValue($mainOnly)
  const profile = useValue($profile)
  const day = useValue($day)
  const hermes = useCalls(!vilao)
  const billed = useVilaoCalls(vilao)
  const keys = useKeys(vilao)
  const open = useValue($openRow)
  const query = vilao ? billed : hermes
  const rows = (query.data && query.data.calls) || []
  const byId = useMemo(() => {
    const map = {}
    for (const k of (keys.data && keys.data.keys) || []) map[k.id] = k
    return map
  }, [keys.data])
  const profiles = useProfiles()
  const homeRows = (profiles.data && profiles.data.profiles) || []
  const providers = useMemo(() => Array.from(new Set(rows.map(r => r.provider).filter(Boolean))).sort(), [rows])
  const hotDong = useMemo(() => quantile(rows, 'bill_cost_vnd', 0.9), [rows])
  const slowMs = useMemo(() => quantile(rows, 'duration_ms', 0.85), [rows])
  const keyOptions = useMemo(() => {
    const used = Array.from(new Set(rows.map(r => r.bill_key_id).filter(Boolean)))
    const seen = new Set()
    const opts = [{ value: '', label: 'opt.everyKey' }]
    for (const k of (keys.data && keys.data.keys) || []) {
      if (seen.has(k.id)) continue
      seen.add(k.id)
      opts.push({ value: k.id, label: k.name || k.key_prefix, meta: (k.active ? '' : t('ngưng · ')) + fmtMoney(Number(k.total_spent) || 0),
        title: k.key_prefix + ' · ' + num(k.total_requests) + t(' lượt') })
    }
    for (const id of used) if (!seen.has(id)) opts.push({ value: id, label: id.slice(0, 8), meta: t('không còn liệt kê') })
    return opts
  }, [keys.data, rows])
  return jsxs('div', { style: { display: 'grid', gap: 10 }, children: [
    jsxs('div', { style: { ...gap, flexWrap: 'wrap', rowGap: 8 }, children: [
      jsx(Segmented, { options: [
        { value: 'hermes', label: 'mode.hermes' }, { value: 'vilao', label: 'mode.vilao' }
      ], value: mode, onChange: v => { $mode.set(v); $page.set(1) } }),
      vilao
        ? jsx(Pick, { label: 'key', value: key, options: keyOptions,
            onChange: v => { $key.set(v); $page.set(1) }, width: 230 })
        : jsx(Pick, { label: 'provider', value: provider,
            options: [{ value: '', label: 'opt.everyProvider' }, ...providers.map(p => ({ value: p, label: p }))],
            onChange: v => { $provider.set(v); $page.set(1) }, width: 190 }),
      jsx(Pick, { label: 'home', value: profile, width: 210,
          options: homeOptions(homeRows),
          onChange: v => { $profile.set(v); $page.set(1) } }),
      /* A day filter overrides the window, so changing the window while a day is pinned would look like
       * a dead control; the new window wins and the day chip disappears with it. */
      jsx(RangePicker, { value: win, onChange: v => { $win.set(v); $day.set(''); $page.set(1) } }),
      /* The chip exists because a day filter silently overrides the range: without a visible record of
       * it, "why is the log showing October 3rd" has no answer on screen. */
      day ? jsxs('button', {
        type: 'button', onClick: () => { $day.set(''); $page.set(1) },
        title: t('đang lọc đúng một ngày nên khung giờ không áp dụng — bấm để bỏ'),
        style: { ...field, border: '1px solid ' + ACCENT, color: ACCENT },
        children: [jsx('span', { children: t('ngày ') + day.slice(8) + '/' + day.slice(5, 7) }),
          jsx('span', { children: ' ✕' })]
      }, 'day') : null,
      jsx(Pick, { label: t('kết quả'), value: outcome, options: OUTCOMES,
        onChange: v => { $outcome.set(v); $page.set(1) }, width: 168 }),
      jsx('input', { style: { ...field, minWidth: 170, cursor: 'text' }, placeholder: t('lọc model…'),
        'data-usage-search': 'live', value: search,
        onChange: e => { $search.set(e.target.value); $page.set(1) } }),
      vilao ? null : jsxs('label', { style: { ...gap, fontSize: 12, cursor: 'pointer', color: INK }, children: [
        jsx('input', { type: 'checkbox', checked: mainOnly,
          onChange: e => { $mainOnly.set(e.target.checked); $page.set(1) } }),
        t('chỉ lượt gọi chính')
      ] }),
      jsx('button', { type: 'button', style: { ...field, border: '1px solid ' + HAIRLINE },
        title: t('Đọc thêm hóa đơn cho tới trang đầu tiên đã có sẵn trong store.'),
        onClick: () => runSync({ pulse: true }), children: t('Đồng bộ hóa đơn') }),
      jsx('button', { type: 'button', style: { ...field, border: '1px solid ' + HAIRLINE },
        title: t('Quét lại 30 ngày hóa đơn: nạp dòng mới, ghép cặp với log Hermes và điền API key cho những dòng cũ.'),
        onClick: () => runSync({ days: 30, restart: true }), children: t('Quét lại 30 ngày') })
    ] }),
    vilao ? jsx('div', { style: faint, children: rows.length
      ? t('Hóa đơn vilao đọc bằng PAT; bộ lọc áp lên ') + num((query.data || {}).total || 0)
        + t(' dòng khớp trong số đã cập nhật về máy.')
      : t('Chưa có dòng hóa đơn nào khớp bộ lọc trong số đã cập nhật. Bấm “Quét lại 30 ngày” để đọc sâu hơn.') }) : null,
    query.isError ? jsx('div', { style: faint, children: t('Không đọc được log: ') + String(query.error) }) : null,
    rows.length ? jsxs('div', { style: { ...card, padding: 0, overflowX: 'auto' }, children: [
      jsx('div', { style: { ...LOG_GRID, padding: '4px 10px', minWidth: 900 },
        children: LOG_CELLS.map((c, j) => jsx('span', { style: { ...faint, fontSize: 10,
          textTransform: 'uppercase', letterSpacing: '0.06em', textAlign: j > 3 ? 'right' : 'left' },
          children: t(c) }, c)) }),
      ...rows.map((row, i) => jsx(CallRow, { row, i, byId, vilao,
        hotDong, slowMs }, row.id || i)),
      jsx(LogTotals, { rows, data: query.data }),
      jsx(Pager, { data: query.data, onPage: p => $page.set(p) })
    ] }) : jsx('div', { style: { ...card, ...faint }, children: t('Chưa có lượt gọi nào trong cửa sổ này. Lần mở tab sẽ quét ngược hóa đơn vilao; log tại máy đầy dần khi bạn chạy agent.') }),
    open ? jsx(RowDetail, { row: open, byId }) : null
  ] })
}

/* One grid definition, shared by the header and the rows, so every number sits in its own column.
 * Tokens get their own columns because "how much did I burn" is only half the question: the other half
 * is how much context went through the cache, which is what actually drives the dong. */
/* The store is shared by all five homes, so a row without its profile is a row that cannot be
 * attributed -- one key column is not enough once a second machine starts calling too. */
const LOG_GRID = { display: 'grid', gridTemplateColumns: '78px 68px 74px minmax(110px, 1fr) 92px 88px 62px 72px 50px 82px',
  gap: 8, alignItems: 'center' }
const LOG_CELLS = ['logcol.hour', 'logcol.day', 'profile', 'model', 'key / provider', 'logcol.inout', 'cache',
  'logcol.total', 'delay', '₫']

/* Colour follows the content, not a fixed style: a call is only flagged against what the loaded window
 * actually looks like, so "expensive" means expensive today, not expensive against a constant. */
function quantile(rows, key, q) {
  const v = rows.map(r => Number(r[key]) || 0).filter(x => x > 0).sort((a, b) => a - b)
  return v.length ? v[Math.min(v.length - 1, Math.floor(v.length * q))] : Infinity
}

const HOT = 'text-amber-600 dark:text-amber-300'

function CallRow({ row, i, byId, vilao, hotDong, slowMs }) {
  const src = vilao ? keyName(byId, row.bill_key_id) : (row.provider || '?')
  const failed = row.finish_reason === 'error'
  const cost = Number(row.bill_cost_vnd) || 0
  const total = Number(row.tok_total) || 0
  const cache = Number(row.tok_cache_read) || 0
  const slow = row.duration_ms && row.duration_ms >= slowMs
  return jsxs('div', {
    onClick: () => $openRow.set(row),
    title: longOf(row.ts) + ' · ' + (row.model || '?') + (failed ? ' · FAILED' : ''),
    style: { ...LOG_GRID, padding: '5px 10px', fontSize: 12, color: INK, cursor: 'pointer',
      borderTop: '1px solid ' + HAIRLINE, background: i % 2 ? 'transparent' : 'rgba(128,128,128,0.04)' },
    children: [
      jsxs('span', { style: { ...mono, fontSize: 11, color: INK_FAINT }, children: [
        String(clockOf(row.ts)),
        Date.now() / 1000 - Number(row.ts) < 90 ? jsx('span', { className: HOT, style: { marginLeft: 5,
          fontSize: 9 }, children: '●' }) : null
      ] }),
      jsx('span', { style: { ...mono, fontSize: 11, color: INK_FAINT }, children: dateOf(row.ts) }),
      jsxs('span', { style: { ...faint, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis',
          whiteSpace: 'nowrap' },
        /* The home stamped at call time is what the writing process believed; when the owning session's own
         * state.db disagrees, the route has already replaced the value -- and the swap must be visible, or
         * a corrected row is indistinguishable from a plain one. */
        title: row.profile_stamped === undefined
          ? (row.profile ? t('home: ') + row.profile
            : t('Dòng hóa đơn vilao — account-level charge, log Hermes không có lượt tương ứng nên không home nào gọi cả'))
          : t('home của session theo state.db: ') + (row.profile || '?')
            + t(' · nhãn ghi lúc gọi: ') + (row.profile_stamped || '?'),
        children: [
          row.profile || t('hóa đơn'),
          row.profile_stamped === undefined ? null
            : jsx('span', { style: { color: ACCENT, marginLeft: 4, fontSize: 9 },
                title: t('home được đối chiếu lại từ state.db'), children: '●' }, 'fix')
        ] }),
      jsxs('span', { style: { ...mono, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
          whiteSpace: 'nowrap' }, title: row.model, children: [
        /* Clicking the name filters the log to that model -- the row's own click opens the detail, so
         * the two actions have to stay separate or one of them is unreachable. */
        jsx('button', {
          type: 'button', title: t('chỉ hiện model này'),
          onClick: e => { e.stopPropagation(); $search.set(row.model_key || row.model || ''); $page.set(1) },
          style: { background: 'transparent', border: 'none', padding: 0, margin: 0, font: 'inherit',
            color: 'inherit', cursor: 'pointer', maxWidth: '100%', overflow: 'hidden',
            textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' },
          children: String(shortModel(row.model)) }),
        row.task ? jsx('span', { style: { ...faint, marginLeft: 6, fontSize: 10 },
          children: 'aux:' + row.task }) : null,
        failed ? jsx('span', { className: HOT, style: { marginLeft: 6, fontSize: 10 },
          children: t('lỗi') }) : null
      ] }),
      jsx('span', { style: { ...faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        title: src, children: src }),
      jsxs('span', { style: { ...numCell, fontSize: 11 }, children: [
        String(tok(row.tok_in)), ' → ', String(tok(row.tok_out))
      ] }),
      jsx('span', { style: { ...numCell, fontSize: 11, ...(total && cache / total > 0.5
        ? { color: ACCENT } : {}) }, title: total ? t('cache = ') + pct(cache / total * 100) + t(' của token') : '',
        children: String(tok(cache)) }),
      jsx('span', { style: { ...numCell, fontWeight: 600 }, children: String(tok(total)) }),
      jsx('span', { className: slow ? HOT : undefined, style: numCell,
        children: row.duration_ms ? (row.duration_ms / 1000).toFixed(1) + 's' : '—' }),
      jsxs('span', { className: cost >= hotDong ? HOT : undefined, style: numCell, children: [
        String(money(row)),
        row.match_state === 'local_only' ? jsx('span', { style: { ...faint, fontWeight: 400, fontSize: 10 },
          children: ' est' }) : null
      ] })
    ]
  })
}

/* A totals strip, so the window you are looking at answers "bao nhiêu" without scrolling to a card.
 * Cache share is the number that actually explains the dong, so it gets its own slot. */
function LogTotals({ rows, data }) {
  const s = rows.reduce((a, r) => {
    a.tokIn += Number(r.tok_in) || 0
    a.tokOut += Number(r.tok_out) || 0
    a.cache += Number(r.tok_cache_read) || 0
    a.total += Number(r.tok_total) || 0
    a.dong += Number(r.bill_cost_vnd) || 0
    a.usd += Number(r.est_cost_usd) || 0
    a.ms += Number(r.duration_ms) || 0
    if (r.profile) a.homes[r.profile] = 1
    a.n += 1
    return a
  }, { tokIn: 0, tokOut: 0, cache: 0, total: 0, dong: 0, usd: 0, ms: 0, n: 0, homes: {} })
  if (!s.n) return null
  const cell = (k, v, strong) => jsx('span', { style: { ...numCell, fontSize: 11,
    fontWeight: strong ? 600 : 400, color: strong ? INK : INK_FAINT }, children: v }, k)
  return jsx('div', { style: { ...LOG_GRID, padding: '6px 10px', borderTop: '1px solid ' + EDGE,
    background: 'rgba(128,128,128,0.06)' }, children: [
    jsx('span', { style: { ...faint, fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.06em' },
      children: t('tổng trang này') }, 'l'),
    jsx('span', { style: { ...faint, fontSize: 10 },
      children: s.n + '/' + num((data && data.per) || PER_PAGE) + t(' dòng') }, 'n'),
    jsx('span', { style: { ...faint, fontSize: 10 },
      children: Object.keys(s.homes).length + ' home' }, 'h'),
    jsx('span', { style: { ...faint, fontSize: 10 },
      children: t('bộ lọc khớp ') + num(((data && data.total) || s.n)) + t(' dòng') }, 'w'),
    cell(pct(s.total ? s.cache / s.total * 100 : 0) + ' cache', false),
    cell(tok(s.tokIn), false),
    cell(tok(s.tokOut), false),
    cell(tok(s.total), true),
    cell(s.n ? (s.ms / s.n / 1000).toFixed(1) + 's' : '—', false),
    cell(s.dong ? fmtMoney(s.dong) : est(s.usd), true)
  ].filter(Boolean) })
}

function RowDetail({ row, byId }) {
  const fields = [
    [t('Thời điểm'), longOf(row.ts)],
    ['Provider / model', (row.provider || '?') + ' · ' + (row.model || '?')],
    ['Vilao API key', row.bill_key_id ? keyName(byId, row.bill_key_id) : '—'],
    ['api_mode', row.api_mode || '—'],
    ['Session', row.session_id || '—'],
    [t('Nền tảng'), row.platform || '—'],
    [t('Loại'), row.task ? 'auxiliary · ' + row.task : t('chính')],
    [t('Tokens vào/ra'), num(row.tok_in) + ' / ' + num(row.tok_out)],
    [t('Cache đọc/ghi'), num(row.tok_cache_read) + ' / ' + num(row.tok_cache_write)],
    ['Reasoning', num(row.tok_reasoning)],
    [t('Độ trễ / TTFT'), (row.duration_ms ? (row.duration_ms / 1000).toFixed(2) + 's' : '—') + ' / ' + (row.ttft_ms ? (row.ttft_ms / 1000).toFixed(2) + 's' : '—')],
    [t('Kết quả'), row.finish_reason === 'error' ? t('lỗi') : (row.finish_reason || '—')],
    ['Context', row.context_length ? num(row.context_length) : '—'],
    [t('Hermes ước tính'), est(row.est_cost_usd), estTitle(row.est_cost_usd)],
    [t('Vilao hóa đơn'), row.bill_cost_vnd != null ? fmtMoney(row.bill_cost_vnd) : '—'],
    [t('Khớp hóa đơn'), t(STATE[row.match_state] || row.match_state)]
  ]
  return jsx('div', { style: { ...card, position: 'relative' }, children: jsxs('div', { children: [
    jsxs('div', { style: { ...gap, justifyContent: 'space-between' }, children: [
      jsx('strong', { children: t('Chi tiết lượt gọi') }),
      jsx(Choice, { on: false, onClick: () => $openRow.set(null), children: t('Đóng') })
    ] }),
    jsx('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 4, marginTop: 8 },
      children: fields.map(([k, v, tip]) => jsxs('div', { style: { ...gap, justifyContent: 'space-between', fontSize: 12 }, children: [
        jsx('span', { style: faint, children: k }),
        jsx('span', { style: { ...mono, color: INK, textAlign: 'right', minWidth: 0,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: tip || String(v),
          children: String(v) })
      ] }, k)) })
  ] }) })
}

/* A twelve-month walk is a few hundred requests, so it can be paused by closing the page and picked up
 * again: the cursor lives in the store. Only a walk that has nothing pending restarts from page 1. */
function DeepScanButton({ sync }) {
  const paused = Number((sync || {}).page || 1) > 1
  return jsx('button', {
    type: 'button', style: { ...field, border: '1px solid ' + HAIRLINE },
    title: paused
      ? t('Quét tiếp từ trang ') + sync.page + t(' (đang dở). Store chỉ tô được những ngày nó đang giữ.')
      : t('Đọc hóa đơn vilao ngược về 12 tháng (~41.000 dòng, tính bằng phút).'),
    onClick: () => runSync({ days: 365, restart: !paused }),
    children: paused ? t('Quét tiếp 12 tháng') : t('Quét 12 tháng')
  })
}

function TrendTab() {
  const [days, setDays] = useState(30)
  const summary = useSummary(days)
  const year = useSummary(365)
  const data = (summary.data && summary.data.summary) || {}
  const byDate = data.days_by_date || []
  const spendRows = byDate.filter(r => spendParts(r).total > 0)
  const spendTotal = spendRows.reduce((a, r) => a + spendParts(r).total, 0)
  const estTotal = spendRows.reduce((a, r) => a + spendParts(r).est, 0)
  const recentSpend = spendRows.slice(-7)
  const burn = recentSpend.length
    ? recentSpend.reduce((a, r) => a + spendParts(r).total, 0) / recentSpend.length : 0
  const withSpend = rows => rows.map(r => ({ ...r, spend: spendParts(r).total }))
  const tot = byDate.reduce((a, r) => {
    for (const k of ['tokens', 'tok_in', 'tok_out', 'tok_cache_read']) a[k] = (a[k] || 0) + (Number(r[k]) || 0)
    return a
  }, {})
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: gap, children: [7, 30, 90, 365].map(n => jsx('button', {
      type: 'button', onClick: () => setDays(n),
      style: { fontSize: 12, padding: '2px 10px', borderRadius: 999, cursor: 'pointer',
        background: days === n ? 'rgba(128,128,128,0.22)' : 'transparent', color: 'inherit', border: '1px solid transparent' },
      children: n + t(' ngày')
    }, n)) }),
    jsxs('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
      jsx(Stat, { label: t('Lượt gọi'), value: num(data.calls) }),
      jsx(Stat, { label: 'Token', value: tok(data.tokens),
        hint: t('vào ') + tok(tot.tok_in) + t(' · ra ') + tok(tot.tok_out) + t(' · cache ') + tok(tot.tok_cache_read) }),
      jsx(Stat, { label: t('Tiền · vilao + ước tính'), value: fmtMoney(spendTotal),
        tip: t('hóa đơn ') + fmtMoney(spendTotal - estTotal) + t(' · ước tính ') + fmtMoney(estTotal),
        hint: estTotal > 0 ? t('ước tính được tính như tiền đã tiêu') : t('tiền thật đã trừ vào ví') }),
      jsx(Stat, { label: t('Trung bình · mỗi ngày'), value: fmtMoney(burn), tip: moneyTip(burn), hint: burn > 0 ? '≈ ' + fmtMoney(burn * 30) + t('/tháng') : t('chưa có chi tiêu') })
    ] }),
    burn > 0 ? jsxs('div', { style: faint, children: [
      t('Chi tiêu '), fmtMoney(burn), t('/ngày trong '), Math.max(1, Math.round(spendTotal / burn)), t(' ngày gần đây có hoạt động.')
    ] }) : null,
    jsx('div', { style: card, children: jsxs('div', { children: [
      jsxs('div', { style: { ...gap, justifyContent: 'space-between', marginBottom: 8 }, children: [
        jsx('div', { style: faint, children: t('Năm ') + new Date().getFullYear() + t(' · T1→T12, mỗi ô vuông là một ngày, đậm theo số lượt gọi') }),
        jsx(DeepScanButton, { sync: (year.data || {}).sync })
      ] }),
      jsx(Calendar, { matrix: (year.data || {}).matrix || [], bill: (year.data || {}).bill })
    ] }) }),
    jsx('div', { style: card, children: jsxs('div', { children: [
      jsx('div', { style: { ...faint, marginBottom: 6 }, children: t('Usage mỗi ngày · ') + days + t(' ngày gần nhất') }),
      byDate.length ? jsx(Lines, { rows: withSpend(byDate), series: [
        { key: 'spend', label: t('tiền · vilao + ước tính'), format: dong },
        { key: 'tokens', label: 'token', format: tok, color: 'var(--ui-success, #3fb27f)' }
      ] }) : jsx('div', { style: faint, children: t('Chưa có ngày nào trong cửa sổ này.') })
    ] }) }),
    jsxs('div', { style: card, children: [
      jsx('div', { style: { ...faint, marginBottom: 8 }, children: t('Tiền mỗi ngày (đ, vilao + ước tính)') }),
      spendRows.length ? jsx(Bars, { rows: withSpend(spendRows.slice(-14)), valueKey: 'spend', labelKey: 'day', format: dong })
        : jsx('div', { style: faint, children: t('Chưa có ngày nào có chi tiêu.') })
    ] }),
    jsxs('div', { style: card, children: [
      jsx('div', { style: { ...faint, marginBottom: 8 }, children: t('Độ trễ trung bình mỗi ngày (ms)') }),
      byDate.length ? jsx(Bars, { rows: byDate.slice(-14), valueKey: 'avg_ms', labelKey: 'day', format: v => Math.round(v) + 'ms' })
        : jsx('div', { style: faint, children: '—' })
    ] })
  ] })
}

/* ---------- shared table primitives ---------- */

/* A cell value for CSV: whatever the column would rather export than show. Render functions return
 * vnodes for links and tinted cells, and str() of a vnode is "[object Object]" -- so a column that
 * renders anything but text names its raw accessor. Falling back to the sort key is deliberate: it is
 * already the number behind the formatted string. */
function cellValue(c, r) {
  if (c.raw) return c.raw(r)
  const v = c.render(r)
  return typeof v === 'string' || typeof v === 'number' ? v : (c.sort ? c.sort(r) : '')
}

function csvOf(cols, rows) {
  const esc = v => {
    const s = String(v == null ? '' : v)
    return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
  }
  return [cols.map(c => esc(t(c.label))).join(',')]
    .concat(rows.map(r => cols.map(c => esc(cellValue(c, r))).join(','))).join('\r\n')
}

/* Export writes through the host's download when there is one and through a blob link otherwise.
 * The page is a plugin route with no server side, so "export" is a client-side file, and the only
 * rows it can offer are the ones already loaded -- the title says so rather than implying "all". */
function ExportButton({ cols, rows, name, hint }) {
  const save = () => {
    const body = csvOf(cols, rows)
    const fname = (name || 'usage') + '-' + new Date().toISOString().slice(0, 10) + '.csv'
    try {
      const blob = new Blob(['' + body], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = fname
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 4000)
    } catch (e) { /* no DOM download available: the table is still on screen */ }
  }
  return jsx('button', {
    type: 'button', onClick: save, disabled: !rows.length,
    title: hint || (t('xuất ') + rows.length + t(' dòng đang hiển thị ra file CSV')),
    style: { ...field, border: '1px solid ' + HAIRLINE, opacity: rows.length ? 1 : 0.45 },
    children: 'CSV'
  })
}

function nextSort(cur, col) {
  if (!cur || cur.label !== col) return { label: col, dir: -1 }
  if (cur.dir === -1) return { label: col, dir: 1 }
  return null
}

function sortRows(rows, cols, sort) {
  if (!sort) return rows
  const col = cols.find(c => c.label === sort.label)
  if (!col || !col.sort) return rows
  const sign = sort.dir === 1 ? 1 : -1
  return rows.map((r, i) => [r, i]).sort((a, b) => {
    const x = col.sort(a[0])
    const y = col.sort(b[0])
    if (typeof x === 'number' && typeof y === 'number') return (x - y) * sign || (a[1] - b[1])
    return String(x == null ? '' : x).localeCompare(String(y == null ? '' : y)) * sign || (a[1] - b[1])
  }).map(p => p[0])
}

/* Column template shared by header and body: one cell per column, so digits line up in a column
 * instead of drifting inside a flex row -- the tables looked aligned per row and misaligned as one.
 * v2 adds clickable headers (a column sorts when it names a sort accessor), a scrolling body with the
 * header pinned, and a shared empty node, so every table on the page behaves the same way. */
function Grid({ cols, rows, keyOf, sort, onSort, maxHeight = 560, empty, hover }) {
  const [local, setLocal] = useState(null)
  const [over, setOver] = useState(null)
  const state = onSort ? sort : local
  const apply = (label) => {
    const next = nextSort(state, label)
    if (onSort) onSort(next)
    else setLocal(next)
  }
  const shown = onSort ? rows : sortRows(rows, cols, state)
  const template = cols.map(c => c.width || 'auto').join(' ')
  const line = extra => ({ display: 'grid', gridTemplateColumns: template, gap: 10,
    padding: '5px 10px', ...extra })
  const head = jsx('div', { style: line({ padding: '2px 10px', position: 'sticky', top: 0, zIndex: 3,
      background: PANEL, backdropFilter: 'blur(6px)', borderBottom: '1px solid ' + HAIRLINE,
      scrollbarGutter: 'stable' }),
    children: cols.map(c => (c.sort ? jsx('button', {
      type: 'button', onClick: () => apply(c.label),
      title: t('sắp xếp theo ') + t(c.label),
      style: { ...faint, fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.06em', cursor: 'pointer',
        textAlign: c.align || 'left', color: state && state.label === c.label ? ACCENT : INK_FAINT,
        background: 'transparent', border: 'none', padding: '4px 0', fontWeight: state && state.label === c.label ? 700 : 400 },
      children: t(c.label) + (state && state.label === c.label ? (state.dir === 1 ? ' ▲' : ' ▼') : '')
    }, c.label) : jsx('span', { style: { ...faint, fontSize: 10, textTransform: 'uppercase',
      letterSpacing: '0.06em', textAlign: c.align || 'left' }, children: t(c.label) }, c.label)))
  }, 'head')
  if (!shown.length) {
    return jsxs('div', { children: [head, jsx('div', {
      style: { ...faint, padding: '14px 10px' }, children: empty || t('Không có dòng nào.') }, 'empty')] }, 'grid')
  }
  return jsxs('div', { style: { maxHeight, overflowY: 'auto', overflowX: 'auto' }, children: [
    head,
    ...shown.map((r, i) => {
      const k = keyOf ? keyOf(r, i) : i
      /* A hover card belongs to the row it describes: the row becomes the positioned ancestor and the
       * card hangs below it, so nothing is measured and no coordinate math depends on the host's chrome.
       * Tables that never pass `hover` keep the exact markup they had -- no handlers, no extra node. */
      const body = hover && over === k ? hover(r) : null
      return jsx('div', {
        onMouseEnter: hover ? () => setOver(k) : undefined,
        onMouseLeave: hover ? () => setOver(null) : undefined,
        style: line({ borderTop: '1px solid ' + HAIRLINE, fontSize: 12,
          color: INK, background: i % 2 ? 'transparent' : 'rgba(128,128,128,0.04)',
          ...(body ? { position: 'relative', zIndex: 12 } : {}) }),
        children: [
          ...cols.map(c => {
            const v = c.render(r)
            const title = c.title ? String(c.title(r))
              : typeof v === 'string' || typeof v === 'number' ? String(v) : undefined
            return jsx('span', { className: (c.cls && c.cls(r)) || undefined,
              style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                ...(c.num ? numCell : {}),
                ...(typeof c.style === 'function' ? (c.style(r) || {}) : (c.style || {})) },
              title, children: v }, c.label)
          }),
          body
        ]
      }, k)
    })
  ] }, 'grid')
}

/* The one message every "nothing here yet" branch used to write by hand, in three different wordings. */
function Empty({ children }) {
  return jsx('div', { style: { ...card, ...faint }, children: children })
}

function Err({ source, children }) {
  return jsxs('div', { style: { ...faint, color: 'var(--ui-error, #d9534f)' }, children: [
    children, source ? ' (' + String(source).slice(0, 90) + ')' : ''
  ] })
}

/* The key table is defined out of the component because the CSV export has to use the exact same
 * column list the table renders -- a second list would drift on the next edit and export the wrong
 * numbers under the right headers. */
const KEY_COLS = [
  { label: 'key', width: '1fr', title: k => k.key_prefix,
    sort: k => String(k.name || k.key_prefix || ''), raw: k => (k.name || '?') + ' ' + (k.key_prefix || ''),
    render: k => (k.name || '?') + ' ' + (k.key_prefix || '') },
  { label: 'kcol.status', width: '92px', sort: k => (k.active ? 0 : 2),
    raw: k => (k.active ? t('đang dùng') : (k.revoked_at ? t('đã thu hồi') : t('ngưng'))),
    render: k => k.active ? t('đang dùng') : (k.revoked_at ? t('đã thu hồi') : t('ngưng')) },
  { label: 'rpm', width: '58px', align: 'right', num: true, sort: k => Number(k.rate_limit_rpm) || 0,
    render: k => num(k.rate_limit_rpm) },
  { label: 'kcol.calls', width: '80px', align: 'right', num: true, sort: k => Number(k.total_requests) || 0,
    render: k => num(k.total_requests) },
  { label: 'model', width: '62px', align: 'right', num: true, sort: k => Number(k.subscriptions) || 0,
    render: k => num(k.subscriptions) },
  { label: 'kcol.24h', width: '86px', align: 'right', num: true, sort: k => Number(k._dong24) || 0,
    render: k => fmtMoney(k._dong24 || 0) },
  { label: 'kcol.spent', width: '104px', align: 'right', num: true, sort: k => Number(k.total_spent) || 0,
    render: k => fmtMoney(Number(k.total_spent) || 0) }
]

/* Ollama's meter is USD-denominated and answers in day buckets and per-model groups, not per call, so it
 * is its own card rather than extra rows in the vilao tables: a shared table would imply one invoice, and
 * these are two accounts that happen to pay for the same work. */
const OLLAMA_KEY = ['usage', 'ollama']

function useOllama(span) {
  return useQuery({
    queryKey: [...OLLAMA_KEY, span],
    queryFn: () => api('/ollama?' + q({ span })),
    refetchInterval: POLL_MS,
    staleTime: 60000
  })
}

/* ollama.com only ever answers in dollars, so this is the one place that starts from USD. Under the dong
 * setting it stays a dollar figure with the converted dong in its hint (the "≈" lines below); under a USD
 * setting it must not be the exception that keeps its own unit while the rest of the page switched. $0,
 * not $0.0000: an account inside its allowance has a real zero, and four decimals on it reads like a
 * measurement that rounded away something. */
const usd = v => {
  const n = Number(v) || 0
  if (MONEY.currency === 'USD') return n ? fmtMoney(n * MONEY.usdVnd) : '0 USD'
  if (!n) return '$0'
  /* A spend below the smallest printed unit must not come out as $0.0000: this account really did spend
   * 0.00002 USD, and a figure indistinguishable from "nothing" is a measurement pretending to be zero. */
  if (n < 0.0001) return '<$0.0001'
  return '$' + n.toFixed(n < 1 ? 4 : 2)
}
/* ollama.com quotes in dollars, so under the dong setting the hint converts ("≈ 65.500đ"); under a USD
 * setting the value already IS dollars and that hint would just restate the number next to it, so the hint
 * flips to the dong original instead. Zero returns null: "trong hạn mức, chưa mất phí" is the honest line. */
const usdHint = v => {
  const n = Number(v) || 0
  if (!n) return null
  return MONEY.currency === 'USD' ? moneyTip(n * MONEY.usdVnd) : '≈ ' + est(n)
}

function BalanceCard() {
  const m = useOllama('30d')
  const data = m.data
  if (!data) return jsx(Empty, { children: t('Đang đọc số liệu từ ollama.com…') })
  const u = data.usage || {}
  const b = data.balance || {}
  const head = jsxs('div', { style: { ...gap, justifyContent: 'space-between', marginBottom: 6 }, children: [
    jsx('div', { style: faint, children: t('Ollama cloud · 30 ngày · số liệu do ollama.com tổng hợp, không phải từng lượt trong log') }),
    jsx('button', { type: 'button', style: { ...field, border: '1px solid ' + HAIRLINE, fontSize: 11 },
      title: t('Metric của ollama cache 5 phút; bấm để đọc lại ngay.'),
      onClick: () => queryClient && queryClient.invalidateQueries(OLLAMA_KEY),
      children: t('Đọc lại') })
  ] })

  if (!data.key_configured) {
    return jsx('div', { style: card, children: jsxs('div', { children: [
      head,
      jsx('div', { style: faint,
        children: t('Home này chưa có OLLAMA_API_KEY trong .env, nên không có gì để đọc. Thêm key vào .env của home rồi bấm Đọc lại.') })
    ] }) })
  }
  if (!u.ok || !b.ok) {
    return jsx('div', { style: card, children: jsxs('div', { children: [
      head,
      jsx(Err, { source: String(u.error || b.error || '').slice(0, 140),
        children: t('ollama.com không trả lời được metric của tài khoản này.') }),
      jsx('div', { style: { ...faint, fontSize: 11 },
        children: t('Key được đọc từ .env của home đang chạy; 401 nghĩa là ollama.com không nhận key đó cho cloud API.') })
    ] }) })
  }

  const totals30 = u.totals || {}
  /* Rank by money when money was spent and by requests when the account is running on its included
   * allowance: on this account every model costs 0 USD, and a bar chart of zeros is decoration. */
  const byUsd = Number(totals30.usd) > 0
  const models = (u.models || []).slice(0, 8)
  return jsxs('div', { style: card, children: [
    head,
    jsxs('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
      jsx(Stat, { label: t('Còn lại · included'), value: usd(b.included_usd),
        hint: [usdHint(b.included_usd), pct((Number(b.included_usd) || 0) /
          Math.max(1, Number(b.allowance_usd) || 1) * 100) + t(' hạn mức')].filter(Boolean).join(' · ') }),
      jsx(Stat, { label: t('Hạn mức tháng'), value: usd(b.allowance_usd),
        hint: b.period_until ? t('hạn mức tới ') + dateOf(b.period_until) : null }),
      jsx(Stat, { label: t('Đã mua thêm'), value: usd(b.purchased_usd) }),
      jsx(Stat, { label: t('Lượt gọi · 30 ngày'), value: num(totals30.requests) }),
      jsx(Stat, { label: t('ollama tính phí · 30 ngày'), value: usd(totals30.usd),
        hint: usdHint(totals30.usd) || t('trong hạn mức, chưa mất phí') }),
      jsx(Stat, { label: t('Token vào/ra'), value: tok(totals30.tok_in) + ' / ' + tok(totals30.tok_out),
        hint: tok(totals30.tok_cached) + t(' token đọc từ cache') })
    ] }),
    models.length ? jsxs('div', { style: { marginTop: 8 }, children: [
      jsx('div', { style: { ...faint, fontSize: 11, marginBottom: 4 },
        children: byUsd ? t('Model đắt nhất (USD/1M token làm tròn bởi ollama)')
          : t('Model đã dùng (theo lượt gọi — chưa vượt hạn mức nên chưa bị tính phí)') }),
      jsx(Bars, { rows: models, valueKey: byUsd ? 'usd' : 'requests', labelKey: 'model',
        format: byUsd ? usd : num })
    ] }) : null,
    jsx('div', { style: { ...faint, fontSize: 11, marginTop: 6 },
      children: t('cập nhật ') + num(Math.round(Number(u.age_s) || 0)) + t('s trước · ')
        + (u.days || []).length + ' bucket'
        + (u.partial_last ? t(' · bucket cuối cùng đang tính dở nên chưa đủ ngày') : '') })
  ] })
}

function WalletTab() {
  const balance = useBalance(true)
  const snap = (balance.data && balance.data.balance) || {}
  const wallet = snap.wallet || {}
  /* vilao's per-key totals are lifetime; the 24 h column comes from the calls we have billed rows for. */
  const d24 = (balance.data && balance.data.per_key_24h) || {}
  const keys = (snap.keys || []).map(k => ({ ...k, _dong24: Number(d24[k.id]) || 0 }))
  const pending = snap.pending_topups || []
  const spent24 = Number((balance.data || {}).spent_24h) || 0
  const balanceValue = Number(wallet.balance) || 0
  const used = Number(wallet.used_balance) || 0
  const lifetime = balanceValue + used
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
      jsx(Stat, { label: t('wal.left'), value: fmtMoney(balanceValue), tip: moneyTip(balanceValue), hint: lifetime > 0 ? pct(balanceValue / lifetime * 100) + t(' của tổng đã nạp') : null }),
      jsx(Stat, { label: t('wal.spent24'), value: fmtMoney(spent24), tip: moneyTip(spent24), hint: spent24 > 0 ? '≈ ' + fmtMoney(spent24 * 7) + t('/tuần') : t('chưa có chi tiêu') }),
      jsx(Stat, { label: t('wal.used'), value: fmtMoney(used), tip: moneyTip(used) }),
      jsx(Stat, { label: t('wal.topupTotal'), value: fmtMoney(lifetime), tip: moneyTip(lifetime) }),
      jsx(Stat, { label: t('wal.withdrawable'), value: fmtMoney(Number(wallet.withdrawable_balance) || 0),
        tip: moneyTip(wallet.withdrawable_balance) })
    ] }),
    balance.isError ? jsx('div', { style: faint, children: t('Không đọc được ví vilao: ') + String(balance.error) }) : null,
    balanceValue < 20000 ? jsxs('div', { style: { ...card, borderColor: 'currentColor' }, children: [
      jsx('strong', { children: t('wal.low') }),
      jsx('div', { style: faint, children: t('Còn ') + fmtMoney(balanceValue) + t('. Nạp thêm trong app vilao trước khi các lượt gọi fail.') })
    ] }) : null,
    pending.length ? jsxs('div', { style: card, children: [
      jsx('div', { style: { ...faint, marginBottom: 6 }, children: t('wal.pending') }),
      jsx(Grid, { cols: [
        { label: 'pay.amount', width: '110px', num: true, title: x => moneyTip(x.amount_expected),
        render: x => fmtMoney(Number(x.amount_expected) || 0) },
        { label: 'pay.txid', width: '1fr', render: x => String(x.transaction_id || '') },
        { label: 'pay.expires', width: '140px', align: 'right', num: true,
          render: x => x.expires_at ? new Date(x.expires_at).toLocaleTimeString('vi-VN', { hour12: false }) : '—' }
      ], rows: pending, keyOf: t => t.transaction_id })
    ] }) : null,
    jsx('div', { style: card, children: jsxs('div', { children: [
      jsxs('div', { style: { ...gap, justifyContent: 'space-between', marginBottom: 6 }, children: [
        jsx('div', { style: faint, children: t('wal.keys') }),
        jsx(ExportButton, { cols: KEY_COLS, rows: keys, name: 'vilao-keys', hint: t('xuất toàn bộ key đang hiển thị') })
      ] }),
      keys.length ? jsx(Grid, { cols: KEY_COLS, rows: keys, keyOf: k => k.id || k.key_prefix,
        empty: t('wal.noKeys') }) : jsx('div', { style: faint, children: '—' })
    ] }) }),
    jsx(TopupCard, {}, 'topup'),
    jsx(BalanceCard, {}),
    jsx(Topups, {}),
    jsx('div', { style: faint, children: t('wal.quotaHint') })
  ] })
}

/* ---------- quota ---------- */

/* The free tiers publish a request limit and say nothing about usage: no ``/usage`` route, no
 * ``x-ratelimit-*`` header on the response. The only meter that can exist is the one built from this
 * plugin's own call log, so the table above reports what was measured and stops there -- it has no limit
 * column because nobody publishes a number to compare against. The card BELOW is the other half: a limit
 * the user typed in Cài đặt is a real comparison, and it says in words that the number is entered, not
 * measured. */
const QUOTA_WINDOWS = [{ value: '1', label: 'q.window.1' }, { value: '24', label: 'q.window.24' },
  { value: '168', label: 'q.window.168' }]

/* Thang liên tục, không phải cảnh báo: xanh lá chỉ có nghĩa "còn xa trần". Cái được gọi là cảnh báo là ô
 * chạm trần (đỏ), và nó phải hiếm thì người dùng mới tin. 60/85 là ngưỡng của trang này -- test peg hai
 * mép để nó không trôi theo cảm tính của lần chỉnh màu sau. */
const INK_OK = 'var(--ui-success, #3fb950)'
const INK_WARN = 'var(--ui-warning, #d9a13b)'
const INK_CEIL = 'var(--ui-danger, #e5484d)'
const utilInk = p => (p == null || !isFinite(p) ? null : p < 60 ? INK_OK : p < 85 ? INK_WARN : INK_CEIL)

const windowOf = (row, metric) => (row && row.windows || []).filter(w => w.metric === metric)[0] || {}

/* Một trần 0 nghĩa là chưa nhập, không phải "được phép 0 lượt": in "0 / 0" sẽ đọc như một provider đã
 * chặn hết lưu lượng. Màu chỉ là thang — % phải in kèm mẫu số, vì một mình màu nói "nhiều" chứ không nói
 * "nhiều trên cái gì". */
const windowText = w => (w.ceiling
  ? num(w.used) + ' / ' + num(w.ceiling) + (w.pct == null ? '' : ' · ' + pct(w.pct))
  : (Number(w.used) ? num(w.used) + t(' · chưa nhập') : t('chưa nhập')))
const poolMetric = metric => ({
  label: metric.toUpperCase(), width: '112px', align: 'right', num: true,
  sort: r => Number(windowOf(r, metric).pct) || 0,
  raw: r => (windowOf(r, metric).ceiling
    ? windowOf(r, metric).used + '/' + windowOf(r, metric).ceiling + ' = ' + windowOf(r, metric).pct + '%'
    : ''),
  title: r => {
    const w = windowOf(r, metric)
    if (!w.ceiling) return t('chưa nhập trần cho ') + w.unit
      + (Number(w.used) ? t(' · đã dùng ') + num(w.used) : '')
      + t(' — vào Cài đặt → Custom provider')
    const reset = w.reset_at
      ? ' · ' + t('reset ') + new Date(w.reset_at * 1000).toLocaleTimeString('vi-VN',
        { hour12: false, hour: '2-digit', minute: '2-digit' })
      : ''
    if (w.mode === 'clock') return w.unit + t(' · dùng trong kỳ ') + num(w.used) + t(' / trần ')
      + num(w.ceiling) + t(' (số bạn nhập)') + reset
    if (w.mode === 'window') return w.unit + t(' · dùng trong cửa sổ trượt ') + num(w.used)
      + t(' / trần ') + num(w.ceiling) + t(' (số bạn nhập)')
    return w.unit + t(' · đỉnh đo được ') + num(w.used) + t(' trên trần ') + num(w.ceiling)
      + t(' (số bạn nhập)')
  },
  style: r => (utilInk(windowOf(r, metric).pct) ? { color: utilInk(windowOf(r, metric).pct) } : null),
  render: r => windowText(windowOf(r, metric))
})

const POOL_COLS = [
  { label: 'provider', width: 'minmax(150px, 1fr)', title: r => r.base_url || r.host || r.provider_id,
    sort: r => String(r.label || r.provider_id || ''), render: r => (r.label || r.provider_id) },
  { label: 'poolcol.reset', width: '104px', style: () => faint, sort: r => String(r.reset_mode || ''),
    raw: r => (r.reset_mode === 'clock' ? 'clock ' + String(r.reset_hour || 0).padStart(2, '0') + ':00'
      : r.reset_mode === 'window' ? 'window' : 'rolling peak'),
    title: r => (r.reset_mode === 'clock'
      ? t('reset.clock.tip', { h: String(r.reset_hour || 0).padStart(2, '0') })
      : t('reset.rolling.tip')),
    render: r => (r.reset_mode === 'clock'
      ? t('reset.clockShort', { h: String(r.reset_hour || 0).padStart(2, '0') })
      : r.reset_mode === 'window' ? t('reset.window') : t('reset.rollingShort')) },
  ...['rpm', 'rph', 'tpm', 'tph', 'tpd'].map(poolMetric),
  { label: 'poolcol.ceiling', width: '120px', align: 'right', num: true, style: () => faint,
    sort: r => (r.mode === 'pool' ? 2 : r.mode === 'single' ? 1 : 0),
    raw: r => r.source + '/' + r.mode,
    title: r => (r.source === 'user-entered'
      ? t('số nhập tay, lưu lượng đo từ log của home này · ') + (r.mode === 'pool'
        ? (r.keys || []).filter(k => k.key_id).length + t(' key cùng dùng một trần')
        : r.mode === 'single' ? t('một key trong cửa sổ') : t('chưa nhập trần nào'))
      : t('chưa nhập trần cho provider này')),
    render: r => (r.source === 'user-entered'
      ? (r.mode === 'pool' ? 'pool · ' + (r.keys || []).filter(k => k.key_id).length + t(' key')
        : r.mode === 'single' ? t('một key') : t('chưa nhập'))
      : '—') },
  { label: 'poolcol.atCeiling', width: '128px', align: 'right', num: true,
    sort: r => (r.at_ceiling ? 1 : 0), raw: r => r.at_ceiling ? t('chạm trần') : '',
    style: r => (r.at_ceiling ? { color: INK_CEIL, fontWeight: 600 } : null),
    render: r => (r.at_ceiling
      ? (r.windows || []).filter(w => w.at_ceiling).map(w => w.label).join(' ') || t('chạm trần')
      : '—') }
]

const POOL_KEY_COLS = [
  { label: 'provider', width: 'minmax(120px, 1fr)', sort: r => String(r.provider || ''),
    render: r => r.provider },
  { label: 'API key', width: 'minmax(140px, 1.2fr)', style: r => (r.key_id ? null : faint),
    sort: r => String(r.key_id || ''), render: r => r.label },
  ...['rpm', 'rph', 'tpm', 'tph', 'tpd'].map(metric => ({
    label: metric.toUpperCase(), width: '112px', align: 'right', num: true,
    sort: r => Number((r['_' + metric] || {}).pct) || 0,
    raw: r => (r['_' + metric] || {}).raw || '',
    title: r => ((r['_' + metric] || {}).own
      ? t('trần riêng của key này') : t('trần chung của provider')),
    style: r => (utilInk((r['_' + metric] || {}).pct) ? { color: utilInk((r['_' + metric] || {}).pct) } : null),
    render: r => (((r['_' + metric] || {}).used) != null
      ? windowText({ used: r['_' + metric].used, ceiling: r['_' + metric].ceiling, pct: r['_' + metric].pct })
      : '—')
  })),
  { label: 'poolcol.atCeiling', width: '92px', align: 'right', num: true, sort: r => (r.at_ceiling ? 1 : 0),
    raw: r => (r.at_ceiling ? t('có') : ''), style: r => (r.at_ceiling ? { color: INK_CEIL, fontWeight: 600 } : null),
    render: r => (r.at_ceiling ? t('có') : '—') }
]

/* Một key có trần riêng thì so với trần riêng; cả nhà cùng một trần là POOL, và bảng key là chỗ duy nhất
 * nói cho người dùng biết trần nào đang áp cho key nào. */
const poolKeyRows = pools => {
  const out = []
  for (const p of pools || []) {
    if ((p.keys || []).length < 2) continue
    for (const k of p.keys) {
      const row = { provider: p.label || p.provider_id, key_id: k.key_id, label: k.label,
        at_ceiling: k.at_ceiling }
      for (const m of ['rpm', 'rph', 'tpm', 'tph', 'tpd']) {
        row['_' + m] = { used: (k.used || {})[m], ceiling: (k.ceiling || {})[m], pct: (k.pct || {})[m],
          own: !!(k.ceiling || {})[m] && (k.ceiling || {})[m] !== (p.ceiling || {})[m],
          raw: (k.ceiling || {})[m]
            ? (k.used || {})[m] + '/' + (k.ceiling || {})[m] + ' = ' + (k.pct || {})[m] + '%' : '' }
      }
      out.push(row)
    }
  }
  return out
}

function PoolCard({ quota, hours }) {
  const pools = (quota.data || {}).providers || []
  const keyRows = poolKeyRows(pools)
  return jsxs('div', { style: card, children: [
    jsxs('div', { style: { ...gap, justifyContent: 'space-between', marginBottom: 6 }, children: [
      jsx('div', { style: faint, children: t('Trần bạn nhập trong Cài đặt · Custom provider, đối chiếu với ')
        + t('đỉnh lưu lượng đo được trong ') + hours + t(' giờ. Trần per-key chỉ hiện khi provider có từ hai key.') }),
      jsx(ExportButton, { cols: POOL_COLS, rows: pools, name: 'quota-pool',
        hint: t('xuất các trần đã nhập kèm số đo cùng cửa sổ') })
    ] }),
    /* Một provider chưa nhập trần vẫn có chỗ trong bảng: ô của nó nói "chưa nhập" thay vì biến mất, để
     * người dùng phân biệt được "home này không gõ trần" với "route /quota không trả lời". */
    pools.length ? jsx(Grid, { cols: POOL_COLS, rows: pools, keyOf: r => r.provider_id,
      empty: t('q.empty') }) : null,
    pools.length ? null : jsx('div', { style: faint,
      children: t('Chưa nhập trần cho provider nào của home này, và cũng chưa có lượt gọi nào — vào Cài đặt → ')
        + t('Custom provider (home này) để gõ RPM/TPM/TPH/TPD.') }),
    keyRows.length ? jsxs('div', { style: { marginTop: 10 }, children: [
      jsx('div', { style: { ...faint, marginBottom: 4 }, children: t('Từng key trong pool') }),
      jsx(Grid, { cols: POOL_KEY_COLS, rows: keyRows,
        keyOf: r => r.provider + '|' + r.key_id })
    ] }) : null
  ] })
}

const PROVIDER_COLS = [
  { label: 'col.provider', width: 'minmax(150px, 1fr)', title: r => r.provider, sort: r => String(r.provider || ''),
    render: r => r.provider },
  { label: 'col.calls', width: '78px', align: 'right', num: true, sort: r => Number(r.calls) || 0, render: r => num(r.calls) },
  { label: 'token', width: '96px', align: 'right', num: true, sort: r => Number(r.tokens) || 0, render: r => tok(r.tokens) },
  { label: 'lmcol.money', width: '122px', align: 'right', num: true, sort: r => moneyOf(r),
    raw: r => Math.round(moneyOf(r)), title: r => moneySplit(r),
    render: r => (moneyOf(r) ? fmtMoney(moneyOf(r)) + (Number(r.usd) ? '*' : '') : '—') },
  { label: 'col.nowRpm', width: '96px', align: 'right', num: true, sort: r => Number(r.rpm_now) || 0,
    render: r => num(r.rpm_now) },
  { label: 'col.peakRpm', width: '78px', align: 'right', num: true, sort: r => Number(r.peak_rpm) || 0,
    style: r => (Number(r.peak_rpm) >= 30 ? { className: HOT } : null), render: r => num(r.peak_rpm) },
  { label: 'col.peakRph', width: '78px', align: 'right', num: true, sort: r => Number(r.peak_rph) || 0,
    render: r => num(r.peak_rph) },
  { label: 'col.errors', width: '56px', align: 'right', num: true, sort: r => Number(r.errors) || 0,
    style: r => (r.errors > 0 ? { className: HOT } : null), render: r => (r.errors ? String(r.errors) : '—') },
  { label: 'col.last', width: '132px', align: 'right', num: true, style: () => faint,
    sort: r => Number(r.last_ts) || 0, raw: r => (r.last_ts ? longOf(r.last_ts) : ''),
    render: r => (r.last_ts ? longOf(r.last_ts) : '—') }
]

function QuotaTab() {
  const [hours, setHours] = useState('24')
  const rate = useRate(Number(hours))
  const quota = useQuota(Number(hours))
  /* A clock-mode period ends on an exact boundary; wait for it and refetch once instead of turning the
   * house rule (no polling faster than five minutes) into a one-minute poll. */
  useEffect(() => {
    const wins = ((quota.data || {}).providers || []).flatMap(p => p.windows || [])
      .map(w => Number(w.reset_at || 0)).filter(v => v > 0)
    if (!wins.length) return undefined
    const ms = Math.max(800, Math.min(3600 * 1000, Math.min(...wins) * 1000 - Date.now() + 400))
    const id = setTimeout(() => { if (queryClient) queryClient.invalidateQueries(QUOTA_KEY) }, ms)
    return () => clearTimeout(id)
  }, [quota.data])
  const rows = (rate.data || {}).by_provider || []
  const overall = (rate.data || {}).overall || {}
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
      jsx(Segmented, { options: QUOTA_WINDOWS, value: hours, onChange: setHours }),
      jsx('span', { style: faint, children: t('q.note') })
    ] }),
    rate.isError ? jsx('div', { style: faint, children: t('Không đọc được nhịp gọi: ') + String(rate.error) }) : null,
    jsx('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
      jsx(Stat, { label: t('q.calls'), value: num(overall.calls) }, 'a'),
      jsx(Stat, { label: 'Token', value: tok(overall.tokens) }, 'b'),
      jsx(Stat, { label: t('q.peakMin'), value: num(overall.peak_rpm) + t('/phút') }, 'c'),
      jsx(Stat, { label: t('q.peakHour'), value: num(overall.peak_rph) + t('/giờ') }, 'd'),
      jsx(Stat, { label: t('Tiền · vilao + ước tính'), value: fmtMoney(moneyOf(overall)),
        tip: moneySplit(overall) }, 'e')
    ] }),
    rows.length ? jsx('div', { style: { ...card, padding: '6px 0' }, children: jsxs('div', { children: [
      jsxs('div', { style: { ...gap, justifyContent: 'flex-end', padding: '0 10px 4px' }, children: [
        jsx(ExportButton, { cols: PROVIDER_COLS, rows, name: 'providers' })
      ] }),
      jsx(Grid, { cols: PROVIDER_COLS, rows, keyOf: r => r.provider,
        empty: t('q.empty') })
    ] }) }) : jsx(Empty, { children: t('q.empty') }),
    jsx(PoolCard, { quota, hours }, 'pool')
  ] })
}

/* ---------- nạp tiền ---------- */

/* Mệnh giá do người dùng chọn; 50.000đ là mức tối thiểu của ví. Không có nút nào gửi một lệnh nạp mà
 * chưa qua bước xác nhận thứ hai, và không có lệnh nào được tạo tự động theo lịch hay theo lỗi mạng. */
const TOPUP_PRESETS = [50000, 100000, 200000, 500000]
const TOPUP_MIN = 50000
const TOPUP_MAX = 10000000
const TOPUP_POLL_MS = 5000
const TOPUP_MAX_POLLS = 60

const topupAmountOk = v => Number.isInteger(Number(v)) && Number(v) >= TOPUP_MIN && Number(v) <= TOPUP_MAX
const topupQrSrc = qr => (typeof qr === 'string' && (qr.startsWith('data:image/') || qr.startsWith('https://'))
  ? qr : null)
const pollShouldContinue = (status, tries) =>
  (status === 'pending' || status === 'unknown' || !status) && Number(tries) < TOPUP_MAX_POLLS

function TopupCard() {
  const [amount, setAmount] = useState('100000')
  const [step, setStep] = useState('pick')      // pick → confirm → pending
  const [order, setOrder] = useState(null)
  const [state, setState] = useState(null)
  const [tries, setTries] = useState(0)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const ok = topupAmountOk(amount)

  useEffect(() => {
    if (step !== 'pending' || !order || !order.transaction_id) return undefined
    if (!pollShouldContinue((state && state.status) || 'pending', tries)) return undefined
    const timer = setTimeout(() => {
      api('/wallet/topup/' + encodeURIComponent(order.transaction_id))
        .then(got => { setState(got); setTries(n => n + 1) })
        .catch(() => setTries(n => n + 1))
    }, TOPUP_POLL_MS)
    return () => clearTimeout(timer)
  }, [step, order, state, tries])

  const create = () => {
    setBusy(true)
    setErr('')
    api('/wallet/topup', { method: 'POST', body: { amount: Number(amount), confirm: true } })
      .then(got => { setOrder(got); setState({ status: got.status || 'pending' }); setTries(0); setStep('pending') })
      .catch(e => setErr(String((e && e.message) || e).slice(0, 160)))
      .then(() => setBusy(false))
  }
  const qr = order ? topupQrSrc(order.qr) : null
  const status = (state && state.status) || (order && order.status) || ''
  return jsxs('div', { style: card, 'data-topup': step, children: [
    jsx('div', { style: { ...faint, fontSize: 12 }, children: t('top.title') }, 'h'),
    jsxs('div', { style: { ...gap, flexWrap: 'wrap', marginTop: 8 }, children: [
      isFinite(Number(amount)) && Number(amount) > 0 ? jsx(Segmented, { value: String(amount),
        onChange: v => setAmount(String(v)), options: TOPUP_PRESETS.map(v => ({ value: String(v), label: fmtMoney(v) })) }) : null,
      jsx('input', { style: { ...field, width: 150 }, inputMode: 'numeric', value: amount,
        'aria-label': t('top.amountLabel'), onChange: e => setAmount(e.target.value.replace(/[^0-9]/g, '')) })
    ] }),
    jsx('div', { style: { ...faint, marginTop: 6 }, children: ok
      ? t('top.hintOk', { amount: fmtMoney(Number(amount)), min: fmtMoney(TOPUP_MIN) })
      : t('top.hintBad', { min: fmtMoney(TOPUP_MIN), max: fmtMoney(TOPUP_MAX) }) }),
    step === 'pick' ? jsx('div', { style: { marginTop: 8 }, children: jsx('button', { type: 'button',
      style: field, disabled: !ok || busy, onClick: () => setStep('confirm'),
      children: t('top.create') }) }) : null,
    step === 'confirm' ? jsxs('div', { style: { ...gap, flexWrap: 'wrap', marginTop: 8 }, children: [
      jsx('span', { style: { color: INK, fontWeight: 600 }, children: t('Tạo lệnh nạp ') + fmtMoney(Number(amount)) + '?' }),
      jsx('button', { type: 'button', style: field, disabled: busy, onClick: create,
        children: busy ? t('top.creating') : t('top.confirm', { amount: fmtMoney(Number(amount)) }) }),
      jsx('button', { type: 'button', style: field, onClick: () => setStep('pick'), children: t('top.cancel') })
    ] }) : null,
    step === 'pending' && order ? jsxs('div', { style: { marginTop: 10, display: 'grid', gap: 6 }, children: [
      jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
        jsx('strong', { children: fmtMoney(order.amount) }),
        jsx('span', { style: faint, children: t('top.txid', { id: order.transaction_id }) }),
        jsx('span', { style: { ...faint, color: status === 'paid' ? INK_OK : status === 'pending' ? INK_WARN : INK_CEIL },
          children: status === 'paid' ? t('top.paid') : status === 'pending' ? t('top.waiting')
            : status === 'expired' ? t('top.expired') : t('top.status', { status }) })
      ] }),
      qr ? jsx('img', { src: qr, alt: t('top.qrAlt'), style: { width: 220, height: 220, imageRendering: 'pixelated' } })
        : jsx('div', { style: faint, children: t('top.noQr', { id: order.transaction_id }) }),
      jsx('div', { style: faint, children: pollShouldContinue(status, tries)
        ? t('top.polling', { n: tries, max: TOPUP_MAX_POLLS })
        : status === 'pending' ? t('top.pollStopped', { max: TOPUP_MAX_POLLS })
        : t('top.done') }),
      jsx('button', { type: 'button', style: field, onClick: () => { setStep('pick'); setOrder(null); setState(null); setTries(0) },
        children: t('top.another') })
    ] }) : null,
    err ? jsx('div', { role: 'alert', style: { color: INK_CEIL, marginTop: 6 }, children: err }) : null
  ] })
}

/* ---------- vilao console, inside the page ---------- */

/* Catalogue prices arrive as dong per 1,000,000 tokens (verified against a measured charge), which is
 * the only way they are comparable; a promo row shows the old price struck through rather than
 * replacing it, because the discount is what the console is advertising. */
function priceCell(v, promo) {
  if (v == null) return jsx('span', { style: faint, children: '—' })
  const off = Number(promo) || 0
  return jsxs('span', { style: numCell, children: [
    off > 0 ? jsx('s', { style: { ...faint, marginRight: 5 }, children: fmtMoney(v) }) : null,
    String(fmtMoney(off > 0 ? v * (1 - off / 100) : v)), '/1M'
  ] })
}

/* The desktop shell exposes window.hermesDesktop.openExternal for exactly this: a plugin that wants the
 * system browser rather than a navigation inside the app.
 *
 * The URL comes from the marketplace API, so it is checked here as well as at the source: https, and a
 * host the console actually is. Handing an arbitrary string to the OS shell is how a field that today
 * holds a model slug could tomorrow hold something else. */
const ALLOWED_LINK_HOSTS = ['vilao.ai', 'www.vilao.ai']

function safeExternal(url) {
  let u
  try {
    u = new URL(String(url))
  } catch (e) {
    return null
  }
  if (u.protocol !== 'https:' || ALLOWED_LINK_HOSTS.indexOf(u.hostname.toLowerCase()) < 0) return null
  return u.href
}

function openExternal(url) {
  const safe = safeExternal(url)
  if (!safe) return
  try {
    if (window.hermesDesktop && typeof window.hermesDesktop.openExternal === 'function') {
      void window.hermesDesktop.openExternal(safe)
      return
    }
  } catch (e) {
    /* fall through to a plain anchor navigation */
  }
  window.open(safe, '_blank', 'noopener')
}

const MODELS_PER = 100
/* Dong per 1,000,000 billed tokens, from the invoice rather than the price list. Returns null when the
 * row has no billed mass: the page would otherwise print a number that means "nothing measured". */
/* The price watch names the field that moved instead of averaging the offer's prices into one number:
 * a list-price cut and a cache-price rise are different decisions to make about an offer. */
function priceDelta(m) {
  const chg = (m && m.chg) || []
  if (!chg.length) return '—'
  const first = chg.find(c => c.kind === 'price')
  if (!first) return chg[0].kind === 'new' ? t('mới bán') : t('ngừng bán')
  const pct = Number(first.pct) || 0
  return (pct > 0 ? '+' : '') + Math.round(pct) + '% ' + first.field
}

/* Price after promo, in dong/1M -- the number a sort or a CSV has to use, because the cell shows two
 * prices (struck-through list and net) and only one of them is what the invoice charges. An offer with
 * no price has to come back as null, not 0: Number(null) is 0, which would sort an unpriced offer as
 * the cheapest thing on the marketplace. */
function netPrice(m, field) {
  const raw = m[field]
  if (raw === null || raw === undefined || raw === '') return null
  const v = Number(raw)
  if (!isFinite(v)) return null
  const off = Number(m.promo_off) || 0
  return off > 0 ? v * (1 - off / 100) : v
}

const MODEL_COLS = [
  { label: 'model', width: 'minmax(140px, 1.2fr)', title: m => m.name + (m.seller ? ' · ' + m.seller : ''),
    sort: m => String(m.id || ''), raw: m => m.id, render: m => m.id },
  { label: 'provider', width: 'minmax(96px, 150px)',
    sort: m => String(m.provider_name || m.provider || ''), raw: m => m.provider_name || m.provider || '',
    render: m => m.provider_name || m.provider || '—' },
  { label: 'mcol.kind', width: '76px', hide: true, style: () => faint, sort: m => String(m.kind || ''),
    raw: m => m.kind || '', render: m => m.kind || '—' },
  { label: 'mcol.context', width: '78px', align: 'right', num: true, sort: m => Number(m.context) || 0,
    raw: m => m.context || '', render: m => (m.context ? tok(m.context) : '—') },
  { label: 'mcol.in', width: '116px', sort: m => (netPrice(m, 'in') == null ? -1 : netPrice(m, 'in')),
    raw: m => (netPrice(m, 'in') == null ? '' : netPrice(m, 'in')), render: m => priceCell(m.in, m.promo_off) },
  { label: 'mcol.out', width: '116px', sort: m => (netPrice(m, 'out') == null ? -1 : netPrice(m, 'out')),
    raw: m => (netPrice(m, 'out') == null ? '' : netPrice(m, 'out')), render: m => priceCell(m.out, m.promo_off) },
  { label: 'mcol.cacheRead', width: '112px', hide: true, sort: m => (netPrice(m, 'cache_read') == null ? -1 : netPrice(m, 'cache_read')),
    raw: m => (netPrice(m, 'cache_read') == null ? '' : netPrice(m, 'cache_read')),
    render: m => priceCell(m.cache_read, null) },
  { label: 'mcol.floor', width: '72px', hide: true, align: 'right', num: true, sort: m => Number(m.floor) || 0,
    raw: m => (m.floor == null ? '' : m.floor), render: m => (m.floor == null ? '—' : fmtMoney(m.floor)) },
  { label: 'mcol.success', width: '82px', align: 'right', num: true,
    sort: m => (m.success_rate == null ? -1 : Number(m.success_rate)),
    raw: m => (m.success_rate == null ? '' : m.success_rate),
    style: m => (m.success_rate != null && m.success_rate < 95 ? { className: HOT } : null),
    title: m => t('độ trễ ') + (m.latency_ms ? Math.round(m.latency_ms) + 'ms' : '—')
      + ' · ' + (m.requests ? num(m.requests) + t(' lượt toàn marketplace') : ''),
    render: m => (m.success_rate == null ? '—' : m.success_rate.toFixed(1) + '%') },
  { label: 'mcol.change', width: '104px', align: 'right', num: true,
    sort: m => (m.chg ? Math.max(...m.chg.map(c => Math.abs(Number(c.pct) || 0))) : -1),
    raw: m => (m.chg || []).map(c => c.field + ':' + (c.pct == null ? c.kind : Math.round(c.pct) + '%'))
      .join(' '),
    title: m => t('so với giá đã lưu ngày trước\n')
      + (m.chg || []).map(c => c.kind === 'new' ? t('offer mới xuất bản')
        : c.kind === 'gone' ? t('offer không còn trên marketplace')
          : c.field + ': ' + fmtMoney(Math.round(c.from)) + ' → ' + fmtMoney(Math.round(c.to))
            + ' (' + (c.pct > 0 ? '+' : '') + Math.round(c.pct) + '%)').join('\n'),
    style: m => (m.chg ? { color: ACCENT, fontWeight: 600 } : faint),
    render: m => priceDelta(m) },
  { label: 'mcol.open', width: '54px', align: 'right', sort: m => (m.url ? 0 : 1), raw: m => m.url || '',
    render: m => m.url ? jsx('a', {
      href: m.url, target: '_blank', rel: 'noreferrer', title: m.url,
      onClick: e => { e.preventDefault(); openExternal(m.url) },
      style: { fontSize: 11, color: ACCENT, textDecoration: 'none', whiteSpace: 'nowrap' },
      children: 'vilao ↗' }) : jsx('span', { style: faint, children: '—' }) }
]

/* Which columns are hidden is a preference, not a layout bug: the offer table is 14 columns wide and
 * the default view drops the three nobody compares by eye. Persisted through the host's own storage
 * (the same mechanism the status-bar plugin uses for its refresh cadence) rather than localStorage,
 * because that is the surface the app guarantees a plugin can write. */
const COLS_PREF = 'models-cols'

let pref = null

function prefGet(key, fallback) {
  if (!pref) return fallback
  try {
    const v = pref.get(key, fallback)
    return v === undefined || v === null ? fallback : v
  } catch (e) {
    return fallback
  }
}

function prefSet(key, value) {
  if (!pref) return
  try {
    pref.set(key, value)
  } catch (e) {
    /* storage unavailable -- the choice then lasts the session, which is what it did before it persisted */
  }
}

/* A stored list written before the labels became keys names columns that no longer exist. Keeping it
 * would quietly un-hide every default-hidden column; an empty list is still a real choice ("show all"). */
function initialHidden(cols, stored) {
  const list = Array.isArray(stored) ? stored : (typeof stored === 'string' ? safeJson(stored) : null)
  const fallback = cols.filter(c => c.hide).map(c => c.label)
  if (!Array.isArray(list)) return fallback
  if (list.length && !list.some(l => cols.some(c => c.label === l))) return fallback
  return list
}

function useHiddenCols(cols) {
  const [hidden, setHidden] = useState(() => new Set(initialHidden(cols, prefGet(COLS_PREF, null))))
  const toggle = label => setHidden(prev => {
    const next = new Set(prev)
    if (next.has(label)) next.delete(label)
    else next.add(label)
    prefSet(COLS_PREF, Array.from(next))
    return next
  })
  return { hidden, toggle }
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch (e) {
    return null
  }
}

function ColsMenu({ cols, hidden, toggle }) {
  const [open, setOpen] = useState(false)
  const box = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const away = e => { if (box.current && !box.current.contains(e.target)) setOpen(false) }
    const key = e => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', key)
    }
  }, [open])
  return jsx('div', { ref: box, style: { position: 'relative' }, children: jsxs('div', { children: [
    jsx('button', { type: 'button', onClick: () => setOpen(v => !v), 'aria-expanded': open,
      style: { ...field, border: '1px solid ' + HAIRLINE },
      title: t('chọn cột muốn xem (lưu lại cho lần sau)'),
      children: t('cột · ') + (cols.length - hidden.size) }, 'btn'),
    open ? jsx('div', { style: { position: 'absolute', zIndex: 30, right: 0, top: '100%', marginTop: 4,
        padding: 6, borderRadius: 8, background: PANEL, border: '1px solid ' + EDGE, minWidth: 190,
        boxShadow: '0 10px 28px rgba(0,0,0,0.35)', display: 'grid', gap: 2 },
      children: cols.map(c => jsxs('label', { style: { ...gap, gap: 8, fontSize: 12, cursor: 'pointer',
          padding: '3px 6px', borderRadius: 6, color: INK },
        children: [
          jsx('input', { type: 'checkbox', checked: !hidden.has(c.label), onChange: () => toggle(c.label) }),
          jsx('span', { children: t(c.label) })
        ] }, c.label)) }) : null
  ] }) })
}

/* Vilao runs an SVG-render check against marketplace offers: a genuine upstream answers the reference
 * image test, a substituted or resold model tends not to, and `last_test_score` is the agreement with the
 * expected result. The three band labels below are THIS page's reading of that number -- Vilao publishes
 * the score, not the wording -- so the raw score, status and timestamp always sit beside the label and the
 * reader can disagree with the band. An offer with no record says "chưa có", because never-tested and
 * tested-and-failed are different facts and collapsing them is how a quiet listing looks like a guilty one.
 *
 * Real shape of the feed at integration time (799 offers read live): 718 enrolled in the test, 116 with a
 * timestamp, only 112 carrying a score (0-100, median 80), 4 with status "failed" and no score at all -- so
 * the no-score branch is the common case, not an error path. */
const SVG_BANDS = [[80, 'svg.ok'], [50, 'svg.maybe'], [0, 'svg.fail']]

function svgVerdict(m) {
  if (m.test_status === 'failed') {
    return { label: t('kiểm định thất bại'), color: 'var(--ui-error, #d9534f)' }
  }
  const s = Number(m.score)
  if (!m.svg_test || !isFinite(s)) {
    return { label: t('chưa có kiểm định SVG'), color: INK_FAINT }
  }
  const band = SVG_BANDS.find(x => s >= x[0])
  return {
    label: t(band[1]) + ' · ' + Math.round(s) + '/100',
    color: s >= 80 ? 'var(--ui-success, #3fb27f)'
      : s >= 50 ? 'var(--ui-warning, #d9a13b)' : 'var(--ui-error, #d9534f)'
  }
}

/* The test date arrives as ISO text from a network feed. It is never made into a link and never trusted
 * as a number: parsed only to print, and an unparseable stamp prints as "không rõ ngày" rather than
 * "NaN/NaN". */
function testDate(iso) {
  const text = String(iso || '')
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return t('không rõ ngày')
  const d = new Date(text)
  return isFinite(d.getTime()) ? d.toLocaleDateString('vi-VN') : t('không rõ ngày')
}

function ModelCard({ m }) {
  const v = svgVerdict(m)
  const line = (k, val, color) => jsxs('div', { style: gap, children: [
    jsx('span', { style: { ...faint, width: 92, flexShrink: 0 }, children: k }, 'k'),
    jsx('span', { style: { ...numCell, fontSize: 11, color: color || INK, textAlign: 'left' },
      children: val }, 'v')
  ] })
  return jsx('div', {
    style: { ...card, position: 'absolute', left: 8, top: '100%', marginTop: 2, zIndex: 30,
      minWidth: 330, maxWidth: 460, background: PANEL, border: '1px solid ' + EDGE, padding: '8px 10px',
      boxShadow: '0 12px 30px rgba(0,0,0,0.38)', pointerEvents: 'none', fontSize: 11 },
    children: jsxs('div', { style: { display: 'grid', gap: 3 }, children: [
      jsxs('div', { style: { ...gap, justifyContent: 'space-between' }, children: [
        jsx('span', { style: { color: INK, fontWeight: 600 },
          children: (m.provider || '?') + '/' + (m.id || '?') }, 't'),
        jsx('span', { style: { color: v.color, fontWeight: 600 }, children: v.label }, 'verdict')
      ] }),
      line('SVG test', m.score == null ? (m.test_status === 'failed' ? t('thất bại, không có điểm')
        : t('chưa chạy')) : Math.round(Number(m.score)) + '/100 · ' + testDate(m.test_at)),
      line(t('phản hồi'), m.requests
        ? pct(m.success_rate) + t(' thành công · ') + num(m.requests) + t(' lượt')
        + (m.failed_count ? ' · ' + num(m.failed_count) + t(' lỗi') : '')
        : t('chưa có số liệu')),
      line(t('độ trễ'), m.latency_ms ? Math.round(Number(m.latency_ms)) + ' ms'
        + (m.tps ? ' · ' + (Math.round(Number(m.tps) * 10) / 10) + ' tok/s' : '') : '—'),
      line(t('giá vào/ra'), moneyText(m.in) + ' / ' + moneyText(m.out) + ' · 1M token'),
      jsxs('div', { style: { ...faint, fontSize: 10, marginTop: 2 }, children: [
        'seller: ' + (m.seller || '?') + (m.verified ? t(' · provider đã xác minh') : t(' · chưa xác minh')),
        m.url ? t(' · nhấn "mở" để xem trang Vilao của offer này') : ''
      ] })
    ] })
  })
}

/* Model của tôi: một dòng cho mỗi model tài khoản này đã thật sự dùng, cùng số tiền nó đã trả.

   Bảng giá không trả lời được câu này: nó bán một model qua nhiều seller (903 offer cho 323 model id) mà
   hóa đơn thì không nêu seller nào, nên mọi số gắn vào offer là số của cả model nhân bản trên từng dòng
   seller. Ở đây mỗi model xuất hiện đúng một lần, và model đã bị marketplace gỡ vẫn còn hàng — tiền thật
   của nó không biến mất theo offer.

   Hai cái đếm để riêng, đừng đọc chung một số: `calls` là lượt Hermes ghi log, `bill_calls` là lượt vilao
   xuất hóa đơn độc lập. Tiền thì cộng cả hai nguồn, vì một lượt đã ghép cặp chỉ còn ĐÚNG MỘT dòng (hóa
   đơn được gấp vào dòng call rồi xóa dòng hóa đơn) — đo trên store này 2026-10-27: 147.702,02đ dòng bill
   + 42.285,89đ dòng hook = 189.987,91đ, khớp ví ở mức 189.993,60đ đã tiêu trên 190.000,00đ đã nạp. */
const MY_KEY = ['usage', 'my-models']

function useMyModels(days, profile) {
  return useQuery({
    queryKey: [...MY_KEY, String(days), profile || ''],
    queryFn: () => api('/my-models?' + q({ days, profile })),
    refetchInterval: POLL_MS,
    staleTime: 60000
  })
}

/* What the invoice really charged per 1M billed tokens. The denominator is the billing shape
 * (in + out + cache read) because that is what vilao divides by -- Hermes' own tok_total would understate
 * the price by exactly the cached share. No billed tokens or no invoice money means no answer, not a zero:
 * the dash is the difference between "chưa biết" and "miễn phí". */
const paidPerM = m => {
  const billed = Number(m.tok_billed) || 0
  const dong = Number(m.dong) || 0
  return billed && dong ? dong / billed * 1000000 : null
}

const MY_COLS = [
  { label: 'model', width: 'minmax(150px, 1.4fr)', title: m => m.model_key
      + (m.providers ? t(' · qua ') + m.providers : t(' · không rõ provider')),
    sort: m => String(m.model_key || ''), raw: m => m.model_key, render: m => m.model_key },
  { label: 'my.calls', width: '78px', align: 'right', num: true,
    sort: m => Number(m.calls) || 0, raw: m => Number(m.calls) || 0,
    title: m => t('Hermes ghi log ') + num(m.calls) + t(' lượt')
      + (Number(m.errors) ? ' · ' + num(m.errors) + t(' lượt lỗi') : '')
      + t(' · ') + num(m.tokens) + t(' token'),
    render: m => num(m.calls) },
  { label: 'my.billCalls', width: '96px', align: 'right', num: true,
    sort: m => Number(m.bill_calls) || 0, raw: m => Number(m.bill_calls) || 0,
    style: m => (Number(m.bill_calls) ? null : faint),
    title: m => (Number(m.bill_calls)
      ? t('vilao xuất ') + num(m.bill_calls) + t(' hóa đơn riêng cho model này')
      : t('không có hóa đơn độc lập — tiền (nếu có) nằm trên các lượt đã ghép cặp')),
    render: m => num(m.bill_calls) },
  { label: 'mycol.dong', width: '118px', align: 'right', num: true,
    sort: m => moneyOf(m), raw: m => Math.round(moneyOf(m)),
    style: m => (Number(m.dong) || Number(m.usd) ? { color: INK, fontWeight: 600 } : faint),
    title: m => [t('ghép vào lượt log ') + fmtMoney(Number(m.matched_dong) || 0),
      t('hóa đơn riêng ') + fmtMoney(Number(m.bill_only_dong) || 0),
      Number(m.usd) ? t('ước tính ') + fmtMoney(Number(m.usd) * rate()) : '', moneyTip(m.dong)]
      .filter(Boolean).join(' · '),
    /* The estimate is money here: a free model prints 0đ, a mixed model adds the two and keeps the star. */
    render: m => fmtMoney(moneyOf(m)) + (Number(m.usd) ? '*' : '') },
  { label: 'my.paidPerM', width: '112px', align: 'right', num: true,
    sort: m => { const v = paidPerM(m); return v == null ? -1 : v },
    raw: m => { const v = paidPerM(m); return v == null ? '' : Math.round(v) },
    title: m => {
      const v = paidPerM(m)
      return v == null ? t('chưa đủ số để suy ra giá (cần tiền hóa đơn và token đã tính)')
        : t('hóa đơn ') + fmtMoney(m.dong) + ' / ' + num(m.tok_billed) + t(' token (gồm cache đọc)')
          + (v ? ' · ' + fmtMoney(v) + '/1M' : '')
    },
    render: m => { const v = paidPerM(m); return v == null ? '—' : fmtMoney(v) } },
  { label: 'my.parts', width: '132px', align: 'right', num: true,
    sort: m => Number(m.tok_billed) || 0, raw: m => Number(m.tok_billed) || 0,
    title: m => t('đã tính tiền ') + num(m.tok_billed) + t(' token'),
    render: m => tok(m.tok_in) + ' / ' + tok(m.tok_out) + ' / ' + tok(m.tok_cache) },
  { label: 'my.avg', width: '84px', align: 'right', num: true, style: faint,
    sort: m => Number(m.avg_ms) || 0, raw: m => (m.avg_ms == null ? '' : Math.round(m.avg_ms)),
    title: m => t('thời gian phản hồi trung bình của các lượt log'),
    render: m => (m.avg_ms == null ? '—' : Math.round(Number(m.avg_ms)) + ' ms') },
  { label: 'home', width: 'minmax(80px, 1fr)', sort: m => String(m.profiles || ''),
    raw: m => m.profiles, style: faint, title: m => t('profile đã gọi model này (hóa đơn không mang home)'),
    render: m => (m.profiles || '—') },
  { label: 'key', width: '54px', align: 'right', num: true, style: faint,
    sort: m => Number(m.key_count) || 0, raw: m => Number(m.key_count) || 0,
    title: m => (m.keys ? t('key đã bị trừ tiền: ') + m.keys : t('chưa hóa đơn nào nêu key')),
    render: m => num(m.key_count) },
  { label: 'mycol.days', width: '84px', align: 'right', num: true, style: faint,
    sort: m => Number(m.days) || 0, raw: m => Number(m.days) || 0,
    title: m => t('lần đầu ') + dateOf(m.first_ts) + t(' · lần cuối ') + dateOf(m.last_ts),
    render: m => num(m.days) },
  { label: 'mycol.last', width: '96px', align: 'right', num: true, style: faint,
    sort: m => Number(m.last_ts) || 0, raw: m => Number(m.last_ts) || 0,
    render: m => dateOf(m.last_ts) }
]

const MY_WINDOWS = [{ value: '30', label: 'mwin.30d' }, { value: '90', label: 'mwin.90d' },
  { value: '400', label: 'mwin.all' }]

function MyModelsTab() {
  const [days, setDays] = useState('400')
  const [sort, setSort] = useState({ label: 'mycol.dong', dir: -1 })
  const profile = useValue($profile)
  const homes = useProfiles()
  const found = useMyModels(days, profile)
  const data = found.data || {}
  const rows = useMemo(() => sortRows(data.rows || [], MY_COLS, sort), [data.rows, sort])
  const { hidden, toggle } = useHiddenCols(MY_COLS)
  const cols = MY_COLS.filter(c => !hidden.has(c.label))
  const options = [{ value: '', label: 'opt.everyHome' },
    ...((homes.data && homes.data.profiles) || []).map(h => ({
      value: h.profile, label: h.profile || t('hóa đơn không rõ home'), meta: num(h.calls) + t(' lượt') }))]
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
      jsx(Segmented, { value: days, onChange: setDays, options: MY_WINDOWS }, 'span'),
      jsx(Pick, { label: 'home', value: profile, width: 190, options,
        onChange: v => $profile.set(v) }, 'home'),
      jsx('span', { style: faint, children: found.isFetching
        ? t('đang cộng sổ…')
        : rows.length + ' model · ' + fmtMoney(data.total_dong || 0)
          + (Number(days) >= 400 ? t(' cả store') : t(' trong ') + days + t(' ngày')) }, 'count'),
      jsx('span', { style: faint,
        children: t('dấu * là phần ước tính (Hermes hoặc bảng giá), chưa có hóa đơn xác nhận') })
    ] }),
    found.isError ? jsx(Err, { source: 'my-models',
      children: t('Không đọc được sổ model từ store của plugin.') }) : null,
    jsxs('div', { style: { ...card, padding: 0 }, children: [
      jsxs('div', { style: { ...gap, justifyContent: 'space-between', flexWrap: 'wrap',
          padding: '6px 10px 0' }, children: [
        jsx('div', { style: { ...faint, fontSize: 10 },
          children: t('Mỗi dòng là một model, không phải một offer — seller không xuất hiện trên hóa đơn, ')
            + t('nên giá theo seller nằm ở tab Bảng giá.') }),
        jsxs('div', { style: { ...gap, gap: 6 }, children: [
          jsx(ColsMenu, { cols: MY_COLS, hidden, toggle }, 'cols'),
          jsx(ExportButton, { cols, rows, name: 'my-models',
            hint: t('xuất ') + rows.length + t(' model đang lọc ra file CSV') }, 'exp')
        ] })
      ] }),
      rows.length ? jsx(Grid, { cols, rows, sort, onSort: setSort,
        keyOf: m => m.model_key, maxHeight: 620,
        empty: t('Chưa model nào trong cửa sổ này.') }) : jsx('div', { style: { ...faint, padding: 10 },
        children: found.isFetching ? t('đang cộng sổ…') : t('Store chưa ghi lượt nào trong cửa sổ này.') })
    ] })
  ] })
}

const ACCOUNTS_KEY = ['usage', 'accounts']
const REGISTRY_KEY = ['usage', 'registry']

function useAccountsSummary(days) {
  const balance = useValue($acctBalance)
  return useQuery({
    queryKey: [...ACCOUNTS_KEY, String(days), balance ? 'wallet' : 'store'],
    queryFn: () => api('/accounts/summary?' + q({ days, balance: balance ? 1 : undefined })),
    staleTime: 30000, refetchInterval: POLL_MS })
}

function useRegistry() {
  return useQuery({ queryKey: REGISTRY_KEY, queryFn: () => api('/accounts'),
    staleTime: 60000, refetchInterval: POLL_MS })
}

/* Two pure cells, kept apart from the component so the harness can ask them the awkward questions
 * directly: a wallet that was never read must produce NO line, and a title must not pretend an
 * unclaimed history is an account. */
function runsOutText(row) {
  const days = Number(row && row.runs_out_in_days)
  if (!row || row.balance == null || !Number.isFinite(days) || days <= 0) return ''
  return t('còn ~') + days.toLocaleString('vi-VN', { maximumFractionDigits: 1 }) + t(' ngày ở tốc độ 30 ngày gần nhất')
}

function accountTitle(row) {
  if (!row) return '—'
  if (row.account === 'unknown') {
    return t('Lịch sử chưa gắn chủ: ') + num(row.rows) + t(' dòng hóa đơn đã vào store trước khi có registry ')
      + t('(toàn bộ ') + fmtMoney(row.dong) + t('). Đọc lại bill một lần là nó tự chia về từng tài khoản.')
  }
  const bits = [row.name || row.account, 'id ' + row.account]
  if (Number(row.share_pct)) bits.push(row.share_pct.toLocaleString('vi-VN') + t('% tổng tiền'))
  if (Number(row.tokens) <= 0) bits.push(t('không có token nào trên hóa đơn nên không tính được đ/1M'))
  return bits.join(' · ')
}

const ACCOUNT_COLS = [
  { label: 'acct.account', width: 'minmax(140px, 1.2fr)',
    sort: r => String(r.name || r.account || ''), raw: r => r.name || r.account,
    title: accountTitle, render: r => accountName(r) },
  { label: 'acc.col.dong', width: '120px', align: 'right', num: true,
    sort: r => Number(r.dong) || 0, raw: r => Number(r.dong) || 0,
    style: r => (Number(r.dong) ? { color: INK, fontWeight: 600 } : faint),
    title: r => [t('cả hai feed, ghép theo bill_account'), moneyTip(r.dong),
      (Number(r.share_pct) ? r.share_pct.toLocaleString('vi-VN') + t('% tổng tiền') : '')]
      .filter(Boolean).join(' · '),
    render: r => (Number(r.dong) ? fmtMoney(r.dong) : '—') },
  { label: 'acct.wallet', width: '104px', align: 'right', num: true,
    sort: r => (r.balance == null ? -1 : Number(r.balance)),
    raw: r => (r.balance == null ? '' : Number(r.balance)),
    title: r => (r.balance == null
      ? t('chưa đọc ví — bấm "đọc ví" ở đầu tab để lấy số dư còn lại')
      : t('còn lại trong ví sau lần đọc gần nhất · ') + fmtMoney(r.balance)),
    render: r => (r.balance == null ? '—' : fmtMoney(r.balance)) },
  { label: 'acct.share7', width: '92px', align: 'right', num: true, style: faint,
    sort: r => Number(r.dong_7d) || 0, raw: r => Number(r.dong_7d) || 0,
    title: () => t('tiền thật · hóa đơn trong 7 ngày lịch gần nhất'),
    render: r => (Number(r.dong_7d) ? fmtMoney(r.dong_7d) : '—') },
  { label: 'acc.col.30d', width: '96px', align: 'right', num: true, style: faint,
    sort: r => Number(r.dong_30d) || 0, raw: r => Number(r.dong_30d) || 0,
    title: () => t('tiền thật · hóa đơn trong 30 ngày lịch gần nhất'),
    render: r => (Number(r.dong_30d) ? fmtMoney(r.dong_30d) : '—') },
  { label: 'acct.perM', width: '112px', align: 'right', num: true,
    sort: r => (r.per_m == null ? -1 : Number(r.per_m)),
    raw: r => (r.per_m == null ? '' : Math.round(Number(r.per_m))),
    title: r => (r.per_m == null
      ? t('không đủ số để suy ra giá: tài khoản này có hóa đơn nhưng 0 token đã billed')
      : fmtMoney(r.dong) + ' / ' + num(r.tokens) + t(' token')
        + t(' · trung vị mọi tài khoản xem ở dòng dưới')),
    render: r => (r.per_m == null ? '—' : fmtMoney(r.per_m) + '/1M') },
  { label: 'acct.keys', width: '104px', align: 'right', num: true,
    sort: r => Number(r.keys) || 0, raw: r => Number(r.keys) || 0,
    title: r => (r.top_key
      ? t('key nhiều nhất: ') + r.top_key.key + ' = ' + fmtMoney(r.top_key.dong)
      : t('chưa hóa đơn nào nêu key')),
    render: r => num(r.keys) },
  { label: 'acc.col.last', width: '96px', align: 'right', num: true, style: faint,
    sort: r => Number(r.last_ts) || 0, raw: r => Number(r.last_ts) || 0,
    title: r => (r.quiet_days == null ? t('chưa có lần nào') : r.quiet_days + t(' ngày trước')),
    render: r => (r.last_ts ? dateOf(r.last_ts) : '—') },
  { label: 'acct.burn', width: '104px', align: 'right', num: true, style: faint,
    sort: r => Number(r.burn_per_day) || 0, raw: r => Number(r.burn_per_day) || 0,
    title: () => t('trung bình mỗi ngày trong 30 ngày gần nhất'),
    render: r => (Number(r.burn_per_day) ? fmtMoney(r.burn_per_day) + t('/ngày') : '—') },
  { label: 'acct.runsOut', width: '150px', align: 'right', num: true,
    sort: r => (r.runs_out_in_days == null ? -1 : Number(r.runs_out_in_days)),
    raw: r => runsOutText(r),
    title: () => t('chỉ có sau khi bấm "đọc ví": cần cả số dư còn lại lẫn tốc độ đốt'),
    render: r => (runsOutText(r) || '—') },
  { label: 'acct.notes', width: 'minmax(200px, 1.6fr)',
    sort: r => String((r.remarks || []).join(' ') || ''), raw: r => (r.remarks || []).join(' | '),
    title: r => (r.remarks || []).join('\n') || t('không có nhận xét nào: mọi ngưỡng đều chưa chạm'),
    render: r => ((r.remarks || []).length ? r.remarks.join(' · ') : '—') }
]

function accountName(row) {
  if (!row) return '—'
  if (row.account === 'unknown') return t('chưa gắn tài khoản')
  return row.name || row.account
}

const ACCOUNT_WINDOWS = [{ value: '30', label: 'awin.30d' }, { value: '90', label: 'awin.90d' },
  { value: '400', label: 'awin.all' }]

function AccountsTab() {
  const [days, setDays] = useState('400')
  const [sort, setSort] = useState({ label: 'acc.col.dong', dir: -1 })
  const [armed, setArmed] = useState('')
  const [renaming, setRenaming] = useState(null)
  const [note, setNote] = useState('')
  const [patDraft, setPatDraft] = useState('')
  const [patName, setPatName] = useState('')
  const [patBusy, setPatBusy] = useState(false)
  const [patErr, setPatErr] = useState('')
  const balance = useValue($acctBalance)
  const summary = useAccountsSummary(days)
  const registry = useRegistry()
  const data = summary.data || {}
  const rows = useMemo(() => sortRows(data.accounts || [], ACCOUNT_COLS, sort), [data.accounts, sort])
  const { hidden, toggle } = useHiddenCols(ACCOUNT_COLS)
  const cols = ACCOUNT_COLS.filter(c => !hidden.has(c.label))
  const accounts = (registry.data && registry.data.accounts) || []
  const totalDong = Number(data.total_dong) || 0

  const act = (op) => {
    setNote('')
    api('/accounts', { method: 'POST', body: op }).then(out => {
      queryClient.setQueryData(REGISTRY_KEY, out)
      queryClient.invalidateQueries(ACCOUNTS_KEY)
      queryClient.invalidateQueries(VILAO_KEY)
      if (op.op === 'import') {
        const r = out.import || {}
        setNote(t('đã thêm ') + ((r.added || []).length) + t(' tài khoản')
          + ((r.skipped || []).length ? t(' · bỏ qua ') + (r.skipped || []).length : ''))
      }
    }).catch(exc => setNote(t('vilao/store từ chối: ') + String(exc && exc.message || exc).slice(0, 90)))
  }

  /* The PAT never round-trips back into the DOM: it goes to our backend, which asks /account/me and stores
   * it in accounts.json; the reply carries only the masked tail. An account already in the registry is
   * updated in place, so this form is also the way to replace a rotated PAT. */
  const addPat = () => {
    const pat = patDraft.trim()
    if (!pat || patBusy) return
    setPatBusy(true); setPatErr(''); setNote('')
    api('/accounts', { method: 'POST', body: { op: 'add', pat, name: patName.trim() } })
      .then(out => {
        queryClient.setQueryData(REGISTRY_KEY, out)
        queryClient.invalidateQueries(ACCOUNTS_KEY)
        queryClient.invalidateQueries(VILAO_KEY)
        const row = out.added || {}
        setNote(t('acct.patAdded', { name: row.name || row.account_id || '?', tail: row.pat || '' }))
        setPatDraft(''); setPatName('')
      })
      .catch(exc => setPatErr(String((exc && exc.message) || exc).slice(0, 160)))
      .then(() => setPatBusy(false))
  }

  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
      jsx(Segmented, { value: days, onChange: setDays, options: ACCOUNT_WINDOWS }, 'span'),
      jsx('button', { style: field, onClick: () => queryClient.invalidateQueries(ACCOUNTS_KEY),
        children: t('acct.reload') }),
      jsx('button', { style: field, title: t('một GET /account/balance cho mỗi tài khoản đang bật — ')
          + t('tắt chế độ này thì tab chỉ đọc store nhà, không gọi vilao'),
        onClick: () => $acctBalance.set(!balance),
        children: balance ? t('acct.walletOff') : t('acct.walletOn') }),
      jsx('button', { style: field, title: t('đọc VILAO_PAT của từng home, hỏi /account/me xem mỗi PAT là tài khoản nào, và ghi kết quả vào accounts.json'),
        onClick: () => act({ op: 'import' }), children: t('acct.import') }),
      jsx('span', { style: faint, children: summary.isFetching
        ? t('đang cộng sổ…')
        : rows.length + t(' nhóm chi tiêu · ') + fmtMoney(totalDong) + t(' tiền thật · hóa đơn') }, 'count'),
      note ? jsx('span', { style: faint, children: note }, 'note') : null
    ] }),
    summary.isError ? jsx(Err, { source: 'accounts/summary',
      children: t('Không đọc được sổ theo tài khoản từ store của plugin.') }) : null,
    jsxs('div', { style: { ...card, padding: 0 }, children: [
      jsxs('div', { style: { ...gap, justifyContent: 'space-between', flexWrap: 'wrap',
          padding: '6px 10px 0' }, children: [
        jsx('div', { style: { ...faint, fontSize: 10 },
          children: t('Mỗi dòng là một tài khoản vilao (một PAT). Tiền cộng cả hai feed; "chưa gắn tài khoản" ')
            + t('là hóa đơn vào store trước đợt này và sẽ tự chia về đúng chủ khi đọc lại bill.') }),
        jsxs('div', { style: { ...gap, gap: 6 }, children: [
          jsx(ColsMenu, { cols: ACCOUNT_COLS, hidden, toggle }, 'cols'),
          jsx(ExportButton, { cols, rows, name: 'accounts',
            hint: t('xuất ') + rows.length + t(' tài khoản đang lọc ra file CSV') }, 'exp')
        ] })
      ] }),
      rows.length ? jsx(Grid, { cols, rows, sort, onSort: setSort,
        keyOf: r => r.account, maxHeight: 420,
        empty: t('Chưa có hóa đơn nào trong cửa sổ này.') }) : jsx('div', { style: { ...faint, padding: 10 },
        children: summary.isFetching ? t('đang cộng sổ…') : t('Store chưa ghi hóa đơn nào trong cửa sổ này.') })
    ] }),
    jsx('div', { style: { ...faint, fontSize: 10 },
      children: t('Trung vị đ/1M mọi tài khoản có token: ')
        + (data.median_per_m == null ? '—' : fmtMoney(data.median_per_m) + '/1M')
        + t(' · đọc ví: ') + (data.balance_read ? t('có') : t('chưa (bấm "đọc ví")')) }),
    jsxs('div', { style: { ...card, display: 'grid', gap: 8 }, children: [
      jsxs('div', { style: gap, children: [
        jsx('strong', { children: 'Registry PAT' }),
        jsx('span', { style: faint, children: accounts.length
          ? accounts.length + t(' tài khoản · token chỉ hiện 4 ký tự cuối')
          : t('trống — mọi số liệu đang dùng PAT của home đang chạy') })
      ] }),
      jsxs('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 2 }, children: [
        jsx('input', { style: { ...field, width: 170, cursor: 'text' }, value: patName,
          placeholder: t('acct.nameOpt'),
          onChange: e => setPatName(e.target.value) }),
        jsx('input', { type: 'password', autoComplete: 'off', value: patDraft,
          style: { ...field, minWidth: 280, cursor: 'text' }, 'data-account-pat': '1',
          placeholder: t('acct.patPlaceholder'),
          onChange: e => { setPatDraft(e.target.value); setPatErr('') },
          onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); addPat() } } }),
        jsx('button', { type: 'button', style: field, disabled: !patDraft.trim() || patBusy,
          'data-account-add': '1', onClick: addPat,
          children: patBusy ? t('đang lưu…') : t('acct.addPat') })
      ] }),
      jsx('div', { style: { ...faint, fontSize: 10 }, children: t('acct.patHint') }),
      patErr ? jsx('div', { role: 'alert', style: { ...faint, color: INK_CEIL }, children: patErr }) : null,
      accounts.length ? null : jsx('div', { style: faint,
        children: t('Chưa có PAT nào trong registry. Dán PAT ở trên, hoặc bấm "Nhận diện & thêm PAT của các home".') }),
      accounts.map(a => jsxs('div', { style: { display: 'grid', gap: 4, padding: '6px 0',
          borderTop: '1px solid rgba(128,128,128,0.18)' }, children: [
        jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
          renaming && renaming.id === a.account_id
            ? jsx('input', { style: field, autoFocus: true, value: renaming.value,
                onChange: e => setRenaming({ id: a.account_id, value: e.target.value }),
                onKeyDown: e => { if (e.key === 'Enter') { act({ op: 'rename', account_id: a.account_id,
                  name: renaming.value }); setRenaming(null) } } }, 'rename')
            : jsx('span', { style: { fontWeight: 600 }, children: a.name || a.account_id }, 'name'),
          a.pat_set ? jsx('span', { style: faint, children: 'PAT ' + a.pat }, 'pat')
            : jsx('span', { style: faint, children: t('acct.noPat') }, 'nopat'),
          registry.data && registry.data.default === a.account_id
            ? jsx('span', { style: faint, children: t('acct.homePat') }, 'def') : null,
          jsx('span', { style: faint, children: a.enabled ? t('acct.enabled') : t('acct.disabled') }, 'en'),
          renaming && renaming.id === a.account_id
            ? jsx('button', { style: field, onClick: () => { act({ op: 'rename', account_id: a.account_id,
                name: renaming.value }); setRenaming(null) }, children: t('acct.saveName') }, 'save')
            : jsx('button', { style: field, onClick: () => setRenaming({ id: a.account_id,
                value: a.name || '' }), children: t('acct.rename') }, 'renamebtn'),
          jsx('button', { style: field, onClick: () => act({ op: 'enable', account_id: a.account_id,
            enabled: !a.enabled }), children: a.enabled ? t('acct.off') : t('acct.on') }, 'toggle'),
          jsx('button', { style: field,
            title: t('xóa khỏi registry chứ không thu hồi PAT bên vilao; cần bấm hai lần'),
            onClick: () => { if (armed === a.account_id) { act({ op: 'remove', account_id: a.account_id }); setArmed('') } else setArmed(a.account_id) },
            children: armed === a.account_id ? t('acct.confirmRemove') : t('acct.remove') }, 'remove')
        ] }),
        jsx('div', { style: { ...faint, fontSize: 10 },
          children: 'id ' + a.account_id + t(' · lần cuối dùng ') + dateOf(a.last_seen)
            + t(' · thêm từ ') + (a.source || 'manual') }, 'meta')
      ] }, a.account_id))
    ] })
  ] })
}

function ModelsTab() {
  const [search, setSearch] = useState('')
  const [provider, setProvider] = useState('')
  const [sort, setSort] = useState({ label: 'model', dir: 1 })
  const [movedOnly, setMovedOnly] = useState(false)
  const page = useValue($modelsPage)
  const setPage = p => $modelsPage.set(p)
  const cat = useCatalog(search)
  const { hidden, toggle } = useHiddenCols(MODEL_COLS)
  const cols = MODEL_COLS.filter(c => !hidden.has(c.label))
  const all = (((cat.data || {}).models) || [])
  /* Subscribing belongs where the models are: seeing an offer and having to change tabs to use it was the
   * complaint this answers. The id subscribed is the catalogue's `id` -- the same model_id the key's own
   * subscription list returns, not the offer row key. */
  const keys = useKeys(true)
  const keyRows = (keys.data && keys.data.keys) || []
  const keyAccount = (keys.data && keys.data.account_id) || ''
  const [subKey, setSubKey] = useState('')
  const [subPass, setSubPass] = useState('')
  const chosenKey = subKey || (keyRows.find(k => k.active) || keyRows[0] || {}).id || ''
  const keyDetail = useKeyDetail(chosenKey, keyAccount)
  /* A subscription is an OFFER (seller + model), not a bare model id: the same model is sold by several
   * providers. Track the pair so another seller's row is not marked as already owned. */
  const owned = (((keyDetail.data || {}).models) || [])
  const subscribed = new Set(owned.filter(m => m.provider)
    .map(m => String(m.model) + '|' + String(m.provider)))
  const subscribedNoSeller = new Set(owned.filter(m => !m.provider).map(m => String(m.model)))
  const [armed, setArmed] = useState('')
  const [subBusy, setSubBusy] = useState(false)
  const [subNote, setSubNote] = useState('')
  const [subErr, setSubErr] = useState('')
  useEffect(() => { setArmed(''); setSubNote(''); setSubErr(''); setSubPass('') }, [chosenKey])
  const subscribeModel = m => {
    if (!chosenKey || subBusy || !m.id || !m.provider_id) return
    setSubBusy(true); setSubErr(''); setSubNote('')
    api('/keys/' + encodeURIComponent(chosenKey) + '/subscriptions',
      { method: 'POST', body: {
        model_id: m.id, provider_id: m.provider_id, confirm: true,
        ...(keyAccount ? { account: keyAccount } : {}),
        ...(subPass ? { password: subPass } : {}) } })
      .then(got => {
        setArmed('')
        setSubPass('')
        setSubNote(t('sub.noteKey', { model: (got && got.model_id) || m.id,
          key: (keyRows.find(k => k.id === chosenKey) || {}).name || chosenKey }))
        if (queryClient) {
          queryClient.invalidateQueries(DETAIL_KEY)
          queryClient.invalidateQueries(KEYS_KEY)
        }
      })
      .catch(e => setSubErr(String((e && e.message) || e).slice(0, 160)))
      .then(() => setSubBusy(false))
  }
  const subCol = { label: 'mcol.subscribe', width: '118px', render: m => {
    if (!chosenKey) return jsx('span', { style: faint, children: '—' })
    if (subscribed.has(String(m.id) + '|' + String(m.provider || ''))
        || subscribedNoSeller.has(String(m.id))) {
      return jsx('span', { style: { ...faint, color: INK_OK }, children: t('sub.already') })
    }
    if (!m.provider_id) {
      /* An older catalogue cache has no seller id; the write cannot name the offer. Re-reading the price
       * list fills it in, so the cell says so instead of offering a button that must fail. */
      return jsx('span', { style: faint, title: t('sub.noProvider'),
        children: t('sub.stale') })
    }
    const ref = chosenKey + '|' + m.provider_id + '|' + m.id
    const on = armed === ref
    return jsx(Choice, { on, wide: true,
      onClick: () => { if (on) subscribeModel(m); else setArmed(ref) },
      children: on ? (subBusy ? t('sub.busy') : t('sub.confirmShort')) : t('sub.add') })
  } }
  const providers = useMemo(() => {
    const acc = new Map()
    for (const m of all) {
      const key = m.provider || '?'
      const item = acc.get(key) || { value: key, label: m.provider_name || key, n: 0 }
      item.n += 1
      acc.set(key, item)
    }
    return Array.from(acc.values()).sort((a, b) => b.n - a.n)
  }, [all])
  /* Sorted before the slice, not after: sorting the page in place would offer "the 10 cheapest offers
   * on page 3", which is not the same question and reads as if it were. */
  const rows = useMemo(() => {
    let filtered = provider ? all.filter(m => m.provider === provider) : all.slice()
    if (movedOnly) filtered = filtered.filter(m => m.chg)
    return sortRows(filtered, MODEL_COLS, sort)
  }, [all, provider, sort, movedOnly])
  const pages = Math.max(1, Math.ceil(rows.length / MODELS_PER))
  const current = Math.min(page, pages)
  const slice = rows.slice((current - 1) * MODELS_PER, current * MODELS_PER)
  /* Counted from the provider-filtered set, not from `rows`: once the toggle is on, rows only holds the
   * changed offers, and a control that reads "đổi giá · 0" while showing 40 rows is self-contradictory. */
  const changed = useMemo(
    () => all.filter(m => m.chg && (!provider || m.provider === provider)),
    [all, provider])
  const watchDay = ((((cat.data || {}).watch || {}).days || [])[1] || '').slice(8).replace('-', '/')
    || t('hôm trước')
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
      jsx('input', { style: { ...field, minWidth: 210, cursor: 'text' }, placeholder: t('tìm model / provider…'),
        'data-usage-search': 'models', value: search,
        onChange: e => { setSearch(e.target.value); setPage(1) } }),
      jsx(Pick, { label: 'key', value: chosenKey, width: 210,
        options: keyRows.length
          ? keyRows.map(k => ({ value: k.id, label: k.name || k.key_prefix,
              meta: k.active ? t('đang dùng') : t('ngưng') }))
          : [{ value: '', label: t('chưa có key') }],
        onChange: v => { setSubKey(v); setPage(1) }, title: t('đăng ký model vào key này') }),
      jsx('input', { style: { ...field, width: 190 }, type: 'password', autoComplete: 'new-password',
        'data-sub-password': '1', value: subPass, placeholder: t('sub.passPlaceholder'),
        title: t('sub.passHint'), onChange: e => setSubPass(e.target.value) }),
      jsx(Pick, { label: 'provider', value: provider, width: 210,
        options: [{ value: '', label: t('mọi provider (') + all.length + ')' },
          ...providers.map(p => ({ value: p.value, label: p.label, meta: p.n + ' offer' }))],
        onChange: v => { setProvider(v); setPage(1) } }),
      jsx('span', { style: faint, children: cat.isFetching
        ? t('đang đọc bảng giá từ vilao…')
        : rows.length + t(' offer đang bán · ') + new Set(rows.map(r => r.id)).size + ' model'
          + t(' — mỗi model thật sự tốn bao nhiêu nằm ở tab Model của tôi') }),
      /* The watch is the part a price list cannot do without memory: the store kept yesterday's snapshot
       * of the same offer, so "what moved since you last looked" is a fact here, not a guess. */
      changed.length ? jsxs(Choice, { on: movedOnly,
        onClick: () => { setMovedOnly(v => !v); setPage(1) },
        children: [jsx('span', { children: t('đổi giá · ') + changed.length }),
          jsx('span', { style: faint, children: t(' so với ') + watchDay })] }) : null,
      cat.data && cat.data.error ? jsx('span', { style: faint, children: String(cat.data.error).slice(0, 90) }) : null,
      jsx('button', { type: 'button', style: { ...field, border: '1px solid ' + HAIRLINE },
        title: t('Bảng giá là trang công khai, cache 6 giờ; bấm để đọc lại ngay.'),
        onClick: () => queryClient && queryClient.invalidateQueries(CATALOG_KEY), children: t('Đọc lại bảng giá') }),
      subNote ? jsx('span', { style: { ...faint, color: INK_OK }, children: subNote }) : null,
      subErr ? jsx(Err, { source: subErr }) : null
    ] }),
    cat.isError ? jsx(Err, { source: 'models', children: t('Không đọc được bảng model từ vilao.') }) : null,
    jsxs('div', { style: { ...card, padding: 0 }, children: [
      jsxs('div', { style: { ...gap, justifyContent: 'space-between', flexWrap: 'wrap',
          padding: '6px 10px 0' }, children: [
        jsx('div', { style: { ...faint, fontSize: 10 },
          children: t('Mỗi dòng là một offer: cùng một model có nhiều provider bán với giá khác nhau — đó là lý do bảng này dài hơn số model.') }),
        jsxs('div', { style: { ...gap, gap: 6 }, children: [
          jsx(ColsMenu, { cols: MODEL_COLS, hidden, toggle }),
          jsx(ExportButton, { cols, rows, name: 'vilao-catalog',
            hint: t('xuất ') + rows.length + t(' offer đang lọc (toàn bộ, không chỉ trang này)') })
        ] })
      ] }),
      rows.length ? jsx(Grid, { cols: cols.concat([subCol]), rows: slice, sort, onSort: setSort,
        keyOf: m => m.key || (m.provider + '/' + m.id), maxHeight: 620,
        hover: m => jsx(ModelCard, { m }, 'card'),
        empty: t('Không offer nào khớp bộ lọc.') }) : jsx('div', { style: { ...faint, padding: 10 },
        children: cat.isFetching ? t('đang đọc bảng giá…') : t('Không offer nào khớp bộ lọc.') }),
      jsx(Pager, { data: { total: rows.length, page: current, pages, per: MODELS_PER }, onPage: setPage })
    ] })
  ] })
}

function until(iso) {
  if (!iso || String(iso).startsWith('0001')) return null
  const ms = new Date(iso).getTime() - Date.now()
  if (!isFinite(ms) || ms < 0) return t('đã quá hạn')
  const days = Math.floor(ms / 86400000)
  const hrs = Math.floor((ms % 86400000) / 3600000)
  return days > 0 ? days + t(' ngày ') + hrs + 'h' : hrs + 'h'
}

const KEY_STATUS = { valid: 'kstatus.valid', rejected: 'kstatus.rejected', unreachable: 'kstatus.unreachable',
  rate_limited: 'kstatus.rateLimited', unavailable: 'kstatus.unavailable',
  unexpected_response: 'kstatus.unexpected' }

function KeyHealthCard() {
  const found = useKeyHealth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const data = found.data
  const check = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const next = await api('/keys/health?refresh=1')
      queryClient.setQueryData(KEY_HEALTH_KEY, next)
      queryClient.invalidateQueries({ queryKey: OLLAMA_KEY })
    } catch (e) {
      setError(t('Không đọc được trạng thái key. Thử kiểm tra lại khi backend kết nối được.'))
    } finally {
      setBusy(false)
    }
  }
  return jsxs('section', { style: { ...card, display: 'grid', gap: 10 }, 'aria-label': t('Trạng thái key Ollama'),
    'aria-busy': busy || found.isFetching, children: [
      jsxs('div', { style: { ...gap, flexWrap: 'wrap', justifyContent: 'space-between' }, children: [
        jsx('strong', { children: t('Ollama · trạng thái key') }),
        jsx('button', { type: 'button', style: field, disabled: busy || found.isFetching,
          onClick: check, children: busy ? t('Đang kiểm tra key…') : t('Kiểm tra lại key') })
      ] }),
      jsx('div', { style: faint, children: t('Kiểm tra GET /api/balance trên ollama.com, cache 5 phút. ')
        + t('Key bị từ chối không dùng cho bộ đo; lỗi mạng chưa chứng minh key hỏng. Không đổi key gọi model.') }),
      (error || found.isError) ? jsx('div', { role: 'alert', style: { color: INK_CEIL },
        children: error || t('Không đọc được trạng thái key. Backend cần nạp route /keys/health.') }) : null,
      !data && !found.isError ? jsx('div', { role: 'status', style: faint, children: t('Đang kiểm tra key…') }) : null,
      data ? jsx('div', { style: faint, children: num(data.distinct_keys) + t(' key khác nhau · ')
        + (data.keys || []).length + t(' cấu hình home') }) : null,
      data && !(data.keys || []).length ? jsx('div', { style: faint,
        children: t('Chưa cấu hình key Ollama trong các home. Thêm key trong cấu hình Ollama của home cần dùng.') }) : null,
      ...((data || {}).errors || []).map(e => jsx('div', { role: 'alert', style: faint,
        children: e.home + t(': không đọc được cấu hình (') + e.error + ')' }, e.home)),
      ...((data || {}).keys || []).map(k => jsxs('div', { 'data-key-health': k.home + ':' + k.key_id,
        style: { display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'space-between',
          paddingTop: 10, borderTop: '1px solid ' + HAIRLINE }, children: [
          jsxs('div', { style: { flex: '1 1 240px', minWidth: 0 }, children: [
            jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
              jsx('strong', { children: k.home }), jsx('code', { children: k.tail }),
              k.selected ? jsx('span', { style: { ...faint, color: INK_OK }, children: t('Bộ đo đang dùng') }) : null
            ] }),
            jsx('div', { title: (k.sources || []).join('\n'), style: { ...faint, overflowWrap: 'anywhere', marginTop: 4 },
              children: (k.variables || []).join(' · ') })
          ] }),
          jsxs('div', { style: { fontSize: 12 }, children: [
            jsx('span', { style: { fontWeight: 600, color: k.status === 'rejected' ? INK_CEIL
              : k.status === 'valid' ? INK_OK : INK_WARN }, children: t(KEY_STATUS[k.status] || t('Chưa kiểm tra'))
                + (k.http_status ? ' · HTTP ' + k.http_status : '') }),
            jsx('div', { style: { ...faint, marginTop: 4 }, children: k.checked_at
              ? t('Kiểm tra lúc ') + longOf(k.checked_at) : t('Chưa có kết quả') })
          ] })
        ] }, k.home + ':' + k.key_id))
    ] })
}

function KeysTab() {
  const keys = useKeys(true)
  const rows = (keys.data && keys.data.keys) || []
  const keyAccount = (keys.data && keys.data.account_id) || ''
  const [picked, setPicked] = useState('')
  const active = picked || (rows.find(k => k.active) || rows[0] || {}).id || ''
  const detail = useKeyDetail(active, keyAccount)
  const k = (detail.data || {}).key || {}
  const book = ((detail.data || {}).models) || []
  const daily = until(k.daily_next_reset)
  const monthly = until(k.monthly_next_reset)
  const [subBusy, setSubBusy] = useState(false)
  const [subNote, setSubNote] = useState('')
  const [subErr, setSubErr] = useState('')
  const [armed, setArmed] = useState('')
  useEffect(() => { setSubNote(''); setSubErr(''); setArmed('') }, [active])
  const refreshKey = () => {
    if (!queryClient) return
    queryClient.invalidateQueries(DETAIL_KEY)
    queryClient.invalidateQueries(KEYS_KEY)
  }
  /* Subscribing needs the seller's provider_id, which only the offer rows in Bảng giá carry; a typed
   * model id cannot name an offer. Removal is still here because the row already has its subscription id. */
  const removeSub = row => {
    if (!active || !row.subscription_id || subBusy) return
    setSubBusy(true); setSubErr(''); setSubNote('')
    api('/keys/' + encodeURIComponent(active) + '/subscriptions/'
        + encodeURIComponent(row.subscription_id) + '?confirm=true'
        + (keyAccount ? '&account=' + encodeURIComponent(keyAccount) : ''), { method: 'DELETE' })
      .then(() => { setArmed(''); setSubNote(t('sub.removed', { model: row.model })); refreshKey() })
      .catch(e => setSubErr(String((e && e.message) || e).slice(0, 160)))
      .then(() => setSubBusy(false))
  }
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsx(KeyHealthCard, {}, 'key-health'),
    jsx('div', { style: { ...card, padding: '6px 0' }, children: rows.length ? jsx(Grid, { cols: [
      { label: 'key', width: 'minmax(140px, 1fr)', render: x => x.name || x.prefix },
      { label: 'kcol.status', width: '98px', style: x => (x.active ? { color: ACCENT, fontWeight: 600 } : faint),
        render: x => (x.active ? t('đang dùng') : x.revoked_at ? t('đã thu hồi') : t('ngưng')) },
      { label: 'rpm', width: '58px', align: 'right', num: true, render: x => num(x.rpm) },
      { label: 'model', width: '68px', align: 'right', num: true, render: x => num(x.models) },
      { label: 'kcol.total', width: '88px', align: 'right', num: true, render: x => num(x.requests) },
      { label: 'kcol.paidLife', width: '112px', align: 'right', num: true,
        title: x => moneyTip(x.spent), render: x => fmtMoney(x.spent) },
      { label: 'kcol.created', width: '96px', align: 'right', num: true, style: faint,
        render: x => (x.created_at ? String(x.created_at).slice(0, 10) : '—') },
      { label: '', width: '78px', render: x => jsx(Choice, { on: x.id === active, wide: true,
        onClick: () => setPicked(x.id), children: t('chi tiết') }) }
    ], rows, keyOf: x => x.id }) : jsx('div', { style: faint, children: t('Không đọc được danh sách key.') }) }),
    active ? jsxs('div', { style: card, children: [
      jsxs('div', { style: { ...gap, justifyContent: 'space-between', marginBottom: 8 }, children: [
        jsxs('strong', { children: [String(k.name || 'key'), ' ', jsx('span', { style: faint,
          children: String(k.prefix || '') })] }),
        jsx('button', { type: 'button', style: { ...field, border: '1px solid ' + HAIRLINE },
          onClick: () => queryClient && queryClient.invalidateQueries(DETAIL_KEY), children: t('Đọc lại') })
      ] }),
      jsxs('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
        jsx(Stat, { label: t('Ngân sách ngày'), value: k.daily_budget ? fmtMoney(k.daily_budget) : t('không đặt'),
          hint: daily ? t('reset sau ') + daily : t('vilao không trả lời ngày reset') }),
        jsx(Stat, { label: t('Ngân sách tháng'), value: k.monthly_budget ? fmtMoney(k.monthly_budget) : t('không đặt'),
          hint: monthly ? t('reset sau ') + monthly : null }),
        jsx(Stat, { label: t('Lượt của key'), value: num(k.requests) }),
        jsx(Stat, { label: t('Key này đã trả · vilao'), value: fmtMoney(k.spent), tip: moneyTip(k.spent), hint: t('cả đời, theo vilao') })
      ] }),
      jsx('div', { style: { ...faint, marginTop: 8 },
        children: t('vilao trả về ngày reset nhưng không trả về số đã tiêu trong kỳ — hai ô ngân sách là hạn mức, không phải thanh tiến trình.') }),
      jsxs('div', { style: { ...gap, flexWrap: 'wrap', marginTop: 10 }, children: [
        jsx('span', { style: faint, children: t('sub.goModels') }),
        jsx('button', { type: 'button', style: field, onClick: () => $tab.set('models'),
          children: t('sub.openModels') })
      ] }),
      jsx('div', { style: { ...faint, marginTop: 6 }, children: t('sub.hintKeys') }),
      subNote ? jsx('div', { style: { ...faint, color: INK_OK }, children: subNote }, 'sub-note') : null,
      subErr ? jsx(Err, { source: subErr }, 'sub-err') : null,
      jsx('div', { style: { marginTop: 10 }, children: book.length ? jsx(Grid, { cols: [
        { label: 'kcol.models', width: 'minmax(150px, 1fr)', render: m => m.model },
        { label: 'mcol.in', width: '112px', render: m => priceCell(m.in, m.promo_off) },
        { label: 'mcol.out', width: '112px', render: m => priceCell(m.out, m.promo_off) },
        { label: 'mcol.floor', width: '98px', align: 'right', num: true,
          render: m => (m.floor == null ? '—' : fmtMoney(m.floor)) },
        { label: 'kcol.callsMade', width: '72px', align: 'right', num: true, render: m => num(m.requests) },
        { label: 'kcol.paid', width: '98px', align: 'right', num: true,
        title: m => moneyTip(m.spent), render: m => fmtMoney(m.spent) },
        { label: 'token', width: '86px', align: 'right', num: true, render: m => tok(m.tokens) },
        { label: 'health', width: '88px', style: m => (m.health && m.health !== 'healthy' ? { color: INK } : faint),
          render: m => m.health || '—' },
        { label: 'kcol.sub', width: '118px', render: m => m.subscription_id
          ? jsx(Choice, { on: armed === m.subscription_id, wide: true,
              onClick: () => { if (armed === m.subscription_id) removeSub(m); else setArmed(m.subscription_id) },
              children: armed === m.subscription_id ? t('sub.removeConfirm') : t('sub.remove') })
          : jsx('span', { style: faint, children: '—' }) }
      ], rows: book.slice().sort((a, b) => (b.spent || 0) - (a.spent || 0)), keyOf: m => m.model })
        : jsx('div', { style: faint, children: t('Key này không có bảng giá riêng.') }) })
    ] }) : null
  ] })
}

function Topups() {
  const history = useTopups()
  const rows = (history.data && history.data.transactions) || []
  const acct = (history.data || {}).account || {}
  const about = [acct.role ? t('vai ') + acct.role : null,
    acct.created_at ? t('mở ') + String(acct.created_at).slice(0, 10) : null,
    acct.last_activity_at ? t('hoạt động ') + String(acct.last_activity_at).slice(0, 16).replace('T', ' ') : null]
    .filter(Boolean).join(' · ')
  return jsxs('div', { style: card, children: [
    jsxs('div', { style: { ...gap, justifyContent: 'space-between', marginBottom: 6 }, children: [
      jsx('div', { style: faint, children: t('top.history', { total: (history.data || {}).paid_total ? fmtMoney(history.data.paid_total) : '—' }) }),
      acct.username ? jsx('span', { style: faint, title: acct.email || '',
        children: t('tài khoản ') + acct.username + (about ? ' · ' + about : '') }, 'acct') : null
    ] }),
    rows.length ? jsx(Grid, { cols: [
      { label: 'pay.amount', width: '104px', align: 'right', num: true,
        title: x => moneyTip(x.paid || x.expected), render: x => fmtMoney(x.paid || x.expected) },
      { label: 'kcol.status', width: '96px', style: x => (x.status === 'paid' ? { color: ACCENT } : faint),
        render: x => (x.status === 'paid' ? t('đã trả') : x.status === 'pending' ? t('đang chờ') : x.status || '—') },
      { label: 'pay.method', width: '110px', render: x => x.method || '—' },
      { label: 'pay.created', width: '150px', align: 'right', num: true, style: faint,
        render: x => (x.created_at ? String(x.created_at).slice(0, 16).replace('T', ' ') : '—') },
      { label: 'pay.settled', width: '150px', align: 'right', num: true,
        render: x => (x.paid_at ? String(x.paid_at).slice(0, 16).replace('T', ' ') : '—') }
    ], rows, keyOf: x => x.id }) : jsx('div', { style: faint, children: history.isLoading ? t('đang đọc…') : t('Không đọc được lịch sử nạp.') })
  ] })
}

/* Every model Hermes has touched, from the call log rather than from the bill. This is the tab that
 * covers the free tiers: NVIDIA, OpenCode Zen and Kilo never appear in a vilao invoice, so a bill-driven
 * view cannot see them at all, while the log already holds their tokens, delays and error counts.
 *
 * It replaces the old Providers tab, which was the same model rollup restricted to billed dong -- and
 * therefore blank for exactly the providers worth looking at. */
const LOG_WINDOWS = [{ value: '30', label: 'lwin.1m' }, { value: '90', label: 'lwin.3m' },
  { value: '365', label: 'lwin.1y' }]

/* Both Log-tab tables are defined outside the component so the CSV export can use the identical column
 * list the screen does, and so each sort accessor sits next to the render it has to agree with. */
const SESSION_COLS = [
  { label: 'sess.session', width: 'minmax(120px, 1fr)', title: s => String(s.session_id || ''),
    sort: s => String(s.session_id || ''), raw: s => s.session_id, render: s => shortSession(s.session_id) },
  { label: 'home', width: 'minmax(80px, 120px)', style: () => faint, sort: s => String(s.profile || ''),
    raw: s => s.profile || '', render: s => s.profile || '—' },
  { label: 'sess.platform', width: '64px', style: () => faint, sort: s => String(s.platform || ''),
    raw: s => s.platform || '', render: s => s.platform || '—' },
  { label: 'col.calls', width: '62px', align: 'right', num: true, sort: s => Number(s.calls) || 0,
    render: s => num(s.calls) },
  { label: 'model', width: '62px', align: 'right', num: true, sort: s => Number(s.models) || 0,
    render: s => num(s.models) },
  { label: 'token', width: '86px', align: 'right', num: true, sort: s => Number(s.tokens) || 0,
    render: s => tok(s.tokens) },
  { label: 'cache', width: '76px', align: 'right', num: true, sort: s => Number(s.tok_cache) || 0,
    style: s => (Number(s.tokens) && Number(s.tok_cache) / Number(s.tokens) > 0.5 ? { color: ACCENT } : faint),
    render: s => tok(s.tok_cache) },
  { label: 'lmcol.money', width: '112px', align: 'right', num: true, sort: s => moneyOf(s),
    raw: s => Math.round(moneyOf(s)), title: s => moneySplit(s),
    render: s => (moneyOf(s) ? fmtMoney(moneyOf(s)) + (Number(s.usd) ? '*' : '') : '—') },
  { label: 'col.errors', width: '50px', align: 'right', num: true, sort: s => Number(s.errors) || 0,
    style: s => (Number(s.errors) ? { className: HOT } : null), render: s => (s.errors ? num(s.errors) : '—') },
  { label: 'sess.length', width: '76px', align: 'right', num: true, style: () => faint,
    sort: s => (Number(s.last_ts) || 0) - (Number(s.first_ts) || 0), raw: s => spanOf(s.first_ts, s.last_ts),
    title: s => t('từ ') + longOf(s.first_ts) + t(' tới ') + longOf(s.last_ts),
    render: s => spanOf(s.first_ts, s.last_ts) }
]

const LOG_MODEL_COLS = [
  { label: 'model', width: 'minmax(160px, 1fr)', title: m => m.model_key + t(' · bấm để xem từng lượt gọi'),
    sort: m => String(m.model_key || ''), raw: m => m.model_key,
    render: m => jsx('button', {
      type: 'button',
      onClick: () => { $search.set(m.model_key); $mode.set('hermes'); $page.set(1); $tab.set('live') },
      style: { background: 'transparent', border: 'none', padding: 0, margin: 0, font: 'inherit',
        color: 'inherit', cursor: 'pointer', textAlign: 'left', maxWidth: '100%', overflow: 'hidden',
        textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      children: shortModel(m.model_key) }) },
  { label: 'provider', width: 'minmax(110px, 150px)', style: faint, sort: m => String(m.providers || ''),
    raw: m => m.providers || '', render: m => m.providers || '—' },
  { label: 'lmcol.origin', width: '96px', align: 'right', num: true,
    sort: m => String(m.price_origin || ''), raw: m => m.price_origin || '',
    title: m => m.price_origin === 'bill' ? t('tiền thật từ hóa đơn vilao — không ai đè')
      : m.price_origin === 'hermes' ? t('Hermes tự đọc từ metadata của provider')
      : m.price_origin === 'free' ? t('model :free — 0đ theo khuyến mãi, không tra bảng giá')
      : m.price_origin === 'reference' ? t('bảng giá gốc (OpenRouter/models.dev) — tầng thứ ba, làm mới mỗi tuần')
      : t('chưa có nguồn giá cho model này'),
    style: m => ({ ...faint, color: m.price_origin === 'reference' ? INK_WARN
      : m.price_origin === 'bill' ? INK_OK : m.price_origin ? INK : INK_FAINT }),
    render: m => ({ bill: t('hóa đơn'), hermes: 'Hermes', reference: t('tham chiếu'), free: 'free' }[m.price_origin]
      || '—') },
  { label: 'home', width: 'minmax(90px, 130px)', style: faint, sort: m => String(m.profiles || ''),
    raw: m => m.profiles || '', render: m => m.profiles || '—' },
  { label: 'col.calls', width: '66px', align: 'right', num: true, sort: m => Number(m.calls) || 0,
    render: m => num(m.calls) },
  { label: 'token', width: '86px', align: 'right', num: true, sort: m => Number(m.tokens) || 0,
    render: m => tok(m.tokens) },
  { label: 'cache', width: '78px', align: 'right', num: true, sort: m => Number(m.tok_cache) || 0,
    style: m => (Number(m.tokens) && Number(m.tok_cache) / Number(m.tokens) > 0.5 ? { color: ACCENT } : faint),
    render: m => tok(m.tok_cache) },
  { label: 'lmcol.money', width: '118px', align: 'right', num: true,
    sort: m => moneyOf(m), raw: m => Math.round(moneyOf(m)),
    title: m => moneySplit(m) + (Number(m.usd) ? ' *' : ''),
    render: m => fmtMoney(moneyOf(m)) + (Number(m.usd) ? '*' : '') },
  { label: 'col.errors', width: '50px', align: 'right', num: true, sort: m => Number(m.errors) || 0,
    style: m => (Number(m.errors) ? { className: HOT } : null), render: m => (m.errors ? num(m.errors) : '—') },
  { label: 'lmcol.avg', width: '68px', align: 'right', num: true, sort: m => Number(m.avg_ms) || 0,
    raw: m => (m.avg_ms ? Math.round(m.avg_ms) : ''), render: m => (m.avg_ms ? Math.round(m.avg_ms) + 'ms' : '—') },
  { label: 'mycol.days', width: '74px', align: 'right', num: true, sort: m => Number(m.days) || 0,
    render: m => num(m.days) },
  { label: 'mycol.last', width: '132px', align: 'right', num: true, style: faint, sort: m => Number(m.last_ts) || 0,
    raw: m => (m.last_ts ? longOf(m.last_ts) : ''), render: m => (m.last_ts ? longOf(m.last_ts) : '—') }
]

function LogTab() {
  const win = useWin()
  const profile = useValue($profile)
  const log = useLog(win)
  const sessions = useSessions(win)
  const daily = useSummary(win, 'hook')
  const homes = useProfiles()
  const models = (log.data && log.data.models) || []
  const byDate = ((daily.data || {}).summary || {}).days_by_date || []
  const homeList = useMemo(() => homeOptions((homes.data && homes.data.profiles) || []), [homes.data])
  const byProfile = useMemo(() => {
    const acc = new Map()
    for (const m of models) {
      for (const h of String(m.profiles || '').split(',')) {
        if (!h) continue
        acc.set(h, (acc.get(h) || 0) + Number(m.calls || 0))
      }
    }
    return Array.from(acc, ([profile, calls]) => ({ profile, calls })).sort((a, b) => b.calls - a.calls)
  }, [models])
  const [sessSort, setSessSort] = useState({ label: 'lmcol.money', dir: -1 })
  const [modelSort, setModelSort] = useState({ label: 'col.calls', dir: -1 })
  const sessionRows = useMemo(
    () => sortRows((sessions.data && sessions.data.sessions) || [], SESSION_COLS, sessSort),
    [sessions.data, sessSort])
  const modelRows = useMemo(() => sortRows(models, LOG_MODEL_COLS, modelSort), [models, modelSort])
  const totals = models.reduce((a, m) => {
    a.calls += Number(m.calls) || 0
    a.tokens += Number(m.tokens) || 0
    a.bill += Number(m.dong) || 0
    a.est += spendParts(m).est
    a.errors += Number(m.errors) || 0
    return a
  }, { calls: 0, tokens: 0, bill: 0, est: 0, errors: 0 })
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
      jsx(RangePicker, { value: win, onChange: v => $win.set(v) }),
      jsx(Pick, { label: 'home', value: profile, width: 210, options: homeList,
        onChange: v => $profile.set(v) }),
      jsx('span', { style: faint, children: t('log.source') })
    ] }),
    log.data && log.data.previous ? jsxs('div', { style: { ...faint, ...gap, flexWrap: 'wrap' },
      children: [
        jsx('span', { children: t('so kỳ trước cùng độ dài · ') + rangeLabel(win) + ':' }),
        jsx('span', { children: [t('lượt '), jsx(Delta, { now: totals.calls, before: log.data.previous.calls, what: t('lượt') })] }),
        jsx('span', { children: [t('tiền · vilao + ước tính '), jsx(Delta, {
          now: Math.round(totals.bill + totals.est),
          before: Math.round((Number(log.data.previous.dong) || 0) + (Number(log.data.previous.usd_estimated) || 0) * rate()),
          what: t('tiền · vilao + ước tính') })] })
      ] }, 'delta') : null,
    jsx('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
      jsx(Stat, { label: t('log.calls'), value: num(totals.calls) }, 'a'),
      jsx(Stat, { label: 'Token', value: tok(totals.tokens) }, 'b'),
      jsx(Stat, { label: t('log.models'), value: num(models.length) }, 'c'),
      jsx(Stat, { label: t('Tiền · vilao + ước tính'), value: fmtMoney(totals.bill + totals.est),
        tip: t('hóa đơn ') + fmtMoney(totals.bill) + t(' · ước tính ') + fmtMoney(totals.est),
        hint: totals.est > 0 ? t('ước tính được tính như tiền đã tiêu') : t('log.billedHint') }, 'd'),
      jsx(Stat, { label: t('log.errors'), value: num(totals.errors) }, 'e')
    ] }),
    jsx('div', { style: card, children: jsxs('div', { children: [
      jsx('div', { style: { ...faint, marginBottom: 6 },
        children: t('log.chart', { window: rangeLabel(win) }) }),
      byDate.length ? jsx(Lines, { rows: byDate, series: [
        { key: 'tokens', label: 'token', format: tok },
        { key: 'calls', label: t('lượt gọi'), format: num, color: 'var(--ui-success, #3fb27f)' },
        { key: 'tok_cache_read', label: t('token đọc từ cache'), format: tok, color: 'var(--ui-warning, #d9a13b)' }
      ] }) : jsx('div', { style: faint, children: t('Chưa có ngày nào trong cửa sổ này.') })
    ] }) }),
    byProfile.length ? jsx('div', { style: card, children: jsxs('div', { children: [
      jsx('div', { style: { ...faint, marginBottom: 6 }, children: t('Lượt gọi chia theo home') }),
      jsx(Bars, { rows: byProfile, valueKey: 'calls', labelKey: 'profile', format: num })
    ] }) }) : null,
    /* Sessions, because the question when the wallet drops is "what did that run do", and a per-call log
     * of 100-row pages cannot answer it. Cache share is shown next to the tokens: it is what makes a long
     * conversation cheap or expensive. */
    (sessions.data && sessions.data.sessions) ? jsxs('div', { style: { ...card, padding: '6px 0' }, children: [
      jsx('div', { style: { ...gap, justifyContent: 'flex-end', padding: '0 10px' },
        children: jsx(ExportButton, { cols: SESSION_COLS, rows: sessionRows, name: 'log-sessions' }) }),
      sessionRows.length ? jsx(Grid, { cols: SESSION_COLS, rows: sessionRows,
        keyOf: s => String(s.session_id), sort: sessSort, onSort: setSessSort, maxHeight: 420 })
        : jsx('div', { style: { ...faint, padding: 10 }, children: t('Chưa có phiên nào trong cửa sổ này.') }) ] }) : null,
    models.length ? jsxs('div', { style: { ...card, padding: '6px 0' }, children: [
      jsx('div', { style: { ...gap, justifyContent: 'flex-end', padding: '0 10px' },
        children: jsx(ExportButton, { cols: LOG_MODEL_COLS, rows: modelRows, name: 'log-models' }) }),
      jsx(Grid, { cols: LOG_MODEL_COLS, rows: modelRows, keyOf: m => m.model_key,
        sort: modelSort, onSort: setModelSort, maxHeight: 480 }) ] })
      : jsx(Empty, { children: t('Chưa có model nào trong log ở cửa sổ này.') })
  ] })
}

/* Hermes' own counters, read from every profile's state.db and skills/.usage.json.
 *
 * The call ledger is one instrument, not the truth: it only holds calls a turn hook fired for, so
 * sessions, cron runs, sub-agent turns and all background work (compression, vision, titling, review)
 * are simply absent from it. These cards show the same numbers the app's own Usage panel computes,
 * merged across the five homes, and the last card prints BOTH readings side by side so the gap stays
 * visible instead of being quietly reconciled by whoever is looking.
 *
 * The payload carries its own age and cost: the backend caches for two minutes because the per-tool
 * scan over a 490 MB store measures half a second, and a card that is 100 s old has to say so. */
const ACTIVITY_KEY = ['usage', 'activity']

function useActivity(win) {
  const w = winQuery(win)
  return useQuery({
    queryKey: [...ACTIVITY_KEY, w.since || 'd' + w.days, w.until || ''],
    queryFn: () => api('/activity?' + q(w)),
    refetchInterval: POLL_MS,
    staleTime: 60000
  })
}

const SKILL_COLS = [
  { label: 'skill', width: 'minmax(180px, 2fr)', sort: s => String(s.skill || ''), raw: s => s.skill,
    title: s => 'home: ' + ((s.homes || []).join(', ') || '—'), render: s => s.skill },
  { label: 'skill.use', width: '66px', align: 'right', num: true, sort: s => Number(s.use) || 0,
    render: s => (Number(s.use) ? num(s.use) : '—') },
  { label: 'skill.view', width: '60px', align: 'right', num: true, style: () => faint, sort: s => Number(s.view) || 0,
    render: s => (Number(s.view) ? num(s.view) : '—') },
  { label: 'skill.patch', width: '56px', align: 'right', num: true, style: () => faint, sort: s => Number(s.patch) || 0,
    render: s => (Number(s.patch) ? num(s.patch) : '—') },
  { label: 'skill.last', width: '92px', align: 'right', num: true, style: () => faint,
    sort: s => String(s.last_used_at || ''), raw: s => String(s.last_used_at || '').slice(0, 10),
    title: s => String(s.last_used_at || t('chưa dùng')), render: s => String(s.last_used_at || '').slice(0, 10) || '—' },
  { label: 'home', width: 'minmax(90px, 1fr)', style: () => faint, sort: s => (s.homes || []).length,
    raw: s => (s.homes || []).join(' '), render: s => (s.homes || []).join(' ') || '—' }
]

function ActivityTab() {
  const win = useWin()
  const act = useActivity(win)
  const data = act.data
  const totals = (data && data.totals) || null
  const byDay = (data && data.by_day) || []
  const sources = (data && data.sources) || []
  const aux = (data && data.aux) || { rows: [] }
  const tools = (data && data.tools) || { rows: [] }
  const skills = (data && data.skills) || { rows: [] }
  const errors = (data && data.errors) || []
  const [skillSort, setSkillSort] = useState({ label: 'skill.use', dir: -1 })
  const skillRows = useMemo(() => sortRows(skills.rows || [], SKILL_COLS, skillSort), [skills.rows, skillSort])
  if (act.isError) {
    /* A failed read must never look like a slow read. The most common failure for this tab in particular
     * is a backend that started before the route existed: the renderer reloads with the app, the Python
     * plugin host does not, so /activity is simply absent until the dashboard process restarts. */
    const why = String(act.error || '')
    const stale = /404|not found|no such route/i.test(why)
    return jsx(Err, { source: why.slice(0, 160),
      children: stale
        ? t('Backend đang chạy chưa có route /activity — plugin Python chỉ nạp lại khi tiến trình dashboard ') +
          t('khởi động lại (đóng/mở ứng dụng không đủ).')
        : t('Không đọc được state.db của các home.') })
  }
  if (!data) {
    return jsx(Empty, { children: t('Đang đọc state.db của các home…') })
  }
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
      jsx(RangePicker, { value: win, onChange: v => $win.set(v) }),
      jsx('span', { style: faint,
        children: t('nguồn: state.db + skills/.usage.json của ') + ((data.homes || []).length) +
          t(' home · cùng số với tab Usage của ứng dụng Hermes') }),
      jsx('span', { style: faint,
        title: t('Route đọc lại toàn bộ mỗi 2 phút; ') + data.ms + t(' ms cho lần đọc vừa rồi.'),
        children: t('cập nhật ') + num(Math.round(Number(data.age_s) || 0)) + t('s trước') }, 'age'),
      data.previous_reason === 'day-buckets' ? jsx('span', { style: faint,
        title: t('state.db giữ số theo ngày nên không cắt được một kỳ trước cùng độ dài.'),
        children: t('không có delta: nguồn chỉ có bucket ngày') }, 'nodelta') : null
    ] }),
    errors.length ? jsx(Err, { source: errors.map(e => e.home + ': ' + e.error).join(' | ').slice(0, 160),
      children: t('Vài home không đọc được — số liệu dưới chỉ tính phần còn lại.') }) : null,
    jsx('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
      jsx(Stat, { label: t('Phiên'), value: num(totals && totals.sessions),
        hint: t('mọi phiên Hermes ghi lại, không chỉ phiên có lượt gọi trong ledger') }, 'a'),
      jsx(Stat, { label: t('Lượt API'), value: num(totals && totals.api_calls) }, 'b'),
      jsx(Stat, { label: t('Token vào/ra'), value: tok(totals && totals.tok_in) + ' / ' + tok(totals && totals.tok_out) }, 'c'),
      jsx(Stat, { label: t('Tool đã gọi'), value: num(tools.rows.reduce((a, r) => a + (Number(r.calls) || 0), 0)),
        hint: t('theo cửa sổ ngày') }, 'd'),
      jsx(Stat, { label: t('Skill đã dùng'), value: num(skills.distinct || 0),
        hint: t('số liệu tích lũy, không theo cửa sổ ngày') }, 'e'),
      jsx(Stat, { label: t('Việc nền'), value: tok(aux.tokens) + t(' token'),
        hint: t('nén ngữ cảnh, vision, đặt tên, review — ledger không thấy những lượt này') }, 'f')
    ] }),
    jsx('div', { style: card, children: jsxs('div', { children: [
      jsx('div', { style: { ...faint, marginBottom: 6 },
        children: t('Mỗi ngày · ') + rangeLabel(win) + t(' (đếm theo phiên, không theo tiền)') }),
      byDay.length ? jsx(Lines, { rows: byDay, series: [
        { key: 'tokens', label: 'token', format: tok },
        { key: 'api_calls', label: t('lượt API'), format: num, color: 'var(--ui-success, #3fb27f)' },
        { key: 'sessions', label: t('phiên'), format: num, color: 'var(--ui-warning, #d9a13b)' }
      ] }) : jsx('div', { style: faint, children: t('Chưa có phiên nào trong cửa sổ này.') })
    ] }) }),
    sources.length ? jsx('div', { style: card, children: jsxs('div', { children: [
      jsx('div', { style: { ...faint, marginBottom: 6 },
        title: t('source là cột Hermes ghi lại phiên được mở từ đâu.'), children: t('Phiên đến từ đâu') }),
      jsx(Bars, { rows: sources, valueKey: 'sessions', labelKey: 'source', format: num })
    ] }) }) : null,
    aux.rows.length ? jsx('div', { style: card, children: jsxs('div', { children: [
      jsx('div', { style: { ...faint, marginBottom: 6 },
        title: t('session_model_usage là bảng Hermes ghi mọi lượt gọi phụ; lượt chính của phiên nằm ở bảng ') +
          t('sessions nên không bị tính hai lần ở đây.'),
        children: t('Việc nền đốt token (theo cửa sổ ') + rangeLabel(win) + ')' }),
      jsx(Bars, { rows: aux.rows, valueKey: 'tokens', labelKey: 'task', format: tok })
    ] }) }) : null,
    tools.rows.length ? jsx('div', { style: card, children: jsxs('div', { children: [
      jsx('div', { style: { ...faint, marginBottom: 6 },
        children: t('Tool được gọi nhiều nhất · ') + rangeLabel(win) }),
      jsx(Bars, { rows: tools.rows.slice(0, 12), valueKey: 'calls', labelKey: 'tool', format: num })
    ] }) }) : null,
    skillRows.length ? jsxs('div', { style: { ...card, padding: '6px 0' }, children: [
      jsxs('div', { style: { ...gap, justifyContent: 'space-between', padding: '0 10px' }, children: [
        jsx('span', { style: faint,
          children: t('Skill đã dùng · tích lũy từ trước tới nay, gộp từ .usage.json của cả ') +
            ((data.homes || []).length) + t(' home') }),
        jsx(ExportButton, { cols: SKILL_COLS, rows: skillRows, name: 'activity-skills' })
      ] }),
      jsx(Grid, { cols: SKILL_COLS, rows: skillRows, keyOf: s => String(s.skill), sort: skillSort,
        onSort: setSkillSort, maxHeight: 420 }) ] }) : null,
    /* The two instruments, side by side, with their denominators. They disagree by design -- one counts
     * every API call Hermes recorded, the other only the calls this plugin's hook saw -- and a reader who
     * sees both numbers stops asking which one is "the" number. */
    jsx('div', { style: card, children: jsxs('div', { children: [
      jsx('div', { style: { ...faint, marginBottom: 6 }, children: t('Hai cách đếm, cùng cửa sổ ') + rangeLabel(win) }),
      jsxs('div', { style: { display: 'grid', gap: 4, fontSize: 12 }, children: [
        jsxs('div', { children: [t('state.db (Hermes đếm mọi lượt API): '),
          jsx('b', { children: num(totals && totals.api_calls) + t(' lượt · ') + tok(totals && totals.tokens) +
            t(' token') })] }),
        jsxs('div', { children: [t('ledger của plugin (chỉ lượt hook bắt được): '),
          jsx('b', { children: num((data.ledger || {}).rows || 0) + t(' dòng · ') +
            tok((data.ledger || {}).tokens || 0) + t(' token') })] }),
        jsx('div', { style: faint,
          children: t('Khoảng chênh là những lượt nằm ngoài tầm hook: việc nền, phiên của home chưa bật ') +
            t('plugin, cron và sub-agent. Tab này hiển thị cả hai thay vì tự hoà giải chúng.') })
      ] }) ] }) })
  ] })
}

/* Keyboard, because this page is a browser over tens of thousands of rows and the mouse is the slowest
 * way to move through them: [ ] page, / focus the filter of the tab you are on, Esc close the open row,
 * 1-7 jump between tabs. No modifier is hijacked, and every key is inert while a field has focus --
 * typing "/" into a filter must stay a slash. */
function useHotkeys(tab) {
  useEffect(() => {
    const onKey = e => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
      if (e.key === 'Escape') {
        if (typing) { el.blur(); return }
        $openRow.set(null)
        return
      }
      if (typing) return
      if (e.key === '[' || e.key === ']') {
        if (PAGER.go) { e.preventDefault(); PAGER.go(e.key === ']' ? 1 : -1) }
        return
      }
      if (e.key === '/') {
        const box = document.querySelector('[data-usage-search]')
        if (box) { e.preventDefault(); box.focus(); if (box.select) box.select() }
        return
      }
      const n = Number(e.key)
      if (Number.isInteger(n) && n >= 1 && n <= TABS.length && TABS[n - 1] !== tab) $tab.set(TABS[n - 1])
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [tab])
}

/* ---------- Cài đặt ---------- */

/* Năm ô trần, đúng năm key mà settings.py dựng lại từ whitelist. `rpm`/`rph` đếm lượt,
 * `tpm`/`tph`/`tpd` đếm token; 0 nghĩa là không có trần, nên ô trống là ô đã tắt. */
const CEILING_FIELDS = [['rpm', 'RPM', 'ceil.rpm'], ['rph', 'RPH', 'ceil.rph'],
  ['tpm', 'TPM', 'ceil.tpm'], ['tph', 'TPH', 'ceil.tph'], ['tpd', 'TPD', 'ceil.tpd']]

/* Only the boxes actually touched go into the patch: the backend merges ceiling-by-ceiling, so posting the
 * other three as their displayed defaults would re-write them from a read that may be five minutes stale.
 * A non-number becomes 0 -- which the backend also reads as "no ceiling" -- rather than a string the JSON
 * file would then carry forever. */
const ceilingsDraft = typed => {
  const out = {}
  for (const f of CEILING_FIELDS) if (typed && f[0] in typed) out[f[0]] = Number(typed[f[0]]) || 0
  return out
}

/* A ceiling only means something if a real call line can be matched to it, so the list comes from this
 * home's own config.yaml (`/providers` → `config`) and the user picks from it. Free text here would let
 * someone invent `vilao-ai-9`, and tab Hạn mức would then print 0/60 for a provider that never answers.
 * The id and the host are both printed because three vilao accounts share one host: a list of names would
 * be one question ("which one?") and the page would answer it with a guess. */
const providerOptions = (config, observed, saved) => {
  const out = (config || []).map(c => ({
    value: c.provider_id, label: (c.name || c.provider_id) + ' · ' + c.provider_id,
    meta: c.host || t('không có host'), title: c.base_url || t('(config.yaml không có base_url)')
  }))
  const have = new Set(out.map(o => o.value))
  /* A native provider is never in config.yaml; listing what the store has actually called is what makes it
   * selectable without typing. Saved ceiling-only providers follow so a quiet one stays reachable. */
  for (const p of observed || []) {
    const pid = String(p.provider_id || '')
    if (!pid || have.has(pid)) continue
    out.push({ value: pid, label: p.label || pid, meta: t('native · đo được'), title: pid })
    have.add(pid)
  }
  for (const [pid, row] of Object.entries(saved || {})) {
    if (have.has(pid)) continue
    out.push({ value: pid, label: (row && row.label) || pid, meta: t('đã lưu trần'), title: pid })
    have.add(pid)
  }
  return out
}

function ProviderCard({ found, quota }) {
  const config = (found.data || {}).config || []
  const saved = (found.data || {}).providers || {}
  const home = (found.data || {}).home || ''
  const observed = ((quota || {}).data || {}).providers || []
  const [sel, setSel] = useState('')
  const [typedId, setTypedId] = useState('')
  const [customId, setCustomId] = useState('')
  const [addErr, setAddErr] = useState('')
  const [draft, setDraft] = useState(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const options = providerOptions(config, observed, saved)
  if (customId && !options.some(o => o.value === customId)) {
    options.push({ value: customId, label: customId, meta: t('tự nhập'), title: customId })
  }
  const id = sel || customId || (options[0] || {}).value || ''
  const cfgRow = config.filter(c => c.provider_id === id)[0] || {}
  const row = saved[id] || {}
  const cells = row.ceilings || {}
  const typed = draft && draft.id === id ? draft.values : null
  const shown = k => (typed && k in typed) ? typed[k] : (cells[k] === undefined ? '' : String(cells[k]))
  const commit = patch => {
    if (!id) return
    setBusy(true)
    setErr('')
    Promise.resolve(saveProviders({ [id]: patch }))
      .then(() => { setBusy(false); setDraft(null) },
        ex => { setBusy(false); setDraft(null); setErr(String((ex && ex.message) || ex).slice(0, 160)) })
  }
  const flush = () => {
    if (!typed) return
    const ceilings = ceilingsDraft(typed)
    setDraft(null)
    if (Object.keys(ceilings).length) commit({ ceilings })
  }
  const savedIds = Object.keys(saved)
  const chooseTyped = () => {
    const pid = typedId.trim()
    if (!/^[A-Za-z0-9._:-]{1,40}$/.test(pid)) {
      setAddErr(t('provider id chỉ gồm chữ, số và . _ : - (tối đa 40 ký tự)'))
      return
    }
    setAddErr(''); setSel(pid); setCustomId(pid); setTypedId(''); setDraft(null)
  }
  return jsxs('div', { style: card, children: [
    jsx('div', { style: { ...faint, fontSize: 12 }, children: t('prov.title') }, 'h'),
    options.length ? jsxs('div', { style: { display: 'grid', gap: 8, marginTop: 8 }, children: [
      jsx(Pick, { label: 'provider', value: id, options,
        onChange: v => { setSel(v); setCustomId(v === customId ? v : ''); setDraft(null) }, width: 340 }, 'pick'),
      jsxs('div', { style: { ...faint, fontSize: 11 }, children: [
        String(cfgRow.base_url || ''),
        cfgRow.model_count ? t(' · ') + cfgRow.model_count + t(' model trong config.yaml') : '',
        row.base_url ? t(' · đã lưu vào providers.json') : '',
        !cfgRow.provider_id ? t(' · không khai báo trong config.yaml — đo theo tên provider trong log') : ''
      ] }, 'url'),
      jsxs('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' },
        children: CEILING_FIELDS.map(f => jsxs('label', { style: { display: 'grid', gap: 3 }, children: [
          jsx('span', { style: { ...faint, fontSize: 11 }, children: f[1] + ' · ' + t(f[2]) }),
          jsx('input', { style: { ...field, width: 132 }, inputMode: 'numeric', value: shown(f[0]),
            placeholder: t('0 = không trần'),
            title: t('Trần tự nhập, dùng khi nhà cung cấp không công bố hạn mức. Để trống hoặc 0 là tắt.'),
            onChange: e => setDraft({ id, values: { ...(typed || {}), [f[0]]: e.target.value } }),
            onBlur: flush,
            onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); flush() } } })
        ] }, f[0])) }),
      jsxs('div', { style: { ...gap, flexWrap: 'wrap', marginTop: 4, alignItems: 'center' }, children: [
        jsx(Pick, { label: t('reset.mode'), value: row.reset_mode || 'clock', width: 200,
          options: [{ value: 'rolling', label: 'reset.rolling' }, { value: 'window', label: 'reset.window' },
            { value: 'clock', label: 'reset.clock' }],
          onChange: v => commit({ reset_mode: v }) }),
        (row.reset_mode || 'clock') === 'clock'
          ? jsx(Pick, { label: t('reset.dayHour'), value: String(row.reset_hour || 0), width: 130,
            options: Array.from({ length: 24 }, (_, h) => ({
              value: String(h), label: String(h).padStart(2, '0') + ':00' })),
            onChange: v => commit({ reset_hour: Number(v) }) })
          : null,
        jsx('span', { style: { ...faint, fontSize: 11 }, children: t('reset.note') })
      ] }),
      jsxs('div', { style: { ...faint, fontSize: 11 }, children: [
        t('provider khả dụng: ') + options.length,
        t(' · config.yaml: ') + config.length,
        t(' · đã lưu trần cho ') + savedIds.length
      ] }, 'count'),
      jsxs('label', { style: { ...gap, fontSize: 12, cursor: 'pointer', color: INK }, children: [
        jsx('input', { type: 'checkbox', checked: row.enabled !== false,
          'data-provider-enabled': id,
          onChange: e => commit({ enabled: e.target.checked }) }),
        t('prov.enabled')
      ] }, 'en'),
      busy ? jsx('div', { style: faint, children: t('đang lưu…') }, 'busy') : null,
      err ? jsx(Err, { source: err }, 'err') : null
    ] }) : jsx('div', { style: { ...faint, marginTop: 8 },
      children: t('prov.none') }, 'none'),
    /* Track any provider, including the native ones config.yaml never declares: the id is the value the
     * call log carries, so a typed id starts measuring as soon as that provider has traffic. */
    jsxs('div', { style: { ...gap, flexWrap: 'wrap', marginTop: 8 }, children: [
      jsx('input', { style: { ...field, minWidth: 260, cursor: 'text' }, value: typedId,
        placeholder: t('thêm provider id (vd openai, anthropic, nvidia)'),
        'data-provider-id': 'add',
        onChange: e => { setTypedId(e.target.value); setAddErr('') },
        onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); chooseTyped() } } }),
      jsx('button', { type: 'button', style: field, disabled: !typedId.trim(), onClick: chooseTyped,
        children: t('Dùng id này') })
    ] }),
    addErr ? jsx(Err, { source: addErr }, 'add-err') : null,
    savedIds.length ? jsxs('div', { style: { display: 'grid', gap: 3, marginTop: 8 }, children: [
      jsx('div', { style: { ...faint, fontSize: 11 },
        children: t('Đang theo dõi ') + savedIds.length + t(' provider') }),
      ...savedIds.map(pid => jsxs('div', { style: { ...gap, gap: 8, fontSize: 11, flexWrap: 'wrap' }, children: [
        jsx('button', { type: 'button',
          style: { ...field, padding: '1px 8px', ...(pid === id ? { borderColor: ACCENT, color: ACCENT } : {}) },
          onClick: () => { setSel(pid); setCustomId(''); setDraft(null) },
          children: (saved[pid] && saved[pid].label && saved[pid].label !== pid)
            ? saved[pid].label + ' · ' + pid : pid }, 'pick'),
        jsx('span', { style: faint, children: CEILING_FIELDS.map(f =>
          f[1] + ' ' + num((saved[pid].ceilings || {})[f[0]] || 0)).join(' · ') }),
        jsx('span', { style: faint, children: saved[pid].enabled === false ? t('đã tắt') : t('đang bật') })
      ] }, pid))
    ] }) : null,
    jsx('div', { style: { ...faint, marginTop: 8 }, children: t('Lưu vào ') + home
      + t('/plugin-data/resetwatch/providers.json — per-home, nên hai home cùng dùng một host vẫn có hai trần ')
      + t('riêng. Trần per-key nằm ở tab Hạn mức.') })
  ] })
}

/* One panel writes the one file both surfaces read. Currency lives on the backend rather than in this
 * window's localStorage for exactly one reason: the status bar is a different process's UI, and a setting
 * that lives per-surface is two answers to one question. Each control POSTs on change and paints from the
 * reply -- no "save" button to forget, no optimistic copy that can disagree with the file. */

/* Bảng giá gốc là dữ liệu công khai tải về mỗi tuần; thẻ này nói bảng cũ tới mức nào và cho phép chạy lại
 * hai việc một cách có chủ đích: tải mới (mạng) và định giá lại (chỉ ghi vào dòng chưa có giá). */
function PricingCard() {
  const found = useQuery({ queryKey: ['usage', 'pricing'], queryFn: () => api('/pricing'),
    refetchInterval: POLL_MS, staleTime: POLL_MS })
  const [busy, setBusy] = useState('')
  const [said, setSaid] = useState('')
  const [err, setErr] = useState('')
  const data = found.data || {}
  const run = async (what, path, method) => {
    setBusy(what)
    setErr('')
    setSaid('')
    try {
      const got = await api(path, { method })
      if (what === 'reprice') {
        const r = got.reprice || {}
        setSaid(t('đổi ') + num(r.changed) + t(' dòng · giữ giá Hermes cho ') + num(r.hermes)
          + t(' model · không khớp ') + num(r.unmatched))
      } else {
        setSaid(got.stale
          ? t('nguồn đang lỗi — vẫn dùng bảng cũ (') + ((got.errors && Object.keys(got.errors)) || []).join(', ') + ')'
          : t('đã tải ') + num(got.rows) + t(' dòng giá'))
      }
      queryClient.invalidateQueries(['usage', 'pricing'])
      queryClient.invalidateQueries(LOG_KEY)
    } catch (e) {
      setErr(t('Không chạy được: ') + String((e && e.message) || e).slice(0, 120))
    } finally {
      setBusy('')
    }
  }
  return jsxs('div', { style: card, children: [
    jsx('div', { style: { ...faint, fontSize: 12 }, children: t('price.title') }, 'h'),
    jsx('div', { style: { ...faint, marginTop: 6 },
      children: data.fetched_at
        ? t('tải lúc ') + longOf(data.fetched_at) + ' · ' + num(data.rows) + t(' dòng · nguồn ')
          + ((data.sources || []).join(', ') || '—') + (data.stale ? t(' · ĐÃ CŨ') : '')
        : t('price.none') }),
    jsxs('div', { style: { ...gap, flexWrap: 'wrap', marginTop: 8 }, children: [
      jsx('button', { type: 'button', style: field, disabled: !!busy,
        onClick: () => run('refresh', '/pricing?refresh=1'),
        children: busy === 'refresh' ? '…' : t('price.load') }),
      jsx('button', { type: 'button', style: field, disabled: !!busy,
        title: t('Chỉ điền giá cho lượt gọi chưa có hóa đơn và chưa có giá Hermes; chạy lại không đổi gì.'),
        onClick: () => run('reprice', '/pricing/reprice', 'POST'),
        children: busy === 'reprice' ? '…' : t('price.reprice') }),
      jsx('button', { type: 'button', style: { ...field, border: '1px solid ' + HAIRLINE },
        onClick: () => $tab.set('matches'), children: t('price.matchesLink') })
    ] }),
    said ? jsx('div', { style: { ...faint, marginTop: 6 }, children: said }) : null,
    err ? jsx('div', { role: 'alert', style: { color: INK_CEIL, marginTop: 6 }, children: err }) : null,
    (data.unmatched || []).length ? jsx('div', { style: { ...faint, marginTop: 6 },
      children: t('price.unmatched', { list: data.unmatched.slice(0, 6).join(' · ') })
        + (data.unmatched.length > 6 ? ' …' : '') }) : null
  ] })
}

/* ---------- đối chiếu giá (tầng 3) ---------- */

const MATCH_KEY = ['usage', 'pricing-matches']
const MATCH_FILTERS = [
  { value: '', label: 'pm.f.all' },
  { value: 'unmatched', label: 'pm.f.unmatched' },
  { value: 'reference', label: 'pm.f.applied' },
  { value: 'shadow', label: 'pm.f.shadow' },
  { value: 'free', label: 'pm.f.free' }
]
const MATCH_STATE = {
  bill: 'pm.s.bill', hermes: 'pm.s.hermes', reference: 'pm.s.reference',
  free: 'pm.s.free', ready: 'pm.s.ready', unmatched: 'pm.s.unmatched'
}
const matchInk = state => (state === 'unmatched' ? INK_CEIL
  : state === 'reference' || state === 'free' ? INK_OK : INK_FAINT)

function usePricingMatches() {
  return useQuery({
    queryKey: MATCH_KEY,
    queryFn: () => api('/pricing/matches'),
    refetchInterval: POLL_MS,
    staleTime: 60000
  })
}

const MATCH_COLS = [
  { label: 'pmcol.home', width: 'minmax(104px, 0.7fr)', sort: m => String(m.profile || ''),
    raw: m => m.profile || '',
    title: m => (m.profile ? t('home: ') + m.profile : t('opt.billNoHome'))
      + (m.accounts ? t(' · tài khoản ') + m.accounts : ''),
    style: () => faint,
    render: m => (m.profile || t('opt.billNoHome')) },
  { label: 'pmcol.provider', width: 'minmax(96px, 0.8fr)', sort: m => String(m.provider || ''),
    raw: m => m.provider || '', title: m => m.provider || '—',
    render: m => m.provider || '—' },
  { label: 'model', width: 'minmax(160px, 1.3fr)',
    title: m => m.model + (m.alias ? t('pm.viaAlias') : ''),
    sort: m => String(m.model || ''), raw: m => m.model, render: m => shortModel(m.model) },
  { label: 'pmcol.state', width: '128px', sort: m => String(m.state || ''),
    style: m => ({ color: matchInk(m.state) }),
    render: m => t(MATCH_STATE[m.state] || 'pm.s.unmatched') },
  { label: 'pmcol.canonical', width: 'minmax(160px, 1.3fr)', sort: m => String(m.canonical_id || ''),
    raw: m => m.canonical_id || '',
    title: m => (m.alias ? t('pm.aliasTitle', { alias: m.alias }) : (m.canonical_id || t('pm.unknown'))),
    render: m => (m.canonical_id ? m.canonical_id + (m.alias ? ' ⇢' : '') : '—') },
  { label: 'pmcol.source', width: '94px', sort: m => String(m.source || ''), raw: m => m.source || '',
    render: m => m.source || '—' },
  { label: 'pmcol.in', width: '104px', align: 'right', num: true,
    sort: m => (m.input_per_1m_usd == null ? -1 : Number(m.input_per_1m_usd)),
    title: m => (m.input_per_1m_usd == null ? t('pm.noPrice')
      : t('pm.usdPerM', { v: Number(m.input_per_1m_usd).toFixed(4) })),
    render: m => (m.input_per_1m_usd == null ? '—' : est(m.input_per_1m_usd)) },
  { label: 'pmcol.out', width: '104px', align: 'right', num: true,
    sort: m => (m.output_per_1m_usd == null ? -1 : Number(m.output_per_1m_usd)),
    title: m => (m.output_per_1m_usd == null ? t('pm.noPrice')
      : t('pm.usdPerM', { v: Number(m.output_per_1m_usd).toFixed(4) })),
    render: m => (m.output_per_1m_usd == null ? '—' : est(m.output_per_1m_usd)) },
  { label: 'col.calls', width: '76px', align: 'right', num: true,
    sort: m => Number(m.calls) || 0, render: m => num(m.calls) },
  { label: 'pmcol.money', width: '112px', align: 'right', num: true, sort: m => moneyOf(m),
    raw: m => Math.round(moneyOf(m)), title: m => moneySplit(m),
    render: m => (moneyOf(m) ? fmtMoney(moneyOf(m)) + (Number(m.usd) ? '*' : '') : '—') }
]

function MatchesTab() {
  const found = usePricingMatches()
  const [filter, setFilter] = useState('')
  const [armed, setArmed] = useState('')
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState('')
  const [err, setErr] = useState('')
  const data = found.data || {}
  const all = useMemo(() => data.rows || [], [data.rows])
  const counts = data.counts || {}
  const rows = useMemo(() => {
    if (!filter) return all
    if (filter === 'shadow') return all.filter(m => ['bill', 'hermes', 'ready'].includes(m.state))
    return all.filter(m => m.state === filter)
  }, [all, filter])
  const pending = useMemo(() => {
    const by = data.suggestions || {}
    const seen = new Map()
    for (const m of all) {
      if (!by[m.model]) continue
      const item = seen.get(m.model) || { model: m.model, calls: 0, picks: by[m.model] || [], scopes: [] }
      item.calls += Number(m.calls) || 0
      item.scopes.push((m.profile || t('opt.billNoHome')) + ' · ' + (m.provider || '?'))
      seen.set(m.model, item)
    }
    return [...seen.values()]
  }, [all, data.suggestions])
  const save = (model, canonical_id) => {
    setBusy(model + '|' + canonical_id)
    setErr('')
    setNote('')
    api('/pricing/alias', { method: 'POST', body: { model, canonical_id, confirm: true } })
      .then(() => {
        setNote(t('pm.saved', { model: shortModel(model), canonical: canonical_id }))
        setArmed('')
        queryClient.invalidateQueries(MATCH_KEY)
        queryClient.invalidateQueries(LOG_KEY)
        queryClient.invalidateQueries(SUMMARY_KEY)
        queryClient.invalidateQueries(CALLS_KEY)
        queryClient.invalidateQueries(MY_KEY)
        queryClient.invalidateQueries(['usage', 'pricing'])
      })
      .catch(e => setErr(t('pm.aliasErr') + String((e && e.message) || e).slice(0, 160)))
      .then(() => setBusy(''))
  }
  const reload = () => {
    setBusy('refresh')
    setErr('')
    setNote('')
    api('/pricing/matches?refresh=1')
      .then(got => {
        setNote(got.stale
          ? t('nguồn đang lỗi — vẫn dùng bảng cũ (') + Object.keys(got.errors || {}).join(', ') + ')'
          : t('đã tải ') + num(got.table_rows) + t(' dòng giá'))
        queryClient.invalidateQueries(MATCH_KEY)
        queryClient.invalidateQueries(['usage', 'pricing'])
      })
      .catch(e => setErr(t('Không chạy được: ') + String((e && e.message) || e).slice(0, 120)))
      .then(() => setBusy(''))
  }
  if (found.isError) return jsx(Err, { source: t('pm.err') })
  const meta = data.fetched_at
    ? t('tải lúc ') + longOf(data.fetched_at) + ' · ' + num(data.table_rows) + t(' dòng · nguồn ')
      + ((data.sources || []).join(', ') || '—') + (data.stale ? t(' · ĐÃ CŨ') : '')
      + (data.aliases ? ' · ' + num(data.aliases) + t(' alias') : '')
    : t('price.none')
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: card, children: [
      jsx('div', { style: { ...faint, fontSize: 12 }, children: t('pm.title') }),
      jsx('div', { style: { ...faint, marginTop: 6 }, children: meta }),
      jsx('div', { style: { ...faint, fontSize: 11, marginTop: 6 }, children: t('pm.order') }),
      jsxs('div', { style: { ...gap, flexWrap: 'wrap', marginTop: 8 }, children: [
        jsx('button', { type: 'button', style: field, disabled: !!busy,
          onClick: reload, children: busy === 'refresh' ? '…' : t('price.load') }),
        jsx('button', { type: 'button', style: field, disabled: !!busy,
          title: t('Chỉ điền giá cho lượt gọi chưa có hóa đơn và chưa có giá Hermes; chạy lại không đổi gì.'),
          onClick: () => api('/pricing/reprice', { method: 'POST' })
            .then(() => { queryClient.invalidateQueries(MATCH_KEY); queryClient.invalidateQueries(LOG_KEY) })
            .catch(e => setErr(t('Không chạy được: ') + String((e && e.message) || e).slice(0, 120))),
          children: t('price.reprice') }),
        jsx('button', { type: 'button', style: { ...field, border: '1px solid ' + HAIRLINE },
          onClick: () => $tab.set('models'), children: t('pm.openList') })
      ] }),
      note ? jsx('div', { style: { ...faint, color: INK_OK, marginTop: 6 }, children: note }) : null,
      err ? jsx('div', { role: 'alert', style: { color: INK_CEIL, marginTop: 6 }, children: err }) : null
    ] }),
    jsxs('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
      jsx(Stat, { label: t('pm.c.scopes'), value: num(counts.scopes),
        hint: t('pm.h.scopes', { homes: counts.homes || 0, providers: counts.providers || 0 }) }),
      jsx(Stat, { label: t('pm.c.models'), value: num(counts.models),
        hint: counts.multi ? t('pm.h.multi', { n: counts.multi }) : undefined }),
      jsx(Stat, { label: t('pm.c.applied'), value: num(counts.reference), hint: t('pm.h.applied') }),
      jsx(Stat, { label: t('pm.c.shadow'),
        value: num((counts.bill || 0) + (counts.hermes || 0) + (counts.ready || 0)),
        hint: t('pm.h.shadow') }),
      jsx(Stat, { label: t('pm.c.free'), value: num(counts.free) }),
      jsx(Stat, { label: t('pm.c.unmatched'), value: num(counts.unmatched), hint: t('pm.h.unmatched') })
    ] }),
    jsxs('div', { style: { ...gap, flexWrap: 'wrap' }, children: [
      jsx(Segmented, { options: MATCH_FILTERS, value: filter, onChange: setFilter }),
      jsx(ExportButton, { cols: MATCH_COLS, rows, name: 'price-matches' })
    ] }),
    jsx('div', { style: { ...card, padding: '6px 0' }, children: rows.length
      ? jsx(Grid, { cols: MATCH_COLS, rows, keyOf: m => m.model, maxHeight: 560 })
      : jsx('div', { style: { ...faint, padding: 10 },
        children: t(filter ? 'pm.emptyFilter' : 'pm.empty') }) }),
    pending.length ? jsxs('div', { style: card, children: [
      jsx('div', { style: { ...faint, fontSize: 12 }, children: t('pm.suggest.title') }),
      jsx('div', { style: { ...faint, fontSize: 11, marginTop: 4 }, children: t('pm.suggest.note') }),
      ...pending.slice(0, 12).map(p => jsxs('div', { style: { marginTop: 10 }, children: [
        jsxs('div', { style: { ...gap, justifyContent: 'space-between' }, children: [
          jsx('span', { style: { ...mono, fontSize: 12 }, title: p.model, children: shortModel(p.model) }),
          jsx('span', { style: faint, children: num(p.calls) + t(' lượt') })
        ] }, p.model),
        jsx('div', { style: { ...faint, fontSize: 11, marginTop: 2 },
          children: p.scopes.slice(0, 4).join(' · ') + (p.scopes.length > 4 ? ' …' : '') }),
        jsx('div', { style: { ...gap, flexWrap: 'wrap', marginTop: 4 }, children: p.picks.length
          ? p.picks.map(c => {
            const key = p.model + '|' + c.canonical_id
            const here = armed === key
            return jsx('button', {
              type: 'button', disabled: !!busy,
              title: (c.reason === 'prefix' ? t('pm.reason.prefix') : t('pm.reason.tokens', { n: c.shared }))
                + ' · ' + num(Math.round((Number(c.score) || 0) * 100)) + '% · ' + c.canonical_id,
              onClick: () => (here ? save(p.model, c.canonical_id) : setArmed(key)),
              style: { ...field, fontSize: 11,
                border: '1px solid ' + (here ? ACCENT : HAIRLINE),
                background: here ? FILL : 'transparent' },
              children: here ? t('pm.confirm', { id: shortModel(c.canonical_id) })
                : shortModel(c.canonical_id) + ' · ' + est(c.input_per_1m_usd) + ' → '
                  + est(c.output_per_1m_usd) + (c.free ? ' · ' + t('pm.free') : '')
            }, key)
          })
          : jsx('span', { style: faint, children: t('pm.suggest.none') }) })
      ] }, p.model))
    ] }) : null
  ] })
}

/* What the status bar shows. Section keys and provider keys share the one `meters` map; absent means
 * visible, so a fresh install and an old settings.json both show everything. */
const BAR_METERS = [['section:balance', 'bar.balance'], ['section:ceilings', 'bar.ceilings'],
  ['section:recent', 'bar.recent']]

function StatusBarCard({ settings, quota, apply, busy }) {
  const meters = settings.meters || {}
  const pools = (((quota || {}).data || {}).providers) || []
  const rows = []
  const seen = new Set()
  const push = (id, label) => { if (id && !seen.has(id)) { seen.add(id); rows.push({ id, label }) } }
  push('vilao-ai', 'Vilao AI')
  push('ollama', 'Ollama')
  for (const p of pools) push(p.provider_id, p.label || p.provider_id)
  const on = key => meters[key] !== false
  const flip = (key, value) => apply({ meters: { [key]: value } })
  return jsxs('div', { style: card, children: [
    jsx('div', { style: { ...faint, fontSize: 12 }, children: t('set.bar') }, 'h'),
    jsx('div', { style: { ...faint, marginTop: 6 }, children: t('set.bar.note') }),
    jsxs('div', { style: { display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 8 }, children: BAR_METERS.map(([key, label]) =>
      jsxs('label', { style: { ...gap, fontSize: 12, cursor: 'pointer' }, children: [
        jsx('input', { type: 'checkbox', checked: on(key), disabled: busy, 'data-bar-meter': key,
          onChange: e => flip(key, e.target.checked) }),
        t(label)
      ] }, key)) }),
    rows.length ? jsxs('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 6 }, children: rows.map(r =>
      jsxs('label', { style: { ...gap, fontSize: 11, cursor: 'pointer', color: INK_FAINT }, children: [
        jsx('input', { type: 'checkbox', checked: on('provider:' + r.id), disabled: busy,
          'data-bar-provider': r.id, onChange: e => flip('provider:' + r.id, e.target.checked) }),
        r.label
      ] }, r.id)) }) : null,
    jsx('div', { style: { ...faint, fontSize: 11, marginTop: 6 },
      children: t('Tắt một provider thì cả khối số dư lẫn hạn mức của provider đó biến mất khỏi status bar.') })
  ] })
}

function SettingsTab() {
  const found = useSettings()
  const prov = useProviders()
  const quota = useQuota(24)
  const s = ((found.data || {}).settings) || {}
  const homes = ((found.data || {}).homes) || []
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const apply = patch => {
    setBusy(true)
    setErr('')
    /* The host bridge rejects with an Error, and a refused POST must stay visible: silently showing the
     * old currency after a click that did nothing is how a settings page becomes a rumour. */
    Promise.resolve(saveSettings(patch))
      .then(() => setBusy(false), ex => { setBusy(false); setErr(String((ex && ex.message) || ex).slice(0, 160)) })
  }
  if (found.isError) return jsx(Err, { source: t('không đọc được /settings từ backend của plugin') })
  return jsxs('div', { style: { display: 'grid', gap: 12 }, children: [
    jsxs('div', { style: card, children: [
      jsx('div', { style: { ...faint, fontSize: 12 }, children: t('set.currency') }, 't'),
      jsx('div', { style: { marginTop: 8 }, children: jsx(Segmented, {
        value: s.currency || 'VND',
        onChange: v => apply({ currency: v }),
        options: [{ value: 'VND', label: t('VND (đ)') }, { value: 'USD', label: 'USD ($)' }]
      }) }, 'seg'),
      jsx('div', { style: { ...faint, marginTop: 8 }, children: t('set.currency.note') })
    ] }),
    jsxs('div', { style: card, children: [
      jsx('div', { style: { ...faint, fontSize: 12 }, children: t('set.lang') }, 'lt'),
      jsx('div', { style: { marginTop: 8 }, children: jsx(Segmented, {
        value: s.lang || 'vi',
        onChange: v => apply({ lang: v }),
        options: [{ value: 'vi', label: t('Tiếng Việt') }, { value: 'en', label: 'English' }]
      }) }, 'lang'),
      jsx('div', { style: { ...faint, marginTop: 8 }, children: t('set.lang.note') })
    ] }),
    jsxs('div', { style: card, children: [
      jsx('div', { style: { ...faint, fontSize: 12 }, children: t('set.alert') }, 'am'),
      jsx('div', { style: { marginTop: 8 }, children: jsx(Segmented, {
        value: s.alert_mode || 'percent',
        onChange: v => apply({ alert_mode: v }),
        options: [{ value: 'percent', label: t('alert.percent') }, { value: 'rpm', label: t('alert.rpm') }]
      }) }, 'amseg'),
      jsx('div', { style: { ...faint, marginTop: 8 }, children: t('set.alert.note') })
    ] }),
    jsx(StatusBarCard, { settings: s, quota, apply, busy }, 'bar'),
    jsx(ProviderCard, { found: prov, quota }, 'prov'),
    jsx(PricingCard, {}, 'pricing'),
    busy ? jsx('div', { style: faint, children: t('đang lưu…') }, 'busy') : null,
    err ? jsx(Err, { source: err }, 'err') : null,
    jsxs('div', { style: { ...card, display: 'grid', gap: 4 }, children: [
      jsx('div', { style: { ...faint, fontSize: 12 }, children: t('set.homes') }, 'ht'),
      ...homes.map(h => jsxs('div', { style: { fontSize: 11, color: INK }, children: [
        jsx('span', { style: { color: ACCENT }, children: h.label }),
        jsx('span', { style: faint, children: '  ' + h.path })
      ] }, h.label)),
      jsx('div', { style: faint,
        children: s.refreshed_at ? t('set.savedAt', { at: longOf(s.refreshed_at) })
          : t('set.neverSaved') })
    ] })
  ] })
}

function Page() {
  const tab = useValue($tab)
  const fx = useFx()
  useSettings()
  useCallFeed()
  useFirstRunBackfill(30)
  useHotkeys(tab)
  return jsxs('div', { style: { padding: 16, display: 'grid', gap: 12, alignContent: 'start', height: '100%', overflowY: 'auto' }, children: [
    jsxs('div', { style: { ...gap, justifyContent: 'space-between' }, children: [
      jsx('h1', { style: { fontSize: 18, fontWeight: 600, margin: 0 }, children: 'Usage' }),
      jsx('span', { style: faint, children: 'v' + VERSION })
    ] }),
    jsx(TabBar, {}),
    jsx(Banner, {}),
    tab === 'live' ? jsx(LiveTab, {}) : null,
    tab === 'trend' ? jsx(TrendTab, {}) : null,
    tab === 'log' ? jsx(LogTab, {}) : null,
    tab === 'activity' ? jsx(ActivityTab, {}) : null,
    tab === 'wallet' ? jsx(WalletTab, {}) : null,
    tab === 'quota' ? jsx(QuotaTab, {}) : null,
    tab === 'keys' ? jsx(KeysTab, {}) : null,
    tab === 'accounts' ? jsx(AccountsTab, {}) : null,
    tab === 'mymodels' ? jsx(MyModelsTab, {}) : null,
    tab === 'models' ? jsx(ModelsTab, {}) : null,
    tab === 'matches' ? jsx(MatchesTab, {}) : null,
    tab === 'settings' ? jsx(SettingsTab, {}) : null,
    jsxs('div', { style: { ...faint, paddingTop: 4, display: 'flex', gap: 12, flexWrap: 'wrap' }, children: [
      jsx('span', { children: rateLine((fx.data || {}).fx) }, 'fx'),
      jsx('span', { style: { marginLeft: 'auto' },
        children: t('frame.keys', { tabs: TABS.length }) }, 'keys')
    ] })
  ] })
}

export default {
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  description: 'Per-model call log and cost charts: every provider Hermes called, with real dong from the vilao bill.',
  defaultEnabled: true,
  register(ctx) {
    try { rest = ctx.rest || null } catch (e) { rest = null }
    try { pref = ctx.storage || null } catch (e) { pref = null }
    const onDispose = typeof ctx.onDispose === 'function' ? fn => ctx.onDispose(fn) : () => {}
    onDispose(() => { rest = null })

    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => jsx(Page, {}) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, order: 62, data: { path: ROUTE, label: PLUGIN_NAME, codicon: 'watch' } },
      { id: 'open', area: PALETTE_AREA, data: {
        id: 'resetwatch.open', label: 'Usage: Open', keywords: ['usage', 'cost', 'log', 'calls', 'dong', 'vilao', 'quota'],
        run: () => host.navigate(ROUTE)
      } },
      ...(KEYBINDS_AREA ? [{ id: 'open-key', area: KEYBINDS_AREA, data: {
        id: 'resetwatch.open', label: 'Open Usage', category: PLUGIN_NAME, defaults: ['mod+alt+r'],
        run: () => host.navigate(ROUTE)
      } }] : [])
    ])
  }
}
