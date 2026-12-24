# Operations

This runbook covers deployment, verification, logs, recovery, and removal.
Initial Discord and worker installation live in [Discord setup](discord-setup.md)
and [Workers](workers.md).

## Runtime endpoints

| Endpoint                   | Purpose                                                  |
| -------------------------- | -------------------------------------------------------- |
| `GET /api/health`          | Configuration, aggregate worker capacity, and Mac status |
| `GET /api/mac-agent/ws`    | Authenticated worker WebSocket                           |
| `POST /api/chatbot/mcp`    | Bearer-bound MCP requests from active answer jobs        |
| `POST /api/github/webhook` | Verified GitHub pull-request events                      |

Expose the HTTP routes through HTTPS and preserve WebSocket upgrade headers for
`/api/mac-agent/ws`. The worker WebSocket returns `404` when no bridge secret is
configured.

## Local operation

Install and start the hosted service:

```bash
bun install
bun run dev
```

Use `DISCORD_GATEWAY_DISABLED=true` whenever another deployment already owns
the bot token. Install workers using the dedicated setup guides.

Before committing changes, run:

```bash
bun run build
bun run --cwd worker build
bun test
bun run format:check
```

## Container images

Every push to `main` publishes the core and worker images with moving `main`
tags and immutable `sha-<commit>` tags:

```text
ghcr.io/sago-cream/minisago
ghcr.io/sago-cream/minisago-worker
```

Worker images use the OpenAI API directly and do not install Codex CLI.
PR CI checks T3 coding transport, delivery, access, and recovery. Published
commit-tagged images retain their dependencies for rollback.

For a general self-host, run the core image with the hosted-service variables,
persist `/app/state`, expose port `3000` through an HTTPS reverse proxy, and run
at least one separately authenticated worker. Replace the
`bot.hsichen.dev` examples with the deployment's public origin.

T3 coding is configured separately from worker deployment. Keep its OAuth grant
in core persistent storage and its provider state on the T3 host. Bot restarts
resume the Discord relay without starting agent work. See [T3 setup](t3-coding.md).

## Sago Cloud deployment

Production changes flow through `main`. Deploy its current remote commit from
any checkout, including a T3 feature worktree; local edits are never published:

```bash
bun run deploy
bun run deploy --commit <full-origin-main-SHA>
```

Both commands submit the exact commit to the bounded host deployment job. The
host validates current remote `main`, waits for both immutable images, downloads
both, and updates core and chat worker together. Completion requires both Compose
stacks to pass health checks. T3 stays running throughout.

The command waits for a terminal result by default. Use `--no-wait` to return
after acceptance, or `--status --commit <full SHA>` to inspect that job later.
Status reads never retry deployment. On failure, inspect the host log at
`/srv/sago-cloud/state/minisago-deploy/<SHA>.log` before retrying.

On the T3 host, `MINISAGO_DEPLOY_SOCKET` selects the local socket. Other machines
use the `sago-cloud` SSH alias to reach the same host job. `SAGO_CLOUD_HOST` and
`SAGO_CLOUD_OPERATIONS_ROOT` override the host and operations checkout location.
Image waiting occurs only on the host; the client needs no GitHub Actions access.

### Continuous deployment

The `Container image` workflow runs the reusable `Check` workflow alongside
the ARM64 core, worker, and CCXP image builds. Its `deploy` job runs only for
`main`, after every check and image build succeeds, and only when repository
variable `SAGO_CLOUD_CD_ENABLED` is `true`.

Create the GitHub environment `sago-cloud` and configure:

| Setting                      | Kind                 | Purpose                                                         |
| ---------------------------- | -------------------- | --------------------------------------------------------------- |
| `SAGO_CLOUD_CD_ENABLED`      | Repository variable  | Set to `true` after completing setup; unset or `false` skips CD |
| `SAGO_CLOUD_HOST`            | Environment variable | Tailscale hostname, defaults to `sago-cloud`                    |
| `TS_OAUTH_CLIENT_ID`         | Environment secret   | Tailscale OAuth client ID                                       |
| `TS_OAUTH_SECRET`            | Environment secret   | Tailscale OAuth client secret                                   |
| `SAGO_CLOUD_SSH_KEY`         | Environment secret   | Dedicated OpenSSH private key for the host's `ubuntu` account   |
| `SAGO_CLOUD_SSH_KNOWN_HOSTS` | Environment secret   | Verified SSH host-key entry matching `SAGO_CLOUD_HOST`          |

