/**
 * Provider Usage: desktop status-bar item (right cluster).
 *
 * Three meters on this machine, plus the local call feed:
 *
 * - `/usage` reads the ChatGPT/Codex subscription windows (5h/Session and 7d/Weekly), the vilao wallet
 *   and the Ollama cloud balance. The free tiers Hermes also calls publish no usage endpoint, so there
 *   is nothing to poll for them; the Usage page's call log measures those instead.
 * - `/recent` reads the newest calls out of the Usage page's shared SQLite store, which is the only
 *   place those providers become measurable at all (Hermes logs every call itself).
 *
 * The popover has exactly two value modes, and the whole point is that neither one repeats itself:
 *
 * - **Hôm nay** — today's spend in front of the balance (`12.345đ / 47.001đ`), meter filled by today's
 *   share of what is left, so a full bar means today alone would empty the wallet.
 * - **Còn lại** — the balance in front of the lifetime top-up total (`47.001đ / 190.000đ`), meter filled
 *   by what remains of everything ever paid in.
 *
 * Poll cadence is 5 s by default (picker offers 5s/15s/30s/1m/5m). `/recent` is a local SQLite read, so
 * polling it hard is free; `/usage` costs one GET to vilao per tick, which at 12/min is a tenth of the
 * account's 120 req/min ceiling.
 *
 * Live without waiting on the timer at all: the Usage page's observer hook broadcasts
 * `plugin.hermes-resetwatch.call` for every model call from every profile, and a new row invalidates the
 * recent list. The listener receives the whole gateway event (`{type, session_id, payload}`) -- the row
 * is `event.payload`, not the argument itself.
 *
 * The same event drives the request cards: while a session is focused, a completed main call from that
 * session takes the money slot with its model, tokens in/out and estimate, then the numbers return. A
 * burst queues; the hold shrinks with the backlog but never below 0.3 s. The hidden money keeps the slot
 * width, so the swap does not resize the bar.
 *
 * The bar has three readings, chosen by the tabs in the popover and persisted: hôm nay (today's spend),
 * phiên này (this conversation against the balance, `384đ/12.456đ`) and còn lại (the balance). The session
 * number comes from `/session?s=`, keyed by Desktop's stored session id (`host.state.focusedStoredSessionId`
 * -- the runtime ids would not join, the stored one does), so switching tiles switches the number.
 *
 * Money is dong everywhere: whole numbers with the sign after the amount (500đ), converted at the
 * backend's shared rate for anything a provider quotes in another currency.
 *
 * Colour follows the content, not the row index: a failed call is red, a call costing most of what the
 * visible five cost together is amber, a call whose tokens were mostly cache reads is accent-coloured,
 * and a wallet at zero tints the bar.
 *
 * Native notification (ctx.os.notify) fires once per day when the wallet reaches zero.
 */
import * as sdk from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const { STATUSBAR_AREAS, atom, host, queryClient, useQuery, useQueryClient, useValue } = sdk

const USAGE_KEY = ['plugin-provider-usage', 'backend']
const RECENT_KEY = ['plugin-provider-usage', 'recent']
const WEATHER_KEY = ['plugin-provider-usage', 'weather']
const SESSION_KEY = ['plugin-provider-usage', 'session']
/* Desktop's stored (durable) session id is exactly what the Usage page's hook rows are keyed by, so the
 * popover can ask for the focused conversation by name. A host with no session focus reads as no session
 * rather than a second code path; the query stays disabled while it is null. */
const $storedSession = (host.state && host.state.focusedStoredSessionId) || atom(null)
/* The Usage page's plugin broadcasts the call events; the name is the wire contract, so it is spelled
 * out here rather than derived. */
const CALL_EVENT = 'plugin.hermes-resetwatch.call'
const RECENT_COUNT = 5
/* The bar prints the provider id shortened for reading; ids are the wire name, the label is the UI. */
const CODE = { 'vilao-ai': 'vilao', 'openai-codex': 'codex' }
/* A subscription window at 80% is the point the original bar tinted; the money rows keep their own
 * zero-balance rule below. */
const WARN_PCT = 80

const INTERVALS = [
  { label: '5s', ms: 5000 },
  { label: '15s', ms: 15000 },
  { label: '30s', ms: 30000 },
  { label: '1m', ms: 60000 },
  { label: '5m', ms: 300000 }
]

const $interval = atom(5000)
const $mode = atom('used') // 'used' = hôm nay | 'session' = phiên này | 'remaining' = còn lại / tổng đã nạp
const MODES = ['used', 'session', 'remaining']

const STORE_INTERVAL = 'intervalMs'
const STORE_MODE = 'valueMode'
const STORE_ALERTS = 'alerts'
const STORE_BLINK = 'blinkAt'

let storage = null
let osNotify = null
let rest = null
let liveWired = false

function persist(key, value) {
  if (!storage) return
  try {
    storage.set(key, value)
  } catch (e) {
    /* storage unavailable, session-only */
  }
}

function bindStorage(s) {
  storage = s
  try {
    let ms = storage.get(STORE_INTERVAL, null)
    /* 300000 was the previous default, and almost nobody picked it deliberately -- upgrade that stored
     * value to the new default instead of leaving the bar polling at 5 minutes forever. */
    if (ms === 300000) ms = 5000
    if (INTERVALS.some(o => o.ms === ms)) $interval.set(ms)
    const mode = storage.get(STORE_MODE, null)
    if (MODES.includes(mode)) $mode.set(mode)
  } catch (e) {
    /* ignore malformed persisted state */
  }
  $interval.listen(v => persist(STORE_INTERVAL, v))
  $mode.listen(v => persist(STORE_MODE, v))
}

async function fetchUsage(fresh) {
  if (!rest) throw new Error('plugin backend not bound')
  return rest(fresh ? '/usage?fresh=1' : '/usage')
}

async function fetchRecent() {
  if (!rest) throw new Error('plugin backend not bound')
  return rest('/recent?limit=' + RECENT_COUNT)
}

async function fetchWeather() {
  if (!rest) throw new Error('plugin backend not bound')
  return rest('/weather')
}

async function fetchSession(sid) {
  if (!rest) throw new Error('plugin backend not bound')
  return rest('/session?s=' + encodeURIComponent(sid))
}

function useUsage() {
  const interval = useValue($interval)
  const found = useQuery({
    queryKey: USAGE_KEY,
    queryFn: () => fetchUsage(true),
    refetchInterval: interval,
    retry: 1,
    staleTime: 2000
  })
  /* The unit is a setting and the rate is a number, and both ride the payload the bar already polls --
   * set here rather than in an effect because the money this very render prints has to use them. */
  const d = found.data || {}
  setPref({ currency: (d.settings || {}).currency, usd_vnd: (d.fx || {}).usd_vnd })
  if ((d.settings || {}).lang) setLang(d.settings.lang)
  return found
}

/* Same cadence as the balance, and the call event makes it instant on top of that. The floor poll is
 * what catches bill rows, which arrive from the Usage page's billing pulse rather than from a hook. */
function useRecent() {
  const interval = useValue($interval)
  return useQuery({
    queryKey: RECENT_KEY,
    queryFn: fetchRecent,
    refetchInterval: interval,
    retry: 1,
    staleTime: 2000
  })
}

/* Weather only matters when the idle screen is on; the backend caches it for ten minutes, so one fetch
 * per mount and a 10-minute retry is enough. */
function useWeather(enabled) {
  return useQuery({
    queryKey: WEATHER_KEY,
    queryFn: fetchWeather,
    enabled,
    refetchInterval: 10 * 60 * 1000,
    staleTime: 9 * 60 * 1000,
    retry: 0
  })
}

/* The conversation's own tally: same cadence as everything else, keyed by the stored session id so
 * switching tiles switches the number, and no query at all while there is no session to ask about. */
function useSession(sid) {
  const interval = useValue($interval)
  return useQuery({
    queryKey: [...SESSION_KEY, sid],
    queryFn: () => fetchSession(sid),
    enabled: Boolean(sid),
    refetchInterval: interval,
    retry: 1,
    staleTime: 2000
  })
}

function wireLiveFeed() {
  if (liveWired) return
  const onEvent = typeof host.onEvent === 'function' ? host.onEvent.bind(host) : null
  if (!onEvent || !queryClient) return
  liveWired = true
  onEvent(CALL_EVENT, event => {
    const row = event && event.payload
    if (!row || !row.ts) return
    queryClient.invalidateQueries(RECENT_KEY)
    /* Rows arrive from every profile, so the session number is only refreshed by a call that belongs to
     * the conversation being looked at; a foreign row must not make this one twitch. */
    const sid = $storedSession.get ? $storedSession.get() : null
    if (sid && row.session_id === sid) {
      queryClient.invalidateQueries(SESSION_KEY)
      /* Main calls only: compression, titles and embeddings are housekeeping, and a card for each would
       * crowd out the requests the owner actually made. */
      if (!row.task) {
        const card = requestCard(row, PREF.usdVnd)
        if (card) {
          reqQueue.push(card)
          if (reqQueue.length > REQ_QUEUE_MAX) reqQueue.shift()
          $reqTick.set(++reqSeq)
        }
      }
    }
  })
}

/* ---------- formatting ---------- */

/* Dong after the amount, whole numbers: 5.167đ. The sign never prefixes a dong figure and the account
 * has no sub-dong unit, so no cent is ever meaningful. */
const CUR = { USD: '$', CNY: '\u00a5' }
const FALLBACK_USD_VND = 26200
/* The Usage page's Cài đặt owns the unit; this surface only reads it. Module state, not a prop, because
 * every row builder needs the answer and passing it through six call sites would only invite the two
 * surfaces to disagree about the same wallet. */
let PREF = { currency: 'VND', usdVnd: FALLBACK_USD_VND }
const setPref = patch => {
  if (!patch) return PREF
  const cur = patch.currency ? String(patch.currency).toUpperCase() : PREF.currency
  const vnd = Number(patch.usd_vnd) || PREF.usdVnd
  PREF = { currency: cur === 'USD' ? 'USD' : 'VND', usdVnd: vnd || FALLBACK_USD_VND }
  return PREF
}
/* A row already carries the currency the provider quoted, and the backend converts to dong unless the
 * provider only speaks dong -- so a USD *setting* may only ever re-unit a dong row. Re-converting an
 * ollama row that arrived in dollars would divide by the rate twice. */
