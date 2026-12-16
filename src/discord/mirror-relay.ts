import type { DiscordRequest } from "./api/request";
import type { DiscordMessageCreate as Message } from "./gateway";
import { getSocialProxyIdentity } from "./social/social-proxy";
import { chunks, label, mentions, render, uploads } from "./mirror-content";

type Endpoint = { id: string; guild_id: string };
type Hook = { id: string; token: string };
type Entry = {
  message: Message;
  copies: string[];
  target: Endpoint;
  bot: boolean;
  native: boolean;
  parent?: string;
  prefix: string;
  edited?: boolean;
  parentName?: string;
};
type Change = Partial<Message> & Pick<Message, "id" | "channel_id">;

export class MirrorRelay {
  private originals = new Map<string, Entry>();
  private copies = new Map<string, Entry>();
  private names = new Map<string, Map<string, Set<string>>>();
  private queue = Promise.resolve();
  constructor(
    private request: DiscordRequest,
    private channels: Endpoint[],
    private hooks: Map<string, Hook>,
    private active: () => boolean,
  ) {}

  private enqueue(work: () => Promise<void>) {
    this.queue = this.queue
      .then(async () => {
        if (this.active()) await work();
      })
      .catch(() => {
        // REST errors may contain a webhook token. Never log the raw error.
        if (this.active())
          console.warn("Mirror delivery failed; continuing session.");
      });
    return this.queue;
  }
  private async send(path: string, options: Parameters<DiscordRequest>[1]) {
    for (let attempt = 0; ; attempt++) {
      if (!this.active()) throw Error();
      try {
        return await this.request<{ id: string }>(path, options);
      } catch (error) {
        // Only retry explicit transient responses. An interrupted POST may have succeeded.
        if (
          attempt >= 2 ||
          !(error instanceof Error) ||
          !/^5\d\d\b/.test(error.message)
        )
          throw error;
        await Bun.sleep(250 * 2 ** attempt);
      }
    }
  }
  isHumanReply(id: string) {
    const entry = this.copies.get(id);
    return entry?.native && !entry.bot;
  }
  forward(m: Message, responseTo?: string) {
    const target = this.channels.find((c) => c.id !== m.channel_id);
    if (
      !target ||
      !this.active() ||
      !this.channels.some(
        (c) => c.id === m.channel_id && c.guild_id === m.guild_id,
      ) ||
      !m.author?.id ||
      m.webhook_id ||
      this.originals.has(m.id)
    )
      return;
    const bot = !!responseTo;
    if (bot) {
      const source = this.originals.get(responseTo!);
      if (!source || source.message.channel_id !== m.channel_id || source.bot)
        return;
    } else {
      if (m.author.bot || ![0, 19].includes(m.type ?? 0)) return;
      const names =
        this.names.get(m.channel_id) ?? new Map<string, Set<string>>();
      this.names.set(m.channel_id, names);
      for (const name of [
        m.member?.nick,
        m.author.global_name,
        m.author.username,
      ]) {
        if (!name) continue;
        const key = name.toLowerCase();
        const ids = names.get(key) ?? new Set<string>();
        ids.add(m.author.id);
        names.set(key, ids);
      }
    }
    const entry: Entry = {
      message: m,
      target,
      copies: [],
      bot,
      native: bot,
      prefix: "",
    };
    this.originals.set(m.id, entry);
    return this.enqueue(async () => {
      const parentId =
        responseTo ??
        m.message_reference?.message_id ??
        m.referenced_message?.id;
      if (
        m.type === 19 ||
        responseTo ||
        (m.message_reference?.type !== 1 && parentId)
      ) {
        const original = parentId && this.originals.get(parentId);
        const copy = parentId && this.copies.get(parentId);
        if (original && original.target.id === target.id)
          entry.parent = original.copies[0];
        if (copy && copy.message.channel_id === target.id)
          entry.parent = copy.message.id;
        if (entry.parent) {
          entry.native = true;
          const parent = original || copy;
          if (parent)
            entry.parentName = getSocialProxyIdentity(parent.message).username;
        } else {
          const name =
            m.referenced_message?.member?.nick ||
            m.referenced_message?.author?.global_name ||
            m.referenced_message?.author?.username;
          entry.prefix = name
            ? `-# ↪ Replying to ${label(name)} · outside mirror\n`
            : "-# ↪ Reply outside mirror\n";
        }
      }
      await this.deliver(entry);
    });
  }

