import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { getChatbotAccessConfig } from "./access";
import {
  handleChatbotMention,
  postChatbotResponse,
  savedDeveloperToolThread,
  withDeveloperMcpSession,
} from "./chatbot";
import type { DiscordMessage, DiscordRequest } from "./chatbot-context";
import { handleChatbotMcpRequest } from "./mcp";
import { getFeatureAvailabilityStore } from "../discord/feature-availability";

type Continuation = {
  id: string;
  scope: string;
  key: string;
  status: "accepted" | "delivered" | "finished" | "failed";
  reply?: string;
  expiresAt: number;
};
const continuationLimit = 128;
const continuationRetention = 60 * 60_000;

const input = z.object({
  threadId: z.string().min(1).max(500),
  method: z.enum(["tools/list", "tools/call"]),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** Socket access is owner authority. Never expose this endpoint on a public listener. */
export function developerToolHandler(
  discord: DiscordRequest,
  resolveThread = savedDeveloperToolThread,
) {
  // The worker owns one complete request. Never hold the MCP HTTP call open
  // for its lifetime, or replay an uncertain mutation on timeout.
  const continuations = new Map<string, Continuation>();
  const publicStatus = ({ id, status, reply }: Continuation) => ({
    id,
    status,
    ...(reply !== undefined ? { reply } : {}),
  });
  return async (request: Request) => {
    try {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      if (Number(request.headers.get("content-length")) > 100_000)
        return new Response(null, { status: 413 });
      const raw = await request.text();
      if (raw.length > 100_000) return new Response(null, { status: 413 });
      const call = input.parse(JSON.parse(raw));
      const access = getChatbotAccessConfig();
      const task = resolveThread(call.threadId);
      if (
        !task?.t3 ||
        !task.source ||
        task.requesterUserId !== access.ownerUserId ||
        task.t3.url !== process.env.MINISAGO_T3_URL?.trim()
      )
        return new Response(null, { status: 403 });
      const channel = await discord<{ guild_id?: string }>(
        `/channels/${task.source.channelId}`,
      );
      const codingChannel = await discord<{ guild_id?: string }>(
        `/channels/${task.threadId}`,
      );
      if (
        channel.guild_id !== task.guildId ||
        codingChannel.guild_id !== task.guildId
      )
        return new Response(null, { status: 403 });
      const member = await discord<{
        user: { id: string; bot?: boolean };
        roles: string[];
      }>(`/guilds/${task.guildId}/members/${task.requesterUserId}`);
      if (member.user.id !== access.ownerUserId || member.user.bot)
        return new Response(null, { status: 403 });
      const message = await discord<DiscordMessage>(
        `/channels/${task.source.channelId}/messages/${task.source.messageId}`,
      );
      if (
        message.id !== task.source.messageId ||
        message.channel_id !== task.source.channelId ||
        message.author?.id !== task.requesterUserId ||
        message.author.bot ||
        message.webhook_id
      )
        return new Response(null, { status: 403 });
      const bot = await discord<{ id: string }>("/users/@me");
      const original = { ...message, guild_id: task.guildId, member };
      const scope = JSON.stringify([
        task.id,
        task.threadId,
        task.t3.threadId,
        task.requesterUserId,
        task.source,
      ]);
      const stillLinked = () => {
        const current = resolveThread(call.threadId);
        return (
          current?.id === task.id &&
          current.threadId === task.threadId &&
          current.t3?.threadId === task.t3?.threadId &&
          current.t3?.url === process.env.MINISAGO_T3_URL?.trim() &&
          current.requesterUserId === task.requesterUserId &&
          current.guildId === task.guildId &&
          current.source?.messageId === task.source?.messageId &&
          current.source?.channelId === task.source?.channelId &&
          getChatbotAccessConfig().ownerUserId === task.requesterUserId
        );
      };
      let response: Response | undefined;
      await withDeveloperMcpSession(
        original,
        bot.id,
        discord,
        access,
        async (session) => {
          // Recheck after rebuilding context; ending a thread revokes its next call immediately.
          if (!stillLinked()) throw new Error("Development thread ended.");
          response = await handleChatbotMcpRequest(
            new Request("http://localhost/api/chatbot/mcp", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${session.token}`,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: call.method,
                params: call.params,
              }),
            }),
          );
        },
        { threadId: task.threadId, repository: task.repository },
        {
          continueInChat: async ({ task: remainingTask, sourceMessageId }) => {
            const key = JSON.stringify([remainingTask, sourceMessageId]);
            for (const [id, entry] of continuations) {
              if (entry.expiresAt <= Date.now()) continuations.delete(id);
            }
            const existing = () =>
              [...continuations.values()].find(
                (entry) => entry.scope === scope && entry.key === key,
              );
            const previous = existing();
            if (previous) return publicStatus(previous);
            let reference = original.referenced_message;
            if (sourceMessageId) {
              // A source message is data, not a new identity or destination.
              // Limit lookup to the already verified origin channel.
              reference = await discord<DiscordMessage>(
                `/channels/${original.channel_id}/messages/${sourceMessageId}`,
              );
              if (
                reference.id !== sourceMessageId ||
                reference.channel_id !== original.channel_id ||
                (reference.guild_id && reference.guild_id !== task.guildId)
              )
                return {
                  status: "unavailable",
                  error: "Source message is not in the origin channel.",
                };
            }
            if (!stillLinked()) return { status: "forbidden" };
            const duplicate = existing();
            if (duplicate) return publicStatus(duplicate);
            if (continuations.size >= continuationLimit)
              return {
                status: "unavailable",
                error: "Chat continuation capacity exhausted.",
              };
            const entry: Continuation = {
              id: randomUUID(),
              scope,
              key,
              status: "accepted",
              expiresAt: Number.POSITIVE_INFINITY,
            };
            continuations.set(entry.id, entry);
            const continuationMessage = {
              ...original,
              referenced_message: reference,
            };
            void handleChatbotMention({
              message: continuationMessage,
              botUserId: bot.id,
              discordRequest: discord,
              accessConfig: access,
              featureAvailability: getFeatureAvailabilityStore(),
              invocation: {
                request: remainingTask,
                addressingMode: "continuation",
                chatOnly: true,
                recentContext: true,
                respond: async (content, files) => {
                  await postChatbotResponse(original, content, discord, files);
                  entry.reply = Array.isArray(content)
                    ? content.join("\n\n")
                    : (content ?? "");
                  entry.status = "delivered";
                },
              },
              executionOptions: { lazyPreviousTrace: true },
            })
              .then((handled) => {
                if (entry.status === "accepted")
                  entry.status = handled ? "finished" : "failed";
              })
              .catch(() => {
                entry.status = "failed";
              })
              .finally(() => {
                entry.expiresAt = Date.now() + continuationRetention;
              });
            return { id: entry.id, status: "accepted" };
          },
          getChatContinuation: (id) => {
            const entry = continuations.get(id);
            return entry?.scope === scope && entry.expiresAt > Date.now()
              ? publicStatus(entry)
              : { status: "unknown" };
          },
        },
      );
      return response ?? new Response(null, { status: 503 });
    } catch {
      return Response.json(
        { error: "Developer tools unavailable for this context." },
        { status: 403 },
      );
    }
  };
}

export function startDeveloperToolSocket(discord: DiscordRequest) {
  const socket = process.env.MINISAGO_CHATBOT_TOOL_SOCKET?.trim();
  if (!socket) return;
  if (!isAbsolute(socket))
    throw new Error("MINISAGO_CHATBOT_TOOL_SOCKET must be absolute.");
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const server = Bun.serve({
    unix: socket,
    maxRequestBodySize: 100_000,
    fetch: developerToolHandler(discord),
  });
  chmodSync(socket, 0o600);
  return server;
}
