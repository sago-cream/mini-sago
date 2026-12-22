import { expect, test } from "bun:test";
import { listGuildChannels } from "./guild-channels";
import type { DiscordRequest } from "./request";
const guild = { id: "123456789012345678", name: "Example" };
const who = { requesterUserId: "owner", botUserId: "bot" };
const room = {
  id: "234567890123456789",
  guild_id: guild.id,
  name: "fx-lab",
  type: 0,
  permission_overwrites: [],
  topic: "never return me",
};
function fixture(channels: unknown[], guilds = [guild], member = "owner") {
  const paths: string[] = [];
  const request: DiscordRequest = async <T>(
    path: string,
    options?: Parameters<DiscordRequest>[1],
  ) => {
    expect(options?.method ?? "GET").toBe("GET");
    paths.push(path);
    const result: Record<string, unknown> = {
      "/users/@me/guilds?limit=200": guilds,
      ["/guilds/" + guild.id]: {
        ...guild,
        roles: [
          { id: guild.id, permissions: "1024" },
          { id: "bot", permissions: String(2048 + 2 ** 29) },
        ],
      },
      ["/guilds/" + guild.id + "/members/owner"]: {
        user: { id: member },
        roles: [],
      },
      ["/guilds/" + guild.id + "/members/bot"]: {
        user: { id: "bot" },
        roles: ["bot"],
      },
      ["/guilds/" + guild.id + "/channels"]: channels,
    };
    if (!(path in result)) throw Error("Unexpected lookup " + path);
    return result[path] as T;
  };
  return { request, paths };
}
test("cross-server lookup returns only public metadata and bot permissions", async () => {
  const { request } = fixture([
    room,
    { ...room, nsfw: true },
    { ...room, type: 2 },
    { ...room, type: 11 },
    { ...room, guild_id: "wrong" },
    { ...room, permission_overwrites: undefined },
    {
      ...room,
      permission_overwrites: [
        { id: "role", type: 0, allow: "0", deny: "1024" },
      ],
    },
  ]);
  const result = await listGuildChannels(request, who, {
    guild: "example",
    channel: "#FX-LAB",
  });
  expect(result).toMatchObject({
    status: "complete",
    total: 1,
    channels: [{ channelId: room.id, canSend: true, canManageWebhooks: true }],
  });
  expect(JSON.stringify(result)).not.toContain("never return me");
});
test("ambiguous guilds, duplicate channel names and membership mismatch never resolve silently", async () => {
  const duplicate = fixture(
    [room],
    [guild, { ...guild, id: "334567890123456789" }],
  );
  expect(
    (await listGuildChannels(duplicate.request, who, { guild: "example" }))
      .status,
  ).toBe("needs_clarification");
  expect(duplicate.paths.length).toBe(1);
  const channels = fixture([room, { ...room, id: "434567890123456789" }]);
  expect(
    (
      await listGuildChannels(channels.request, who, {
        guild: guild.id,
        channel: "fx-lab",
      })
    ).status,
  ).toBe("needs_clarification");
  const denied = fixture([room], [guild], "another");
  expect(
    (await listGuildChannels(denied.request, who, { guild: guild.id })).status,
  ).toBe("unavailable");
  expect(denied.paths.length).toBe(1);
});
test("unfiltered lists use bounded pages and expose missing send permission", async () => {
  const { request } = fixture(
    Array.from({ length: 41 }, (_, i) => ({
      ...room,
      id: String(BigInt(room.id) + BigInt(i)),
      permission_overwrites: [{ id: "bot", type: 1, allow: "0", deny: "2048" }],
    })),
  );
  expect(
    await listGuildChannels(request, who, { guild: guild.id }),
  ).toMatchObject({ total: 41, nextOffset: 40 });
  expect(
    await listGuildChannels(request, who, { guild: guild.id, offset: 40 }),
  ).toMatchObject({ nextOffset: null, channels: [{ canSend: false }] });
});
