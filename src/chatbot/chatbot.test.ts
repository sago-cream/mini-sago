import { describe, expect, test, spyOn } from "bun:test";
import type { ServerWebSocket } from "bun";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import type { ChatbotAccessConfig } from "./access";
import { macAgentBridge, type MacAgentSocketData } from "./bridge";
import { CHATBOT_PROTOCOL_VERSION } from "../../contracts/worker-contract";
import { enforceFirstPersonIdentity } from "../../contracts/answer-contract";
import { ChatbotMediaRegistry } from "./media-assets";
import { handleChatbotMcpRequest } from "./mcp";
import { ChannelQuietTracker } from "../discord/channel-quiet";
import { WebhookLoopTracker } from "./webhook-loop";
import type { FeatureAvailabilityStore } from "../discord/feature-availability";
import {
  addGuildExpressionForRequest,
  ChatbotConversationTracker,
  chatbotFailureReply,
  canMemberSearchChannel,
  chatbotAddressingMode,
  extractChatbotRequest,
  extractMentionRequest,
  executeChatbotAnswerDecision,
  executionRouteOrChat,
  developerThreadName,
  createDeveloperThread,
  formatDiscordAnswer,
  formatDiscordAnswers,
  getNearbyHumanMessages,
  getRecentHumanMessages,
  handleChatbotMention as runChatbotMention,
  DeveloperTaskRegistry,
  isConversationContextMessage,
  isChatbotAuthorized,
  isHumanContextMessage,
  lookupGuildMembers,
  missingDeveloperRepositoryResponse,
  parseChatbotAnswerDecision,
  parseExecutionRoute,
  parsePreviousTraceLookup,
  postChatbotResponse,
  searchGuildMessages,
  supplementalCapabilities,
  toChatbotMessage,
  type DiscordRequest,
} from "./chatbot";

const testDeveloperTasks = new DeveloperTaskRegistry();
const handleChatbotMention = (
  options: Parameters<typeof runChatbotMention>[0],
) =>
  runChatbotMention({
    ...options,
    developerTaskRegistry: options.developerTaskRegistry ?? testDeveloperTasks,
  });

const BOT_ID = "123456789012345678";
const ACCESS_CONFIG: ChatbotAccessConfig = {
  ownerUserId: "917446775873343600",
  guildIds: new Set([
    "917436845187563610",
    "1282936453134815275",
    "1439286996869713992",
    "1521168712579682567",
  ]),
  channelIds: new Set(["1517766866964316201"]),
  roleIds: new Set(["1522110684610166907"]),
};

async function waitFor<T>(value: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = value();
    if (result !== undefined) return result;
    await Bun.sleep(1);
  }
  throw new Error("Timed out waiting for test event");
}