const usd = n => {
  const v = Number(n) / PREF.usdVnd
  const dp = v < 1 ? 4 : 2
  return v.toLocaleString('vi-VN', { minimumFractionDigits: dp, maximumFractionDigits: dp }) + ' USD'
}
/* The raw dong printer. It stays for the rate line -- "1 USD ≈ 26.200đ" is a statement *about* dong, and
 * converting it under a USD setting would answer with "1 USD ≈ 1 USD". */
const dongVnd = v => Math.round(Number(v) || 0).toLocaleString('vi-VN') + 'đ'
const money = (v, cur) => {
  const n = Number(v) || 0
  if (!cur || cur === 'VND') return PREF.currency === 'USD' ? usd(n) : dongVnd(n)
  return (CUR[cur] || '$') + n.toFixed(2)
}
const moneyTitle = (v, cur) => (!cur || cur === 'VND') && PREF.currency === 'USD' && Number(v)
  ? t('origin.rate', { dong: dongVnd(v), rate: PREF.usdVnd.toLocaleString('vi-VN') }) : ''
const dong = v => money(v, 'VND')

/* ---------- ngôn ngữ ---------- */

/* Từ điển nằm ngay trong file này, không phải module riêng: loader plugin của Desktop từ chối mọi
 * specifier ngoài @hermes/plugin-sdk và react*, và import tương đối không resolve được trên blob: mà
 * module được eval ra (apps/desktop/src/contrib/runtime-loader.ts:330-355). Một file i18n.js riêng do
 * đó làm cả plugin không nạp — im lặng, không có thông báo lỗi.
 *
 * Key là cả mảnh câu, không phải từng từ: 'còn 5.167đ' phải thành '5.167đ left', tức thứ tự nằm trong
 * bàn dịch chứ không phải trong code ghép. Mỗi mảnh tự đứng được nên chuỗi nối không đổi nghĩa. */
const TXT = {
  vi: {
    'row.Balance': 'Số dư',
    'row.Purchased': 'Đã mua thêm',
    'row.Withdrawable': 'Rút được',
    'mode.used': 'Hôm nay',
    'mode.session': 'Phiên này',
    'mode.remaining': 'Còn lại',
    'part.left': 'còn {v}',
    'part.topup': 'đã nạp {v}',
    'part.today': 'hôm nay {v}',
    'part.session': 'phiên này {v}',
    'part.justSpent': 'vừa chi {v}',
    'part.billed': '{a}/{b} lượt đã khớp hóa đơn',
    'part.day': '{v}ngày',
    'origin.rate': 'gốc {dong} · tỷ giá {rate}đ/USD',
    'status.unavailable': 'không đọc được',
    'status.noBalance': 'nhà cung cấp không nêu số dư',
    'alert.title': '{name}: hết tiền',
    'alert.body': 'Còn {left} — nạp thêm để gọi model tiếp.',
    'recent.title': 'request gần đây',
    'recent.error': ' · lỗi',
    'recent.unbilled': ' · Hermes ước tính, chưa khớp hóa đơn',
    'recent.cacheShare': 'cache = {p}% số token',
    'recent.storeError': 'không đọc được store: {e}',
    'recent.storeEmpty': 'chưa có lượt gọi nào trong store — bật tab Usage để ghi lại',
    'bar.hidden': 'đã ẩn hết meter',
    'bar.idle': 'chưa mở phiên · đang chờ',
    'bar.atCeiling': 'vừa chạm trần',
    'bar.error': 'provider đang lỗi',
    'req.tokens': '↑{in} ↓{out}',
    'req.failed': 'lỗi',
    'req.failedTip': 'request lỗi — không có giá',
    'req.estTip': 'giá ước tính {v}, chưa khớp hóa đơn',
    'req.noEst': 'chưa có giá ước tính',
    'win.reset': 'reset sau {v}',
    'win.now': 'reset ngay',
    'win.noReset': 'chưa rõ giờ reset',
    'win.used': 'đã dùng {p}',
    'summary.tokens': '{v} token',
    'summary.cache': '{v} cache',
    'summary.sessionCalls': 'phiên này {n} lượt',
    'summary.todayCalls': 'hôm nay {n} lượt',
    'tip.sessionNoSpend': 'chưa có phiên nào để cộng tiền · còn {left}',
    'tip.invoice': 'hóa đơn: {v}',
    'tip.estimated': 'chưa khớp hóa đơn (Hermes ước tính): {v}',
    'tip.session': 'session {sid}',
    'spark.window': '14 ngày',
    'spark.tooltip': '14 ngày gần nhất · tổng {total}\n7 ngày gần: {last7} · cao nhất {max}/ngày',
    'interval.label': 'làm mới số dư',
    'ceil.title': 'Trần tự nhập · home này',
    'ceil.none': 'chưa nhập trần cho provider nào — gõ trong Usage → Cài đặt',
    'ceil.notTyped': 'chưa nhập trần',
    'ceil.pool': '{n} key cùng một trần',
    'ceil.at': 'chạm trần',
    'ceil.tip': 'đỉnh đo được {u} trên trần {c} là số bạn nhập, không phải số nhà cung cấp công bố',
    'ceil.resetAt': 'reset lúc {at}',
    'ceil.used': 'đã dùng {u} (chưa nhập trần)',
    'ceil.window': 'cửa sổ {h} giờ',
    'ceil.unreadable': 'không đọc được số đo của home này',
    'fx.line': 'Tỷ giá quy đổi: {usd}/USD',
    'fx.cny': ', {v}/CNY',
    'fx.stale': ' (tỷ giá cũ)',
    'footer.updated': 'cập nhật {at}'
  },
  en: {
    'row.Balance': 'Balance',
    'row.Purchased': 'Purchased',
    'row.Withdrawable': 'Withdrawable',
    'mode.used': 'Today',
    'mode.session': 'This session',
    'mode.remaining': 'Left',
    'part.left': '{v} left',
    'part.topup': '{v} topped up',
    'part.today': '{v} today',
    'part.session': '{v} this session',
    'part.justSpent': 'spent {v}',
    'part.billed': '{a}/{b} calls billed',
    'part.day': '{v}d',
    'origin.rate': 'origin {dong} · rate {rate} VND/USD',
    'status.unavailable': 'unavailable',
    'status.noBalance': 'no balance reported',
    'alert.title': '{name}: out of credit',
    'alert.body': '{left} left — top up to keep calling models.',
    'recent.title': 'recent requests',
    'recent.error': ' · error',
    'recent.unbilled': ' · Hermes estimate, not yet billed',
    'recent.cacheShare': 'cache = {p}% of tokens',
    'recent.storeError': 'cannot read the store: {e}',
    'recent.storeEmpty': 'no calls in the store yet — open the Usage tab to record them',
    'bar.hidden': 'all meters hidden',
    'bar.idle': 'no open session · waiting',
    'bar.atCeiling': 'just hit its ceiling',
    'bar.error': 'provider is failing',
    'req.tokens': '↑{in} ↓{out}',
    'req.failed': 'failed',
    'req.failedTip': 'request failed — no price',
    'req.estTip': 'estimated {v}, not yet billed',
    'req.noEst': 'no price estimate yet',
    'win.reset': 'resets in {v}',
    'win.now': 'resets now',
    'win.noReset': 'reset time unknown',
    'win.used': '{p} used',
    'summary.tokens': '{v} tokens',
    'summary.cache': '{v} cache',
    'summary.sessionCalls': '{n} calls this session',
    'summary.todayCalls': '{n} calls today',
    'tip.sessionNoSpend': 'no session to total up · {left} left',
    'tip.invoice': 'billed: {v}',
    'tip.estimated': 'not yet billed (Hermes estimate): {v}',
    'tip.session': 'session {sid}',
    'spark.window': '14 days',
    'spark.tooltip': 'last 14 days · total {total}\nlast 7 days: {last7} · peak {max}/day',
    'interval.label': 'refresh cadence',
    'ceil.title': 'Typed ceilings · this home',
    'ceil.none': 'no ceiling typed yet — enter one in Usage → Settings',
    'ceil.notTyped': 'not entered',
    'ceil.pool': '{n} keys share this ceiling',
    'ceil.at': 'at ceiling',
    'ceil.tip': 'measured peak {u} against the limit {c} you typed — not a number the provider published',
    'ceil.resetAt': 'resets at {at}',
    'ceil.used': 'used {u} (no ceiling entered)',
    'ceil.window': '{h}h window',
    'ceil.unreadable': 'this home\'s measurements cannot be read',
    'fx.line': 'Converted at: {usd}/USD',
    'fx.cny': ', {v}/CNY',
    'fx.stale': ' (stale rate)',
    'footer.updated': 'updated {at}'
  }
}

let LANG = 'vi'
const setLang = raw => {
  LANG = TXT[String(raw || '').toLowerCase()] ? String(raw).toLowerCase() : 'vi'
  return LANG
}

/* Thiếu key ở bản đang chọn thì nói bằng tiếng Việt chứ đừng in 'part.left' ra màn hình: một lỗ hổng
 * dịch phải thấy được bằng mắt đọc nội dung, không phải bằng một chuỗi technical. */
function t (key, vars) {
  const table = TXT[LANG] || TXT.vi
  let text = table[key]
  if (text === undefined) text = TXT.vi[key]
  if (text === undefined) return key
  return String(text).replace(/\{(\w+)\}/g, (m, name) =>
    (vars && Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m))
}

/* Nối mảnh bằng ' · ' và bỏ mảnh rỗng — cùng một hàm dựng cho mọi dòng trạng thái, để một mảnh trống
 * không bao giờ để lại dấu chấm phẩy treo giữa dòng. */
const joinParts = parts => parts.filter(Boolean).join(' · ')

