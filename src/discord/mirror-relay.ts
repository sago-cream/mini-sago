import {
  MirrorQueue,
  type MirrorHook,
  isHumanMirrorMessage,
  sendMirrorCopy,
} from "./mirror-delivery";
import type { DiscordRequest } from "./api/request";
import type { DiscordMessageCreate as Message } from "./gateway";
import { getSocialProxyIdentity } from "./social/social-proxy";
import { chunks, label, mentions, render, uploads } from "./mirror-content";

type Endpoint = { id: string; guild_id: string };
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
  private originals = new Map<string, Entry[]>();
  private copies = new Map<string, Entry>();
  private names = new Map<string, Map<string, Set<string>>>();
  private queue = new MirrorQueue(1);
  constructor(
    private request: DiscordRequest,
    private channels: Endpoint[],
    private hooks: Map<string, MirrorHook>,
    private active: () => boolean,
  ) {}

  private enqueue(work: () => Promise<void>) {
    return this.queue.enqueue("session", async () => {
      if (this.active()) await work();
    });
  }
  private async send(
    entry: Entry,
    id: string | undefined,
    options: Parameters<typeof sendMirrorCopy>[2],
  ) {
    const target = entry.native
      ? { channelId: entry.target.id }
      : this.hooks.get(entry.target.id)!;
    for (let attempt = 0; ; attempt++) {
      if (!this.active()) throw Error();
      try {
        return await sendMirrorCopy(this.request, target, options, id);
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
    if (
      this.channels.length < 2 ||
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
      const source = this.originals.get(responseTo!)?.[0];
      if (!source || source.message.channel_id !== m.channel_id || source.bot)
        return;
    } else {
      if (!isHumanMirrorMessage(m)) return;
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
    const entries = this.channels
      .filter((c) => c.id !== m.channel_id)
      .map<Entry>((target) => ({
        message: m,
        target,
        copies: [],
        bot,
        native: bot,
        prefix: "",
      }));
    this.originals.set(m.id, entries);
    return this.enqueue(() =>
      this.forEachTarget(entries, async (entry, getFiles) => {
        const { target } = entry;
        const parentId =
          responseTo ??
          m.message_reference?.message_id ??
          m.referenced_message?.id;
        if (
          m.type === 19 ||
          responseTo ||
          (m.message_reference?.type !== 1 && parentId)
        ) {
          // A reply to a copy needs the original in its home channel
          // and the corresponding sibling copy everywhere else.
          const copy = parentId && this.copies.get(parentId);
          const siblings = parentId
            ? this.originals.get(copy ? copy.message.id : parentId)
            : undefined;
          const parent = copy || siblings?.[0];
          entry.parent =
            parent?.message.channel_id === target.id
              ? parent.message.id
              : siblings?.find((e) => e.target.id === target.id)?.copies[0];
          if (entry.parent) {
            entry.native = true;
            if (parent)
              entry.parentName = getSocialProxyIdentity(
                parent.message,
              ).username;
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
        await this.deliver(entry, getFiles);
      }),
    );
  }

  private async forEachTarget(
    entries: Entry[],
    work: (entry: Entry, getFiles: typeof uploads) => Promise<void>,
  ) {
    // Attachments are the same for all destinations. Release blobs after this event.
    let files: ReturnType<typeof uploads> | undefined;
    const getFiles: typeof uploads = (attachments) =>
      (files ??= uploads(attachments));
    for (const entry of entries) {
      if (!this.active()) break;
      try {
        await work(entry, getFiles);
      } catch {
        if (this.active())
          console.warn("Mirror delivery failed for one channel.");
      }
    }
  }

  update(change: Change) {
    const entries = this.originals.get(change.id);
    if (
      entries?.[0]?.message.channel_id !== change.channel_id ||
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
      if (this.originals.get(change.id) !== entries) return;
      await this.forEachTarget(entries, async (entry, getFiles) => {
        entry.edited = true;
        entry.message = {
          ...entry.message,
          ...change,
          author: entry.message.author,
          member: entry.message.member,
        };
        await this.deliver(entry, getFiles);
      });
    });
  }
  remove(channel: string, id: string) {
    return this.enqueue(async () => {
      const entries = this.originals.get(id);
      if (entries?.[0]?.message.channel_id === channel) {
        this.originals.delete(id);
        await this.forEachTarget(entries, (entry) => this.trim(entry, 0));
      } else {
        const copy = this.copies.get(id);
        if (copy?.target.id === channel) {
          // A local deletion detaches the entire message. Edits can reflow
          // arbitrary text across chunks, so no remaining position is safe.
          const siblings = this.originals.get(copy.message.id);
          if (siblings) siblings.splice(siblings.indexOf(copy), 1);
          for (const part of copy.copies) this.copies.delete(part);
        }
      }
    });
  }
  private async trim(entry: Entry, count: number) {
    for (const id of entry.copies.splice(count)) {
      this.copies.delete(id);
      await this.send(entry, id, {
        method: "DELETE",
      }).catch(() => {
        if (this.active()) console.warn("Mirror copy deletion failed.");
      });
    }
  }
  private async deliver(
    entry: Entry,
    getFiles: typeof uploads,
    linksOnly = false,
  ): Promise<void> {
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
      : await getFiles(files);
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
        const sent = await this.send(entry, id, {
          method: id ? "PATCH" : "POST",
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
          return await this.deliver(entry, getFiles, true);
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
          return this.deliver(entry, getFiles, linksOnly);
        }
        throw error;
      }
    }
    await this.trim(entry, parts.length);
  }
}
