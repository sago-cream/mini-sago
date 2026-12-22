import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { DiscordRequest } from "../../discord/api/request";
import { FeatureAvailabilityStore } from "../../discord/feature-availability";
import {
  createSettleUpHandler,
  handleSettleUpConfirmation,
} from "./confirmation";
import { settleUpMcpSettings } from "./settings";

test("binds the official MCP calls to one group and sends a write once after requester confirmation", async () => {
  const root = await mkdtemp(join(tmpdir(), "minisago-settle-up-test-"));
  const guildId = "123456789012345678";
  const requesterId = "432100000000000000";
  const friendId = "432100000000000001";
  const channelId = "1234";
  const env = {
    MINISAGO_SETTLE_UP_MCP_ENVIRONMENT: "sandbox",
    MINISAGO_SETTLE_UP_MCP_CREDENTIALS_PATH: join(root, "oauth.json"),
    MINISAGO_SETTLE_UP_GROUP_ID: "test-group",
    MINISAGO_SETTLE_UP_GUILD_IDS: guildId,
    MINISAGO_SETTLE_UP_MCP_WRITE_ENABLED: "true",
  };
  const config = settleUpMcpSettings(env)!;
  await writeFile(
    config.credentialsPath,
    JSON.stringify({
      serverUrl: config.url,
      redirectUrl: "http://127.0.0.1:38472/callback",
      tokens: {
        access_token: "test",
        token_type: "Bearer",
        scope: "settleup.read settleup.write",
      },
    }),
    { mode: 0o600 },
  );
  const reads: string[] = [];
  const writes: unknown[] = [];
  const reply = { content: [{ type: "text" as const, text: "ok" }] };
  const request = (async (input, init) => {
    const incoming = new Request(input, init);
    expect(incoming.url).toBe(config.url);
    expect(incoming.headers.get("Authorization")).toBe("Bearer test");
    const mcp = new McpServer({ name: "settle-up-test", version: "1" });
    mcp.registerTool(
      "get_group",
      { inputSchema: { groupId: z.string() } },
      ({ groupId }) => {
        reads.push(groupId);
        return {
          ...reply,
          structuredContent: {
            id: groupId,
            currency: "TWD",
            myMemberId: "oauth-member",
            members: [
              { id: "oauth-member", name: "Connected account", active: true },
              { id: "member-one", name: "First member", active: true },
              { id: "member-two", name: "Second member", active: true },
              { id: "archived-member", name: "Archived member", active: false },
            ],
          },
        };
      },
    );
    mcp.registerTool(
      "add_expense",
      {
        inputSchema: {
          groupId: z.string(),
          purpose: z.string(),
          amount: z.string(),
          paidBy: z.string().optional(),
          split: z
            .array(
              z.object({
                memberId: z.string(),
                weight: z.number().optional(),
                amount: z.string().optional(),
              }),
            )
            .optional(),
        },
      },
      (args) => {
        writes.push(args);
        return reply;
      },
    );
    mcp.registerTool(
      "add_transfer",
      {
        inputSchema: {
          groupId: z.string(),
          from: z.string(),
          to: z.string(),
          amount: z.string(),
        },
      },
      (args) => {
        writes.push(args);
        return reply;
      },
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    await mcp.connect(transport);
    return transport.handleRequest(incoming);
  }) as typeof fetch;
  let confirmId = "";
  let preview = "";
  let friendNames: { nick?: string; global_name?: string } = {};
  const discord: DiscordRequest = async <T>(
    path: string,
    options?: Parameters<DiscordRequest>[1],
  ) => {
    if (path.includes("/members/")) {
      const id = path.split("/").at(-1);
      return {
        nick: id === friendId ? friendNames.nick : undefined,
        user: {
          id,
          global_name: id === friendId ? friendNames.global_name : undefined,
        },
        roles: [],
      } as T;
    }
    if (options?.method === "POST" && path.includes("/messages")) {
      const message = options.body as {
        content: string;
        components: [{ components: [{ custom_id: string }] }];
      };
      confirmId = message.components[0].components[0].custom_id;
      preview = message.content;
    }
    return { id: "456" } as T;
  };
  const access = new FeatureAvailabilityStore(join(root, "features.json"), env);
  const context = {
    guildId,
    channelId,
    requesterId,
    messageId: "unique-request",
  };

  try {
    const otherGuild = "123456789012345679";
    const otherHandler = () =>
      createSettleUpHandler(
        env,
        { ...context, guildId: otherGuild },
        discord,
        access,
        request,
      );
    const registration = {
      feature: "settle_up_mcp",
      scope: "guild",
      targetId: otherGuild,
    } as const;
    expect(otherHandler()).toBeUndefined();
    await access.configure({ ...registration, action: "enable" });
    const registeredHandler = otherHandler()!;
    expect(registeredHandler).toBeDefined();
    await access.configure({ ...registration, action: "disable" });
    expect(await registeredHandler.read({ action: "get_group" })).toEqual({
      status: "forbidden",
    });
    expect(otherHandler()).toBeUndefined();
    const handler = createSettleUpHandler(
      env,
      context,
      discord,
      access,
      request,
    )!;
    expect(
      await handler.read({
        action: "get_group",
        arguments: { groupId: "other" },
      }),
    ).toMatchObject({ status: "unavailable" });
    expect(reads).toEqual([]);
    expect(await handler.read({ action: "get_group" })).toMatchObject({
      status: "complete",
    });
    expect(reads).toEqual(["test-group"]);
    expect(handler.configureMembers).toBeUndefined();
    expect(
      await handler.prepare({
        action: "add_expense",
        arguments: { purpose: "Dessert", amount: "480" },
      }),
    ).toMatchObject({ status: "awaiting_confirmation" });
    expect(preview).toBe(
      "**Settle Up · 新增支出**\n用途：Dessert\n金額：480 TWD\n付款人：Connected account\n分帳：依群組預設分攤",
    );
    expect(writes).toEqual([]);

    const interaction = {
      type: 3,
      id: "interaction",
      application_id: "application",
      token: "fake",
      channel_id: channelId,
      guild_id: guildId,
      data: { custom_id: confirmId },
    };
    await handleSettleUpConfirmation(
      { ...interaction, member: { user: { id: "other" } } },
      discord,
      env,
      access,
      request,
    );
    expect(writes).toEqual([]);
    const confirm = { ...interaction, member: { user: { id: requesterId } } };
    await handleSettleUpConfirmation(confirm, discord, env, access, request);
    await handleSettleUpConfirmation(confirm, discord, env, access, request);
    expect(writes).toEqual([
      { groupId: "test-group", purpose: "Dessert", amount: "480" },
    ]);

    const owner = createSettleUpHandler(
      env,
      { ...context, ownerId: requesterId },
      discord,
      access,
      request,
    )!;
    const configure = owner.configureMembers!;
    const draft = {
      action: "add_expense" as const,
      arguments: {
        purpose: "Dinner",
        amount: "120",
        paidBy: "requester",
        split: [
          { memberId: `<@!${friendId}>`, weight: 2 },
          { memberId: "member-one", weight: 1 },
        ],
      },
    };
    const previousConfirm = confirmId;
    expect(await handler.prepare(draft)).toMatchObject({
      status: "needs_clarification",
      reason: "unmapped_members",
      discord_users: ["requester", `<@${friendId}>`],
      unmapped_members: [
        { id: "oauth-member", name: "Connected account" },
        { id: "member-one", name: "First member" },
        { id: "member-two", name: "Second member" },
      ],
    });
    expect(confirmId).toBe(previousConfirm);
    expect(
      await configure({
        action: "bind",
        discord_user: requesterId,
        settle_up_member_id: "archived-member",
      }),
    ).toMatchObject({ status: "invalid_arguments" });
    expect(
      await configure({
        action: "bind",
        discord_user: requesterId,
        settle_up_member_id: "member-one",
      }),
    ).toEqual({ status: "complete" });
    expect(await handler.read({ action: "list_unmapped_members" })).toEqual({
      status: "complete",
      data: [
        { id: "oauth-member", name: "Connected account" },
        { id: "member-two", name: "Second member" },
      ],
    });
    expect(
      await configure({
        action: "bind",
        discord_user: requesterId,
        settle_up_member_id: "member-two",
      }),
    ).toMatchObject({ status: "invalid_input" });
    expect(
      await configure({
        action: "bind",
        discord_user: `<@${friendId}>`,
        settle_up_member_id: "member-two",
      }),
    ).toEqual({ status: "complete" });
    const map = await stat(config.credentialsPath + ".test-group.members.json");
    expect(map.mode & 0o777).toBe(0o600);
    expect(await handler.prepare(draft)).toMatchObject({
      status: "awaiting_confirmation",
    });
    expect(preview).toContain("付款人：First member");
    expect(preview).toContain(
      "分帳：Second member（權重 2）、First member（權重 1）",
    );
    expect(preview).not.toContain("member-one");
    expect(preview).not.toContain("member-two");
    expect(writes).toHaveLength(1);
    const click = () =>
      handleSettleUpConfirmation(
        { ...confirm, data: { custom_id: confirmId } },
        discord,
        env,
        access,
        request,
      );
    await click();
    expect(writes.at(-1)).toEqual({
      groupId: "test-group",
      purpose: "Dinner",
      amount: "120",
      paidBy: "member-one",
      split: [
        { memberId: "member-two", weight: 2 },
        { memberId: "member-one", weight: 1 },
      ],
    });
    expect(
      await handler.prepare({
        action: "add_transfer",
        arguments: { from: "requester", to: `<@${friendId}>`, amount: "80" },
      }),
    ).toMatchObject({ status: "awaiting_confirmation" });
    await click();
    expect(writes.at(-1)).toEqual({
      groupId: "test-group",
      from: "member-one",
      to: "member-two",
      amount: "80",
    });
    expect(
      await handler.prepare({
        ...draft,
        arguments: { ...draft.arguments, amount: "240" },
      }),
    ).toMatchObject({ status: "awaiting_confirmation" });
    expect(
      await configure({ action: "unbind", discord_user: friendId }),
    ).toEqual({
      status: "complete",
    });
    await click();
    expect(writes).toHaveLength(3);
    expect(
      await handler.prepare({
        action: "add_transfer",
        arguments: { from: "requester", to: "member-two", amount: "240" },
      }),
    ).toMatchObject({ status: "awaiting_confirmation" });
    await click();
    expect(writes.at(-1)).toEqual({
      groupId: "test-group",
      from: "member-one",
      to: "member-two",
      amount: "240",
    });
    expect(
      await configure({ action: "lookup", discord_user: friendId }),
    ).toEqual({ status: "not_found" });

    const suggestedExpense = {
      action: "add_expense" as const,
      arguments: {
        purpose: "西米露",
        amount: "1",
        paidBy: "requester",
        split: [{ memberId: `<@${friendId}>`, amount: "1" }],
      },
    };
    friendNames = { nick: "second member", global_name: "Connected account" };
    expect(await handler.prepare(suggestedExpense)).toMatchObject({
      status: "needs_clarification",
      discord_users: [`<@${friendId}>`],
    });
    friendNames = { nick: "second member" };
    expect(await handler.prepare(suggestedExpense)).toMatchObject({
      status: "awaiting_confirmation",
    });
    expect(preview).toContain(
      "用途：西米露\n金額：1 TWD\n付款人：First member",
    );
    expect(preview).toContain("分帳：Second member（建議對應）（1 TWD）");
    expect(preview).not.toContain("member-two");
    expect(preview).not.toContain(friendId);
    expect(writes).toHaveLength(4);
    await click();
    expect(writes.at(-1)).toEqual({
      groupId: "test-group",
      purpose: "西米露",
      amount: "1",
      paidBy: "member-one",
      split: [{ memberId: "member-two", amount: "1" }],
    });
    expect(
      await configure({ action: "lookup", discord_user: friendId }),
    ).toEqual({
      status: "not_found",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
