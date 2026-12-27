import { expect, test } from "bun:test";
import { scoreOpenAI } from "./owner-routing-score";

const target = "sago-cream/mini-sago";
const other = "other/project";
const oracle = (repository?: string | null) =>
  JSON.stringify({ route: "oracle", repository });

test.each([
  [null, true],
  [undefined, false],
  [other, false],
  [target, false],
] as const)(
  "no advertised repositories, raw repository %p",
  (repository, correct) => {
    const result = scoreOpenAI(
      oracle(repository),
      "oracle",
      undefined,
      undefined,
    );
    expect(result.decision).toEqual({ route: "oracle" });
    expect(result.correct).toBe(correct);
  },
);

test.each([
  [target, true],
  [target.toUpperCase(), true],
  ["mini-sago", false],
  [other, false],
  [null, false],
  [undefined, false],
] as const)("advertised target, raw repository %p", (repository, correct) => {
  const result = scoreOpenAI(
    oracle(repository),
    "oracle",
    [target, other],
    target,
  );
  expect(result.correct).toBe(correct);
  if (correct) expect(result.decision.repository).toBe(target);
});

test("route mismatch cannot pass with a matching repository", () => {
  expect(scoreOpenAI(oracle(target), "chat", [target], target).correct).toBe(
    false,
  );
});

test.each(["chat", "mac"] as const)("preserves %s route scoring", (route) => {
  expect(
    scoreOpenAI(
      JSON.stringify({ route, repository: null }),
      route,
      undefined,
      undefined,
    ).correct,
  ).toBe(true);
});
