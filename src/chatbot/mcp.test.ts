import { mailContextDescription } from "./mail/google-mail";
import {
  discordContextFixtures,
  forwardedFilesFixture,
  contextFiles,
} from "../../contracts/test-fixtures/discord-context";
import { toChatbotMessage } from "./chatbot-context";
import { LINK_READING_INSTRUCTIONS } from "../../contracts/link-reading";
import { createFeatureAccess } from "../discord/feature-access";
import { calendarSettings } from "./calendar/calendar-settings";
import { afterEach, describe, expect, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
  budgetResolvedContext,
  handleChatbotMcpRequest,
  normalizeReminderEdit,
  normalizeReminderSchedule,
  registerChatbotMcpSession as registerBoundChatbotMcpSession,
} from "./mcp";

const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

test("normalizes reminder schedules before storage", () => {
  expect(
    normalizeReminderSchedule({
      content: "  stand up  ",
      cron: "  0   9  * * * ",
    }),
  ).toEqual({
    content: "stand up",
    cron: "0 9 * * *",
    timezone: "Asia/Taipei",
  });
  expect(
    normalizeReminderSchedule({
      content: "call home",
      runAt: "2026-07-26T09:00:00+08:00",
      timezone: "Asia/Taipei",
    }),
  ).toEqual({
    content: "call home",
    runAt: "2026-07-26T01:00:00.000Z",
    timezone: "Asia/Taipei",
  });
  expect(
    normalizeReminderSchedule({
      content: "check the oven",
      runAt: "2026-07-26T01:05:00Z",
    }),
  ).toEqual({
    content: "check the oven",
    runAt: "2026-07-26T01:05:00.000Z",
  });
});

test("normalizes reminder edits before storage", () => {
  expect(
    normalizeReminderEdit({
      reminderId: "123e4567-e89b-12d3-a456-426614174000",
      content: "  buy tickets  ",
      cron: "  0   9  * * * ",
    }),
  ).toEqual({
    reminderId: "123e4567-e89b-12d3-a456-426614174000",
    content: "buy tickets",
    cron: "0 9 * * *",
  });
  expect(
    normalizeReminderEdit({
      reminderId: "123e4567-e89b-12d3-a456-426614174000",
      cron: "0 9 * * *",
      timezone: " Asia/Tokyo ",
    }),
  ).toMatchObject({ timezone: "Asia/Tokyo" });
  expect(() =>
    normalizeReminderEdit({
      reminderId: "123e4567-e89b-12d3-a456-426614174000",
    }),
  ).toThrow("Provide content, runAt, or cron");
});

function startServer() {
  const server = Bun.serve({
    port: 0,
    fetch: handleChatbotMcpRequest,
  });
  servers.push(server);
  return `http://${server.hostname}:${server.port}`;
}

function handlers() {
  return {
    resolveContext: async ({ historyCount }: { historyCount: number }) => ({
      history: {
        status: "complete" as const,
        messages: [
          {
            id: `recent-${historyCount}`,
            author: "Daniel",
            timestamp: "2026-07-24T10:00:00.000Z",
            content: "recent context",
            attachments: [
              {
                id: "attachment-1",
                filename: "notes.txt",
                contentType: "text/plain",
                size: 42,
                url: "https://cdn.discordapp.com/private/notes.txt",
              },
            ],
          },
        ],
      },
      search: { status: "not_requested" as const, results: [] },
      members: { status: "not_requested" as const, results: [] },
      previousTrace: { status: "not_requested" as const },
    }),
  };
}