/* Tokens are read as magnitude: 110665 is a wall of digits, 110,7k is a number you can compare. */
const tk = v => {
  const n = Number(v) || 0
  if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1).replace('.', ',') + 'M'
  if (n >= 1000) return (n / 1000).toFixed(n >= 100000 ? 0 : 1).replace('.', ',') + 'k'
  return String(Math.round(n))
}

/* vi-VN puts the time before the date, so a locale string is sliced by part, never by position. */
const CLOCK = new Intl.DateTimeFormat('vi-VN',
  { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const clock = ts => (ts ? CLOCK.format(new Date(Number(ts) * 1000)) : '—')
const hhmm = iso => {
  const d = new Date(iso)
  return isNaN(d) ? '—' : CLOCK.format(d)
}

function ago(ts) {
  if (!ts) return '—'
  const secs = Math.max(0, Math.floor(Date.now() / 1000 - Number(ts)))
  if (secs < 60) return secs + 's'
  if (secs < 3600) return Math.floor(secs / 60) + 'p'
  if (secs < 86400) return Math.floor(secs / 3600) + 'h'
  return t('part.day', { v: Math.floor(secs / 86400) })
}

const shortModel = m => {
  const parts = String(m || '?').split('/')
  return parts.length > 1 ? parts.slice(-2).join('/') : String(m || '?')
}

/* ---------- request cards ---------- */

/* A completed main call in the focused session takes the money slot for a beat: model, tokens in/out and
 * the Hermes estimate, which is the only price that exists this early -- the invoice arrives later. The
 * event's row is the whole source, so the card cannot be older than the call it describes. */
const REQ_QUEUE_MAX = 8
/* The owner's pacing rule: a lone card stays long enough to read, a backlog speeds up, and no card is
 * ever shown for less than 300 ms. Index = how many requests are still waiting behind this one. */
const REQ_HOLD_MS = [1100, 800, 650, 500, 350]
const REQ_OUT_MS = 120
const REQ_IN_MS = 180

function requestCard(row, rate) {
  if (!row || !row.ts) return null
  const model = shortModel(row.model || row.response_model || '?')
  const usdVnd = Number(rate) || PREF.usdVnd || FALLBACK_USD_VND
  const raw = row.est_cost_usd
  const est = raw === null || raw === undefined || raw === ''
    ? null : Math.round(Number(raw) * usdVnd)
  return {
    key: String(row.ts) + ':' + model + ':' + String(row.finish_reason || ''),
    model,
    provider: String(row.provider || ''),
    tokIn: Number(row.tok_in) || 0,
    tokOut: Number(row.tok_out) || 0,
    est: Number.isFinite(est) ? est : null,
    error: String(row.finish_reason || '') === 'error',
    at: Number(row.ts) || 0
  }
}

function requestHold(waiting) {
  const n = Math.max(0, Math.min(REQ_HOLD_MS.length - 1, Math.round(Number(waiting) || 0)))
  return Math.max(300, REQ_HOLD_MS[n])
}

const reqTitle = c => joinParts([
  c.provider,
  c.model,
  t('req.tokens', { in: grp(c.tokIn), out: grp(c.tokOut) }),
  c.error ? t('req.failedTip') : c.est == null ? t('req.noEst') : t('req.estTip', { v: dong(c.est) }),
  c.at ? clock(c.at) : ''
])

/* The queue lives at module scope, not in the component: the host may remount the bar, and a request that
 * already finished must not vanish because its tree was recreated. */
const reqQueue = []
let reqSeq = 0
const $reqTick = atom(0)

/* ---------- surfaces ---------- */

const INK = 'var(--ui-text-primary, currentColor)'
const INK_FAINT = 'var(--ui-text-secondary, rgba(128,128,128,0.85))'
const HAIRLINE = 'var(--ui-stroke-tertiary, rgba(128,128,128,0.22))'
const FILL = 'var(--ui-control-hover-background, rgba(128,128,128,0.14))'
const ACCENT = 'var(--ui-accent, #6f9dff)'
const SUCCESS = 'var(--ui-success, #3fb950)'
const WARNING = 'var(--ui-warning, #d9a13b)'
const HOT = 'text-amber-600 dark:text-amber-300'
const MONO = { fontVariantNumeric: 'tabular-nums' }
const card = { border: '1px solid ' + HAIRLINE, borderRadius: 9, padding: '8px 9px' }
const section = { fontSize: 10, letterSpacing: '0.09em', textTransform: 'uppercase', color: INK_FAINT }

/* What the bar and its popover show, chosen on the Usage page's Cài đặt tab. Absent means visible: a fresh
 * install and a settings.json written by an older build both show everything. */
const metersOf = data => (data && data.settings && data.settings.meters) || {}
const meterOn = (meters, key) => meters[key] !== false
const providerOn = (meters, id) => meters['provider:' + id] !== false

const usedPercentOf = w => Math.max(0, Math.min(100, Number(w && w.percent) || 0))
const pctOf = v => Math.round(Number(v) || 0) + '%'

/* Subscription windows arrive with an ISO reset instant. A countdown is the useful reading: "5h 42%"
 * says nothing about whether waiting fixes it; "reset sau 12m" does. */
function windowEta(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso) - Date.now()
  if (!isFinite(ms)) return ''
  if (ms <= 0) return t('win.now')
  const mins = Math.round(ms / 60000)
  const v = mins < 90 ? mins + 'm'
    : Math.floor(mins / 60) < 36 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm'
      : Math.round(mins / 1440) + 'd'
  return t('win.reset', { v })
}

function isWarn(p) {
  if (!p || p.status !== 'ok') return false
  if ((p.windows || []).some(w => usedPercentOf(w) >= WARN_PCT)) return true
  return (p.money || []).some(m => Number(m.left) <= 0)
}

/* ---------- bar / tooltip ---------- */

function balanceRow(p) {
  const rows = Array.isArray(p.money) ? p.money : []
  return rows.find(m => m.label === 'Balance') || rows[0] || null
}

/* One-line summary for the bar. Three readings of the same money: the mode named for today prints today's
 * spend, the mode named for the conversation prints what this session has burned against the balance
 * (`384đ/12.456đ` -- the session figure is the point of the mode, the balance stays beside it so the number
 * never floats free of what it is spending from), and the mode named for what is left prints the balance.
 * With nothing spent yet today there is nothing to report as used, so the bar falls back to the balance
 * instead of printing a bare 0đ all morning; with no session to sum it does the same, because a draft has
 * not spent nothing -- it has spent nothing *yet*. */
function summary(p, mode, sess) {
  if (!p || p.status !== 'ok') return '-'
  const m = balanceRow(p)
  if (!m) {
    const wins = Array.isArray(p.windows) ? p.windows : []
    const w = wins.find(x => String(x.label || '').toLowerCase() === '5h') || wins[0]
    if (!w) return '-'
    const used = usedPercentOf(w)
    return pctOf(mode === 'remaining' ? 100 - used : used)
  }
  const left = money(m.left, m.cur)
  if (mode === 'session' && sess && !sess.error && (!m.cur || m.cur === 'VND')) {
    const spent = sess.dong + sess.est_dong
    return dong(spent) + (sess.est_dong ? '*' : '') + '/' + left
  }
  const today = Number(m.today_spent) || 0
  if (mode === 'used' && today > 0) return money(today, m.cur)
  return left
}

function tipLine(p, mode, sess) {
  if (!p || p.status !== 'ok') return t('status.unavailable')
  const m = balanceRow(p)
  if (!m) {
    const wins = Array.isArray(p.windows) ? p.windows : []
    if (!wins.length) return t('status.noBalance')
    return wins.map(w => {
      const used = usedPercentOf(w)
      return joinParts([w.label, pctOf(mode === 'remaining' ? 100 - used : used),
        windowEta(w.resets_at)])
    }).join(' · ')
  }
  const today = Number(m.today_spent) || 0
  const total = Number(m.total) || 0
  const left = t('part.left', { v: money(m.left, m.cur) })
  if (mode === 'session') {
    if (!sess || sess.error) return t('tip.sessionNoSpend', { left: money(m.left, m.cur) })
    return joinParts([
      t('part.session', { v: dong(sess.dong + sess.est_dong) + (sess.est_dong ? '*' : '') }),
      t('part.billed', { a: sess.billed_calls, b: sess.calls }),
      left
    ])
  }
  if (mode === 'used') {
    return joinParts([t('part.today', { v: money(today, m.cur) }), left])
  }
  return joinParts([left,
    total ? t('part.topup', { v: money(total, m.cur) }) : '',
    today ? t('part.today', { v: money(today, m.cur) }) : ''])
}

/* The bar's number is the wallet. The moment a charge actually lands, the amount that left is the more
 * interesting figure for a second or two, so the chip swaps to it and swaps back.
 *
 * Two things this has to survive. (1) No reflow: the amount sits in its own inline-block with tabular
 * numerals and reserves the wider of the two strings, so the swap cannot grow or shrink the status-bar
 * slot. In practice the reserve equals the running total's own width anyway -- a per-call charge is
 * hundreds of dong while the number shown is tens of thousands -- so the bar looks exactly as wide as it
 * did before this existed. (2) Truth about timing: the trigger is money *leaving*, measured as today's
 * spend rising between polls, not a call finishing. A call's charge reaches the invoice a few seconds
 * later, and flashing a spend for a call that failed or was free would train the reader to ignore the
 * flash. */
const FLASH_MS = 1200
/* The floor the request put on a queued number: with several providers charging between two polls, 200 ms
 * is the least time a human can read one before the bar moves on. */
const FLASH_MIN_MS = 200

/* Which providers' wallets just moved. Split from the component because this is the part that can lie:
 * a call that failed, a call that has not reached the invoice yet, or the first poll after launch (no
 * previous number to compare against) must all produce no flash. Every mover is returned, not only the
 * last one -- two providers charged between polls used to collapse into whichever came later in the list.
 * Kept pure so the harness can assert those branches without a browser, a timer or a second render. */
function spendDeltas(providers, seen) {
  const hits = []
  for (const p of (providers || [])) {
    const m = balanceRow(p)
    const today = m ? Number(m.today_spent) || 0 : 0
    const before = seen[p.id]
    seen[p.id] = today
    if (p.status === 'ok' && before != null && today > before) {
      hits.push({ id: p.id, amount: today - before, cur: (m && m.cur) || 'VND' })
    }
  }
  return hits
}

/* The last mover, kept for the one-flash callers and their tests. */
function spendDelta(providers, seen) {
  const hits = spendDeltas(providers, seen)
  return hits.length ? hits[hits.length - 1] : null
}

/* ---------- ceilings: the user's own limit against the measured peak ---------- */

/* A ceiling here is a number the user typed, because these providers publish no usage API. So the scale
 * is a reading aid, not an alarm: green only means "far from the limit you wrote down". The alarm is the
 * row that reaches its ceiling, and it has to stay rare or the reader stops believing it. 60/85 are this
 * bar's own seams and the harness pegs both edges so they cannot drift with a later colour pass. */
const CEIL_INK = { ok: 'var(--ui-success, #3fb950)', warn: 'var(--ui-warning, #d9a13b)', hot: 'var(--ui-danger, #e5484d)' }
const CEIL_COOLDOWN_MS = 600000
const CEIL_BLINK_MS = 1500

const utilInk = p => (p == null || !isFinite(Number(p))
  ? null : Number(p) < 60 ? CEIL_INK.ok : Number(p) < 85 ? CEIL_INK.warn : CEIL_INK.hot)

const grp = v => (Number(v) || 0).toLocaleString('vi-VN')
const ceilPct = p => (p == null ? '' : (Math.round(Number(p) * 10) / 10).toFixed(1).replace('.', ',') + '%')

/* alert_mode is the Usage page's choice, carried on the same payload as the numbers: 'percent' prints the
 * share, 'rpm' prints the fraction it is a share OF. Either way the ceiling stays reachable from the
 * tooltip -- a bare 62% cannot be checked against anything. */
const windowValue = (w, alertMode) => (!w ? t('ceil.notTyped')
  : !w.ceiling ? (Number(w.used) ? grp(w.used) + ' · ' + t('ceil.notTyped') : t('ceil.notTyped'))
    : alertMode === 'rpm' ? grp(w.used) + ' / ' + grp(w.ceiling) : ceilPct(w.pct))
const windowTip = w => (w && w.ceiling
  ? t('ceil.tip', { u: grp(w.used), c: grp(w.ceiling) })
    + (w.mode === 'clock' && w.reset_at
      ? ' · ' + t('ceil.resetAt', { at: new Date(w.reset_at * 1000).toLocaleTimeString('vi-VN',
        { hour12: false, hour: '2-digit', minute: '2-digit' }) })
      : '')
  : t('ceil.notTyped') + (w && Number(w.used) ? ' · ' + t('ceil.used', { u: grp(w.used) }) : '')
    + (w && w.unit ? ' · ' + w.unit : ''))
const windowWidth = w => (w && w.ceiling ? Math.max(3, Math.min(100, Number(w.pct) || 0)) : 0)

/* Which window just reached the limit the user typed, or none. Pure, and handed the `seen` map, for the
 * same reason spendDelta is: this is the part that can lie, and a blink that re-fires on every 5-second
 * poll is not an event but a strobe. One hit per call -- the row already carries the colour. */
function blinksOf(pools, now, seen) {
  const hits = []
  for (const p of pools || []) {
    for (const w of p.windows || []) {
      if (!w.at_ceiling) continue
      const key = String(p.provider_id) + ':' + String(w.metric)
      if (Number(seen[key] || 0) > now - CEIL_COOLDOWN_MS) continue
      seen[key] = now
      hits.push({ key, provider: p.provider_id, metric: w.metric, label: w.label,
        until: now + CEIL_BLINK_MS })
    }
  }
  return hits
}

function blinkOf(pools, now, seen) {
  return blinksOf(pools, now, seen)[0] || null
}

/* Idle is the bar's own voice, not a second dashboard: with no session focused the slot says one short
 * famous line in exactly the type the numbers use -- same font, same size, same tertiary ink -- and one
 * fade moves between lines. The voice is English on purpose: it is the bar's phrasing, not the UI's copy.
 * The quotes are short enough to fit the 156 px slot whole (the browser gate measures every one); the two
 * facts worth saying quietly are woven in, and a fact with no value is never built as a line. */
const IDLE_WIDTH = 156
const IDLE_HEIGHT = 18
const IDLE_LINE_MS = 7000
const IDLE_OUT_MS = 140
const IDLE_IN_MS = 380
/* Beyond a fade, the app's own rule is to settle immediately. Evaluated once: a status-bar widget does
 * not need to track a preference that changes mid-session. */
const IDLE_REDUCED = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches

const IDLE_QUOTES = [
  'stay hungry, stay foolish',
  'less is more',
  'know thyself',
  'carpe diem',
  'form follows function',
  'this too shall pass',
  'fortune favors the bold',
  'to be, or not to be',
  "all the world's a stage",
  'brevity is the soul of wit',
  'the medium is the message',
  'the only constant is change'
]
const WX_EN = { NANG: 'Sunny', MAY: 'Cloudy', MOC: 'Fog', MUA: 'Rain', RAO: 'Showers',
  BAO: 'Storms', LANH: 'Cold' }

function idleStats(data) {
  const meters = metersOf(data)
  const providers = (data && data.providers ? data.providers : []).filter(p => providerOn(meters, p.id))
  let primary = null
  for (const p of providers) {
    if (p.status !== 'ok') continue
    const row = balanceRow(p)
    if (row && !primary) primary = row
  }
  return { balance: primary ? money(primary.left, primary.cur) : '' }
}

/* The first two turns are always quotes; the facts follow the second one and drop in again two lines
 * later, so the slot reads like a quote ticker that happens to know the wallet. */
function idleLines(stats, weather) {
  const facts = []
  if (stats.balance) facts.push(stats.balance + ' left')
  if (weather && weather.temp != null) {
    facts.push('Vung Tau ' + Math.round(Number(weather.temp)) + '\u00b0 '
      + (WX_EN[weather.label] || 'Weather'))
  }
  const lines = IDLE_QUOTES.slice()
  facts.forEach((fact, i) => lines.splice(Math.min(lines.length, 2 + i * 2), 0, fact))
  return lines
}

function BarIdle({ stats, weather }) {
  const [index, setIndex] = useState(0)
  const [lit, setLit] = useState(true)
  const swap = useRef(null)
  const lines = idleLines(stats, weather)
  const count = lines.length
  const line = lines[index % count]

  /* The whole transition is one fade -- out, swap at zero, back in. Nothing slides, nothing blinks, and
   * the swap happens while the line is invisible so two strings never overlap. */
  useEffect(() => {
    setLit(true)
    const id = setInterval(() => {
      setLit(false)
      swap.current = setTimeout(() => {
        setIndex(i => (i + 1) % count)
        setLit(true)
      }, IDLE_REDUCED ? 0 : IDLE_OUT_MS)
    }, IDLE_LINE_MS)
    return () => {
      clearInterval(id)
      if (swap.current) clearTimeout(swap.current)
    }
  }, [count])

  const fade = IDLE_REDUCED ? 'none'
    : 'opacity ' + (lit ? IDLE_IN_MS : IDLE_OUT_MS) + 'ms '
      + (lit ? 'cubic-bezier(0.2, 0.65, 0.25, 1)' : 'ease-out')

  return jsx('span', {
    'data-idle': '1',
    role: 'img',
    'aria-label': line,
    style: {
      display: 'inline-flex', alignItems: 'center', width: IDLE_WIDTH, height: IDLE_HEIGHT,
      overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
      color: 'var(--ui-text-tertiary)', opacity: lit ? 1 : 0, transition: fade, willChange: 'opacity'
    },
    children: line
  })
}

function BarDetail() {
  const { data, isError } = useUsage()
  const mode = useValue($mode)
  const sid = String(useValue($storedSession) || '')
  const { data: sess } = useSession(sid)
  const weather = useWeather(!sid)
  const seen = useRef(Object.create(null))
  const blinkSeen = useRef(Object.create(null))
  const badSeen = useRef(new Set())
  const queue = useRef([])
  const showing = useRef(false)
  const timer = useRef(null)
  const pulseTimer = useRef(null)
  const [flash, setFlash] = useState(null)
  const [pulse, setPulse] = useState(null)
  /* Request cards: the module queue is the source, this component only owns the fade/pacing state. */
  const reqTick = useValue($reqTick)
  const [request, setRequest] = useState(null)
  const [reqLit, setReqLit] = useState(true)
  const [moneyLit, setMoneyLit] = useState(true)
  const reqTimer = useRef(null)
  const reqSwap = useRef(null)
  const lastSid = useRef(sid)

  const pumpRequest = () => {
    if (reqTimer.current) return
    const next = reqQueue.shift()
    if (!next) {
      setRequest(null)
      setMoneyLit(true)
      return
    }
    /* One string at a time: the money fades out before the card is mounted, so two different numbers
     * never overlap in the same slot. The card's own hold starts only once it is fully in. */
    setMoneyLit(false)
    reqTimer.current = setTimeout(() => {
      setRequest(next)
      setReqLit(false)
      reqSwap.current = setTimeout(() => setReqLit(true), 20)
      reqTimer.current = setTimeout(() => {
        setReqLit(false)
        reqTimer.current = setTimeout(() => {
          reqTimer.current = null
          pumpRequest()
        }, REQ_OUT_MS)
      }, requestHold(reqQueue.length))
    }, REQ_OUT_MS)
  }

  const pulseNow = (ids, kind) => {
    const list = (ids || []).filter(Boolean)
    if (!list.length) return
    if (pulseTimer.current) clearTimeout(pulseTimer.current)
    let n = 0
    const step = () => {
      setPulse(n % 2 === 0 ? { ids: list, kind } : null)
      n += 1
      pulseTimer.current = setTimeout(n < 4 ? step : () => setPulse(null), n < 4 ? 220 : 260)
    }
    step()
  }

  useEffect(() => {
    if (data) checkAlerts(data)
  }, [data])

  /* Clock-mode quota windows end on a precise boundary. The poll is 5 s, but a boundary timer makes the
   * meter flip on the minute/hour it names instead of up to a poll later. */
  useEffect(() => {
    const at = ((data && data.quota && data.quota.pools) || [])
      .flatMap(p => p.windows || []).map(w => Number(w.reset_at || 0)).filter(v => v > 0)
    if (!at.length) return undefined
    const ms = Math.max(500, Math.min(3600 * 1000, Math.min(...at) * 1000 - Date.now() + 300))
    const id = setTimeout(() => { if (queryClient) queryClient.invalidateQueries(USAGE_KEY) }, ms)
    return () => clearTimeout(id)
  }, [data])

  /* Money rows move on their own schedule: the poll reports a delta, not an event. Every provider that
   * moved is queued rather than collapsed, and each one keeps the number box for at least FLASH_MIN_MS so
   * a burst of calls across two providers reads as two numbers instead of one blur. */
  useEffect(() => {
    if (!data) return
    const hits = spendDeltas(data.providers || [], seen.current)
    if (!hits.length) return
    queue.current.push(...hits.slice(0, 4))
    const pump = () => {
      if (showing.current) return
      const next = queue.current.shift()
      if (!next) { setFlash(null); return }
      showing.current = true
      setFlash(next)
      timer.current = setTimeout(() => {
        showing.current = false
        pump()
      }, Math.max(FLASH_MIN_MS, FLASH_MS))
    }
    pump()
  }, [data])

  /* A request card only belongs to an open conversation: closing the session drops the queue, and a new
   * event starts the pump. The module queue survives a remount; the timers here do not. */
  useEffect(() => {
    if (lastSid.current !== sid) {
      /* Switching conversations drops the previous one's cards: its requests are not this session's
       * story, and the queue is already filtered by sid at event time. The first mount keeps anything
       * that arrived between registration and the bar's first render. */
      lastSid.current = sid
      reqQueue.length = 0
      if (reqTimer.current) clearTimeout(reqTimer.current)
      if (reqSwap.current) clearTimeout(reqSwap.current)
      reqTimer.current = null
      setRequest(null)
      setReqLit(true)
      setMoneyLit(true)
      return
    }
    if (!sid) {
      reqQueue.length = 0
      if (reqTimer.current) clearTimeout(reqTimer.current)
      if (reqSwap.current) clearTimeout(reqSwap.current)
      reqTimer.current = null
      setRequest(null)
      setReqLit(true)
      setMoneyLit(true)
      return
    }
    if (!reqTimer.current && !request && reqQueue.length) pumpRequest()
  }, [reqTick, sid])

  /* A ceiling the user typed is an event, not a state: pulse it red twice on the poll that first sees it,
   * then leave the row to its own colour so the bar does not strobe every five seconds. */
  useEffect(() => {
    if (!data) return
    const meters = metersOf(data)
    /* The Cài đặt switch is the contract for the whole ceiling surface: a hidden section cannot strobe
     * the bar it was hidden from. */
    const pools = meterOn(meters, 'section:ceilings')
      ? ((data.quota || {}).pools || []).filter(p => providerOn(meters, p.provider_id)) : []
    const hits = blinksOf(pools, Date.now(), blinkSeen.current)
    if (hits.length) pulseNow(hits.map(h => h.provider), 'ceil')
  }, [data])

  /* Same for a provider that just went from answering to failing: the transition pulses, the sustained
   * failure does not. isError has no provider id, so '*' pulses every segment. */
  useEffect(() => {
    const bad = new Set(isError ? ['*']
      : ((data && data.providers) || []).filter(p => p.status !== 'ok').map(p => p.id))
    const fresh = [...bad].filter(id => !badSeen.current.has(id))
    badSeen.current = bad
    if (fresh.length) pulseNow(fresh, 'error')
  }, [data, isError])

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
    if (pulseTimer.current) clearTimeout(pulseTimer.current)
    if (reqTimer.current) clearTimeout(reqTimer.current)
    if (reqSwap.current) clearTimeout(reqSwap.current)
  }, [])

  const pulsed = id => !!pulse && (pulse.ids.includes('*') || pulse.ids.includes(id))
  if (isError) {
    return jsx('span', {
      style: { color: pulse ? CEIL_INK.hot : undefined },
      children: 'backend down'
    })
  }
  if (!data) return '…'
  const meters = metersOf(data)
  const parts = []
  ;(data.providers || []).filter(p => providerOn(meters, p.id) && meterOn(meters, 'section:balance'))
    .forEach((p, i) => {
    if (i) parts.push(' · ')
    const normal = summary(p, mode, sess)
    const fl = flash && flash.id === p.id
      ? '−' + money(flash.amount, flash.cur || 'VND') : null
    const hot = pulsed(p.id)
    /* Measured in characters on purpose: the two strings are the same shape (grouped digits + one sign),
       so the count is a stable floor for the box and no DOM measurement is needed. */
    const reserve = Math.max(String(normal).length, fl ? String(fl).length : 0)
    parts.push(jsx('span', {
      className: isWarn(p) ? HOT : undefined,
      style: hot ? { color: CEIL_INK.hot } : undefined,
      children: [
        (CODE[p.id] || p.id) + ' ',
        jsx('span', {
          style: { ...MONO, display: 'inline-block', minWidth: reserve + 'ch', textAlign: 'right',
            whiteSpace: 'nowrap', overflow: 'hidden', verticalAlign: 'bottom',
            color: hot ? CEIL_INK.hot : fl ? 'var(--ui-warning, #d9a13b)' : undefined,
            /* A pulse must arrive red, not fade into it: the 220 ms ease would spend most of the 220 ms
             * beat below full red, and two "flashes" would read as one dull wash. */
            transition: hot ? 'none' : 'color 220ms ease-out' },
          title: fl ? joinParts([t('part.justSpent', { v: money(flash.amount, flash.cur) }),
            moneyTitle(flash.amount, flash.cur)])
            : pulse ? t(pulse.kind === 'error' ? 'bar.error' : 'bar.atCeiling') : undefined,
          children: fl || normal
        }, 'amt')
      ]
    }, p.id))
  })
  // The host renders plugin detail content in text-muted-foreground/80 (a double-dimmed tone);
  // force the same token built-in statusbar values use.
  if (!parts.length) return t('bar.hidden')
  /* The user's rule: a session being open is the switch between the numbers and the animation. Transient
   * events (a charge, a ceiling, an error) still take the bar while they happen, then it goes back. */
  if (!sid && !flash && !pulse) {
    return jsx(BarIdle, { stats: idleStats(data), weather: weather.data || {} })
  }
  const moneyNode = jsx('span', {
    'data-money': '1',
    'aria-hidden': request ? 'true' : undefined,
    style: { color: 'var(--ui-text-tertiary)', opacity: moneyLit ? 1 : 0,
      pointerEvents: request ? 'none' : undefined,
      transition: 'opacity ' + (moneyLit ? REQ_IN_MS : REQ_OUT_MS) + 'ms ease-out' },
    children: parts
  }, 'money')
  if (!request || !sid) return moneyNode
  /* The card floats over the money it replaces. The hidden money keeps the slot's width, so the bar does
   * not resize while the reading swaps -- the same no-reflow rule the charge flash follows. */
  const faint = request.error ? 'inherit' : INK_FAINT
  return jsxs('span', {
    'data-reqstage': '1',
    style: { position: 'relative', display: 'inline-block', verticalAlign: 'bottom' },
    children: [
      moneyNode,
      jsxs('span', {
        'data-req': request.error ? 'error' : '1',
        title: reqTitle(request),
        style: { position: 'absolute', left: 0, top: 0, display: 'inline-flex', alignItems: 'center',
          height: IDLE_HEIGHT, maxWidth: '100%', overflow: 'hidden', whiteSpace: 'nowrap',
          textOverflow: 'ellipsis',
          color: request.error ? 'var(--ui-danger, #e5484d)' : undefined,
          opacity: reqLit ? 1 : 0, transition: 'opacity ' + (reqLit ? REQ_IN_MS : REQ_OUT_MS) + 'ms ease-out' },
        children: [
          /* Only the name may shrink: the slot is the hidden money's width, and a long id must never push
           * the tokens or the price out of view -- the tooltip still carries the full id. */
          jsx('span', { style: { fontWeight: 600, flex: '0 1 auto', minWidth: 0, overflow: 'hidden',
            textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: request.model }, 'model'),
          jsx('span', { style: { color: faint, flex: 'none' }, children: ' · ' }, 's1'),
          jsx('span', { style: { ...MONO, color: faint, flex: 'none' },
            children: t('req.tokens', { in: tk(request.tokIn), out: tk(request.tokOut) }) }, 'tok'),
          jsx('span', { style: { color: faint, flex: 'none' }, children: ' · ' }, 's2'),
          jsx('span', { style: { ...MONO, fontWeight: 600, flex: 'none' },
            children: request.error ? t('req.failed')
              : request.est == null ? '—' : '~' + dong(request.est) }, 'cost')
        ]
      }, request.key)
    ]
  })
}

