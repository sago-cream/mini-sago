import { expect, test } from "bun:test";
import { UsageStore, usageStore, measuredFetch, toolContext } from "./usage";
import { usageRequest } from "./http";

test("daily aggregation separates guilds, tools, missing usage and cached input", () => {
  const store = new UsageStore(":memory:", { test: [2, 1, 5] });
  const now = Date.parse("2026-12-23T16:00:00Z");
  const event = {
    service: "responses",
    model: "test",
    tool: "listGroups",
    input: 100,
    cached: 30,
    output: 6,
    failed: false,
    ms: 10,
  };
  for (const guild of ["a", "a", "b", undefined])
    store.add(guild, "answer", event, now);
  store.add("a", "answer", event, now - 1);
  store.add(
    "a",
    "answer",
    {
      ...event,
      service: "tool",
      input: undefined,
      cached: undefined,
      output: undefined,
    },
    now,
  );
  store.add(
    "a",
    "answer",
    {
      ...event,
      input: undefined,
      cached: undefined,
      output: undefined,
      failed: true,
    },
    now,
  );
  expect(store.summary("a", 1, now).usage).toEqual([
    {
      purpose: "answer",
      service: "responses",
      firstRecordedDay: "2026-12-24",
      requests: 3,
      failures: 1,
      inputTokens: 200,
      cachedInputTokens: 60,
      outputTokens: 12,
      missingUsage: 1,
    },
  ]);
  expect(store.rows(1, now)).toContainEqual(
    expect.objectContaining({
      guild: "a",
      feature: "split",
      calls: 3,
      cost: 0.0004,
      priced: 2,
    }),
  );
  expect(store.summary("a", 2, now).usage[0]).toMatchObject({ requests: 4 });
  store.db.close();
});
test("usage API is disabled without a secret and validates credentials and range", () => {
  const original = process.env.MINISAGO_USAGE_TOKEN;
  const get = (token: string) =>
    usageRequest(
      new Request("https://example.org/api/usage?days=91", {
        headers: { Authorization: "Bearer " + token },
      }),
    ).status;
  try {
    delete process.env.MINISAGO_USAGE_TOKEN;
    expect(get("")).toBe(503);
    process.env.MINISAGO_USAGE_TOKEN = "a".repeat(32);
    expect(get("b".repeat(32))).toBe(401);
    expect(get("a".repeat(32))).toBe(400);
  } finally {
    if (original === undefined) delete process.env.MINISAGO_USAGE_TOKEN;
    else process.env.MINISAGO_USAGE_TOKEN = original;
  }
});

test("scoped HTTP calls are attributed to the correct tool and excluded from model totals", async () => {
  const request = measuredFetch("Split");
  await Promise.all(
    ["one", "two"].map((guild) =>
      toolContext.run({ guild, tool: "listGroups" }, async () => {
        await request("data:text/plain,ok");
      }),
    ),
  );
  const rows = usageStore()
    .rows(1)
    .filter((row) => row.tool === "listGroups");
  expect(rows).toContainEqual(
    expect.objectContaining({
      guild: "one",
      feature: "split",
      service: "Split",
      calls: 1,
    }),
  );
  expect(rows).toContainEqual(
    expect.objectContaining({
      guild: "two",
      feature: "split",
      service: "Split",
      calls: 1,
    }),
  );
  expect(usageStore().summary("one", 1).usage).toEqual([]);
});
