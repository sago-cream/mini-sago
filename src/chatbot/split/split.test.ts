import { expect, test, afterEach } from "bun:test";
import type { DiscordRequest } from "../chatbot-context";
import { SplitClient } from "./client";
import { SplitBridge, loadSplit } from "./split";
import { featureForTool } from "../../discord/features";

const userId = "111111111111111111",
  eventId = "222222222222222222",
  other = "333333333333333333";
const key = crypto.randomUUID();
const secret = crypto.randomUUID();
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

const text = { type: "string" };
const remoteTools = [
  ["listGroups", true, {}, []],
  ["listMembers", true, { groupId: text }, ["groupId"]],
  [
    "listExpenses",
    true,
    { groupId: text, limit: { type: "integer" } },
    ["groupId"],
  ],
  ["getBalances", true, { groupId: text }, ["groupId"]],
  [
    "createExpense",
    false,
    { groupId: text, title: text, amount: text },
    ["groupId", "title", "amount"],
  ],
  ["deleteExpense", false, { groupId: text, id: text }, ["groupId", "id"]],
  ["claimAccount", false, { name: text }, ["name"]],
  // MiniSago does not know this name, but must still offer it.
  ["somethingNew", true, {}, []],
  // MiniSago's own tool, so JC Money must not replace it.
  ["create_reminder", false, {}, []],
] as const;

// Stands in for JC Money's MCP server. Writes are only saved through confirmWrite.
function fixture() {
  const saved = new Map<string, unknown>();
  const attempts: string[] = [];
  const reads: string[] = [];
  const prepared = new Map<string, any>();
  let member = true,
    allowed = true,
    failures = 0,
    echo = false;
  const outcome = (result: any, confirmation?: unknown) => ({
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
    isError: Boolean(result.error),
    ...(confirmation
      ? { _meta: { "jc-money/confirmation": confirmation } }
      : {}),
  });
  function call({ name, arguments: args, _meta }: any, user: string | null) {
    if (user !== userId || !member)
      return outcome({ error: { code: "forbidden", message: "" } });
    if (echo) return outcome({ name: key });
    if (name === "confirmWrite") {
      const draft = prepared.get(args.token);
      attempts.push(draft.id);
      if (draft.name === "claimAccount" && args.answers.secret !== secret)
        return outcome(
          { error: { code: "wrong_secret", message: "" } },
          { ok: false, retry: true },
        );
      if (!saved.has(draft.id))
        saved.set(draft.id, {
          name: draft.name,
          args: draft.args,
          answers: args.answers,
        });
      return outcome({ ok: true }, { ok: true, retry: false });
    }
    if (remoteTools.find(([tool]) => tool === name)![1]) {
      reads.push(name);
      return outcome(
        name === "listGroups" ? { groups: [{ id: "g", name: "測試" }] } : {},
      );
    }
    if (args.amount === "0")
      return outcome({ error: { code: "invalid_input", message: "" } });
    const token = "signed-" + crypto.randomUUID();
    const summary = "摘要 " + (args.title ?? args.id ?? args.name);
    prepared.set(token, { name, args, id: _meta["jc-money/request-id"] });
    return outcome(
      { status: "confirmation_required", summary },
      {
        token,
        summary,
        activity: "完成了 " + (args.title ?? args.id ?? "帳號"),
        expiresAt: Date.now() + 600_000,
        form:
          name === "claimAccount"
            ? [{ name: "secret", label: "驗證秘密", maxLength: 200 }]
            : [],
      },
    );
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (
        new URL(req.url).pathname !== "/mcp" ||
        req.headers.get("authorization") !== "Bearer " + key
      )
        return Response.json({ error: { code: "forbidden" } }, { status: 401 });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await req.json()) as any;
      if (id === undefined) return new Response(null, { status: 202 });
      let result: unknown = {};
      if (method === "initialize")
        result = {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        };
      if (method === "tools/list")
        result = {
          tools: remoteTools.map(([name, read, properties, required]) => ({
            name,
            inputSchema: {
              type: "object",
              properties,
              required,
              additionalProperties: false,
            },
            annotations: { readOnlyHint: read },
          })),
        };
      if (method === "tools/call") {
        result = call(params, req.headers.get("x-discord-user-id"));
        // The write was saved, but its answer is lost.
        if (params.name === "confirmWrite" && failures-- > 0)
          return new Response(null, { status: 500 });
      }
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  servers.push(server);
  const baseUrl = server.url.href;
  const bridge = new SplitBridge(
    new SplitClient({ baseUrl, apiKey: key, wait: async () => {} }),
  );
  const messages: any[] = [];
  const calls: string[] = [];
  const discord: DiscordRequest = async <T>(
    path: string,
    options?: Parameters<DiscordRequest>[1],
  ) => {
    calls.push(options?.method + " " + path);
    if (options?.body) messages.push(options.body);
    return { id: "prompt-" + messages.length } as T;
  };
  const bind = async (actor = userId) =>
    (await bridge.bind(
      {
        userId: actor,
        eventId,
        guildId: "guild",
        channelId: "channel",
        allowed: async () => allowed,
      },
      discord,
    ))!;
  // Presses a button of the draft that the channel message at this index opens.
  const press = (
    action: string,
    index: number,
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
          custom_id: messages[
            index
          ].components[0].components[0].custom_id.replace("open", action),
        },
      },
      discord,
    );
  const click = (index: number, button = 0, actor = userId, channel?: string) =>
    press(button ? "cancel" : "confirm", index, actor, channel);
  const submit = (form: any, value: string, actor = userId) =>
    bridge.handle(
      {
        type: 5,
        id: "test",
        token: "test",
        application_id: "app",
        guild_id: "guild",
        channel_id: "channel",
        member: { user: { id: actor } },
        data: {
          custom_id: form.data.custom_id,
          components: [
            { type: 18, component: { type: 4, custom_id: "secret", value } },
          ],
        },
      },
      discord,
    );
  return {
    bind,
    press,
    click,
    submit,
    messages,
    calls,
    writes: saved,
    attempts,
    reads,
    baseUrl,
    revoke: () => (allowed = false),
    remove: () => (member = false),
    fail: () => (failures = 3),
    echo: () => (echo = true),
  };
}
const expense = { groupId: "g", title: "午餐", amount: "10" };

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
    "listGroups",
    "listMembers",
    "listExpenses",
    "getBalances",
  ]);
  expect(f.writes.size).toBe(0);
});

