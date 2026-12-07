import { chmodSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { getChatbotAccessConfig } from "./access";
import { savedDeveloperToolThread, withDeveloperMcpSession } from "./chatbot";
import type { DiscordMessage, DiscordRequest } from "./chatbot-context";
import { handleChatbotMcpRequest } from "./mcp";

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
        message.webhook_id
      )
        return new Response(null, { status: 403 });
      const bot = await discord<{ id: string }>("/users/@me");
      let response: Response | undefined;
      await withDeveloperMcpSession(
        { ...message, guild_id: task.guildId, member },
        bot.id,
        discord,
        access,
        async (session) => {
          // Recheck after rebuilding context; ending a thread revokes its next call immediately.
          if (resolveThread(call.threadId)?.threadId !== task.threadId)
            throw new Error("Development thread ended.");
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