function BarTip() {
  const { data } = useUsage()
  const mode = useValue($mode)
  const sid = String(useValue($storedSession) || '')
  const { data: sess } = useSession(sid)
  const meters = metersOf(data)
  const rows = (data && Array.isArray(data.providers) ? data.providers : [])
    .filter(p => providerOn(meters, p.id) && meterOn(meters, 'section:balance'))
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 235, fontSize: 11, textAlign: 'left' },
    children: rows.length
      ? rows.map(p =>
          jsxs('div', {
            style: { display: 'flex', justifyContent: 'space-between', gap: 12 },
            children: [
              jsx('span', { style: { fontWeight: 600 }, children: p.name }, 'n'),
              jsx('span', { style: { opacity: 0.8, ...MONO }, children: tipLine(p, mode, sess) }, 'v')
            ]
          })
        )
      : [jsx('div', { children: data ? t('bar.hidden') : 'Provider usage: loading…' }, 'load')]
  })
}

/* ---------- alerts (native notification, deduped per day) ---------- */

function checkAlerts(data) {
  if (!storage || !data || !Array.isArray(data.providers)) return
  try {
    const seen = storage.get(STORE_ALERTS, {}) || {}
    const now = Date.now()
    const day = Math.floor(now / 86400000)
    let dirty = false

    const meters = metersOf(data)
    for (const p of (data.providers || []).filter(x => providerOn(meters, x.id))) {
      if (p.status !== 'ok') continue
      const m = balanceRow(p)
      if (!m || Number(m.left) > 0) continue
      const key = p.id + ':empty:' + day
      if (seen[key]) continue
      seen[key] = now
      dirty = true
      if (osNotify) {
        try {
          osNotify({ title: t('alert.title', { name: p.name }),
            body: t('alert.body', { left: money(m.left, m.cur) }) })
        } catch (e) {
          /* native notification unavailable */
        }
      }
    }

    if (dirty) {
      const entries = Object.entries(seen).filter(e => e[1] > now - 30 * 86400000)
        .sort((a, b) => b[1] - a[1]).slice(0, 80)
      storage.set(STORE_ALERTS, Object.fromEntries(entries))
    }
  } catch (e) {
    /* never break the bar over alerts */
  }
}

