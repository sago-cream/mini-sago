# FX Lab (paper account and shared discussion)

FX Lab is an optional ongoing experiment, not a financial service. MiniSago
manages one dedicated cTrader **demo** broker account with USD 10,000 of virtual
funds across all participating servers. The broker is the source of truth for
positions, fills, balance, net asset value (NAV) and fees. There is no local
trading simulator or fallback execution, no real money, and no live broker
or funding API. MiniSago manages her own strategy. The demo can lose its entire balance.
The host imposes no default allocation, drawdown, spread or trading-frequency
limits. Open API demo margin may permit exposure above NAV. CLI mode requires
1:1 leverage. Both adapters support long foreign-currency exposure only.

When the cTrader CLI explicitly reports a closed market, MiniSago posts a
closure notice and retries automatically at intervals of up to 15 minutes.
Account and quote verification failures have a separate notice. Each notice
is limited to once per room per UTC day. Both conditions pause new decisions
and orders until account checks and fresh quotes pass.

## Set up a shared room

1. In each participating server, create or choose one ordinary public text channel
   dedicated to FX Lab. Everyone in the server must be able to view it; any explicit
   View Channel denial, age restriction, DM, thread, forum, or private channel is
   unsupported. Subscription is silent. Make cross-server sharing clear to participants.
   No topic edit or Manage Channels permission is needed.
2. Grant the bot View Channel, Send Messages, and Manage Webhooks in that
   channel. The Message Content gateway intent is required for human chat.
3. From another authorized channel or the owner's DM, ask MiniSago to subscribe
   by server and channel name or channel ID to `fx_lab` and explicitly acknowledge that chat, names
   and avatars will be visible in other participating servers. The existing
   owner-only `list_guild_channels` tool resolves names without posting. For example,
   “把 FX 串到範例伺服器的 #fx-sago-lab，我同意跨服同步訊息、名稱和頭像。”
   The `configure_managed_service` tool takes:

   ```json
   {
     "service": "fx_lab",
     "action": "subscribe",
     "channelId": "123456789012345678",
     "acknowledgeCrossServerVisibility": true
   }
   ```

   The host verifies the channel and saves the subscription without an opening message. The room is limited to one channel per guild, ten guilds total.
   There are no default subscriptions. Use `read_managed_services` to review
   destinations; unsubscribe a channel before replacing it.

4. Set `MINISAGO_FX_LAB_ENABLED=true` on the bot core and restart it with its
   existing chat worker configured. This enables the shared room. The broker
   must also be configured explicitly (below); without it, there are no model
   research calls or trades. The managed job runs immediately on startup and
   then every minute. A bound demo keeps monitoring and reconciling even
   after the last room unsubscribes. New research and trades require an active
   subscription. A Discord outage or permission change blocks publishing only.
   Disable the service explicitly to stop all activity.

Mention MiniSago or reply to her in an FX Lab room for ordinary chat.
Ask about positions, fees, recent decisions, the next planned review, watched prices or seven days of observed NAV.
Local community chat can read a timestamped portfolio summary without order
IDs or credentials. Chat has no trading tools and cannot influence research.
Your message is still shared with the other subscribed rooms. Her answer stays
in your room. Relayed copies never trigger answers. Chat access rules apply,
and even the owner gets community tools only. Use a different channel for
slash commands and management. Chat does not feed the research job or trigger
orders. Research and broker result reports go to every eligible room.

## Configure the cTrader demo account

### Spotware CLI on Sago Cloud

Use a dedicated demo-only cTrader ID. The CLI authenticates with the ID password,
which can grant broader access than an account-scoped OAuth grant. Never link live
accounts to this ID. No Open API approval is needed for this mode.

1. Use a flat, active Spotware USD 10,000 hedged demo with 1:1 leverage.
   Set `MINISAGO_FX_LAB_CTRADER_LOGIN` (login number) and
   `MINISAGO_FX_LAB_CTRADER_ACCOUNT_ID` (trader ID) on both core and CLI.
