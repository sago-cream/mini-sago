import { isFxLabChannel } from "./fx-lab/channel";
import { createMirrorHook, type MirrorHook } from "./mirror-delivery";
import type { DiscordRequest } from "./api/request";
import {
  channelPermissions,
  type DiscordPermissionOverwrite,
  type DiscordPermissionRole,
} from "./api/permissions";
import type { DiscordMessageCreate } from "./gateway";
import { MirrorRelay } from "./mirror-relay";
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
type Link = {
  channels: Channel[];
  hooks: Map<string, MirrorHook>;
  until: number;
  timer?: ReturnType<typeof setTimeout>;
  relay?: MirrorRelay;
};
type Destination = { channel: string; server?: string };
export type MirrorInput = {
  destinations?: Destination[];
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
  selected: Channel[];
  id: string;
  server?: string;
  channel?: string;
  minutes: number;
  servers: number;
  channels: number;
};
const failure = "Check channel access and Manage Webhooks in every channel.";
const maxDestinations = 9;

export class ChannelMirrors {
  readonly guilds = new Map<string, string>();
  private links = new Map<string, Link>();
  private recentHooks = new Set<string>();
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
    const destinations =
      input.destinations ??
      (input.channel ? [{ channel: input.channel, server: input.server }] : []);
    if (
      !destinations.length ||
      destinations.length > maxDestinations ||
      (input.destinations && (input.channel || input.server)) ||
      !Number.isInteger(minutes) ||
      minutes < 1 ||
      minutes > 60
    )
      return { status: "invalid_input" };
    try {
      const [from] = await this.resolve(source);
      if (!from) return { status: "source_unavailable" };
      const channels = [from];
      for (const { channel, server } of destinations) {
        const matches = await this.resolve(channel, server, source);
        if (!matches.length) return { status: "no_match", channel };
        if (matches.length !== 1)
          return {
            status: "ambiguous",
            channel,
            matches: matches.map((c) => ({
              channelId: c.id,
              server: this.guilds.get(c.guild_id),
            })),
          };
        const to = matches[0];
        if (channels.some((c) => c.id === to.id))
          return { status: "invalid_input" };
        channels.push(to);
      }
      if (channels.some((c) => this.links.has(c.id))) return { status: "busy" };
      if (channels.some((c) => !this.guilds.has(c.guild_id)))
        return { status: "gateway_unavailable" };
      const eligible = () =>
        !channels.some((c) => isFxLabChannel(c.guild_id, c.id));
      if (!eligible()) return { status: "fx_lab_channel" };
      const link: Link = {
        channels,
        hooks: new Map(),
        until: 0,
      };
      for (const c of link.channels) this.links.set(c.id, link);
      try {
        for (const c of link.channels) {
          const hook = await createMirrorHook(
            this.request,
            c.id,
            "MiniSago Mirror",
          );
          link.hooks.set(c.id, hook);
          this.recentHooks.add(hook.id);
          if (this.recentHooks.size > 256)
            this.recentHooks.delete(this.recentHooks.values().next().value!);
          if (!hook.token || this.links.get(source) !== link) throw new Error();
        }
        const until = this.now() + minutes * 60000;
        for (const c of link.channels) {
          const peers = this.describe(channels, c.id);
          await this.notice(
            c.id,
            `Mirror with ${peers} until <t:${Math.floor(until / 1000)}:t>. New messages, files, MiniSago answers, edits and deletions are shared while active. Tag a participant with @name or @userID.`,
          );
          if (this.links.get(source) !== link || this.now() >= until)
            throw new Error();
        }
        link.until = until;
        link.relay = new MirrorRelay(
          this.request,
          link.channels,
          link.hooks,
          () =>
            this.links.get(source) === link && this.now() < until && eligible(),
        );
        link.timer = setTimeout(() => this.end(link), until - this.now());
        link.timer.unref();
        return {
          status: "started",
          channelId: channels[1].id,
          channelIds: channels.slice(1).map((c) => c.id),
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
  private describe(channels: Channel[], exclude?: string) {
    return channels
      .filter((c) => c.id !== exclude)
      .map((c) => `${this.guilds.get(c.guild_id)?.slice(0, 80)} / #${c.name}`)
      .join(", ");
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
      if (link.until || link.hooks.size === link.channels.length)
        void this.notice(c.id, "Channel mirror ended.").catch(() => {});
    }
    for (const hook of link.hooks.values())
      void this.request(`/webhooks/${hook.id}`, { method: "DELETE" }).catch(
        () => console.warn("Mirror webhook cleanup failed."),
      );
    link.hooks.clear();
  }
  isMirrorWebhook(id?: string) {
    return !!id && this.recentHooks.has(id);
  }
  relay(channel: string) {
    return this.links.get(channel)?.relay;
  }
  forward(m: DiscordMessageCreate) {
    return this.relay(m.channel_id)?.forward(m);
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
      panel = { selected: [], id: i.id, minutes: 5, servers: 0, channels: 0 };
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
          destinations: [
            ...panel.selected.map((c) => ({
              channel: c.id,
              server: c.guild_id,
            })),
            ...(panel.channel
              ? [{ channel: panel.channel, server: panel.server }]
              : []),
          ],
          minutes: panel.minutes,
        });
        if (result.status !== "started") {
          await edit(
            result.status === "fx_lab_channel"
              ? "FX Lab rooms already share messages through their own relay."
              : `Mirror: ${result.status}. ${result.status === "stopped" ? "" : failure}`,
          );
          return true;
        }
      }
      const active = this.links.get(source);
      if (active) {
        await edit(
          active.until
            ? `<#${source}> ↔ ${this.describe(active.channels, source)}\nEnds <t:${Math.floor(active.until / 1000)}:R>.`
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
      if (action === "undo") panel.selected.pop();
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
            (c) =>
              c.id !== source &&
              !panel!.selected.some((item) => item.id === c.id),
          );
        } catch {
          unavailable = true;
        }
      }
      if (action === "add" && panel.selected.length < maxDestinations - 1) {
        const index = channels.findIndex((c) => c.id === panel!.channel);
        if (index >= 0) {
          panel.selected.push(channels.splice(index, 1)[0]);
          panel.channel = undefined;
        }
      }
      if (!channels.some((c) => c.id === panel.channel))
        panel.channel = undefined;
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
        row(
          ...pages,
          button(
            prefix + "add",
            "Add another",
            2,
            !target || panel.selected.length >= maxDestinations - 1,
          ),
          button(prefix + "undo", "Undo add", 2, !panel.selected.length),
          button(
            prefix + "start",
            "Start mirror",
            1,
            !target && !panel.selected.length,
          ),
        ),
      );
      await edit(
        `<#${source}> ↔ ${this.describe([...panel.selected, ...(target ? [target] : [])]) || "…"} · ${panel.minutes} min\n${unavailable ? failure : "All channels share new messages, files, MiniSago answers, mentions, edits and deletions while active."}`,
        controls,
      );
    } catch {
      await edit(failure);
    }
    return true;
  }
}