async function connect(token: string) {
  const client = new Client({
    name: "minisago-test",
    version: "1.0.0",
  });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${startServer()}/api/chatbot/mcp`),
    {
      requestInit: {
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  );
  await client.connect(transport);
  return client;
}

describe("MiniSago MCP server", () => {
  test("mirror_channel validates duration and is only offered to the owner", async () => {
    const destinations = [
      { channel: "general", server: "First" },
      { channel: "lobby", server: "Second" },
    ];
    const inputs: unknown[] = [];
    const bound = {
      ...handlers(),
      mirrorChannel: async (input: unknown) => {
        inputs.push(input);
        return { status: "started" };
      },
    };
    for (const requesterId of ["owner", "member"]) {
      const session = registerChatbotMcpSession(bound, {
        featureAccess: (feature) =>
          createFeatureAccess(feature, { requesterId, ownerId: "owner" }),
      });
      const client = await connect(session.token);
      expect(
        (await client.listTools()).tools.some(
          (t) => t.name === "mirror_channel",
        ),
      ).toBe(requesterId === "owner");
      expect(
        session.capabilities.some((c) => c.id === "channel_mirroring"),
      ).toBe(requesterId === "owner");
      const call = (minutes?: number) =>
        client.callTool({
          name: "mirror_channel",
          arguments: { action: "start", channel: "general", minutes },
        });
      expect((await call(61)).isError).toBe(true);
      const result = await call();
      if (requesterId === "owner")
        expect(result.structuredContent).toMatchObject({ status: "started" });
      await client.callTool({
        name: "mirror_channel",
        arguments: { action: "start", destinations },
      });
      await client.close();
      session.revoke();
    }
    expect(inputs).toEqual([
      { action: "start", channel: "general" },
      { action: "start", destinations },
    ]);
  });
  test("exposes command diagnostics and repair only to the owner and validates guild IDs", async () => {
    const calls: unknown[] = [];
    const discordCommands = {
      inspect: async (input: { guildId?: string }) => {
        calls.push(["inspect", input]);
        return { status: "partial", permissions: { status: "unavailable" } };
      },
      sync: async (input: { guildId?: string }) => {
        calls.push(["sync", input]);
        return { status: "synced" };
      },
    } as unknown as NonNullable<
      Parameters<typeof registerChatbotMcpSession>[0]["discordCommands"]
    >;
    const session = registerChatbotMcpSession({
      ...handlers(),
      discordCommands,
    });
    const client = await connect(session.token);
    expect(session.capabilities).toContainEqual(
      expect.objectContaining({
        id: "discord_commands",
        tools: ["inspect_discord_commands", "sync_discord_commands"],
      }),
    );
    const tools = (await client.listTools()).tools;
    expect(
      tools.find((tool) => tool.name === "inspect_discord_commands")
        ?.annotations?.readOnlyHint,
    ).toBe(true);
    expect(
      tools.find((tool) => tool.name === "sync_discord_commands")?.annotations
        ?.readOnlyHint,
    ).toBe(false);
    expect(
      (
        await client.callTool({
          name: "inspect_discord_commands",
          arguments: {},
        })
      ).structuredContent,
    ).toMatchObject({ status: "partial" });
    expect(
      (
        await client.callTool({
          name: "sync_discord_commands",
          arguments: { guildId: "123456789012345678" },
        })
      ).structuredContent,
    ).toMatchObject({ status: "synced" });
    expect(
      (
        await client.callTool({
          name: "sync_discord_commands",
          arguments: { guildId: "bad-id" },
        })
      ).isError,
    ).toBe(true);
    expect(calls).toEqual([
      ["inspect", {}],
      ["sync", { guildId: "123456789012345678" }],
    ]);
    await client.close();
    session.revoke();

    const memberSession = registerChatbotMcpSession(
      { ...handlers(), discordCommands },
      {
        featureAccess: (feature) =>
          createFeatureAccess(feature, {
            requesterId: "member",
            ownerId: "owner",
          }),
      },
    );
    const memberClient = await connect(memberSession.token);
    expect(
      memberSession.capabilities.some(
        (capability) => capability.id === "discord_commands",
      ),
    ).toBe(false);
    expect(
      (await memberClient.listTools()).tools.some(
        (tool) =>
          tool.name === "sync_discord_commands" ||
          tool.name === "inspect_discord_commands",
      ),
    ).toBe(false);
    for (const name of ["inspect_discord_commands", "sync_discord_commands"]) {
      expect(
        (await memberClient.callTool({ name, arguments: {} })).isError,
      ).toBe(true);
    }
    expect(calls).toHaveLength(2);
    await memberClient.close();
    memberSession.revoke();
  });

  test("command tools recheck owner access and suppress raw Discord error bodies", async () => {
    let allowed = true;
    let calls = 0;
    const session = registerChatbotMcpSession(
      {
        ...handlers(),
        discordCommands: {
          inspect: async () => {
            throw new Error("403 secret response body");
          },
          sync: async () => {
            calls++;
            return { status: "synced" };
          },
        } as unknown as NonNullable<
          Parameters<typeof registerChatbotMcpSession>[0]["discordCommands"]
        >,
      },
      {
        featureAccess: () => ({
          available: () => true,
          allowed: async () => allowed,
        }),
      },
    );
    const client = await connect(session.token);
    const failed = await client.callTool({
      name: "inspect_discord_commands",
      arguments: {},
    });
    expect(failed.structuredContent).toMatchObject({ status: "unavailable" });
    expect(JSON.stringify(failed)).not.toContain("secret response body");
    allowed = false;
    expect(
      (await client.callTool({ name: "sync_discord_commands", arguments: {} }))
        .structuredContent,
    ).toMatchObject({ status: "forbidden" });
    expect(calls).toBe(0);
    await client.close();
    session.revoke();
  });

  test("exposes member notifications only in sessions with a bound handler", async () => {
    const calls: unknown[] = [];
    const session = registerChatbotMcpSession({
      ...handlers(),
      mentionMembers: async (input) => {
        calls.push(input);
        return {
          status: "complete",
          messageIds: ["message-1"],
          memberIds: ["123456789012345678"],
          unresolvedQueries: [],
        };
      },
    });
    const client = await connect(session.token);
    expect(session.capabilities).toContainEqual(
      expect.objectContaining({
        id: "member_mentions",
        tools: ["mention_members"],
      }),
    );
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
      "mention_members",
    );
    const queries = Array.from(
      { length: 125 },
      (_, index) => `Member ${index}`,
    );
    expect(
      (
        await client.callTool({
          name: "mention_members",
          arguments: { queries },
        })
      ).structuredContent,
    ).toMatchObject({ status: "complete", memberIds: ["123456789012345678"] });
    expect(calls).toEqual([{ queries }]);
    expect(session.snapshot().actions).toEqual([
      { name: "mention_members", outcome: "confirmed" },
    ]);
    expect(
      (
        await client.callTool({
          name: "mention_members",
          arguments: { queries: [] },
        })
      ).isError,
    ).toBe(true);
    expect(calls).toHaveLength(1);
    await client.close();
    session.revoke();
  });

  test("lets the owner inspect and change persisted feature coverage", async () => {
    const configured: unknown[] = [];
    const policy = {
      defaultEnabled: false,
      rules: [],
    };
    const session = registerChatbotMcpSession({
      ...handlers(),
      listFeatureAvailability: () => ({
        version: 1 as const,
        features: {
          chatbot: policy,
          automatic_followups: policy,
          ambient_reactions: policy,
          trip_planner: policy,
          ccxp_meetings: policy,
          settle_up_mcp: policy,
          mail: policy,
          split: policy,
          calendar: policy,
          drive: policy,
        },
      }),
      configureFeatureAvailability: async (input) => {
        configured.push(input);
        return {
          defaultEnabled: false,
          rules: [
            {
              scope: input.scope,
              targetId: input.targetId,
              enabled: input.action === "enable",
            },
          ],
        };
      },
    });
    const client = await connect(session.token);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain(
      "configure_feature_availability",
    );
    const listed = await client.callTool({
      name: "list_feature_availability",
      arguments: {},
    });
    expect(listed.structuredContent).toMatchObject({
      definitions: {
        automatic_followups: {
          access: "registered",
          scopes: ["guild"],
          dm: "none",
          voice: false,
          ownerBypass: false,
          allowDefaultEnabled: false,
        },
        drive: { access: "registered", scopes: ["guild"] },
        mail: {
          access: "registered",
          scopes: ["guild", "channel"],
          dm: "owner",
          voice: false,
        },
        feature_availability: { access: "owner" },
        reminders: { access: "request" },
      },
    });
    const result = await client.callTool({
      name: "configure_feature_availability",
      arguments: {
        feature: "trip_planner",
        scope: "channel",
        targetId: "1517766866964316201",
        action: "enable",
      },
    });

    expect(configured).toEqual([
      {
        feature: "trip_planner",
        scope: "channel",
        targetId: "1517766866964316201",
        action: "enable",
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      status: "complete",
      feature: "trip_planner",
    });

    const registered = await client.callTool({
      name: "configure_feature_availability",
      arguments: {
        feature: "ccxp_meetings",
        scope: "guild",
        targetId: "1000249491494019092",
        action: "enable",
      },
    });
    expect(configured.at(-1)).toEqual({
      feature: "ccxp_meetings",
      scope: "guild",
      targetId: "1000249491494019092",
      action: "enable",
    });
    expect(registered.structuredContent).toMatchObject({
      status: "complete",
      feature: "ccxp_meetings",
    });

    const filtered = await client.callTool({
      name: "configure_feature_availability",
      arguments: {
        feature: "calendar",
        scope: "guild",
        targetId: "1394943277836402779",
        action: "enable",
        allowRoleIds: ["1394944058534920213"],
        denyRoleIds: [],
      },
    });
    expect(filtered.structuredContent).toMatchObject({
      status: "complete",
      feature: "calendar",
    });
    expect(configured.at(-1)).toMatchObject({
      allowRoleIds: ["1394944058534920213"],
      denyRoleIds: [],
    });
    const invalid = await client.callTool({
      name: "configure_feature_availability",
      arguments: {
        feature: "calendar",
        scope: "guild",
        targetId: "1394943277836402779",
        action: "enable",
        allowRoleIds: ["bad-role"],
      },
    });
    expect(invalid.isError).toBe(true);
    expect(configured).toHaveLength(3);
    await client.close();
    session.revoke();
  });

  test("members cannot discover or invoke either managed service tool", async () => {
    let invoked = false;
    const denied = (): never => {
      invoked = true;
      throw new Error("unexpected invocation");
    };
    const session = registerChatbotMcpSession(
      {
        ...handlers(),
        managedServices: {
          listChannels: denied,
          read: denied,
          configure: denied,
        },
      },
      {
        featureAccess: (feature) =>
          createFeatureAccess(feature, {
            requesterId: "member",
            ownerId: "owner",
            guildId: "123456789012345678",
          }),
      },
    );
    const client = await connect(session.token);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(session.capabilities.some((c) => c.id === "managed_services")).toBe(
      false,
    );
    for (const name of [
      "list_guild_channels",
      "read_managed_services",
      "configure_managed_service",
    ]) {
      expect(names).not.toContain(name);
      expect(
        (
          await client.callTool({
            name,
            arguments:
              name === "list_guild_channels"
                ? { guild: "Example" }
                : name === "read_managed_services"
                  ? { include: ["history"] }
                  : { service: "gamer_forum", action: "run_now" },
          })
        ).isError,
      ).toBe(true);
    }
    expect(invoked).toBe(false);
    await client.close();
    session.revoke();
  });

  test("lists and changes background service destinations", async () => {
    const configured: unknown[] = [];
    const listing = {
      services: [
        {
          id: "gamer_forum" as const,
          name: "Gamer forum reposts",
          destinations: [
            {
              guildId: "1282936453134815275",
              channelId: "1518127531968958558",
              channelMention: "<#1518127531968958558>",
              jumpUrl:
                "https://discord.com/channels/1282936453134815275/1518127531968958558",
            },
          ],
        },
      ],
    };
    const session = registerChatbotMcpSession({
      ...handlers(),
      managedServices: {
        listChannels: async ({ guild, channel }) => ({
          status: "complete" as const,
          guildName: guild,
          guildId: "1282936453134815275",
          channels: [
            {
              channelId: "1517766866964316201",
              name: channel!,
              kind: "text",
              canSend: true,
              canManageWebhooks: true,
              jumpUrl:
                "https://discord.com/channels/1282936453134815275/1517766866964316201",
            },
          ],
          total: 1,
          nextOffset: null,
        }),
        read: () => listing,
        configure: async (input) => {
          configured.push(input);
          return { service: input.service, action: "subscribe" as const };
        },
      },
    });
    const client = await connect(session.token);

    const found = await client.callTool({
      name: "list_guild_channels",
      arguments: { guild: "Example", channel: "fx-sago-lab" },
    });
    expect(found.structuredContent).toMatchObject({
      status: "complete",
      guildName: "Example",
      channels: [{ channelId: "1517766866964316201", name: "fx-sago-lab" }],
    });
    expect(configured).toEqual([]);
    const listed = await client.callTool({
      name: "read_managed_services",
      arguments: {},
    });
    expect(listed.structuredContent).toMatchObject({
      status: "complete",
      services: [
        {
          id: "gamer_forum",
          destinations: [{ channelMention: "<#1518127531968958558>" }],
        },
      ],
    });

    await client.callTool({
      name: "configure_managed_service",
      arguments: {
        service: "gamer_forum",
        action: "subscribe",
        channelId: "1517766866964316201",
      },
    });
    await client.callTool({
      name: "configure_managed_service",
      arguments: {
        service: "fx_lab",
        action: "subscribe",
        channelId: "1517766866964316201",
        acknowledgeCrossServerVisibility: true,
      },
    });
    expect(configured).toEqual([
      {
        service: "gamer_forum",
        action: "subscribe",
        channelId: "1517766866964316201",
      },
      {
        service: "fx_lab",
        action: "subscribe",
        channelId: "1517766866964316201",
        acknowledgeCrossServerVisibility: true,
      },
    ]);

    await client.close();
    session.revoke();
  });

  test("budgets resolved history and search with explicit omissions", () => {
    const messages = Array.from({ length: 30 }, (_, index) => ({
      id: String(index),
      author: "Member",
      timestamp: "2026-08-02T00:00:00.000Z",
      content: `${index}:${"x".repeat(4_000)}`,
      attachments: [],
    }));
    const result = budgetResolvedContext({
      history: { status: "complete", messages },
      search: { status: "complete", results: messages },
      members: { status: "not_requested", results: [] },
      previousTrace: { status: "not_requested" },
    });

    expect(JSON.stringify(result).length).toBeLessThan(50_000);
    expect(result.contextOmissions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          section: "resolved_history",
          reason: "section_budget",
        }),
        expect.objectContaining({
          section: "resolved_search",
          reason: "section_budget",
        }),
        expect.objectContaining({
          section: "message_content",
          messageId: "29",
          reason: "item_limit",
          omittedCharacters: 3,
        }),
      ]),
    );
    expect(result.history.messages.at(-1)?.id).toBe("29");
  });

  test("requires an active bearer-bound chatbot session", async () => {
    const response = await fetch(`${startServer()}/api/chatbot/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer invalid",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("exposes bounded tools and strips Discord CDN URLs", async () => {
    const session = registerChatbotMcpSession(handlers());
    const client = await connect(session.token);
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "resolve_context",
      "inspect_models",
    ]);

    const result = await client.callTool({
      name: "resolve_context",
      arguments: { historyCount: 40 },
    });
    expect(result.structuredContent).toMatchObject({
      history: { status: "complete", messages: [{ id: "recent-40" }] },
    });
    expect(JSON.stringify(result)).not.toContain("cdn.discordapp.com");

    await client.close();
    session.revoke();
  });

  test("preserves shared Discord context fixtures in retrieved history and search", async () => {
    const messages = [
      ...discordContextFixtures.map((f) => toChatbotMessage(f.message)),
      toChatbotMessage(forwardedFilesFixture),
    ];
    const session = registerChatbotMcpSession({
      ...handlers(),
      resolveContext: async () => ({
        history: { status: "complete", messages },
        search: { status: "complete", results: messages },
        members: { status: "not_requested", results: [] },
        previousTrace: { status: "not_requested" },
      }),
    });
    const client = await connect(session.token);
    try {
      const result = await client.callTool({
        name: "resolve_context",
        arguments: { historyCount: 40 },
      });
      const payload = JSON.stringify(result.structuredContent);
      for (const fixture of discordContextFixtures)
        for (const marker of fixture.markers) expect(payload).toContain(marker);
      for (const file of contextFiles) expect(payload).toContain(file.filename);
      expect(payload).not.toContain("cdn.discordapp.com");
    } finally {
      await client.close();
      session.revoke();
    }
  });

  test("returns composable member avatar media references", async () => {
    const session = registerChatbotMcpSession({
      ...handlers(),
      resolveContext: async () => ({
        history: { status: "complete" as const, messages: [] },
        search: { status: "not_requested" as const, results: [] },
        members: {
          status: "complete" as const,
          results: [
            {
              query: "Daniel",
              id: "123456789012345678",
              mention: "<@123456789012345678>",
              names: ["Daniel"],
              avatar: {
                mediaId: "avatar-1",
                filename: "Daniel-avatar.png",
                contentType: "image/png",
              },
            },
          ],
        },
        previousTrace: { status: "not_requested" as const },
      }),
    });
    const client = await connect(session.token);

    const result = await client.callTool({
      name: "resolve_context",
      arguments: { memberQueries: ["Daniel"] },
    });

    expect(result.structuredContent).toMatchObject({
      members: {
        status: "complete",
        results: [
          {
            query: "Daniel",
            id: "123456789012345678",
            mention: "<@123456789012345678>",
            avatar: {
              mediaId: "avatar-1",
              filename: "Daniel-avatar.png",
            },
          },
        ],
      },
    });

    await client.close();
    session.revoke();
  });

  test("validates context tool arguments", async () => {
    const session = registerChatbotMcpSession(handlers());
    const client = await connect(session.token);

    const invalid = await client.callTool({
      name: "resolve_context",
      arguments: { historyCount: 101 },
    });
    expect(invalid.isError).toBe(true);

    await client.close();
    session.revoke();
  });

  test("exposes a request-bound channel quiet action", async () => {
    const pauses: Array<number | undefined> = [];
    const session = registerChatbotMcpSession({
      ...handlers(),
      pauseChannelActivity: (durationMinutes?: number) => {
        pauses.push(durationMinutes);
        return {
          pausedUntil: "2026-08-11T04:30:00.000Z",
          durationMinutes: durationMinutes ?? 10,
        };
      },
    });
    const client = await connect(session.token);

    const result = await client.callTool({
      name: "pause_channel_activity",
      arguments: { durationMinutes: 30 },
    });

    expect(pauses).toEqual([30]);
    expect(result.structuredContent).toEqual({
      status: "complete",
      pausedUntil: "2026-08-11T04:30:00.000Z",
      durationMinutes: 30,
      currentReply: "suppressed",
    });

    await client.close();
    session.revoke();
  });

  test("hides guild tools when no guild-scoped handlers exist", async () => {
    const baseHandlers = handlers();
    const session = registerChatbotMcpSession({
      resolveContext: baseHandlers.resolveContext,
    });
    const client = await connect(session.token);
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "resolve_context",
      "inspect_models",
    ]);

    await client.close();
    session.revoke();
  });

  test("exposes host-bound trip read and edit tools", async () => {
    const edits: unknown[] = [];
    const session = registerChatbotMcpSession({
      ...handlers(),
      readTripPlan: async (input) => ({ status: "complete", input }),
      editTripPlan: async (input) => {
        edits.push(input);
        return { status: "complete", action: input.action };
      },
    });
    const client = await connect(session.token);
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toContain("read_trip_plan");
    expect(tools.tools.map((tool) => tool.name)).toContain("edit_trip_plan");
    expect(
      tools.tools.find((tool) => tool.name === "edit_trip_plan")?.inputSchema,
    ).toMatchObject({
      properties: {
        kind: {
          enum: [
            "arrival",
            "departure",
            "stay",
            "place",
            "food",
            "transit",
            "concert",
            "friend",
            "open",
          ],
        },
      },
    });
    expect(
      tools.tools.find((tool) => tool.name === "read_trip_plan")?.description,
    ).toContain("all complete variants");
    const read = await client.callTool({
      name: "read_trip_plan",
      arguments: { date: "2026-11-01" },
    });
    expect(read.structuredContent).toMatchObject({
      status: "complete",
      input: { date: "2026-11-01" },
    });
    await client.callTool({
      name: "edit_trip_plan",
      arguments: {
        action: "update_day",
        planId: "balanced",
        date: "2026-11-01",
        summary: "Updated",
      },
    });
    expect(edits).toEqual([
      {
        action: "update_day",
        planId: "balanced",
        date: "2026-11-01",
        summary: "Updated",
      },
    ]);

    await client.close();
    session.revoke();
  });

  test("returns the request capability catalog with the session", () => {
    const session = registerChatbotMcpSession({
      ...handlers(),
      supplementalCapabilities: [
        {
          id: "repository_work",
          category: "development",
          availability: "conditional",
          description: "Work in a configured repository for the owner.",
          condition: "The owner must make an explicit repository request.",
        },
      ],
      sendChannelMessage: async () => ({
        id: "message-1",
        channelId: "channel-1",
        guildId: "guild-1",
        jumpUrl: "https://discord.com/channels/guild-1/channel-1/message-1",
      }),
    });

    expect(session.capabilities).toMatchObject([
      {
        id: "repository_work",
        availability: "conditional",
      },
      {
        id: "discord_context",
        tools: ["resolve_context", "inspect_models"],
      },
      {
        id: "channel_messaging",
        tools: ["send_channel_message"],
      },
    ]);
    expect(JSON.stringify(session.capabilities)).not.toContain(
      "custom_expressions",
    );
    session.revoke();
  });

  test("exposes proactive server memory without a caller-controlled guild", async () => {
    const mutations: unknown[] = [];
    const session = registerChatbotMcpSession({
      ...handlers(),
      manageServerMemory: async (input) => {
        mutations.push(input);
        return {
          revision: 1,
          action: input.action,
          entryId: "entryId" in input ? input.entryId : "mem_012345abcdef",
        };
      },
    });
    const client = await connect(session.token);
    const tool = (await client.listTools()).tools.find(
      ({ name }) => name === "manage_server_memory",
    );

    expect(tool?.inputSchema).not.toHaveProperty("properties.guildId");
    expect(tool?.description).toContain("host binds the guild");
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    const invalid = await client.callTool({
      name: "manage_server_memory",
      arguments: { action: "remove" },
    });
    expect(invalid.structuredContent).toMatchObject({ status: "invalid" });

    const result = await client.callTool({
      name: "manage_server_memory",
      arguments: { action: "add", content: "允通常是允成" },
    });
    expect(result.structuredContent).toEqual({
      status: "complete",
      revision: 1,
      action: "add",
      entryId: "mem_012345abcdef",
    });
    expect(mutations).toEqual([{ action: "add", content: "允通常是允成" }]);

    expect(session.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "server_memory",
          description: expect.stringContaining("when a member teaches you"),
        }),
      ]),
    );

    await client.close();
    session.revoke();
  });

  test("exposes the host-bound guild expression suite", async () => {
    const additions: unknown[] = [];
    const renames: unknown[] = [];
    const deletions: unknown[] = [];
    const session = registerChatbotMcpSession({
      ...handlers(),
      listGuildStickers: async (guild) => ({
        guild: {
          id: "987654321098765432",
          name: guild ?? "Target",
          canCreateExpressions: true,
          canManageExpressions: true,
        },
        stickers: [
          {
            id: "234567890123456789",
            name: "WHAT",
            description: "",
            tags: "❓",
            formatType: 1,
            available: true,
          },
        ],
      }),
      deleteGuildSticker: async (input) => {
        deletions.push(input);
        if (input.sticker === "missing")
          throw new Error("No guild sticker matched missing.");
        return {
          kind: "sticker",
          id: "234567890123456789",
          name: "WHAT",
          guild: {
            id: "987654321098765432",
            name: input.guild ?? "Target",
            canCreateExpressions: true,
            canManageExpressions: true,
          },
        };
      },
      listSharedGuilds: async () => [
        {
          id: "987654321098765432",
          name: "Target",
          canCreateExpressions: true,
          canManageExpressions: true,
          current: true,
        },
      ],
      listGuildEmojis: async (guild) => ({
        guild: {
          id: "123456789012345678",
          name: guild,
          canCreateExpressions: false,
          canManageExpressions: false,
        },
        emojis: [
          {
            id: "234567890123456789",
            name: "wave",
            animated: false,
            available: true,
          },
        ],
      }),
      addGuildExpression: async (input) => {
        additions.push(input);
        return {
          kind: input.kind ?? "emoji",
          id: "876543210987654321",
          name: input.name ?? "wave",
          animated: false,
          sourceGuild: {
            id: "123456789012345678",
            name: "Source",
            canCreateExpressions: false,
            canManageExpressions: false,
          },
          guild: {
            id: "987654321098765432",
            name: "Target",
            canCreateExpressions: true,
            canManageExpressions: true,
          },
        };
      },
      renameGuildEmoji: async (input) => {
        renames.push(input);
        return {
          kind: "emoji",
          id: "234567890123456789",
          name: input.name,
          animated: false,
          guild: {
            id: "987654321098765432",
            name: input.guild ?? "Target",
            canCreateExpressions: true,
            canManageExpressions: true,
          },
        };
      },
    });
    const client = await connect(session.token);
    const tools = await client.listTools();

    expect(session.capabilities).toContainEqual(
      expect.objectContaining({
        id: "custom_expressions",
        tools: expect.arrayContaining([
          "list_guild_stickers",
          "delete_guild_sticker",
        ]),
      }),
    );
    expect(
      tools.tools.find((tool) => tool.name === "delete_guild_sticker")
        ?.annotations,
    ).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
    const stickers = await client.callTool({
      name: "list_guild_stickers",
      arguments: {},
    });
    expect(stickers.structuredContent).toMatchObject({
      status: "complete",
      stickers: [{ name: "WHAT" }],
    });
    const deleted = await client.callTool({
      name: "delete_guild_sticker",
      arguments: { guild: "Other shared guild", sticker: "234567890123456789" },
    });
    expect(deleted.structuredContent).toMatchObject({
      status: "complete",
      sticker: { name: "WHAT", guild: { name: "Other shared guild" } },
    });
    expect(deletions).toEqual([
      { guild: "Other shared guild", sticker: "234567890123456789" },
    ]);
    for (const args of [
      {},
      { sticker: " " },
      { sticker: "WHAT", guild: " " },
    ]) {
      expect(
        (
          await client.callTool({
            name: "delete_guild_sticker",
            arguments: args,
          })
        ).isError,
      ).toBe(true);
    }
    expect(deletions).toHaveLength(1);
    const failed = await client.callTool({
      name: "delete_guild_sticker",
      arguments: { sticker: "missing" },
    });
    expect(failed.structuredContent).toEqual({
      status: "invalid",
      error: "No guild sticker matched missing.",
    });

    expect(tools.tools.map((tool) => tool.name)).toContain(
      "list_shared_guilds",
    );
    expect(tools.tools.map((tool) => tool.name)).toContain("list_guild_emojis");
    expect(tools.tools.map((tool) => tool.name)).toContain(
      "add_guild_expression",
    );
    expect(tools.tools.map((tool) => tool.name)).toContain(
      "rename_guild_emoji",
    );

    const inventory = await client.callTool({
      name: "list_guild_emojis",
      arguments: { guild: "Source" },
    });
    expect(inventory.structuredContent).toMatchObject({
      status: "complete",
      guild: { name: "Source" },
      emojis: [{ name: "wave" }],
    });

    const result = await client.callTool({
      name: "add_guild_expression",
      arguments: {
        emoji: "<:wave:123456789012345678>",
        sourceGuild: "Source",
        destinationGuild: "Target",
        name: "hello",
      },
    });
    expect(result.structuredContent).toMatchObject({
      status: "complete",
      expression: { name: "hello", guild: { name: "Target" } },
    });
    expect(additions).toEqual([
      {
        kind: "emoji",
        emoji: "<:wave:123456789012345678>",
        sourceGuild: "Source",
        destinationGuild: "Target",
        name: "hello",
      },
    ]);

    await client.callTool({
      name: "add_guild_expression",
      arguments: { mediaId: "avatar-1", name: "fan" },
    });
    expect(additions.at(-1)).toEqual({
      kind: "emoji",
      mediaId: "avatar-1",
      name: "fan",
    });

    await client.callTool({
      name: "add_guild_expression",
      arguments: { name: "from_image" },
    });
    expect(additions.at(-1)).toEqual({ kind: "emoji", name: "from_image" });

    await client.callTool({
      name: "add_guild_expression",
      arguments: { kind: "sticker", name: "from_sticker", tags: "🎉" },
    });
    expect(additions.at(-1)).toEqual({
      kind: "sticker",
      name: "from_sticker",
      tags: "🎉",
    });

    const rename = await client.callTool({
      name: "rename_guild_emoji",
      arguments: {
        emoji: "fan_avatar",
        name: "FrierenSleep",
        guild: "Target",
      },
    });
    expect(rename.structuredContent).toMatchObject({
      status: "complete",
      emoji: { name: "FrierenSleep", guild: { name: "Target" } },
    });
    expect(renames).toEqual([
      {
        emoji: "fan_avatar",
        name: "FrierenSleep",
        guild: "Target",
      },
    ]);

    await client.close();
    session.revoke();
  });

  test("sticker tools recheck access and preserve listing failures", async () => {
    let allowed = true;
    let deletions = 0;
    const session = registerChatbotMcpSession(
      {
        ...handlers(),
        listGuildStickers: async () => {
          throw new Error("Discord unavailable");
        },
        deleteGuildSticker: async () => {
          deletions++;
          throw new Error("Discord 403 Missing Permissions");
        },
      },
      {
        featureAccess: () => ({
          available: () => true,
          allowed: async () => allowed,
        }),
      },
    );
    const client = await connect(session.token);
    try {
      const failed = await client.callTool({
        name: "list_guild_stickers",
        arguments: {},
      });
      expect(failed.structuredContent).toEqual({
        status: "invalid",
        error: "Discord unavailable",
      });
      const rejected = await client.callTool({
        name: "delete_guild_sticker",
        arguments: { sticker: "WHAT" },
      });
      expect(rejected.structuredContent).toEqual({
        status: "invalid",
        error: "Discord 403 Missing Permissions",
      });
      allowed = false;
      const forbidden = await client.callTool({
        name: "delete_guild_sticker",
        arguments: { sticker: "WHAT" },
      });
      expect(forbidden.structuredContent).toEqual({ status: "forbidden" });
      expect(deletions).toBe(1);
    } finally {
      await client.close();
      session.revoke();
    }
  });

  test("exposes host-bound voice channel actions", async () => {
    let joined = 0;
    let left = 0;
    const session = registerChatbotMcpSession({
      ...handlers(),
      joinVoiceChannel: () => {
        joined += 1;
        return { status: "joined" as const, channelId: "voice-1" };
      },
      leaveVoiceChannel: () => {
        left += 1;
        return { status: "left" as const };
      },
    });
    const client = await connect(session.token);
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toContain(
      "join_voice_channel",
    );
    expect(tools.tools.map((tool) => tool.name)).toContain(
      "leave_voice_channel",
    );

    const joinResult = await client.callTool({
      name: "join_voice_channel",
      arguments: {},
    });
    expect(joinResult.structuredContent).toEqual({
      status: "complete",
      action: "joined",
      channelId: "voice-1",
    });

    const leaveResult = await client.callTool({
      name: "leave_voice_channel",
      arguments: {},
    });
    expect(leaveResult.structuredContent).toEqual({
      status: "complete",
      action: "left",
    });
    expect({ joined, left }).toEqual({ joined: 1, left: 1 });

    await client.close();
    session.revoke();
  });

  test("exposes the owner-bound channel messaging action", async () => {
    const sent: unknown[] = [];
    const session = registerChatbotMcpSession({
      ...handlers(),
      sendChannelMessage: async (input) => {
        sent.push(input);
        return {
          id: "234567890123456789",
          channelId: "123456789012345678",
          channelName: "general",
          guildId: "987654321098765432",
          guildName: "Sago Club",
          jumpUrl:
            "https://discord.com/channels/987654321098765432/123456789012345678/234567890123456789",
        };
      },
    });
    const client = await connect(session.token);

    const result = await client.callTool({
      name: "send_channel_message",
      arguments: {
        server: "Sago Club",
        channel: "general",
        content: "hello club",
      },
    });

    expect(sent).toEqual([
      {
        server: "Sago Club",
        channel: "general",
        content: "hello club",
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      status: "complete",
      message: {
        id: "234567890123456789",
        channelName: "general",
      },
    });

    await client.close();
    session.revoke();
  });

  test("creates, lists, edits, and cancels channel reminders", async () => {
    const created: unknown[] = [];
    const edited: unknown[] = [];
    const cancelled: string[] = [];
    const session = registerChatbotMcpSession({
      ...handlers(),
      createReminder: async (input) => {
        created.push(input);
        return {
          id: "123e4567-e89b-12d3-a456-426614174000",
          content: input.content,
          nextRunAt: "2026-07-26T01:00:00.000Z",
          ...(input.cron ? { cron: input.cron } : {}),
          ...(input.timezone ? { timezone: input.timezone } : {}),
        };
      },
      listReminders: async () => [
        {
          id: "123e4567-e89b-12d3-a456-426614174000",
          content: "stand up",
          nextRunAt: "2026-07-26T01:00:00.000Z",
          skipIfImagePosted: { threadId: "789", userId: "123" },
        },
      ],
      editReminder: async (input) => {
        edited.push(input);
        return {
          id: input.reminderId,
          content: input.content ?? "stand up",
          nextRunAt: input.runAt ?? "2026-07-26T01:00:00.000Z",
          ...(input.cron ? { cron: input.cron } : {}),
          ...(input.timezone ? { timezone: input.timezone } : {}),
        };
      },
      cancelReminder: async (reminderId) => {
        cancelled.push(reminderId);
        return true;
      },
    });
    const client = await connect(session.token);
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "create_reminder",
        "list_reminders",
        "edit_reminder",
        "cancel_reminder",
      ]),
    );
    expect(
      tools.tools.find((tool) => tool.name === "create_reminder")?.description,
    ).toContain("edit_reminder");
    expect(
      tools.tools.find((tool) => tool.name === "create_reminder")?.description,
    ).toContain("cancel_reminder");
    const invalid = await client.callTool({
      name: "create_reminder",
      arguments: {
        content: "stand up",
        runAt: "2026-07-26T01:00:00Z",
        cron: "0 9 * * *",
      },
    });
    expect(invalid.structuredContent).toMatchObject({ status: "invalid" });
    expect(created).toHaveLength(0);

    const defaultTimezone = await client.callTool({
      name: "create_reminder",
      arguments: {
        content: "stand up",
        cron: "0 9 * * *",
      },
    });
    expect(defaultTimezone.structuredContent).toMatchObject({
      status: "complete",
      reminder: {
        timezone: "Asia/Taipei",
      },
    });
    expect(created).toHaveLength(1);

    const createResult = await client.callTool({
      name: "create_reminder",
      arguments: {
        content: "stand up",
        cron: "0 9 * * *",
        timezone: "Asia/Taipei",
      },
    });
    expect(createResult.structuredContent).toMatchObject({
      status: "complete",
      reminder: {
        id: "123e4567-e89b-12d3-a456-426614174000",
        cron: "0 9 * * *",
      },
    });
    expect(created).toHaveLength(2);

    const listResult = await client.callTool({
      name: "list_reminders",
      arguments: {},
    });
    expect(listResult.structuredContent).toMatchObject({
      status: "complete",
      reminders: [
        {
          content: "stand up",
          skipIfImagePosted: { threadId: "789", userId: "123" },
        },
      ],
    });

    const editResult = await client.callTool({
      name: "edit_reminder",
      arguments: {
        reminderId: "123e4567-e89b-12d3-a456-426614174000",
        runAt: "2026-07-27T09:00:00+09:00",
        timezone: "Asia/Tokyo",
      },
    });
    expect(editResult.structuredContent).toMatchObject({
      status: "complete",
      reminder: {
        id: "123e4567-e89b-12d3-a456-426614174000",
        nextRunAt: "2026-07-27T00:00:00.000Z",
      },
    });
    expect(edited).toEqual([
      {
        reminderId: "123e4567-e89b-12d3-a456-426614174000",
        runAt: "2026-07-27T00:00:00.000Z",
        timezone: "Asia/Tokyo",
      },
    ]);

    await client.callTool({
      name: "edit_reminder",
      arguments: {
        reminderId: "123e4567-e89b-12d3-a456-426614174000",
        cron: "  0  10 * * * ",
      },
    });
    expect(edited[1]).toEqual({
      reminderId: "123e4567-e89b-12d3-a456-426614174000",
      cron: "0 10 * * *",
    });

    await client.callTool({
      name: "cancel_reminder",
      arguments: { reminderId: "123e4567-e89b-12d3-a456-426614174000" },
    });
    expect(cancelled).toEqual(["123e4567-e89b-12d3-a456-426614174000"]);

    await client.close();
    session.revoke();
  });
});

