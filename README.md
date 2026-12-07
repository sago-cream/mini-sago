# mini sago

<img src="site/public/images/minisago3.png" alt="mini sago icon" width="160">

An AI-powered Discord bot for conversation, channel summaries, emoji management,
and development through T3 coding sessions.

All hosted bot model jobs require `OPENAI_API_KEY`: chat, voice replies, routing,
digests, Mac file replies, and image generation use the OpenAI API.
Chat and voice run in a container; an optional Mac helper handles explicit file
requests only. See [API setup](docs/workers.md#openai-api-chat).

Check out the full feature list on our [site](https://mini.sagocream.com/).

Mention MiniSago or reply to her message to continue a conversation. Automatic
90-second follow-ups are off in every guild by default; the owner can opt a guild
in through [`automatic_followups` registration](docs/feature-registration.md).

Sago resolves names inside server nicknames such as `工作組_小明` when matching
channel participants or explicitly requested mentions. Ambiguous names stay
unresolved. See [member lookup](docs/configuration.md#discord-member-lookup).

Owner coding requests open a persistent T3 session in a registered project.
Reply in the Discord thread or open its T3 link to continue the same work, with
the project's normal model, skills, tools, and permission mode. Assistant updates
appear in Discord, including work continued in T3. Forwarded messages carry their
text, link previews, and attachments into follow-ups, even without accompanying
text. Discord question answers include forwarded text context. Context limits and
unavailable replies are reported to the model. `stop`, `status`, and
`end dev thread` control the connection without deleting the T3 workspace.
Questions use Discord forms with choice menus and free-text answers; plans,
errors, and approvals use cards with links to T3. Multi-question answers are
saved across bot restarts.
Ask to open another coding thread to start separate work in a sibling Discord
thread under the same channel, with its own linked T3 session and worktree.
Authorized self-deployments run as host jobs while T3 stays running; completion
and failure return through the same Discord thread after the bot reconnects.
Requests to open another thread in a coding conversation default to a MiniSago
Discord dev thread with a linked T3 session, never a standalone T3-only thread.
Coding requests preserve their originating Discord guild, channel, and message.
In the starting request, “here” means that origin channel; requested announcements
must be sent there explicitly, even when development uses a separate thread.

T3 can use the original Discord context through the separately configured local
chatbot tool proxy, including guild memory, channel messages, reminders where
enabled, and owner-requested sibling development threads. Each call rebuilds
its authorization; no request bearer tokens are stored in T3 history.
See [T3 coding setup](docs/t3-coding.md).

MiniSago supports continuous deployment to Sago Cloud: after `main` passes checks
and publishes its images, GitHub Actions submits the commit to the same host
deployment job used by T3. See [CD setup](docs/operations.md#continuous-deployment).

Ask Sago to generate an image or edit an attachment, avatar, or existing emoji.
She sends the result back as a Discord attachment and can add an edited copy as
an emoji or sticker when requested. Image generation uses the Linux worker's
OpenAI API key and Image API quota. See
[image generation and emoji edits](docs/workers.md#image-generation-and-emoji-edits).

Reply to a poll message and ask who reacted. Sago reads live reaction counts and
voter accounts, including server nicknames, without screenshots. See
[reaction lookup](docs/configuration.md#discord-reaction-lookup).

When shared public links are relevant to an answer, Sago reads the pages before
making claims about their contents and cites the sources. Native web browsing is
the default, with a fallback reader for inaccessible or incomplete public pages,
including original and fixed-preview social links.
Public Facebook links also expand automatically through Facebed using the existing
social webhook and reply fallback; no additional configuration is needed. X profile
links read up to 20 recent authored posts, including replies and media URLs, via
FxTwitter; this limited window is not a complete timeline. Failed
or truncated reads are reported; previews do not establish full articles or
unseen videos. Protected sources use their authorized tools. Broader Threads
searches (`海巡脆`) still require an explicit request. See
[link reading configuration](docs/configuration.md#shared-links-and-threads-search).

Gamer forum subscriptions forward new Mahjong Soul gift-code posts and send each
recognized code in its own plain-text message for easy copying on mobile. See
[Gamer forum notifications](docs/configuration.md#gamer-forum-notifications).

X subscriptions check for new posts every five minutes and repost them individually.
Daily Traditional Chinese digests are opt-in per service; only Holodori
(`@hololive_dreams`) is opted in by default, with original links every evening
at 21:00 Asia/Taipei. Pending posts and delivery progress survive restarts;
unavailable workers or failed
destinations retry on later polls. Operators can opt in other services or
disable digests. See [X digest configuration](docs/configuration.md#x-post-digests).

The owner can ask Sago to inspect Discord slash-command registration and command
permissions, or explicitly resync `/ask` to one guild without replacing other
commands. Chat feature enablement and Discord command registration are separate.
See [slash-command diagnostics](docs/bot-management.md#slash-command-diagnostics-and-repair).

Ask Sago to read the shared Settle Up group or prepare a new expense, income,
or transfer, including unequal shares, multiple payers and itemized bills.
A requester-only Discord confirmation is required before recording anything.
See [Settle Up integration](docs/settle-up.md).

## Self-host mini sago

You need a Discord application, a host for the bot, a chat worker, and
[Bun](https://bun.sh/). Owner coding also needs a separate T3 environment.

Start with [Discord setup](docs/discord-setup.md) and
[worker setup](docs/workers.md). Use these guides for the rest of your setup:

- [T3 coding setup](docs/t3-coding.md)
- [Architecture](docs/architecture.md)
- [Configuration](docs/configuration.md)
- [Security](docs/security.md)
- [Feature registration and access](docs/feature-registration.md)
- [Read-only Gmail setup](docs/mail.md)
- [Operations](docs/operations.md)
- [Bot management](docs/bot-management.md)
- [CCXP meeting retrieval and password rotation](docs/ccxp-meetings.md)
- [Durable-state backup and restore](docs/operations.md#durable-state-backup-and-restore)

For local bot development, install both dependency sets and configure
`.env.local` using the Discord and worker guides:

```bash
bun install --frozen-lockfile
bun install --cwd worker --frozen-lockfile
cp .env.example .env.local
bun run dev
```

Run only one Gateway connection per bot token. Set
`DISCORD_GATEWAY_DISABLED=true` for a local HTTP-only instance when production
uses the same token. `bun run dev` starts the bot; run the worker separately
following [worker setup](docs/workers.md).

Before submitting code, run `bun run build`, `bun run --cwd worker build`,
`bun run format:check`, and the tests relevant to your change. See the
[website README](site/README.md) for its independent setup and checks.

## Voice credits

Her voice chat uses **VOICEVOX:猫使ビィ**.
See the [VOICEVOX terms](https://voicevox.hiroshiba.jp/term/) and
[猫使 voice library terms](https://nekotukarb.wixsite.com/nekonohako/利用規約).

When hosting the bot, link this credits section from its Discord profile so
listeners can find the attribution.

Character artwork and skill introductions in X digests keep their source image previews. Other digest links remain collapsed.

Holodori event announcements with a concrete end time automatically schedule a channel reminder one hour before the event ends, independently of the daily digest.