/* ---------- popover blocks ---------- */

function Meter({ width, color }) {
  const raw = Number(width)
  const w = isFinite(raw) && raw > 0 ? Math.max(3, Math.min(100, raw)) : 0
  return jsx('span', {
    style: { flex: '1 1 auto', height: 3, borderRadius: 3, background: FILL, overflow: 'hidden' },
    children: w > 0
      ? jsx('span', {
          style: { display: 'block', height: '100%', width: w + '%', borderRadius: 3,
            background: color || ACCENT, opacity: 0.9 }
        })
      : null
  })
}

/* The backend names each money row after the provider field it came from ('Balance', 'Purchased',
 * 'Withdrawable'), and `balanceRow()` looks rows up by that name -- so the identifier stays English and
 * only the reader-facing label is Vietnamese. A rename on the wire would silently break the lookup that
 * decides which row the bar prints. */
/* 'Balance'/Purchased/Withdrawable là tên máy của row (balanceRow() tra bằng đúng chuỗi đó), nên
 * key từ điển mang theo nó và chỉ phần hiển thị đổi theo ngôn ngữ. */
const rowLabel = m => t('row.' + (m.label || 'Balance'))

function Row({ label, value, width, meta, warn, tip, ink, blink }) {
  return jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 4px', margin: '0 -4px', borderRadius: 6 },
    children: [
      jsx('span', {
        style: { width: 72, flex: 'none', fontSize: 12, color: INK_FAINT, whiteSpace: 'nowrap',
          overflow: 'hidden', textOverflow: 'ellipsis' },
        title: label, children: label
      }, 'label'),
      jsx(Meter, { width, color: ink }, 'bar'),
      jsx('span', {
        style: { flex: 'none', textAlign: 'right', fontWeight: 600, fontSize: 12, color: ink || INK, ...MONO,
          transition: 'color 220ms ease-out',
          animation: blink ? 'hermes-ceil-blink .5s steps(2, start) 3' : undefined },
        className: warn ? HOT : undefined,
        title: tip || undefined, children: value
      }, 'value'),
      jsx('span', {
        style: { width: 96, flex: 'none', textAlign: 'right', fontSize: 11, color: INK_FAINT, ...MONO,
          whiteSpace: 'nowrap' },
        children: meta
      }, 'meta')
    ]
  })
}