test("calendar tools are conditional and preserve strict calendar schemas through MCP", async () => {
  const absent = await connect(registerChatbotMcpSession(handlers()).token);
  expect(
    (await absent.listTools()).tools.some((tool) =>
      tool.name.includes("calendar"),
    ),
  ).toBe(false);
  const calls: unknown[] = [];
  const session = registerChatbotMcpSession({
    ...handlers(),
    calendar: {
      config: calendarSettings({
        DISCORD_CALENDAR_ID: "events_test@group.calendar.google.com",
      })!,
      call: async (name, input) => {
        calls.push({ name, input });
        return { status: "complete" };
      },
    },
  });
  const client = await connect(session.token);
  const listing = await client.listTools();
  expect(
    listing.tools.filter((tool) => tool.name.includes("calendar")),
  ).toHaveLength(5);
  await client.callTool({
    name: "get_calendar_event",
    arguments: { eventId: "event1" },
  });
  expect(calls).toEqual([
    { name: "get_calendar_event", input: { eventId: "event1" } },
  ]);
  const bad = await client.callTool({
    name: "get_calendar_event",
    arguments: { eventId: "event1", calendarId: "foreign" },
  });
  expect(bad.isError).toBe(true);
  expect(calls).toHaveLength(1);
  await client.close();
  await absent.close();
});