describe("Discord chatbot", () => {
  test("keeps worker failures short and actionable", () => {
    expect(chatbotFailureReply("unavailable")).toBe(
      "我現在暫時忙不過來 稍後再試一次",
    );
    expect(chatbotFailureReply("timeout")).toBe(
      "我沒等到操作結果 先確認一下再重試",
    );
    expect(chatbotFailureReply("internal")).toBe("我這次沒完成 稍後再試一次");
  });

  test("creates concise coding task thread names", () => {
    expect(developerThreadName("  Add   live Codex traces  ")).toBe(
      "Add live Codex traces",
    );
    expect(developerThreadName("x".repeat(200)).length).toBe(100);
    expect(developerThreadName()).toBe("Coding task");
  });

  test("advertises owner merges and self-deploys in chat", () => {
    const capabilities = supplementalCapabilities({
      isOwner: true,
      hasAttachments: false,
      hasReactions: false,
      availableRepositories: ["sago-cream/mini-sago"],
      chatbotRepository: "sago-cream/mini-sago",
      executionRoute: "chat",
    });

    expect(capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "repository_work",
          availability: "conditional",
          description: expect.stringContaining("authorized merges"),
          condition: expect.stringContaining("T3 project"),
        }),
        expect.objectContaining({
          id: "self_development",
          availability: "conditional",
          description: expect.stringContaining("deploy the merged main commit"),
          condition: expect.stringContaining("deployment"),
        }),
      ]),
    );
  });

  test("advertises live NTHU campus lookups to every chatbot user", () => {
    const capabilities = supplementalCapabilities({
      isOwner: false,
      hasAttachments: false,
      hasReactions: false,
      availableRepositories: [],
      executionRoute: "chat",
    });

    expect(capabilities).toContainEqual(
      expect.objectContaining({
        id: "nthu_campus",
        availability: "available",
        tools: expect.arrayContaining([
          "search_campus",
          "get_next_buses",
          "search_courses",
          "get_library_info",
        ]),
      }),
    );
  });

  test.each([10, 11, 12])(
    "reuses an existing Discord thread of type %i",
    async (type) => {
      const paths: string[] = [];
      const threadId = await createDeveloperThread(
        {
          id: "retry",
          guild_id: "guild",
          channel_id: "existing-thread",
          timestamp: "2026-10-02T18:11:00.000Z",
        },
        "Continue coding",
        (async (path) => {
          paths.push(path);
          return { type };
        }) as DiscordRequest,
      );
      expect(threadId).toBe("existing-thread");
      expect(paths).toEqual(["/channels/existing-thread"]);
    },
  );

  test("continues the original requester's next message after an answer", () => {
    let now = 1_000;
    const conversations = new ChatbotConversationTracker(90_000, () => now);
    const followUp = {
      id: "follow-up-1",
      channel_id: "channel-1",
      guild_id: "917436845187563610",
      content: "那明天呢",
      timestamp: "2026-07-25T11:00:00.000Z",
      author: { id: "member-1", username: "Member" },
    };

    conversations.activate("channel-1", "member-1");

    expect(conversations.take(followUp, conversations.recordMessage())).toBe(
      true,
    );
    expect(
      conversations.take(
        { ...followUp, id: "follow-up-2" },
        conversations.recordMessage(),
      ),
    ).toBe(false);

    conversations.activate("channel-1", "member-1");
    expect(
      conversations.take(
        {
          ...followUp,
          id: "interruption-1",
          author: { id: "member-2", username: "Other member" },
        },
        conversations.recordMessage(),
      ),
    ).toBe(false);
    expect(
      conversations.take(
        { ...followUp, id: "follow-up-3" },
        conversations.recordMessage(),
      ),
    ).toBe(false);

    conversations.activate("channel-1", "member-1");
    expect(
      conversations.take(
        {
          ...followUp,
          id: "mentioned-member-1",
          content: "<@member-2> 你記得嗎",
          mentions: [{ id: "member-2" }],
        },
        conversations.recordMessage(),
      ),
    ).toBe(false);
    expect(
      conversations.take(
        { ...followUp, id: "follow-up-4" },
        conversations.recordMessage(),
      ),
    ).toBe(false);

    conversations.activate("channel-1", "member-1");
    now += 90_000;
    expect(
      conversations.take(
        { ...followUp, id: "follow-up-5" },
        conversations.recordMessage(),
      ),
    ).toBe(false);
  });

  test("does not turn messages queued before an answer into follow-ups", () => {
    const conversations = new ChatbotConversationTracker();
    const queuedSequence = conversations.recordMessage();
    const followUp = {
      id: "queued-message",
      channel_id: "channel-1",
      guild_id: "917436845187563610",
      content: "現在也有記憶",
      timestamp: "2026-08-23T14:12:34.762Z",
      author: { id: "member-1", username: "Member" },
    };

    conversations.activate("channel-1", "member-1");

    expect(conversations.take(followUp, queuedSequence)).toBe(false);
    expect(
      conversations.take(
        { ...followUp, id: "new-follow-up", content: "那明天呢" },
        conversations.recordMessage(),
      ),
    ).toBe(true);
  });

  test("only registered guilds accept automatic follow-ups, without an owner bypass", async () => {
    let enabled = false;
    const availability = {
      isEnabled: (feature: string) =>
        feature === "chatbot" || (feature === "automatic_followups" && enabled),
    } as unknown as FeatureAvailabilityStore;
    const conversations = new ChatbotConversationTracker();
    const requests: unknown[] = [];
    const message = {
      id: "automatic-follow-up",
      channel_id: "channel-1",
      guild_id: "917436845187563610",
      content: "what about tomorrow?",
      timestamp: "2026-10-17T01:00:00.000Z",
      author: { id: ACCESS_CONFIG.ownerUserId, username: "Hsi" },
    };
    const handle = (current = message) =>
      handleChatbotMention({
        message: current,
        botUserId: BOT_ID,
        accessConfig: ACCESS_CONFIG,
        featureAvailability: availability,
        conversationTracker: conversations,
        receivedSequence: conversations.recordMessage(),
        discordRequest: async (path, options) => {
          if (path.endsWith("/messages"))
            requests.push({ path, body: options?.body });
          return undefined as never;
        },
      });
    for (const userId of [ACCESS_CONFIG.ownerUserId, "member-1"]) {
      conversations.activate(message.channel_id, userId);
      expect(
        await handle({
          ...message,
          author: { id: userId, username: "Member" },
        }),
      ).toBe(false);
    }
    expect(requests).toEqual([]);
    enabled = true;
    conversations.activate(message.channel_id, message.author.id);
    expect(await handle()).toBe(true);
    expect(requests).toHaveLength(1);
    enabled = false;
    conversations.activate(message.channel_id, message.author.id);
    expect(await handle()).toBe(false);
    expect(requests).toHaveLength(1);
    // Explicit addressing remains available with automatic follow-ups disabled.
    expect(
      await handle({
        ...message,
        content: `<@${BOT_ID}> what about tomorrow?`,
      }),
    ).toBe(true);
    expect(requests).toHaveLength(2);
    const quietTracker = new ChannelQuietTracker();
    quietTracker.pause(message.channel_id, 30);
    enabled = true;
    conversations.activate(message.channel_id, message.author.id);
    expect(
      await handleChatbotMention({
        message,
        botUserId: BOT_ID,
        accessConfig: ACCESS_CONFIG,
        featureAvailability: availability,
        conversationTracker: conversations,
        receivedSequence: conversations.recordMessage(),
        quietTracker,
        discordRequest: async () => {
          throw new Error("Paused channel must stay silent");
        },
      }),
    ).toBe(true);
  });

  test("only arms and advertises automatic follow-ups when registered at answer delivery", async () => {
    const previousSecret = process.env.MINISAGO_WORKER_BRIDGE_SECRET;
    const secret = "automatic-followups-test-secret-at-least-32-bytes";
    process.env.MINISAGO_WORKER_BRIDGE_SECRET = secret;
    const sent: string[] = [];
    const socket = {
      data: { authenticated: false },
      send: (value: string) => sent.push(value),
      close: () => undefined,
    } as unknown as ServerWebSocket<MacAgentSocketData>;
    let enabled = false;
    const featureAvailability = {
      isEnabled: (feature: string) =>
        feature === "chatbot" || (feature === "automatic_followups" && enabled),
    } as unknown as FeatureAvailabilityStore;
    const conversations = new ChatbotConversationTracker();
    const message = {
      id: "answer-before-follow-up",
      channel_id: "channel-1",
      guild_id: "917436845187563610",
      content: `<@${BOT_ID}> hello`,
      mentions: [{ id: BOT_ID }],
      timestamp: "2026-10-17T01:00:00.000Z",
      author: { id: "member-1", username: "Member" },
    };
    try {
      macAgentBridge.open(socket);
      macAgentBridge.message(
        socket,
        JSON.stringify({
          type: "authenticate",
          protocolVersion: CHATBOT_PROTOCOL_VERSION,
          secret,
          workerId: "oracle",
          repositories: [],
        }),
      );
      macAgentBridge.message(
        socket,
        JSON.stringify({ type: "availability", available: true, capacity: 1 }),
      );
      for (const scenario of [
        "disabled",
        "enabled",
        "revoked-in-flight",
      ] as const) {
        enabled = scenario !== "disabled";
        sent.length = 0;
        const handled = handleChatbotMention({
          message,
          botUserId: BOT_ID,
          accessConfig: ACCESS_CONFIG,
          featureAvailability,
          executionOptions: { lazyPreviousTrace: true },
          guildMemoryStore: {
            ensure: async () => ({
              guildId: message.guild_id,
              revision: 0,
              entries: [],
            }),
            mutate: async () => {
              throw new Error("Unexpected memory mutation");
            },
          },
          conversationTracker: conversations,
          receivedSequence: conversations.recordMessage(),
          discordRequest: async (path) =>
            (path.includes("messages?") ? [] : { id: "bot-answer" }) as never,
        });
        const job = await waitFor(() =>
          sent
            .map((value) => JSON.parse(value))
            .find(
              (value) => value.type === "job" && value.job.purpose === "answer",
            ),
        );
        expect(
          job.job.capabilities.some(
            (capability: { id: string }) =>
              capability.id === "automatic_followups",
          ),
        ).toBe(enabled);
        if (scenario === "revoked-in-flight") enabled = false;
        macAgentBridge.message(
          socket,
          JSON.stringify({
            type: "result",
            jobId: job.job.id,
            ok: true,
            content: JSON.stringify({ reply: "Hello", reaction: null }),
          }),
        );
        expect(await handled).toBe(true);
        expect(
          conversations.take(
            { ...message, mentions: [], content: "tomorrow?" },
            conversations.recordMessage(),
          ),
        ).toBe(scenario === "enabled");
      }
    } finally {
      macAgentBridge.close(socket);
      if (previousSecret === undefined)
        delete process.env.MINISAGO_WORKER_BRIDGE_SECRET;
      else process.env.MINISAGO_WORKER_BRIDGE_SECRET = previousSecret;
    }
  });

  test("stays silent while paused until an addressed wake request", async () => {
    const quietTracker = new ChannelQuietTracker();
    const requests: Array<{ path: string; body: unknown }> = [];
    const discordRequest: DiscordRequest = async (path, options) => {
      requests.push({ path, body: options?.body });
      return undefined as never;
    };
    quietTracker.pause("channel-1", 30);

    expect(
      await handleChatbotMention({
        message: {
          id: "quiet-mention",
          channel_id: "channel-1",
          guild_id: "917436845187563610",
          content: `<@${BOT_ID}> what time is it?`,
          timestamp: "2026-08-11T04:00:00.000Z",
          author: { id: "member-1", username: "Member" },
          mentions: [{ id: BOT_ID }],
        },
        botUserId: BOT_ID,
        accessConfig: ACCESS_CONFIG,
        discordRequest,
        quietTracker,
      }),
    ).toBe(true);
    expect(requests).toEqual([]);
    expect(quietTracker.isPaused("channel-1")).toBe(true);

    expect(
      await handleChatbotMention({
        message: {
          id: "wake-mention",
          channel_id: "channel-1",
          guild_id: "917436845187563610",
          content: `<@${BOT_ID}> wake up and reply again`,
          timestamp: "2026-08-11T04:01:00.000Z",
          author: { id: "member-1", username: "Member" },
          mentions: [{ id: BOT_ID }],
        },
        botUserId: BOT_ID,
        accessConfig: ACCESS_CONFIG,
        discordRequest,
        quietTracker,
      }),
    ).toBe(true);
    expect(quietTracker.isPaused("channel-1")).toBe(false);
    expect(requests.at(-1)).toMatchObject({
      path: "/channels/channel-1/messages",
      body: { content: "我現在沒接上工作機 晚點再叫我一次 💤" },
    });
  });

  test("accepts reply-only, reaction-only, and combined mention decisions", () => {
    expect(
      parseChatbotAnswerDecision(
        '{"reply":"看得到兩個","reaction":{"emoji":"sago:emoji-1"}}',
      ),
    ).toEqual({
      reply: "看得到兩個",
      reactionEmoji: "sago:emoji-1",
    });
    expect(
      parseChatbotAnswerDecision('{"reply":null,"reaction":{"emoji":"👀"}}'),
    ).toEqual({ reply: null, reactionEmoji: "👀" });
    expect(
      parseChatbotAnswerDecision('{"reply":"可以啊","reaction":null}'),
    ).toEqual({ reply: "可以啊" });
    expect(parseChatbotAnswerDecision("舊版純文字回答")).toEqual({
      reply: null,
    });
    expect(
      parseChatbotAnswerDecision(
        JSON.stringify({ reply: "x".repeat(4_001), reaction: null }),
      ),
    ).toEqual({ reply: "x".repeat(4_001) });
  });

  test("enforces first-person MiniSago identity before posting", () => {
    expect(
      parseChatbotAnswerDecision(
        JSON.stringify({
          reply: "You mean MiniSago's globally available built-ins.",
          reaction: null,
        }),
      ),
    ).toEqual({ reply: "You mean my globally available built-ins." });
    expect(
      parseChatbotAnswerDecision(
        JSON.stringify({
          reply: "這些是迷你西米露的全域功能",
          reaction: null,
        }),
      ),
    ).toEqual({ reply: "這些是我的全域功能" });
    expect(
      parseChatbotAnswerDecision(
        JSON.stringify({
          reply: "MiniSago handles reminders.",
          reaction: null,
        }),
      ),
    ).toEqual({ reply: null });
    expect(
      parseChatbotAnswerDecision(
        JSON.stringify({
          reply: enforceFirstPersonIdentity(
            "<self-introduction>MiniSago</self-introduction> here, reporting in.",
            false,
          ),
          reaction: null,
        }),
      ),
    ).toEqual({ reply: "MiniSago here, reporting in." });
    expect(
      parseChatbotAnswerDecision(
        JSON.stringify({ reply: "I'm MiniSago.", reaction: null }),
      ),
    ).toEqual({ reply: null });
  });

  test("binds a proposed mention reaction to the current message", async () => {
    const calls: unknown[] = [];
    const capabilities = {
      expiresAt: Date.now() + 60_000,
      tools: [
        {
          name: "discord.add_reaction",
          risk: "ambient" as const,
          description: "react",
          inputSchema: {},
        },
      ],
      customEmojiValues: new Set(["sago:emoji-1"]),
    };

    const result = await executeChatbotAnswerDecision({
      content: '{"reply":"這顆可以用","reaction":{"emoji":"sago:emoji-1"}}',
      message: { id: "mention-1", channel_id: "channel-1" },
      reactionCapabilities: capabilities,
      reactionBroker: {
        addReaction: async (options) => {
          calls.push(options);
          return true;
        },
      },
      discordRequest: async () => undefined as never,
    });

    expect(result).toEqual({ reply: "這顆可以用", reacted: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      channelId: "channel-1",
      messageId: "mention-1",
      emoji: "sago:emoji-1",
    });
  });

  test("extracts a natural request from either Discord mention form", () => {
    expect(extractMentionRequest(`<@${BOT_ID}> summarize this`, BOT_ID)).toBe(
      "summarize this",
    );
    expect(extractMentionRequest(`hello <@!${BOT_ID}>`, BOT_ID)).toBe("hello");
    expect(extractMentionRequest("summarize this", BOT_ID)).toBeNull();
    expect(
      extractMentionRequest(
        "<@&1522110684610166907> summarize this",
        BOT_ID,
        ACCESS_CONFIG.roleIds,
      ),
    ).toBe("summarize this");
    expect(
      extractMentionRequest(
        "<@&1522110684610166908> summarize this",
        BOT_ID,
        ACCESS_CONFIG.roleIds,
      ),
    ).toBeNull();
  });

  test("labels how the current request addresses MiniSago", () => {
    const base = {
      id: "message-1",
      channel_id: "channel-1",
      guild_id: "917436845187563610",
      content: `<@${BOT_ID}> 你怎麼看`,
      timestamp: "2026-08-09T12:00:00.000Z",
      author: { id: "member-1", username: "Member" },
      mentions: [{ id: BOT_ID }],
    };

    expect(chatbotAddressingMode(base, BOT_ID, ACCESS_CONFIG)).toBe("mention");
    expect(
      chatbotAddressingMode(
        {
          ...base,
          content: "<@&1522110684610166907> 你怎麼看",
          mentions: [],
        },
        BOT_ID,
        ACCESS_CONFIG,
      ),
    ).toBe("mention");
    expect(
      chatbotAddressingMode(
        {
          ...base,
          content: "她怎麼會這樣",
          referenced_message: {
            id: "bot-message-1",
            channel_id: "channel-1",
            content: "我剛剛看錯了",
            timestamp: "2026-08-09T11:59:00.000Z",
            author: { id: BOT_ID, username: "MiniSago", bot: true },
          },
        },
        BOT_ID,
        ACCESS_CONFIG,
      ),
    ).toBe("reply");
    expect(
      chatbotAddressingMode(
        {
          ...base,
          guild_id: undefined,
          content: "妳怎麼看",
          author: { id: ACCESS_CONFIG.ownerUserId, username: "Hsi" },
          mentions: [],
        },
        BOT_ID,
        ACCESS_CONFIG,
      ),
    ).toBe("dm");
    expect(
      chatbotAddressingMode(
        { ...base, content: "她怎麼會這樣", mentions: [] },
        BOT_ID,
        ACCESS_CONFIG,
      ),
    ).toBeNull();
  });

  test("treats replies that ping MiniSago as chatbot requests", () => {
    const message = {
      id: "reply-1",
      channel_id: "channel-1",
      content: "再找一次",
      timestamp: "2026-07-20T11:00:00.000Z",
      author: { id: "user-1", username: "Hsi" },
      mentions: [{ id: BOT_ID }],
      referenced_message: {
        id: "bot-message-1",
        channel_id: "channel-1",
        content: "我剛剛沒找到",
        timestamp: "2026-07-20T10:59:00.000Z",
        author: { id: BOT_ID, username: "MiniSago", bot: true },
      },
    };

    expect(extractChatbotRequest(message, BOT_ID, ACCESS_CONFIG)).toBe(
      "再找一次",
    );
    expect(
      extractChatbotRequest(
        { ...message, content: undefined },
        BOT_ID,
        ACCESS_CONFIG,
      ),
    ).toBe("");
    expect(
      extractChatbotRequest(
        {
          ...message,
          referenced_message: {
            ...message.referenced_message,
            author: { id: "other-user", username: "Other" },
          },
        },
        BOT_ID,
        ACCESS_CONFIG,
      ),
    ).toBeNull();
    expect(
      extractChatbotRequest(
        { ...message, mentions: [] },
        BOT_ID,
        ACCESS_CONFIG,
      ),
    ).toBeNull();
  });

  test("treats only the owner's unmentioned DMs as chatbot requests", () => {
    const directMessage = {
      id: "dm-1",
      channel_id: "dm-channel-1",
      content: "幫我找一下",
      timestamp: "2026-07-22T11:00:00.000Z",
      author: { id: "917446775873343600", username: "Hsi" },
    };

    expect(extractChatbotRequest(directMessage, BOT_ID, ACCESS_CONFIG)).toBe(
      "幫我找一下",
    );
    expect(
      extractChatbotRequest(
        {
          ...directMessage,
          author: { id: "other-user", username: "Other" },
        },
        BOT_ID,
        ACCESS_CONFIG,
      ),
    ).toBeNull();
    expect(
      extractChatbotRequest(
        { ...directMessage, guild_id: "917436845187563610" },
        BOT_ID,
        ACCESS_CONFIG,
      ),
    ).toBeNull();
  });

  test("keeps the replied-to MiniSago message in request context", () => {
    const requestMessage = toChatbotMessage(
      {
        id: "reply-1",
        channel_id: "channel-1",
        content: "再找一次",
        timestamp: "2026-07-20T11:00:00.000Z",
        author: { id: "user-1", username: "Hsi" },
        referenced_message: {
          id: "bot-message-1",
          channel_id: "channel-1",
          content: "我剛剛沒找到",
          timestamp: "2026-07-20T10:59:00.000Z",
          author: { id: BOT_ID, username: "MiniSago", bot: true },
        },
      },
      BOT_ID,
    );

    expect(requestMessage.referencedMessage).toMatchObject({
      id: "bot-message-1",
      role: "assistant",
      author: "MiniSago",
      content: "我剛剛沒找到",
    });
  });

  test("authorizes configured guilds, channels, and the owner", () => {
    expect(
      isChatbotAuthorized("member-1", ACCESS_CONFIG, "917436845187563610"),
    ).toBe(true);
    expect(
      isChatbotAuthorized("member-2", ACCESS_CONFIG, "1282936453134815275"),
    ).toBe(true);
    expect(
      isChatbotAuthorized("member-3", ACCESS_CONFIG, "1439286996869713992"),
    ).toBe(true);
    expect(
      isChatbotAuthorized("member-4", ACCESS_CONFIG, "1521168712579682567"),
    ).toBe(true);
    expect(
      isChatbotAuthorized(
        "member-5",
        ACCESS_CONFIG,
        "other-guild",
        "1517766866964316201",
      ),
    ).toBe(true);
    expect(
      isChatbotAuthorized(
        "member-5",
        ACCESS_CONFIG,
        "other-guild",
        "other-channel",
      ),
    ).toBe(false);
    expect(isChatbotAuthorized("member-5", ACCESS_CONFIG, "other-guild")).toBe(
      false,
    );
    expect(isChatbotAuthorized("member-5", ACCESS_CONFIG)).toBe(false);
    expect(
      isChatbotAuthorized("917446775873343600", ACCESS_CONFIG, "other-guild"),
    ).toBe(true);
    expect(isChatbotAuthorized("917446775873343600", ACCESS_CONFIG)).toBe(true);
  });

  test.each(["member-1", ACCESS_CONFIG.ownerUserId])(
    "gives %s the expression suite with host-bound guild access",
    async (requesterUserId) => {
      const oldSecret = process.env.MINISAGO_WORKER_BRIDGE_SECRET;
      const secret = "community-expressions-test-secret-at-least-32-bytes";
      process.env.MINISAGO_WORKER_BRIDGE_SECRET = secret;
      const sent: string[] = [];
      const deleted: string[] = [];
      const socket = {
        data: { authenticated: false },
        send: (value: string) => sent.push(value),
        close: () => undefined,
      } as unknown as ServerWebSocket<MacAgentSocketData>;
      const server = Bun.serve({ port: 0, fetch: handleChatbotMcpRequest });
      let client: Client | undefined;
      try {
        macAgentBridge.open(socket);
        macAgentBridge.message(
          socket,
          JSON.stringify({
            type: "authenticate",
            protocolVersion: CHATBOT_PROTOCOL_VERSION,
            secret,
            workerId: "oracle",
            repositories: [],
          }),
        );
        macAgentBridge.message(
          socket,
          JSON.stringify({
            type: "availability",
            available: true,
            capacity: 1,
          }),
        );
        const handled = handleChatbotMention({
          message: {
            id: "expression-request",
            channel_id: "channel-1",
            guild_id: "917436845187563610",
            content: `<@${BOT_ID}> 把 wave 改名 hello`,
            timestamp: new Date().toISOString(),
            author: { id: requesterUserId },
            mentions: [{ id: BOT_ID }],
          },
          botUserId: BOT_ID,
          accessConfig: ACCESS_CONFIG,
          executionOptions: {
            lazyPreviousTrace: true,
            routeRequest: async () => JSON.stringify({ route: "chat" }),
          },
          guildMemoryStore: {
            ensure: async () => ({ revision: 0, entries: [] }) as never,
            mutate: async () => ({}) as never,
          },
          discordRequest: async (path, options) => {
            if (path === "/users/@me/guilds")
              return [
                {
                  id: "917436845187563610",
                  name: "Current",
                  permissions: (1n << 30n).toString(),
                },
              ] as never;
            if (path.endsWith(`/members/${requesterUserId}`))
              return { user: { id: requesterUserId }, roles: [] } as never;
            if (options?.method === "DELETE") {
              deleted.push(path);
              return undefined as never;
            }
            if (path.endsWith("/stickers"))
              return [
                {
                  id: "234567890123456789",
                  name: "WHAT",
                  tags: "❓",
                  format_type: 1,
                },
              ] as never;
            if (options?.method === "PATCH")
              return { id: "123456789012345678", name: "hello" } as never;
            if (path.endsWith("/emojis"))
              return [{ id: "123456789012345678", name: "wave" }] as never;
            if (options?.method === "POST") return { id: "answer" } as never;
            return [] as never;
          },
        });
        const job = await waitFor(() =>
          sent
            .map((value) => JSON.parse(value))
            .find(
              (value) => value.type === "job" && value.job.purpose === "answer",
            ),
        );
        expect(job.job.capabilities).toContainEqual(
          expect.objectContaining({ id: "custom_expressions" }),
        );
        client = new Client({
          name: "community-expressions-test",
          version: "1",
        });
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL(`http://localhost:${server.port}/api/chatbot/mcp`),
            {
              requestInit: {
                headers: { Authorization: `Bearer ${job.job.mcpAccessToken}` },
              },
            },
          ),
        );
        const tools = (await client.listTools()).tools.map((tool) => tool.name);
        expect(tools).toContain("list_shared_guilds");
        expect(tools).toContain("list_guild_emojis");
        expect(tools).toContain("add_guild_expression");
        expect(tools).toContain("rename_guild_emoji");
        expect(tools).toContain("list_guild_stickers");
        expect(tools).toContain("delete_guild_sticker");
        expect(job.job.capabilities).toContainEqual(
          expect.objectContaining({
            id: "custom_expressions",
            tools: expect.arrayContaining([
              "list_guild_stickers",
              "delete_guild_sticker",
            ]),
          }),
        );
        if (requesterUserId !== ACCESS_CONFIG.ownerUserId) {
          expect(tools).not.toContain("configure_feature_availability");
          expect(tools).not.toContain("update_custom_status");
          expect(tools).not.toContain("inspect_discord_commands");
          expect(tools).not.toContain("sync_discord_commands");
        }
        const stickers = await client.callTool({
          name: "list_guild_stickers",
          arguments: {},
        });
        expect(stickers.structuredContent).toMatchObject({
          status: "complete",
          stickers: [{ name: "WHAT", id: "234567890123456789" }],
        });
        const deletion = await client.callTool({
          name: "delete_guild_sticker",
          arguments: { sticker: "WHAT" },
        });
        expect(deletion.structuredContent).toMatchObject({
          status: "complete",
          sticker: {
            id: "234567890123456789",
            name: "WHAT",
            guild: { id: "917436845187563610" },
          },
        });
        expect(deleted).toEqual([
          "/guilds/917436845187563610/stickers/234567890123456789",
        ]);
        const renamed = await client.callTool({
          name: "rename_guild_emoji",
          arguments: { emoji: "wave", name: "hello" },
        });
        expect(renamed.structuredContent).toMatchObject({
          status: "complete",
          emoji: { name: "hello", guild: { id: "917436845187563610" } },
        });
        macAgentBridge.message(
          socket,
          JSON.stringify({
            type: "result",
            jobId: job.job.id,
            ok: true,
            content: JSON.stringify({ reply: "改好了", reaction: null }),
          }),
        );
        expect(await handled).toBe(true);
      } finally {
        await client?.close();
        server.stop(true);
        macAgentBridge.close(socket);
        if (oldSecret === undefined)
          delete process.env.MINISAGO_WORKER_BRIDGE_SECRET;
        else process.env.MINISAGO_WORKER_BRIDGE_SECRET = oldSecret;
      }
    },
  );

  test("community-only rooms admit the owner without opening developer routing", async () => {
    const registry = new DeveloperTaskRegistry();
    const repos = spyOn(registry, "availableRepositories").mockResolvedValue(
      [],
    );
    const replies: unknown[] = [];
    const handled = await handleChatbotMention({
      message: {
        id: "fx-owner",
        channel_id: "fx-room",
        guild_id: "outside-allowlist",
        content: `<@${BOT_ID}> hello`,
        timestamp: "2026-07-20T11:00:00.000Z",
        author: { id: ACCESS_CONFIG.ownerUserId, username: "Owner" },
      },
      botUserId: BOT_ID,
      accessConfig: ACCESS_CONFIG,
      developerTaskRegistry: registry,
      executionOptions: { communityOnly: true },
      discordRequest: async (path, options) => {
        if (path.endsWith("/messages") && options?.method === "POST")
          replies.push(options.body);
        if (path.endsWith("?limit=1")) return [{ id: "fx-owner" }] as never;
        return undefined as never;
      },
    });
    expect(handled).toBe(true);
    expect(repos).not.toHaveBeenCalled();
    expect(replies).toMatchObject([
      { content: "我現在沒接上工作機 晚點再叫我一次 💤" },
    ]);
  });

  test("allows community code questions into the read-only chat path", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const handled = await handleChatbotMention({
      message: {
        id: "message-community-pr",
        channel_id: "channel-1",
        guild_id: "917436845187563610",
        content: `<@${BOT_ID}> review https://github.com/sago-cream/health-check-system/pull/42`,
        timestamp: "2026-07-20T11:00:00.000Z",
        author: { id: "member-1", username: "Member" },
      },
      botUserId: BOT_ID,
      accessConfig: ACCESS_CONFIG,
      discordRequest: async (path, options) => {
        requests.push({ path, body: options?.body });
        if (path.endsWith("?limit=1")) {
          return [{ id: "message-community-pr" }] as never;
        }
        return undefined as never;
      },
    });

    expect(handled).toBe(true);
    expect(requests.at(-1)).toEqual({
      path: "/channels/channel-1/messages",
      body: {
        content: "我現在沒接上工作機 晚點再叫我一次 💤",
        allowed_mentions: { parse: [] },
      },
    });
  });

  test("responds when another bot mentions MiniSago", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const handled = await handleChatbotMention({
      message: {
        id: "message-other-bot",
        channel_id: "channel-1",
        guild_id: "917436845187563610",
        content: `<@${BOT_ID}> hello from another bot`,
        timestamp: "2026-08-26T11:00:00.000Z",
        author: { id: "other-bot", username: "Other Bot", bot: true },
        mentions: [{ id: BOT_ID }],
      },
      botUserId: BOT_ID,
      accessConfig: ACCESS_CONFIG,
      discordRequest: async (path, options) => {
        requests.push({ path, body: options?.body });
        if (path.endsWith("?limit=1")) {
          return [{ id: "message-other-bot" }] as never;
        }
        return undefined as never;
      },
    });

    expect(handled).toBe(true);
    expect(requests.at(-1)).toEqual({
      path: "/channels/channel-1/messages",
      body: {
        content: "我現在沒接上工作機 晚點再叫我一次 💤",
        allowed_mentions: { parse: [] },
      },
    });
  });

  test.each([true, false])(
    "stops a webhook on its fifth addressed message until a human intervenes (authorized: %s)",
    async (authorized) => {
      const webhookLoopTracker = new WebhookLoopTracker();
      const requests: string[] = [];
      let sequence = 0;
      const handle = (
        changes: Partial<
          Parameters<typeof handleChatbotMention>[0]["message"]
        > = {},
      ) =>
        handleChatbotMention({
          message: {
            id: `webhook-message-${++sequence}`,
            channel_id: "webhook-channel",
            guild_id: authorized ? "917436845187563610" : "unregistered-guild",
            content: `<@${BOT_ID}> 你說是吧`,
            timestamp: "2026-10-04T07:26:47.596Z",
            author: { id: "webhook-author", bot: true },
            webhook_id: "webhook-1",
            mentions: [{ id: BOT_ID }],
            ...changes,
          },
          botUserId: BOT_ID,
          accessConfig: ACCESS_CONFIG,
          webhookLoopTracker,
          discordRequest: async (path, options) => {
            requests.push(path);
            if (options?.method === "POST") return { id: "reply" } as never;
            return [] as never;
          },
        });

      // Unaddressed webhook messages do not consume the response allowance.
      expect(await handle({ content: "旁邊聊天", mentions: [] })).toBe(false);
      for (let index = 0; index < 4; index++) {
        expect(await handle()).toBe(true);
      }
      expect(
        requests.filter((path) => path.endsWith("/messages")),
      ).toHaveLength(4);
      requests.length = 0;
      for (let index = 0; index < 3; index++) {
        expect(await handle()).toBe(true);
      }
      expect(requests).toEqual([]);

      // The block belongs to this webhook in this channel only.
      expect(await handle({ webhook_id: "webhook-2" })).toBe(true);
      expect(await handle({ channel_id: "another-channel" })).toBe(true);
      expect(
        requests.filter((path) => path.endsWith("/messages")),
      ).toHaveLength(2);

      // Bot messages and webhook messages with no bot flag cannot reset it.
      expect(
        await handle({
          webhook_id: undefined,
          author: { id: BOT_ID, bot: true },
        }),
      ).toBe(false);
      expect(
        await handle({
          webhook_id: undefined,
          author: { id: "other-bot", bot: true },
        }),
      ).toBe(true);
      requests.length = 0;
      expect(await handle({ author: { id: "webhook-author" } })).toBe(true);
      expect(requests).toEqual([]);

      // Even an unmentioned human message starts a new conversation.
      expect(
        await handle({
          webhook_id: undefined,
          author: { id: "human" },
          content: "換個話題",
          mentions: [],
        }),
      ).toBe(false);
      for (let index = 0; index < 4; index++) {
        expect(await handle()).toBe(true);
      }
      expect(
        requests.filter((path) => path.endsWith("/messages")),
      ).toHaveLength(4);
      requests.length = 0;
      expect(await handle()).toBe(true);
      expect(requests).toEqual([]);
    },
  );

  test("ignores MiniSago's own messages", async () => {
    const handled = await handleChatbotMention({
      message: {
        id: "message-self",
        channel_id: "channel-1",
        guild_id: "917436845187563610",
        content: `<@${BOT_ID}> accidental self mention`,
        timestamp: "2026-08-26T11:00:00.000Z",
        author: { id: BOT_ID, username: "MiniSago", bot: true },
        mentions: [{ id: BOT_ID }],
      },
      botUserId: BOT_ID,
      accessConfig: ACCESS_CONFIG,
      discordRequest: async () => undefined as never,
    });

    expect(handled).toBe(false);
  });

  test("routes slash command failures through the private responder", async () => {
    const responses: Array<string | string[] | null> = [];
    const discordPaths: string[] = [];
    const handled = await handleChatbotMention({
      message: {
        id: "interaction-1",
        channel_id: "channel-1",
        guild_id: "917436845187563610",
        content: "private question",
        timestamp: "2026-08-18T11:00:00.000Z",
        author: { id: "member-1", username: "Member" },
      },
      botUserId: BOT_ID,
      accessConfig: ACCESS_CONFIG,
      discordRequest: async (path) => {
        discordPaths.push(path);
        return undefined as never;
      },
      invocation: {
        request: "private question",
        addressingMode: "mention",
        chatOnly: true,
        recentContext: true,
        silent: true,
        respond: async (content) => {
          responses.push(content);
        },
      },
    });

    expect(handled).toBe(true);
    expect(discordPaths).toEqual([]);
    expect(responses).toEqual(["我現在沒接上工作機 晚點再叫我一次 💤"]);
  });

  test("gives unauthorized guild members a safe Chinese reply", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const handled = await handleChatbotMention({
      message: {
        id: "message-unauthorized",
        channel_id: "channel-1",
        guild_id: "other-guild",
        content: `<@${BOT_ID}> help`,
        timestamp: "2026-07-20T11:00:00.000Z",
        author: { id: "other-user", username: "Other" },
      },
      botUserId: BOT_ID,
      accessConfig: ACCESS_CONFIG,
      discordRequest: async (path, options) => {
        requests.push({ path, body: options?.body });
        if (path.endsWith("?limit=1")) {
          return [{ id: "message-unauthorized" }] as never;
        }
        return undefined as never;
      },
    });

    expect(handled).toBe(true);
    expect(requests).toEqual([
      {
        path: "/channels/channel-1/messages?limit=1",
        body: undefined,
      },
      {
        path: "/channels/channel-1/messages",
        body: {
          content: "在這個伺服器裡我暫時只聽 <@917446775873343600> 的 抱歉啦",
          allowed_mentions: { parse: [] },
        },
      },
    ]);
  });

  test("responds to a MiniSago reply without requiring another mention", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const handled = await handleChatbotMention({
      message: {
        id: "reply-1",
        channel_id: "channel-1",
        guild_id: "917436845187563610",
        content: "再找一次",
        timestamp: "2026-07-20T11:00:00.000Z",
        author: { id: "member-1", username: "Member" },
        mentions: [{ id: BOT_ID }],
        referenced_message: {
          id: "bot-message-1",
          channel_id: "channel-1",
          content: "我剛剛沒找到",
          timestamp: "2026-07-20T10:59:00.000Z",
          author: { id: BOT_ID, username: "MiniSago", bot: true },
        },
      },
      botUserId: BOT_ID,
      accessConfig: ACCESS_CONFIG,
      discordRequest: async (path, options) => {
        requests.push({ path, body: options?.body });
        if (path.endsWith("?limit=1")) {
          return [{ id: "reply-1" }] as never;
        }
        return undefined as never;
      },
    });

    expect(handled).toBe(true);
    expect(requests.at(-1)).toEqual({
      path: "/channels/channel-1/messages",
      body: {
        content: "我現在沒接上工作機 晚點再叫我一次 💤",
        allowed_mentions: { parse: [] },
      },
    });
  });

  test("responds to the owner's DM without requiring a mention", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const handled = await handleChatbotMention({
      message: {
        id: "dm-1",
        channel_id: "dm-channel-1",
        content: "幫我找一下",
        timestamp: "2026-07-22T11:00:00.000Z",
        author: { id: "917446775873343600", username: "Hsi" },
      },
      botUserId: BOT_ID,
      accessConfig: ACCESS_CONFIG,
      discordRequest: async (path, options) => {
        requests.push({ path, body: options?.body });
        if (path.endsWith("?limit=1")) {
          return [{ id: "dm-1" }] as never;
        }
        return undefined as never;
      },
    });

    expect(handled).toBe(true);
    expect(requests.at(-1)).toEqual({
      path: "/channels/dm-channel-1/messages",
      body: {
        content: "我現在沒接上工作機 晚點再叫我一次 💤",
        allowed_mentions: { parse: [] },
      },
    });
  });

  test("uses a reply when newer channel messages make the relationship unclear", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    await handleChatbotMention({
      message: {
        id: "message-unauthorized",
        channel_id: "channel-1",
        guild_id: "other-guild",
        content: `<@${BOT_ID}> help`,
        timestamp: "2026-07-20T11:00:00.000Z",
        author: { id: "other-user", username: "Other" },
      },
      botUserId: BOT_ID,
      accessConfig: ACCESS_CONFIG,
      discordRequest: async (path, options) => {
        requests.push({ path, body: options?.body });
        if (path.endsWith("?limit=1")) {
          return [{ id: "newer-message" }] as never;
        }
        return undefined as never;
      },
    });

    expect(requests.at(-1)).toMatchObject({
      path: "/channels/channel-1/messages",
      body: {
        message_reference: {
          message_id: "message-unauthorized",
          fail_if_not_exists: false,
        },
      },
    });
  });

  test("posts blank-line-separated answers sequentially", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const message = {
      id: "request-1",
      channel_id: "channel-1",
      content: `<@${BOT_ID}> help`,
      timestamp: "2026-07-20T11:00:00.000Z",
      author: { id: "user-1", username: "User" },
    };
    const contents = formatDiscordAnswers(
      "第一段\n還在第一段\n\n第二段\n\n\n第三段",
    );
    await postChatbotResponse(message, contents, async (path, options) => {
      requests.push({ path, body: options?.body });
      if (path.endsWith("?limit=1")) {
        return [{ id: "newer-message" }] as never;
      }
      return undefined as never;
    });

    expect(contents).toEqual(["第一段\n還在第一段", "第二段", "第三段"]);
    expect(requests.slice(1).map(({ body }) => body)).toEqual([
      {
        content: "第一段\n還在第一段",
        message_reference: {
          message_id: "request-1",
          fail_if_not_exists: false,
        },
        allowed_mentions: { parse: [], replied_user: true },
      },
      {
        content: "第二段",
        allowed_mentions: { parse: [] },
      },
      {
        content: "第三段",
        allowed_mentions: { parse: [] },
      },
    ]);
  });

  test("keeps fenced code blocks together across blank lines", () => {
    expect(
      formatDiscordAnswers("前言\n\n```text\n第一行\n\n第二行\n```\n\n結尾"),
    ).toEqual(["前言", "```text\n第一行\n\n第二行\n```", "結尾"]);

    expect(
      formatDiscordAnswers(
        "~~~ts\nconst first = 1;\n```not a closing fence\n\nconst second = 2;\n~~~",
      ),
    ).toEqual([
      "~~~ts\nconst first = 1;\n```not a closing fence\n\nconst second = 2;\n~~~",
    ]);
  });

  test("uploads a Mac file with the first Discord response", async () => {
    let uploaded: FormData | undefined;
    const message = {
      id: "request-file",
      channel_id: "channel-1",
      content: `<@${BOT_ID}> send the notes file`,
      timestamp: "2026-07-20T11:00:00.000Z",
      author: { id: ACCESS_CONFIG.ownerUserId, username: "Hsi" },
    };

    await postChatbotResponse(
      message,
      "found it",
      async (path, options) => {
        if (path.endsWith("?limit=1")) return [message] as never;
        uploaded = options?.formData;
        return undefined as never;
      },
      [
        {
          filename: "notes.txt",
          contentType: "text/plain",
          size: 5,
          data: Buffer.from("hello").toString("base64"),
        },
      ],
    );

    expect(uploaded).toBeDefined();
    expect(JSON.parse(String(uploaded!.get("payload_json")))).toEqual({
      content: "found it",
      allowed_mentions: { parse: [] },
    });
    const file = uploaded!.get("files[0]") as File;
    expect(file.name).toBe("notes.txt");
    expect(file.type).toStartWith("text/plain");
    expect(await file.text()).toBe("hello");
  });

  test("accepts only human context messages other than the request", () => {
    const base = {
      id: "message-1",
      channel_id: "channel-1",
      content: "hello",
      timestamp: "2026-07-20T11:00:00.000Z",
      author: { id: "user-1", username: "Hsi" },
    };

    expect(isHumanContextMessage(base, "request")).toBe(true);
    expect(isHumanContextMessage(base, "message-1")).toBe(false);
    expect(
      isHumanContextMessage(
        { ...base, author: { ...base.author, bot: true } },
        "request",
      ),
    ).toBe(false);
  });

  test("backfills beyond seven days until it has 100 context messages", async () => {
    const recentPage = Array.from({ length: 100 }, (_, index) => ({
      // Exclude the request itself so history still needs an older page.
      id: index === 99 ? "request" : `recent-${index}`,
      channel_id: "channel-1",
      content: `recent ${index}`,
      timestamp: "2026-07-19T12:00:00.000Z",
      author: {
        id: `user-${index}`,
        username: `Recent ${index}`,
        bot: index % 4 === 0,
      },
      webhook_id: index % 2 === 1 ? `webhook-${index}` : undefined,
    }));
    const olderPage = Array.from({ length: 50 }, (_, index) => ({
      id: `older-${index}`,
      channel_id: "channel-1",
      content: `older ${index}`,
      timestamp: "2026-07-01T12:00:00.000Z",
      author: { id: `older-user-${index}`, username: `Older ${index}` },
    }));
    const requestedPaths: string[] = [];

    const messages = await getRecentHumanMessages({
      channelId: "channel-1",
      requestMessageId: "request",
      botUserId: BOT_ID,
      now: new Date("2026-07-20T12:00:00.000Z"),
      discordRequest: async (path) => {
        requestedPaths.push(path);
        return (requestedPaths.length === 1 ? recentPage : olderPage) as never;
      },
    });

    expect(requestedPaths).toHaveLength(2);
    expect(messages).toHaveLength(100);
    expect(messages[0]?.id).toBe("older-0");
    expect(messages.at(-1)?.id).toBe("recent-0");
  });

  test("loads a small context window around the request", async () => {
    const requestedPaths: string[] = [];
    const nearby = Array.from({ length: 25 }, (_, index) => ({
      id: index === 4 ? "request" : `message-${index}`,
      channel_id: "channel-1",
      content: `message ${index}`,
      timestamp: `2026-07-20T11:${String(59 - index).padStart(2, "0")}:00.000Z`,
      author: {
        id: `user-${index}`,
        username: `User ${index}`,
        bot: index === 3,
      },
    }));

    const messages = await getNearbyHumanMessages({
      channelId: "channel-1",
      requestMessageId: "request",
      botUserId: BOT_ID,
      discordRequest: async (path) => {
        requestedPaths.push(path);
        return nearby as never;
      },
    });

    expect(requestedPaths).toEqual([
      "/channels/channel-1/messages?around=request&limit=25",
    ]);
    expect(messages).toHaveLength(20);
    expect(messages[0]?.id).toBe("message-20");
    expect(messages.at(-1)?.id).toBe("message-0");
    expect(messages.some((message) => message.id === "request")).toBe(false);
    expect(messages.some((message) => message.id === "message-3")).toBe(true);
  });

  test("keeps MiniSago replies and other bot messages as context", () => {
    const base = {
      id: "message-1",
      channel_id: "channel-1",
      content: "earlier answer",
      timestamp: "2026-07-20T11:00:00.000Z",
      author: { id: BOT_ID, username: "MiniSago", bot: true },
    };

    expect(isConversationContextMessage(base, "request", BOT_ID)).toBe(true);
    expect(
      isConversationContextMessage(
        { ...base, author: { ...base.author, id: "other-bot" } },
        "request",
        BOT_ID,
      ),
    ).toBe(true);
    expect(toChatbotMessage(base, BOT_ID).role).toBe("assistant");
  });

  test("includes Discord server and global display names as author aliases", () => {
    const message = toChatbotMessage({
      id: "message-1",
      channel_id: "channel-1",
      content: "hello",
      timestamp: "2026-07-20T11:00:00.000Z",
      author: {
        id: "user-1",
        username: "daniel_account",
        global_name: "Daniel",
      },
      member: { nick: "午前" },
    });

    expect(message.author).toBe("午前");
    expect(message.authorAliases).toEqual(["午前", "Daniel", "daniel_account"]);
    expect(
      toChatbotMessage({
        id: "message-2",
        channel_id: "channel-1",
        content: "hello again",
        timestamp: "2026-07-20T11:01:00.000Z",
        author: { id: "user-1", username: "Daniel", global_name: "daniel" },
      }).authorAliases,
    ).toBeUndefined();
  });

  test("accepts only structured previous-trace lookup results", () => {
    const trace = {
      contextMessageCount: 20,
      searchQueries: [],
      searchResultCount: 0,
      memberQueries: [],
      elapsedMs: 1_200,
      model: "test-model",
      promptVersion: 20,
    };
    expect(
      parsePreviousTraceLookup(JSON.stringify({ status: "complete", trace })),
    ).toEqual({ status: "complete", trace });
    expect(parsePreviousTraceLookup('{"status":"not_found"}')).toEqual({
      status: "not_found",
    });
    expect(parsePreviousTraceLookup("not json")).toEqual({
      status: "unavailable",
    });
    const developerTask = {
      id: "preserved-task",
      requesterUserId: "owner",
      repository: "sago-cream/mini-sago",
      request: "finish it",
      resumeSessionId: "codex-session",
    };
    expect(
      parsePreviousTraceLookup(
        JSON.stringify({ status: "complete", trace, developerTask }),
      ),
    ).toEqual({ status: "complete", trace, developerTask });
    for (const invalid of [
      { id: ".." },
      { id: "../escape" },
      { resumeSessionId: 123 },
      { requesterUserId: null },
      { repository: null },
    ]) {
      expect(
        parsePreviousTraceLookup(
          JSON.stringify({
            status: "not_found",
            developerTask: { ...developerTask, ...invalid },
          }),
        ),
      ).toEqual({ status: "not_found" });
    }
  });

  test("validates the router's proposed execution route and repository", () => {
    const repositories = ["sago-cream/mini-sago", "Kiwi/backend"];
    expect(
      parseExecutionRoute(
        '{"route":"oracle","repository":"sago-cream/mini-sago","threadTitle":"  Review   pull request  ","reason":"PR review"}',
        repositories,
      ),
    ).toEqual({
      route: "oracle",
      repository: "sago-cream/mini-sago",
      threadTitle: "Review pull request",
    });
    expect(
      parseExecutionRoute(
        '{"route":"chat","repository":"sago-cream/mini-sago","threadTitle":null,"reason":"discussion"}',
        repositories,
      ),
    ).toEqual({
      route: "chat",
    });
    expect(
      parseExecutionRoute(
        '{"route":"oracle","repository":"Kiwi/backend","threadTitle":null,"reason":"issue update"}',
        repositories,
      ),
    ).toEqual({
      route: "oracle",
      repository: "Kiwi/backend",
    });
    expect(
      parseExecutionRoute(
        '{"route":"oracle","repository":"invented/private","threadTitle":null,"reason":"repo work"}',
        repositories,
      ),
    ).toEqual({
      route: "oracle",
    });
    expect(parseExecutionRoute("not json", repositories)).toEqual({
      route: "unclear",
    });
    expect(executionRouteOrChat("unclear")).toBe("chat");
  });

  test("asks for a repository instead of dispatching an invalid dev job", () => {
    expect(missingDeveloperRepositoryResponse("oracle")).toBe(
      "這題要碰程式碼 但我還不知道是哪個 GitHub repo\n告訴我是哪個 我就能繼續",
    );
    expect(
      missingDeveloperRepositoryResponse("oracle", undefined, [
        "sago-cream/mini-sago",
        "Kiwi/backend",
      ]),
    ).toBe(
      "這題要碰程式碼 但我還不知道是哪個 GitHub repo\n目前可用的有 `sago-cream/mini-sago` `Kiwi/backend`\n告訴我是哪個 我就能繼續",
    );
    expect(
      missingDeveloperRepositoryResponse("oracle", "sago-cream/mini-sago"),
    ).toBeUndefined();
    expect(missingDeveloperRepositoryResponse("chat")).toBeUndefined();
    expect(missingDeveloperRepositoryResponse("unclear")).toBeUndefined();
  });

  test("looks up Discord member aliases without classifying the request", async () => {
    const paths: string[] = [];
    const results = await lookupGuildMembers({
      guildId: "guild-1",
      queries: ["kiseki", "<@123456789012345678>"],
      discordRequest: async (path) => {
        paths.push(path);
        const member = {
          nick: "Kiseki",
          avatar: "a_server-avatar",
          user: {
            id: "123456789012345678",
            username: "kiseki_account",
            global_name: "Daniel",
            avatar: "global-avatar",
          },
        };
        return (path.includes("/members/search?") ? [member] : member) as never;
      },
    });

    expect(paths[0]).toContain("/members/search?query=kiseki");
    expect(paths[1]).toBe("/guilds/guild-1/members/123456789012345678");
    expect(results).toEqual([
      {
        query: "kiseki",
        id: "123456789012345678",
        mention: "<@123456789012345678>",
        names: ["Kiseki", "Daniel", "kiseki_account"],
        avatarUrl:
          "https://cdn.discordapp.com/guilds/guild-1/users/123456789012345678/avatars/a_server-avatar.gif?size=4096",
      },
      {
        query: "<@123456789012345678>",
        id: "123456789012345678",
        mention: "<@123456789012345678>",
        names: ["Kiseki", "Daniel", "kiseki_account"],
        avatarUrl:
          "https://cdn.discordapp.com/guilds/guild-1/users/123456789012345678/avatars/a_server-avatar.gif?size=4096",
      },
    ]);
  });

  test("falls back to a member's global avatar", async () => {
    const results = await lookupGuildMembers({
      guildId: "guild-1",
      queries: ["Daniel"],
      discordRequest: async () =>
        [
          {
            user: {
              id: "123456789012345678",
              username: "Daniel",
              avatar: "global-avatar",
            },
          },
        ] as never,
    });

    expect(results[0]?.avatarUrl).toBe(
      "https://cdn.discordapp.com/avatars/123456789012345678/global-avatar.png?size=4096",
    );
  });

  test("adds any resolved media reference as an emoji", async () => {
    const requests: Array<{ path: string; body?: unknown }> = [];
    const mediaRegistry = new ChatbotMediaRegistry();
    const avatar = mediaRegistry.registerUrl({
      mediaId: "avatar-1",
      filename: "Fan-avatar.png",
      contentType: "image/png",
      url: "https://cdn.discordapp.com/guilds/guild-1/users/123456789012345678/avatars/a_server-avatar.png?size=128",
    });
    const result = await addGuildExpressionForRequest({
      input: { mediaId: avatar.mediaId, name: "fan" },
      guildId: "guild-1",
      mediaRegistry,
      discordRequest: async (path, options) => {
        requests.push({ path, body: options?.body });
        if (path === "/users/@me/guilds") {
          return [
            {
              id: "guild-1",
              name: "Current",
              permissions: (1n << 43n).toString(),
            },
          ] as never;
        }
        return {
          id: "987654321098765432",
          name: "fan",
          animated: false,
        } as never;
      },
      fetchEmoji: async (url) => {
        expect(String(url)).toBe(
          "https://cdn.discordapp.com/guilds/guild-1/users/123456789012345678/avatars/a_server-avatar.png?size=128",
        );
        return new Response(new Uint8Array([1, 2, 3]));
      },
    });

    expect(result).toMatchObject({
      kind: "emoji",
      name: "fan",
      guild: { id: "guild-1", name: "Current" },
    });
    expect(requests.at(-1)).toEqual({
      path: "/guilds/guild-1/emojis",
      body: {
        name: "fan",
        image: "data:image/png;base64,AQID",
      },
    });
  });

  test("preserves the model's punctuation and line breaks", () => {
    const answer =
      "重新查完整一點，6uc 應該是午前。\n最直接：有人說「6uc是午前」。";

    expect(formatDiscordAnswer(answer)).toBe(answer);
  });

  test("searches the guild and returns channel names and safe jump links", async () => {
    const requestedPaths: string[] = [];
    const results = await searchGuildMessages({
      guildId: "guild-1",
      requesterUserId: "owner-1",
      requesterRoleIds: ["role-1"],
      currentChannelId: "channel-1",
      requestMessageId: "request-1",
      queries: [
        {
          author: "Daniel",
          mentions: "Daniel",
          has: ["image"],
        },
      ],
      discordRequest: async (path) => {
        requestedPaths.push(path);
        if (path.includes("/members/search?")) {
          return [
            {
              nick: "Daniel",
              user: { id: "user-1", username: "daniel" },
            },
          ] as never;
        }
        if (path === "/guilds/guild-1/roles") {
          return [
            { id: "guild-1", permissions: "0" },
            { id: "role-1", permissions: "66560" },
          ] as never;
        }
        if (path === "/guilds/guild-1/channels") {
          return [
            { id: "channel-1", name: "memes", type: 0 },
            {
              id: "hidden-1",
              name: "staff",
              type: 0,
              permission_overwrites: [
                { id: "guild-1", type: 0, allow: "0", deny: "1024" },
              ],
            },
          ] as never;
        }

        return {
          total_results: 1,
          messages: [
            [
              {
                id: "message-1",
                channel_id: "channel-1",
                content: "",
                timestamp: "2026-07-01T12:00:00.000Z",
                author: { id: "user-1", global_name: "Daniel" },
                attachments: [
                  {
                    id: "attachment-1",
                    filename: "meme.png",
                    content_type: "image/png",
                    size: 1234,
                    url: "https://cdn.discordapp.com/meme.png",
                  },
                ],
              },
            ],
          ],
        } as never;
      },
    });

    expect(requestedPaths).toHaveLength(4);
    expect(requestedPaths[3]).toContain("channel_id=channel-1");
    expect(requestedPaths[3]).not.toContain("hidden-1");
    expect(requestedPaths[3]).toContain("author_id=user-1");
    expect(requestedPaths[3]).toContain("mentions=user-1");
    expect(requestedPaths[3]).toContain("has=image");
    expect(results).toHaveLength(1);
    expect(results[0]?.channelName).toBe("memes");
    expect(results[0]?.jumpUrl).toBe(
      "https://discord.com/channels/guild-1/channel-1/message-1",
    );
  });

  test("uses the requester directly for Chinese self-reference", async () => {
    const requestedPaths: string[] = [];
    let searchRequestCount = 0;

    const results = await searchGuildMessages({
      guildId: "guild-1",
      requesterUserId: "owner-1",
      requesterRoleIds: ["role-1"],
      currentChannelId: "channel-2",
      requestMessageId: "request-1",
      queries: [
        { author: "self", content: "新 app" },
        { author: "self", content: "app", has: ["link"] },
      ],
      discordRequest: async (path) => {
        requestedPaths.push(path);
        if (path === "/guilds/guild-1/roles") {
          return [
            { id: "guild-1", permissions: "0" },
            { id: "role-1", permissions: "66560" },
          ] as never;
        }
        if (path === "/guilds/guild-1/channels") {
          return [{ id: "channel-2", name: "projects", type: 0 }] as never;
        }

        searchRequestCount += 1;
        const id = searchRequestCount === 1 ? "request-1" : "target-1";
        return {
          total_results: 1,
          messages: [
            [
              {
                id,
                channel_id: "channel-2",
                content: searchRequestCount === 1 ? "新 app" : "app launch",
                timestamp: "2026-07-01T12:00:00.000Z",
                author: { id: "owner-1", username: "Hsi" },
              },
            ],
          ],
        } as never;
      },
    });

    expect(requestedPaths).toHaveLength(4);
    expect(requestedPaths[2]).not.toContain("/members/search");
    expect(requestedPaths[2]).toContain("author_id=owner-1");
    expect(requestedPaths[2]).toContain("content=%E6%96%B0+app");
    expect(requestedPaths[3]).toContain("content=app");
    expect(requestedPaths[3]).toContain("has=link");
    expect(results.map((result) => result.id)).toEqual(["target-1"]);
    expect(results[0]?.channelName).toBe("projects");
  });

  test("preserves attachments and an older referenced human message", () => {
    expect(
      toChatbotMessage({
        id: "message-2",
        channel_id: "channel-1",
        content: "see this",
        timestamp: "2026-07-20T11:00:00.000Z",
        author: { id: "user-1", global_name: "Hsi" },
        attachments: [
          {
            id: "attachment-1",
            filename: "notes.pdf",
            content_type: "application/pdf",
            size: 1234,
            url: "https://cdn.discordapp.com/notes.pdf",
          },
        ],
        reactions: [
          {
            count: 3,
            emoji: { id: null, name: "😂" },
          },
          {
            count: 2,
            me: true,
            emoji: { id: "emoji-1", name: "sago", animated: true },
          },
        ],
        referenced_message: {
          id: "message-1",
          channel_id: "channel-1",
          content: "older context",
          timestamp: "2026-07-18T11:00:00.000Z",
          author: { id: "user-2", username: "Daniel" },
        },
      }),
    ).toEqual({
      id: "message-2",
      channelId: "channel-1",
      role: "user",
      author: "Hsi",
      authorId: "user-1",
      timestamp: "2026-07-20T11:00:00.000Z",
      content: "see this",
      attachments: [
        {
          id: "attachment-1",
          filename: "notes.pdf",
          contentType: "application/pdf",
          size: 1234,
          url: "https://cdn.discordapp.com/notes.pdf",
        },
      ],
      reactions: [
        { emoji: "😂", count: 3 },
        { emoji: "<a:sago:emoji-1>", count: 2, me: true },
      ],
      referencedMessage: {
        id: "message-1",
        channelId: "channel-1",
        role: "user",
        author: "Daniel",
        authorId: "user-2",
        timestamp: "2026-07-18T11:00:00.000Z",
        content: "older context",
        attachments: [],
      },
    });
  });

  test("applies role and member channel overwrites before guild search", () => {
    const roles = [
      { id: "guild-1", permissions: "66560" },
      { id: "role-1", permissions: "0" },
    ];
    const channel = {
      id: "private-1",
      type: 0,
      permission_overwrites: [
        { id: "guild-1", type: 0, allow: "0", deny: "1024" },
        { id: "owner-1", type: 1, allow: "1024", deny: "0" },
      ],
    };

    expect(
      canMemberSearchChannel({
        guildId: "guild-1",
        userId: "owner-1",
        roleIds: ["role-1"],
        roles,
        channel,
      }),
    ).toBe(true);
    expect(
      canMemberSearchChannel({
        guildId: "guild-1",
        userId: "other-1",
        roleIds: ["role-1"],
        roles,
        channel,
      }),
    ).toBe(false);
  });

  test("preserves long answers and splits without breaking emoji", () => {
    expect(formatDiscordAnswer(" short answer ")).toBe("short answer");
    expect(formatDiscordAnswer("   ")).toBe("我剛剛腦袋一片空白 再問我一次");
    const exact = "a".repeat(2_000);
    expect(formatDiscordAnswers(exact)).toEqual([exact]);
    const longAnswer = "a".repeat(1_999) + "😀" + exact + "tail";
    const parts = formatDiscordAnswers(longAnswer);
    expect(parts.join("")).toBe(longAnswer);
    expect(parts[1]?.startsWith("😀")).toBe(true);
    expect(parts.every((part) => part.length <= 2000)).toBe(true);
  });
});

