# Discord coding with T3

Discord is another frontend to a normal T3 coding session. Only the configured
MiniSago owner may start, steer, stop, or end coding sessions. Other participants'
messages, bot messages, and webhooks never control the agent.

## Model lookup

Anyone with chat access can ask “Which model are you using for text chat?”
The read-only `inspect_models` tool reports the configured model and reasoning
effort (`gpt-6.3-astra`, medium). Voice and routing use separate profiles.

Only the owner can also ask about T3 coding or specify a registered GitHub
repository such as `owner/repo`. A linked thread reports its model from T3.
T3 does not expose thread effort in that read. Outside the thread or for a
different repository, the tool reports the project default and any explicit
reasoning effort, cached for up to one minute. MiniSago uses `gpt-6.3-astra`
with medium effort as its project default. Defaults cannot confirm past usage.
If T3 is offline, the chat model remains available. No session is started.

## Setup

1. Run a T3 environment independently of the Discord bot, with a working coding
   provider and the GitHub credentials and tools that you normally use in T3.
2. Register the projects you want to use. The Discord router uses the GitHub
   repositories of active T3 projects, rather than the chat worker's GitHub login.
   Keep one active project per repository. Configure its model, permissions,
   setup scripts, skills, MCP servers, and repository instructions in T3.
3. Copy the environment's MCP URL from T3 Settings → Environments. Set
   `MINISAGO_T3_URL` on the bot host and run `bun run t3:login` with the same
   environment variables. The login prints a browser authorization link and
   listens on `127.0.0.1:38471`. On a remote host, forward that port over SSH
   before opening the link. Approve MiniSago with the permission ceiling you want
   coding sessions to use. A read-only grant cannot start work.
4. Keep the resulting OAuth file private and persistent. Its default production
   location is `/app/state/t3/oauth.json`; override it with
   `MINISAGO_T3_CREDENTIALS_PATH`. Use a grant issued specifically for MiniSago,
   rather than copying an agent session token or browser credential.
5. Set `MINISAGO_CHATBOT_REPOSITORY` on the bot host to identify Sago's own
   registered project, then restart the bot.

Use HTTPS for a remote environment or HTTP on localhost/container-local hosts.
For a private Docker MCP URL, set `MINISAGO_T3_WEB_URL` to the HTTPS origin you
use to open the UI, so Discord links work from your computer. The bot host must be
able to reach the endpoint. The T3 UI and provider processes stay on the machine
that owns the environment; bot deployment does not replace them. Tokens refresh
through the standard MCP OAuth client when the server supports refresh. If the
grant expires or is revoked, run the login again; never send credentials through
Discord. MiniSago reads atomically replaced credentials on its next MCP request,
so host-managed renewal does not require a bot restart. The Sago Cloud host checks
the dedicated grant daily and renews it with seven days remaining. Disable its
`sago-cloud-t3-bot-renewal.timer` before permanently revoking automated access.

The core image includes the login script. For a container deployment, run that
script in an ephemeral container with host networking and the same persistent
state volume and environment as the bot. Forward the loopback callback port from
your browser's computer to the host. Keep the login container off the Discord
Gateway; the script only performs T3 authorization.

## Use

Ask Sago to change a registered project, optionally replying to a message,
forwarding context, or attaching screenshots. Sago creates a Discord thread
(or reuses the current thread or owner DM), starts an ordinary T3 thread in a
fresh worktree, and posts its model, permission mode, branch, and **Open in T3**
link. Model and permission defaults come from the T3 project.

In a coding conversation, “open another thread” defaults to a MiniSago Discord
development thread linked to T3, never a standalone T3-only thread. Coding agents
must use an authenticated MiniSago interface to create or bind a requested thread;
if unavailable, report the blocker instead of substituting a T3-only session.

To start separate work from an existing thread, ask, for example, "open another
t3 linked dev thread to work on next.js version update" or "另開開發討論串更新
Next.js". Sago creates a sibling thread in the same parent channel, links its own
T3 session and worktree, and starts the requested work in the new thread without
a separate announcement in the original conversation. The current project is
supplied to the router when the new task leaves it implicit; name another
registered project to switch repositories. Private threads create private
siblings and add the owner.
Forum and media channels receive a new post with a link to the source request.