test("exposes the fallback link reader for public websites and social posts", async () => {
  const calls: unknown[] = [];
  const session = registerChatbotMcpSession({
    ...handlers(),
    readLink: async (input) => {
      calls.push(input);
      return { status: "complete", url: input.url, content: "Post excerpt" };
    },
  });
  const client = await connect(session.token);
  expect(client.getInstructions()).toContain(LINK_READING_INSTRUCTIONS);
  expect(
    (await client.listTools()).tools.find((tool) => tool.name === "read_link")
      ?.description,
  ).toContain("when native web browsing is unavailable or incomplete");
  expect(
    session.capabilities.find((capability) => capability.id === "link_read")
      ?.tools,
  ).toEqual(["read_link"]);
  expect(
    (await client.listTools()).tools.some(
      (tool) => tool.name === "read_threads_post",
    ),
  ).toBe(false);
  const url = "https://example.com/article";
  expect(
    (await client.callTool({ name: "read_link", arguments: { url } }))
      .structuredContent,
  ).toMatchObject({ status: "complete", url });
  expect(
    (
      await client.callTool({
        name: "read_link",
        arguments: { url: "x".repeat(2049) },
      })
    ).isError,
  ).toBe(true);
  expect(calls).toEqual([{ url }]);
  await client.close();
  session.revoke();
});

