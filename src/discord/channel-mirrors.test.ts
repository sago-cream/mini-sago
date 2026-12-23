import { test, expect } from "bun:test";
import { ChannelMirrors } from "./channel-mirrors";
import type { DiscordRequest } from "./api/request";

const source = "100000000000000001",
  dest = "200000000000000002",
  owner = "300000000000000003";
const message = {
  channel_id: source,
  guild_id: "A",
  id: "1",
  timestamp: "",
  author: { id: owner, username: "owner", avatar: "hash" },
  member: { nick: "Nick" },
  content: `@everyone <@&${owner}> @${dest} <@!${owner}>`,
};
function fixture() {
  const channels = [
    { id: source, name: "here", guild_id: "A" },
    { id: dest, name: "there", guild_id: "B" },
  ];
  const calls: { path: string; method?: string; body?: unknown }[] = [];
  let now = 1000000;
  const denied = new Set<string>();
  const request: DiscordRequest = async <T>(
    path: string,
    options?: Parameters<DiscordRequest>[1],
  ) => {
    calls.push({ path, method: options?.method, body: options?.body });
    const [, kind, id, what] = path.split("/");
    if (kind === "guilds") {
      if (what === "members") return { roles: [] } as T;
      if (what === "channels")
        return channels
          .filter((c) => c.guild_id === id)
          .map((c) => ({ ...c, type: 0, permission_overwrites: [] })) as T;
      return {
        owner_id: "other",
        roles: [{ id, permissions: denied.has(id) ? "0" : "8" }],
      } as T;
    }
    if (kind === "channels" && !what)
      return channels.find((c) => c.id === id) as T;
    if (what === "webhooks") return { id: "hook" + id, token: "token" } as T;
    return {} as T;
  };
  const mirrors = new ChannelMirrors(request, owner, () => now);
  mirrors.guilds.set("A", "First");
  mirrors.guilds.set("B", "Second");
  return {
    mirrors,
    channels,
    calls,
    denied,
    advance: (ms: number) => {
      now += ms;
    },
    posts: () => calls.filter((c) => c.path.includes("?wait=true")),
  };
}
test("resolves names without guessing, validates both endpoints, and stops from either end", async () => {
  const { mirrors, channels, calls, denied } = fixture();
  const input = { action: "start", channel: "#THERE" } as const;
  channels.push({ id: "400000000000000004", name: "there", guild_id: "A" });
  expect((await mirrors.run("other", source, input)).status).toBe("forbidden");
  expect(calls).toHaveLength(0);
  expect((await mirrors.run(owner, source, input)).status).toBe("ambiguous");
  denied.add("B");
  expect(
    (await mirrors.run(owner, source, { ...input, channel: dest })).status,
  ).toBe("no_match");
  expect(calls.some((c) => c.method)).toBe(false);
  denied.clear();
  expect(
    await mirrors.run(owner, source, { ...input, server: "Second" }),
  ).toMatchObject({
    status: "started",
    channelId: dest,
    until: new Date(1300000).toISOString(),
  });
  expect(
    (await mirrors.run(owner, source, { ...input, channel: dest })).status,
  ).toBe("busy");
  expect((await mirrors.run(owner, dest, { action: "stop" })).status).toBe(
    "stopped",
  );
  expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
});
test("relays human messages both ways, preserves identity, limits pings and expires queued sends", async () => {
  const { mirrors, posts, advance } = fixture();
  expect(
    (await mirrors.run(owner, source, { action: "start", channel: dest }))
      .status,
  ).toBe("started");
  mirrors.forward(message);
  mirrors.forward({
    ...message,
    id: "2",
    channel_id: dest,
    guild_id: "B",
    content: "reply",
    type: 19,
  });
  mirrors.forward({ ...message, webhook_id: "hook" });
  mirrors.forward({ ...message, author: { ...message.author, bot: true } });
  await Bun.sleep(0);
  expect(mirrors.isMirrorWebhook("hook" + dest)).toBe(true);
  expect(mirrors.isMirrorWebhook("unrelated")).toBe(false);
  expect(posts()).toHaveLength(2);
  expect(posts()[0]).toMatchObject({
    path: `/webhooks/hook${dest}/token?wait=true`,
    body: {
      content: `@everyone <@&${owner}> <@${dest}> <@!${owner}>`,
      username: "Nick",
      avatar_url: `https://cdn.discordapp.com/avatars/${owner}/hash.png?size=128`,
      allowed_mentions: { parse: [], users: [dest, owner] },
    },
  });
  expect(posts()[1].path).toContain("hook" + source);
  mirrors.forward({ ...message, id: "3" });
  advance(300000);
  mirrors.forward({ ...message, id: "4" });
  await Bun.sleep(0);
  expect(posts()).toHaveLength(2);
  mirrors.reset();
});
test("private selector builds a group across servers and stops it", async () => {
  const { mirrors, calls, channels } = fixture();
  const third = "400000000000000004";
  channels.push({ id: third, name: "third", guild_id: "A" });
  const interaction = {
    id: "panel",
    application_id: "bot",
    token: "test",
    channel_id: source,
    guild_id: "A",
    member: { user: { id: owner } },
  };
  const click = (action: string, value?: string) =>
    mirrors.handle({
      ...interaction,
      type: 3,
      data: {
        custom_id: "mirror:panel:" + action,
        values: value ? [value] : [],
      },
    });
  await mirrors.handle({ ...interaction, type: 2, data: { name: "mirror" } });
  expect(calls[0].body).toEqual({ type: 5, data: { flags: 64 } });
  expect(calls.at(-1)?.body).toMatchObject({
    components: expect.arrayContaining([
      expect.objectContaining({
        components: [
          expect.objectContaining({ custom_id: "mirror:panel:server" }),
        ],
      }),
    ]),
  });
  await click("server", "B");
  await click("channel", dest);
  await click("add");
  await click("server", "A");
  await click("channel", third);
  await click("minutes", "10");
  await click("start");
  expect(JSON.stringify(calls.at(-1)?.body)).toContain("<t:1600:R>");
  expect(mirrors.relay(third)).toBeDefined();
  expect(mirrors.relay(dest)).toBe(mirrors.relay(third));
  await click("stop");
  expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(3);
});

test("a duplicate or inaccessible peer prevents the entire group from starting", async () => {
  const { mirrors, calls, denied, channels } = fixture();
  channels.push({ id: "400000000000000004", name: "third", guild_id: "A" });
  const start = (channel: string) =>
    mirrors.run(owner, source, {
      action: "start",
      destinations: [{ channel: "third" }, { channel }],
    });
  expect((await start("third")).status).toBe("invalid_input");
  denied.add("B");
  expect((await start(dest)).status).toBe("no_match");
  expect(calls.some((c) => c.method)).toBe(false);
});