function ProviderBlock({ p, mode, sess }) {
  const rows = []
  if (p.status !== 'ok') {
    rows.push(jsx('div', { style: { fontSize: 11, color: INK_FAINT },
      children: 'unavailable: ' + (p.error || 'fetch failed') }, 'err'))
  }
  const bal = balanceRow(p)
  /* Subscription quota rows come before money: a 5h window that is nearly full is the limit the next
   * call hits, while the wallet balance is what pays for calls that are not covered by a plan. */
  for (const w of p.windows || []) {
    const used = usedPercentOf(w)
    const shown = mode === 'remaining' ? 100 - used : used
    rows.push(jsx(Row, {
      label: w.label,
      value: pctOf(shown),
      tip: joinParts([t('win.used', { p: pctOf(used) }), windowEta(w.resets_at) || t('win.noReset')]),
      width: shown,
      meta: windowEta(w.resets_at),
      warn: used >= WARN_PCT
    }, 'w' + w.label))
  }
  for (const m of p.money || []) {
    const left = Number(m.left) || 0
    const today = Number(m.today_spent) || 0
    const total = Number(m.total) || 0
    /* Phiên này reads the focused conversation against the balance. The meter is the same question the
     * today meter asks -- how much of what is left this one figure would eat -- so the three tabs stay
     * comparable. A session that has spent nothing still earns its row (0đ/…), because hiding it would
     * make a fresh chat look like a broken tab. */
    if (mode === 'session' && m === bal && (!m.cur || m.cur === 'VND') && sess && !sess.error) {
      const spent = sess.dong + sess.est_dong
      rows.push(jsx(Row, {
        label: t('mode.session'),
        value: dong(spent) + (sess.est_dong ? '*' : ''),
        tip: moneyTitle(spent, 'VND'),
        width: left > 0 ? (spent / left) * 100 : 0,
        meta: '/ ' + money(left, m.cur),
        warn: left <= 0
      }, 'sess'))
      continue
    }
    /* The two modes must not print the same pair twice. Hôm nay reads today against the balance (meter =
     * today's share of what is left, so a full bar means today alone would empty the wallet); Còn lại
     * reads the balance against everything ever paid in (meter = the fraction of the lifetime top-up
     * still unused). */
    if (mode === 'used' && today > 0 && left > 0) {
      rows.push(jsx(Row, {
        label: rowLabel(m),
        value: money(today, m.cur),
        tip: moneyTitle(today, m.cur),
        width: (today / left) * 100,
        meta: '/ ' + money(left, m.cur),
        warn: left <= 0
      }, 'm' + m.label))
      continue
    }
    rows.push(jsx(Row, { label: rowLabel(m), value: money(left, m.cur),
      tip: moneyTitle(left, m.cur),
      width: total > 0 ? (left / total) * 100 : 0,
      meta: total > 0 ? '/ ' + money(total, m.cur) : '', warn: left <= 0 }, 'm' + m.label))
  }
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 3 },
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 2 },
        children: [
          jsx('span', { style: { ...section, color: INK, fontWeight: 650, fontSize: 11 }, children: p.name }, 'n'),
          jsx('span', { style: { fontSize: 11, color: INK_FAINT }, children: p.tag || '' }, 't')
        ]
      }, 'head'),
      ...rows
    ]
  })
}

/* The ceiling rows live in their own block, not inside ProviderBlock, because the numbers are a different
 * subject: the wallet block answers "what do I have", this one answers "how close did I get to the limit I
 * wrote down", and the providers it lists are the home's config.yaml ids, not the two fetchers. */
function CeilBlock({ quota, blink }) {
  const pools = (quota && quota.pools) || []
  const alertMode = (quota && quota.alert_mode) || 'percent'
  const head = jsxs('div', {
    style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 2 },
    children: [
      jsx('span', { style: { ...section, color: INK, fontWeight: 650, fontSize: 11 },
        children: t('ceil.title') }, 'n'),
      jsx('span', { style: { fontSize: 11, color: INK_FAINT },
        children: quota && quota.window_h ? t('ceil.window', { h: quota.window_h }) : '' }, 't')
    ]
  }, 'head')
  if (!quota || quota.configured === false) {
    /* An absent `quota` is an older backend, not an empty providers.json: saying "chưa nhập trần" there
     * would report a fact about the home that was never read. */
    return jsxs('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 },
      children: [head, jsx('div', { style: { fontSize: 11, color: INK_FAINT },
        children: t(!quota || quota.error ? 'ceil.unreadable' : 'ceil.none') }, 'none')] })
  }
  const rows = []
  for (const p of pools) {
    const withCeil = (p.windows || []).filter(w => w.ceiling)
    rows.push(jsxs('div', {
      style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8,
        marginTop: 4, fontSize: 11, color: INK },
      children: [
        jsx('span', { style: { fontWeight: 600 }, title: p.host || p.base_url || '',
          children: p.label || p.provider_id }, 'p'),
        jsx('span', { style: { color: INK_FAINT },
          children: joinParts([p.mode === 'pool'
            ? t('ceil.pool', { n: (p.keys || []).filter(k => k.key_id).length }) : '',
            p.at_ceiling ? t('ceil.at') : '']) }, 's')
      ]
    }, p.provider_id))
    if (!withCeil.length) {
      rows.push(jsxs('div', { style: { fontSize: 11, color: INK_FAINT, paddingLeft: 4 },
        children: [t('ceil.none'), p.host ? ' · ' + p.host : ''] }, p.provider_id + 'x'))
      continue
    }
    for (const w of withCeil) {
      rows.push(jsx(Row, {
        label: w.label || w.metric,
        value: windowValue(w, alertMode),
        tip: windowTip(w),
        width: windowWidth(w),
        ink: utilInk(w.pct),
        blink: blink && blink.key === (p.provider_id + ':' + w.metric),
        meta: alertMode === 'rpm' ? ceilPct(w.pct) : grp(w.used) + ' / ' + grp(w.ceiling)
      }, p.provider_id + ':' + w.metric))
    }
  }
  return jsxs('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 }, children: [head, ...rows] })
}

const GRID = { display: 'grid', gridTemplateColumns: '52px 1fr 58px 58px', gap: 7, alignItems: 'center' }

