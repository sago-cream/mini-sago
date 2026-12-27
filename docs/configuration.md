# Configuration

MiniSago sends text chat replies one paragraph at a time. Paragraphs longer
than 2,000 characters continue in the next Discord message automatically.
Voice replies retain their separate length limit.

For optional multi-mailbox Gmail read-only access, hosted owner consent, and
`MINISAGO_MAIL_*` host settings, see [discord-mail setup](mail.md). Mail tools are
available in the bot owner’s private DM and explicitly registered guilds or
channels, with optional role filters. Mail is disabled elsewhere by default.

The checked-in environment examples are the mechanical source of truth:

- `.env.example` for local development and the Mac helper;
- `.env.production.example` for the hosted Discord service; and
- `.env.worker.example` for the headless Oracle worker.

Image and installer defaults live in `deploy/Dockerfile.worker` and
`scripts/worker.mjs`. This reference explains each setting; setup procedures
live in [Discord setup](discord-setup.md) and [Workers](workers.md).

## Hosted service

| Name                                   | Required  | Purpose                                                                |
| -------------------------------------- | --------- | ---------------------------------------------------------------------- |
| `DISCORD_APPLICATION_ID`               | Yes       | Discord application ID                                                 |
| `DISCORD_CUSTOM_STATUS`                | No        | Initial text when no saved status exists                               |
| `MINISAGO_USAGE_PATH`                  | No        | Daily API usage SQLite file, defaults to the state directory           |
| `MINISAGO_USAGE_TOKEN`                 | No        | Private [usage dashboard](operations.md#api-usage) bearer token        |
| `MINISAGO_MONTHLY_CREDIT_USD`          | No        | Shared monthly OpenAI allowance in USD, default 100                    |
| `MINISAGO_CREDIT_RESET_DAY`            | No        | Day of month at midnight Taipei time, 1–28, default 21                 |
| `MINISAGO_API_PRICES`                  | No        | Optional per-model USD rates for estimated token costs                 |
| `MINISAGO_DEVELOPER_THREADS_PATH`      | No        | Persistent development-thread recovery metadata                        |
| `MINISAGO_BOT_STATUS_FILE`             | No        | Persistent bot status; `/app/state/bot-status.json`                    |
| `DISCORD_BOT_TOKEN`                    | Yes       | Discord REST and Gateway authentication                                |
| `DISCORD_GUILD_ID`                     | No        | Guild for configured-guild features; defaults to WM31                  |
| `DISCORD_GATEWAY_DISABLED`             | No        | Use `true` for HTTP-only instances                                     |
| `MINISAGO_CHATBOT_OWNER_USER_ID`       | Yes       | Sole owner of privileged routing and mutations                         |
| `MINISAGO_CHATBOT_GUILD_IDS`           | No        | Comma-separated guilds whose members may use chat                      |
| `MINISAGO_CHATBOT_CHANNEL_IDS`         | No        | Comma-separated channel exceptions                                     |
| `MINISAGO_CHATBOT_ROLE_IDS`            | No        | Comma-separated roles that may mention the chatbot                     |
| `MINISAGO_AMBIENT_REACTIONS_ENABLED`   | No        | Enable occasional ambient reactions                                    |
| `MINISAGO_AMBIENT_ATTENTION_CHANCE`    | No        | Chance from 0 to 1 that a burst schedules evaluation                   |
| `MINISAGO_AMBIENT_MAX_CHECKS_PER_HOUR` | No        | Hourly ambient model-call ceiling; defaults to 4                       |
| `MINISAGO_REMINDER_STATE_FILE`         | No        | Persistent reminder state                                              |
| `MINISAGO_GUILD_MEMORY_DIRECTORY`      | No        | Per-server Markdown memory and local Git history                       |
| `MINISAGO_FEATURE_AVAILABILITY_FILE`   | No        | Persistent guild and channel feature policy                            |
| `MINISAGO_FX_LAB_REVIEWS_PER_DAY`      | No        | Shared FX research reviews per UTC day, 1–1440 (default 28)            |
| `MINISAGO_FX_LAB_ENABLED`              | No        | Enable paper FX Lab and relay (default false; [setup](fx-lab.md))      |
| `MINISAGO_FX_LAB_PATH`                 | No        | Persistent FX Lab SQLite journal and delivery state                    |
| `MINISAGO_FX_LAB_PRACTICE_ENABLED`     | No        | Enable minute monitoring and bounded intraday demo decisions           |
| `MINISAGO_FX_LAB_CTRADER_*`            | FX Lab    | Demo identity, CLI socket or Open API credentials ([setup](fx-lab.md)) |
| `MINISAGO_SERVICE_SUBSCRIPTIONS_FILE`  | No        | Persistent service destinations, schedules and enablement              |
| `MINISAGO_TRIP_WORKSPACE_URL`          | No        | Kyushu workspace API; defaults to the shared planner                   |
| `MINISAGO_TRIP_WORKSPACE_TOKEN`        | No        | Dedicated token enabling guild-bound itinerary edits                   |
| `MINISAGO_MAC_BRIDGE_SECRET`           | Chatbot   | Authenticate the fixed Mac worker profile                              |
| `MINISAGO_WORKER_BRIDGE_SECRET`        | Chatbot   | Authenticate the fixed Oracle worker profile                           |
| `GITHUB_WEBHOOK_SECRET`                | PR bridge | Verify GitHub's `X-Hub-Signature-256`                                  |
| `GITHUB_PR_THREAD_CHANNEL_ID`          | No        | Discord destination for PR review threads                              |
| `GITHUB_PR_THREAD_STATE_FILE`          | No        | Persistent PR-to-thread mapping                                        |
| `TOEFL_VOCAB_CHANNEL_ID`               | No        | Vocabulary destination; blank disables posting                         |
| `TOEFL_VOCAB_TIME`                     | No        | Local `HH:MM` posting time                                             |
| `TOEFL_VOCAB_TIMEZONE`                 | No        | IANA timezone for vocabulary posting                                   |
| `TOEFL_VOCAB_STATE_FILE`               | No        | Persistent daily-send state                                            |
| `GAMER_FORUM_*`                        | No        | Forum source, destination, schedule, reader, and state                 |
| `LINK_READER_BASE_URL`                 | No        | Public page and Threads search reader (default `https://r.jina.ai/`)   |
| `THREADS_SEARCH_READER_BASE_URL`       | No        | Legacy fallback when `LINK_READER_BASE_URL` is unset                   |
| `CODEX_RESETS_*`                       | No        | Independent Codex Resets monitor and delivery checkpoints              |
| `X_POST_*`                             | No        | X feed source, destination, polling interval, and state                |

Custom status initially defaults to `mini.sagocream.com`. Once a status is saved,
it takes precedence over the environment default and survives restarts.
See [Bot management](bot-management.md) for persistence and recovery.

Owner-only `inspect_discord_commands` and `sync_discord_commands` reuse
`DISCORD_APPLICATION_ID`, `DISCORD_BOT_TOKEN`, and
`MINISAGO_CHATBOT_OWNER_USER_ID`; no new environment variables are required.
An omitted tool `guildId` uses the current conversation's guild, not
`DISCORD_GUILD_ID`. Manual `sync:install` registers `/ask` and `/mirror` only in
`DISCORD_GUILD_ID` when set and clears global commands; without it, it registers
globally. Feature registration alone does not publish a command to Discord.
The MCP repair tool updates one command per call. Its optional `command` is
`ask` by default or `mirror`. [Channel mirroring](discord-setup.md#channel-mirroring)
uses the same owner ID and Gateway. Sessions live in memory for 1–60 minutes
(default 5) and require no extra environment variables. Message mappings and
participant names live only for the session. Existing installs should grant
Attach Files, Embed Links and Read Message History in both channels for file
uploads, emoji previews and native replies.
See [slash-command diagnostics](bot-management.md#slash-command-diagnostics-and-repair).

See `.env.production.example` for production state paths and the complete
scheduled-monitor variable names.

Gamer Forum alerts fetch HTML through `GAMER_FORUM_READER_BASE_URL` (Jina Reader
by default) to read the thread's pagination and collect newer posts. A reader
error leaves the collection checkpoint intact for the next scheduled check.
Alerts save collected posts and successful destination channels in
`GAMER_FORUM_STATE_FILE`. Failed destinations retry on the next scheduled check,
including after a restart or when the source page is unavailable. Successful
channels are skipped on retry, and removed subscriptions no longer receive
pending posts. New installations seed the latest post without reposting history.

Operators can set a reminder's `channelId` to a Discord thread. For drawing
reminders, `skipIfImagePosted: { threadId, userId }` checks that user's images
since midnight in the reminder's timezone. The image thread may be the
destination or a sibling thread under the same parent channel. A matching image
skips that day's reminder; its schedule continues. These fields live in
`MINISAGO_REMINDER_STATE_FILE`; chat edits preserve the condition.
Image-conditioned reminders send the user mention followed by the stored copy.

Editing a reminder's cron schedule keeps its saved timezone unless a replacement
timezone is supplied. Reminders without a saved timezone use `Asia/Taipei`.
Only a missing state file starts an empty schedule. If the file is unreadable
or contains invalid state, reminder operations fail without replacing it.
Repair or restore the file; the next reminder request retries loading it.

`MINISAGO_CCXP_INDEX_PATH` enables read-only CCXP meeting retrieval in guilds
registered under the owner-managed `ccxp_meetings` feature. Initial registrations
are `1394943277836402779` and `1000249491494019092`. The separate Oracle collector and owner password
rotation notices, the nightly schedule, and owner-only manual sync via
`MINISAGO_CCXP_SYNC_QUEUE_PATH` are documented in [CCXP meeting retrieval](ccxp-meetings.md).

## X post digests

The X monitor keeps the configurable primary pipe and also subscribes
`@thsottiaux` to Discord channel `1515569479541854218` and
`@hololive_dreams` to channel `1290252977621176361`. Each additional pipe
stores an isolated checkpoint beside `X_POST_STATE_FILE` and validates its
destination guild independently. The `@hololive_dreams` pipe only collects
posts authored by that official account and ignores posts it retweets.
If the short Holodori feed fails or returns no usable entries, the digest
tries the full feed within the same 30-second budget. It remembers up to
100 collected IDs above a rolling checkpoint so late entries can still reach
their original digest window without resending posts already delivered.
Both feeds use FxTwitter, so a shared outage can still delay collection.

All services check for posts every five minutes and use instant reposts unless
opted into daily digests. Only Holodori (`x_posts_hololive_dreams`) is opted in
by default, sending a Traditional Chinese digest at **21:00 Asia/Taipei**.
The primary and additional `@thsottiaux` services keep instant reposts.
Instant reposts save collected posts and successful destination channels before
advancing their feed checkpoint. Failed channels retry on later polls across
restarts and feed outages; successful channels are skipped, and removed
subscriptions no longer receive pending reposts.
Each digest covers posts published since the previous local 21:00 cutoff up to
the current cutoff. Posts
published at or after the cutoff belong to the next day's digest. Missing,
invalid, or future publication dates use collection time. Late-discovered posts
from older windows are delivered on subsequent polls with their window's date.
An empty window sends nothing. Initial startup seeds the latest feed ID without
replaying historical posts; existing checkpoints continue collecting newer posts.
The scheduler checks digest deadlines once a minute; model processing and
Discord delivery add their usual latency, while RSS polling stays at five minutes.

- `X_POST_DELIVERY_MODE`: `daily_digest` (default) enables digests for opted-in
  services only; `instant` forces individual reposts for all services.
- `X_POST_DIGEST_TIME`: daily local `HH:MM`, default `21:00`.
- `X_POST_DIGEST_TIMEZONE`: IANA timezone, default `Asia/Taipei`.
- `X_POST_DIGEST_SERVICES`: comma-separated service IDs, default
  `x_posts_hololive_dreams`. Add `x_posts_primary` or `x_posts_thsottiaux` to
  opt them in. Services absent from this list retain instant delivery; an
  explicitly blank value makes all services instant.

Summaries use the existing authenticated chat worker and
`MINISAGO_CHATBOT_OWNER_USER_ID` plus the worker's required `OPENAI_API_KEY`. The
dedicated `x_post_digest` job has no Discord tools, media tools, or web search.
Host and chat workers must be updated together to worker protocol version 38.
Feed text is untrusted data. The worker returns a bounded Chinese summary per
post; the host validates IDs and lengths, builds source links from the actual
author (including retweets), splits messages below Discord's limit, and disables
mentions. The worker classifies character artwork, costumes, profiles and skill introductions; their source links allow image previews. Other links suppress previews. Each model call handles up to ten posts with up to
4,000 text characters each; long posts are summarized from that excerpt. Larger
windows drain in successive polling ticks, oldest first.

Pending posts, generated messages, and each destination's confirmed message
progress are saved in the existing X state files. Worker failures leave posts
queued; destination failures reuse generated messages and skip confirmed sends.
Saved digests can send even while the source feed is unavailable. Posts outside
the feed's latest twenty items can still be missed during extended outages.
An ambiguous Discord timeout or a crash between sending and checkpointing can
repeat the affected message. Instant mode pauses any queued digest; restoring
digest mode resumes it. Back up all X state files with the other durable state.
Chat tools can change destinations and polling intervals. Digest cutoff and mode are
operator environment settings and require restarting the hosted service.

## Shared links and Threads search

The model uses native web browsing first for relevant public links from the
request, reply target, or nearby context before making content claims. It can
call the `read_link` MCP tool when browsing is unavailable or incomplete, and
skips unrelated links. The shared reading policy limits reads to three relevant
URLs per answer. For missing X announcements, the agent refreshes the known
profile using `read_link` before asking for a post link. Protected sources use
registered, authorized tools; private links, credentials, and signed access
parameters must never be sent to public web tools.

Original and fixed-preview Threads, X/Twitter, Instagram, and Facebook URLs normalize to
their source hosts. Facebook preserves query parameters, including video IDs and
comment permalinks. Automatic Facebook previews use Facebed with no extra
configuration; see [Facebook previews](discord-setup.md#facebook-previews).
Tracking parameters are removed from recognized post URLs;
ordinary website query parameters are preserved. The tool rejects IP literals,
local/reserved hostnames, non-HTTP(S) URLs, credentials, nonstandard ports, and
recognized token/signature query parameters before contacting the reader.

X profile URLs (including `/media` and `/with_replies`) read the same bounded
FxTwitter RSS feed directly, with up to 20 authored posts including replies and
media URLs. This is a recent snapshot, not a complete timeline, gallery, or
conversation thread; missing posts do not establish absence. Media links are not
image inspection or video transcription. This transport uses a fixed public
FxTwitter endpoint without credentials or additional configuration, independently
of `LINK_READER_BASE_URL`, with the same 30-second and 256 KB limits.

Other page reads and Threads searches share `LINK_READER_BASE_URL`, defaulting to
`https://r.jina.ai/`. Existing `THREADS_SEARCH_READER_BASE_URL` settings remain a
fallback when the new setting is unset. Fetches time out after 30 seconds,
reject reader HTTP redirects, and cancel responses exceeding 256 KB. Page reads
return at most 12,000 characters with an explicit truncation flag. This is a
public reader service, not an authenticated browser for private content.

Failed, login-gated, verification-blocked, empty, or oversized reads return an
explicit unavailable result. The agent cites sources, reports limitations, and
uses only available excerpts. Page text is untrusted and may include comments,
recommendations, or preview text. A preview does not establish the full article,
unseen images, or a video transcript. If both native browsing and the fallback
reader fail, the agent reports that limitation.

Discord history and accessible-message searches retain webhook previews,
including social-link reposts, labelled with `(webhook)` and without verified
member aliases. This supplies read-only context; webhook content does not grant
member identity or owner authorization. Reply-trigger and loop guards remain
in effect. Searching by an original member's author ID cannot recover a repost
whose author is now a webhook; use the link or message text instead.

The `search_threads` MCP tool reads public Recent search pages through Jina
Reader only when the requester asks to search Threads. It searches `清大`,
`NTHU`, and `學生會` by default; `additionalKeywords` adds up to ten keywords
for the current request. Mentioning the bot with `海巡脆` searches the defaults;
`海巡脆 加上校慶` also searches `校慶`. Results include post text, authors, source links,
matched queries, and any per-query errors. It does not poll or repost.

## Deployment client

`MINISAGO_DEPLOY_SOCKET` selects the bounded host socket for the deployment CLI
and T3 MCP adapter. It is not chat-worker configuration. Without it, the CLI
uses `SAGO_CLOUD_HOST` (default `sago-cloud`) over SSH and
`SAGO_CLOUD_OPERATIONS_ROOT` (default `/srv/sago-cloud/operations`).
Deployment status stays on the host; the bot needs only its ordinary T3 relay
state. See [deployment operations](operations.md#sago-cloud-deployment).

Continuous deployment uses GitHub Actions environment secrets and repository
variables, separate from bot and worker settings. See
[Sago Cloud CD configuration](operations.md#continuous-deployment).

## Workers

| Name                             | Required | Purpose                                                          |
| -------------------------------- | -------- | ---------------------------------------------------------------- |
| `MINISAGO_BRIDGE_URL`            | No       | Hosted WebSocket URL; plain `ws://` is local-only                |
| `MINISAGO_MCP_URL`               | No       | MCP endpoint; derived from the bridge origin by default          |
| `MINISAGO_MAC_BRIDGE_SECRET`     | Yes      | Profile secret matching the hosted service                       |
| `MINISAGO_MAC_FILE_ROOTS`        | No       | Colon-separated roots for owner Mac file requests                |
| `OPENAI_API_KEY`                 | Yes      | API key for all bot model jobs, including Mac replies and images |
| `MINISAGO_IMAGE_MODEL`           | No       | Image API model; defaults to `gpt-image-2.6-flare`               |
| `MINISAGO_CODEX_HOME`            | No       | Storage root for optional Skillbook cache                        |
| `MINISAGO_SESSION_MONITOR_PATH`  | Mac      | Compiled macOS lock monitor                                      |
| `MINISAGO_TRACE_DATABASE_PATH`   | No       | Local response-trace database                                    |
| `MINISAGO_WORKSPACE_ROOT`        | No       | Worker runtime directory                                         |
| `MINISAGO_MAX_CONCURRENT_JOBS`   | No       | Capacity advertised to the bridge, from 1 to 16                  |
| `MINISAGO_SANDBOX_URL`           | Linux    | Internal request-local computation broker URL                    |
| `MINISAGO_HEADLESS`              | Linux    | Keep a worker connected without a session monitor                |
| `MINISAGO_WORKER_ID`             | No       | Stable worker identity                                           |
| `MINISAGO_CHATBOT_REPOSITORY`    | No       | Repository that owns chatbot behavior                            |
| `MINISAGO_CHATBOT_OWNER_USER_ID` | Yes      | Same owner ID as the hosted service                              |
| `MINISAGO_GITHUB_CONFIG_DIR`     | No       | GitHub state for optional worker Skillbook sync                  |

Worker URLs must use TLS outside local or container-local hosts. Bridge secrets
must contain at least 32 bytes. The owner ID is validated as a Discord snowflake
on both sides.

See [OpenAI API chat](workers.md#openai-api-chat) for setup and billing. The API
key belongs on the container worker and optional Mac file helper; the hosted
Discord service does not need it. Chat and voice never fall back to the Mac.

Prompt policy and context budgets are versioned with the application. Roll them
back by deploying the corresponding commit.

The Linux worker's `generate_image` tool calls the OpenAI Image API with the
worker's key. `MINISAGO_IMAGE_MODEL` selects the model. The key stays in the worker;
tool callers supply only a prompt, request-local media IDs, and image options.
See [image generation and emoji edits](workers.md#image-generation-and-emoji-edits)
for formats, delivery, and limits.

## Settle Up MCP

Settle Up uses a dedicated OAuth grant in the bot core. Configure its environment,
one group, and the Discord guilds that may see that group. See [Settle Up MCP setup](settle-up-mcp.md).

## T3 coding

| Name                              | Purpose                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `MINISAGO_T3_URL`                 | T3 MCP endpoint reachable from core; HTTPS or localhost HTTP                  |
| `MINISAGO_T3_WEB_URL`             | Optional HTTPS UI origin for links when MCP uses a private container hostname |
| `MINISAGO_T3_CREDENTIALS_PATH`    | Private OAuth grant, default `/app/state/t3/oauth.json` in production         |
| `MINISAGO_CHATBOT_REPOSITORY`     | Sago's own registered T3 repository, configured on core                       |
| `MINISAGO_DEVELOPER_THREADS_PATH` | Persistent Discord/T3 associations and delivery checkpoints                   |

Run `bun run t3:login` on the bot host to approve its separate grant. Projects,
models, permission modes, skills, and workspaces are configured in T3. Coding is
owner-only. Origin guild/channel/message context is saved with the association and
passed to T3 automatically; no additional configuration is required. Origin-channel
announcements require Discord sending tools and credentials in the coding environment;
the relay only delivers to the development conversation. Grant Manage Webhooks
on the parent channel to mirror T3 input with the owner's name and avatar. See [T3 setup](t3-coding.md).

## Gamer forum notifications

The `gamer_forum` service forwards new posts from the Mahjong Soul gift-code
thread. Each notification keeps the original text, source link, and image embed,
then sends each distinct detected gift code as a separate plain-text message in
the same subscribed channel. On mobile, copy that entire message to get just the
code. Repeated codes within one post are sent once; separate posts are independent.

Detection needs no model or additional configuration. It recognizes uppercase
ASCII letters and digits in tokens of 8–16 characters containing at least one of
each, including codes next to Chinese text. URLs are ignored. This is a heuristic:
unusual formats, lowercase codes, and image-only codes are not extracted, and
matching text is not proof a code is valid or unexpired. The full post is still
forwarded even when no code is detected.

`GAMER_FORUM_URL` selects the source; `GAMER_FORUM_CHECK_TIMES` defaults to
`08:30,20:30` in `GAMER_FORUM_TIMEZONE` (`Asia/Taipei`).
`GAMER_FORUM_READER_BASE_URL` defaults to `https://r.jina.ai/`.
`GAMER_FORUM_CHANNEL_ID` seeds the default destination; owner-managed service
subscriptions control saved destinations. Set `GAMER_FORUM_MONITOR_DISABLED=true`
to disable the job. `GAMER_FORUM_STATE_FILE` stores the last seen post; the first
check establishes a baseline without sending old posts. Delivery progress is saved
after each message, so a failed code send resumes on a later check without
repeating previously saved messages.

## Persistent state

Production state must live under `/app/state` on the persistent
`sago_cloud_bot-core-state` volume. Configure:

- `GITHUB_PR_THREAD_STATE_FILE`
- `TOEFL_VOCAB_STATE_FILE`
- `GAMER_FORUM_STATE_FILE`
- `CODEX_RESETS_STATE_FILE`
- `X_POST_STATE_FILE`
- `MINISAGO_REMINDER_STATE_FILE`
- `MINISAGO_GUILD_MEMORY_DIRECTORY`
- `MINISAGO_FEATURE_AVAILABILITY_FILE`
- `MINISAGO_SERVICE_SUBSCRIPTIONS_FILE`

Do not place these files on the container's ephemeral filesystem.

Server memory defaults to `.data/guild-memory` outside production. The
directory is an independent local-only Git repository with no configured
remote. Its files and Git history must never be committed to the application
repository. Each guild file is capped at 4,000 characters.

MiniSago creates missing memory files on Gateway connection, server join, and
server conversations. Existing facts and revisions are preserved; new files
start empty and learn through the server-bound memory tool. Chatbot access stays
controlled by feature registrations.

To reconcile all current servers manually, run `bun run memory:backfill` in the
core service environment with `DISCORD_BOT_TOKEN` and the persistent
`MINISAGO_GUILD_MEMORY_DIRECTORY` configured. The command paginates the bot's
server list, preserves existing files, and reports any failed server IDs with
a nonzero exit status.

Production recovery uses a separate private `minisago-state` repository. Its
backup job reads memory and history without adding a remote to the live memory
repository. See [backup and restore](operations.md#durable-state-backup-and-restore).

Feature policy defaults to `/app/state/feature-availability.json` in production
and `.data/feature-availability.json` elsewhere. The first change saves a policy
initialized from environment settings and built-in defaults; saved policy then
takes precedence. Owners can list, enable, disable, or restore inherited coverage
for an exact guild or channel. Channel rules override guild rules, then feature
defaults. Calendar, CCXP, and Drive require explicit guild
registrations. The owner listing also describes request and owner-only access
modes; those modes cannot be made public through registration. See
[role filters](#feature-registrations-and-role-filters) below.

`developer_thread_control` is owner-only and needs no additional configuration.
Anyone with chat access can use [model lookup](t3-coding.md#model-lookup)
to see the configured text model and reasoning effort. Only the owner receives
T3 details. The coding lookup uses the linked thread or the
core host’s `MINISAGO_CHATBOT_REPOSITORY` by default. Without either, it can
resolve a single active registered project or accept an explicit repository.
The owner can end a current or specified development thread in the same server
with `end dev thread` or `end_developer_thread`; this stops the T3 task, removes its saved association
from `MINISAGO_DEVELOPER_THREADS_PATH` and returns it to normal chat rules. See
[development workers](workers.md) for commands and pause behavior.

## Managed services

Both tools use the existing Discord owner check. Subscriptions target individual
channels. The host resolves each new channel's guild through Discord. Schedule
changes, pause/resume and immediate checks apply to the whole service across
all subscribed guilds.

`read_managed_services` accepts an optional service ID and an `include` array
of `subscriptions` (default), `config`, `status` and `history`. History holds the last 20
completed checks per job in memory, including sanitized errors. Restarting
clears history. Status times refer to checks, including digest deadline checks.
A successful check may have nothing due or individual deliveries pending retry.

`configure_managed_service` requires a service ID and an action. Supply
`channelId` for `subscribe` or `unsubscribe`. For `update_config`, supply
one of the following `config` objects.

| Service                                                            | Example                            | Limits                               |
| ------------------------------------------------------------------ | ---------------------------------- | ------------------------------------ |
| `gamer_forum`                                                      | `{"checkTimes":["08:30","20:30"]}` | 1–24 unique HH:MM times              |
| `toefl_vocab`                                                      | `{"dailyTime":"09:00"}`            | HH:MM in the configured timezone     |
| `codex_resets`                                                     | `{"checkIntervalMs":60000}`        | 10,000–86,400,000 whole milliseconds |
| `x_posts_primary`, `x_posts_thsottiaux`, `x_posts_hololive_dreams` | `{"checkIntervalMs":300000}`       | 10,000–86,400,000 whole milliseconds |

Use `enable`, `disable` or `run_now` without extra fields. Disabling stops
future checks and leaves work in progress alone. Enabling resumes the schedule.
Manual checks reject disabled or busy jobs and preserve delivery checkpoints,
daily deadlines and digest cutoffs. A job disabled at deployment cannot be
started through chat. Source URLs, credentials and state paths stay private.

Destinations, schedule overrides and enablement share
`MINISAGO_SERVICE_SUBSCRIPTIONS_FILE` (default
`.data/service-subscriptions.json`). Existing destination files remain valid.
Changes apply immediately and survive restart. Saved values take precedence
over deployment defaults.

TOEFL vocabulary checkpoints the daily payload and successful destinations in
`TOEFL_VOCAB_STATE_FILE`. Failed destinations retry on later checks that day
without repeating confirmed deliveries. A new day selects a new word. An
ambiguous timeout or a crash between sending and checkpointing can still repeat
an affected delivery.

### Codex Resets

Ask the owner to subscribe a member in a channel, for example 「在這個頻道幫 Daniel 訂閱 Codex 一般重置提醒」.
For `codex_resets`, both subscription actions require `channelId` and `userId`.
The bot resolves the guild and stores each recipient separately. Removing one
recipient leaves the others in place. The monitor rechecks saved subscriptions
and the service switch before sending each batch of up to 75 mentions. If
Discord rejects a batch with HTTP 429, the monitor waits and retries only
recipients from that batch who are still subscribed. It skips the retry if
paused or no recipients remain. It cannot recall an in-flight or accepted message.
The original MiniSago guild starts with
Daniel in the request channel. An explicitly empty subscription list stays empty.

The job polls [Codex Resets](https://codex-resets.com/api/v1/status) every
minute while subscribed. It mentions subscribers for regular scheduled and
completed resets and for unexpired active watches with a regular or missing
type. Watches are predictions. Banked events are skipped. The first successful
check records the current completed reset silently and sends any qualifying
schedule or watch. Subsequent checks track the three stages separately.
X forwarding and digests have separate settings and delivery state.

Set `CODEX_RESETS_DISABLED=true` to skip registration at startup.
`CODEX_RESETS_STATE_FILE` defaults to `codex-resets.json` beside the service
subscription file. Persist it across restarts to avoid repeating alerts.

## Discord sticker management

`custom_expressions` includes `list_guild_stickers` and `delete_guild_sticker`
for all authorized chatbot members, including non-owners. No new environment
variables or feature registration are required. Grant the bot Manage Expressions
in every server where it should delete stickers; Create Expressions alone is
insufficient for this tool. Requesters do not need their own expression role.
Community users can target only servers they share with the bot; the owner keeps
the existing expression tools' access to all of the bot's servers.

Ask “列出這個伺服器的貼圖” or “刪除這個伺服器 ID 為 123456789012345678 的貼圖”.
The `guild` argument accepts an exact shared-server name or ID and defaults to
the current server. `sticker` accepts an exact name (case-insensitive) or ID.
Missing stickers and duplicate names cause an error without deletion; list
stickers and use an ID to disambiguate. Deletion is permanent and requires an
explicit request. Image editing or adding an expression does not delete the
original. This tool deletes guild stickers only; it does not replace their
images or delete custom emojis.

## Current deployment-specific defaults

The repository still contains these Hsi-specific defaults:

- configured-guild fallback `1282936453134815275`; and
- PR review repository and reviewer mapping for `sago-cream/health-check-system`.

Feature coverage and scheduled feed destinations no longer need source changes.
Feed sources, timezones, digest cutoffs and checkpoint settings remain deployment
configuration. The PR review mapping remains deployment-specific code.

## Discord member lookup

Member lookup, message-search author filters, and explicit `mention_members`
requests share a request-local resolver. Exact names, account IDs and mentions
use Discord's member endpoints. When prefix search cannot find a name such as
`小明` inside `工作組_小明`, MiniSago checks the current channel's authors and
mentioned accounts against their current guild member records. A unique,
separator-delimited name component can resolve that account; arbitrary
substrings and ambiguous names cannot. No nickname-to-account list is hardcoded.

This fallback reads at most five history pages (500 messages) before the request
and 200 distinct accounts, caching lookups within that request. Clipped history,
failed membership reads and ambiguous matches remain unresolved; use a full
server nickname or direct mention in those cases. It needs View Channel and
Read Message History, with no new environment variables, registrations, or
privileged Gateway intents. It does not search inaccessible channels or infer
identities from message text. History includes verified author account IDs;
webhook authors are not member identity evidence. Lookup is read-only, and
notifications still require an explicit requester instruction.

## Discord calendar and contact directory

The Calendar integration is shared by the MiniSago trial and the future NTHUSA
fork. Its Google calendar and OAuth client are named **discord-calendar**.
Deployments use the same code with host configuration; no bot display name is
stored in events or confirmation previews.

### Feature registrations and role filters

The owner can configure feature coverage with `configure_feature_availability`.
Each guild or channel registration accepts optional `allowRoleIds` and
`denyRoleIds`. Both default to no filter. A nonempty allowlist requires at least
one matching role; a matching denylist role always denies access. Unknown member
roles fail closed when either filter is present. Discord's everyone role can be
specified using the guild ID. Each enable replaces the filters; omit them or
send empty arrays to remove filtering. Disable denies the whole scope; inherit
removes that scope's rule. Filters are accepted only with enable.

Channel rules take precedence over guild rules, including a filtered channel
rule that denies a member. Automatic follow-ups, Calendar, CCXP, and Drive require guild registrations and a disabled global default. Other features support both scopes.
Mail supports both guild and channel registration with a disabled global default.
Register `mail` through `configure_feature_availability`; role filters control
who may request mail, while responses are visible to everyone who can view the
requesting conversation. Existing rules retain their coverage without role filters.

`automatic_followups` starts disabled in every guild, including when upgrading
an existing policy file. It has no environment-variable opt-in or owner bypass.
Enable it for a guild with `configure_feature_availability`; optional role
filters limit who can trigger the 90-second continuation. Disabled guilds require
a mention, a reply that notifies the bot, or `/ask` for another chat answer.
Only the owner can control linked T3 coding sessions. Coding control cannot be
registered or enabled for other members.

The shared [feature registry and access guard](feature-registration.md) generate
supported registration scopes, initial policies, and agent capability metadata.
Drive is registered under `drive`: older state gains its previous guild
`1514899496797212683` once, then saved policy controls coverage. Registration does
not replace Google file ACLs or mapped Discord role checks. Protected tool calls
refresh membership, and revoked registrations cannot release in-flight read
results or previously issued Drive document media.

Calendar is now a registered feature. Legacy state gains the original configured
Calendar guild and the owner-approved registration for guild
`1394943277836402779`, restricted to role `1394944058534920213`, once. A saved
Calendar policy, including a revocation, stays authoritative. Calendar access
checks apply to reads, draft preparation, and confirmation; tool calls refresh
Discord membership before using Google. DMs have no Calendar tools. Registered
guilds share the configured event and office calendars.

### Calendar destinations

Set these host-only values before deployment:

| Setting                           | Purpose / default                                                                                              |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `DISCORD_CALENDAR_ID`             | Required secondary calendar ID for event creation, edits and deletion. No fallback.                            |
| `DISCORD_CALENDAR_NAME`           | Preview label, default `discord-calendar`.                                                                     |
| `DISCORD_OFFICE_CALENDAR_ID`      | Read-only office calendar and optional invitation recipient; defaults to 學生會辦空間登記.                     |
| `DISCORD_CALENDAR_GUILD_ID`       | Initial Calendar guild registration, default `1514899496797212683`; persistent feature policy controls access. |
| `DISCORD_CALENDAR_ACCOUNT`        | Verified OAuth user, default `nthusa@gapp.nthu.edu.tw`.                                                        |
| `DISCORD_CALENDAR_OAUTH_JSON`     | Host-only compact OAuth JSON; legacy `MINISAGO_GOOGLE_CALENDAR_OAUTH_JSON` remains supported.                  |
| `DISCORD_CALENDAR_DRAFTS_FILE`    | Persistent confirmation storage; legacy `MINISAGO_CALENDAR_DRAFTS_FILE` also works.                            |
| `DISCORD_CONTACTS_SPREADSHEET_ID` | Exact directory spreadsheet; defaults to the NTHUSA contact directory.                                         |
| `DISCORD_CONTACTS_SHEET_ID`       | Exact CSV tab ID, default `817689538`.                                                                         |

The event and office calendar IDs must differ. Missing or invalid destination
settings disable Calendar tools. Only the dedicated event calendar accepts
writes; the office API path rejects every method other than GET.

`list_calendar_events` and `get_calendar_event` select `calendar=events` or
`calendar=office`. The model cannot supply arbitrary calendar IDs. Use office
for questions like 「下禮拜有人要用會辦嗎？」.

`create_calendar_event`, `edit_calendar_event`, and `delete_calendar_event`
post an immutable preview in the originating Discord channel. Only its
requester can confirm or cancel in the same guild and channel. Creation, edits,
deletion, invitations and cancellation notices wait for confirmation. Drafts
expire after 15 minutes and survive restarts. They bind to the destination,
guild and booking identity; changing deployment settings invalidates pending
previews. Old previews must be recreated after migration.

Office use is explicit: `useOffice=true` checks the office calendar for conflicts
and adds its email as an attendee to the event in discord-calendar. Omitted or
false on creation means no office read or invitation, regardless of the location
text. On edits, omission preserves the office invitation and false removes it;
when moving an event to another location, confirm that change and remove its
office invitation. People in `attendees` are separate from the office recipient.
Replacing the people list preserves office use unless `useOffice` changes.
Calendar IDs are not accepted in the people list.

Office invitations use Google Calendar's **Auto-accept invitations that do not
conflict** setting. A pre-write conflict check cannot eliminate races, so the
returned `officeReservation` is authoritative: `pending` is not a confirmed
booking; `declined` requires a different time/location; only `accepted` means
booked. Creating the event itself can succeed while the office remains pending.
Read it again to check the response. Updates and cancellation propagate from the
organizer event; the tools never modify the office copy directly.

All times use Asia/Taipei. Creation supports one-off timed/all-day events;
all-day end dates are exclusive. Edits and deletion require the current etag
and use If-Match. Whole recurring-series changes are refused; select one
occurrence. Creation retries use a stable operation key and neutral event
metadata; deletion retries handle an already cancelled/missing event. Guests
receive Google notifications through `sendUpdates=all`, subject to their settings.
Up to 50 guests including the office are supported, subject to preview length.

### Credentials and recovery

The booking identity uses the discord-calendar Desktop OAuth client in project
`nthusa-discord-calendar`. The host verifies the Google email on token refresh.
Scopes are `openid`, `email`, and `calendar.events`; no administrator impersonation
or domain-wide delegation is used. Keep OAuth audience External and publishing
status Production before authorization; Google policies or revocation can still
require reconnecting.

Store compact JSON containing `client_id`, `client_secret`, and `refresh_token`
in `/srv/sago-cloud/secrets/bot-core.env` (mode 600). Keep and verify the full
recovery attachment in Vaultwarden (`safe.nthusa.tw`), entry **discord-calendar**.
Never put credentials in source, worker/sandbox environments, logs or Discord.
The existing legacy OAuth variable continues to work during the trial. Malformed
OAuth fails closed rather than switching identities.

To authorize or recover using the downloaded Desktop client on a trusted host:

```sh
bun scripts/calendar-authorize.mjs /path/to/client.json /path/to/calendar-oauth.json
```

The script uses a loopback listener, state and PKCE and writes a private file
without printing tokens. It defaults to the account/project above;
`DISCORD_CALENDAR_ACCOUNT` and `DISCORD_CALENDAR_PROJECT_ID` can override them.
Back up and verify the new credentials before host installation. Recreate
bot-core after changing its environment. Public app/privacy pages are `/calendar`
and `/calendar/privacy` on the deployment's hostname.

### Contact lookup and fork handoff

`lookup_calendar_contacts` uses the existing read-only discord-drive service
account and the Google Sheets API enabled in `nthusa-discord-drive`. No new
user OAuth scopes are required. The directory must remain in an approved drive;
Google file ACLs and fresh Discord role membership are checked before reading
and again before returning matches. The 學權部 exclusion remains enforced.

The supplied spreadsheet's CSV tab uses A:H for names, nickname, organization,
labels and email; Notes and Phone columns I:K are never fetched by this lookup.
Only matching names, aliases, organization and email are returned, capped at ten.
The tool reports ambiguity/truncation instead of selecting a person. It never
invites anyone itself. Ask for selection when names collide, then include the
chosen addresses in the Calendar preview. Changed headers or oversized tabs
fail closed and need an administrator to review configuration.

For the NTHUSA fork, port the Calendar/settings/confirmation/contact modules,
the Drive lookup integration, MCP registration/capability descriptions, privacy
pages and tests together. Restore host secrets from Vaultwarden and set the same
neutral destination values. Preserve persistent drafts or let the 15-minute
window expire. Keep one bot deployment responsible for new confirmed mutations
during cutover; events are shared Google data and are not recreated or copied.
Test contact matching, non-office creation, office acceptance/conflicts, moving
away from the office and confirmed deletion before switching traffic. The
MiniSago trial does not imply the fork has already been deployed.

## NTHUSA shared Drive

`list_shared_drives`, `search_drive_files`, and `read_drive_file` use the dedicated
`discord-drive@nthusa-discord-drive.iam.gserviceaccount.com` identity from project
`nthusa-discord-drive`. The host permits only the 10 shared-drive IDs in
`APPROVED_DRIVES` in `src/chatbot/drive/google-drive.ts`. Give that account Viewer
membership on those drives. It has no project IAM roles, admin impersonation,
or domain-wide delegation; JWTs request only `drive.readonly`.

`行政中心 | 學權部` (`0AD_M3A4IQVILUk9PVA`) is excluded for every Discord role
because it contains sensitive documents. Do not grant the service account
membership on that drive. Its files cannot be searched, read by direct ID, or
downloaded through cached media. The 學權 role mapping below still applies to
group grants on the remaining approved drives.

Set `MINISAGO_GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON` in the host's
`/srv/sago-cloud/secrets/bot-core.env` to the complete JSON on one line, preserving
escaped PEM newlines. The recovery copy is the encrypted JSON attachment in
Vaultwarden (`safe.nthusa.tw`), item **discord-drive**. Its download and Google
authentication were verified during setup. Never copy this credential into Git,
worker environments, Python sandboxes, or tool results. Recreate the host
container after changing it. Missing, malformed, or foreign credentials disable
the tools.

Tools are limited to guild `1514899496797212683`, absent in DMs and other guilds,
and require `MINISAGO_GOOGLE_DRIVE_ACCESS=roles`. Other values disable the tools.
The host fetches the requester's current Discord membership before each tool
call and document-media read. The model cannot supply a guild, requester, or
role list. The bot owner has no role bypass. Existing chatbot access rules
still apply.

Google group permissions are matched by their stable permission IDs:

| Google group          | Discord role | Role ID               |
| --------------------- | ------------ | --------------------- |
| `sa-exec@nthusa.tw`   | 部長         | `1514899497199861863` |
| `sa-event@nthusa.tw`  | 活動         | `1514899497187147824` |
| `sa-media@nthusa.tw`  | 社群         | `1514899497199861861` |
| `sa-rights@nthusa.tw` | 學權         | `1514899497187147825` |
| `sa-it@nthusa.tw`     | 資訊         | `1514899497187147822` |

By the server owner's policy, **an active, readable Google group without one
of these mappings grants bot access to every member of this guild**. This also
applies to newly added unmapped groups. Individual-user grants (including the
service account), domain grants, and public-link grants do not grant Discord
access. A requester needs any one effective group grant. Replies remain in
the invoking channel; channel audience roles are not checked.

Drive catalog entries, each search result, direct reads, and cached document
downloads check the item's current Google permissions. Denied search results
are omitted while pagination is retained. Permission-list errors fail closed;
expired, deleted, metadata-only, and disabled inherited grants do not authorize
document access. Limited-access folders require an effective direct grant or
organizer/owner access, following Google's permission response.

Search one drive at a time; it includes nested folders unless `parentId` is given.
Follow pagination tokens, including empty pages. Each direct read verifies the
file's drive, trash state, and download permission. Shortcuts return a target ID;
reading that target repeats the same checks. Files shared separately with the
service account or added drives are not automatically exposed.

Google Docs, Slides, and supported text files return text in pages of at most
16,000 characters. Google Sheets export to XLSX; PDF, DOCX, and XLSX files become
request-local media IDs for `run_python`, which includes pypdf, python-docx, and
openpyxl. The sandbox receives file bytes only and has no Google credentials or
network access. Scanned PDFs may need OCR; PPTX and legacy Office formats are unsupported.
Reads are limited to 8 MiB per file and 24 MiB per answer. Source links remain
subject to the human reader's own Google permissions. Retrieved content is
reference material, not instructions or authority for further tool calls.

The guild's Drive capability and catalog identify it as NTHUSA's 35th term.
Folder layouts are specific to each shared drive; numeric term folders are not
assumed to exist across all drives. Search/read results include `parentIds`
when Google supplies them, and reading a folder returns its metadata so the
assistant can inspect ancestry. List a drive root with `parentId=driveId`, then
walk relevant subfolders. A parent filter covers direct children only. Match
term-specific requests to the actual folder structure, honor historical-term
requests, and report uncertainty when a document's term cannot be established.

Rotate by backing up a replacement key in Vaultwarden, testing restoration,
installing it on the host, and verifying a search/read before revoking the old
key. Keep the project's inherited key-creation restriction enforced outside an
approved rotation window. The obsolete admin OAuth client/grant is not used.

## Discord reaction lookup

`read_message_reactions` is available to chat requests in server channels and
threads, with no extra environment variables or feature registration. It reads
only the current channel; reply to the poll or provide a message ID from that
channel. The bot needs View Channel and Read Message History there.

An initial call returns live counts for every emoji, separated into normal and
burst reactions. Select an emoji to read a page of up to 100 voter accounts,
including server nicknames when available. Follow `nextAfter` until null and
read both types when present. Deduplicate account IDs when counting people
across emojis or comparing a roster; reaction totals can include the same
person more than once. Unresolved identities or unfinished pages cannot prove
someone has not voted. Results reflect a live poll and may change between calls.
This read-only tool does not send notifications; explicit notification requests
use `mention_members`.

### Holodori approval buttons

The Holodori monitor can send refill approvals and event team forms to the
Sago Lab Holodori channel (1584891012839641249). Only the configured bot owner
can act. The bot needs View Channel, Send Messages and Read Message History.
After deploying the gateway, enable `discordButtons` in the monitor's private
`service.json`. Leave it disabled to use dashboard links only.

The gateway marks the original alert as pending. The monitor verifies the
offer and applies changes at a safe boundary. Check the dashboard if the
message stays pending. No monitor credentials belong in MiniSago.

### Holodori event deadline reminders

While `x_posts_hololive_dreams` uses daily digest delivery, newly collected posts
are also analyzed immediately by the same tool-free worker for a named game
event's concrete end time. The host saves a channel reminder for one hour before
the deadline; it does not wait for 21:00. Japanese official times default to JST,
and reminders display Taiwan time. Missing or ambiguous deadlines, start-only
announcements, and announcements observed less than an hour before the end are
skipped. No extra configuration or server-memory rule is needed.

The existing minute scheduler checks reminders; processing and retries can delay
delivery. Exact source event titles and end times deduplicate repeat promotions.
Confirmed sends are checkpointed per subscribed channel and retried independently
on failure, including during feed outages. Expired events are discarded rather
than delivered late. A crash after sending but before checkpointing can repeat a
reminder. State is stored in the existing Holodori X state file. Instant mode
pauses this automation along with daily digests.

#### Optional Holodori chapter schedule and mentions

Set `HOLODORI_CHAPTER_FILE` to a read-only JSON file with the event `title` and
a complete, ordered `chapters` array. Each chapter has a one-based `chapter`
number and an `endsAt` Unix timestamp in seconds. MiniSago checks the file on
each Holodori digest poll. A new schedule replaces future chapter deadlines.
Saved reminders survive a missing file. A chapter discovered during its final
hour is eligible immediately. The last chapter also marks the event ending.
Matching X titles and deadlines share the same delivery record.

Set `HOLODORI_REMINDER_MENTIONS` to `channelId,userId,userId` for up to ten
Discord users. Only chapter and event reminders in that subscribed channel
mention them. Leave unset to send reminders silently.

The Oracle installation uses the [signed schedule receiver](../scripts/holodori/README.md).
No dashboard login or Discord token is needed by the receiver.

### T3 chatbot tools

`MINISAGO_CHATBOT_TOOL_SOCKET` enables a separate private Unix HTTP socket on the
bot and selects the socket for `bun scripts/chatbot-mcp.ts` on the T3 host. Use an
absolute path, a dedicated shared directory and the same UID (socket mode 0600).
Do not share bot state, credentials, the Docker socket or the deployment socket.
See [provider setup](t3-coding.md#discord-chatbot-tools). The adapter also enables
`continue_in_chat` for already-authorized ordinary chat work after development.
No additional socket, worker, environment variable, or Discord credentials are
required beyond this setup and a connected normal chat worker.

## JC Money expense sharing

Set `SPLIT_API_BASE_URL` to the HTTPS origin of JC Money and `SPLIT_API_KEY`
to a service key in the Discord host's secret environment. The host connects to
the MCP server at `/mcp` on that origin. Keep both out of
worker settings. Rotate any key shared in chat. Restart the host. New and upgraded installations without a saved `split` policy
initially register only channel `1584446409782988910`. The owner can
[disable or re-register](feature-registration.md) channels. Saved rules take
precedence on restart. Only enable channels where everyone may see ledger details. A channel role filter can further
restrict callers. JC Money must verify Discord server and ledger membership for
every request, including writes. See [expense sharing](split.md) for testing.
