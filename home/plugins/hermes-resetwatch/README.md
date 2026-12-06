# Usage (plugin id `hermes-resetwatch`, route `/resetwatch`)

> **Locally built, locally patched — nothing here comes from the catalog.** The store, the matcher and
> the page are all this machine's code. The app loads its renderer from
> `desktop-plugins/hermes-resetwatch/plugin.js`, which is a **copy that does not reliably re-publish
> itself** (measured: some writes appeared within seconds, later ones never did). Edit the source, then
> `cmp -s` the two and `cp` by hand when they differ.

Per-model call log and cost charts for Hermes Desktop: every provider Hermes called, with the real dong
from the vilao bill attached to it.

## What the tabs are

Order and names are a contract, checked by `scratch/render_check.mjs` (`TAB_ORDER`) because the number keys
`1`-`10` follow it, and the last three tabs are click-only. Naming rule for everything on the page: **`<what> · <instrument> · <window>`** — a
figure says whether Hermes logged it, vilao billed it, or ollama.com totalled it, and a window appears in a
label only when it is fixed (`scratch/labels_wave1.md`).

| # | Tab | Question it answers | Route |
|---|---|---|---|
| 1 | **Live** | every call, newest first, filterable and paged (100/page), on the shared time window | `/calls` |
| 2 | **Log** | what Hermes' own log says per model and per session, not only what vilao billed | `/log`, `/sessions` |
| 3 | **Hoạt động** | Hermes' own counters: sessions per surface, background work, tools, skills | `/activity` |
| 4 | **Xu hướng** | which days cost what, and the year at a glance | `/summary?days=` (day rows + day×model matrix) |
| 5 | **Hạn mức** | measured request rate per provider, against the ceiling you typed (the free tiers publish no usage API) | `/rate`, `/quota` |
| 6 | **Ví vilao** | the vilao balance, per-key spending, top-up history, the ollama cloud meter | `/balance`, `/topups`, `/ollama` |
| 7 | **Keys** | one consumer key's price book and usage, subscribe/remove a model, plus the health of every configured Ollama key | `/keys/detail`, `POST/DELETE /keys/{id}/subscriptions`, `/keys/health` |
| 8 | **Tài khoản** | every vilao account the store has actually charged: wallet, burn, run-out, remarks — registry CRUD | `/accounts`, `/accounts/summary`, `/accounts/discover` |
| 9 | **Model của tôi** | per model: what it cost, how often it ran, which keys were billed to it | `/my-models` |
| 10 | **Bảng giá** | the whole marketplace (≈900 offers), what moved since yesterday, and subscribe a model to a key | `/catalog`, `POST /keys/{id}/subscriptions` |
| 11 | **Đối chiếu giá** | which model the third tier paired with which price: applied, shadowed by a higher tier, or still unmatched — with one-click suggestions that become a confirmed alias | `/pricing/matches`, `POST /pricing/alias` |
| 12 | **Cài đặt** | the one file both surfaces read: currency, language, status-bar sections/meters, ceiling style, and ceilings for any provider (native included) | `/settings`, `/providers` |