test("exposes on-demand Threads search and validates extra keywords", async () => {
  const calls: unknown[] = [];
  const session = registerChatbotMcpSession({
    ...handlers(),
    searchThreads: async (input) => {
      calls.push(input);
      return { status: "complete", posts: [] };
    },
  });
  const client = await connect(session.token);
  const tool = (await client.listTools()).tools.find(
    (tool) => tool.name === "search_threads",
  );
  expect(tool?.description).toContain("only for explicit search requests");
  expect(tool?.description).toContain("海巡脆");
  expect(
    session.capabilities.find(
      (capability) => capability.id === "threads_search",
    )?.description,
  ).toContain("海巡脆");
  expect(calls).toHaveLength(0);
  await client.callTool({ name: "search_threads", arguments: {} });
  await client.callTool({
    name: "search_threads",
    arguments: { additionalKeywords: ["校慶"] },
  });
  expect(calls).toEqual([{}, { additionalKeywords: ["校慶"] }]);
  const invalid = await client.callTool({
    name: "search_threads",
    arguments: { additionalKeywords: Array(11).fill("x") },
  });
  expect(invalid.isError).toBe(true);
  expect(calls).toHaveLength(2);
  await client.close();
  session.revoke();
});

test("Mail tools are conditional, read-only, and preserve strict schemas through MCP", async () => {
  const absentSession = registerChatbotMcpSession(handlers());
  const absent = await connect(absentSession.token);
  expect(
    (await absent.listTools()).tools.some(
      (tool) => tool.name === "search_mail",
    ),
  ).toBe(false);
  expect(absentSession.capabilities.some((item) => item.id === "mail")).toBe(
    false,
  );
  const calls: unknown[] = [];
  const session = registerChatbotMcpSession({
    ...handlers(),
    mail: {
      call: async (name, input) => {
        calls.push({ name, input });
        return { status: "complete" };
      },
    },
  });
  expect(
    session.capabilities.find((item) => item.id === "mail")?.tools,
  ).toEqual(["list_mail_accounts", "search_mail", "read_mail"]);
  const client = await connect(session.token);
  const tools = (await client.listTools()).tools.filter(
    (tool) => tool.name.endsWith("_mail") || tool.name === "list_mail_accounts",
  );
  expect(tools).toHaveLength(3);
  expect(client.getInstructions()?.split(mailContextDescription)).toHaveLength(
    2,
  );
  for (const tool of tools)
    expect(tool.description).not.toContain(mailContextDescription);
  for (const tool of tools)
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
  await client.callTool({
    name: "search_mail",
    arguments: { account: "all", query: "in:inbox" },
  });
  expect(calls).toHaveLength(1);
  expect(
    (
      await client.callTool({
        name: "read_mail",
        arguments: {
          account: "nthusc@gapp.nthu.edu.tw",
          messageId: "abcdef123456",
          requesterId: "other",
        },
      })
    ).isError,
  ).toBe(true);
  expect(calls).toHaveLength(1);
  await client.close();
  await absent.close();
  session.revoke();
  absentSession.revoke();
});

