import { z } from "zod";
import {
  channelPermissions,
  type DiscordPermissionOverwrite,
  type DiscordPermissionRole,
} from "./permissions";
import type { DiscordRequest } from "./request";

const VIEW = 1n << 10n,
  SEND = 1n << 11n,
  WEBHOOKS = 1n << 29n;
const snowflake = /^\d{17,20}$/;
export const listChannelsSchema = {
  guild: z.string().trim().min(1).max(100).describe("Exact server name or ID"),
  channel: z
    .string()
    .trim()
    .min(1)
    .max(101)
    .optional()
    .describe("Exact channel name, optionally with #, or ID"),
  offset: z.number().int().min(0).max(1000).optional(),
};
const querySchema = z.object(listChannelsSchema);
type Query = z.infer<typeof querySchema>;
type Guild = { id: string; name: string };
type Channel = {
  id: string;
  guild_id: string;
  name: string;
  type: number;
  nsfw?: boolean;
  permission_overwrites: DiscordPermissionOverwrite[];
};
type Member = { user: { id: string }; roles: string[] };

export function publicChannel(
  guildId: string,
  roles: DiscordPermissionRole[],
  overwrites: DiscordPermissionOverwrite[],
) {
  return (
    Array.isArray(overwrites) &&
    !overwrites.some((o) => BigInt(o.deny) & VIEW) &&
    !!(
      channelPermissions({
        guildId,
        roles,
        overwrites,
        botUserId: "",
        memberRoleIds: [],
      }) & VIEW
    )
  );
}

async function guildIdFor(request: DiscordRequest, guild: string) {
  if (snowflake.test(guild)) return guild;
  const matches: Guild[] = [];
  let after = "";
  for (let page = 0; page < 10; page++) {
    const rows: Guild[] = await request(
      "/users/@me/guilds?limit=200" + (after ? "&after=" + after : ""),
    );
    matches.push(
      ...rows.filter((g) => g.name.toLowerCase() === guild.toLowerCase()),
    );
    if (matches.length > 1) return "ambiguous";
    if (rows.length < 200) return matches[0]?.id;
    after = rows.at(-1)!.id;
    if (!snowflake.test(after)) break;
  }
  return "ambiguous";
}

async function recheckChannel(
  request: DiscordRequest,
  id: string,
): Promise<Channel[]> {
  try {
    return [await request<Channel>("/channels/" + id)];
  } catch (error) {
    // A deleted or inaccessible room would be absent from the guild listing.
    if (error instanceof Error && /^(403|404)\b/.test(error.message)) return [];
    throw error;
  }
}

// Never use send_channel_message as a probe. Only metadata common to the
// requester, bot and public room is safe to surface in a different server.
export async function listGuildChannels(
  request: DiscordRequest,
  identity: { requesterUserId: string; botUserId: string },
  input: Query,
  mode: "list" | "recheck" = "list",
) {
  const { guild, channel, offset = 0 } = querySchema.parse(input);
  const id = await guildIdFor(request, guild);
  if (id === "ambiguous")
    return {
      status: "needs_clarification",
      error: "請提供確切的伺服器 ID。",
    } as const;
  if (!id || !snowflake.test(id)) return { status: "unavailable" } as const;
  const path = "/guilds/" + id;
  const owner = await request<Member>(
    path + "/members/" + identity.requesterUserId,
  );
  if (owner.user.id !== identity.requesterUserId)
    return { status: "unavailable" } as const;
  const [server, bot, channels] = await Promise.all([
    request<Guild & { owner_id: string; roles: DiscordPermissionRole[] }>(path),
    request<Member>(path + "/members/" + identity.botUserId),
    // Recheck a previously verified subscription target with fresh overwrites.
    // Keep discovery guild-scoped, even for arbitrary user-supplied IDs.
    mode === "recheck" && channel && snowflake.test(channel)
      ? recheckChannel(request, channel)
      : request<Channel[]>(path + "/channels"),
  ]);
  if (
    server.id !== id ||
    bot.user.id !== identity.botUserId ||
    (!snowflake.test(guild) &&
      server.name.toLowerCase() !== guild.toLowerCase())
  )
    return { status: "unavailable" } as const;
  const name = channel?.replace(/^#/, "").toLowerCase();
  const entries = channels
    .flatMap((c) => {
      if (
        c.guild_id !== id ||
        !snowflake.test(c.id) ||
        ![0, 5].includes(c.type) ||
        c.nsfw ||
        !c.name ||
        (name !== undefined &&
          (snowflake.test(channel!)
            ? c.id !== channel
            : c.name.toLowerCase() !== name)) ||
        !publicChannel(id, server.roles, c.permission_overwrites)
      )
        return [];
      const permissions = (m: Member) =>
        channelPermissions({
          guildId: id,
          roles: server.roles,
          overwrites: c.permission_overwrites,
          botUserId: m.user.id,
          memberRoleIds: m.roles,
        });
      const bits = permissions(bot);
      if (
        !(bits & VIEW) ||
        (server.owner_id !== owner.user.id && !(permissions(owner) & VIEW))
      )
        return [];
      return [
        {
          channelId: c.id,
          name: c.name,
          kind: c.type === 0 ? "text" : "announcement",
          canSend: !!(bits & SEND),
          canManageWebhooks: !!(bits & WEBHOOKS),
          jumpUrl: "https://discord.com/channels/" + id + "/" + c.id,
        },
      ];
    })
    .sort((a, b) => a.channelId.localeCompare(b.channelId));
  const end = offset + 40;
  return {
    status: channel && entries.length > 1 ? "needs_clarification" : "complete",
    guildId: id,
    guildName: server.name,
    total: entries.length,
    channels: entries.slice(offset, end),
    nextOffset: entries.length > end ? end : null,
  } as const;
}
