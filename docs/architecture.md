# Architecture

MiniSago separates Discord authority from model execution. The hosted service
owns identity, permissions, context retrieval, and Discord actions. Authenticated
workers connect outbound and use the OpenAI Responses and Image APIs.
The container handles chat and voice; an optional Mac helper handles bounded file
requests only.
Owner coding connects directly to an independently running T3 environment.

## Deployment topology

```mermaid
flowchart LR
    U["Discord user"] --> D["Discord Gateway / REST"]
    D --> H["Hosted service<br/>authorization, context, actions"]
    H --> W["Reserved outbound<br/>WebSocket workflow"]
    W --> O["Oracle worker<br/>chat"]
    W -. "explicit file requests only" .-> M["Mac helper<br/>file search and delivery"]
    O --> A["OpenAI Responses and Image APIs<br/>API key required"]
    M --> A
    H --> T["T3 environment<br/>coding sessions and workspaces"]
    T <--> UI["T3 UI"]
    H --> S[("Monitor and webhook state")]
    O --> V[("Skillbook, GitHub,<br/>and trace volumes")]
```

Workers expose no public port. The always-on container handles chat and voice. The
Mac helper handles explicitly requested local files only and is never chat fallback.

## Components

### Hosted service

The Bun service handles Discord events and REST calls, GitHub webhooks,
requester authorization, permission-filtered history, member lookup, worker
routing, and result delivery. It also owns reminders, feed monitors, voice
coordination, and persistent feature and subscription settings.

### Workers

Bridge secrets determine each worker's profile:

| Profile   | Capabilities | Selection                             |
| --------- | ------------ | ------------------------------------- |
| Container | `chat`       | All chat, voice, routing, and digests |
| Mac       | `mac`        | Explicit owner file requests only     |

Workers advertise capacity. A workflow reserves a worker through chat routing
and answering. API chat uses stateless Responses requests with locally retained
encrypted reasoning for tool continuations, and request-local MCP clients.
Every model job requires an API key. The worker creates and cleans up a separate
attachment workspace per answer; it never uses a subscription-authenticated Codex
process for hosted bot output.

T3 owns coding sessions, providers, project defaults, worktrees, and history.
The host's OAuth MCP client creates and messages ordinary T3 threads. A small
Discord relay persists only associations and delivery checkpoints. Coding
continuations reach T3 without acquiring a chat worker or running the router.
An explicit request for another coding thread runs the router and opens a
separately linked sibling in the same Discord parent channel.
See [T3 coding](t3-coding.md).

## Chat request lifecycle

1. The Gateway recognizes a mention, reply, owner DM, or active continuation.
2. The host authorizes the requester, gathers nearby messages, reserves a worker,
   and creates a short-lived MCP session.
3. Existing coding associations go directly to T3. Other owner requests run a
   bounded router using active T3 projects. It chooses `chat`, bounded Mac file
   access, or a T3 coding project (the internal route value remains `oracle`).
   For coding, the host releases request credentials and its chat worker after
   creating the T3 session. Replies and T3 UI work continue that session.
4. The worker answers using the request, conversation, and supported attachments.
   It can fetch additional history, accessible guild search, member aliases,
   and metadata about a previous answer through `resolve_context`.
5. The host validates and posts the reply, reaction, or files, then revokes the
   MCP token and releases the worker.

Community and owner text chat and FX Lab research use GPT-6.3 Astra with
medium reasoning. X post digests, live voice replies, social actions and the
owner routing fallback use the same model with low reasoning. Jev remains the
first router for eligible owner requests. Coding uses the T3 project defaults. Ordinary stages have bounded request deadlines. Coding
continues independently of bot deployment and Discord connection lifetime.

## Context and MCP

discord-mail serves hosted Google consent pages under `/mail`. A host-only
encrypted SQLite store holds one read-only grant per approved mailbox and short
lived invitation/OAuth state. The MCP capability and search/read tools are bound
to owner-registered guilds/channels with current Discord membership and role
filters, or the owner’s private text DM. Workers receive only bounded results. See
[mail setup](mail.md).

The host exposes one Streamable HTTP MCP endpoint. Tokens expire after 16
minutes and bind to one workflow's requester, guild, channel, worker profile,
and repository. `resolve_context` batches history, guild search, member lookup,
and previous-answer metadata in parallel.

Other tools cover reminders, voice, owner messaging, and expression
management. The request's capability catalog lists available and conditional
conversation, attachment, reaction, development, Mac, and MCP features.
Owner-only features are omitted for other requesters; the host binds identity
and destinations wherever possible.

A typed feature registry declares access modes, scopes, defaults, requirements,
DM/voice rules, and capability metadata. The shared access guard binds trusted
request identity, refreshes protected guild membership, and checks registration
at execution and before releasing read results. MCP tools must declare a feature;
owner-only tools remain owner-only. Integration credentials, Google resource ACLs,
and Calendar confirmation remain additional checks. See
[feature registration](feature-registration.md).

Owners can change feature coverage without deploying. Persisted channel rules
override guild rules. The managed service registry shares each job's
running flag between manual and scheduled checks. The owner guard
protects both service tools. A separate
store serializes destination, schedule and enablement changes for Gamer Forum,
X subscriptions, Codex Resets and TOEFL. Codex Resets stores one row per guild, channel and user and checkpoints deliveries independently of X. Jobs read destinations before delivery. X
services use instant reposts unless opted into daily digests; only Holodori is
opted in by default. Digest monitors persist collected posts, request tool-free
Traditional Chinese summaries through a dedicated worker job at the daily 21:00
Taipei cutoff, and checkpoint
message progress per destination for retries. See
[Configuration](configuration.md) for registrations and role filters.

