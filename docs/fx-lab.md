# FX Lab (paper account and shared discussion)

FX Lab is an optional ongoing experiment, not a financial service. MiniSago
manages one dedicated OANDA v20 **practice** account with USD 10,000 of virtual
funds across all participating servers. The broker is the source of truth for
positions, fills, balance, net asset value (NAV) and fees. There is no local
trading simulator or fallback execution, no real money, and no live broker
or funding API. OANDA practice trading models margin instruments; the host
restricts gross foreign-currency exposure to well below virtual equity and
does not open net short foreign-currency positions.

## Set up a shared room

1. In each participating server, create or choose one ordinary public text channel
   dedicated to FX Lab. Everyone in the server must be able to view it; any explicit
   View Channel denial, age restriction, DM, thread, forum, or private channel is
   unsupported. Local server admins must set this exact text somewhere in its topic:

   `FX Lab: messages, names and avatars are shared across participating servers.`

2. Grant the bot View Channel, Send Messages, and Manage Webhooks in that
   channel. The Message Content gateway intent is required for human chat.
3. From another authorized channel or the owner's DM, ask MiniSago to subscribe
   the exact channel ID to `fx_lab` and explicitly acknowledge that chat, names
   and avatars will be visible in other participating servers. The existing
   owner-only `configure_service_subscription` tool takes:

   ```json
   {
     "service": "fx_lab",
     "action": "subscribe",
     "channelId": "123456789012345678",
     "acknowledgeCrossServerVisibility": true
   }
   ```

   The host verifies the channel and posts a visibility notice before saving the
   subscription. The room is limited to one channel per guild, ten guilds total.
   There are no default subscriptions. Use `list_managed_services` to review
   destinations; unsubscribe a channel before replacing it.

4. Set `MINISAGO_FX_LAB_ENABLED=true` on the bot core and restart it with its
   existing chat worker configured. This enables the shared room. The broker
   must also be configured explicitly (below); without it, there are no model
   research calls or trades. The hourly cycle runs immediately on startup and
   then hourly, with no work when no rooms are eligible.

Use a different channel for bot requests, including /ask and management.
FX Lab rooms are discussion-only so chat cannot steer the research process,
invoke owner tools, or trigger orders. Research and broker result reports go
to every eligible room.

## Configure the broker practice account

