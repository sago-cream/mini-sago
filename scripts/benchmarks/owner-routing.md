# Owner routing benchmark

Compare the OpenAI API owner router with Jev on three synthetic messages:
a reminder, a Mac file request, and repository analysis. Both receive the same request and host capabilities, with no nearby conversation.
Jev receives compact route-only context; OpenAI also receives repository choices
and instructions for selecting a repository and generating a title. Only routing runs; the requested actions never run.

Install root and worker dependencies with `bun install --frozen-lockfile` in each
directory if needed.

## Save the TypeSafe key

Run this directly in your terminal:

```sh
python3 scripts/set-typesafe-key.py
```

Paste the key at the hidden prompt and press Enter. It is stored at
`~/.config/minisago/typesafe-api-key` with mode 600, inside a directory with mode 700. The key is not a command argument, printed, or written into the repository.
Running setup again replaces the saved key. The benchmark also accepts an
existing `TYPESAFE_API_KEY` environment variable.

## Run

```sh
bun scripts/benchmarks/owner-routing.ts --provider jev
bun scripts/benchmarks/owner-routing.ts --provider openai
```

Each command makes three sequential live requests, without retries or an explicit
warmup. The OpenAI command requires the worker's `OPENAI_API_KEY` environment
variable and uses the regular Responses API.
Reports go to ignored `.data/benchmarks/owner-routing-{provider}.json`. Use
`--output /absolute/path.json` to choose another destination. `--dry-run` writes
the requests without loading credentials or calling either provider.

Jev uses the documented [HTTP API](https://docs.typesafe.ai/api) with one
Choice question: chat, Mac, or repository/developer work. Reports retain confidence,
option probabilities, the returned model identifier, and token usage. No confidence
threshold changes application behavior; this script does not modify live routing.

Times include local setup, network, inference, result validation, and worker
temporary-file cleanup. Discord, bridge queueing,
and subsequent answer generation are excluded. OpenAI generates a title and reason;
Jev only selects the route. Three single samples are a quick latency
comparison, not a routing-quality or percentile benchmark.