test("T3 tool listings retain the mail restrictions without initialization", async () => {
  const session = registerChatbotMcpSession({
    ...handlers(),
    mail: { call: async () => ({ status: "complete" }) },
    continueInChat: async () => ({ status: "accepted" }),
  });
  const client = await connect(session.token);
  try {
    const tools = (await client.listTools()).tools;
    for (const name of ["list_mail_accounts", "search_mail", "read_mail"])
      expect(tools.find((t) => t.name === name)?.description).toContain(
        mailContextDescription,
      );
  } finally {
    await client.close();
    session.revoke();
  }
});

test("Drive tools are conditional, read-only, and preserve strict schemas through MCP", async () => {
  const emptySession = registerChatbotMcpSession(handlers());
  const absent = await connect(emptySession.token);
  expect(
    (await absent.listTools()).tools.some((t) => t.name.includes("drive")),
  ).toBe(false);
  const calls: unknown[] = [];
  const session = registerChatbotMcpSession({
    ...handlers(),
    drive: {
      call: async (name, input) => {
        calls.push({ name, input });
        return { status: "complete" };
      },
    },
  });
  expect(
    session.capabilities.find((c) => c.id === "nthusa_drive")?.tools,
  ).toHaveLength(4);
  const client = await connect(session.token);
  const tools = (await client.listTools()).tools;
  const contactTool = tools.find((t) => t.name === "lookup_calendar_contacts");
  expect(contactTool?.inputSchema.properties?.query).toEqual({
    type: "string",
    minLength: 2,
    maxLength: 80,
  });
  const invalidContact = await client.callTool({
    name: "lookup_calendar_contacts",
    arguments: { query: "!?" },
  });
  expect(invalidContact.isError).toBe(true);
  expect(calls).toHaveLength(0);
  const listing = tools.filter((t) => t.name.includes("drive"));
  expect(listing).toHaveLength(3);
  for (const tool of listing)
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
  await client.callTool({
    name: "read_drive_file",
    arguments: { fileId: "file_1" },
  });
  expect(calls).toHaveLength(1);
  const bad = await client.callTool({
    name: "read_drive_file",
    arguments: { fileId: "file_1", url: "https://evil.test" },
  });
  expect(bad.isError).toBe(true);
  expect(calls).toHaveLength(1);
  await client.close();
  await absent.close();
  session.revoke();
  emptySession.revoke();
});

test("CCXP tools are conditional and reject arbitrary URLs through MCP", async () => {
  const calls: unknown[] = [];
  const session = registerChatbotMcpSession({
    ...handlers(),
    ccxpMeetings: {
      call: async (name, input) => {
        calls.push({ name, input });
        return { status: "complete" };
      },
    },
  });
  expect(
    session.capabilities.find((c) => c.id === "ccxp_meetings")?.description,
  ).toContain("proactively");
  const client = await connect(session.token);
  const listing = (await client.listTools()).tools.filter((t) =>
    t.name.includes("ccxp"),
  );
  expect(listing).toHaveLength(2);
  for (const tool of listing)
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
  await client.callTool({
    name: "search_ccxp_meetings",
    arguments: { query: "宿舍 預算" },
  });
  expect(calls).toHaveLength(1);
  const bad = await client.callTool({
    name: "read_ccxp_meeting",
    arguments: { documentId: "a".repeat(32), url: "https://evil.test" },
  });
  expect(bad.isError).toBe(true);
  expect(calls).toHaveLength(1);
  await client.close();
  session.revoke();
  const absent = registerChatbotMcpSession(handlers());
  const other = await connect(absent.token);
  expect(
    (await other.listTools()).tools.some((t) => t.name.includes("ccxp")),
  ).toBe(false);
  await other.close();
  absent.revoke();
});

