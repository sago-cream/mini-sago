# FX Lab (paper account and shared discussion)

FX Lab is an optional ongoing experiment, not a financial service. MiniSago manages
one fictional USD 10,000 account across all participating servers. There is no
broker integration, real money, deposit, leverage, short selling, or external order
execution. Returns are educational simulation results, not investment advice.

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
   existing chat worker configured. Until then there is no research, trading,
   or relay. The hourly cycle runs immediately on startup and then hourly.
   No destinations means no work. Disable the setting and restart to pause the
   entire service without deleting its account or subscriptions.

Use a different channel for bot requests, including /ask and management.
FX Lab rooms are discussion-only so chat cannot steer the research process,
invoke owner tools, or result in unsolicited model calls. Reports go to
every eligible room, but the research job is dispatched once globally.

## Research and paper execution

The lab fetches the [ECB 90-day reference-rate history](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml)
over HTTPS, computes USD-per-unit cross rates for EUR, JPY, GBP and CHF, and
compares the latest fixing with 5 and 20 previous observations. The
[ECB reference-rate page](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html)
explains its working-day publication schedule. These are informational daily
reference marks, not executable market quotes; no intraday forecast or live price
claim is made. The feed date and observation timestamp are both recorded.

Each new fixing claims one journal entry before dispatching a single small,
low-effort structured worker request (maximum 1,500 output tokens). The worker
has no chat history, tools, browser, or private data. It can propose BUY, SELL,
or HOLD, with a short public decision rationale based on the supplied numbers.
It cannot choose its own size, execution price or destination. No repeated
model requests for the same fixing: a busy/offline worker, timeout, invalid
response or interrupted job results in HOLD. Future, invalid, regressed or
more-than-four-calendar-day-old fixings block processing. The room receives
at most one feed-failure notice per channel per UTC day; the next hourly check
retries the feed.

A proposed order is eligible only at the next published fixing, if the
proposal was finalized before that fixing's UTC date and was not missed,
expired (over four calendar days), or observed more than two days late. No
backfill of missed intermediate fixings after downtime. The host, not the model, enforces:

- one conversion per fixing, at most USD 1,000 notional;
- 10 basis points (0.1%) cost per conversion; no negative cash or short positions;
- new buys limited to 20% equity per currency and 50% total foreign exposure,
  inclusive of costs; market-driven drift can exceed the limits, but additional
  buying is blocked until exposure is within bounds;
- new buys paused if marked equity is more than 10% below its historical peak;
  sells and holds remain possible.

The report shows current holdings, cash, marked equity, cumulative fees,
drawdown, executed action versus next proposal, evidence and concise rationale.
It compares performance to both USD cash (no interest) and a passive USD
50% / four-currency 50% equal-weight initial basket (no rebalancing, identical
entry costs). No yield, funding, tax, slippage beyond the flat fee, or live
market liquidity is modeled. Results are not backtested or predictive.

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
The SQLite journal records per-fixing account snapshots, decisions, executions,
research, benchmarks and observation dates. It commits fills and mark-to-market
together, before requesting research; an interrupted research request is finalized
as HOLD on restart. Delivery metadata also lives in SQLite; relay claims expire
after two days during active cycles, with no stored chat body or webhook secret. The existing
service-subscriptions JSON stores channel IDs. Run a single active bot core per
bot token and database. Use SQLite's backup API or stop the core and copy the
database with its WAL state; add this database to the deployment state-backup
allowlist before enabling. Never reset the database as part of a normal restart.

Logs include cycle progress, feed/worker failures, unavailable destinations and
delivery errors without chat bodies or webhook tokens. Check the latest
journal entries with a read-only SQLite query:

```sql
SELECT date, json_extract(record, '$.equity') AS equity,
       json_extract(record, '$.decision.action') AS next_action,
       json_extract(record, '$.execution.action') AS executed
FROM journal ORDER BY date DESC LIMIT 20;
SELECT status, count(*) FROM delivery GROUP BY status;
```

A successful report is a simulation snapshot only; it does not prove each relay
succeeded. If a room loses permissions or its topic notice, restore the
configuration before expecting further reports or messages.
