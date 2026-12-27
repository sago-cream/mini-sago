import { featureCapability } from "../../../src/discord/features";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COMMUNITY_CHATBOT_PROFILE, OWNER_ROUTER_PROFILE } from "../codex";
import { runOpenAIChat, type ChatToolServer } from "../openai-chat";
import {
  buildPromptPlan,
  outputSchemaForJob,
  PROMPT_VERSION,
} from "../prompts";
import { PROMPT_CASES, type PromptCase } from "./cases";
import { startPromptEvalHost } from "./mock-mcp";
import { evaluatePromptCase, type PromptToolCall } from "./evaluate";
import { ROUTE_CASES, evaluateRoute } from "./routes";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: Bun.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    case: { type: "string", multiple: true },
    model: { type: "string" },
    output: { type: "string" },
  },
});
const cases = [...PROMPT_CASES, ...ROUTE_CASES];
const ids = new Set(values.case);
for (const id of ids)
  if (!cases.some((c) => c.id === id)) throw new Error("Unknown case " + id);
const apiKey = process.env.OPENAI_API_KEY?.trim();
if (!apiKey)
  throw new Error("OPENAI_API_KEY is required for live evaluations.");

async function run(
  test: PromptCase | (typeof ROUTE_CASES)[number],
  apiKey: string,
) {
  const root = await mkdtemp(join(tmpdir(), "minisago-eval-"));
  const log = join(root, "calls.jsonl");
  const started = Date.now();
  let host: ReturnType<typeof startPromptEvalHost> | undefined;
  const profile =
    "expected" in test ? OWNER_ROUTER_PROFILE : COMMUNITY_CHATBOT_PROFILE;
  const model = values.model ?? profile.model;
  const metadata = {
    id: test.id,
    model,
    reasoningEffort: profile.reasoningEffort,
  };
  try {
    const servers: ChatToolServer[] = [];
    await writeFile(log, "");
    let job = test.job;
    if (!("expected" in test)) {
      host = startPromptEvalHost(log, test.mockContext);
      job = {
        ...test.job,
        capabilities: test.job.capabilities ?? [
          featureCapability("conversation"),
          ...(test.job.requestMessage?.attachments.length
            ? [
                featureCapability("attachment_understanding"),
                featureCapability("media_processing"),
              ]
            : []),
          ...host.capabilities,
        ],
      };
      servers.push(
        { name: "minisago", url: host.url, token: host.token },
        {
          name: "minisago_media",
          command: process.execPath,
          args: [join(import.meta.dir, "mock-mcp.ts")],
          env: {
            MINISAGO_PROMPT_EVAL_CALL_LOG: log,
            MINISAGO_PROMPT_EVAL_MEDIA_ID: test.mediaId ?? "",
          },
        },
      );
    }
    const plan = buildPromptPlan(
      job,
      "attachmentText" in test ? (test.attachmentText ?? []) : [],
      [],
    );
    const inputTokensByRound: number[] = [];
    const output = JSON.parse(
      await runOpenAIChat({
        apiKey,
        model,
        reasoningEffort: profile.reasoningEffort,
        instructions: plan.developerInstructions,
        prompt: plan.taskInstruction + "\n\n" + plan.context,
        schema: outputSchemaForJob(job)!,
        servers,
        onInputTokens: (n) => inputTokensByRound.push(n),
        signal: AbortSignal.timeout(120000),
      }),
    );
    const calls = (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as PromptToolCall);
    const tools = calls.map((c) => c.tool);
    const successfulTools = calls.filter((c) => c.success).map((c) => c.tool);
    const failures =
      "expected" in test
        ? evaluateRoute(test, output)
        : evaluatePromptCase(test, {
            output,
            tools,
            successfulTools,
            calls,
            exitCode: 0,
          });
    return {
      ...metadata,
      source: "source" in test ? test.source : "routing",
      ...plan.telemetry,
      inputTokensByRound,
      elapsedMs: Date.now() - started,
      output,
      tools,
      successfulTools,
      failures,
      pass: !failures.length,
    };
  } catch (error) {
    return {
      ...metadata,
      pass: false,
      failures: [error instanceof Error ? error.message : "Evaluation error"],
    };
  } finally {
    host?.close();
    await rm(root, { recursive: true, force: true });
  }
}
const selected = cases.filter((test) => !ids.size || ids.has(test.id));
const results = [];
for (let i = 0; i < selected.length; i += 3) {
  const batch = await Promise.all(
    selected.slice(i, i + 3).map((test) => run(test, apiKey)),
  );
  for (const result of batch) {
    results.push(result);
    console.log(result.pass ? "PASS" : "FAIL", result.id, ...result.failures);
  }
}
const report = {
  promptVersion: PROMPT_VERSION,
  passed: results.filter((r) => r.pass).length,
  total: results.length,
  results,
};
if (values.output) {
  await mkdir(dirname(values.output), { recursive: true });
  await writeFile(values.output, JSON.stringify(report, null, 2));
}
console.log(`${report.passed}/${report.total} cases passed`);
if (report.passed !== report.total) process.exitCode = 1;
