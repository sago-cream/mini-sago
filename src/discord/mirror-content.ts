import type { DiscordMessageCreate as Message } from "./gateway";
import type { DiscordRequest } from "./api/request";
import { createGuildMemberResolver } from "../chatbot/chatbot-context";

export function label(value: string) {
  return value.replace(/[\r\n]/g, " ").replace(/([\\`*_~|<>@\[\]])/g, "\\$1");
}

// Only expand names typed in the message itself, never in quoted snapshots.
export async function mentions(
  text: string,
  guildId: string,
  request: DiscordRequest,
  names: Map<string, Set<string>>,
) {
  const resolve = createGuildMemberResolver({
    guildId,
    discordRequest: request,
  });
  const tokens =
    /\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60\n]*\x60|(?:^|\s)@([\p{L}\p{M}\p{N}_.-]+)/gu;
  const ids = new Map<string, string>();
  let searches = 0;
  for (const [, raw] of text.matchAll(tokens)) {
    if (!raw) continue;
    const name = raw.replace(/\.+$/, "");
    const key = name.toLowerCase();
    if (!name || ids.has(name) || ["everyone", "here"].includes(key)) continue;
    if (/^\d{17,20}$/.test(name)) {
      ids.set(name, name);
      continue;
    }
    const seen = names.get(key);
    if (seen) {
      if (seen.size === 1) ids.set(name, [...seen][0]);
      continue;
    }
    if (++searches > 5) continue;
    const member = await resolve(name).catch(() => undefined);
    if (
      member?.user?.id &&
      [member.nick, member.user.username, member.user.global_name].some(
        (n) => n?.toLowerCase() === key,
      )
    )
      ids.set(name, member.user.id);
  }
  return text.replace(tokens, (token, raw?: string) => {
    const name = raw?.replace(/\.+$/, "");
    const id = name && ids.get(name);
    return id ? token.replace("@" + name, "<@" + id + ">") : token;
  });
}

function quote(kind: string, text: string) {
  return (
    `-# ↪ ${kind}\n` +
    text
      .split("\n")
      .map((line) => "> " + line)
      .join("\n")
  );
}

export function render(m: Message, text: string) {
  const lines: string[] = text ? [text] : [];
  const files = [...(m.attachments ?? [])];
  const images = new Set<string>();
  function stickers(items: Message["sticker_items"]) {
    for (const s of items ?? []) {
      lines.push(quote("Sticker", s.name ?? "Sticker"));
      if (!s.id) continue;
      if (s.format_type === 3)
        lines.push(`<https://cdn.discordapp.com/stickers/${s.id}.json>`);
      else
        images.add(
          s.format_type === 4
            ? `https://media.discordapp.net/stickers/${s.id}.gif`
            : `https://cdn.discordapp.com/stickers/${s.id}.png`,
        );
    }
  }
  stickers(m.sticker_items);
  for (const { message: s } of m.message_snapshots ?? []) {
    lines.push(
      quote(
        "Forwarded",
        s.content ||
          s.embeds?.[0]?.description ||
          s.embeds?.[0]?.title ||
          "Forwarded media",
      ),
    );
    files.push(...(s.attachments ?? []));
    stickers(s.sticker_items);
  }
  if (m.poll)
    lines.push(
      quote(
        "Poll",
        [
          m.poll.question?.text,
          ...(m.poll.answers ?? []).map(
            (a) => a.poll_media?.text ?? a.poll_media?.emoji?.name,
          ),
        ]
          .filter(Boolean)
          .join("\n") || "Poll",
      ),
    );
  if (!text && !files.length && m.embeds?.length)
    for (const e of m.embeds)
      lines.push(
        quote(
          "Embed",
          [e.title, e.description, e.url, e.image?.url]
            .filter(Boolean)
            .join("\n") || "Embedded media",
        ),
      );
  if (m.components?.length)
    lines.push(
      quote(
        "Interactive message",
        "Controls available in the original channel",
      ),
    );
  if (!lines.length && !files.length)
    lines.push(
      quote(
        m.message_reference?.type === 1 ? "Forwarded" : "Message",
        "Preview unavailable",
      ),
    );
  const content = lines
    .join("\n")
    .replace(/<(a?):(\w+):(\d{17,20})>/g, (_, animated, name, id) => {
      const url = `https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "png"}`;
      images.add(url);
      return ":" + name + ":";
    });
  return { content, files, images: [...images] };
}

export function chunks(text: string, limit = 2000) {
  const parts: string[] = [];
  let chunk = "";
  for (const [token] of text.matchAll(/<@!?\d{17,20}>|./gsu)) {
    if (chunk.length + token.length > limit) {
      if (chunk.trim()) parts.push(chunk);
      chunk = "";
    }
    chunk += token;
  }
  if (chunk.trim()) parts.push(chunk);
  return parts;
}

export async function uploads(files: NonNullable<Message["attachments"]>) {
  const blobs: { file: Blob; name: string }[] = [];
  const links: string[] = [];
  let remaining = 10 * 1024 * 1024;
  for (const f of files) {
    try {
      const url = new URL(f.url);
      if (
        url.origin !== "https://cdn.discordapp.com" ||
        !url.pathname.startsWith("/attachments/") ||
        f.size > remaining ||
        blobs.length >= 10
      )
        throw Error();
      const res = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok || Number(res.headers.get("content-length")) > remaining)
        throw Error();
      const file = await res.blob();
      if (file.size > remaining) throw Error();
      remaining -= file.size;
      blobs.push({ file, name: f.filename });
    } catch {
      links.push(f.url);
    }
  }
  return { blobs, links };
}
