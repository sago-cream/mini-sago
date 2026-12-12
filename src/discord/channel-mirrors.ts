import type { DiscordRequest } from "./api/request";
import {
  channelPermissions,
  type DiscordPermissionOverwrite,
  type DiscordPermissionRole,
} from "./api/permissions";
import type { DiscordMessageCreate } from "./gateway";
import { getSocialProxyIdentity } from "./social/social-proxy";
import {
  deferEphemeralInteraction,
  type DiscordApplicationCommandInteraction,
} from "./interactions";

type Channel = {
  id: string;
  name: string;
  type: number;
  guild_id: string;
  permission_overwrites: DiscordPermissionOverwrite[];
};
type Hook = { id: string; token: string };
type Link = {
  channels: Channel[];
  hooks: Map<string, Hook>;
  until: number;
  timer?: ReturnType<typeof setTimeout>;
  queue: Promise<void>;
};
export type MirrorInput = {
  action: "start" | "stop";
  channel?: string;
  server?: string;
  minutes?: number;
};
let gateway: ChannelMirrors | null = null;
export function registerMirrors(service: ChannelMirrors | null) {
  gateway = service;
}
export async function mirrorChannel(
  user: string,
  source: string,
  input: MirrorInput,
) {
  if (!gateway) return { status: "gateway_unavailable" };
  return gateway.run(user, source, input);
}

const durations = [5, 10, 15, 30, 60];
const required = (1n << 10n) | (1n << 11n) | (1n << 29n);
const idPattern = /^\d{17,20}$/;
const row = (...components: unknown[]) => ({ type: 1, components });
const button = (
  custom_id: string,
  label: string,
  style = 2,
  disabled = false,
) => ({ type: 2, custom_id, label, style, disabled });
type Panel = {
  id: string;
  server?: string;
  channel?: string;
  minutes: number;
  servers: number;
  channels: number;
};
const failure = "Check channel access and Manage Webhooks in both channels.";