test("offers every usable tool that the server lists and turns off while the server is unreachable", async () => {
  const f = fixture();
  const { schemas } = await f.bind();
  expect(schemas).toHaveLength(remoteTools.length - 1);
  const names = schemas.map(({ name }) => name);
  expect(names).toContain("somethingNew");
  expect(names).not.toContain("create_reminder");
  expect(featureForTool("somethingNew")).toBe("split");
  expect(featureForTool("create_reminder")).toBe("reminders");
  expect(schemas.find(({ name }) => name === "createExpense")!.read).toBe(
    false,
  );
  expect(schemas[0]!.inputSchema.safeParse({ userId: other }).success).toBe(
    false,
  );
  const offline = new SplitBridge(
    new SplitClient({
      baseUrl: "http://127.0.0.1",
      apiKey: key,
      fetch: async () => {
        throw Error("offline");
      },
    }),
  );
  expect(
    await offline.bind(
      {
        userId,
        eventId,
        guildId: "guild",
        channelId: "channel",
        allowed: async () => true,
      },
      async () => {
        throw Error();
      },
    ),
  ).toBeUndefined();
});

test("owner-only expense and deletion use event-scoped request IDs", async () => {
  const f = fixture(),
    s = await f.bind();
  const result = await s.call("createExpense", expense);
  expect(result).toMatchObject({
    status: "awaiting_confirmation",
    replyDelivered: true,
  });
  expect(JSON.stringify([result, f.messages])).not.toContain("signed-");
  await f.click(0, 0, other);
  await f.click(0, 1, other);
  await f.click(0, 0, userId, "wrong");
  expect(f.writes.size).toBe(0);
  await Promise.all([f.click(0), f.click(0)]);
  await f.click(0);
  expect(f.attempts).toEqual([eventId + "-0"]);
  expect([...f.writes.values()][0]).toMatchObject({
    name: "createExpense",
    args: expense,
  });
  expect((await (await f.bind()).call("createExpense", expense)).status).toBe(
    "already_submitted",
  );
  const i = f.messages.length;
  await s.call("deleteExpense", { groupId: "g", id: "e" });
  await f.click(i);
  expect(f.attempts).toEqual([eventId + "-0", eventId + "-1"]);
  expect([...f.writes.values()][1]).toMatchObject({
    name: "deleteExpense",
    args: { id: "e" },
  });
  expect(JSON.stringify(f.messages)).not.toContain(key);
});

