# Self-host mini sago

You need a Discord application, a host for the bot, a chat worker, an OpenAI
API key, and [Bun](https://bun.sh/) for local development. Owner coding also
needs a separate T3 environment. The optional Mac helper handles explicit file
requests only.

Start with:

- [Discord setup](discord-setup.md)
- [Worker setup](workers.md), including [OpenAI API setup](workers.md#openai-api-chat)
- [Deployment and operations](operations.md), including [container images](operations.md#container-images)

Use these guides to configure and manage your instance:

- [T3 coding setup](t3-coding.md)
- [Settle Up MCP setup](settle-up-mcp.md)
- [Architecture](architecture.md)
- [Configuration](configuration.md)
- [Security](security.md)
- [Feature registration and access](feature-registration.md)
- [Read-only Gmail setup](mail.md)
- [Bot management](bot-management.md)
- [FX Lab paper account and shared rooms](fx-lab.md)
- [CCXP meeting retrieval and password rotation](ccxp-meetings.md)
- [Durable-state backup and restore](operations.md#durable-state-backup-and-restore)

## Local development

From the repository root, install both dependency sets and configure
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
following [worker setup](workers.md).

Before submitting code, run `bun run build`, `bun run --cwd worker build`,
`bun run format:check`, and the tests relevant to your change. See the
[website README](../site/README.md) for its independent setup and checks.

## Voice credits

Link the root README's [voice credits](../README.md#voice-credits) from your
bot's Discord profile so listeners can find the attribution.

### Private questions

A second `/ask` in the same channel within 90 seconds can use the same member's
last successful private exchange. This short follow-up cache is local to the bot
process. Public requests cannot read private exchanges or their tool diagnostics.
Only counts, tool names, status and prompt telemetry are returned for diagnostic
lookups. Existing unscoped traces are excluded. The worker still retains local
job records under its normal retention policy.

### Chat delivery and interruption

MiniSago counts messages after paragraph and size splitting. Through 15 messages,
delivery stays in the channel. For 16 or more in a server text or announcement
channel, the bot posts a short explanation and opens a public thread on that
notice. Grant Create Public Threads and Send Messages in Threads for this.
If creation fails, it combines paragraphs in the source channel. DMs, private
questions and existing threads keep their original audience.

- The requester can say `算了` or `stop` while the bot is answering. The bot owner
  and moderators with Manage Messages can address the bot to stop an answer.
  This stops pending generation and future posts. Completed operations, messages
  already in flight and independent development sessions are unaffected.
- Anyone can address the bot with `不要洗頻` or `stop flooding` to combine remaining
  paragraphs. Use `更正：大阪` or `correction: Osaka` while your own request is
  running to replace a pending answer. Once a write or delivery starts, the bot
  will not replay the request. Send a new explicit request for subsequent changes.
- If generation fails after an action, the host reports known results. Check
  partial or uncertain actions before repeating them. An accepted T3 request
  keeps running even if Discord progress updates are delayed.