function RecentRow({ row, hotDong }) {
  const cost = Number(row.dong) || 0
  const total = Number(row.tok_total) || 0
  const cache = Number(row.tok_cache_read) || 0
  const fresh = Date.now() / 1000 - Number(row.ts) < 90
  const heavy = hotDong > 0 && cost >= hotDong
  const ms = Number(row.duration_ms) || 0
  return jsxs('div', {
    title: clock(row.ts) + ' · ' + (row.model || '?') + ' · ' + (row.profile || '?') +
      (ms ? ' · ' + (ms / 1000).toFixed(1) + 's' : '') +
      (row.error ? ' · FAILED' : '') + (row.billed ? '' : t('recent.unbilled')),
    style: { ...GRID, fontSize: 11, color: INK, padding: '2px 0',
      borderTop: '1px solid ' + HAIRLINE },
    children: [
      jsxs('span', { style: { ...MONO, color: fresh ? ACCENT : INK_FAINT }, children: [
        ago(row.ts), fresh ? ' ●' : ''
      ] }, 'age'),
      jsxs('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
        whiteSpace: 'nowrap', color: row.error ? 'var(--ui-danger, #e5484d)' : INK },
        children: [
          shortModel(row.model),
          row.error ? t('recent.error') : '',
          jsx('span', { style: { color: INK_FAINT, marginLeft: 5, fontSize: 10 },
            children: row.provider || '?' }, 'prov')
        ] }, 'model'),
      jsx('span', { style: { ...MONO, textAlign: 'right', color: total && cache / total > 0.5 ? ACCENT : INK_FAINT },
        title: total ? t('recent.cacheShare', { p: Math.round(cache / total * 100) }) : '',
        children: tk(total) }, 'tok'),
      jsx('span', { className: heavy || row.error ? HOT : undefined,
        style: { ...MONO, textAlign: 'right', fontWeight: 600 },
        title: moneyTitle(row.dong, 'VND'),
        children: row.dong == null ? '—' : dong(row.dong) + (row.billed ? '' : '*') }, 'dong')
    ]
  })
}

/* The store answers per-day dong only for days that had bill rows, so the gaps are filled here: a day
 * with no spending is a zero on the line, not a skipped point -- a chart that quietly drops the flat
 * days makes a quiet week look like no data at all. */
function sparkSeries(days, span) {
  const map = Object.create(null)
  for (const pair of (days || [])) map[String(pair[0])] = Number(pair[1]) || 0
  const out = []
  const now = new Date()
  for (let i = span - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
    const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
      '-' + String(d.getDate()).padStart(2, '0')
    out.push([key, map[key] || 0])
  }
  return out
}

function Spark({ series }) {
  const [idx, setIdx] = useState(-1)
  const W = 150, H = 22
  if (!series || !series.length) return null
  const max = Math.max(1, ...series.map(s => s[1]))
  const step = W / (series.length - 1 || 1)
  const pts = series.map((s, i) => [i * step, H - (s[1] / max) * (H - 2) - 1])
  const line = pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ')
  const total = series.reduce((a, s) => a + s[1], 0)
  const last7 = series.slice(-7).reduce((a, s) => a + s[1], 0)
  const read = idx >= 0 && idx < series.length ? series[idx] : null
  /* The line is 150 px wide and 14 points, so a mouse position maps back to a day by simple division --
   * no library, no measurement of the polyline. The caption swaps between "14 days · total" and the one day
   * under the cursor; both are single-line and the svg width is fixed, so hovering cannot move the popover.
   */
  const track = e => {
    const el = e.currentTarget
    if (!el || !el.getBoundingClientRect) return
    const r = el.getBoundingClientRect()
    if (!r.width) return
    const i = Math.round((((e.clientX - r.left) / r.width) * W) / step)
    setIdx(Math.max(0, Math.min(series.length - 1, i)))
  }
  const last = pts[pts.length - 1]
  return jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: 7 },
    title: t('spark.tooltip', { total: dong(Math.round(total)), last7: dong(Math.round(last7)),
      max: dong(Math.round(max)) }),
    children: [
      jsx('svg', {
        viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, 'aria-hidden': 'true',
        onMouseMove: track, onMouseLeave: () => setIdx(-1),
        style: { flexShrink: 0, overflow: 'visible', cursor: 'crosshair' },
        children: [
          jsx('polyline', { points: line, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2,
            strokeLinejoin: 'round', opacity: 0.85 }, 'l'),
          read ? jsx('line', { x1: pts[idx][0].toFixed(1), x2: pts[idx][0].toFixed(1), y1: 0, y2: H,
            stroke: 'currentColor', strokeWidth: 0.6, strokeDasharray: '2 2', opacity: 0.6 }, 'v') : null,
          jsx('circle', { cx: read ? pts[idx][0].toFixed(1) : last[0],
            cy: read ? pts[idx][1].toFixed(1) : last[1], r: 1.9, fill: 'currentColor' }, 'dot')
        ]
      }, 'svg'),
      jsxs('span', { style: { ...MONO, fontSize: 10, color: INK_FAINT }, children: [
        jsx('span', { children: read ? read[0] : t('spark.window') }, 'a'),
        jsx('span', { style: { marginLeft: 5, color: read ? INK : 'inherit' },
          title: moneyTitle(read ? read[1] : total, 'VND'),
          children: dong(Math.round(read ? read[1] : total)) }, 'b')
      ] }, 'label')
    ]
  })
}

const sessionTip = s => joinParts([
  t('tip.invoice', { v: dong(s.dong) }),
  s.est_dong ? t('tip.estimated', { v: dong(s.est_dong) }) : '',
  t('part.billed', { a: s.billed_calls, b: s.calls }),
  t('tip.session', { sid: s.sid })
])

function RecentBlock({ data, sess, mode, onOpen }) {
  const rows = (data && data.rows) || []
  const today = data && data.today
  const series = data && data.days ? sparkSeries(data.days, 14) : null
  const hotDong = rows.length
    ? Math.max(...rows.map(r => Number(r.dong) || 0)) * 0.6
    : 0
  const sessionOn = mode === 'session' && sess && !sess.error
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 4 },
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
        children: [
          jsx('span', { style: section, children: t('recent.title') }, 'h'),
          onOpen ? jsx('button', {
            type: 'button', onClick: onOpen,
            style: { fontSize: 11, padding: '1px 7px', borderRadius: 6, border: '1px solid ' + HAIRLINE,
              background: 'transparent', color: INK_FAINT, cursor: 'pointer' },
            children: 'tab Usage →'
          }, 'open') : null
        ]
      }, 'head'),
      /* One readout line, and the tab picks which one: Hôm nay reads the day, Phiên này reads the focused
       * conversation. The invoice part is the real number; an un-billed remainder rides Hermes' estimate
       * and carries the same `*` a row in the list below does, because a total that is quietly half a guess
       * is not a number to plan against. A session with no calls yet says 0đ rather than hiding -- zero is
       * the honest answer, not an absence of data. */
      sessionOn
        ? jsxs('div', {
            title: sessionTip(sess),
            style: { ...MONO, fontSize: 11, color: INK_FAINT, display: 'flex', gap: 8, flexWrap: 'wrap' },
            children: [
              jsx('span', { children: t('summary.sessionCalls', { n: sess.calls }) }, 'c'),
              sess.tokens ? jsx('span', { children: t('summary.tokens', { v: tk(sess.tokens) }) }, 't') : null,
              jsx('span', {
                style: { fontWeight: 600, color: INK },
                children: dong(sess.dong + sess.est_dong) + (sess.est_dong ? '*' : '')
              }, 'd')
            ]
          }, 'day')
        : today
          ? jsxs('div', {
              style: { ...MONO, fontSize: 11, color: INK_FAINT, display: 'flex', gap: 8, flexWrap: 'wrap' },
              children: [
                jsx('span', { children: t('summary.todayCalls', { n: today.calls }) }, 'c'),
                jsx('span', { children: t('summary.tokens', { v: tk(today.tokens) }) }, 't'),
                today.cache ? jsx('span', { children: t('summary.cache', { v: tk(today.cache) }) }, 'k') : null,
                jsx('span', { style: { fontWeight: 600, color: INK }, children: dong(today.dong) }, 'd')
              ]
            }, 'day')
          : null,
      /* The trend is the part the two-number readout cannot carry: "44.352đ hôm nay" says nothing about
       * whether today is normal. Fifteen pixels of line says whether the week is going quiet or loud. */
      series && series.length ? jsx(Spark, { series }) : null,
      rows.length
        ? rows.map((r, i) => jsx(RecentRow, { row: r, hotDong }, String(r.ts) + ':' + i))
        : jsx('div', { style: { fontSize: 11, color: data && data.error ? 'var(--ui-danger, #e5484d)' : INK_FAINT },
            /* "no calls yet" and "the store could not be read" must not look the same, or a broken store
             * spends the week passing for a quiet one. */
            children: data && data.error
              ? t('recent.storeError', { e: String(data.error) })
              : t('recent.storeEmpty') }, 'empty'),
    ]
  })
}

/* ---------- footer controls ---------- */

function ModeSelect() {
  const mode = useValue($mode)
  const seg = (key, label) => {
    const active = mode === key
    return jsx('button', {
      type: 'button',
      onClick: () => $mode.set(key),
      style: {
        padding: '1px 7px', fontSize: 11, lineHeight: '16px', cursor: 'pointer', borderRadius: 6,
        border: '1px solid ' + (active ? ACCENT : HAIRLINE),
        background: active ? FILL : 'transparent',
        color: active ? INK : INK_FAINT
      },
      children: label
    }, key)
  }
  return jsx('span', {
    style: { display: 'inline-flex', gap: 4 },
    children: [seg('used', t('mode.used')), seg('session', t('mode.session')), seg('remaining', t('mode.remaining'))]
  })
}