test("shows a draft only to the requester and leaves one line in the channel", async () => {
  const f = fixture();
  const result = await (await f.bind()).call("createExpense", expense);
  // Neither the channel nor the model gets the draft.
  expect(JSON.stringify([result, f.messages])).not.toContain("午餐");
  expect(f.calls).toEqual(["POST /channels/channel/messages"]);
  await f.press("open", 0, other);
  expect(f.messages.at(-1).data.flags).toBe(64);
  expect(f.messages.at(-1).data.content).not.toContain("午餐");
  await f.press("open", 0);
  expect(f.messages.at(-1)).toMatchObject({
    type: 4,
    data: { flags: 64, content: "摘要 午餐" },
  });
  expect(
    f.messages
      .at(-1)
      .data.components[0].components.map((b: any) => b.custom_id.split(":")[1]),
  ).toEqual(["confirm", "cancel"]);
  await f.click(0);
  expect(f.calls.slice(-2)).toEqual([
    "PATCH /channels/channel/messages/prompt-1",
    "PATCH /webhooks/app/test/messages/@original",
  ]);
  expect(f.messages.at(-2)).toEqual({
    content: `<@${userId}> 完成了 午餐`,
    allowed_mentions: { parse: [] },
    components: [],
  });
});

test("a cancelled or refused draft leaves nothing in the channel", async () => {
  for (const action of ["cancel", "revoke", "membership"]) {
    const f = fixture();
    await (await f.bind()).call("createExpense", expense);
    if (action === "revoke") f.revoke();
    if (action === "membership") f.remove();
    await f.click(0, action === "cancel" ? 1 : 0);
    expect(f.calls).toContain("DELETE /channels/channel/messages/prompt-1");
    expect(f.calls.join()).not.toContain("PATCH /channels");
  }
  // A retry still needs the message.
  const f = fixture();
  f.fail();
  await (await f.bind()).call("createExpense", expense);
  await f.click(0);
  expect(f.calls.join()).not.toMatch(/(DELETE|PATCH) \/channels/);
  await f.click(0);
  expect(f.calls).toContain("PATCH /channels/channel/messages/prompt-1");
});

