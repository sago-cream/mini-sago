import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { DeveloperThreadStore } from "./developer-thread-store";
import type { DiscordRequest } from "./chatbot-context";

test("stdio proxy rebuilds original Discord tools after restart and revokes ended tasks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "developer-tools-"));
  const old = { ...process.env };
  const guild = "1282936453134815275",
    channel = "1290252977621176361",
    owner = "917446775873343600";
  process.env.MINISAGO_DEVELOPER_THREADS_PATH = join(directory, "tasks.sqlite");
  process.env.MINISAGO_GUILD_MEMORY_DIRECTORY = join(directory, "memory");
  process.env.MINISAGO_CHATBOT_OWNER_USER_ID = owner;
  process.env.MINISAGO_T3_URL = "https://t3.example/mcp";
  // Import after configuring persistent storage, exactly as on bot startup.
  const store = new DeveloperThreadStore();
  store.save({
    id: "task",
    threadId: "1290252977621176399",
    guildId: guild,
    requesterUserId: owner,
    repository: "owner/repo",
    request: "",
    expiresAt: Number.MAX_SAFE_INTEGER,
    requiresAddressing: false,
    source: { channelId: channel, messageId: "1579507682304335883" },
    t3: {
      threadId: "t3-tools-test",
      url: process.env.MINISAGO_T3_URL,
      projectId: "project",
      seenMessageIds: [],
    },
  });
  const { developerToolHandler } = await import("./developer-tools");
  let guildOverride: string | undefined;
  const sent: string[] = [];
  const discord = (async (path: string, options?: any) => {
    if (path === "/users/@me") return { id: "123456789012345678" };
    if (path.includes("/members/")) return { user: { id: owner }, roles: [] };
    if (path.endsWith("/messages") && options?.method === "POST") {
      sent.push(path);
      return { id: "1290252977621176400" };
    }
    if (path.includes("/messages/1579507682304335883"))
      return {
        id: "1579507682304335883",
        channel_id: channel,
        guild_id: guild,
        author: { id: owner },
        content: "Fix tools",
        timestamp: new Date().toISOString(),
      };
    if (path.includes("/messages")) return [];
    if (path.startsWith("/channels/"))
      return {
        id: path.split("/")[2],
        guild_id: guildOverride ?? guild,
        type: 0,
      };
    return [];
  }) as DiscordRequest;
  const socket = join(directory, "tools.sock");
  const server = Bun.serve({
    unix: socket,
    fetch: developerToolHandler(discord, (id) =>
      store.list().find((task) => task.t3?.threadId === id),
    ),
  });
  const client = new Client({ name: "tools-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, "../../scripts/chatbot-mcp.ts")],
        env: {
          ...getDefaultEnvironment(),
          MINISAGO_CHATBOT_TOOL_SOCKET: socket,
        },
        stderr: "pipe",
      }),
    );
    const call = (args: Record<string, unknown>) =>
      client.callTool({
        name: "minisago_discord_tools",
        arguments: { threadId: "t3-tools-test", ...args },
      });
    const listed = await call({ action: "list" });
    const text = JSON.stringify(listed);
    expect(text).toContain("read_server_memory");
    expect(text).toContain("manage_server_memory");
    expect(text).toContain("open_developer_thread");

    expect(text).not.toContain("Bearer");
    const result = await call({
      action: "call",
      name: "send_channel_message",
      arguments: { content: "test" },
    });
    expect(JSON.stringify(result)).toContain("complete");
    expect(sent).toEqual([`/channels/${channel}/messages`]);
    guildOverride = "other-guild";
    expect((await call({ action: "list" })).isError).toBe(true);
    guildOverride = undefined;
    process.env.MINISAGO_CHATBOT_OWNER_USER_ID = "917446775873343601";
    expect((await call({ action: "list" })).isError).toBe(true);
    process.env.MINISAGO_CHATBOT_OWNER_USER_ID = owner;
    store.remove("1290252977621176399");
    expect((await call({ action: "list" })).isError).toBe(true);
    expect((await call({ action: "list", threadId: "unknown" })).isError).toBe(
      true,
    );
  } finally {
    await client.close();
    server.stop(true);
    store.close();
    for (const key of Object.keys(process.env))
      if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    await rm(directory, { recursive: true, force: true });
  }
});
