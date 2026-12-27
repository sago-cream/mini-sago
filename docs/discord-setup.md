# Discord Setup

This guide configures the Discord application, Gateway, and permissions.
Configure workers separately using [Workers](workers.md).

Ask 「你有哪些功能？」 for a short overview in text chat. For a specific
topic, try 「JC Money 有哪些功能？」 to get a link to the
[JC Money demo](https://mini.sagocream.com/features/#split). The guide covers
multiple setups. Access still depends on the channel and your permissions.

## Create and configure the application

1. Create a Discord application and bot.
2. Enable **Bot → Privileged Gateway Intents → Message Content**. Without it,
   Discord closes the Gateway with code `4014` and message features cannot read
   content.
3. Set **Installation → Install Link** to **Discord Provided Link**.
4. Copy `.env.example` to `.env.local` and provide the application ID, bot
   token, owner ID, and intended guild/channel access.
5. Run `bun run sync:install` to update the application's Default Install
   Settings and register `/ask` and `/mirror` globally or in the configured guild.
   The `/ask` command accepts a prompt in a public channel and returns an ephemeral answer
   visible only to its requester. The sync also clears any HTTP Interactions
   Endpoint URL so commands continue through MiniSago's existing Gateway
   connection. Install with the `bot` scope. Application defaults affect new
   installs only; update existing bot roles and channel overrides manually.

For an existing installation whose `/ask` is missing, the owner can ask Sago to
inspect global/guild registration and command permissions, then explicitly
resync `/ask` in the intended guild. Enabling the MiniSago `chatbot` feature does
not register the command with Discord. See
[diagnostics and repair](bot-management.md#slash-command-diagnostics-and-repair).

## Channel mirroring

The configured bot owner can run `/mirror` in a server text channel. The owner
and MiniSago need View Channel, Send Messages and Manage Webhooks in every channel.
The owner also needs Use Application Commands to open the panel. Install
MiniSago in all participating servers and enable Message Content. For an existing install,
ask Sago to sync `/mirror` to the intended server.

1. In the private panel, choose a server and a different text channel.
   Choose **Add another** to keep that selection while picking another channel
   on any server. Include up to ten channels counting the source. FX Lab rooms
   use their own relay and cannot join. Choose a duration (5, 10, 15, 30 or 60 minutes).
2. Check who can read every channel, then choose **Start mirror**. All channels
   receive a public notice. New human messages go to all other channels.
   MiniSago answers in the original channel once and shares that answer,
   including files, with every other channel. Other bot and webhook posts stay local.
3. Use a normal mention, `@name` or `@123456789012345678`. Single-word names
   match participants seen in the receiving channel during this session first,
   then exact member search results when available. Ambiguous names stay
   plain text. Use IDs for names with spaces. Discord requires channel access
   to receive a notification. Role and mass mentions cannot ping.
4. Run `/mirror` in any participating channel and choose **Stop mirror** to finish early.
   Each channel can have one link. Expiry, a fresh Gateway session or a host
   restart ends forwarding. The host attempts to delete temporary webhooks
   when a session ends. A crash can leave unused webhooks behind.

Ordinary posts retain the sender's display name and avatar. When the parent
exists in the destination, MiniSago posts a native Discord reply with the sender's
name in the text. An out-of-session reply shows a label without quoting
earlier messages. Give MiniSago Read Message History for replies, Embed Links
for custom emoji and sticker images, and Attach Files for uploads in every
channel. Files beyond the 10 MiB combined upload budget or failed uploads
fall back to links, which can expire. Lottie stickers link to their data.
Forwards, polls and unsupported content use labeled previews. Polls are
read-only and reactions stay local.

While active, edits and deletions of originals update their copies. Deleting
a copy detaches that message only in that destination. Copies remain when the session ends. Failed
deliveries can leave gaps. The relay retries server errors and continues with
the next message after a failure.

The owner can also ask “Mirror this channel to #lobby on Second Server” or
“Stop mirroring here”. The `mirror_channel` MCP tool uses the current channel
as its source. Supply `action` of `start` and a destination `channel` (ID,
mention or exact name), optionally `server` (ID or exact name) and `minutes`
(1–60, default 5). For a group, replace the top-level channel and server with
`destinations`, an array of up to nine objects with `channel` and optional
`server`. Ambiguous matches require clarification. Use `action` of
`stop` from any participating channel to end the whole session.

## Permissions

The synchronized permission bitfield is `9124124421184`:

- Add Reactions
- View Channels
- Send Messages
- Manage Messages
- Embed Links
- Attach Files
- Read Message History
- Connect
- Speak
- Manage Webhooks
- Manage Expressions
- Manage Threads
- Create Public Threads
- Send Messages in Threads
- Create Expressions

Manage Messages pins PR review requests and lets MiniSago replace original
Instagram, X, Threads, and Facebook messages after their proxy succeeds. Embed Links and
Manage Webhooks let those replacements retain the sender's display name and avatar
while showing the improved social embed. Manage Webhooks also lets the
[T3 relay](t3-coding.md) display the owner's name and avatar for text sent from
T3. Each opted-in [FX Lab room](fx-lab.md) also needs Manage Webhooks for cross-server chat. Thread permissions support review
discussions. Add Reactions supports answer and ambient reactions. Connect and
Speak let MiniSago join a member's voice channel and answer aloud. A private,
persistent Whisper service transcribes speech. The configured Codex worker
streams complete Japanese sentences to a private VOICEVOX engine, so playback
can begin before the full reply is ready. The voice credit is
`VOICEVOX:猫使ビィ`. Create Expressions is needed in every destination guild
where members may add emoji or stickers. Manage Expressions is needed where
members may rename emoji or delete guild stickers. Every chatbot member,
including non-owners, can request these actions;
cross-server operations require membership in all participating servers shared with MiniSago.

Once joined, MiniSago answers speech while idle without a wake word. During an
answer, a direct call to Sago or a correction from the current speaker can
replace it; that speaker can also stop it. Other chatter pauses playback.
Playback resumes after everyone is quiet and pending transcription finishes.
Replacement waits for worker cancellation acknowledgement, up to ten seconds.
Context includes played sentences and marks interrupted audio as partly heard.

A prewarmed `うーん…` thinking cue plays once after two seconds of processing.
Speech suppresses it, and a ready answer cuts it off. The bot confirms 100 ms of
voiced audio and ends utterances after 700 ms of silence. Check real microphones
for false interruptions before changing these thresholds.

Recognition runs one utterance at a time with up to three queued; overflow drops
the oldest. Audio expires after 15 seconds, and recognition has an eight-second
deadline bounded by that expiry. Leaving cancels recognition and answer work.
See [voice diagnostics](operations.md#voice-diagnostics-dashboard) for tuning.

## Gateway ownership

Run only one Gateway-enabled deployment per bot token. Set
`DISCORD_GATEWAY_DISABLED=true` on temporary or HTTP-only instances while
production is connected.

MiniSago creates one `MiniSago Social Links` webhook per active parent channel
and reuses it for that channel's threads. Removing one under **Server Settings
→ Integrations → Webhooks** is safe; MiniSago recreates it when the next social
link arrives.

## GitHub review webhook

In the configured repository under **Settings → Webhooks**, create:

- Payload URL: `<public-origin>/api/github/webhook`
- Content type: `application/json`
- Secret: `GITHUB_WEBHOOK_SECRET`
- Events: **Pull requests** only

In `sago-cream/skills`, create a second webhook with the same payload URL,
content type, and secret. Subscribe it to **Pushes** only. A push to `main`
queues an immediate refresh on the connected Oracle worker.

Production posts to the `專案討論` channel `1521506395034226830` in guild
`1521168712579682567`. MiniSago needs view, send, history, public-thread,
thread-send, and thread-management permission there. Persist the mapping state
so repeated deliveries reuse the same thread and closed pull requests archive
the correct discussion.

## Facebook previews

Public Facebook links use [Facebed](https://github.com/facebed/facebed), as
[Seria's archived fxfacebook service recommends](https://github.com/seriaati/fxfacebook).
MiniSago accepts facebook.com and its www, m, mobile, web, and mbasic hosts,
preserving paths and query parameters for reels, watch videos, shared posts,
and comment permalinks. Private or unavailable content may only show a fallback
card. Existing Facebed links are left alone.

Facebook uses the same webhook replacement and reply fallback as the other
social previews. This runs automatically without a mention, feature registration,
or additional environment variables. Preview availability depends on Facebed and
Facebook; a preview does not mean the agent has watched a video.