function IntervalSelect({ onChanged }) {
  const interval = useValue($interval)
  const [open, setOpen] = useState(false)
  const wrapRef = useRef(null)

  useEffect(() => {
    if (!open) return undefined
    const onDoc = e => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const current = INTERVALS.find(o => o.ms === interval) || INTERVALS[2]

  return jsxs('span', {
    ref: wrapRef,
    style: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 5, color: INK_FAINT },
    children: [
      jsx('span', { children: t('interval.label') }, 'label'),
      jsxs('button', {
        type: 'button',
        onClick: () => setOpen(v => !v),
        title: 'Refresh interval',
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 3, padding: '1px 6px', fontSize: 11, lineHeight: '16px',
          border: '1px solid ' + HAIRLINE, borderRadius: 6, background: 'transparent',
          color: INK, cursor: 'pointer'
        },
        children: [
          jsx('span', { children: current.label }, 'v'),
          jsx('svg', {
            viewBox: '0 0 24 24', width: 9, height: 9, fill: 'none', stroke: 'currentColor',
            strokeWidth: 2.5, strokeLinecap: 'round', strokeLinejoin: 'round',
            children: jsx('path', { d: 'm6 9 6 6 6-6' })
          }, 'caret')
        ]
      }, 'btn'),
      open &&
        jsx('div', {
          style: {
            position: 'absolute', bottom: 'calc(100% + 4px)', left: 0, zIndex: 40,
            display: 'flex', flexDirection: 'column', gap: 1, minWidth: 58, padding: 3,
            border: '1px solid ' + HAIRLINE, borderRadius: 8, background: 'var(--ui-bg-elevated, #26272b)',
            boxShadow: '0 6px 18px rgba(0,0,0,.35)'
          },
          children: INTERVALS.map(o =>
            jsx('button', {
              type: 'button',
              onClick: () => {
                $interval.set(o.ms)
                setOpen(false)
                if (onChanged) onChanged(o.ms)
              },
              style: {
                textAlign: 'left', padding: '2px 8px', fontSize: 11, border: 'none', borderRadius: 6,
                cursor: 'pointer', color: INK,
                background: o.ms === interval ? FILL : 'transparent'
              },
              children: o.label
            }, o.ms)
          )
        })
    ]
  })
}

/* ---------- popover ---------- */

function UsagePanel() {
  const { data, isError } = useUsage()
  const { data: live } = useRecent()
  const sid = String(useValue($storedSession) || '')
  const { data: sess } = useSession(sid)
  const qc = useQueryClient()
  const mode = useValue($mode)
  const [spinning, setSpinning] = useState(false)
  /* The cooldown map lives in storage, not in a ref: the popover unmounts when the user closes it, and a
   * blink that re-fires every time it reopens is not a 10-minute cooldown but a greeting. */
  const seenBlink = useRef(null)
  const blinkTimer = useRef(null)
  const [blink, setBlink] = useState(null)
  if (!seenBlink.current) {
    let stored = {}
    try { stored = (storage && storage.get(STORE_BLINK, {})) || {} } catch (e) { stored = {} }
    seenBlink.current = stored
  }

  useEffect(() => {
    if (!data || !data.quota) return
    const now = Date.now()
    const meters = metersOf(data)
    const hit = blinkOf((data.quota.pools || []).filter(p => providerOn(meters, p.provider_id)),
      now, seenBlink.current)
    if (!hit) return
    try {
      if (storage) {
        const entries = Object.entries(seenBlink.current)
          .filter(e => Number(e[1]) > now - 2 * CEIL_COOLDOWN_MS)
          .sort((a, b) => b[1] - a[1]).slice(0, 80)
        storage.set(STORE_BLINK, Object.fromEntries(entries))
      }
    } catch (e) {
      /* no storage available -- the cooldown stays for this session only */
    }
    setBlink(hit)
    if (blinkTimer.current) clearTimeout(blinkTimer.current)
    blinkTimer.current = setTimeout(() => setBlink(null), CEIL_BLINK_MS)
  }, [data])

  useEffect(() => () => { if (blinkTimer.current) clearTimeout(blinkTimer.current) }, [])

  useEffect(() => {
    wireLiveFeed()
  }, [])

  const refresh = () => {
    if (spinning) return
    setSpinning(true)
    /* The manual refresh answers all three the popover shows, session included -- otherwise the spinner
     * settles and the number the user just clicked to update stays whatever the last poll saw. */
    const jobs = [fetchUsage(true), fetchRecent()]
    if (sid) jobs.push(fetchSession(sid))
    Promise.all(jobs)
      .then(([usage, recent, fresh]) => {
        qc.setQueryData(USAGE_KEY, usage)
        qc.setQueryData(RECENT_KEY, recent)
        if (fresh) qc.setQueryData([...SESSION_KEY, sid], fresh)
      })
      .catch(() => {})
      .then(() => setTimeout(() => setSpinning(false), 600))
  }

  const meters = metersOf(data)
  const provs = (data && Array.isArray(data.providers) ? data.providers : [])
    .filter(p => providerOn(meters, p.id) && meterOn(meters, 'section:balance'))
  const cards = []
  provs.forEach(p => cards.push(jsx(ProviderBlock, { p, mode, sess }, p.id)))
  if (isError) {
    cards.push(jsx('div', { style: { fontSize: 11, color: INK },
      children: 'Backend unreachable. Enable the plugin and retry.' }, 'down'))
  }
  /* Only once a payload exists: "no ceiling typed" is a fact about the home, while a silent gap while the
   * first poll is in flight would print that fact before anything was read. */
  if (data && data.quota && meterOn(meters, 'section:ceilings')) {
    const pools = (data.quota.pools || []).filter(p => providerOn(meters, p.provider_id))
    /* An empty pool still renders the block: it carries the sentence that says no ceiling was typed and
     * where to type one. Hiding it made a never-configured home look like a section that failed to load. */
    cards.push(jsx(CeilBlock, { quota: { ...data.quota, pools }, blink }, 'ceil'))
  }
  if (!data || meterOn(meters, 'section:recent')) {
    cards.push(jsx(RecentBlock, {
      data: live,
      sess: sess,
      mode: mode,
      onOpen: typeof host.navigate === 'function' ? () => host.navigate('/resetwatch') : null
    }, 'recent'))
  }
  /* The backend converts dollar and yuan balances to dong, which is the unit the account that pays
   * for these calls is denominated in. Say what it converted at: the figure is an approximation of a
   * provider's own number, and a rate that is silently wrong is worse than a rate that is visibly old. */
  let fxLine = null
  if (data && data.fx && data.fx.usd_vnd) {
    fxLine = jsx('div', {
      style: { fontSize: 11, color: INK_FAINT, ...MONO },
      children: joinParts([t('fx.line', { usd: dongVnd(data.fx.usd_vnd) })
        + (data.fx.cny_vnd ? t('fx.cny', { v: dongVnd(data.fx.cny_vnd) }) : '')
        + (data.fx.stale ? t('fx.stale') : ''), data.fx.source || ''])
    }, 'fx')
  }

  const stamp = data
    ? t('footer.updated', { at: hhmm(data.fetched_at) })
    : isError ? 'unreachable' : 'loading…'

  return jsxs('div', {
    style: { display: 'flex', width: 344, flexDirection: 'column', gap: 10, padding: '11px 12px 10px',
      fontSize: 12, color: INK },
    children: [
      jsx('style', { children: '@keyframes hermes-usage-spin{to{transform:rotate(360deg)}}'
        /* Three beats, then silence: a CSS animation with a fixed iteration count costs no re-render, so a
         * blink cannot keep the popover repainting after its moment has passed. */
        + '@keyframes hermes-ceil-blink{50%{opacity:0.2}}' }, 'kf'),
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
        children: [
          jsx('span', { style: { fontSize: 12, fontWeight: 650 }, children: 'Provider Usage' }, 'title'),
          jsxs('span', {
            style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, color: INK_FAINT },
            children: [
              jsx('span', { style: MONO, children: stamp }, 't'),
              jsx('button', {
                type: 'button',
                onClick: refresh,
                title: 'Refresh usage',
                'aria-label': 'Refresh usage',
                style: {
                  display: 'inline-flex', width: 21, height: 21, alignItems: 'center', justifyContent: 'center',
                  border: '1px solid ' + HAIRLINE, borderRadius: 7,
                  background: 'transparent', color: INK, cursor: 'pointer'
                },
                children: jsx('svg', {
                  viewBox: '0 0 24 24', width: 11, height: 11, fill: 'none', stroke: 'currentColor',
                  strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
                  style: spinning ? { animation: 'hermes-usage-spin .7s linear 2' } : undefined,
                  children: [
                    jsx('path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }, 'p1'),
                    jsx('path', { d: 'M21 3v5h-5' }, 'p2'),
                    jsx('path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }, 'p3'),
                    jsx('path', { d: 'M8 16H3v5' }, 'p4')
                  ]
                }, 'icon')
              }, 'refresh')
            ]
          }, 'right')
        ]
      }, 'head'),
      ...cards.map((node, i) => jsx('div', { style: card, children: node }, 'card' + i)),
      fxLine,
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
          borderTop: '1px solid ' + HAIRLINE, paddingTop: 7, fontSize: 11 },
        children: [
          jsx(IntervalSelect, { onChanged: () => qc.refetchQueries({ queryKey: USAGE_KEY }) }, 'int'),
          jsx(ModeSelect, {}, 'mode')
        ]
      }, 'foot')
    ]
  })
}

/* ---------- registration ---------- */

const ICON = jsx('svg', {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  style: { width: 12, height: 12, display: 'block' },
  children: [jsx('path', { d: 'm12 14 4-4' }, 'a'), jsx('path', { d: 'M3.34 19a10 10 0 1 1 17.32 0' }, 'b')]
})

export default {
  id: 'provider-usage',
  name: 'Provider Usage',
  description: 'Vilao wallet plus the five most recent model calls, in the status bar.',
  register(ctx) {
    if (!storage) bindStorage(ctx.storage)
    try {
      osNotify = ctx.os && typeof ctx.os.notify === 'function' ? ctx.os.notify.bind(ctx.os) : null
    } catch (e) {
      osNotify = null
    }
    try {
      rest = ctx.rest || null
    } catch (e) {
      rest = null
    }
    // Subscribe at registration, not inside the popover: the event is dropped when nobody listens, so a
    // subscription created on open can never warm anything before the panel is drawn.
    wireLiveFeed()
    ctx.register({
      id: 'status',
      area: STATUSBAR_AREAS.right,
      order: 40,
      data: {
        id: 'provider-usage',
        icon: ICON,
        detail: jsx(BarDetail, {}),
        variant: 'menu',
        menuAlign: 'end',
        menuClassName: 'w-auto border-(--ui-stroke-secondary) p-0',
        menuContent: () => jsx(UsagePanel, {}),
        title: jsx(BarTip, {}),
        toggleLabel: 'Provider usage'
      }
    })
  }
}
