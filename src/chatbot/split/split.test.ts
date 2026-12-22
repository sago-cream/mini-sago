import { expect, test, afterEach } from "bun:test";
import type { DiscordRequest } from "../chatbot-context";
import { SplitTools } from "./split-tools";
import { SplitBridge, loadSplit } from "./split";

const userId = "111111111111111111",
  eventId = "222222222222222222",
  other = "333333333333333333";
const key = crypto.randomUUID();
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function fixture() {
  const writes = new Map<string, unknown>();
  const attempts: string[] = [];
  const reads: string[] = [];
  let member = true,
    allowed = true,
    failures = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (
        req.headers.get("authorization") !== "Bearer " + key ||
        req.headers.get("x-discord-user-id") !== userId ||
        !member
      )
        return Response.json({ error: { code: "forbidden" } }, { status: 403 });
      if (req.method === "GET") {
        reads.push(path);
        switch (path) {
          case "/api/groups":
            return Response.json({
              groups: [{ id: "g", name: "測試", currency: "NTD" }],
            });
          case "/api/members":
            return Response.json({
              actorId: "a",
              members: [
                { id: "a", displayName: "甲" },
                { id: "b", displayName: "乙" },
              ],
            });
          case "/api/expenses":
            return Response.json({
              total: 1,
              expenses: [
                {
                  id: "e",
                  canDelete: true,
                  title: "午餐",
                  amount: "10",
                  currency: "NTD",
                  date: "2026-01-01",
                  payer: { displayName: "甲" },
                },
              ],
            });
          case "/api/balances":
            return Response.json({ balances: [] });
        }
        return new Response(null, { status: 404 });
      }
      const id = req.headers.get("idempotency-key")!;
      attempts.push(id);
      if (!writes.has(id))
        writes.set(id, {
          path,
          method: req.method,
          body: req.method === "POST" ? await req.json() : null,
        });
      if (failures-- > 0)
        return Response.json(
          { error: { code: "internal_error" } },
          { status: 500 },
        );
      return Response.json({ ok: true });
    },
  });
  servers.push(server);
  const baseUrl = server.url.href;
  const bridge = new SplitBridge(
    new SplitTools({ baseUrl, apiKey: key, wait: async () => {} }),
  );
  const messages: any[] = [];
  const discord: DiscordRequest = async <T>(
    _: string,
    options?: Parameters<DiscordRequest>[1],
  ) => {
    messages.push(options?.body);
    return {} as T;
  };
  const bind = (actor = userId) =>
    bridge.bind(
      {
        userId: actor,
        eventId,
        guildId: "guild",
        channelId: "channel",
        allowed: async () => allowed,
      },
      discord,
    );
  const click = (
    index: number,
    button = 0,
    actor = userId,
    channel = "channel",
  ) =>
    bridge.handle(
      {
        type: 3,
        id: "test",
        token: "test",
        application_id: "app",
        guild_id: "guild",
        channel_id: channel,
        member: { user: { id: actor } },
        data: {
          custom_id: messages[index].components[0].components[button].custom_id,
        },
      },
      discord,
    );
  return {
    bind,
    click,
    messages,
    writes,
    attempts,
    reads,
    baseUrl,
    revoke: () => (allowed = false),
    remove: () => (member = false),
    fail: () => (failures = 3),
  };
}
const expense = {
  groupId: "g",
  title: "午餐",
  amount: "10",
  shares: [
    { memberId: "a", amount: "4" },
    { memberId: "b", amount: "6" },
  ],
};
test("smoke-test runs only against a disposable loopback ledger", async () => {
  const f = fixture();
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", import.meta.dir + "/smoke-test.ts"],
    {
      env: {
        SPLIT_API_BASE_URL: f.baseUrl,
        SPLIT_API_KEY: key,
        SPLIT_TEST_USER_ID: userId,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(await child.exited).toBe(0);
  expect(f.reads).toEqual([
    "/api/groups",
    "/api/members",
    "/api/expenses",
    "/api/balances",
  ]);
  expect(f.writes.size).toBe(0);
});
test("owner-only expense, settlement and deletion use event-scoped idempotency keys", async () => {
  const f = fixture(),
    s = f.bind();
  expect((await s.call("createExpense", expense)).status).toBe(
    "confirmation_required",
  );
  expect(f.messages[0].content).toContain("分攤");
  await f.click(0, 0, other);
  await f.click(0, 1, other);
  await f.click(0, 0, userId, "wrong");
  expect(f.writes.size).toBe(0);
  await Promise.all([f.click(0), f.click(0)]);
  await f.click(0);
  expect(f.attempts).toEqual(["discord-" + eventId + "-0"]);
  expect([...f.writes.values()][0]).toMatchObject({
    path: "/api/expenses",
    body: { ...expense, payerId: "a", currency: "NTD" },
  });
  expect((await f.bind().call("createExpense", expense)).status).toBe(
    "already_submitted",
  );
  for (const [name, args] of [
    ["createSettlement", { groupId: "g", fromId: "b", toId: "a", amount: "6" }],
    ["deleteExpense", { groupId: "g", id: "e" }],
  ] as const) {
    const i = f.messages.length;
    await s.call(name, args);
    await f.click(i);
  }
  expect([...f.writes.values()].slice(1)).toMatchObject([
    { path: "/api/settlements", method: "POST" },
    { path: "/api/expenses/e", method: "DELETE" },
  ]);
  expect(JSON.stringify(f.messages)).not.toContain(key);
});
test("rejects nonmembers, invalid shares, revoked access, cancellation and expired buttons", async () => {
  expect(loadSplit({})).toBeUndefined();
  const f = fixture();
  expect(
    (await f.bind(other).call("listMembers", { groupId: "g" })).error.code,
  ).toBe("forbidden");
  expect(
    (await f.bind().call("createExpense", { ...expense, amount: "20" })).error
      .code,
  ).toBe("invalid_input");
  for (const action of ["cancel", "expire", "revoke", "membership"]) {
    const a = fixture();
    await a.bind().call("createExpense", expense);
    if (action === "cancel") await a.click(0, 1);
    if (action === "revoke") a.revoke();
    if (action === "membership") a.remove();
    const now = Date.now;
    try {
      if (action === "expire") Date.now = () => now() + 610000;
      await a.click(0);
    } finally {
      Date.now = now;
    }
    expect(a.writes.size).toBe(0);
  }
});
test("lost acknowledgments and manual retry reuse the original key", async () => {
  const f = fixture();
  f.fail();
  await f.bind().call("createExpense", expense);
  await f.click(0);
  await f.click(0);
  expect(f.attempts).toHaveLength(4);
  expect(new Set(f.attempts).size).toBe(1);
  expect(f.writes.size).toBe(1);
});

test("event replays cannot replace a visible draft or reuse a cancelled button", async () => {
  const f = fixture();
  const first = f.bind(),
    second = f.bind();
  const outcomes = await Promise.all([
    first.call("createExpense", expense),
    second.call("createExpense", expense),
  ]);
  expect(outcomes.map((x) => x.status).sort()).toEqual([
    "already_prepared",
    "confirmation_required",
  ]);
  expect((await f.bind().call("createExpense", expense)).status).toBe(
    "already_prepared",
  );
  expect(f.messages).toHaveLength(1);
  await f.click(0, 1);
  const i = f.messages.length;
  await f.bind().call("createExpense", { ...expense, title: "晚餐" });
  await f.click(0);
  expect(f.writes.size).toBe(0);
  await f.click(i);
  expect([...f.writes.values()][0]).toMatchObject({ body: { title: "晚餐" } });
});

test("an upstream error cannot echo the service credential to a caller", async () => {
  const client = new SplitTools({
    baseUrl: "http://127.0.0.1",
    apiKey: key,
    fetch: async () =>
      Response.json(
        { error: { code: "denied", message: key } },
        { status: 403 },
      ),
  });
  const outcome = await client.session({ eventId, userId })("listGroups", {});
  expect(outcome.result.error.code).toBe("invalid_response");
  expect(JSON.stringify(outcome)).not.toContain(key);
});