Create a dedicated **demo/practice** account in OANDA, not a live account.
The [v20 API onboarding guide](https://developer.oanda.com/rest-live-v20/introduction/)
describes practice registration and API tokens. Availability varies by OANDA
division; the v20 API is not available for OANDA Global Markets or TMS Brokers.
For example, [OANDA lists Taiwan under Global Markets](https://help.oanda.com/bvi/en/faqs/eligible-ogm-countries-bvi.htm), so Taiwan-based registration may not support this adapter. Confirm your account division supports v20 practice before proceeding. Do not misrepresent residency or use a live account to bypass that limitation. No real-money
account, funding, or broker credentials belonging to a live account are required.

Use a new USD-denominated, non-hedging v20 practice subaccount, not linked to
MT4, with no orders, positions or prior trading history. Set its virtual funds
to USD 10,000 using the practice platform's virtual-fund controls. This is
a one-time manual setup; the bot never changes virtual funding or account
settings. Check your division's API terms before broadcasting broker account
summaries across servers.

Generate a practice API access token through the official portal. Store it in
the hosted core's secret environment, never in messages, Git or worker settings:

```dotenv
MINISAGO_FX_LAB_ENABLED=true
MINISAGO_FX_LAB_PRACTICE_ENABLED=true
MINISAGO_FX_LAB_OANDA_ACCOUNT_ID= # practice account ID
MINISAGO_FX_LAB_OANDA_TOKEN= # practice API access token
```

The only supported broker host is `https://api-fxpractice.oanda.com`
([OANDA practice endpoint](https://developer.oanda.com/rest-live-v20/development-guide/)).
There is no configurable broker URL or live endpoint; redirects are rejected.
The token stays on core and is never sent to the research worker or Discord.
The database binds the account fingerprint after validating a fresh, flat
USD 10,000 practice account. Do not manually trade, change virtual funding, or
switch account IDs while the lab is operating. Unexpected positions, balances,
pending orders or mismatched account binding block trading.

To pause broker research and new orders while keeping chat running, set
`MINISAGO_FX_LAB_PRACTICE_ENABLED=false` and restart. To pause the entire
service, disable `MINISAGO_FX_LAB_ENABLED`. Existing broker positions remain
open and continue to be marked by the practice broker; pausing does not close
positions or cancel orders. No order is submitted while disabled.

## Research and execution

The lab fetches the [ECB 90-day reference-rate history](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml)
over HTTPS, computes USD-per-unit cross rates for EUR, JPY, GBP and CHF, and
compares the latest fixing with 5 and 20 previous observations. The
[ECB reference-rate page](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html)
explains its working-day publication schedule. These marks are research data,
not execution quotes.

For each new fixing with a verified broker account and fresh market quotes,
the core claims a research record and dispatches a single low-effort structured
worker request (maximum 1,500 output tokens). The worker receives the ECB
research and sanitized broker snapshot, no chat history, tools, browser,
broker credentials or raw broker quotes. It proposes BUY or SELL with a
currency and integer USD notional from $1 to $1,000, or HOLD with $0 and no
currency, plus a short public rationale. It cannot set execution price, bypass
risk controls, trade on chat requests, or submit orders. Future, regressed,
invalid or more-than-one-UTC-calendar-day-old reference fixings block new
research; unavailable market quotes or account checks also block dispatch.
Worker failure or invalid output is HOLD; there are no repeated model calls
for a claimed fixing and no historical catch-up orders.

The core persists the proposal, refreshes practice account and bid/ask quotes,
and independently sizes the allowed order. It submits at most one practice
market order for that fixing, immediately after the proposal rather than
assuming a fill at the ECB reference rate. The model's requested amount is a
maximum, not a guaranteed fill. Host rules:

- USD $1–$1,000 requested notional; whole broker base units rounded down;
- new purchases limited to 20% of reserved capital per currency and 50% total,
  using the lower of NAV, broker balance and $10,000, with a 1% reserve;
- no new purchases if observed NAV is more than 10% below its observed
  historical peak; sales only reduce existing positions;
- EUR/USD and GBP/USD use long base positions; USD/JPY and USD/CHF use short
  USD-base positions to express **long JPY/CHF exposure**, not short foreign
  currency. Broker margin mechanics still apply; notional limits are intended
  to avoid effective leverage (market movements may cause exposure drift).
- live quotes must be tradeable, at most 60 seconds old and have a spread
  no wider than 0.5%; the order is fill-or-kill with a 0.1% adverse price bound,
  and the decision expires after five minutes. The broker can reject/cancel it,
  including for instrument constraints. No replacement orders are submitted.

The broker provides actual practice fill transactions, spread costs,
commissions, financing, realized/unrealized P/L and NAV; its simulated
execution can still differ from real trading. The lab publishes proposal and
broker result separately and compares NAV with USD cash (no interest) and a
cost-free passive 50% USD / 50% equal-weight FX reference index. The benchmark
is an analytical comparison, not a separate simulator or tradable account.
No raw broker quote feed or credentials are published.

## Relay privacy and failure behavior

Human text is mirrored with a dedicated bot-owned webhook, the author's
display name (sanitized and truncated for Discord) and avatar, an FX relay suffix and a header identifying
the origin server by name and ID. This is not the original Discord identity
in the destination. No bot/webhook messages are relayed, no native mentions or
link previews are sent; attachment files, stickers, polls and components are
omitted, forwarded snapshots are skipped, and replies are plain text without
quoted history. Edits and deletes are not propagated, including after leaving
the lab. Do not post secrets or private material. Unsubscribe or remove the
topic notice to stop new relays; old copies remain visible.

Both source and destination eligibility are checked against Discord on every
relay. The service does not relay DMs, private channels, external destinations,
unregistered channels, or stale/replayed messages. It preserves source-channel
ordering in a bounded in-memory queue (64 messages including up to four active
channels); overloaded or stale queued messages may be skipped. The queue is not
replayed after restart. Per-destination persistent delivery claims prevent echoes
and duplicate delivery even after process restarts.
Explicit rate-limit responses are retried by the existing Discord REST client;
pre-send report verification failures retry on the next hourly cycle, but
ambiguous send failures are recorded and not replayed (Discord webhooks do not
offer reliable exactly-once delivery). A failure in one room does not abort the
others. Only the current report is published to a newly subscribed room, not
historical chat or journal entries.

## State and operations

Keep `MINISAGO_FX_LAB_PATH` on the bot-core persistent volume (default
`/app/state/fx-lab.sqlite` in production and `.data/fx-lab.sqlite` locally).
The SQLite database retains research decisions and broker snapshots in
`practice_research`, and broker order intents, statuses, confirmed fill
transactions and account snapshots in `broker_journal`. Any earlier local
simulator `journal` table is retained as historical data only; no simulated
cash, positions or proposals are migrated into the broker account.

An order intent with a deterministic broker client ID is committed before
the single POST. If a response is lost, the hourly cycle reconciles the same
client ID and verifies its transaction and resulting positions; it never
reposts an uncertain order. Until an outstanding order is confirmed filled
or cancelled (or definitively rejected), all further research and submissions
are paused. A crash before intent creation skips that fixing. A 404 during
lookup is not proof that an order was never sent. If reconciliation remains
unresolved, pause the service and audit the exact client ID in the practice
account and journal; do not clear the pending record unless broker history
and positions confirm the outcome. Preserve the database and contact the
operator to resolve unexpected state rather than resetting it.

Delivery claims prevent duplicate reports and relay messages; relay claims
expire after two days during active cycles. The existing subscriptions JSON
stores channel IDs. The database contains practice account data and a hashed
account binding, not credentials or chat bodies. Run one active core per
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
succeeded. If a room loses permissions or its topic notice, restore the
configuration before expecting further reports or messages.
