# JC Money in Discord

After [host setup](configuration.md#jc-money-expense-sharing), mention MiniSago
in a registered channel. To change channels, ask the owner to disable the old
`split` registration and enable the new channel by ID. Enabling the same channel
again replaces its role filters. Use a channel whose entire audience may see the
balances, names, amounts and confirmation cards. This feature uses guild text
messages and is unavailable in DMs, voice and private `/ask` replies.

- 「@迷你西米露 我有哪些分帳群組？幫我查旅遊群組的成員、最近支出和餘額。」
- 「@迷你西米露 旅遊群組午餐 300 元我先付，我分 100 元、小美分 200 元。」
- 「@迷你西米露 幫我記小美還我 200 元。」
- 「@迷你西米露 幫我刪除剛才那筆午餐支出。」

Review the group, people and amounts before pressing **確認**. Only the
requester can confirm or cancel in the original channel within ten minutes.
Use **取消** to discard a draft. If a request times out, check the ledger before
starting another request. Only retry with the original button when offered.
A new message creates a new transaction.

The host registers `listGroups`, `listMembers`, `listExpenses`, `getBalances`,
`createExpense`, `deleteExpense` and `createSettlement` from
[the tool definitions](../src/chatbot/split/tools.json). The API receives the
Discord author's ID and a stable key per message and write index. Keep one
gateway process. Restarting drops pending confirmations. Multiple processes
would need shared draft storage and event deduplication.

## Isolated verification

Run `bun test src/chatbot/split` to start disposable loopback servers and run
the supplied smoke test and write scenarios with generated credentials.
No deployed service is required. For a separate read-only staging check, set
the two host settings to test values and `SPLIT_TEST_USER_ID` to a test member's
Discord ID in an isolated shell, then run
`bun --no-env-file src/chatbot/split/smoke-test.ts`. Never use production
credentials or ledgers for write tests.