In the `sago-cream.github` tailnet, authorize `tag:minisago-cd` and create an
OAuth client with write access to auth keys for that tag. Grant those tagged
nodes TCP 22 access to sago-cloud. The
[Tailscale action](https://github.com/tailscale/github-action) creates an
ephemeral CI node and removes it at job cleanup; it does not use or change
the Mac's Tailscale profile.

Generate a dedicated Ed25519 key, install its public key in the host's
`ubuntu` authorized keys with the `restrict` option, and upload only its private
key to the environment secret. Verify the host fingerprint through an existing
trusted SSH connection before storing its known-hosts entry. Keep strict
host-key checking enabled. Install the current sago-cloud deployment socket
handler and `/srv/sago-cloud/operations/scripts/request-minisago-deploy` before
enabling CD. The helper must support both `deploy SHA` and `status SHA`.

GitHub serializes CD jobs without cancelling an active rollout. The host's
bounded deployment job shares `/srv/sago-cloud/state/minisago-deploy/lock`
with manual and T3 requests. CD waits and retries a busy submission for up to
20 minutes, joins an existing job for its commit, and does not resubmit an
accepted job. A completed job makes repeated CI runs a no-op. An explicit CI
rerun can retry a failed job.

The client skips superseded builds before submission, and the host rejects
commits that no longer match current `main`. Once accepted, the host owns
image downloads, commit-pinned deployment, and container health checks. CD polls
the commit-specific status until `complete` or `failed`; its result is recorded
in GitHub Actions. The existing operations checkout and production secrets stay
on the VM. CD does not update that checkout or deploy T3 and other stacks.
Direct operations commands in sago-cloud do not acquire this lock; avoid running
them during a MiniSago rollout.

To pause CD, set `SAGO_CLOUD_CD_ENABLED=false`; this does not cancel an accepted
host job. Re-run the `Container image` workflow on `main` to retry a failed
release. If the CI wait times out or loses SSH connectivity, inspect
`bun run deploy --status --commit <full SHA>` before retrying: the host job can
continue independently. Environment protection rules can require approval;
leave required reviewers unset for automatic deployment.

### Manual access

For Mac deployments, the `sago-cream.github` Tailscale profile must use **Exit
Node → None**, not Automatic/Recommended. Disconnect, select that profile, and
clear its exit node before connecting. The CLI equivalent, with that profile
already selected, is `tailscale set --exit-node=`; this changes the preference
without connecting. Use `tailscale switch --list` to check the selected profile
and `tailscale debug prefs` to confirm `ExitNodeID`, `ExitNodeIP`, and
`AutoExitNode` are empty or unset. Do not restore `auto:any` during deployment
cleanup: it can leave this profile without working internet access. Preserve
NTHUSA's separate NAS exit-node preference and restore the original selected
profile and connection state after deployment.

For Discord self-deployment, T3's deployment adapter submits the commit and
reads its status. Its ordinary reply reports completion or failure. The bot's
persisted Discord relay catches up after restart without resuming agent work or
using a separate deployment notification checkpoint. See [T3 setup](t3-coding.md).

The VM pulls published images rather than cloning this repository. Production
secrets live under `/srv/sago-cloud/secrets`. Only the core container joins
`sago_cloud_edge` under the `bot-core` alias. The following remain in external
persistent volumes:

- bot monitor, reminder, custom-status, and webhook state;
- optional worker Skillbook and GitHub CLI state;
- worker traces; and
- preserved worker storage and the independent T3 environment state.

## Verification

After deployment:

```bash
curl https://bot.hsichen.dev/api/health
```

A healthy response has `ok: true`, required configuration flags set, and at
least one available worker. `mac: offline` is normal while the Mac is locked,
asleep, disconnected, or not running.

Also verify the relevant behavior after risky changes:

- mention MiniSago in an authorized channel;
- confirm an owner development request routes to an advertised repository;
- confirm worker logs show protocol authentication rather than reconnect loops;
- deliver a GitHub webhook and ensure it reuses the mapped thread; and
- check scheduled state files remain under `/app/state`.

The Oracle container also exposes an internal `GET /health` endpoint on port
`8081`. Its Docker health check verifies the bridge connection and API-key
configuration; the port is not published publicly.

## API usage

After updating both the core and worker, ask MiniSago “How many API tokens did
this server use in the last three days?” Anyone who can chat in the guild can
use `get_guild_api_usage`. The host binds the guild. DMs have no lookup.
Results cover the last 1–90 Taipei calendar days including today (default 7),
grouped by AI service and source. A query can include its own first round.
The response also gives this guild's estimated percentage of the shared
monthly OpenAI credit for the current cycle, independent of the requested day
range. Members cannot see other guilds or the overall balance.
No quota is enforced. Empty periods may predate tracking.

For the owner's cross-guild view, set a dedicated random `MINISAGO_USAGE_TOKEN`
of at least 32 characters in the core environment. Open `/usage` over HTTPS
and enter the token. Anyone with it can view all guilds and combined DM totals.
The page keeps the token in memory until reload. Leave it unset to disable
the data endpoint. Collection continues independently. The dashboard reads
`GET /api/usage?days=7` with bearer authentication.

Daily aggregates in `MINISAGO_USAGE_PATH` are pruned on writes after 90 calendar
days. They contain guild IDs, job purposes, model, service and tool names,
counts, timing and estimated costs. There are no user IDs, messages, tool
arguments or responses in this database. Existing worker traces are separate.

- Responses, Images and Jev record reported input and output. Cached input
  and 30-minute and 12-hour writes are included in input. Responses estimates
  charge writes at 1.25× and 2.5× the ordinary input rate respectively.
  Aggregate-only writes use the requested lifetime (30 minutes by default).
  Older rows lack write counts and retain their original cost estimates. Missing reports are counted separately.
  Hosted web searches and MCP tool executions have separate counts.
- FX Lab makes up to five model requests per claimed review and can publish
  the result to several destinations. Each request counts once under the first
  destination guild selected for that request.
- A tool row includes the next model round following a single tool call.
  That round includes shared context. Initial rounds stay under the job source,
  and multiple simultaneous tools share one continuation. This grouping helps
  find expensive workflows without counting a model round twice.
- Integration counts cover HTTP calls made inside instrumented Discord tools
  for Discord, Calendar, Drive, Mail, Split, Settle Up, trip planning and
  public readers. Background HTTP traffic, local speech, T3 sessions, internal
  SDK retries and disconnected workers can fall outside the totals.
  The dashboard defaults to `GET /api/usage?days=cycle`. Its account summary
  covers all recorded guilds and DMs. Filters affect the selection below it.
  A $100 allowance resets at midnight Taipei time on the 21st by default.
  A guild with $3 of recorded OpenAI costs therefore used an estimated 3% of
  the allowance. The denominator stays fixed across filters. The estimate
  excludes Jev and other providers. Missing prices or tracking that started
  mid-cycle suppress the remaining percentage and exhaustion forecast. After
  one full day the forecast extrapolates average cycle spend through the reset.

Built-in [standard prices](https://developers.openai.com/api/docs/pricing)
cover GPT-6.3 Astra and GPT-6 Luna including long inputs over 272,000 tokens,
GPT Image 2.6 Flare with separate image and text inputs, and web searches.
Override per-model token prices with `MINISAGO_API_PRICES`, for example
`{"example-model":[2,0.5,8]}` for USD per million uncached input, cached
input and output tokens. Overrides replace tiered rates for future records.
The meter does not synchronize provider balances, historical charges, custom
discounts, cache write fees, or spending outside MiniSago.

## Voice diagnostics dashboard

Open `/voice-debug` on the bot's origin to inspect live voice sessions. Set a
dedicated `MINISAGO_VOICE_DEBUG_TOKEN` (at least 32 random characters) in the
core environment to enable capture and sign in. Do not reuse a Discord, worker,
or Codex credential. The token is exchanged for a 12-hour HttpOnly, SameSite
cookie; it is never put in a URL or browser storage. Production requires HTTPS.
Without the token configured, the diagnostics API is disabled.

The dashboard links each utterance to its Whisper transcript, the host's
answer/ignore/replace/stop decision, Codex's first text and final reply,
VOICEVOX synthesis, and playback. Timing bars show wall-clock durations and may
overlap. Whisper and synthesis durations include audio conversion and network
requests; Codex time includes worker dispatch and startup. The host rule is
shown separately from model output; private model reasoning is not collected.

Tuning controls update speech confirmation and end silence for the next speech
segment, and recognition timeout, thinking feedback, and speech speed for the
next recognized turn. Existing captures and answers keep their settings.
Changes are process-local and reset on restart. Concurrent edits use a revision
check to avoid overwriting another tab's changes. Stop reply cancels the active
answer. It does not disconnect the voice session.

Transcripts and replies are held only in memory for 30 minutes, up to 800 events
and 32 session summaries. Captured audio has a separate 24 MB memory bound. Browser
test recordings and recognition results also persist in the test library described below.
Clear events removes the transient buffer; exported JSON is a separate local copy containing transcript
text. Authenticated clients poll once per second. Pausing updates affects only
the dashboard, not the bot. `/voice-debug?demo=1` contains clearly labeled sample
traces and local-only tuning, and does not contact the live diagnostics API.

## Logs and traces

Discord REST calls have a 30-second deadline covering response reads and any
rate-limit waits. Rate-limit retries share that deadline; network failures and
other HTTP errors are not automatically retried by the REST client.

Core logs cover Gateway lifecycle, monitors, webhooks, worker connections, and
request failures. Worker failures include job ID, last phase, repository,
prepared branch, cause, and whether retrying is safe. Logs intentionally omit
request content.

Mac logs and traces live under:

```text
~/Library/Application Support/MiniSago/logs
~/Library/Application Support/MiniSago/traces.sqlite
```

Oracle stores equivalent state in its persistent worker volume. Traces expire
after 14 days and prune above 250 MB. See [Security](security.md#retention-and-privacy)
for their contents and exclusions.

## Common recovery procedures

### Durable-state backup and restore

Production state is backed up to the private
[sago-cream/minisago-state](https://github.com/sago-cream/minisago-state)
repository, separately from application code. An Oracle systemd timer runs
`minisago-state/scripts/sync.py` at five minutes past every hour. The dedicated
checkout is `/var/lib/minisago-state`; it reads the local bot-core state volume,
scans staged changes with Gitleaks, commits them, and pushes to the private
repository's `main` branch. It runs independently of the bot containers and the
Mac. Missed runs catch up after Oracle starts.

The hourly job commits only meaningful state changes. Top-level `lastCheckedAt`
updates alone in the four monitor JSON files do not create snapshots; changed
post cursors, memory, reminders, settings and file additions/deletions still do.
Meaningful snapshots retain current timestamps. Live polling stays unchanged.

A repository-scoped write deploy key lives at
`/etc/minisago-state/id_ed25519`, outside both the checkout and bot containers.
Git uses strict host-key verification with
`/etc/minisago-state/known_hosts`. The service runs as root to read the Docker
volume, with a read-only filesystem except for its checkout and private temporary
directory. No state credentials are committed to the backup repo.

The allowlist includes guild-memory Markdown and its Git history, reminders,
custom bot status (`bot-status.json`), feature availability, GitHub PR-thread
mappings, and selected monitor cursors. The reader validates JSON and requires
two matching reads around history capture, retrying if files change. It does not
stop or modify the bot. This is a stable file snapshot, not a cross-service
transaction. Add new durable state files to the reader's allowlist in
`minisago-state` as well.

Each run fast-forwards the dedicated checkout before capturing state. An
exclusive lock prevents overlapping jobs. The job never force-pushes; resolve
branch divergence manually if another writer advances the snapshot history.

Service credentials are stored in Bitwarden folder **Obi and MiniSago Recovery**.
The backup deploy key can be recreated and registered on GitHub after host
recovery. Media, recordings, developer-thread recovery metadata, traces, sessions, caches, dependencies, and worker
checkouts are excluded. Preserve unfinished worker code in its application
remote before discarding a workspace. The live guild-memory repository keeps
no remote.

Install or recover the timer using the private backup repository's README:

```bash
sudo sh /var/lib/minisago-state/scripts/install-oracle.sh
sudo systemctl start minisago-state-backup.service
systemctl list-timers minisago-state-backup.timer
journalctl -u minisago-state-backup.service --since today
```

The former Mac backup cron entry is removed by
`sh minisago-state/scripts/install-cron.sh`. Other Mac cron jobs are preserved;
the Mac can still clone the private repo for manual recovery.

To recover after losing the server:

1. Clone the private state repository and provision services from
   [sago-cloud](https://github.com/sago-cream/sago-cloud).
2. Restore current service credentials from Bitwarden and stop bot-core while
   restoring files.
3. Copy the contents of `state/` into the `sago_cloud_bot-core-state` volume,
   preserving the service user's ownership and private permissions.
4. Clone `history/guild-memory.bundle` into a temporary directory, remove its
   origin, and copy its `.git` directory into the restored `guild-memory`
   directory. Keep `state/guild-memory/*.md` as the latest working files. Never
   attach the backup remote to the bot's live memory repository.
5. Restart bot-core and verify memory, reminders, feature settings, and saved
   status. Recreate the Oracle backup key and timer using the private backup
   repository's README.

The former Oracle bot/CouchDB snapshot and restore-test timers are retired;
Git history is the durable-state recovery source.

Mail credentials use a separate daily backup outside Git. Sago Cloud's
`sago-cloud-mail-backup.timer` saves only the encrypted credential table,
excluding invitations, pending OAuth flows and browser receipts. Daily mail and
media authentication snapshots are copied to the FileVault-protected recovery
Mac, verified, and retained for 30 days. The Mac agent retries hourly while awake
and logged in, copying once per 24 hours and restoring its original Tailscale
profile and connection state after access to Oracle. The encryption key and OAuth
client configuration stay separate in Bitwarden/Vaultwarden. Follow the
[private database backup runbook](https://github.com/sago-cream/sago-cloud/blob/main/docs/backups.md)
to install, check or restore these copies.

### Worker unavailable

1. Check `/api/health` for connected, available, capacity, active, and Mac
   status.
2. Inspect worker logs for authentication, protocol-version, API-key, or
   reconnect failures.
   A container marked unhealthy has failed its local bridge or API configuration
   check.
3. Verify the worker and hosted service use the matching profile secret.
4. Confirm OpenAI API access, model permissions, and quota.
5. Restart only the affected worker after correcting configuration.

Chat and voice never fail over to the Mac helper.
Requests received while every compatible worker is unavailable are not queued;
ask the requester to retry.

### Mac helper unavailable

```bash
bun run mac-agent:status
bun run mac-agent:install
```

Confirm the session is unlocked, the bridge URL is reachable, and the edge
preserves WebSocket upgrades. Reinstalling refreshes the compiled session
monitor and LaunchAgent configuration.

### Oracle worker unavailable

Run from the checkout root:

```bash
docker compose --project-directory . -f deploy/compose.worker.yaml logs -f worker
docker compose --project-directory . -f deploy/compose.worker.yaml exec worker gh auth status
docker compose --project-directory . -f deploy/compose.worker.yaml up -d --force-recreate
```

Confirm persistent volumes are mounted and outbound HTTPS/WSS works. The worker
must not expose a public port.

### Gateway rejected

- Code `4004`: verify `DISCORD_BOT_TOKEN`.
- Code `4013`: inspect requested Gateway intents.
- Code `4014`: enable the Message Content privileged intent.
- Duplicate or transformed messages: verify only one Gateway deployment owns
  the bot token and remove retired webhooks.

### Deployment connection failure

Confirm `ssh sago-cloud` works and inspect the commit with
`bun run deploy --status --commit <full SHA>` before resubmitting. Do not bypass the
remote-main validation or image and health checks.

## Credential rotation

Rotate one boundary at a time:

1. Generate a new independent 32-byte-or-longer secret.
2. Update the hosted and matching worker configuration.
3. Restart that profile and confirm it authenticates.
4. Remove the old secret.

For GitHub credentials, authenticate the dedicated CLI state over standard
input, verify `gh auth status`, then revoke the old credential. Never copy
tokens into environment files or task text.

## Removal

Remove the Mac helper and all of its isolated state with:

```bash
bun run mac-agent:uninstall
```

This removes its secret, compiled monitor, logs, traces, and isolated GitHub
login without changing normal `~/.codex` or `~/.config/gh` state.

For a full deployment removal, stop core and worker containers, remove the
GitHub webhook, then deliberately archive or delete persistent state and
credentials according to the operator's retention requirements.

### Browser voice tests

Open `/voice-debug` and sign in with the dedicated debug token. Select **Record**, speak, then **Stop recording**. The table shows recording playback, Whisper transcript, Codex reply, VOICEVOX text, and playback status with module durations. Event details expose the underlying trace. Capture stops automatically at 30 seconds; starting another recording cancels the preceding answer and creates an isolated browser conversation.

Browser tests do not join Discord or use Discord playback. They share recognition, worker, and TTS service capacity. Each login owns its browser session; logout and expiry destroy it. Saved recordings persist in `/app/state/voice-tests`, shared by authorized dashboard users.

### Recognition models and comparisons

Live recognition defaults to **multilingual base with fixed Japanese**, beam size 1, temperature 0, and Silero VAD. `MINISAGO_WHISPER_BASE_URL` selects its server (default `http://whisper-base:8080`). The small server remains at `MINISAGO_WHISPER_URL` for comparison; quantized small uses `MINISAGO_WHISPER_QUANTIZED_URL` (default `http://whisper-quantized:8080`). Copy `deploy/compose.voice-comparison.yaml` to the root of the operations checkout and deploy it with `WHISPER_COMPARISON_MODEL_DIR` containing `ggml-base.bin` and `ggml-small-q5_1.bin` from the ggerganov/whisper.cpp model repository. The base service is required for live recognition.

**Compare recognition** replays a saved recording through three editable model/language cards. **Add variant** allows a fourth profile. Runs execute sequentially and persist their transcripts, timings, settings, and diagnostics. Comparisons invoke recognition only. Recording a normal turn still runs the complete conversation pipeline and saves the recording.

The library retains at most 100 recordings of up to 30 seconds and 20 runs per recording. The authenticated recording DELETE API removes fixtures; the minimal UI has no deletion control. Recognition has a 120-second deadline. Module durations can overlap and should not be summed to estimate time to first audio.

On September 7, the same 1.44-second Japanese greeting produced `こんにちは` with all three models: small 23.6 seconds, small Q5_1 37.1 seconds, base 11.4 seconds. All used fixed Japanese and identical decoding/VAD settings. These single-sample results motivated the base default; they do not establish general accuracy or realtime performance.

### Owner T3 chatbot socket

The optional chatbot tool proxy uses a separate mode-0600 Unix socket and trusted
owner provider adapter. Follow [Discord chatbot tools](t3-coding.md#discord-chatbot-tools)
to mount the dedicated directory and configure the stdio server. Code deployment
alone does not install provider MCP configuration. Verify read-only discovery and
`read_server_memory` in a linked Discord task after restart before reporting that
tools are live. The deployment socket stays deployment-only.

### FX demo sidecar

The image workflow publishes `minisago-fx-cli` for ARM64 alongside core.
On the host, install `deploy/release-fx-cli` as an executable alongside
`deploy-minisago` and invoke it before `deploy-bot-core` for validated,
SHA-tagged deployments. It skips hosts without the private FX environment.
It pulls the matching image, waits for an authenticated local protocol health
check, and restores the previous Compose override on startup failure. The
health check never submits an order and works during market closures.
Keep the existing socket directory and its receipts across releases.
