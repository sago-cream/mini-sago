# JC Money in Discord

After [host setup](configuration.md#jc-money-expense-sharing), mention MiniSago
in a registered channel. To change channels, ask the owner to disable the old
`split` registration and enable the new channel by ID. Enabling the same channel
again replaces its role filters. Use a channel whose entire audience may see the
balances, names, amounts and finished actions. This feature uses guild text
messages and is unavailable in DMs, voice and private `/ask` replies.

- 「@迷你西米露 我有哪些分帳群組？幫我查旅遊群組的成員、最近支出和餘額。」
- 「@迷你西米露 旅遊群組午餐 300 元我先付，我分 100 元、小美分 200 元。」
- 「@迷你西米露 幫我記小美還我 200 元。」
- 「@迷你西米露 幫我刪除剛才那筆午餐支出。」
- 「@迷你西米露 把旅遊群組改名成大阪，結算改用日圓。」
- 「@迷你西米露 我在網頁註冊過，帳號叫小安，幫我連結。」

For a write, MiniSago posts one short message with **查看並確認**. Pressing it
shows the draft to the requester only. Discord needs this first press, because a
bot cannot answer a mention privately. Review the group, people and amounts
before pressing **確認**, within ten minutes. The short message then becomes one
line that says who did what. A cancelled, failed or expired draft removes it.
Answers to questions, such as balances, stay visible to the channel.
Use **取消** to discard a draft. If a request times out, check the ledger before
starting another request. Only retry with the original button when offered.
A new message creates a new transaction.

Repayments are recorded as an expense paid by the person paying back and shared
only by the person receiving the money.

Linking an account made on the JC Money website needs its verification secret.
After **確認**, the requester types it in a form that only they can see. The host
sends it once to JC Money and never posts, logs or stores it, or passes it to the
model. Ask anyone who types the secret in the channel to delete that message.

The host connects to JC Money's MCP server and reads the tool descriptions and
arguments from it. Every tool that JC Money lists is offered: groups, members,
expenses, balances and the requester's own account. A tool added to JC Money
appears here within about five minutes, without a MiniSago change. A tool is
skipped if its arguments are unsupported or another MiniSago feature uses its
name. While the server is unreachable, the split tools are left out and other
features keep working.

JC Money receives the Discord author's ID and a stable key per message and write
index. It answers a write with a summary and a signed confirmation token instead
of saving. The host keeps the token away from the model and sends it back only
when the requester presses **確認**. Keep one
gateway process. Restarting drops pending confirmations. Multiple processes
would need shared draft storage and event deduplication.

## Isolated verification

Run `bun test src/chatbot/split` to start disposable loopback MCP servers and run
the supplied smoke test and write scenarios with generated credentials.
No deployed service is required. For a separate read-only staging check, set
the two host settings to test values and `SPLIT_TEST_USER_ID` to a test member's
Discord ID in an isolated shell, then run
`bun --no-env-file src/chatbot/split/smoke-test.ts`. Never use production
credentials or ledgers for write tests.