Pricing has three tiers, in this order: **the vilao bill** (real dong, never overwritten) → **what Hermes read from provider metadata** → **a reference table** (OpenRouter + models.dev, cached on disk, refreshed weekly) for providers that publish nothing. `free/<model>` names price at 0 like `:free`; a model the table spells differently can be mapped with `pricing.save_alias` (`plugin-data/resetwatch/pricing/aliases.json`). Re-price is the pass that fills tier 3 — after a table refresh, rows that matched but were never repriced still show a dash until it runs. **NULL means "never priced" and 0 means "priced at zero"**: re-price stamps the zero onto unpriced free/zero-price rows instead of treating `NULL == 0` as unchanged, and the hook prices `free/` and `:free` names at 0 immediately, so a free call never waits for a manual pass to stop printing `—`. Coverage measured 2026-10-29: 123 of 125 provider–model pairs priced; the two exceptions have 0 tokens and 0đ (a retired model absent from every source, and invoice rows with no model name). The Log tab's `nguồn giá` column names the tier of every figure, and Cài đặt has the table's age plus a *Định giá lại* button that only fills rows with no bill and no Hermes price (idempotent; run it twice and it changes nothing). Routes: `/pricing`, `/pricing/matches`, `POST /pricing/reprice`, `POST /pricing/alias`. The **Đối chiếu giá** tab is the audit of this: **one row per home × provider × model**, because the same id billed on vilao and estimated through kilo are two routes with two answers (measured 2026-10-30: 150 scopes over 84 ids, 30 ids running on more than one route, 6 homes, 19 providers). Each row names its home and provider, the canonical id it matched, the source, the two prices, and the tier that paid for that route; the header keeps totals apart (priced by the table, matched only as a cross-check because the bill or Hermes already pays, or unknown). An unknown model carries its nearest candidates; a first click arms one, a second confirms, the alias is written to `aliases.json` and the reprice runs immediately. Only a canonical id present in the current table can be saved, so a typo cannot invent a price. "Unmatched" means **no tier priced the model**: a model the table cannot name but whose calls carry an invoice or a Hermes estimate is listed as `bill`/`hermes`, because a red row beside money that was already charged would be false. Suggestions are deduplicated by model but list every route the id ran on. The header separates **scopes** (home × provider × model) from **models** (unique ids) so a duplicate-heavy account does not read as missing coverage.

`1`-`9` number the tabs (the rest are click-only); the count is printed in the page footer and asserted by the harness, so a tab
added without its row here turns a gate red rather than quietly renumbering the shortcuts.

Interactions worth knowing:

- **Keyboard** — `[` `]` page, `/` focus the filter, `1`-`9` switch tab, `Esc` close. Keys
  are inert while a field has focus, and no modifier is taken.
- **Click a header** to sort (numeric columns sort numerically; a second click reverses, a third clears).
  Sorting happens before paging, so "the 10 cheapest offers" means the ten cheapest, not ten of a page.
- **Click a year-grid square** to open the Live tab filtered to exactly that day. Clicking a model name
  filters the log to that model.
- **Truncated text is hover-readable.** A grid cell that truncates and names no title of its own exposes its
  full value as the browser title; columns with a richer title (full model id, price split, origin) keep it.
  The heatmap tooltip lists full model ids rather than shortened ones. The tab strip wraps instead of
  clipping in a narrow window.
- **CSV** exports the column list the table is actually showing, for the rows the filter matched.
- **Subscribe/remove**: subscribing happens in Bảng giá, because a subscription is an **offer** (seller +
  model), not a bare model id. Pick the destination key in the toolbar, press *Đăng ký* beside the offer,
  and confirm; the request carries the offer's `provider_id` and `model_id` to
  `POST /api/v1/user/llm/keys/{key}/subscribe`, exactly as the console does. The write carries the `account` that owns the picked key (from `/keys`), so a stale root `.env` cannot send another account's PAT; if vilao asks for a transaction password, the toolbar's password box is sent with that one request only (never stored). A 401 now carries vilao's own message, not just the status. Keys keeps per-row removal
  (the subscription id is already there) and points at Bảng giá for subscribing. Both writes are
  two-step; the backend refuses any body without `confirm: true`, and a rejected write now shows vilao's
  own HTTP status and message. Tested offline only (intercepted HTTP); no subscription has ever been
  created on the real account.
- **Provider ceilings** accept any provider id, not only the ones `config.yaml` declares: the picker lists
  config providers first, then every provider the store has measured, and a text box adds one by hand
  (`openai`, `anthropic`, …). A typed id carries no host — endpoint provenance still comes only from the
  home's config — and `Hạn mức` starts measuring it as soon as that provider has calls. Hermes reports a
  generic `provider='custom'` for an OpenAI-compatible endpoint even when the session names `apinex-ai`;
  the observer maps `base_url` back to the one config id on that host, so a ceiling saved on the named
  provider actually receives the traffic (a shared host with two ids is refused, not guessed).
