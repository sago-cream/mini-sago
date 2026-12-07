import { describe, expect, test } from "bun:test";
import {
  buildTransaction,
  createSettleUpClient,
  settleUpSettings,
} from "./settle-up";
import {
  createSettleUpHandler,
  handleSettleUpConfirmation,
} from "./confirmation";
import type { DiscordRequest } from "../../discord/api/request";
import type { DiscordApplicationCommandInteraction } from "../../discord/interactions";

const group = { name: "Example", convertedToCurrency: "TWD" };
const members = {
  a: { name: "Alex", active: true },
  b: { name: "Sam", active: true },
  c: { name: "Inactive", active: false },
};
const equal = (...memberIds: string[]) => ({ mode: "equal", memberIds });
const shares = (mode: string, a: string, b: string) => ({
  mode,
  shares: [
    { memberId: "a", value: a },
    { memberId: "b", value: b },
  ],
});
const input = {
  type: "expense",
  purpose: "Lunch",
  payers: equal("a"),
  items: [{ amount: "100.50", split: equal("a", "b") }],
};

describe("transaction mapping", () => {
  test("equal, exact, percentage, weighted, multiple payers and items", () => {
    const tx = buildTransaction(
      {
        ...input,
        payers: shares("amounts", "100.25", "200.25"),
        items: [
          { amount: "100.50", split: equal("a", "b") },
          { amount: "100", split: shares("percentages", "60", "40") },
          { amount: "100", split: shares("weights", "1", "3") },
        ],
      },
      group,
      members,
    );
    expect(tx.whoPaid).toEqual([
      { memberId: "a", weight: "100.25" },
      { memberId: "b", weight: "200.25" },
    ]);
    expect(tx.items.map((item) => item.forWhom.map((s) => s.weight))).toEqual([
      ["1", "1"],
      ["60", "40"],
      ["1", "3"],
    ]);
    expect(
      buildTransaction(
        {
          ...input,
          items: [
            { amount: "100.50", split: shares("amounts", "10.20", "90.30") },
          ],
        },
        group,
        members,
      ).items[0]?.forWhom,
    ).toEqual([
      { memberId: "a", weight: "10.20" },
      { memberId: "b", weight: "90.30" },
    ]);
  });
  test("income is a negative expense; transfers require distinct endpoints", () => {
    expect(
      buildTransaction({ ...input, type: "income" }, group, members),
    ).toMatchObject({ type: "expense", items: [{ amount: "-100.5" }] });
    const transfer = {
      ...input,
      type: "transfer",
      items: [{ amount: "100", split: equal("b") }],
    };
    expect(buildTransaction(transfer, group, members).type).toBe("transfer");
    expect(() =>
      buildTransaction({ ...transfer, payers: equal("b") }, group, members),
    ).toThrow("different recipient");
    expect(() =>
      buildTransaction({ ...input, type: "transfer" }, group, members),
    ).toThrow("one sender");
  });
  test("rejects incomplete or invalid shares, active members, dates, and rates", () => {
    for (const bad of [
      { ...input, payers: equal("a", "a") },
      { ...input, payers: equal("c") },
      { ...input, payers: equal("missing") },
      { ...input, payers: shares("amounts", "50", "50") },
      { ...input, payers: shares("percentages", "50", "49") },
      { ...input, payers: shares("weights", "0", "1") },
      { ...input, items: [{ amount: "0", split: equal("a") }] },
      { ...input, items: [{ amount: "-1", split: equal("a") }] },
      { ...input, currencyCode: "JPY" },
      { ...input, groupCurrencyExchangeRate: "1" },
      { ...input, dateTime: "2100-01-01T12:00:00+08:00" },
      { ...input, groupId: "other" },
    ])
      expect(() => buildTransaction(bad, group, members)).toThrow();
    expect(
      buildTransaction(
        { ...input, currencyCode: "JPY", groupCurrencyExchangeRate: "4.7" },
        group,
        members,
      ),
    ).toMatchObject({
      currencyCode: "JPY",
      exchangeRates: { TWD: "4.7" },
      fixedExchangeRate: true,
    });
  });
});