test("CCXP maintenance tools expose explicit queued/status actions separately from read-only retrieval", async () => {
  const calls: string[] = [];
  const session = registerChatbotMcpSession({
    ...handlers(),
    ccxpSync: {
      call: async (name) => {
        calls.push(name);
        return {
          status: name === "request_ccxp_sync" ? "queued" : "complete",
        };
      },
    },
  });
  expect(
    session.capabilities.find((c) => c.id === "ccxp_sync")?.description,
  ).toContain("explicitly");
  const client = await connect(session.token);
  const tools = (await client.listTools()).tools;
  expect(
    tools.find((t) => t.name === "request_ccxp_sync")?.annotations,
  ).toMatchObject({ readOnlyHint: false, idempotentHint: true });
  expect(
    tools.find((t) => t.name === "get_ccxp_sync_status")?.annotations
      ?.readOnlyHint,
  ).toBe(true);
  const request = await client.callTool({
    name: "request_ccxp_sync",
    arguments: {},
  });
  expect(JSON.stringify(request)).toContain("queued");
  await client.callTool({ name: "get_ccxp_sync_status", arguments: {} });
  const bad = await client.callTool({
    name: "request_ccxp_sync",
    arguments: { force: true, url: "https://evil.test" },
  });
  expect(bad.isError).toBe(true);
  expect(calls).toEqual(["request_ccxp_sync", "get_ccxp_sync_status"]);
  await client.close();
  session.revoke();
});

test("bound feature access hides owner tools even if a handler is accidentally supplied", async () => {
  let calls = 0;
  const session = registerChatbotMcpSession(
    {
      ...handlers(),
      sendChannelMessage: async () => {
        calls++;
        return {
          id: "never-sent",
          channelId: "1517766866964316201",
          guildId: "1394943277836402779",
          jumpUrl:
            "https://discord.com/channels/1394943277836402779/1517766866964316201/never-sent",
        };
      },
    },
    {
      featureAccess: (feature) =>
        createFeatureAccess(
          feature,
          { requesterId: "member", ownerId: "owner" },
          { isEnabled: () => false },
        ),
    },
  );
  expect(session.capabilities.some((c) => c.id === "channel_messaging")).toBe(
    false,
  );
  const client = await connect(session.token);
  expect(
    (await client.listTools()).tools.some(
      (t) => t.name === "send_channel_message",
    ),
  ).toBe(false);
  expect(
    (
      await client.callTool({
        name: "send_channel_message",
        arguments: { channelId: "1517766866964316201", content: "never send" },
      })
    ).isError,
  ).toBe(true);
  expect(calls).toBe(0);
  await client.close();
  session.revoke();
});

test("MCP common guard rechecks membership and suppresses a read revoked during execution", async () => {
  let registered = true,
    roles: readonly string[] = ["allowed"],
    calls = 0;
  const session = registerChatbotMcpSession(
    {
      ...handlers(),
      readTripPlan: async () => {
        calls++;
        registered = false;
        return { status: "complete", text: "private itinerary" };
      },
    },
    {
      featureAccess: (feature) =>
        createFeatureAccess(
          feature,
          {
            guildId: "1394943277836402779",
            roleIds: ["allowed"],
            resolveRoleIds: async () => roles,
          },
          {
            isEnabled: (_feature, context) =>
              registered && Boolean(context.roleIds?.includes("allowed")),
          },
        ),
    },
  );
  const client = await connect(session.token);
  roles = [];
  expect(
    (await client.callTool({ name: "read_trip_plan", arguments: {} }))
      .structuredContent,
  ).toEqual({ status: "forbidden" });
  expect(calls).toBe(0);
  roles = ["allowed"];
  expect(
    (await client.callTool({ name: "read_trip_plan", arguments: {} }))
      .structuredContent,
  ).toEqual({ status: "forbidden" });
  expect(calls).toBe(1);
  await client.close();
  session.revoke();
});

// These handlers are local fixtures; no real integration or Discord action is available.
function fixtureFeatureAccess() {
  return { available: () => true, allowed: async () => true };
}

function registerChatbotMcpSession(
  handlers: Parameters<typeof registerBoundChatbotMcpSession>[0],
  options: Partial<Parameters<typeof registerBoundChatbotMcpSession>[1]> = {},
) {
  return registerBoundChatbotMcpSession(handlers, {
    featureAccess: fixtureFeatureAccess,
    ...options,
  });
}

test("emoji media reads expose scoped IDs without a caller-controlled URL", async () => {
  const calls: unknown[] = [];
  const session = registerChatbotMcpSession({
    ...handlers(),
    readGuildEmoji: async (input) => {
      calls.push(input);
      return {
        mediaId: "emoji-source",
        filename: "wave.png",
        contentType: "image/png",
        animated: true,
      };
    },
  });
  const client = await connect(session.token);
  expect(
    (await client.listTools()).tools.some(
      (tool) => tool.name === "read_guild_emoji",
    ),
  ).toBe(true);
  const result = await client.callTool({
    name: "read_guild_emoji",
    arguments: { emoji: "wave", guild: "Shared" },
  });
  expect(result.structuredContent).toMatchObject({
    status: "complete",
    mediaId: "emoji-source",
    animated: true,
  });
  expect(calls).toEqual([{ emoji: "wave", guild: "Shared" }]);
  expect(
    (
      await client.callTool({
        name: "read_guild_emoji",
        arguments: { emoji: "" },
      })
    ).isError,
  ).toBe(true);
  await client.close();
  session.revoke();
});

test("development thread control is owner-bound and validates exact thread targets", async () => {
  let requesterId = "owner";
  const calls: Array<string | undefined> = [];
  const makeSession = (initialRequester = requesterId) =>
    registerChatbotMcpSession(
      {
        ...handlers(),
        inspectCodingModel: async (repository) => ({ repository }),
        endDeveloperThread: async (threadId) => {
          calls.push(threadId);
          return { status: "ended", threadId: threadId ?? "current-thread" };
        },
      },
      {
        featureAccess: (feature) => ({
          available: () =>
            createFeatureAccess(feature, {
              requesterId: initialRequester,
              ownerId: "owner",
            }).available(),
          allowed: () =>
            createFeatureAccess(feature, {
              requesterId,
              ownerId: "owner",
            }).allowed(),
        }),
      },
    );
  const session = makeSession();
  const client = await connect(session.token);
  expect(
    session.capabilities.some((c) => c.id === "developer_thread_control"),
  ).toBe(true);
  expect(
    (await client.listTools()).tools.some(
      (t) => t.name === "end_developer_thread",
    ),
  ).toBe(true);
  expect(
    (await client.listTools()).tools.find((t) => t.name === "inspect_models")
      ?.annotations?.readOnlyHint,
  ).toBe(true);
  expect(
    JSON.stringify(
      await client.callTool({
        name: "inspect_models",
        arguments: { repository: "owner/repo" },
      }),
    ),
  ).toContain("owner/repo");
  expect(
    (
      await client.callTool({
        name: "inspect_models",
        arguments: { repository: "invalid" },
      })
    ).isError,
  ).toBe(true);
  for (const args of [{}, { threadId: "123456789012345678" }]) {
    expect(
      JSON.stringify(
        await client.callTool({
          name: "end_developer_thread",
          arguments: args,
        }),
      ),
    ).toContain('"status":"ended"');
  }
  expect(
    (
      await client.callTool({
        name: "end_developer_thread",
        arguments: { threadId: "guess-by-name" },
      })
    ).isError,
  ).toBe(true);
  requesterId = "member";
  const chatOnly = {
    chat: {
      source: "configured_text_profile",
      model: "gpt-6.3-astra",
      reasoningEffort: "medium",
    },
  };
  expect(
    (
      await client.callTool({
        name: "inspect_models",
        arguments: { repository: "owner/repo" },
      })
    ).structuredContent,
  ).toEqual(chatOnly);
  expect(
    JSON.stringify(
      await client.callTool({ name: "end_developer_thread", arguments: {} }),
    ),
  ).toContain("forbidden");
  expect(calls).toEqual([undefined, "123456789012345678"]);
  await client.close();
  session.revoke();
  const memberSession = makeSession();
  const memberClient = await connect(memberSession.token);
  expect(
    memberSession.capabilities.some((c) => c.id === "developer_thread_control"),
  ).toBe(false);
  expect(
    (await memberClient.listTools()).tools.some(
      (t) => t.name === "end_developer_thread",
    ),
  ).toBe(false);
  expect(
    (await memberClient.listTools()).tools.find(
      (t) => t.name === "inspect_models",
    )?.inputSchema.properties,
  ).toEqual({});
  expect(
    (await memberClient.callTool({ name: "inspect_models", arguments: {} }))
      .structuredContent,
  ).toEqual(chatOnly);
  await memberClient.close();
  memberSession.revoke();
});