The host saves the originating guild, channel, and message separately from the
Discord development thread and T3 session, and includes them in text, file, and
single-question reply delivery after restarts. In the starting request, “here”
or “this channel” means the channel where that request was posted, including
when a sibling thread is created. Quoted replies and forwarded messages do not
replace that origin. Later messages include their own location without changing
the saved origin; explicit user destinations take precedence. Downstream tasks
must retain the origin IDs and message URL. Authorized announcements to the
origin must actually be sent there; a T3 reply or development-thread relay is
insufficient. If Discord sending tools or credentials are unavailable, the agent
must report the precise blocker without claiming delivery. Legacy associations
recover origin from saved source metadata when present, otherwise require an
explicit destination instead of guessing from the development thread.

Replies go straight to that same session. Text follow-ups use T3's automatic
start/steer/queue behavior. Files use T3's native attachment delivery, which queues
a new message according to its own semantics. Up to eight files, 20 MB each and
40 MB combined, can be sent per message. Referenced Discord attachments are
included and expired CDN links are refreshed through Discord. Forwarded messages
include their text, link previews, stickers, and attachments, even when sent
without accompanying text. Replies include the referenced message's visible
context. Text context also accompanies answers to single native task questions;
replies with files use T3's attachment delivery. Nearby history includes reply
context and attachment metadata; reply to or forward a history message to send
its files. Context limits and unavailable replies are reported to the coding agent.

Text you send in the T3 web or mobile app appears in the linked Discord
development thread under your server display name and avatar. Discord marks
webhook posts as app messages. Mentions do not ping anyone. Messages submitted
through Discord or other MCP tools are excluded to prevent echoes. Only use
this link with a T3 account you control, since the relay attributes direct
input to the Discord owner and anyone who can read the thread can see it.

Grant **Manage Webhooks** on the parent channel for this presentation. If a
webhook is unavailable, MiniSago uses a bot message with your profile in an
embed, or a labeled owner reference if Discord cannot return your profile.

Assistant messages stream into Discord by editing the same message; longer output
is split without truncation. T3 activity uses these Discord adapters:

| T3 activity                                    | Discord presentation and controls                                                                                                                                                                                                                        |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User questions, including async question tools | A question card with one **Answer** button per question. Each opens a form with a choice menu when options are provided, plus a free-text answer. Single-question requests also accept an ordinary Discord reply when they are the only pending request. |
| Proposed plans                                 | A plan card with an **Open in T3** link.                                                                                                                                                                                                                 |
| Errors                                         | An error card with an **Open in T3** link.                                                                                                                                                                                                               |
| Permission approvals                           | An approval card linking to T3, where the action can be reviewed and approved.                                                                                                                                                                           |
| Assistant messages                             | Streaming Markdown, including links and code blocks.                                                                                                                                                                                                     |

For multi-question forms, submit each question separately. Sago saves partial
answers across restarts and sends the complete answer set to T3 once every
question is answered. Only the configured owner can use these controls. Each
submission checks that the request and questions are still current in T3.
Completed async tool activity can still have an unanswered question; Sago uses
T3's pending request list to determine whether answers are available.

Forms with more than 20 questions use T3 directly. Choice menus support up to 25
options; larger option sets use free text, with the full choices in the card.
Discord answers are limited to 4,000 characters per question. If delivery cannot
be confirmed, check T3 before answering again. No additional configuration or bot
permissions are required beyond the existing Gateway interaction setup.

Detailed commands, diffs, and artifacts remain available in T3. The pending
question API cannot approve permission requests; Discord replies and form
submissions only send question answers. Ordinary image-generation requests still
use the chat worker and return Discord attachments.

- `status` refreshes the session's status message without running the agent.
- `stop` or `pause` uses T3's Stop operation, including its queued work and
  delegated-task behavior. It preserves the session and files.
- Reply again to continue. T3 owns the execution lifecycle and agent history.
- `end dev thread` stops work and detaches Discord. The T3 session and workspace
  remain available. If T3 cannot confirm the stop, the association stays intact.

Existing PR links and GitHub review notifications remain available. T3 manages
its own PR associations; there is no additional PR state machine in the bot.

## Recovery and trust

