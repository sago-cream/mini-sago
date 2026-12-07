# Settle Up group expense splitting

MiniSago connects to one operator-configured group using the
[official Settle Up API](https://api.settleup.io/). The two approved initial Discord guild registrations are defined in the host policy.
Other guilds, DMs and voice do not receive the tools
by default. Everyone with access to the requesting channel can see the group
information and transaction previews.

## Set up

1. Register MiniSago in Settle Up's developer portal using the link in its
   [API documentation](https://api.settleup.io/). Use a sandbox API key and
   sandbox account first. A dedicated live API key requires approval from
   Settle Up.
2. Create or sign in to a dedicated email/password Settle Up account. Open the supplied invitation
   in the official app and join the intended group. Check that the account
   has read/write permission, not just read-only permission. The invitation
   is not an API key. Joining is an account setup step, not an MCP tool.
3. Identify the group ID from the authenticated account's `userGroups` via the
   official API; verify the group name matches the invited group. Do not assume
   an invite code is the Firebase group ID.
4. Set the following host-only variables in the deployment's secret configuration.
   Do not share the password, key or invite link with workers or commit them.

| Variable                         | Purpose                                       |
| -------------------------------- | --------------------------------------------- |
| `MINISAGO_SETTLE_UP_API_KEY`     | Dedicated Settle Up Firebase Web API key      |
| `MINISAGO_SETTLE_UP_EMAIL`       | Dedicated account email                       |
| `MINISAGO_SETTLE_UP_PASSWORD`    | Dedicated account password                    |
| `MINISAGO_SETTLE_UP_GROUP_ID`    | Verified group ID (not an invite link)        |
| `MINISAGO_SETTLE_UP_ENVIRONMENT` | `sandbox` or `live` (default)                 |
| `MINISAGO_SETTLE_UP_GUILD_IDS`   | Optional additional initial Discord guild IDs |

The tools are hidden until credentials and the group binding are configured.
Once a saved registration exists, manage it through the owner-only feature
registration tools: `settle_up` supports guild scope and role filters.
The host never accepts a group ID from the model. For access control see
[feature registration](feature-registration.md).

## Examples

Mention Sago or use `/ask` in a registered server:

- “Who owes whom in Settle Up?”
- “Record dinner, TWD 600, Alex paid, split equally between Alex and Sam.”
- “Alex paid 300 and Sam paid 200; split the bill 60% Alex, 40% Sam.”
- “Record 240 for lunch, Alex's share 100 and Sam's 140.”
- “Split the hotel using weights 2:1.”
- “Alex paid 800: 500 food for both, 200 drinks for Sam, 100 tip for both.”
- “Record income of 1000 received by Alex, shared equally with Sam.”
- “Record a transfer of 250 from Sam to Alex.”

Sago resolves active Settle Up member IDs (not Discord nicknames) and asks
about missing or ambiguous names or shares. Exact amounts must sum to the item
or payment amount; percentages must sum to 100. Foreign-currency transactions
require the confirmed exchange rate, expressed as transaction currency units
per unit of group currency. Income is stored as negative expense amounts;
transfers require one sender and one different recipient.

The bot posts a preview showing the group, type, purpose, date, amounts,
payers and each item's participant weights. Only the requester can confirm
or cancel, within 15 minutes, in the same Discord channel. Previews expire on
restart; no transaction is recorded until confirmation. The host rechecks
membership, registration, the group and members before submitting a create-only
write. A failed or uncertain write is not retried automatically: check the
reported transaction ID in Settle Up before recording another transaction.

This integration creates new immediate transactions; it does not edit or
delete existing transactions, schedule recurring payments, or move real money.
The debts are computed by Settle Up and may update asynchronously after a save.
