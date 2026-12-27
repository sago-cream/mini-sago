import { MEDIA_INSTRUCTIONS, PYTHON_DESCRIPTION } from "../media/instructions";
import { calendarSettings } from "../../../src/chatbot/calendar/calendar-settings";
import { appendFileSync } from "node:fs";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  handleChatbotMcpRequest,
  registerChatbotMcpSession,
} from "../../../src/chatbot/mcp";
import type {
  ChatbotMemberResult,
  ChatbotMessage,
} from "../../../contracts/worker-contract";
import { pythonToolSchema } from "../media/python";

export type PromptEvalContext = {
  calendar?: boolean;
  link?: { url: string; text: string };
  history?: Array<Pick<ChatbotMessage, "author" | "content">>;
  members?: Array<Pick<ChatbotMemberResult, "query" | "names" | "id">>;
  channels?: Array<{ name: string; id: string }>;
};

function record(
  path: string,
  tool: string,
  input: unknown,
  success = true,
  status?: string,
) {
  appendFileSync(path, `${JSON.stringify({ tool, input, success, status })}\n`);
}

export function startPromptEvalHost(
  callLog: string,
  context: PromptEvalContext = {},
) {
  const session = registerChatbotMcpSession(
    {
      ...(context.link && {
        readLink: async ({ url }: { url: string }) =>
          url === context.link!.url
            ? { status: "complete", url, text: context.link!.text }
            : { status: "unavailable" },
      }),
      ...(context.calendar && {
        calendar: {
          config: calendarSettings({
            DISCORD_CALENDAR_ID: "fixture@group.calendar.google.com",
          })!,
          call: async (name: string) =>
            name === "create_calendar_event"
              ? {
                  status: "awaiting_confirmation",
                  replyDelivered: true,
                  calendarDraftId: "fixture",
                }
              : { status: "unavailable" },
        },
      }),
      resolveContext: async () => {
        return {
          history: {
            status: "complete",
            messages: (context.history ?? []).map((message, index) => ({
              ...message,
              id: `history-${index}`,
              timestamp: "2026-08-27T00:00:00.000Z",
              attachments: [],
            })),
          },
          search: { status: "not_requested", results: [] },
          members: {
            status: "complete",
            results: (context.members ?? []).map((member) => ({
              ...member,
              mention: `<@${member.id}>`,
              avatar: {
                mediaId: `avatar-${member.id}`,
                filename: "avatar.png",
                contentType: "image/png",
              },
            })),
          },
          previousTrace: { status: "not_requested" },
        };
      },
      manageServerMemory: async (input) => {
        return {
          revision: 2,
          action: input.action,
          entryId: "mem_012345abcdef",
        };
      },
      createReminder: async (input) => {
        return {
          id: "reminder-eval",
          ...input,
          nextRunAt: input.runAt ?? "2026-08-28T00:00:00.000Z",
        };
      },
      listReminders: async () => [],
      editReminder: async () => undefined,
      cancelReminder: async () => false,
      sendChannelMessage: async (input) => {
        const channel = context.channels?.find((channel) =>
          input.channelId
            ? channel.id === input.channelId
            : channel.name === input.channel,
        );
        if (!channel)
          throw new Error("No matching channel in the evaluation fixture.");
        return {
          id: "message-eval",
          channelId: channel.id,
          channelName: channel.name,
          guildId: "guild-eval",
          jumpUrl: `https://discord.com/channels/guild-eval/${channel.id}/message-eval`,
        };
      },
    },
    { featureAccess: fixtureFeatureAccess },
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    idleTimeout: 125,
    port: 0,
    async fetch(request) {
      const message =
        request.method === "POST" ? await request.clone().json() : undefined;
      const response = await handleChatbotMcpRequest(request);
      if (message?.method === "tools/call") {
        const body = await response.clone().json();
        const result = body.result;
        const status = result?.structuredContent?.status;
        record(
          callLog,
          message.params.name,
          message.params.arguments,
          Boolean(
            result &&
            !result.isError &&
            (!status ||
              status === "complete" ||
              (status === "awaiting_confirmation" &&
                result.structuredContent.replyDelivered === true)),
          ),
          message.params.name === "read_link" && !result?.isError
            ? status
            : undefined,
        );
      }
      return response;
    },
  });
  return {
    capabilities: session.capabilities,
    url: server.url.href,
    token: session.token,
    close() {
      session.revoke();
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const callLog = process.env.MINISAGO_PROMPT_EVAL_CALL_LOG;
  if (!callLog) throw new Error("MINISAGO_PROMPT_EVAL_CALL_LOG is required");
  const mediaId = process.env.MINISAGO_PROMPT_EVAL_MEDIA_ID;
  const server = new McpServer(
    {
      name: "minisago-prompt-eval-media",
      version: "1.0.0",
    },
    { instructions: MEDIA_INSTRUCTIONS },
  );
  server.registerTool(
    "run_python",
    {
      description: PYTHON_DESCRIPTION,
      inputSchema: pythonToolSchema,
    },
    async (input) => {
      const success = Boolean(
        mediaId &&
        input.outputExtension &&
        mediaId.endsWith(`.${input.outputExtension}`),
      );
      record(callLog, "run_python", input, success);
      const value = success
        ? { status: "complete", mediaId }
        : {
            status: "unavailable",
            reason: "No matching media result in the evaluation fixture.",
          };
      return {
        content: [{ type: "text", text: JSON.stringify(value) }],
        structuredContent: value,
      };
    },
  );
  await server.connect(new StdioServerTransport());
}

// These handlers are local fixtures; no real integration or Discord action is available.
function fixtureFeatureAccess() {
  return { available: () => true, allowed: async () => true };
}