- **Ceiling reset** is per provider: `rolling` (the worst trailing window), `window` (usage inside the
  trailing minute/hour/24 h, so old calls age out) or `clock` (**default**). In `clock` mode RPM/TPM
  count the current minute, RPH/TPH the current clock hour, and TPD the day that started at the chosen
  `reset_hour` (0-23, default 0). Token ceilings count **in + out + cache_read + cache_write** — every
  token a provider's rate limit charges, including the cached prefix a call re-reads; reasoning is not
  added on top because the chat/Anthropic/Codex wire shapes already include it in `completion_tokens`.
  The Hạn mức table prints the mode, each metric tooltip prints
  `reset HH:MM`, and `peak` is still carried beside the period figure for every mode. Both surfaces
  refetch exactly at the earliest `reset_at` (`QuotaTab` invalidates `/quota`, the status bar
  invalidates `/usage`), so minute/hour figures drop to zero on the boundary instead of waiting for the
  next 5-minute poll. A window with no ceiling still shows what it used (`7 · chưa nhập trần`).
- **Status bar** (`Cài đặt` → `Thanh trạng thái`) hides the balance block, the ceiling block, the recent
  block, or a single provider. The switch is stored in `settings.meters` (`section:*`, `provider:*`) and
  the popover plus the bar text obey it on the next poll; alerts for a hidden provider stop too.
- **Columns** in the Models tab: three low-signal columns start hidden and the choice is remembered.
- **đổi giá** appears once the store holds two days of catalogue snapshots; it compares net prices
  (after promo) per offer, and reports offers that appeared or disappeared.

## Language: both surfaces, one dictionary per file

`Cài đặt` → `Ngôn ngữ` switches the status bar **and** every table on the page; no reload. The dictionary
has two halves inside each renderer, because the Desktop host evaluates a plugin from a blob URL and
rejects relative imports (see `scratch/specs/2026-10-27-wave1-plan.md`, "Đợt 7b"):

- named keys (`tab.live`, `set.currency.note`, `mcol.in`) for controls, tabs, columns and sentences with
  `{var}` placeholders. Column labels are keys in the data and are translated where they are drawn, so a
  language switch does not need a remount;
- **source keys**: a Vietnamese sentence is the key itself, so an inline string is translated by wrapping
  it in `t('…')`. `TXT.vi` is filled from those keys at load, keeping the parity check two-way.

Gates: `scratch/i18n_page_scan.py` counts Vietnamese literals outside `t()` and **exits 1 above zero**
(the ratchet; 554 → 0 on 2026-10-29); `i18n_page_check.mjs` asserts parity and that every literal passed
to `t()` has an English entry; `i18n_en_render.mjs` renders all twelve tabs in English with fixture data and
fails on Vietnamese left in the DOM (excluding `đ`, data words, and the name "Tiếng Việt"). Vietnamese
prose produced by the backend (`remarks` on the Accounts tab) is data, not UI, and stays as the backend
wrote it. A few long tooltips are assembled from translated fragments, so English word order there can
read slightly Vietnamese; the render gate checks language, not grammar.

## What the calendar shades, and why it is not money

The GitHub-style year grid shades by **requests per day**, on four quantile cuts of the days that carry
traffic — not by `dong / peak`. The old ramp had one ink colour and pegged its scale to the single most
expensive day of the year, which fails in both directions on real data: one expensive day flattens every
normal day onto the 0.15 floor, and while no outlier exists the same days all sit near 1.0. Measured on
this store (43 days of 2026, peak 23.149đ, median 2.015đ, peak day 4.377 calls, median 622): the median
day rendered at 0.087 of peak, i.e. pinned to the floor, so most of the year looked identical. The request
bands distribute as 9 / 9 / 8 / 9 / 8 days across the five levels, top band 18.6% — and it stays ~20%
however the account grows, because the cuts are recomputed from the window on every render. Money did not
move: it leads the cell's tooltip, alongside the day's top three models.

## Money on screen: one unit, chosen in one place

