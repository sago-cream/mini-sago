import { describe, expect, test, spyOn } from "bun:test";

import { ChannelTaskQueue, InstagramGatewayClient } from "./gateway";

import { getAmbientReactionPolicy } from "./social/social-reactions";
import { getServiceSubscriptionStore } from "./service-subscriptions";
import { extractChatbotRequest } from "../chatbot/chatbot";

describe("Discord gateway channel scheduling", () => {
  test("runs messages from one channel in arrival order", async () => {
    const queue = new ChannelTaskQueue();
    const events: string[] = [];
    let releaseFirst: (() => void) | undefined;

    const first = queue.run("channel-1", async () => {
      events.push("first:start");
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      events.push("first:end");
    });
    const second = queue.run("channel-1", async () => {
      events.push("second");
    });

    while (!releaseFirst) {
      await Promise.resolve();
    }
    expect(events).toEqual(["first:start"]);
    releaseFirst?.();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second"]);
  });

  test("does not block messages from different channels", async () => {
    const queue = new ChannelTaskQueue();
    let releaseFirst: (() => void) | undefined;
    let secondRan = false;

    const first = queue.run(
      "channel-1",
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const second = queue.run("channel-2", async () => {
      secondRan = true;
    });

    await second;
    expect(secondRan).toBe(true);
    releaseFirst?.();
    await first;
  });
});

test("FX Lab delivers local mentions and follow-ups to chat once and ignores relay echoes", async () => {
  const bot = "111111111111111111";
  const chatbotAccess = {
    ownerUserId: "222222222222222222",
    guildIds: new Set<string>(),
    channelIds: new Set<string>(),
    roleIds: new Set<string>(),
  };
  const client = new InstagramGatewayClient({
    botToken: "test",
    chatbotAccess,
    ambientReactionPolicy: getAmbientReactionPolicy({}),
  });
  client["botUserId"] = bot;
  const room = spyOn(
    getServiceSubscriptionStore(),
    "destinations",
  ).mockReturnValue([{ guildId: "guild", channelId: "room" }]);
  const chats: (string | null)[] = [];
  client["handleMessageCreate"] = async (message, _, fxRoom) => {
    expect(fxRoom).toBe(true);
    chats.push(extractChatbotRequest(message, bot, chatbotAccess));
  };
  const message = {
    channel_id: "room",
    guild_id: "guild",
    id: "1",
    timestamp: "",
    author: { id: chatbotAccess.ownerUserId },
    content: `<@${bot}> hello`,
  };
  const dispatch = (d: unknown) =>
    client["handleDispatch"]({ op: 0, t: "MESSAGE_CREATE", d });
  try {
    await dispatch(message);
    await dispatch({ ...message, id: "2", content: "more" });
    await dispatch({ ...message, id: "3", webhook_id: "relay" });
    await dispatch({ ...message, id: "4", author: { id: bot, bot: true } });
    expect(chats).toEqual(["hello", null]);
  } finally {
    room.mockRestore();
  }
});

test("delayed invalid-session close cannot disconnect a replacement socket", async () => {
  const client: InstagramGatewayClient = Object.create(
    InstagramGatewayClient.prototype,
  );
  const closed: string[] = [];
  const socket = (id: string) =>
    ({ close: () => closed.push(id) }) as unknown as WebSocket;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
    wake: () => void,
  ) => queueMicrotask(wake)) as unknown as typeof setTimeout);
  try {
    client["socket"] = socket("old");
    const delayed = client["handleInvalidSession"](false);
    client["socket"] = socket("replacement");
    await delayed;
    expect(closed).toEqual([]);
    await client["handleInvalidSession"](true);
    expect(closed).toEqual(["replacement"]);
  } finally {
    timer.mockRestore();
  }
});

test("social replacement retains the caption only after confirming a lost deletion", async () => {
  for (const outcome of ["missing", "present", "denied", "unknown channel"]) {
    const client: InstagramGatewayClient = Object.create(
      InstagramGatewayClient.prototype,
    );
    const calls: string[] = [];
    Object.assign(client, {
      getSocialWebhookDestination: async () => ({ webhookChannelId: "c" }),
      getSocialWebhook: async () => ({ id: "hook", token: "fixture" }),
      discordRequest: async (path: string, options?: { method?: string }) => {
        calls.push(options?.method ?? "GET");
        if (options?.method === "POST") return { id: "proxy" };
        if (path.startsWith("/webhooks")) return;
        if (options?.method === "DELETE")
          throw Error(outcome === "denied" ? "403 forbidden" : "response lost");
        if (outcome === "present") return { id: "original" };
        throw Error(
          outcome === "missing" ? '404 {"code":10008}' : '404 {"code":10003}',
        );
      },
    });
    const result = client["replaceSocialMessage"](
      {
        id: "original",
        channel_id: "c",
        timestamp: "",
        author: { id: "123", username: "fixture" },
      },
      "caption https://example.test/",
    );
    if (outcome === "missing") await result;
    else await expect(result).rejects.toThrow();
    expect(calls).toEqual(
      outcome === "missing"
        ? ["POST", "DELETE", "GET"]
        : outcome === "denied"
          ? ["POST", "DELETE", "DELETE"]
          : ["POST", "DELETE", "GET", "DELETE"],
    );
  }
});