  update(change: Change) {
    const entry = this.originals.get(change.id);
    if (
      !entry ||
      entry.message.channel_id !== change.channel_id ||
      ![
        "content",
        "attachments",
        "sticker_items",
        "message_snapshots",
        "poll",
        "components",
      ].some((k) => k in change)
    )
      return;
    return this.enqueue(async () => {
      if (this.originals.get(change.id) !== entry) return;
      entry.edited = true;
      entry.message = {
        ...entry.message,
        ...change,
        author: entry.message.author,
        member: entry.message.member,
      };
      await this.deliver(entry);
    });
  }
  remove(channel: string, id: string) {
    return this.enqueue(async () => {
      const entry = this.originals.get(id);
      if (entry && entry.message.channel_id === channel) {
        this.originals.delete(id);
        await this.trim(entry, 0);
      } else {
        const copy = this.copies.get(id);
        if (copy?.target.id === channel) {
          // A local deletion detaches the entire message. Edits can reflow
          // arbitrary text across chunks, so no remaining position is safe.
          this.originals.delete(copy.message.id);
          for (const part of copy.copies) this.copies.delete(part);
        }
      }
    });
  }
  private path(entry: Entry, id?: string) {
    if (entry.native)
      return (
        "/channels/" + entry.target.id + "/messages" + (id ? "/" + id : "")
      );
    const hook = this.hooks.get(entry.target.id)!;
    return (
      `/webhooks/${hook.id}/${hook.token}` +
      (id ? "/messages/" + id : "?wait=true")
    );
  }
  private async trim(entry: Entry, count: number) {
    for (const id of entry.copies.splice(count)) {
      this.copies.delete(id);
      await this.send(this.path(entry, id), {
        method: "DELETE",
        authenticated: entry.native,
      }).catch(() => {
        if (this.active()) console.warn("Mirror copy deletion failed.");
      });
    }
  }
  private async deliver(entry: Entry, linksOnly = false): Promise<void> {
    const { message: m, target, bot, native } = entry;
    const identity = getSocialProxyIdentity(m);
    const prefix =
      entry.prefix +
      (native && !bot ? "**" + label(identity.username) + "** · " : "");
    const text = bot
      ? (m.content ?? "")
      : await mentions(
          m.content ?? "",
          target.guild_id,
          this.request,
          this.names.get(target.id) ?? new Map(),
        );
    const { content, files, images } = render(m, text);
    const { blobs, links } = linksOnly
      ? { blobs: [], links: files.map((f) => f.url) }
      : await uploads(files);
    const previews = linksOnly ? [] : images.slice(0, 10);
    const parts = chunks(
      [content, ...links, ...images.slice(previews.length)]
        .filter(Boolean)
        .join("\n"),
      2000 - prefix.length,
    );
    if (!parts.length) parts.push("");
    for (const [index, part] of parts.entries()) {
      const id = entry.copies[index];
      const users =
        bot || id || entry.edited
          ? []
          : [
              ...new Set(
                Array.from(
                  text.matchAll(/<@!?(\d{17,20})>/gu),
                  (match) => match[1],
                ).filter(
                  (user) =>
                    part.includes("<@" + user + ">") ||
                    part.includes("<@!" + user + ">"),
                ),
              ),
            ].slice(0, 100);
      const body = {
        content: prefix + part,
        ...(!native && !id
          ? { username: identity.username, avatar_url: identity.avatarUrl }
          : {}),
        ...(entry.parent && !index && !id
          ? {
              message_reference: {
                message_id: entry.parent,
                fail_if_not_exists: false,
              },
            }
          : {}),
        allowed_mentions: { parse: [], users, replied_user: false },
        embeds: index ? [] : previews.map((url) => ({ image: { url } })),
        attachments: index
          ? []
          : blobs.map(({ name }, id) => ({ id, filename: name })),
      };
      let formData: FormData | undefined;
      if (!index && blobs.length) {
        formData = new FormData();
        formData.append("payload_json", JSON.stringify(body));
        for (const [i, { file, name }] of blobs.entries())
          formData.append("files[" + i + "]", file, name);
      }
      try {
        const sent = await this.send(this.path(entry, id), {
          method: id ? "PATCH" : "POST",
          authenticated: native,
          ...(formData ? { formData } : { body }),
        });
        if (!id && sent?.id) {
          entry.copies.push(sent.id);
          this.copies.set(sent.id, entry);
        }
      } catch (error) {
        if (
          !linksOnly &&
          !index &&
          (formData || images.length) &&
          error instanceof Error &&
          /^(400|403|413)\b/.test(error.message)
        )
          return await this.deliver(entry, true);
        if (
          !id &&
          !index &&
          entry.parent &&
          error instanceof Error &&
          /^(400|403|404)\b/.test(error.message)
        ) {
          const name = label(entry.parentName || "message");
          const link = `https://discord.com/channels/${target.guild_id}/${target.id}/${entry.parent}`;
          entry.prefix = `-# ↪ Replying to [${name}](<${link}>)\n`;
          entry.parent = undefined;
          entry.native = bot;
          return this.deliver(entry, linksOnly);
        }
        throw error;
      }
    }
    await this.trim(entry, parts.length);
  }
}