test("owner status MCP tool updates immediately and validates bounded inputs", async () => {
  const calls: unknown[] = [];
  const session = registerChatbotMcpSession(
    {
      ...handlers(),
      updateCustomStatus: async (input) => {
        calls.push(input);
        return {
          status: "updated",
          text: input.text,
          presence: input.presence ?? "online",
        };
      },
    },
    {
      featureAccess: (feature) =>
        createFeatureAccess(feature, {
          requesterId: "owner",
          ownerId: "owner",
        }),
    },
  );
  const client = await connect(session.token);
  expect(session.capabilities.some((c) => c.id === "bot_status")).toBe(true);
  expect(
    (await client.listTools()).tools.find(
      (t) => t.name === "update_custom_status",
    )?.annotations?.readOnlyHint,
  ).toBe(false);
  expect(
    JSON.stringify(
      await client.callTool({
        name: "update_custom_status",
        arguments: { text: "mini.sagocream.com", presence: "idle" },
      }),
    ),
  ).toContain('"status":"updated"');
  for (const input of [
    { text: "x".repeat(129) },
    { text: "ok", presence: "offline" },
  ]) {
    expect(
      (
        await client.callTool({
          name: "update_custom_status",
          arguments: input,
        })
      ).isError,
    ).toBe(true);
  }
  expect(calls).toEqual([{ text: "mini.sagocream.com", presence: "idle" }]);
  await client.close();
  session.revoke();
});

test("status tools reject non-owners and recheck bound identity on execution", async () => {
  let requesterId = "owner",
    calls = 0;
  const session = registerChatbotMcpSession(
    {
      ...handlers(),
      updateCustomStatus: () => {
        calls++;
        return { status: "updated", text: "test", presence: "online" };
      },
    },
    {
      featureAccess: (feature) => ({
        available: () => true,
        allowed: () =>
          createFeatureAccess(feature, {
            requesterId,
            ownerId: "owner",
          }).allowed(),
      }),
    },
  );
  const client = await connect(session.token);
  requesterId = "member";
  const result = await client.callTool({
    name: "update_custom_status",
    arguments: { text: "test", ownerId: "member" },
  });
  expect(JSON.stringify(result)).toContain("forbidden");
  expect(calls).toBe(0);
  await client.close();
  session.revoke();
  const memberSession = registerChatbotMcpSession(
    {
      ...handlers(),
      updateCustomStatus: () => {
        calls++;
        return { status: "gateway_unavailable" };
      },
    },
    {
      featureAccess: (feature) =>
        createFeatureAccess(feature, {
          requesterId: "member",
          ownerId: "owner",
        }),
    },
  );
  const memberClient = await connect(memberSession.token);
  expect(memberSession.capabilities.some((c) => c.id === "bot_status")).toBe(
    false,
  );
  expect(
    (await memberClient.listTools()).tools.some(
      (t) => t.name === "update_custom_status",
    ),
  ).toBe(false);
  expect(
    (
      await memberClient.callTool({
        name: "update_custom_status",
        arguments: { text: "test" },
      })
    ).isError,
  ).toBe(true);
  expect(calls).toBe(0);
  await memberClient.close();
  memberSession.revoke();
});

test("reaction lookup is a read-only host-bound capability with validated paging", async () => {
  const inputs: unknown[] = [];
  const session = registerChatbotMcpSession({
    ...handlers(),
    readMessageReactions: async (input) => {
      inputs.push(input);
      return {
        status: "complete",
        channelId: "bound-channel",
        messageId: "123456789012345678",
        jumpUrl: "https://discord.com/channels/guild/channel/message",
        reactions: [],
      };
    },
  });
  const client = await connect(session.token);
  expect(session.capabilities).toContainEqual(
    expect.objectContaining({
      id: "reaction_lookup",
      tools: ["read_message_reactions"],
    }),
  );
  const tool = (await client.listTools()).tools.find(
    (tool) => tool.name === "read_message_reactions",
  )!;
  expect(tool.annotations?.readOnlyHint).toBe(true);
  expect(tool.inputSchema.properties).not.toHaveProperty("channelId");
  expect(
    (await client.callTool({ name: "read_message_reactions", arguments: {} }))
      .structuredContent,
  ).toMatchObject({ status: "complete", channelId: "bound-channel" });
  expect(
    (
      await client.callTool({
        name: "read_message_reactions",
        arguments: { messageId: "bad" },
      })
    ).isError,
  ).toBe(true);
  expect(inputs).toHaveLength(1);
  await client.close();
  session.revoke();
});

test("action fallback distinguishes confirmed, partial and ambiguous operations", async () => {
  const { actionSummary, actionOutcome } = await import("./action-results");
  const summary = actionSummary([
    { name: "create_reminder", outcome: actionOutcome("complete") },
    { name: "mention_members", outcome: actionOutcome("partial") },
    { name: "send_channel_message", outcome: actionOutcome("unavailable") },
  ]);
  expect(summary).toContain("已完成：建立提醒");
  expect(summary).toContain("部分完成，請先查核再重試：通知成員");
  expect(summary).toContain("結果尚未確認，請先查核再重試：發送訊息");
});

test("split exposes the tools its server lists and rejects model-supplied Discord identity", async () => {
  const { SplitBridge } = await import("./split/split");
  const { SplitClient } = await import("./split/client");
  const listed = [
    "listGroups",
    "listMembers",
    "listExpenses",
    "getBalances",
    "createExpense",
    "deleteExpense",
    "updateExpense",
    "createGroup",
    "deleteGroup",
    "removeMember",
    "claimAccount",
    "addedLater",
  ];
  const remote = new SplitClient({
    baseUrl: "http://127.0.0.1:1",
    apiKey: crypto.randomUUID(),
  });
  remote.tools = async () =>
    listed.map((name) => ({
      name,
      inputSchema: {
        type: "object" as const,
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: /^(list|get|search)/.test(name) },
    }));
  const bridge = new SplitBridge(remote);
  const split = await bridge.bind(
    {
      userId: "111111111111111111",
      eventId: "222222222222222222",
      guildId: "g",
      channelId: "c",
      allowed: async () => true,
    },
    async () => {
      throw Error();
    },
  );
  const session = registerChatbotMcpSession({ ...handlers(), split });
  const client = await connect(session.token);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const name of listed) expect(names).toContain(name);
  for (const name of ["deleteExpense", "deleteGroup", "removeMember"])
    expect(
      tools.find((t) => t.name === name)!.annotations?.destructiveHint,
    ).toBe(true);
  expect(names).not.toContain("confirm");
  expect(names).not.toContain("confirmWrite");
  expect(names).not.toContain("cancel");
  expect(
    (
      await client.callTool({
        name: "listGroups",
        arguments: { userId: "999" },
      })
    ).isError,
  ).toBe(true);
  await client.close();
  session.revoke();
});

test("member API consumption is bound to the host guild and unavailable in DMs", async () => {
  for (const usageGuild of [undefined, "guild-a"]) {
    const session = registerChatbotMcpSession(
      { ...handlers(), usageGuild },
      {
        featureAccess: (feature) =>
          createFeatureAccess(feature, {
            guildId: usageGuild,
            requesterId: "member",
            ownerId: "owner",
          }),
      },
    );
    const client = await connect(session.token);
    const name = "get_guild_api_usage";
    const tool = (await client.listTools()).tools.find((t) => t.name === name);
    expect(!!tool).toBe(!!usageGuild);
    if (tool) {
      expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(["days"]);
      expect(
        (await client.callTool({ name, arguments: { days: 91 } })).isError,
      ).toBe(true);
      expect(
        (await client.callTool({ name, arguments: { days: 3 } }))
          .structuredContent,
      ).toMatchObject({ timezone: "Asia/Taipei", usage: [] });
    }
    await client.close();
    session.revoke();
  }
});

test("authentication at capacity preserves sessions until a new registration", async () => {
  const register = () => registerChatbotMcpSession(handlers());
  const sessions = Array.from({ length: 100 }, register);
  const initialize = async (index: number) => {
    const response = await handleChatbotMcpRequest(
      new Request("https://fixture.invalid/api/chatbot/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessions[index]!.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "fixture", version: "1" },
          },
        }),
      }),
    );
    await response.text();
    return response.status;
  };
  try {
    expect(await initialize(99)).toBe(200);
    expect(await initialize(0)).toBe(200);
    sessions.push(register());
    expect(await initialize(0)).toBe(401);
    expect(await initialize(1)).toBe(200);
    expect(await initialize(100)).toBe(200);
  } finally {
    for (const session of sessions) session.revoke();
  }
});