test.each([
  [null, false, false],
  ["辦公室在二樓。", false, false],
  [null, true, false],
  ["辦公室在二樓。", true, false],
  [null, false, true],
  [null, true, true],
] as const)(
  "calendar tool delivery keeps one bot message (additional reply: %s, private command: %s, worker failure: %s)",
  async (reply, privateCommand, workerFailure) => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "calendar-chatbot-"));
    let dismissed = 0;
    const env = {
      MINISAGO_WORKER_BRIDGE_SECRET:
        "calendar-chatbot-test-secret-at-least-32-bytes",
      DISCORD_CALENDAR_ID: "events_test@group.calendar.google.com",
      DISCORD_CALENDAR_OAUTH_JSON: JSON.stringify({
        client_id: "test.apps.googleusercontent.com",
        client_secret: "test",
        refresh_token: "test",
      }),
      MINISAGO_CALENDAR_DRAFTS_FILE: join(dir, "drafts.json"),
    };
    const saved = Object.fromEntries(
      Object.keys(env).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, env);
    const sent: string[] = [];
    const socket = {
      data: { authenticated: false },
      send: (value: string) => sent.push(value),
      close: () => undefined,
    } as unknown as ServerWebSocket<MacAgentSocketData>;
    const calls: { path: string; method?: string; body: any }[] = [];
    const server = Bun.serve({ port: 0, fetch: handleChatbotMcpRequest });
    let client: Client | undefined;
    try {
      macAgentBridge.open(socket);
      macAgentBridge.message(
        socket,
        JSON.stringify({
          type: "authenticate",
          protocolVersion: CHATBOT_PROTOCOL_VERSION,
          secret: env.MINISAGO_WORKER_BRIDGE_SECRET,
          workerId: "oracle",
          repositories: [],
        }),
      );
      macAgentBridge.message(
        socket,
        JSON.stringify({ type: "availability", available: true, capacity: 1 }),
      );
      const handled = handleChatbotMention({
        message: {
          id: "calendar-request",
          channel_id: "calendar-channel",
          guild_id: "1514899496797212683",
          content: `<@${BOT_ID}> 幫我排討論`,
          timestamp: new Date().toISOString(),
          author: { id: ACCESS_CONFIG.ownerUserId },
          mentions: [{ id: BOT_ID }],
        },
        botUserId: BOT_ID,
        accessConfig: ACCESS_CONFIG,
        ...(privateCommand
          ? {
              invocation: {
                request: "幫我排討論",
                addressingMode: "mention" as const,
                silent: true,
                dismiss: async () => {
                  dismissed++;
                },
              },
            }
          : {}),
        executionOptions: {
          lazyPreviousTrace: true,
          routeRequest: async () => JSON.stringify({ route: "chat" }),
        },
        guildMemoryStore: {
          ensure: async () => ({ revision: 0, entries: [] }) as never,
          mutate: async () => ({}) as never,
        },
        discordRequest: (async (path, options) => {
          calls.push({ path, method: options?.method, body: options?.body });
          if (path.includes("/members/"))
            return { user: { id: ACCESS_CONFIG.ownerUserId }, roles: [] };
          if (options?.method === "POST") return { id: "calendar-preview" };
          return [];
        }) as DiscordRequest,
      });
      const job = await waitFor(() =>
        sent
          .map((value) => JSON.parse(value))
          .find(
            (value) => value.type === "job" && value.job.purpose === "answer",
          ),
      );
      client = new Client({ name: "calendar-chatbot-test", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://localhost:${server.port}/api/chatbot/mcp`),
          {
            requestInit: {
              headers: { Authorization: `Bearer ${job.job.mcpAccessToken}` },
            },
          },
        ),
      );
      const prepared = await client.callTool({
        name: "create_calendar_event",
        arguments: {
          title: "Meeting",
          operationKey: "meeting",
          schedule: {
            kind: "timed",
            start: "2026-10-12T15:00:00+08:00",
            end: "2026-10-12T16:00:00+08:00",
          },
        },
      });
      expect(prepared.isError).not.toBe(true);
      expect(JSON.stringify(prepared)).toContain("awaiting_confirmation");
      macAgentBridge.message(
        socket,
        JSON.stringify({
          type: "result",
          jobId: job.job.id,
          ok: !workerFailure,
          ...(workerFailure
            ? { error: "Worker stopped", failureKind: "internal" }
            : { content: JSON.stringify({ reply, reaction: null }) }),
        }),
      );
      expect(await handled).toBe(true);
      const posts = calls.filter(
        (call) =>
          call.method === "POST" &&
          call.path === "/channels/calendar-channel/messages",
      );
      expect(posts).toHaveLength(1);
      expect(dismissed).toBe(privateCommand ? 1 : 0);
      expect(posts[0].body.embeds[0].title).toBe("Meeting");
      expect(JSON.stringify(calls)).not.toContain("我剛剛卡住了");
      expect(JSON.stringify(calls)).not.toContain("我這次沒完成");
      const patches = calls.filter(
        (call) =>
          call.method === "PATCH" &&
          call.path === "/channels/calendar-channel/messages/calendar-preview",
      );
      if (reply) {
        expect(patches).toHaveLength(1);
        expect(patches[0].body.content).toBe(reply);
        expect(patches[0].body.embeds[0].author.name).toBe("待你確認");
      } else expect(patches).toHaveLength(0);
    } finally {
      await client?.close();
      server.stop(true);
      macAgentBridge.close(socket);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
