import type { DiscordMessage, DiscordRequest } from "./chatbot-context";
import type { ChatbotOutgoingFile } from "../../contracts/worker-contract";
import type { ActiveTurn, ActiveTurns } from "./active-turn";
export const DISCORD_MESSAGE_LIMIT = 2000;
const THREAD_THRESHOLD = 15;

export function formatDiscordAnswer(content: string) {
  const normalized = content.trim();

  if (!normalized) {
    return "我剛剛腦袋一片空白 再問我一次";
  }

  return normalized;
}

function splitDiscordAnswer(content: string) {
  const parts: string[] = [];
  let part: string[] = [];
  let fence: { marker: string; length: number } | undefined;

  const flush = () => {
    const value = part.join("\n").trim();
    if (value) {
      parts.push(value);
    }
    part = [];
  };

  for (const line of content.split(/\r?\n/u)) {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/u);

    if (fence) {
      part.push(line);
      const closingFence = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/u)?.[1];
      if (
        closingFence?.startsWith(fence.marker) &&
        closingFence.length >= fence.length
      ) {
        fence = undefined;
      }
      continue;
    }

    if (fenceMatch?.[1]) {
      fence = {
        marker: fenceMatch[1][0]!,
        length: fenceMatch[1].length,
      };
      part.push(line);
      continue;
    }

    if (line.trim()) {
      part.push(line);
    } else {
      flush();
    }
  }

  flush();
  return parts;
}

function splitLongPart(remaining: string) {
  const parts: string[] = [];
  while (remaining.length > DISCORD_MESSAGE_LIMIT) {
    const window = remaining.slice(0, DISCORD_MESSAGE_LIMIT);
    // Prefer a natural break without sending a tiny introductory message.
    const boundary = ["\n\n", "\n", " "]
      .map((separator) => window.lastIndexOf(separator))
      .find((index) => index >= DISCORD_MESSAGE_LIMIT / 2);
    let end = boundary ?? DISCORD_MESSAGE_LIMIT;
    if (/[\uD800-\uDBFF]/u.test(window[end - 1]!)) end--;
    const part = remaining.slice(0, end).trimEnd();
    if (part) parts.push(part);
    remaining = remaining.slice(end).trimStart();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

export function formatDiscordAnswers(content: string) {
  return splitDiscordAnswer(formatDiscordAnswer(content)).flatMap(
    splitLongPart,
  );
}

function replyBody(message: DiscordMessage, content: string | null) {
  return {
    ...(content ? { content } : {}),
    message_reference: {
      message_id: message.id,
      fail_if_not_exists: false,
    },
    allowed_mentions: {
      parse: [],
      replied_user: true,
    },
  };
}

function channelMessageBody(content: string | null) {
  return {
    ...(content ? { content } : {}),
    allowed_mentions: {
      parse: [],
    },
  };
}

function messageUpload(body: unknown, files: ChatbotOutgoingFile[]) {
  if (!files.length) return undefined;
  const form = new FormData();
  form.append("payload_json", JSON.stringify(body));
  for (const [index, file] of files.entries()) {
    form.append(
      `files[${index}]`,
      new Blob([Buffer.from(file.data, "base64")], { type: file.contentType }),
      file.filename,
    );
  }
  return form;
}

export async function postChatbotResponse(
  message: DiscordMessage,
  content: string | string[] | null,
  discordRequest: DiscordRequest,
  files: ChatbotOutgoingFile[] = [],
  latestMessageId?: () => string | undefined,
  onResponse?: (sent: DiscordMessage) => void,
  turn?: ActiveTurn,
  activeTurns?: ActiveTurns,
) {
  let contents = Array.isArray(content) ? [...content] : [content];
  let destination = message.channel_id;
  if (turn?.signal.aborted) return;
  if (contents.length > THREAD_THRESHOLD && message.guild_id) {
    const channel = await discordRequest<{ type: number }>(
      `/channels/${destination}`,
    ).catch(() => undefined);
    if (turn?.signal.aborted) return;
    if (channel && [0, 5].includes(channel.type)) {
      const notice = await discordRequest<DiscordMessage>(
        `/channels/${destination}/messages`,
        {
          method: "POST",
          retrySignal: turn?.signal,
          body: replyBody(
            message,
            "這篇回覆很長，我會開個討論串把完整內容貼在裡面。",
          ),
        },
      );
      if (turn?.signal.aborted) return;
      const thread = await discordRequest<{ id: string }>(
        `/channels/${destination}/messages/${notice.id}/threads`,
        {
          method: "POST",
          retrySignal: turn?.signal,
          body: { name: "完整回覆", auto_archive_duration: 1440 },
        },
      ).catch(() => undefined);
      if (thread?.id) {
        destination = thread.id;
        if (turn) activeTurns?.bind(destination, turn);
      } else if (!turn?.signal.aborted) {
        await discordRequest(`/channels/${destination}/messages`, {
          method: "POST",
          retrySignal: turn?.signal,
          body: channelMessageBody("討論串沒開成，我會把段落合併後貼在這裡。"),
        });
      }
    }
    if (
      destination === message.channel_id &&
      ![10, 11, 12].includes(channel?.type ?? -1)
    )
      contents = splitLongPart(contents.join("\n\n"));
  }

  let canPostDirectly = false;

  if (destination !== message.channel_id) canPostDirectly = true;
  else if (latestMessageId) {
    canPostDirectly = latestMessageId() === message.id;
  } else
    try {
      const latestMessages = await discordRequest<DiscordMessage[]>(
        `/channels/${message.channel_id}/messages?limit=1`,
      );
      canPostDirectly = latestMessages[0]?.id === message.id;
    } catch {
      // A reply keeps the relationship clear when the latest message is unknown.
    }

  for (let index = 0; index < contents.length; index++) {
    if (turn?.signal.aborted) return;
    if (turn?.compact && contents.length - index > 1) {
      contents.splice(
        index,
        contents.length - index,
        ...splitLongPart(contents.slice(index).join("\n\n")),
      );
      turn.compact = false;
    }
    const content = contents[index] ?? null;
    const body =
      canPostDirectly || index > 0
        ? channelMessageBody(content)
        : replyBody(message, content);
    const uploadFiles = index === 0 ? files : [];
    const formData = messageUpload(body, uploadFiles);
    const sent = await discordRequest<DiscordMessage>(
      `/channels/${destination}/messages`,
      {
        method: "POST",
        retrySignal: turn?.signal,
        ...(formData ? { formData } : { body }),
      },
    );
    if (sent?.id && destination === message.channel_id) onResponse?.(sent);
  }
}
