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
| `MINISAGO_SETTLE_UP_GUILD_IDS`            | Comma-separated Discord guild IDs. Required, even if a guild's feature policy is enabled.                                                             |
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
4. Start or restart the core with the same environment and grant file. Check
   `/features` for `settle_up_mcp` and enable it for the configured guild if an
   existing policy has it disabled. Ask MiniSago in that guild to show the
   group's balances before enabling writes.

The host binds every call to the configured group. The bot does not enumerate
other groups or make Settle Up available in DMs, voice, or private `/ask`
sessions. Write requests expire after 15 minutes. Before sending the request,
the host checks the requester, guild policy, group binding and tool schema again.
If delivery is uncertain, check Settle Up directly before trying again.

To revoke access, disconnect MiniSago under **Connected apps** in Settle Up.
Disable writes in the core settings or disable the guild's feature registration
to withdraw the corresponding Discord access.
