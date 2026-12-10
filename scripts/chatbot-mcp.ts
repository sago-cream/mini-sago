import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/** No bot credentials or bearer tokens enter this provider process. */
export function createChatbotProxy(socket: string) {
  const server = new McpServer({ name: "minisago-chatbot", version: "1.0.0" });
  server.registerTool(
    "minisago_discord_tools",
    {
      description:
        "Call MiniSago Discord chatbot tools for a linked owner development thread. Use its exact T3 thread ID from the host instructions. First use action=list to discover the current authorized tool schemas, then action=call with name and arguments. Authorization and original Discord scope are rebuilt on every call. Never guess a different thread ID. open_developer_thread creates a real Discord sibling linked to T3 and preserves this session. continue_in_chat delegates already authorized remaining chat or media work to the normal chat worker; get_chat_continuation checks its origin-channel response delivery.",
      inputSchema: {
        threadId: z.string().min(1).max(500),
        action: z.enum(["list", "call"]),
        name: z.string().optional(),
        arguments: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async ({ threadId, action, name, arguments: args }) => {
      const response = await fetch("http://localhost/", {
        unix: socket,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          method: action === "list" ? "tools/list" : "tools/call",
          params: action === "list" ? {} : { name, arguments: args ?? {} },
        }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok)
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "MiniSago Discord tools unavailable or access revoked.",
            },
          ],
        };
      const result = (await response.json()) as {
        result?: Record<string, unknown>;
        error?: unknown;
      };
      return {
        isError: Boolean(result.error || result.result?.isError),
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result.result ?? result.error),
          },
        ],
      };
    },
  );
  return server;
}
if (import.meta.main) {
  const socket = process.env.MINISAGO_CHATBOT_TOOL_SOCKET?.trim();
  if (!socket?.startsWith("/"))
    throw new Error("Configure an absolute MINISAGO_CHATBOT_TOOL_SOCKET.");
  await createChatbotProxy(socket).connect(new StdioServerTransport());
}