2. On Sago Cloud, use a private environment file for Compose with those two
   values, `MINISAGO_FX_LAB_CTRADER_CTID` (username),
   `FX_CLI_PASSWORD_PATH` (absolute path to a separate mode 0600 password file),
   and `FX_CLI_SOCKET_DIR=/var/lib/docker/volumes/sago_cloud_bot-core-state/_data/fx-lab-cli`.
   Verify the volume mountpoint with `docker volume inspect sago_cloud_bot-core-state`.
   Create just that subdirectory with mode 0700. Mount only the subdirectory
   into the CLI. Avoid the tools socket directory shared with T3. Both it and the password
   file must belong to UID 1000. Keep credentials outside the checkout.
3. Set `MINISAGO_FX_LAB_CTRADER_SOCKET=/app/state/fx-lab-cli/ctrader.sock`
   on core. The sidecar exposes only a Unix socket. Leave practice disabled
   for the initial read-only check during market hours. From the release checkout
   on the server, with FX_ENV pointing to the private Compose environment file, run

   ```sh
   docker compose --env-file "$FX_ENV" -f deploy/compose.fx-lab.yaml up -d --build
   docker compose --env-file "$FX_ENV" -f deploy/compose.fx-lab.yaml exec -T fx-cli bun /app/fx-cli.js --check
   ```

4. After the check and room approval, set `MINISAGO_FX_LAB_PRACTICE_ENABLED=true`
   on both services, recreate the CLI with the same Compose command and restart
   core with the lab enabled. Socket failures stop processing without fallback.
   Keep the CLI version and checksums pinned when rebuilding.

Each operation verifies the selected demo. Read sessions are reused for up to
an hour and expire after 150 seconds idle. Submissions use fresh sessions. CLI mode accepts one verified position
per pair and only whole-position reductions. It requests a one-pip market range
on entry and checks price drift immediately before sending. Orders reconcile
by opening label or closing position ID, time, side, pair and size. Reports use
order IDs and position or closing commission.

The interactive CLI can return an empty label even when a launch label was
supplied. On this dedicated demo, the service automatically matches a unique
full market fill to the pending intent by time window, pair, side and size.
The unlabelled position must also match the order's position ID, execution
price and fill timestamp. Preserve the private `fill-*` receipts alongside
the CLI socket across restarts. They bind the verified position to its demo
account. Unmatched positions and ambiguous fills still block trading. Unexpected net cash changes block
operation, but offsetting manual transactions between snapshots may go undetected.
Never trade manually or change funds on this account.

### Alternative Open API configuration