Every number leaves the backend in **dong**, because that is the unit the ledger and the invoice speak.
Only the printing end converts: `fmtMoney()` in this plugin's renderer and `money()` in the status-bar
plugin both read the same `settings.json` (`Cài đặt` → `Đơn vị tiền`), so the two surfaces cannot show the
same wallet in two units. Under `USD` the dong original stays visible — in a `title` on table cells and
Stat cards (`moneyTip`), and inline on the hover card (`moneyText`), which is `pointer-events:none` and so
could never show a tooltip. The conversion happens at the rate the backend already caches and shares
(`fx.py`, 6 h TTL), and sub-cent amounts keep four decimals: `0,00 USD` would read as "this model is free".

Provider-usage carries the settings on its `/usage` payload rather than polling a second endpoint, so the
status bar changes unit with the next poll it was making anyway. It also refuses to re-convert: only a row
whose `cur` is dong may be re-united, never an ollama row that arrived in dollars.

The model tables show **one money column**, not a real column plus an estimate column: `moneyOf` adds the
invoice and the priced estimate (`usd × rate`), a `*` marks that part of the figure is estimated, and the
tooltip splits the two. This is deliberate — the owner asked to treat the reference price as money where
neither the bill nor Hermes' metadata knows one, so a priced model no longer shows a lone dash. A free
model prints `0đ`; only a row with neither money nor a price prints `—`.

The same rule holds **everywhere money is shown**, not only in those tables: the year heatmap cell, its
hover (`2.000đ (vilao 600đ + ước tính 1.400đ)`, models ordered by the combined figure), the Trend cards /
chart / daily bars, the Log money card and its per-session column, and the Quota provider column all read
`dong + usd × rate`. The real wallet balance deliberately does not: it is the invoice, and adding an
estimate to it would make the number that must match vilao disagree with vilao.

## Reading the page with the mouse

- **Line charts** (Trend, Log) are hover-readable: the pointer's x maps straight back to a day index —
  the geometry is already `pad + i * step` in viewBox units — and the caption under the chart swaps
  between "rê chuột để đọc từng ngày" and that day's values for each series. A dashed marker and a dot
  track the point. The caption row has a reserved `minHeight`, so reading a value never shifts the chart.
- **Models rows** open a card under the hovered offer with the **Vilao SVG-render check** (`has_svg_test`,
  `last_test_score`, `last_test_status`, `last_test_at`) plus success rate, request and failure counts,
  health-check latency, prices and the seller. The check is how Vilao tells an authentic model from a
  substituted one: a real upstream answers the reference image test. The three labels — `đạt` (≥80),
  `nghi ngờ` (50-79), `không đạt` (<50) — are **this page's reading of the number, not Vilao's wording**,
  so the raw score, status and date always sit next to the label and the bands can be argued with.
  "chưa có kiểm định SVG" is stated as its own case: at integration 799 offers carried the field, only 112
  carried a score and 4 were `failed`, so collapsing "never tested" into "failed" would smear most of the
  marketplace. The card is `pointer-events: none` — a card that could catch the pointer would fight the
  row for the hover and flicker.

## How the numbers stay honest

Two feeds land in one SQLite file (`<root>/plugin-data/resetwatch/calls.sqlite`, shared by all five
profile homes through junctions):

- `source='hook'` — Hermes' observer hooks: every provider, token shape as Hermes reports it
  (input + output), USD estimate from the internal price book.
- `source='bill'` — vilao's billing API: real dong, billed token shape (input + output + cache read).

`match_rows()` pairs a charge to a call by model key and nearest timestamp, and the dong then lives on
the *call* row. Consequences the code depends on:
- A đ/1M price must divide by the **billed** shape (`tok_in + tok_out + tok_cache`), not `tok_total`.
  Measured on one call: 3,145 tokens locally against 110,665 billed.
- The empty `profile` bucket is the billing feed, which belongs to the account, not to a home. The page
  labels it `hóa đơn`; `-` means "a row we cannot attribute".
- Never re-ingest a charge that already paired — the pair folds it into the call row, so the check is
  against `bill_request_id` on the call, not only the bill table.
