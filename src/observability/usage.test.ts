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
  // A request to JC Money is what marks listGroups as a split tool.
  store.add("c", "answer", { ...event, service: "Split" }, now);
  expect(store.summary("a", 1, now).usage).toEqual([
    {
      purpose: "answer",
      service: "responses",
      firstRecordedDay: "2026-12-24",
      requests: 3,
      failures: 1,
      inputTokens: 200,
      cachedInputTokens: 60,
      cacheWrite30mTokens: 0,
      cacheWrite12hTokens: 0,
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

test("the 21st in Taipei resets the shared credit and keeps member results scoped", () => {
  const store = new UsageStore(":memory:", {}, 100);
  const start = Date.parse("2026-12-20T16:00:00Z");
  const call = {
    service: "responses",
    model: "gpt-6.3-astra",
    input: 100000,
    cached: 0,
    output: 5000,
    failed: false,
    ms: 1,
  };
  store.add("a", "answer", call, start - 1);
  expect(store.credit(start - 1)).toMatchObject({
    from: "2026-11-21",
    resets: "2026-12-21",
    partial: true,
    estimatedRemainingPercent: null,
  });
  expect(store.credit(start)).toMatchObject({
    from: "2026-12-21",
    resets: "2027-01-21",
    estimatedPercent: null,
  });
  store.add("a", "answer", call, start);
  store.add("b", "answer", { ...call, input: 300000 }, start);
  store.add("a", "execution_route", { ...call, service: "jev" }, start);
  expect(store.credit(start)).toMatchObject({
    estimatedPercent: 6.1,
    estimatedRemainingPercent: 93.9,
    partial: false,
  });
  expect(store.summary("a", 1, start + 86400000).currentCycle).toEqual({
    from: "2026-12-21",
    resets: "2027-01-21",
    days: 2,
    estimatedPercent: 1,
    unpricedRequests: 0,
    partial: false,
  });
  expect(store.credit(start + 86400000)).toMatchObject({
    projectedExhaustion: "2027-01-06",
  });
  store.add("b", "answer", { ...call, model: "unknown" }, start);
  expect(store.credit(start)).toMatchObject({
    partial: true,
    estimatedRemainingPercent: null,
    unpricedRequests: 1,
  });
  store.db.close();
});

test("cash estimates include cached Luna tokens, image inputs and hosted searches", () => {
  const store = new UsageStore(":memory:", {}, 50);
  const call = {
    failed: false,
    ms: 1,
    input: 100000,
    cached: 100000,
    output: 2000,
    model: "gpt-6-luna",
    service: "responses",
  };
  store.add("a", "answer", call);
  store.add("a", "answer", {
    ...call,
    model: "gpt-image-2.6-flare",
    service: "images",
    imageInput: 50000,
    cached: 0,
  });
  store.add("a", "answer", {
    service: "web_search",
    model: "gpt-6-luna",
    ms: 0,
    failed: false,
  });
  expect(store.credit().estimatedPercent).toBeCloseTo(
    (0.002 + 0.71 + 0.01) * 2,
  );
  store.db.close();
});

test("cache writes replace ordinary input billing and aggregate across calls", () => {
  const store = new UsageStore(":memory:", {});
  const usage = {
    service: "responses",
    model: "gpt-6.3-astra",
    failed: false,
    ms: 1,
    input: 10000,
    cached: 4000,
    write30m: 2000,
    write12h: 3000,
    output: 100,
  };
  for (let i = 0; i < 2; i++) store.add("a", "answer", usage);
  const row = store.rows(1)[0] as any;
  expect(row.cost).toBeCloseTo(
    (2 * (1000 * 8 + 4000 * 0.4 + 2000 * 10 + 3000 * 20 + 100 * 40)) / 1e6,
    8,
  );
  expect(row).toMatchObject({ input: 20000, write30m: 4000, write12h: 6000 });
  expect(() => store.add("a", "answer", { ...usage, input: 8999 })).toThrow();
  store.db.close();
});