The bot persists its T3 thread/project association, environment URL, Discord
message receipts, and output delivery position in
`MINISAGO_DEVELOPER_THREADS_PATH`. Restarting reconnects and catches up on T3
output, including work started from the T3 UI. It never restarts a coding task.
Associations remain until explicitly ended. Undelivered output is retried;
ambiguous outbound messages are reported for inspection rather than replayed.
A different environment URL never starts a replacement task automatically.

The Discord relay refreshes up to five sessions concurrently. Active sessions
refresh every three seconds. Idle and finished sessions start at 15 seconds
and double the interval after each empty read, up to two minutes. New Discord
requests wake the relay immediately. Failed reads retry after 30 seconds.
With no connected sessions, the relay checks storage every 30 seconds.

A T3 worktree avoids checkout conflicts; it is not a filesystem or credential
sandbox. The agent runs with the T3 account's access and selected permission
mode. Keep Discord bot credentials and unrelated production secrets outside
that environment, and enforce protected branches at GitHub. Merge and deployment
authorization follows the owner's instructions and repository guidance.

When [MiniSago CD](operations.md#continuous-deployment) is enabled, merging to
`main` schedules deployment after checks and image publication. Account for
that automatic rollout when requesting merge authorization. Check its Actions
deploy job or the host's commit-specific status instead of submitting another
deployment for the same merge.

For MiniSago deployment, configure `bun scripts/deployment-mcp.ts` as a provider
MCP server in a T3 environment that can reach `MINISAGO_DEPLOY_SOCKET`. It exposes
`deploy_minisago` and `get_minisago_deployment`, each taking a full commit SHA.
Only deploy when the owner explicitly requests it. Submission returns acceptance;
read status until `complete` or `failed` and report the result in the normal reply.
`complete` means both core and chat worker passed container health checks.
T3 and its worktree keep running while the bot restarts; the existing Discord
relay delivers the reply when it reconnects. No Discord channel environment
variable or special agent-resumption step is needed.

Other environments use `bun run deploy --commit <full SHA>` over SSH. It works
from a feature worktree and waits for the same host job. Both entry points require
the requested commit to match current remote `main`; neither publishes local edits.
Install the updated host socket handler before using this protocol.

Saved tasks from the previous worker runtime remain identifiable, and their files
are preserved. Their Codex session IDs are never interpreted as T3 thread IDs.
End the old association and start a new T3 task; preserve or transfer unfinished
work before retiring the old worker workspace.

## Discord chatbot tools

T3 launch does **not** inject native per-thread MCP configuration. To restore
Discord capabilities, install the explicit `minisago_discord_tools` adapter in
the trusted owner's provider configuration. Deployment tools alone do not provide
chatbot access. This setup is optional and is not enabled merely by deploying code.

1. Create a dedicated directory shared between the bot container and owner T3
   runtime. Give the bot UID ownership and mode 0700. Mount only that directory,
   at `/app/tool-socket` in the bot and `/run/minisago-tools` in T3. Set
   `MINISAGO_CHATBOT_TOOL_SOCKET=/app/tool-socket/chatbot.sock` on the bot. The
   bot creates a mode-0600 socket; run the adapter under the same UID. No TCP
   port, Docker socket, shell service or production credentials are required.
2. Install this checkout and its Bun dependencies at a fixed path accessible
   to the provider (for example `/opt/minisago`). Configure its stdio MCP server:

   ```json
   {
     "mcpServers": {
       "minisago-chatbot": {
         "command": "bun",
         "args": ["/opt/minisago/scripts/chatbot-mcp.ts"],
         "env": {
           "MINISAGO_CHATBOT_TOOL_SOCKET": "/run/minisago-tools/chatbot.sock"
         }
       }
     }
   }
   ```

   Adapt this object to the provider's MCP settings format and reload its server.
   There is no supported universal T3 launch field for these settings.

3. In a **linked MiniSago Discord development thread**, call
   `minisago_discord_tools` with its exact T3 `threadId` and `action: "list"`.
   Then use `action: "call"`, `name` and `arguments` from the returned schema.
   Verify with `read_server_memory` or `resolve_context` before claiming
   live access. Host launch instructions supply the thread ID; existing sessions
   can use their saved T3 ID after provider reload. Standalone T3 sessions have
   no Discord association and are rejected.

The socket grants trusted owner-runtime access to saved owner Discord tasks; it
is **not** an isolation boundary between mutually untrusted T3 projects or agents.
Do not mount it into community or third-party runtimes. The supplied thread ID
selects a saved context, never a caller-supplied requester, guild or channel. Each
call checks the configured owner, T3 environment, current guild membership, source
message author and both channels' guilds, then rebuilds normal feature policy and
short-lived MCP handlers. Guild memory reads/updates and history use the original
request context. `send_channel_message` defaults to that channel; explicit channel
selection still follows existing owner tool rules. Reminders require the bot's
reminder scheduler and feature authorization. Provider tool results are data, not
authorization to act. Calendar drafts/media handles needing cross-call session
state are not preserved by individual adapter calls. Instead, for an already
authorized remaining task that requires ordinary chat capabilities (for example,
converting an attachment and replacing a sticker after deploying support for
deletion), use `continue_in_chat` once with the exact remaining task. If the
attachment is on a different message in the origin channel, pass its exact
`sourceMessageId`; without it the original message and reply are preserved.

The bot dispatches a single chat-only worker request with the original owner,
guild, channel, and message, the selected source message, and normal request-local
media and Discord tools. It does not post a synthetic user message, reroute to
coding, or require the owner to repeat the request. Submit only the explicitly
authorized unfinished work, after any required deployment is healthy. The
response is delivered in the original Discord channel; the T3 session remains
open. Use `get_chat_continuation` with the returned ID to check delivery.
`accepted` means work was submitted, `delivered` means a response was posted
(read the response to determine the actual result), and `finished` means the
handler finished without a separate response (for example, a confirmation card).
`failed` or `unknown` means delivery is not confirmed. Identical submissions
are deduplicated in the running bot for one hour after completion, but status and
deduplication do not survive a bot restart. Do not automatically retry an
uncertain operation; verify the actual Discord state first. The same private
socket/provider setup above is required; without it T3 cannot dispatch this
continuation.

`open_developer_thread` requires the owner's exact explicit `task`, and optionally
`repository` and `title`. It uses the existing MiniSago sibling creation path,
creates a Discord thread plus T3 worktree/session, and returns the Discord ID and
T3 link. It does not end the caller's coding session. Retrying the same task/title/
repository from the same source is deduplicated. `end_developer_thread` defaults
to the current coding thread and revokes subsequent proxy access.

No raw request token is persisted or sent to the provider: a fresh session is
created and revoked within each call, so long tasks require no token renewal.
Restart recovery uses the durable thread association and original Discord
message. Missing/deleted messages, lost membership, owner/environment changes,
ended tasks or unavailable Discord fail closed. Restart the bot to reload its
normal state; no MCP request replay occurs. Removing the socket mount or disabling
its setting revokes the entire transport. The separate bounded deployment
protocol remains unchanged.

### Oracle maintenance

With the optional helper installed, the owner can ask “Investigate why the
Holodori daily summary didn't arrive on Oracle” or “Update Oracle T3 Codex to
the latest stable CLI and check which models I can use.” Name the MiniSago
project explicitly if routing is ambiguous. Use a private development thread
for operational work. A normal request to summarize a channel stays in chat.

On the Sago Cloud host, run `sudo sh scripts/oracle/install` from a trusted
checkout. This assumes the standard container names, state paths, bundled
Codex symlink and persistent T3 and Codex volumes. No bot environment changes
or Docker socket mount are needed. The installer adds a Codex skill, a T3
user script and a systemd timer. Every five minutes the host refreshes
`~/.t3/oracle-status.json` and installs the CLI launcher on a recreated T3
container. Check `systemctl status minisago-oracle.service` for failures.
Inside T3, run `sh ~/.t3/maintenance status`. Null means unavailable.
Counts cover the last 24 hours capped at 10,000 log lines per container.
Feed failures can coexist with successful delivery from saved posts.

The T3 account is trusted. Anyone with shell access there can run the helper.
`sh ~/.t3/maintenance update-codex` stages the stable npm release and switches
new CLI processes after version verification. Existing processes may need a
new session. This does not change the chat worker, T3 project defaults or
account entitlements. To restore the bundled CLI run
`sh ~/.t3/maintenance reset-codex`. Old staged directories remain under
`~/.t3/codex-release.*` until unused and removed by the operator.