- **Summing the two feeds is the invoice, not a double count.** Pairing deletes the bill row, so any given
  charge exists on exactly one feed. Measured 2026-10-27 on this store: `source='bill'` 147.702,02đ +
  `source='hook'` 42.285,89đ = **189.987,91đ**, against `/account/balance` saying
  `balance 6,40đ` + `used_balance 189.993,60đ` = 190.000,00đ ever topped up. Reading only
  `source='bill'` therefore reports the *unpaired remainder* and loses ~22% of what the account paid — the
  mistake an earlier round of this plugin made, and `scratch/models_columns_check.py` now asserts against.
  Where a number needs provenance rather than a total, `my_models()` exposes it as `matched_dong` (paired
  onto a logged call) and `bill_only_dong` (never paired), and those two add up to `dong` on every row.

### Who pulls the bill

`usage_bill.auto_pulse` is the only background job in this plugin, and it is the reason the status bar can
print a price at all: the pairing lives in the pull, so a feed that only refreshes when a tab is open
leaves every new call at `local_only` with no dong. After a call is recorded, the hook schedules one pull
of the newest two bill pages on a daemon thread, 12 s late because vilao writes the charge after the
response finishes.

Three things bound it. The window is 90 s per process and the claim for it is stored in `meta`
(`bill_pulse_at`, via `claim_slot`), so the five profile homes share one pull per window instead of each
paging the same bill. One thread at a time, enforced by a non-blocking lock. And nothing on the turn's
critical path does IO for this: the gate is two float comparisons, measured at +0.07 ms per call
(1.35 ms → 1.42 ms, same process, warm store). Every request is a GET; the token is full-scope, so this
module never posts.

## The rollups

`day_stats` (day × home × feed) and `day_model_stats` (day × home × feed × model) are derived tables,
rebuilt inside the same transaction as every write to `calls` (`touch_days`). Aggregates are stored raw
(`ms_sum`/`ms_n`, not an average) so re-grouping across days or models stays exact.

`rollup_consistent()` fingerprints `calls` (rows, billed dong, newest rowid — over the days the rollup
can describe) and `ensure_rollups()` rebuilds when they disagree, which is how a row written by an older
build or a crash between write and rebuild gets counted instead of silently missing. There is no memo:
the rollup *is* the cache, and reading it is ~1 ms for a year.

`catalog_prices` is the price watch — one row per (day, offer), written by `/catalog` when the
marketplace is read, pruned to `CATALOG_RETENTION_DAYS`.

## Traps this code has already been bitten by

1. Plugin modules load by **file path**: `from . import x` fails; import by the names the loader uses.
2. A pooled SQLite connection in legacy isolation mode serves the snapshot it read at startup forever —
   hence `isolation_level=None` plus explicit `BEGIN IMMEDIATE`.
3. An index over `date(ts,…)` cannot exist; the `day` column has to be stored, and any index on it must
   be created *after* `ALTER TABLE … ADD COLUMN day`, or a migrated store fails with `no such column`.
4. `children` belongs in the props object. `jsxs('div', {…}, [ … ])` puts the array in the **key** slot
   and renders an empty element — which is why the render harness asserts a marker string per tab.
5. A `HERMES_HOME` inside the install root resolves back to the root, so a probe run there writes into
   the live store. Use a temp home.
6. Bill replay can delete rows; a prune that does not rebuild the days it emptied leaves a Trend square
   that never fades.
7. Windows: an open SQLite handle blocks temp-dir deletion, so tests call `close_connections()`.
8. The console is cp1252; Vietnamese assertion text must survive `stdout.reconfigure(utf-8)`.
9. **An account is its `/account/me` id, never its env name.** Five homes here carry one PAT, so keying an
   account by profile label would bill the same invoice five times and split one wallet across five names.
   `bill_account` stores the id; the label is display-only, because labels are editable and history is not.
10. **The cache key must carry the account.** A single-slot keys cache after wave 2 serves account B account
    A's key list — a wrong name beside someone else's money, with no exception to notice.
11. **A pulse must not rewind a deep walk.** `bill_page` is one cursor per account (`cursor_key(account)`);
    a pulse that wrote the shared cursor dragged an in-flight 365-day backfill back to page 1.