The Kyushu trip planner exposes guild-bound itinerary reads and typed schedule
edits without database credentials. Ordinary answers also receive the optional,
read-only [NTHU Campus Assistant MCP](https://api.nthusa.tw/mcp), covering campus
search, buses, courses, announcements, dining, libraries, newsletters, and
electricity. Its outage does not block unrelated answers.

Linux answers receive a request-local media MCP server. Attachments, member
avatars, and generated outputs share opaque `mediaId` references. Tools inspect
and transform images, extract frames, and produce bounded MP4, MP3, or GIF
outputs through fixed FFmpeg presets, or use bounded Python computation.
The worker exchanges bytes only through the request's bearer-bound media
endpoint. Tokens and local manifests are request-scoped. See
[Security](security.md#attachments-and-mac-files) for limits and isolation.

Reminders bind to the requester and current channel, with at most 50 active
reminders per requester. Relative timers need no timezone; wall-clock and
recurring requests need an IANA timezone or an unambiguous location.

Operators can add `skipIfImagePosted: { threadId, userId }` to durable reminder
state. Before sending, the host verifies the image thread belongs to the reminder's
channel, or shares a parent with its destination thread, and checks for that
user's image attachments or embeds since local midnight. Legacy reminders use
Asia/Taipei. A match skips that occurrence while
the recurring schedule advances; Discord failures leave it due for retry.
Ordinary edits preserve the condition. Chat tools show it when listing or editing
reminders but cannot configure it.

## Prompt harness and context policy

Hosted prompt plans have three layers.

1. MiniSago policy and capability mode are developer instructions.
2. A fixed task instruction selects answering, routing, social action or digesting.
3. The Responses API receives the request and bounded context as input. Only the
   current request authorizes actions.

Chat and API routing use concise capability descriptions with host-supplied
conditions and tool subsets. The chat adapter appends MCP server instructions,
including mail privacy rules when mail is enabled. The [prompt evaluation suite](../worker/src/prompt-eval/README.md)
exercises this adapter with fixture tools and the configured model profiles.

Discord normalization supplies text, embed fields, forwarded snapshots, reply
targets, and attachments. Routing, answering, ambient reactions, and T3 share
context preparation and budget accounting. The API router and chat worker
receive image inputs and bounded extracted text. Jev classifies only the
execution route for text-only context; the API router resolves the starting repository before thread creation.

T3 coding follows its provider and project instruction discovery. Chat jobs
disable implicit repository guidance.
Permissions, MCP bindings, command wrappers, and output schemas enforce
capabilities outside the prompt.

Context budgets keep the newest messages and report both dropped items and
truncated text. Unavailable replies and capped forwards carry omission records;
attachment preparation reports unsupported, capped, failed, and truncated reads.
Shared raw Discord fixtures exercise outbound routing, chat, reaction, retrieved
context, and T3 payloads in the existing CI test suites. Taiwanese slang
references load only when relevant terms appear. Identity, trust, and output policy remain loaded. Policy, task, and
context versions and sizes are recorded in traces; private reasoning is not.

Host-derived addressing metadata distinguishes mentions, replies, owner DMs,
and continuations. The answer classifies relevant personal references to keep
its wording consistent; that classification is not posted to Discord. Genuine
self-introductions mark the self-name for host validation. Other unmarked
self-names get one tool-free, networkless repair attempt; unresolved violations
are rejected.

The host maintains a small curated memory
file per guild, injected as bounded untrusted context with stable entry IDs.
Authorized members can teach or correct durable server vocabulary and facts.
Temporary, uncertain, sensitive, or behavioral content is excluded. The
server-bound tool records requester and message provenance and accepts no guild
ID from the model.

Guild memory is human-readable Markdown in persistent storage. Serialized atomic
writes are committed to an independent local Git repository with no remote for
rollback. Discord history remains request-scoped. Sanitized operational traces
are retained for 14 days and exposed only as bounded previous-answer metadata.

The model uses native web browsing first for relevant shared public links. The
bounded `read_link` MCP tool provides a fallback for websites and social posts. X profiles use the same RSS parser as the X monitor to expose a
bounded recent window of authored posts, replies, and media URLs through FxTwitter.
Discord MCP instructions define reading before content claims. Page reads and Threads search share reader transport,
timeouts, response limits, and configuration. Broad `search_threads` calls require an
explicit search request. Protected sources keep their authorized tools and access
rules. Context retrieval retains webhook previews as labelled,
untrusted text without member aliases; webhook messages never acquire owner
authority from their display names. See [link reading configuration](configuration.md#shared-links-and-threads-search).

## Background features

The Gateway also handles improved Instagram, X, Threads, and Facebook embeds, quick-reply
nudges, voice, and optional ambient reactions. Ambient messages are buffered;
a delayed evaluation may add one validated reaction and never an unsolicited
reply. Monitors and webhooks use persistent state to avoid duplicate delivery.
FX Lab uses one non-overlapping minute monitor and an isolated, owner-bound research
worker purpose. Each review gets a temporary MCP session for research, private notes and announcement drafts. The host builds a bounded conversation from committed journal entries. MiniSago sets the next review time and optional price alerts in
the journal. The core
persists the research journal before dispatch, then sizes and submits a bounded demo order
through a private Spotware CLI socket or the cTrader Open API demo endpoint. Broker-confirmed account state is authoritative;
no local portfolio or live-trading endpoint exists. Order intent is durable before
submission. Openings reconcile by label, uniquely matched position receipt or client order ID. Reductions use a
unique position-linked order and deal history, without replay. The
worker has no broker credentials or trading tools. Opted-in lab channels use
the shared mirror queue and dedicated webhooks to relay human text. Local mentions use community chat with read-only portfolio context. Research never receives that conversation. See [FX Lab](fx-lab.md).

See [Operations](operations.md) for deployment, backups, and recovery.
