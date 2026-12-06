# Provider Usage

> **This copy is locally patched — do not update it from the catalog.**
> Everything below documents the upstream plugin. On this machine the fetcher list is trimmed to
> **Vilao AI** only, because every other provider this account calls is a free tier that publishes no
> usage endpoint and sends no `x-ratelimit-*` header, so those probes could never answer. The popover
> instead shows the five most recent model calls (read from the Usage page's shared store, refreshed by
> the call event and polled on the picker's cadence, 5 s by default) and today's token and dong totals,
> above a **14-day dong trend** drawn from the store's per-day rollup — no chart appears when the store
> predates that rollup, because the fallback would re-bucket 42k rows on a five-second poll;
> the **Còn lại** mode reads `<balance>/<lifetime top-up>`. Money leaves the backend in whole dong and
> nothing renders a dollar sign. The **Hôm nay**/**Còn lại** toggle replaces the old Used/Remaining labels.
> Re-installing from the catalog overwrites all of it.

Per-provider quota and balance readout in the Hermes desktop status bar. **This install tracks three
meters**: **OpenAI Codex** (ChatGPT subscription 5h/Session and 7d/Weekly windows), **Vilao AI** (the
wallet, in dong) and **Ollama cloud** (USD balance). The upstream plugin's other cards (OpenCode Go,
OpenRouter, Anthropic, Copilot, Nous, Z.AI, Kimi, MiniMax, DeepSeek) are retired here because no
credential for them exists on this machine; the table below documents what upstream could read.

Providers appear only when their credentials are usable; unconfigured
providers are omitted from the panel entirely.

## Screenshots

![Provider Usage panel](media/panel.png)

![Status bar](media/status-bar.png)

![Near-limit alert](media/notification.png)

## What it shows

- **Status bar**: the providers you pick with the eye toggles, e.g.
  `opencode 6% · codex 2% · openrouter $0.32` (5h windows for quota providers,
  key-cap figure for OpenRouter; flips with Used/Remaining). Until a toggle
  is touched, only the first provider shows.
- **ChatGPT/Codex subscription windows**: a Codex row prints its used percentage in the bar (`codex 4%`)
  and its windows in the popover, each with a reset countdown. The fetch is read-only: Hermes' Codex
  sign-in first (the picker's read-only account-usage path), then the Codex CLI's `~/.codex/auth.json`;
  the token only goes to the fixed `chatgpt.com` usage endpoint and is never shown or stored. Window
  labels come from the advertised `limit_window_seconds` (`5h`, `7d`, `30d`); Hermes' positional
  Session/Weekly word is kept only when the payload omits a duration. This is how a Free plan's single
  30-day window avoids being printed as a false `5h` session. A window at 80%+ tints the row.
- **Smart status bar**: the number box belongs to whoever is being charged. When a poll shows a balance
  provider's today-spend *rising*, its deduction (`−743đ`, amber) takes the box, then the normal figure
  returns. The trigger is money leaving, not a call ending — a call's charge reaches the invoice seconds
  later, and flashing a spend for a call that failed or has not been billed yet would train the reader to
  ignore the flash. Several providers charged between the same two polls **queue up** in provider order,
  each held for at least 200 ms (1.2 s normally) instead of collapsing into one. The amount lives in its
  own `inline-block` with tabular numerals reserving the wider of the two strings, so the swap cannot
  reflow the status bar.
- **Request cards in a focused session**: a completed main call replaces the vilao/ollama numbers for a
  beat with the model name, tokens in/out and the Hermes estimate (`free/kimi-k3 · ↑57,0k ↓30 · ~260đ`);
  a card with no estimate prints `—`, and a failed call is red and says `lỗi`. Cards are fed by the
  Usage plugin's live call event (the payload already carries every field), and only a call from the
  focused session counts -- another profile's row, or an auxiliary call (compression, title, embedding),
  never takes the bar. Several calls arriving together **queue**, each shown for at least 300 ms; a lone
  card holds 1.1 s and the hold shrinks as the backlog grows (800/650/500/350 ms). The money stays in the
  layout under the card, so the swap cannot resize the bar. With no session focused the idle line is
  untouched.
- **Red beats**: a ceiling that is first reached pulses the row red twice (~0.9 s), with the same ten-minute
  per-window cooldown as the popover; a provider that flips from answering to failing pulses red on the
  transition only, never on every poll. The pulse removes the colour transition so the first frame is
  already red rather than a slow fade.
- **Idle = one short famous line, in the bar's own type**: while no conversation is focused, the slot keeps a
  fixed 156x18 box and shows a single sentence -- no panel, no icon, no second size. It inherits the bar's
  font, 11px size, weight and `--ui-text-tertiary` ink, so it reads exactly like the numbers it replaces.
  The voice is **English on purpose** (it is the bar's phrasing, not the UI's copy) and does not follow the
  Cài đặt language; every other surface still does. Every 7 s one line fades through transparent (140 ms out,
  380 ms in) into the next:
  1. **famous short quotes**, each measured to fit the slot whole -- `stay hungry, stay foolish`, `less is
     more`, `know thyself`, `carpe diem`, `form follows function`, `this too shall pass`, `fortune favors the
     bold`, `to be, or not to be`, `all the world's a stage`, `brevity is the soul of wit`, `the medium is the
     message`, `the only constant is change`;
  2. **the two facts worth saying quietly**, after the second quote and two lines later: `<47.000đ left>` and
     `Vung Tau 28° Sunny` (Open-Meteo, public and keyless, cached ten minutes, stale-on-failure). A fact with
     no value is simply not built as a line, so a failed weather read costs nothing instead of printing an
     error.
  Every provider number is hidden as text while the slot runs; the numbers return as soon as a session is
  focused -- new or existing -- because a session is the thing that can spend. A charge, a ceiling or an
  error still takes the bar while it happens, then the line comes back.
- **Typed ceilings** (this install): a block listing the providers this home declared in `config.yaml` and
  the RPM/TPM/TPH/TPD limits you typed for them in the Usage page's Cài đặt tab. Each row prints
  `124 / 200` or `62%` (the `alert_mode` choice, shared with the Usage page) next to a meter, coloured green
  → amber → red on 60 / 85%. A row **blinks only when a window actually reaches its ceiling** — three beats
  of a CSS animation, then silence, with a ten-minute cooldown per window that survives a popover reopen.
  No ceiling typed means the block says `chưa nhập trần` and never blinks; a `0` ceiling is "not entered",
  not "zero allowed". The numbers in `used` are measured from the Usage plugin's own call log, because the
  free tiers publish no usage API: the ceiling is the user's word, and the payload labels it as such.
- **Popover**: dense rows with every window, reset times, balance and key-cap
  amounts, and a manual refresh button.
- **Near-limit tint**: any window or the OpenRouter key cap at 80%+ used
  renders amber in the bar and in the popover.
- **Native alerts**: one desktop notification per threshold crossing, deduped
  per window cycle (keyed by the reset time) and once a day for the key cap.
- **Burn-rate projections**: `~2d` appears next to a window when it would hit
  100% before its own reset at the currently observed rate; caps show the
  projected exhaustion when inside 14 days.
- **Footer controls**: auto refresh picker (30s / 1m / 5m / 10m) and a
  Used/Remaining toggle. Both persist across app restarts.
- **Provider toggles**: an eye button on each provider header shows or hides
  that provider in the status bar. Persists across app restarts.

## Providers and what it reads

> **In this install the registry is three rows, not the whole table below**: `openai-codex` (ChatGPT
> subscription windows), `vilao-ai` (the wallet, in dong) and `ollama` (cloud balance + 30-day meter).
> The Codex card is live again because Hermes' read-only sign-in answers on this machine (measured
> 2026-11-04: plan Free, one 30-day window at 4%, reset 2026-12-01). The rest were retired because no
> credential for them exists here, and `ProviderRegistryTest` fails if one is re-added without a live
> measurement behind it. The table is kept because it documents what the upstream plugin is capable of
> reading.

| Provider | Credential (read-only) | Endpoint |
|---|---|---|
| OpenCode Go | `OPENCODE_GO_API_KEY` via the Hermes secret scope, else the `opencode-go` entry of `~/.local/share/opencode/auth.json` (never the Zen key; without a Go plan the card stays hidden) | `https://opencode.ai/zen/go/v1/usage` |
| OpenAI Codex | Hermes' Codex sign-in (account-usage helper), else `~/.codex/auth.json` | `https://chatgpt.com/backend-api/wham/usage` |
| OpenRouter | `OPENROUTER_API_KEY` via the Hermes secret scope | `https://openrouter.ai/api/v1/key`, `https://openrouter.ai/api/v1/credits` |
| Anthropic | Hermes' Claude Code sign-in (account-usage helper), else the Claude Code OAuth token in `~/.claude/.credentials.json` | `https://api.anthropic.com/api/oauth/usage` |
| GitHub Copilot | Hermes' Copilot token resolver | `https://api.github.com/copilot_internal/user` |
| Nous | Hermes' Nous Portal sign-in | Nous Portal account info |
| Z.AI / GLM | `ZAI_API_KEY` or `GLM_API_KEY` | `https://api.z.ai/api/monitor/usage/quota/limit` |
| Kimi | `KIMI_API_KEY` or `MOONSHOT_API_KEY` | `https://api.kimi.com/coding/v1/usages` (falls back to the Moonshot balance: `api.moonshot.ai` first, then `api.moonshot.cn`) |
| MiniMax | `MINIMAX_API_KEY` | `https://api.minimax.io/v1/api/openplatform/coding_plan/remains` |
| DeepSeek | `DEEPSEEK_API_KEY` | `https://api.deepseek.com/user/balance` |

OpenCode Zen (the metered API) is not tracked yet; this card covers the Go subscription.

## Privacy

- **Read-only credentials.** The plugin writes nothing back to any credential
  file and never mints or refreshes a token itself. No browser cookies, no
  credential CLIs. Providers marked as resolved by Hermes use the app's
  **read-only** account-usage helpers (the picker variant, which never
  rotates/refreshes a credential). The Codex CLI fallback only reads
  `~/.codex/auth.json` and sends that token to `chatgpt.com`; it is never
  logged, echoed or stored.
- **No subprocesses.** Every provider call is an in-process `httpx` request;
  nothing is shelled out, and no helper process ever sees a credential.
- **Client identity disclosure.** The GitHub Copilot check queries GitHub's
  internal Copilot usage endpoint presenting the VS Code / Copilot client
  identity (`Editor-Version`, `User-Agent`), the same identity the Copilot
  editor plugin presents.
- **All provider calls happen on your machine**, from the plugin's own backend
  half. The idle screen's only extra peer is Open-Meteo (`api.open-meteo.com`, public, keyless,
  fixed Vũng Tàu coordinates); every other network peer is a provider endpoint listed above.
- **No telemetry, no analytics, no self-updater.**
- The desktop half talks only to your own Hermes backend at
  `/api/plugins/provider-usage/`.

## Install

Once listed, install from the plugin catalog:

```
hermes plugins install provider-usage
```

Until then, install manually:

1. Clone this repository into `$HERMES_HOME/plugins/provider-usage/`
   (`~/.hermes/plugins/provider-usage/` by default).
2. Enable it: `hermes plugins enable provider-usage`.
3. Reload the desktop app. The bar item appears in the right cluster and the
   plugin is listed under Settings, Capabilities, Plugins.

Requires a Hermes build with the desktop plugin SDK (`>=0.21.0`).

## Notes on projections

Projections need at least 30 minutes of observed history inside the last 6
hours. The backend samples history in memory whenever it refreshes; a restart
pauses projections until samples reaccumulate. The payload carries
`eta_seconds` on windows and `depletes_in_seconds` on money rows, and the UI
only surfaces them when they are actionable (window hits 100% before its
reset; cap depletes within 14 days).

## Layout

```
plugin.yaml              Agent manifest
__init__.py              Agent entry point (inert by design)
dashboard/manifest.json  Dashboard manifest (mounts the backend router)
dashboard/plugin_api.py  Backend: fetchers, cache, burn-rate history
desktop/plugin.js        Desktop: status-bar item, popover, alerts
tests/                   Stdlib unittest suite for the backend
```

## Development

- `hermes plugins validate .` runs the same admission checks as the catalog CI.
- `python -m unittest tests.test_provider_usage` runs the backend test suite (stdlib only, run it with the interpreter that serves the dashboard).
- The backend served payload is a single JSON object:
  `{ fetched_at, providers: [{ id, name, tag, status, money, windows? }], fx, settings, quota }`.
  `settings` carries the shared `lang` / `currency` / `alert_mode` so the bar and the Usage page cannot
  print two units for one wallet; `quota` is the typed-ceiling section (see "What it shows"). `windows`
  is produced only by the ceiling block now — the per-request meters for the free-tier providers below are
  retired in this install, and a test keeps them retired.

## License

MIT