12. **`unknown` is a real bucket.** Most of this store's history was ingested before attribution existed;
    hiding it makes the per-account table disagree with the wallet. It is shown, named, and included in
    the sum that the money invariant checks. On 2026-10-29 this install adopted that history once the
    registry existed: all five homes resolved to the same account via `GET /account/me`, so 41,563 bill
    rows and 1,920 matched call rows were tagged to it (`scratch/adopt_orphan_bills.py`, guarded to
    exactly one enabled account, DB copied first, rollups rebuilt). The total stayed **189.987,91đ** and
    this install's bucket is now empty; the row still exists for an install that has not adopted yet.
13. **Tagging belongs where a page becomes rows** (`iter_pages`), not inside `ingest`. Measured on the live
    invoice 2026-10-28: a pulse that re-read 100 charges (`stored=0`, ids already known) left every row
    with `bill_account` NULL, because the pulse walks `pull_recent`, which never passes through `ingest`.
14. Two files in this plugin are **CRLF** (`desktop/plugin.js`, `usage_bill.py`) and one is mixed no more —
    `settings.py` was normalised to CRLF on 2026-10-28 after edits quietly introduced LF lines and a
    mutation anchor matched zero times.
15. **Subscribe is a v1 user write, not a v2 list route.** The public console sends
    `POST /api/v1/user/llm/keys/{key}/subscribe` with `{provider_id, model_id}`; removal is
    `DELETE .../subscribe/{subscription_id}`. The GET list lives on v2 and works, which made the wrong
    write path look plausible — it answered 404 and the page showed "unreachable" for a day. A model_id
    alone cannot name an offer because the same model is sold by several providers; the row's
    `provider_id` (marketplace UUID) is required. The catalog cache carries it, and a cache written before
    that field existed is re-read instead of served with the hole.
16. **One money column is a product decision, not a formatting detail.** `moneyOf = dong + usd × rate`;
    the invoice and the priced estimate are disjoint per row (pairing folds a bill into its call and
    deletes the bill row), so adding them cannot double-count. The `*` and the tooltip keep the estimated
    share visible; do not "fix" the sum back into two columns.

## Tests

```
hermes-agent/venv/Scripts/python.exe -m pytest tests/            # 238 cases across both plugins
node ../../scratch/render_check.mjs                              # every tab, in dong and again in USD
node ../../scratch/accounts_render.mjs                           # the Tài khoản tab, three data shapes
node ../../scratch/providers_render.mjs                          # the provider ceiling block + saved ids
node ../../scratch/subs_browser.mjs                              # subscribe/remove in Keys and Bảng giá
node ../../scratch/settings_browser.mjs                          # add a provider id + status-bar switches
node ../../scratch/pool_render.mjs
node ../../scratch/key_health_check.mjs                              # the Ollama key status card, four states
node ../../scratch/kh_browser.mjs                                   # that card in a real browser, incl. the refresh click                               # the Hạn mức pool + per-key table
node ../../scratch/models_columns.mjs                            # the price list and the models table
node ../../scratch/estimate_spend.mjs                            # estimate = spent in heatmap/cards/tables
node ../../scratch/tooltip_check.mjs                             # clipped cells keep a hover title
node ../../scratch/matches_browser.mjs                           # the price-match tab: two-click alias, refusal
node ../../scratch/verify_all.py                                 # the whole gate set in one report
hermes-agent/venv/Scripts/python.exe scratch/wave2_acceptance.py  # six measured acceptance checks
```

The gate runs on the **app venv** (`hermes-agent/venv/Scripts/python.exe`), not `py -3.13`: a system python
cannot import `hermes_constants`, so the modules under test fall back to path guesses and write into the
live `plugin-data/` (measured 2026-10-27 — see trap 5).

`scratch/dump_fixtures.py` writes `fixtures.json` from the running backend so the harness sees the
shapes the routes really return, and `scratch/render_check.mjs` fails (exit 1) on a tab that renders
`undefined`, `NaN`, `[object Object]`, or none of its expected marker.