const env = {
  MINISAGO_SETTLE_UP_API_KEY: "test-key",
  MINISAGO_SETTLE_UP_EMAIL: "blue@example.test",
  MINISAGO_SETTLE_UP_PASSWORD: "test-password",
  MINISAGO_SETTLE_UP_GROUP_ID: "group",
  MINISAGO_SETTLE_UP_ENVIRONMENT: "sandbox",
};
const requesterId = "123456789012345678";
const guildId = "917436845187563610";
const channelId = "123456789012345679";
let nextMessage = 0;
function fixture() {
  const writes: { path: string; body: unknown; headers: Headers }[] = [];
  const discordCalls: { path: string; body: any }[] = [];
  let enabled = true;
  let roster = structuredClone(members);
  let permission = 20;
  let writeError = false;
  const request = (async (url: URL, options: RequestInit) => {
    const path = url.pathname;
    if (url.hostname === "identitytoolkit.googleapis.com") {
      expect(url.searchParams.get("key")).toBe(env.MINISAGO_SETTLE_UP_API_KEY);
      expect(JSON.parse(options.body as string)).toMatchObject({
        email: env.MINISAGO_SETTLE_UP_EMAIL,
        password: env.MINISAGO_SETTLE_UP_PASSWORD,
      });
      return Response.json({ localId: "blue", idToken: "test-token" });
    }
    expect(url.hostname).toBe("settle-up-sandbox.firebaseio.com");
    expect(url.searchParams.get("auth")).toBe("test-token");
    if (path === "/groups/group.json") return Response.json(group);
    if (path === "/members/group.json") return Response.json(roster);
    if (path === "/debts/group.json")
      return Response.json([{ from: "b", to: "a", amount: "10" }]);
    if (path === "/permissions/group/blue.json")
      return Response.json({ level: permission });
    if (path.startsWith("/transactions/group/") && options.method === "PUT") {
      writes.push({
        path,
        body: JSON.parse(options.body as string),
        headers: new Headers(options.headers),
      });
      return writeError
        ? new Response(null, { status: 500 })
        : Response.json(JSON.parse(options.body as string));
    }
    throw new Error("Unexpected request");
  }) as typeof fetch;
  const availability = { isEnabled: () => enabled };
  const discord: DiscordRequest = async <T>(
    path: string,
    options?: Parameters<DiscordRequest>[1],
  ) => {
    discordCalls.push({ path, body: options?.body });
    return (
      path.startsWith("/guilds/")
        ? { user: { id: requesterId }, roles: [] }
        : { id: "response" }
    ) as T;
  };
  const context = {
    guildId,
    channelId,
    requesterId,
    messageId: String(++nextMessage),
    resolveRoleIds: async () => [],
  };
  const handler = createSettleUpHandler(
    env,
    context,
    discord,
    availability,
    request,
  )!;
  const prepare = async () => {
    expect(
      await handler.call("create_settle_up_transaction", input),
    ).toMatchObject({ status: "awaiting_confirmation" });
    const preview = discordCalls.at(-1)!.body;
    expect(preview.content).toContain("Lunch");
    expect(JSON.stringify(preview)).not.toContain(
      env.MINISAGO_SETTLE_UP_PASSWORD,
    );
    return preview.components[0].components[0].custom_id as string;
  };
  const confirm = (
    custom_id: string,
    override: Partial<DiscordApplicationCommandInteraction> = {},
  ) =>
    handleSettleUpConfirmation(
      {
        type: 3,
        id: "interaction",
        token: "token",
        application_id: "app",
        guild_id: guildId,
        channel_id: channelId,
        member: { user: { id: requesterId }, roles: [] },
        data: { custom_id },
        ...override,
      },
      discord,
      env,
      availability,
      request,
    );
  return {
    request,
    handler,
    prepare,
    confirm,
    writes,
    discordCalls,
    revoke: () => (enabled = false),
    rename: () => (roster.a.name = "New name"),
    readOnly: () => (permission = 10),
    failWrite: () => (writeError = true),
  };
}
test("group read and authenticated create-only transaction after requester confirmation", async () => {
  const f = fixture();
  expect(await f.handler.call("read_settle_up_group", {})).toMatchObject({
    status: "complete",
    group,
    debts: [{ from: "b", to: "a", amount: "10" }],
  });
  const button = await f.prepare();
  expect(f.writes).toHaveLength(0);
  expect(
    await f.handler.call("create_settle_up_transaction", input),
  ).toMatchObject({ status: "already_prepared" });
  await f.confirm(button, { member: { user: { id: "other" } } });
  await f.confirm(button, { guild_id: "other" });
  expect(f.writes).toHaveLength(0);
  await Promise.all([f.confirm(button), f.confirm(button)]);
  expect(f.writes).toHaveLength(1);
  expect(f.writes[0]!.headers.get("if-match")).toBe("null_etag");
  expect(f.writes[0]!.body).toMatchObject({
    type: "expense",
    currencyCode: "TWD",
    purpose: "Lunch",
  });
  expect(
    f.discordCalls.some((call) =>
      call.body?.content?.includes("已記帳 · 交易 ID"),
    ),
  ).toBe(true);
});
test("cancel, revocation, renamed member, read-only permission and failed write fail closed", async () => {
  for (const scenario of [
    "cancel",
    "revoke",
    "rename",
    "readOnly",
    "failWrite",
  ] as const) {
    const f = fixture();
    let button = await f.prepare();
    if (scenario === "cancel") button = button.replace("confirm", "cancel");
    else f[scenario]();
    await f.confirm(button);
    expect(f.writes).toHaveLength(scenario === "failWrite" ? 1 : 0);
    expect(f.discordCalls.at(-1)!.body.content).not.toContain(
      "已記帳 · 交易 ID",
    );
    await f.confirm(button);
    expect(f.writes).toHaveLength(scenario === "failWrite" ? 1 : 0);
  }
});
test("settings fail closed without credentials or a valid group/environment", () => {
  expect(settleUpSettings({})).toBeUndefined();
  expect(
    settleUpSettings({
      ...env,
      MINISAGO_SETTLE_UP_GROUP_ID: "https://example.com",
    }),
  ).toBeUndefined();
  expect(
    settleUpSettings({ ...env, MINISAGO_SETTLE_UP_ENVIRONMENT: "custom" }),
  ).toBeUndefined();
  expect(createSettleUpClient(settleUpSettings(env)!).groupId).toBe("group");
});