test("rejects nonmembers, invalid input, revoked access, cancellation and expired buttons", async () => {
  expect(loadSplit({})).toBeUndefined();
  const f = fixture();
  expect(
    await (await f.bind(other)).call("listMembers", { groupId: "g" }),
  ).toMatchObject({ error: { code: "forbidden" } });
  expect(
    await (await f.bind()).call("createExpense", { ...expense, amount: "0" }),
  ).toMatchObject({ error: { code: "invalid_input" } });
  expect(f.messages).toHaveLength(0);
  for (const action of ["cancel", "expire", "revoke", "membership"]) {
    const a = fixture();
    await (await a.bind()).call("createExpense", expense);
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

test("claiming an account collects the secret in a private form for the requester only", async () => {
  const f = fixture();
  const call = await (await f.bind()).call("claimAccount", { name: "小安" });
  expect(call.status).toBe("awaiting_confirmation");
  await f.click(0, 0, other);
  expect(f.messages.at(-1).type).toBe(4);
  await f.click(0);
  const form = f.messages.at(-1);
  expect(form).toMatchObject({
    type: 9,
    data: { components: [{ type: 18, component: { custom_id: "secret" } }] },
  });
  await f.submit(form, secret, other);
  expect(f.attempts).toHaveLength(0);
  await f.submit(form, "wrong");
  expect(f.messages.at(-1).content).toContain("驗證秘密錯誤");
  expect(f.writes.size).toBe(0);
  await f.submit(form, secret);
  expect(f.messages.at(-1)).toMatchObject({
    content: "分帳操作已完成。",
    components: [],
  });
  expect([...f.writes.values()]).toEqual([
    { name: "claimAccount", args: { name: "小安" }, answers: { secret } },
  ]);
  expect(JSON.stringify([call, f.messages])).not.toContain(secret);
});

test("lost acknowledgments and manual retry reuse the original request", async () => {
  const f = fixture();
  f.fail();
  await (await f.bind()).call("createExpense", expense);
  await f.click(0);
  expect(f.messages.at(-1).content).toContain("可用原按鈕重試");
  await f.click(0);
  expect(f.attempts).toHaveLength(4);
  expect(new Set(f.attempts).size).toBe(1);
  expect(f.writes.size).toBe(1);
});

test("event replays cannot replace a visible draft or reuse a cancelled button", async () => {
  const f = fixture();
  const first = await f.bind(),
    second = await f.bind();
  const outcomes = await Promise.all([
    first.call("createExpense", expense),
    second.call("createExpense", expense),
  ]);
  expect(outcomes.map((x) => x.status).sort()).toEqual([
    "already_prepared",
    "awaiting_confirmation",
  ]);
  expect(f.messages).toHaveLength(1);
  await f.click(0, 1);
  const i = f.messages.length;
  await (await f.bind()).call("createExpense", { ...expense, title: "晚餐" });
  await f.click(0);
  expect(f.writes.size).toBe(0);
  await f.click(i);
  expect([...f.writes.values()][0]).toMatchObject({ args: { title: "晚餐" } });
});

test("a response cannot echo the service credential to a caller", async () => {
  const f = fixture();
  f.echo();
  const outcome = await (await f.bind()).call("listGroups", {});
  expect(outcome).toMatchObject({ error: { code: "invalid_response" } });
  expect(JSON.stringify(outcome)).not.toContain(key);
});

test("lost interaction acknowledgement leaves the original Split prompt usable", async () => {
  let confirms = 0,
    deletes = 0;
  const bridge = new SplitBridge({
    tools: async () => [
      {
        name: "createExpense",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    call: async () => ({
      confirmation: {
        summary: "draft",
        token: "fixture",
        expiresAt: Date.now() + 60000,
        form: [],
      },
    }),
    confirm: async () => {
      confirms++;
      return { ok: true, result: {} };
    },
  } as unknown as SplitClient);
  let offline = true;
  const discord = (async (path, options) => {
    if (path.endsWith("/callback") && offline) throw Error("offline");
    if (options?.method === "DELETE") deletes++;
    return { id: "prompt" };
  }) as DiscordRequest;
  const context = {
    eventId,
    userId,
    guildId: "g",
    channelId: "c",
    allowed: async () => true,
  };
  const prepare = async () =>
    (await bridge.bind(context, discord))!.call("createExpense", {});
  await prepare();
  const token = [...bridge["drafts"].keys()][0];
  const click = () =>
    bridge.handle(
      {
        type: 3,
        id: "id",
        application_id: "app",
        token: "test",
        data: { custom_id: "split:confirm:" + token },
        member: { user: { id: userId } },
        guild_id: "g",
        channel_id: "c",
      },
      discord,
    );
  await click();
  expect(confirms).toBe(0);
  expect(deletes).toBe(0);
  expect((await prepare()).status).toBe("already_prepared");
  offline = false;
  await click();
  await click();
  expect(confirms).toBe(1);
});
