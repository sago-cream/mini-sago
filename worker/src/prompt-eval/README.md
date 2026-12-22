# Prompt case evaluation

Run this opt-in suite before and after changing MiniSago prompts. It uses the worker's Responses API adapter, production chat and routing profiles, prompt plans and output schemas. Set `OPENAI_API_KEY` in the environment. Calls are paid. No CLI login is needed.

```bash
bun run eval:prompts -- --output /tmp/before.json
bun run eval:prompts -- --case recover-bounded-action --case route-reply
bun test worker/src/prompt-eval/cases.test.ts
```

Compare the same case IDs, models and reasoning settings. Each report includes `inputTokensByRound` from API usage. Compare the first round to isolate the initial input, then sum all rounds to include tool continuations. Cached input is included. Use `--model` only for an intentional override across all selected jobs. Inspect each failed answer and rerun unstable cases on both versions. The command exits nonzero for unknown cases, model errors or failed assertions. The offline tests check the evaluator and fixtures without a key.

## Coverage

The August 27 v42 stratified sample covered 50 of 145 eligible sessions across three guilds and 11 task classes. The suite retains representative paraphrased cases and later Discord regressions. Sample indices refer to that analysis.

The November 16–December 16, 2026 review covered repository history and the retained December 1–16 worker traces. Among 187 answer jobs, 29 used the fallback link reader, 28 resolved context, 10 had empty requests and 39 exceeded the capability section budget. Counts overlap. The December cases use synthetic links, replies, model inspection, calendar previews and routing decisions. They do not contain production messages. Keep routing, answer and background-job results separate when interpreting a change. Social reactions and X digests have separate contract tests.

## Boundaries

The Discord MCP server runs on loopback with fixture handlers. The media fixture checks Python tool inputs and returns synthetic IDs without executing code. No Discord, calendar, campus or web requests are made. Native browsing is disabled so link cases exercise fallback behavior. The tool set is smaller than production. The suite grades raw structured output before identity repair or Discord delivery. A successful tool call alone cannot establish answer quality. Check the report for accuracy, natural language and appropriate clarification, especially on conversational cases.