export class ChannelMirrors {
  readonly guilds = new Map<string, string>();
  private links = new Map<string, Link>();
  private panels = new Map<string, Panel>();
  constructor(
    private request: DiscordRequest,
    private owner: string,
    private now: () => number = Date.now,
  ) {}
  reset() {
    for (const link of new Set(this.links.values())) this.end(link);
    this.guilds.clear();
    this.panels.clear();
  }
  removeGuild(id: string) {
    this.guilds.delete(id);
    for (const link of this.links.values())
      if (link.channels.some((c) => c.guild_id === id)) this.end(link);
  }
  removeChannel(id: string) {
    const link = this.links.get(id);
    if (link) this.end(link);
    this.panels.delete(id);
  }
  private async channels(guildId: string, name?: string) {
    const channels = (
      await this.request<Channel[]>(`/guilds/${guildId}/channels`)
    ).filter((c) => c.type === 0 && (!name || c.name.toLowerCase() === name));
    if (!channels.length) return [];
    const [guild, member] = await Promise.all([
      this.request<{ owner_id: string; roles: DiscordPermissionRole[] }>(
        `/guilds/${guildId}`,
      ),
      this.request<{ roles: string[] }>(
        `/guilds/${guildId}/members/${this.owner}`,
      ),
    ]);
    return channels
      .filter(
        (c) =>
          guild.owner_id === this.owner ||
          (channelPermissions({
            guildId,
            botUserId: this.owner,
            memberRoleIds: member.roles,
            roles: guild.roles,
            overwrites: c.permission_overwrites,
          }) &
            required) ===
            required,
      )
      .map((c) => ({ ...c, guild_id: guildId }));
  }
  private async resolve(raw: string, server?: string, exclude?: string) {
    const query = raw
      .trim()
      .replace(/^<#(\d+)>$/, "$1")
      .replace(/^#/, "");
    const ids = [...this.guilds]
      .filter(
        ([id, name]) =>
          !server ||
          id === server ||
          name.toLowerCase() === server.toLowerCase(),
      )
      .map(([id]) => id);
    if (idPattern.test(query)) {
      const c = await this.request<Channel>(`/channels/${query}`);
      if (!ids.includes(c.guild_id)) return [];
      return (await this.channels(c.guild_id)).filter(
        (channel) => channel.id === query && channel.id !== exclude,
      );
    }
    const matches: Channel[] = [];
    for (const id of ids) {
      let channels: Channel[];
      try {
        channels = await this.channels(id, query.toLowerCase());
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith("404 ") &&
          error.message.includes("10007")
        )
          continue;
        throw error;
      }
      matches.push(...channels.filter((c) => c.id !== exclude));
    }
    return matches;
  }
  async run(user: string, source: string, input: MirrorInput) {
    if (user !== this.owner) return { status: "forbidden" };
    const current = this.links.get(source);
    if (input.action === "stop") {
      if (!current) return { status: "inactive" };
      this.end(current);
      return { status: "stopped" };
    }
    const minutes = input.minutes ?? 5;
    if (
      !input.channel ||
      !Number.isInteger(minutes) ||
      minutes < 1 ||
      minutes > 60
    )
      return { status: "invalid_input" };
    try {
      const matches = await this.resolve(input.channel, input.server, source);
      const [from] = await this.resolve(source);
      if (!from) return { status: "source_unavailable" };
      if (!matches.length) return { status: "no_match" };
      if (matches.length !== 1)
        return {
          status: "ambiguous",
          matches: matches.map((c) => ({
            channelId: c.id,
            server: this.guilds.get(c.guild_id),
          })),
        };
      const to = matches[0];
      if (this.links.has(source) || this.links.has(to.id))
        return { status: "busy" };
      if (!this.guilds.has(from.guild_id) || !this.guilds.has(to.guild_id))
        return { status: "gateway_unavailable" };
      const link: Link = {
        channels: [from, to],
        hooks: new Map(),
        until: 0,
        queue: Promise.resolve(),
      };
      for (const c of link.channels) this.links.set(c.id, link);
      try {
        for (const c of link.channels) {
          const hook = await this.request<Hook>(`/channels/${c.id}/webhooks`, {
            method: "POST",
            body: { name: "MiniSago Mirror" },
          });
          link.hooks.set(c.id, hook);
          if (!hook.token || this.links.get(source) !== link) throw new Error();
        }
        const until = this.now() + minutes * 60000;
        for (const c of link.channels) {
          const other = c === from ? to : from;
          await this.notice(
            c.id,
            `Two-way mirror with ${this.guilds.get(other.guild_id)} / #${other.name} until <t:${Math.floor(until / 1000)}:t>. New messages and attachment links will be shared. Tag a member with @ followed by their user ID.`,
          );
          if (this.links.get(source) !== link || this.now() >= until)
            throw new Error();
        }
        link.until = until;
        link.timer = setTimeout(() => this.end(link), until - this.now());
        link.timer.unref();
        return {
          status: "started",
          channelId: to.id,
          until: new Date(until).toISOString(),
        };
      } catch {
        this.end(link);
        return { status: "setup_failed" };
      }
    } catch {
      return { status: "lookup_failed" };
    }
  }
  private notice(id: string, content: string) {
    return this.request(`/channels/${id}/messages`, {
      method: "POST",
      body: { content, allowed_mentions: { parse: [] } },
    });
  }
  private end(link: Link) {
    clearTimeout(link.timer);
    for (const c of link.channels) {
      if (this.links.get(c.id) !== link) continue;
      this.links.delete(c.id);
      this.panels.delete(c.id);
      if (link.until || link.hooks.size === 2)
        void this.notice(c.id, "Channel mirror ended.").catch(() => {});
    }
    for (const hook of link.hooks.values())
      void this.request(`/webhooks/${hook.id}`, { method: "DELETE" }).catch(
        () => console.warn("Mirror webhook cleanup failed."),
      );
    link.hooks.clear();
  }
  forward(m: DiscordMessageCreate) {
    const link = this.links.get(m.channel_id);
    if (
      !link?.until ||
      this.now() >= link.until ||
      !m.author?.id ||
      !link.channels.some(
        (c) => c.id === m.channel_id && c.guild_id === m.guild_id,
      ) ||
      m.author.bot ||
      m.webhook_id ||
      ![0, 19].includes(m.type ?? 0)
    )
      return;
    const target = link.channels.find((c) => c.id !== m.channel_id)!;
    const hook = link.hooks.get(target.id)!;
    const identity = getSocialProxyIdentity(m);
    const text = (m.content ?? "").replace(
      /(^|\s)@(\d{17,20})(?!\d)/gu,
      "$1<@$2>",
    );
    // Split at Unicode boundaries and keep mention tokens intact across Discord's limit.
    const parts: string[] = [];
    let chunk = "";
    for (const [token] of text.matchAll(/<@!?\d{17,20}>|./gsu)) {
      if (chunk.length + token.length > 2000) {
        parts.push(chunk);
        chunk = "";
      }
      chunk += token;
    }
    if (chunk.trim()) parts.push(chunk);
    for (const file of m.attachments ?? []) parts.push(file.url);
    link.queue = link.queue
      .then(async () => {
        for (const content of parts) {
          if (this.links.get(m.channel_id) !== link || this.now() >= link.until)
            return;

          const users = [
            ...new Set(
              Array.from(
                content.matchAll(/<@!?(\d{17,20})>/gu),
                (match) => match[1],
              ),
            ),
          ].slice(0, 100);
          await this.request(`/webhooks/${hook.id}/${hook.token}?wait=true`, {
            method: "POST",
            authenticated: false,
            body: {
              content,
              username: identity.username,
              avatar_url: identity.avatarUrl,
              allowed_mentions: { parse: [], users },
            },
          });
        }
      })
      .catch(() => {
        this.end(link);
      });
  }
  async handle(i: DiscordApplicationCommandInteraction) {
    const slash = i.type === 2 && i.data?.name === "mirror";
    const custom = i.data?.custom_id ?? "";
    if (!slash && !(i.type === 3 && custom.startsWith("mirror:"))) return false;
    if (slash) await deferEphemeralInteraction(i, this.request);
    else
      await this.request(`/interactions/${i.id}/${i.token}/callback`, {
        method: "POST",
        authenticated: false,
        body: { type: 6 },
      });
    const edit = (description: string, components: unknown[] = []) =>
      this.request(
        `/webhooks/${i.application_id}/${i.token}/messages/@original`,
        {
          method: "PATCH",
          authenticated: false,
          body: {
            embeds: [{ title: "Channel mirror", description, color: 0x5865f2 }],
            components,
            allowed_mentions: { parse: [] },
          },
        },
      );
    const source = i.channel_id;
    if (!source || !i.guild_id || i.member?.user?.id !== this.owner) {
      await edit("Only the bot owner can use this in a server text channel.");
      return true;
    }
    const [, id, action] = custom.split(":");
    let panel = this.panels.get(source);
    if (slash) {
      panel = { id: i.id, minutes: 5, servers: 0, channels: 0 };
      this.panels.set(source, panel);
    }
    if (!panel || (!slash && panel.id !== id)) {
      await edit("Expired. Run /mirror again.");
      return true;
    }
    const prefix = `mirror:${panel.id}:`;
    const value = i.data?.values?.[0];
    try {
      if (action === "stop" || action === "start") {
        const result = await this.run(this.owner, source, {
          action,
          channel: panel.channel,
          server: panel.server,
          minutes: panel.minutes,
        });
        if (result.status !== "started") {
          await edit(
            `Mirror: ${result.status}. ${result.status === "stopped" ? "" : failure}`,
          );
          return true;
        }
      }
      const active = this.links.get(source);
      if (active) {
        const other = active.channels.find((c) => c.id !== source)!;
        await edit(
          active.until
            ? `<#${source}> ↔ ${this.guilds.get(other.guild_id)} / #${other.name}\nEnds <t:${Math.floor(active.until / 1000)}:R>.`
            : "Starting…",
          [row(button(prefix + "stop", "Stop mirror", 4))],
        );
        return true;
      }
      if (
        slash &&
        !(await this.channels(i.guild_id)).some((c) => c.id === source)
      ) {
        await edit(failure);
        return true;
      }
      if (action === "server" && value && this.guilds.has(value)) {
        panel.server = value;
        panel.channel = undefined;
        panel.channels = 0;
      }
      if (action === "channel") panel.channel = value;
      if (action === "minutes" && durations.includes(Number(value)))
        panel.minutes = Number(value);
      if (action === "servers") panel.servers++;
      if (action === "channels") panel.channels++;
      let channels: Channel[] = [];
      let unavailable = false;
      if (panel.server) {
        try {
          channels = (await this.channels(panel.server)).filter(
            (c) => c.id !== source,
          );
        } catch {
          unavailable = true;
        }
      }
      const servers = [...this.guilds].map(([id, name]) => ({ id, name }));
      const controls = [];
      const pages = [];
      for (const [key, items, selected, page] of [
        ["server", servers, panel.server, panel.servers],
        ["channel", channels, panel.channel, panel.channels],
        [
          "minutes",
          durations.map((n) => ({ id: String(n), name: n + " min" })),
          String(panel.minutes),
          0,
        ],
      ] as const) {
        const count = Math.ceil(items.length / 25);
        const index = page % (count || 1);
        if (count > 1)
          pages.push(
            button(prefix + key + "s", `Next ${key} (${index + 1}/${count})`),
          );
        const options = items
          .slice(index * 25, index * 25 + 25)
          .map((item) => ({
            label: item.name.slice(0, 100),
            value: item.id,
            description: key === "minutes" ? undefined : item.id,
            default: item.id === selected,
          }));
        controls.push(
          row({
            type: 3,
            custom_id: prefix + key,
            placeholder: key === "minutes" ? "Duration" : "Select " + key,
            disabled: !options.length,
            options: options.length
              ? options
              : [{ label: "No available channels", value: "none" }],
          }),
        );
      }
      const target = channels.find((c) => c.id === panel.channel);
      controls.push(
        row(...pages, button(prefix + "start", "Start mirror", 1, !target)),
      );
      await edit(
        `<#${source}> ↔ ${this.guilds.get(panel.server ?? "") ?? "…"} / #${target?.name ?? "…"} · ${panel.minutes} min\n${unavailable ? failure : "Both channels will see a notice, new messages, attachment links and user mentions."}`,
        controls,
      );
    } catch {
      await edit(failure);
    }
    return true;
  }
}
