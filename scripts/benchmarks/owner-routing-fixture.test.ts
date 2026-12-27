import { expect, test } from "bun:test";
import { buildPromptPlan } from "../../worker/src/prompts";
import { scoreOpenAI } from "./owner-routing-score";

const bot = "sago-cream/mini-sago";
const tools = "example/tools";
const advertised = [tools, bot];

test.each([
  {
    request: "Inspect the MiniSago implementation",
    expected: bot,
    choice: "SAGO-CREAM/MINI-SAGO",
  },
  {
    request: "Review https://github.com/example/tools/pull/7",
    expected: tools,
    choice: tools,
  },
  {
    request: "Compare sago-cream/mini-sago and example/tools equally",
    expected: bot,
    choice: bot,
  },
  {
    request: "Inspect the failing build",
    currentRepository: tools,
    expected: tools,
    choice: tools,
  },
  {
    request: "Inspect the build in unavailable/project",
    expected: null,
    choice: null,
  },
])(
  "offline owner routing: $request",
  ({ request, currentRepository, expected, choice }) => {
    const job = {
      id: "fixture",
      requesterUserId: "owner",
      purpose: "execution_route" as const,
      channelId: "channel",
      requestMessageId: "message",
      request,
      messages: [],
      availableRepositories: advertised,
      chatbotRepository: bot,
      currentRepository,
    };
    const plan = buildPromptPlan(job, [], []);
    expect(plan.context).toContain(
      'available_repositories_json\n["example/tools","sago-cream/mini-sago"]',
    );
    expect(plan.context).toContain(
      'chatbot_repository_json\n"sago-cream/mini-sago"',
    );
    expect(plan.context).toContain(
      `current_repository_json\n${JSON.stringify(currentRepository ?? null)}`,
    );
    expect(plan.context).toContain(
      `<current_request>\n${request}\n</current_request>`,
    );

    const score = (repository: string | null | undefined) =>
      scoreOpenAI(
        JSON.stringify({
          route: "oracle",
          repository,
          threadTitle: "Check project build",
          reason: "fixture",
        }),
        "oracle",
        job.availableRepositories,
        expected,
      );
    const result = score(choice);
    expect(result.correct).toBe(true);
    expect(result.rawDecision.repository).toBe(choice);
    expect(result.decision.repository).toBe(expected ?? undefined);
    for (const invalid of [
      ...advertised,
      "mini-sago",
      "unavailable/project",
      null,
      undefined,
    ]) {
      if (invalid !== expected) expect(score(invalid).correct).toBe(false);
    }
  },
);

test("an omitted expectation cannot authorize a no-match with advertised options", () => {
  expect(
    scoreOpenAI(
      '{"route":"oracle","repository":null}',
      "oracle",
      advertised,
      undefined,
    ).correct,
  ).toBe(false);
});
