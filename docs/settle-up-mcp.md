# Settle Up MCP

MiniSago connects to the [official Settle Up MCP server](https://api.settleup.io/mcp/)
using a dedicated Settle Up account and OAuth. This connection does not need a
REST API key or a developer-portal application. The bot can read the group's
members, debts, and recent transactions. If writes are enabled, it can prepare
an expense, transfer, or member addition for the requester to confirm in
Discord. Settle Up attributes the write to the connected account.

## Enable access

Use a dedicated Settle Up account with access only to the group you intend to
share. Grant that account permission to add entries only if needed. Choose only
Discord guilds whose members may see the group's data. MiniSago posts confirmed
actions and their previews in the requesting channel.

| Setting                                   | Value                                                                                                                                                 |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MINISAGO_SETTLE_UP_MCP_ENVIRONMENT`      | `live` (default) or `sandbox`. The sandbox needs a separate account and group.                                                                        |
| `MINISAGO_SETTLE_UP_GROUP_ID`             | Single group ID assigned by the operator. Required to enable Discord tools.                                                                           |
| `MINISAGO_SETTLE_UP_GUILD_IDS`            | Optional comma-separated guild IDs for the initial feature registrations.                                                                             |
| `MINISAGO_SETTLE_UP_MCP_WRITE_ENABLED`    | Defaults to `false`. Set to `true` before authorizing if the bot should prepare writes.                                                               |
| `MINISAGO_SETTLE_UP_MCP_CREDENTIALS_PATH` | Private grant file. Defaults to `/app/state/settle-up/<environment>-oauth.json` in production and `.data/settle-up/<environment>-oauth.json` locally. |

1. Configure the values above in the core's environment. For a first test, use
   the sandbox and keep writes off.
2. Run `bun run settle-up:login` with the same Settle Up settings. Open the
   printed loopback URL on the computer running the command and sign in as the
   dedicated Settle Up account. Approve the requested access. A remote host can
   use an operator tunnel for its loopback listener on port 38472.
3. The command verifies the grant against the official MCP and checks the
   configured group if one is set. Keep the mode-0600 file in core-only state
   and run a single core process per grant because Settle Up rotates refresh
   tokens. Keep the file out of Git, Discord, worker environments, and logs.
4. Start or restart the core with the same environment and grant file. Use
   `configure_feature_availability` for `settle_up_mcp` to register or revoke a
   guild. The seed list only sets the initial policy; saved decisions persist.
   Ask MiniSago in a registered guild to show the group's balances before
   enabling writes.

## Link Discord and Settle Up members

In a registered guild, the bot owner can say “Link @Mei to the Settle Up
member Mei Lin,” or ask MiniSago to look up or unlink an existing match. Use the
exact Settle Up name when names are similar. To correct a link, unlink it and
then bind the correct member. MiniSago verifies the Discord account belongs to
the requesting guild and the Settle Up member is active before saving a link.

Links apply to the configured group across its registered guilds. MiniSago
stores them on the core host in a private file whose name appends
`.<group-id>.members.json` to the OAuth grant path. Include it in private core
state backups to preserve the links across deployments.

Ask “I paid NT$480 for dinner, split it between me and @Mei.” For an unlinked
Discord user, MiniSago can suggest a unique exact match between their Discord
names and an active, unlinked Settle Up name. The preview shows a concise
summary with names, amounts and split details. Click **確認送出** to accept
any suggested match and send the transaction together.

If a match is ambiguous or missing, MiniSago lists the active, unlinked
Settle Up names and asks who the requester meant before preparing the draft.
Selections and suggestions apply to that transaction. The bot owner can
explicitly save a link for future requests.

## Confirm changes

The host binds every call to the configured group. The bot does not enumerate
other groups or make Settle Up available in DMs, voice, or private `/ask`
sessions. Write requests expire after 15 minutes. Before sending the request,
the host checks the requester, guild policy, group binding, tool schema, and
any member links used by the draft again.
If delivery is uncertain, check Settle Up directly before trying again.

To revoke access, disconnect MiniSago under **Connected apps** in Settle Up.
Disable writes in the core settings or disable the guild's feature registration
to withdraw the corresponding Discord access.