Leave the CLI socket unset for this mode. cTrader Open API supports broker-affiliated demo accounts and uses an
[isolated demo endpoint](https://help.ctrader.com/open-api/proxies-endpoints/).
For Taiwan, choose a cTrader-enabled broker that accepts your residence for
demo registration; for example, IC Markets Global's
[Traditional Chinese account guide](https://cdn.icmarkets.com/uploads/FSA/New_TradingView_UserGuide_TW.pdf)
shows cTrader demo accounts. Confirm the broker's current eligibility, demo
expiry and API terms. Do not open or fund a live account for this lab.

1. Create a cTrader ID and use your chosen broker's cTrader web app to
   [create a new demo account](https://help.ctrader.com/ctrader-web/trading-accounts/),
   denominated in USD with **10,000 virtual dollars**, no positions, orders,
   bonuses or trading history. Hedging and netting accounts are both supported;
   MiniSago never holds opposing exposures. Choose the lowest available demo
   leverage and a broker offering the four
   standard pairs EURUSD, GBPUSD, USDJPY and USDCHF with ordinary FX volume
   increments. No real money is required.
2. [Register an Open API application](https://help.ctrader.com/open-api/api-application/)
   in the cTrader Open API portal and wait for Spotware approval. Register a
   redirect URI you control. Follow the official
   [authorization flow](https://help.ctrader.com/open-api/account-authentication/)
   with `scope=trading`, granting access to **only the dedicated demo account**.
   Copy the short-lived authorization code from the registered redirect URL.
   Do not use the Playground redirect for ongoing deployment.
3. In a private environment file on the core host, configure the approved
   app's client ID and secret, exact redirect URI, and the one-time code.
   With the service disabled, run the one-time account authorization helper (no orders):

   ```dotenv
   MINISAGO_FX_LAB_CTRADER_CLIENT_ID= # approved Open API application
   MINISAGO_FX_LAB_CTRADER_CLIENT_SECRET= # secret
   MINISAGO_FX_LAB_CTRADER_REDIRECT_URI= # registered redirect URI
   MINISAGO_FX_LAB_CTRADER_AUTH_CODE= # short-lived code
   MINISAGO_FX_LAB_CTRADER_TOKEN_FILE=.data/fx-lab-ctrader-token.json
   ```

   ```bash
   bun --env-file=.env.local scripts/fx-lab-ctrader-auth.ts
   ```

   The helper exchanges the code for credentials, verifies that the grant
   contains exactly one demo trading account, and prints its **API account ID**
   (not the login number). It saves the rotating tokens to the private file
   without printing them or submitting any order. It refuses to overwrite an
   existing token file. Remove the one-time code after use. Alternatively, an
   operator who already exchanged the code can supply the initial
   `MINISAGO_FX_LAB_CTRADER_REFRESH_TOKEN` to bootstrap the token file.

4. Keep the client ID and secret on core; set the printed account ID and
   absolute token-file path, then explicitly activate and restart:

   ```dotenv
   MINISAGO_FX_LAB_ENABLED=true
   MINISAGO_FX_LAB_PRACTICE_ENABLED=true
   MINISAGO_FX_LAB_CTRADER_ACCOUNT_ID= # API ID, not login number
   MINISAGO_FX_LAB_CTRADER_CLIENT_ID= # approved application
   MINISAGO_FX_LAB_CTRADER_CLIENT_SECRET= # secret
   MINISAGO_FX_LAB_CTRADER_TOKEN_FILE=/app/state/fx-lab-ctrader-token.json
   ```

   Before enabling the flags, you can perform a read-only readiness check
   with the account ID and token file configured:

   ```bash
   bun --env-file=.env.local scripts/fx-lab-ctrader-auth.ts --check
   ```

   This verifies the flat USD balance, fresh quotes and broker minimum notionals,
   without submitting orders or creating a journal. Run during trading hours.

   The core automatically renews and atomically saves rotated access and refresh
   tokens. The token file must persist across restarts, be mode 0600 and stay
   out of Git, Discord, model context and ordinary state-backup exports. Keep
   a separate secure credential backup or reauthorize if refresh fails. Do
   not include the one-time code in the running core environment.

The only Open API account endpoint is `wss://demo.ctraderapi.com:5036/` (JSON
Open API); OAuth uses `https://openapi.ctrader.com/apps/token`. The bot has
no live connection or configurable trading endpoint, and verifies the selected
account is not live before authorization. It binds the journal to a hash of
the validated account ID. Do not manually trade or add/remove virtual funds
while the lab operates. Unexpected positions, pending orders, deposits,
withdrawals, or account changes block trading. Review broker terms before
broadcasting broker account summaries across servers.

### Pausing and changing accounts

If an earlier broker was ever activated, stop and audit that account manually;
preserve its journal and configure a new database path for the new cTrader
account. There is no automatic migration of balances, positions or orders.

To pause research/orders while keeping chat running, set
`MINISAGO_FX_LAB_PRACTICE_ENABLED=false` and restart. Disable
`MINISAGO_FX_LAB_ENABLED` to pause the entire service. Existing demo positions
remain open and broker-marked; pausing does not close positions or cancel orders.

## Agent-managed strategy

The private FX research worker can call `strategy` to inspect its plan, recent
buy attempts and estimated buying room for each instrument. The room estimate
precedes lot rounding and margin checks. Calling with `replace` stages a complete
replacement. It applies to the current decision and persists with a valid review,
including a deliberate HOLD. A failed review keeps the previous plan.
An empty `replace: {}` clears the plan. Ordinary chat cannot call these tools.

All fields are optional. Omitting a limit in a replacement turns it off.
Percentages use percentage points, so 2 means 2%.

| Field                                     | Effect                                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `thesis`                                  | Private objective, evidence or revision notes, up to 1,000 characters.                                                                          |
| `lookbackMinutes`                         | Up to 24 automatic midpoint samples from the last 15 days. An empty list disables these samples.                                                |
| `reviewOnMovePct`, `reviewOnNavChangePct` | Wake research on a move in any tracked currency or account NAV in either direction since the previous review. Each review resets the reference. |
| `maxBuyUsd`                               | Maximum integer USD per purchase. Zero pauses purchases.                                                                                        |
| `maxCurrencyPct`, `maxGrossPct`           | Per-currency and combined foreign exposure as percentages of current NAV.                                                                       |
| `pauseAtDrawdownPct`                      | Pause purchases at or beyond this decline from peak NAV.                                                                                        |
| `maxSpreadPct`                            | Maximum buy spread relative to bid at sizing time.                                                                                              |
| `minBuyMinutes`, `maxBuys24h`             | Minimum spacing and rolling 24-hour count of attempted purchases, including rejected submissions.                                               |

The read-only `performance` tool reports sampled NAV change, return and worst
drawdown against the running account peak over a chosen window of up to 15 days.
It measures actual demo observations. It cannot simulate hypothetical fills.
Strategy alerts only wake research within the configured daily model budget.
There is no automatic liquidation or stop order. The previous fixed limits
are removed on upgrade, including for journals without a saved strategy.
Update core, worker and the CLI sidecar together. An older CLI can reject
larger orders and retain its previous exposure checks.

## Research and execution

The lab fetches the [ECB 90-day reference-rate history](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml)
over HTTPS, computes USD-per-unit cross rates for EUR, JPY, GBP and CHF, and
compares the latest fixing with 5 and 20 previous observations. The
[ECB reference-rate page](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html)
explains its working-day publication schedule. These marks are research data,
not execution quotes.

Every minute the core checks account identity, exposure, drawdown and broker
quotes without calling a model. Overlapping checks are skipped. Failed account
checks back off to 15 minutes. A missing ECB update delays research for 15
minutes while account monitoring continues. These are sampled observations,
so an alert cannot guarantee an exit or detect every price move.

### When MiniSago looks again

MiniSago sets her own next review time in minutes after each decision.
She can also watch up to eight price levels and leave a short note for her
next review. The host saves the plan with the decision so it survives restarts.
The next review replaces it. The note stays out of the room and portfolio summary.

For example, if EUR is at 1.07 USD, she can check again in three hours or
sooner if a sampled price reaches 1.08 or falls to 1.06. Each level is
compared with the midpoint when she made the plan. Use USD per unit of the
foreign currency, including JPY and CHF. A price alert only wakes research.
It cannot submit an order. A crossing between samples can be missed.

She sees current and recent timestamped midpoints, 15-minute and hourly returns,
her previous plan, what triggered this review and how many reviews remain today.
The core omits historical samples more than two minutes from the target time.
If no plan exists (startup, legacy worker or failed analysis), the first eligible
hourly check and up to four 0.35% moves over 15 minutes per UTC day provide
fallback reviews spaced at least 15 minutes apart. A valid plan supersedes
both triggers and that spacing.

`MINISAGO_FX_LAB_REVIEWS_PER_DAY` sets the shared research budget across all
rooms (default 28, range 1–1440). Each claimed review counts, including failures.
The budget resets at midnight UTC. Monitoring and order reconciliation continue
while the budget is exhausted. An overdue plan gets one fresh review at the
next eligible observation. There are no catch-up orders.

For context, the host reads the [Fed releases](https://www.federalreserve.gov/feeds/press_monetary.xml),
[ECB press feed](https://www.ecb.europa.eu/rss/press.html) and
[FOMC calendar](https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm).
The core also reads [BEA releases](https://apps.bea.gov/rss/rss.xml)
and [BBC Business](https://feeds.bbci.co.uk/news/business/rss.xml).
Short excerpts from allowlisted central bank articles and dated feed summaries
are untrusted data. The worker cannot open URLs or follow links. Missing optional
sources are omitted. The calendar does not imply a rate change.

MiniSago shares her decision in her own words in Traditional Chinese.
The host links sources mentioned in the note. It reports
broker outcomes separately, without a second message for a routine decision
to hold. Detailed metrics remain in the journal. Human messages retain their
original language. MiniSago decides whether to post a HOLD with `shareHold`. Legacy hourly
holds are announced once per UTC day. Order outcomes and risk warnings
are reported independently.
At the next monitoring cycle the core summarizes the previous UTC day and
previous Monday-to-Monday week when observations exist. Summaries use
first and last observed NAV and drawdown against the running peak. Reviews
and risk alerts open conversationally in Traditional Chinese. The host renders
them directly from observations, with inclusive UTC dates below each review. These
statistics inform subsequent proposals without extra AI calls or changes
to risk rules.

For each eligible window with a verified account and fresh quotes,
the core claims a research record and dispatches one Astra Medium job.
A review can finish in one model call or use up to four tool rounds followed
by a decision (1,500 output tokens per call). The default budget therefore
allows up to 140 model calls per UTC day. Credit use depends on token volume.

The conversation lives in the FX SQLite journal. The worker replays the
last three completed reviews as compact observation, decision and broker
outcome turns. Older reviews remain in the journal. No extra model call
summarizes them. The Responses API uses `store: false` and a 12-hour explicit
cache boundary after the stable developer instructions. Live quotes, private
notes and the conversation follow that boundary. Cache reuse depends on the
eligible prefix length and timing.

Four tools support memory and communication.

- `remember` stages private notes of up to 400 characters each. A successful
  review commits them with the decision. Two recent notes accompany new reviews.
- `recall` searches older notes by literal keyword, returning up to six.
- `announce` drafts a public update during a review. The final draft replaces
  a HOLD post. Trade rationales and broker receipts still publish separately.
- `announcement_history` reads the six latest bot reports delivered to at least
  one subscribed channel since tracking began. The latest excerpt accompanies
  each review. Relayed human messages never enter the trading conversation.

The following market research tools remain read-only.

- `price_history` returns up to 48 OHLC bars per page from sampled broker
  midpoints over 15 days, in USD per foreign unit. Bar widths range from one
  minute to one day. Gaps reflect missing observations.
- `market_news` filters the feeds above by source or keyword and returns up
  to eight dated results. The expanded feed is cached for this review.
- `positions` inspects individual demo positions at the time of the snapshot,
  including entry, quotes and costs where available.
- `trade_history` pages through earlier decisions and outcomes by currency
  or confirmed fills, up to 12 records per page.

The worker receives the ECB
research, a sanitized broker snapshot, broker size bounds before strategy and margin checks, spreads,
and bounded notes from previous decisions, fills and open entries. Completed day and week summaries are available for context. The
same sizing routine previews choices and validates the final proposal.
The worker has no chat history, order tools, browser, broker credentials or raw
bid/ask feed. It proposes BUY or SELL with a
currency and a positive integer USD notional, or HOLD with $0 and no
currency, plus a short public rationale. It cannot set execution price, bypass
risk controls, trade on chat requests, or submit orders. Future, regressed,
invalid or more-than-one-UTC-calendar-day-old reference fixings block new
research; unavailable market quotes or account checks also block dispatch.
Worker failure or invalid output results in HOLD. A claimed review is never
retried and there are no historical catch-up orders.

The core persists the proposal, refreshes practice account and bid/ask quotes,
and independently sizes the allowed order. It submits at most one practice
market order for that window, immediately after the proposal rather than
assuming a fill at the ECB reference rate. The model's requested amount is a
maximum, not a guaranteed fill. Host rules:

- Size the order within the requested positive integer dollar amount and the
  broker's maximum, minimum and volume step. Round down. If no valid size fits,
  HOLD. The broker can reject an order for insufficient margin.
- Apply MiniSago's current strategy to new purchases. Sales can only reduce
  existing positions, oldest first. Buy limits never lock a position.
- EUR/USD and GBP/USD use long base positions; USD/JPY and USD/CHF use short
  USD-base positions to express **long JPY/CHF exposure**, not short foreign
  currency. Broker margin mechanics still apply.
- both bid and ask must be timestamped live broker quotes no more than 60 seconds
  old. Open API opening orders are fill-or-kill
  market-range orders with a 0.1% slippage limit. Reduction uses the broker
  close-position operation on a specific existing position, which cannot
  establish an opposing position but does not support a price bound. The
  decision expires after five minutes. No replacement orders are submitted.

The Open API provides actual practice order/deal IDs, filled notional,
deal commission, closed gross P/L and swap, current balance and net unrealized
P/L. Net balance change includes realized costs; equity is broker balance plus
broker net unrealized P/L, not a simulated local ledger; its simulated
execution can still differ from real trading. The lab publishes proposal and
broker result separately and internally compares NAV with USD cash (no interest) and a
cost-free passive 50% USD / 50% equal-weight FX reference index. The benchmark
is an analytical comparison, not a separate simulator or tradable account.
No raw broker quote feed or credentials are published.

## Relay privacy and failure behavior

Human text is mirrored with a dedicated bot-owned webhook, the author's
display name (sanitized and truncated for Discord) and avatar. This is not the original Discord identity
in the destination. No bot/webhook messages are relayed, no native mentions or
link previews are sent; attachment files, stickers, polls and components are
omitted, forwarded snapshots are skipped, and replies are plain text without
quoted history. Edits and deletes are not propagated, including after leaving
the lab. Do not post secrets or private material. Unsubscribe the room to stop new relays; old copies remain visible.

Both source and destination eligibility are checked against Discord on every
relay. The service does not relay DMs, private channels, external destinations,
unregistered channels, or stale/replayed messages. It preserves source-channel
ordering in a bounded in-memory queue (64 messages including up to four active
channels); overloaded or stale queued messages may be skipped. The queue is not
replayed after restart. Per-destination persistent delivery claims prevent echoes
and duplicate delivery even after process restarts.
Explicit rate-limit responses are retried by the existing Discord REST client;
pre-send report verification failures retry on the next cycle, but
failed bot reports can retry once within two minutes using the same enforced
nonce. Ambiguous relay failures are recorded and not replayed (Discord webhooks do not
offer reliable exactly-once delivery). A failure in one room does not abort the
others. Only the current report is published to a newly subscribed room, not
historical chat or journal entries.

## State and operations

Keep `MINISAGO_FX_LAB_PATH` on the bot-core persistent volume (default
`/app/state/fx-lab.sqlite` in production and `.data/fx-lab.sqlite` locally).
The SQLite table `fx_marks` keeps 15 days of minute observations. Journal keys
use UTC minutes (`YYYY-MM-DDTHH:mm`), separate from the ECB date. Earlier
date-only keys remain readable. The SQLite database retains research decisions and broker snapshots and private notes in
`practice_research`, delivered bot reports in `fx_announcements`, and broker order intents, statuses, confirmed fill
transactions and account snapshots in `broker_journal`. Any earlier local
simulator `journal` table is retained as historical data only; no simulated
cash, positions or proposals are migrated into the broker account.

An order intent is committed before the single execution request. Opening
orders request a deterministic CLI label or Open API client order ID. The close-position API does not
accept a client order ID, so reductions are reconciled by a unique closing
order matching position ID, direction, volume and submission window. The
monitor verifies broker order history, deals and resulting positions;
it never resubmits an uncertain order. Until an outstanding order is confirmed
filled, cancelled or definitively rejected, all further research and submissions
are paused. A crash before intent creation skips that window. An empty or
incomplete history result is not proof that an order was never sent. Unexpected
partial executions remain unresolved for manual review. If reconciliation remains
unresolved, pause the service and audit the recorded order intent in the demo
account and journal; do not clear the pending record unless broker history
and positions confirm the outcome. Preserve the database and contact the
operator to resolve unexpected state rather than resetting it.

Delivery claims prevent duplicate reports and relay messages; relay claims
expire after two days during active cycles. The existing subscriptions JSON
stores channel IDs. The database contains practice account data and a hashed
account binding, not credentials or chat bodies. OAuth tokens live in the separate private token file. Run one active core per
bot token and database. Use SQLite's backup API or stop core and copy the
database with its WAL state; include it in the deployment state-backup
allowlist before enabling.

Logs contain cycle progress, generic preflight errors and delivery errors,
not API tokens, request/response bodies or account IDs. Read-only examples:

```sql
SELECT date, json_extract(record, '$.decision.action') AS action,
       json_extract(record, '$.decision.notionalUsd') AS requested_usd
FROM practice_research ORDER BY date DESC LIMIT 20;
SELECT date, json_extract(record, '$.status') AS status,
       json_extract(record, '$.snapshot.nav') AS nav,
       json_extract(record, '$.intent.clientId') AS client_id
FROM broker_journal ORDER BY date DESC LIMIT 20;
```

A successful report is a simulation snapshot only; it does not prove each relay
succeeded. If a room loses permissions, restore the
configuration before expecting further reports or messages.

The journal records signed slippage in pips against the pre-submit quote
(positive means adverse). Launch flags alone cannot prove the broker applied
a price limit. Definitive pre-dispatch rejection ends the attempt even if
quotes are temporarily unavailable. Ambiguous sends still require broker
history and matching exposure before the next trade.
