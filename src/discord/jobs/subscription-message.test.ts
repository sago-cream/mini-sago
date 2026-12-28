import { expect, test } from "bun:test";
import type { DiscordRequest } from "../api/request";
import { sendSubscriptionMessage } from "./subscription-message";

test("an X retry requires a live subscription in the original guild", async () => {
  const destination = { guildId: "g", channelId: "c" };
  let active = true;
  let current = destination;
  const body = { content: "fixture" };
  let retry: (() => Record<string, unknown>) | undefined;
  const discord = (async (_path, options) => {
    if (options?.method === "POST") retry = options.retryJsonBody;
    return { guild_id: "g" };
  }) as DiscordRequest;
  await sendSubscriptionMessage(discord, "x_posts_primary", destination, body, {
    enabled: () => active,
    destinations: () => [current],
  });
  expect(retry?.()).toEqual(body);
  active = false;
  expect(() => retry?.()).toThrow("no longer active");
  active = true;
  current = { ...destination, guildId: "other" };
  expect(() => retry?.()).toThrow("no longer active");
});
